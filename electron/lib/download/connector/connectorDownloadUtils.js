/**
 * Download utilities for connector services.
 * 
 * Provides functions for downloading files (cover images and chapter images)
 * with automatic retry logic, error handling, and file validation.
 * 
 * ## Features
 * 
 * - Automatic directory creation
 * - File existence checking (skip if already downloaded)
 * - File size validation (ensure > 0 bytes)
 * - Retry logic with configurable attempts and delays
 * - Error handling and logging
 * 
 * @module connectorDownloadUtils
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveCoverPath } = require('./connectorPathUtils');
const { globalBandwidthLimiter } = require('../bandwidthLimiter');

const MAX_COVER_BYTES = 25 * 1024 * 1024;
const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function isSymlinkSync(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

const DARWIN_SYSTEM_SYMLINK_PARENTS = new Set(['/var', '/tmp', '/etc']);

function hasUnsafeParentDir(targetPath) {
  let cur = path.dirname(path.resolve(targetPath));
  while (true) {
    if (!((process.platform === 'darwin' || os.type() === 'Darwin') && DARWIN_SYSTEM_SYMLINK_PARENTS.has(cur))) {
      try {
        const st = fs.lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) return true;
      } catch (err) {
        if (!err || err.code !== 'ENOENT') return true;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

function ensureSafeDirSync(dirPath, errMsg = 'Refusing symlink or non-directory download folder') {
  if (hasUnsafeParentDir(dirPath)) {
    throw new Error(errMsg);
  }
  let st = null;
  try {
    st = fs.lstatSync(dirPath);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(errMsg);
    }
    return;
  }
  fs.mkdirSync(dirPath, { recursive: true });
  const created = fs.lstatSync(dirPath);
  if (hasUnsafeParentDir(dirPath) || created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error(errMsg);
  }
}

function isValidHttpUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

function writeFileAtomic(filePath, buf) {
  if (typeof filePath !== 'string' || CONTROL_CHAR_RE.test(filePath) || !filePath.trim()) {
    throw new Error('Invalid output file path');
  }
  const cleanPath = filePath.trim();
  if (hasUnsafeParentDir(cleanPath) || isSymlinkSync(cleanPath)) {
    throw new Error('Refusing to overwrite symlink target');
  }
  const dir = path.dirname(cleanPath);
  ensureSafeDirSync(dir);
  const tmpPath = `${cleanPath}.part-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  let tmpCreated = false;
  try {
    fs.writeFileSync(tmpPath, buf, { flag: 'wx', mode: 0o600 });
    tmpCreated = true;
    if (hasUnsafeParentDir(cleanPath) || isSymlinkSync(cleanPath)) {
      throw new Error('Refusing to overwrite symlink target');
    }
    fs.renameSync(tmpPath, cleanPath);
    tmpCreated = false;
  } catch (err) {
    if (tmpCreated && !isSymlinkSync(tmpPath)) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {}
    }
    throw err;
  }
}

function createTimeoutSignal(externalSignal, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  let timer = null;
  let onExternalAbort = null;

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else if (typeof externalSignal.addEventListener === 'function') {
      onExternalAbort = () => controller.abort();
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  const cleanup = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (externalSignal && onExternalAbort && typeof externalSignal.removeEventListener === 'function') {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  };

  return { signal: controller.signal, cleanup };
}

/**
 * Download cover image if it doesn't already exist.
 * 
 * Downloads the manga cover image to the manga directory.
 * Skips download if:
 * - Cover URL is empty or invalid
 * - Cover file already exists with size > 0
 * 
 * ## Preconditions
 * - `mangaDir` is a valid directory path (will be created if doesn't exist)
 * - `referer` is a non-empty string
 * - `userAgent` is a non-empty string
 * - `log` is a function accepting (message, level)
 * 
 * ## Postconditions
 * - If successful: cover file exists at `resolveCoverPath(mangaDir, coverUrl)` with size > 0
 * - If failed: logs warning but does not throw error
 * - Creates manga directory if it doesn't exist
 * 
 * @param {string} coverUrl - URL of the cover image
 * @param {string} mangaDir - Manga directory path
 * @param {string} referer - Referer header value
 * @param {string} userAgent - User-Agent header value
 * @param {Function} log - Logging function (message, level)
 * 
 * @returns {Promise<void>}
 * 
 * @example
 * await downloadCoverIfNeeded(
 *   'https://example.com/cover.jpg',
 *   '/downloads/One Piece',
 *   'https://example.com/',
 *   'Mozilla/5.0...',
 *   (msg, level) => console.log(`[${level}] ${msg}`)
 * );
 * // Logs: "Đã lưu cover: cover.jpg"
 * 
 * @example
 * // Skip if already exists
 * await downloadCoverIfNeeded(
 *   'https://example.com/cover.jpg',
 *   '/downloads/One Piece', // cover.jpg already exists here
 *   'https://example.com/',
 *   'Mozilla/5.0...',
 *   console.log
 * );
 * // No download, no log (file already exists)
 * 
 * @example
 * // Handle invalid URL
 * await downloadCoverIfNeeded(
 *   'invalid-url',
 *   '/downloads/One Piece',
 *   'https://example.com/',
 *   'Mozilla/5.0...',
 *   (msg, level) => console.log(`[${level}] ${msg}`)
 * );
 * // Logs: "[warn] Cover URL không hợp lệ."
 */
async function downloadCoverIfNeeded(coverUrl, mangaDir, referer, userAgent, log) {
  const safeLog = typeof log === 'function' ? log : () => {};
  if (!coverUrl || !String(coverUrl).trim() || typeof mangaDir !== 'string' || CONTROL_CHAR_RE.test(mangaDir) || !mangaDir.trim()) return;
  const cleanMangaDir = mangaDir.trim();

  let url = String(coverUrl).trim();
  if (!/^https?:\/\//i.test(url)) {
    try {
      url = new URL(url, referer).href;
    } catch {
      safeLog('Cover URL không hợp lệ.', 'warn');
      return;
    }
  }

  if (!isValidHttpUrl(url)) {
    safeLog('Cover URL không hợp lệ.', 'warn');
    return;
  }

  try {
    ensureSafeDirSync(cleanMangaDir);
  } catch (dirErr) {
    safeLog(`Lỗi thư mục lưu cover: ${dirErr.message}`, 'warn');
    return;
  }
  const coverPath = resolveCoverPath(cleanMangaDir, url);

  if (fs.existsSync(coverPath) && fs.statSync(coverPath).size > 0) return;

  const { signal, cleanup } = createTimeoutSignal(null, DEFAULT_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { Referer: referer, 'User-Agent': userAgent },
      signal,
    });
    if (!res.ok) return;

    const declaredLength = Number(res.headers?.get?.('content-length') || 0);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_COVER_BYTES) {
      safeLog('Cover vượt quá dung lượng cho phép.', 'warn');
      return;
    }

    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > MAX_COVER_BYTES) return;

    writeFileAtomic(coverPath, buf);
    safeLog(`Đã lưu cover: ${path.basename(coverPath)}`, 'success');
  } catch (err) {
    safeLog(`Lỗi tải cover: ${err.message}`, 'warn');
  } finally {
    cleanup();
  }
}

/**
 * Download an image to a file.
 * 
 * Downloads an image from a URL and saves it to the specified file path.
 * Creates parent directories automatically if they don't exist.
 * 
 * ## Preconditions
 * - `imageUrl` is a valid HTTP/HTTPS URL
 * - `filePath` is a valid file path
 * - `headers` is an object with HTTP headers
 * 
 * ## Postconditions
 * - If successful: file exists at `filePath` with size > 0, returns {ok: true}
 * - If failed: returns {ok: false, status?, error?}
 * - Parent directories are created if they don't exist
 * 
 * @param {string} imageUrl - URL of the image
 * @param {string} filePath - Destination file path
 * @param {object} headers - HTTP headers
 * 
 * @returns {Promise<{ok: boolean, status?: number, error?: string}>} Download result
 * 
 * @example
 * const result = await downloadImageToFile(
 *   'https://example.com/image.jpg',
 *   '/downloads/One Piece/Chap 001/001.jpg',
 *   {
 *     'Referer': 'https://example.com/',
 *     'User-Agent': 'Mozilla/5.0...'
 *   }
 * );
 * if (result.ok) {
 *   console.log('Downloaded successfully');
 * } else {
 *   console.log(`Failed: ${result.status || result.error}`);
 * }
 * 
 * @example
 * // Handle 404 error
 * const result = await downloadImageToFile(
 *   'https://example.com/missing.jpg',
 *   '/downloads/image.jpg',
 *   {}
 * );
 * // Returns: {ok: false, status: 404}
 * 
 * @example
 * // Handle network error
 * const result = await downloadImageToFile(
 *   'https://invalid-domain-xyz.com/image.jpg',
 *   '/downloads/image.jpg',
 *   {}
 * );
 * // Returns: {ok: false, error: 'fetch failed'}
 */
async function downloadImageToFile(imageUrl, filePath, headers, signal) {
  if (!filePath || typeof filePath !== 'string' || CONTROL_CHAR_RE.test(filePath) || !filePath.trim()) {
    return { ok: false, error: 'invalid filePath' };
  }
  const cleanFilePath = filePath.trim();

  try {
    if (typeof imageUrl === 'string' && imageUrl.startsWith('data:')) {
      const comma = imageUrl.indexOf(',');
      if (comma === -1 || !/^data:image\/[a-z0-9.+-]+;base64,/i.test(imageUrl)) {
        return { ok: false, error: 'invalid data url' };
      }
      const base64Data = imageUrl.slice(comma + 1);
      const buf = Buffer.from(base64Data, 'base64');
      if (!buf.length) return { ok: false, error: 'empty buffer' };
      if (buf.length > MAX_IMAGE_BYTES) return { ok: false, error: 'image exceeds size limit' };
      writeFileAtomic(cleanFilePath, buf);
      return { ok: true };
    }

    if (!isValidHttpUrl(imageUrl)) {
      return { ok: false, error: 'invalid image url' };
    }

    const timeoutCtx = createTimeoutSignal(signal, DEFAULT_FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(imageUrl, {
        headers,
        redirect: 'follow',
        signal: timeoutCtx.signal,
      });
      if (!res.ok) return { ok: false, status: res.status };

      const declaredLength = Number(res.headers?.get?.('content-length') || 0);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_IMAGE_BYTES) {
        return { ok: false, error: 'image exceeds size limit' };
      }

      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length) return { ok: false };
      if (buf.length > MAX_IMAGE_BYTES) return { ok: false, error: 'image exceeds size limit' };

      await globalBandwidthLimiter.consume(buf.length, signal);

      writeFileAtomic(cleanFilePath, buf);
      return { ok: true };
    } finally {
      timeoutCtx.cleanup();
    }
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * Download an image with retry logic.
 * 
 * Attempts to download an image multiple times with delays between attempts.
 * Validates that the downloaded file exists and has size > 0.
 * 
 * ## Retry Strategy
 * 
 * - Maximum attempts: `maxAttempts` (default: 3)
 * - Delay between attempts: 1 second
 * - No delay after final attempt
 * - Returns immediately on first successful download
 * 
 * ## Preconditions
 * - `imageUrl` is a valid HTTP/HTTPS URL
 * - `filePath` is a valid file path
 * - `headers` is an object with HTTP headers
 * - `maxAttempts` is a positive integer
 * 
 * ## Postconditions
 * - If successful: file exists at `filePath` with size > 0, returns {ok: true, fileSize}
 * - If failed after all attempts: returns {ok: false}
 * - Maximum `maxAttempts` network requests made
 * - 1 second delay between retry attempts (except after final attempt)
 * 
 * ## Loop Invariants
 * - Attempt counter increases monotonically from 1 to maxAttempts
 * - Function returns immediately on first successful download
 * - No delay after final attempt
 * 
 * @param {string} imageUrl - URL of the image
 * @param {string} filePath - Destination file path
 * @param {object} headers - HTTP headers
 * @param {number} [maxAttempts=3] - Maximum number of retry attempts
 * 
 * @returns {Promise<{ok: boolean, fileSize?: number}>} Download result
 * 
 * @example
 * const result = await downloadImageWithRetry(
 *   'https://example.com/image.jpg',
 *   '/downloads/image.jpg',
 *   { 'Referer': 'https://example.com/' },
 *   3
 * );
 * if (result.ok) {
 *   console.log(`Downloaded ${result.fileSize} bytes`);
 * } else {
 *   console.log('Failed after 3 attempts');
 * }
 * 
 * @example
 * // Custom retry count
 * const result = await downloadImageWithRetry(
 *   'https://example.com/image.jpg',
 *   '/downloads/image.jpg',
 *   {},
 *   5 // Try 5 times
 * );
 * 
 * @example
 * // Transient network error (succeeds on retry)
 * // Attempt 1: Network error (wait 1s)
 * // Attempt 2: Success
 * const result = await downloadImageWithRetry(
 *   'https://flaky-server.com/image.jpg',
 *   '/downloads/image.jpg',
 *   {},
 *   3
 * );
 * // Returns: {ok: true, fileSize: 12345}
 */
async function downloadImageWithRetry(imageUrl, filePath, headers, maxAttempts = 3, signal) {
  const rawAttempts = Number(maxAttempts);
  const attempts = Number.isFinite(rawAttempts) ? Math.min(10, Math.max(1, Math.floor(rawAttempts))) : 3;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (signal?.aborted) return { ok: false, error: 'aborted' };

    const result = await downloadImageToFile(imageUrl, filePath, headers, signal);

    if (result.ok && fs.existsSync(filePath) && fs.statSync(filePath).size > 0) {
      return { ok: true, fileSize: fs.statSync(filePath).size };
    }

    if (attempt < attempts && !signal?.aborted) {
      await new Promise((r) => {
        const retryTimer = setTimeout(r, 1000);
        retryTimer.unref?.();
      });
    }
  }

  return { ok: false };
}

module.exports = {
  downloadCoverIfNeeded,
  downloadImageToFile,
  downloadImageWithRetry,
};
