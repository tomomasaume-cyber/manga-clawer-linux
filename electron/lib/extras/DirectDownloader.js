'use strict';

const crypto = require('crypto');
const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { URL } = require('url');

const MAX_REDIRECTS = 10;
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const DARWIN_SYSTEM_SYMLINK_PARENTS = new Set(['/var', '/tmp', '/etc']);

function isSymlinkSync(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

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

function isSafeRegularDirSync(dirPath) {
  try {
    if (hasUnsafeParentDir(dirPath)) return false;
    const st = fs.lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Tải file trực tiếp từ URL (HTTP/HTTPS), hỗ trợ chuyển hướng 3xx (như GitHub Release CDN),
 * báo tiến độ % và dọn dẹp file tạm khi bị huỷ hoặc lỗi.
 *
 * @param {string} url - URL file cần tải
 * @param {string} destFilePath - Đường dẫn file đích lưu trên đĩa
 * @param {(progress: {receivedBytes: number, totalBytes: number, percent: number, speed: string}) => void} [onProgress]
 * @param {AbortSignal|null} [abortSignal]
 * @param {{ maxRedirects?: number, timeoutMs?: number, maxBytes?: number }} [options]
 * @returns {Promise<{destFilePath: string, totalBytes: number}>}
 */
function downloadDirectFile(url, destFilePath, onProgress = () => {}, abortSignal = null, options = {}) {
  if (typeof url !== 'string' || CONTROL_CHAR_RE.test(url) || !url.trim()) {
    return Promise.reject(new Error('Invalid URL provided to downloadDirectFile'));
  }
  if (typeof destFilePath !== 'string' || CONTROL_CHAR_RE.test(destFilePath) || !destFilePath.trim()) {
    return Promise.reject(new Error('Invalid destFilePath provided to downloadDirectFile'));
  }
  const cleanDestPath = path.resolve(destFilePath.trim());
  const parentDir = path.dirname(cleanDestPath);
  if (hasUnsafeParentDir(cleanDestPath)) {
    return Promise.reject(new Error('Refusing to download into symlinked or non-directory parent'));
  }
  try {
    const parentStat = fs.lstatSync(parentDir);
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      return Promise.reject(new Error('Refusing to download into symlinked or non-directory parent'));
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      return Promise.reject(new Error('Invalid destFilePath provided to downloadDirectFile'));
    }
  }
  try {
    const destStat = fs.lstatSync(cleanDestPath);
    if (destStat.isSymbolicLink() || destStat.isDirectory()) {
      return Promise.reject(new Error('Refusing to overwrite symlink or directory in downloadDirectFile'));
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      return Promise.reject(new Error('Invalid destFilePath provided to downloadDirectFile'));
    }
  }

  const reportProgress = typeof onProgress === 'function' ? onProgress : () => {};
  const safeOpts = options && typeof options === 'object' ? options : {};
  const maxRedirects = Number.isInteger(safeOpts.maxRedirects) && safeOpts.maxRedirects > 0
    ? Math.min(20, safeOpts.maxRedirects)
    : MAX_REDIRECTS;
  const timeoutMs = Number.isFinite(safeOpts.timeoutMs) && safeOpts.timeoutMs > 0
    ? Math.min(600_000, safeOpts.timeoutMs)
    : REQUEST_TIMEOUT_MS;
  const maxBytes = Number.isInteger(safeOpts.maxBytes) && safeOpts.maxBytes > 0
    ? safeOpts.maxBytes
    : MAX_DOWNLOAD_BYTES;

  return new Promise((resolve, reject) => {
    let redirectCount = 0;
    let fileStream = null;
    let tempDestPath = null;
    let activeReq = null;
    let settled = false;

    function removeTempFile() {
      if (!tempDestPath) return;
      try {
        const st = fs.lstatSync(tempDestPath);
        if (!st.isSymbolicLink() && st.isFile()) {
          fs.unlinkSync(tempDestPath);
        }
      } catch (_) {}
      tempDestPath = null;
    }

    function detachAbort() {
      if (abortSignal) {
        abortSignal.removeEventListener('abort', onAbort);
      }
    }

    function cleanupAndReject(err) {
      if (settled) return;
      settled = true;
      detachAbort();
      if (activeReq) {
        try {
          activeReq.destroy();
        } catch (_) {}
      }
      if (fileStream && !fileStream.closed) {
        const streamRef = fileStream;
        streamRef.once('close', () => {
          removeTempFile();
          reject(err);
        });
        try {
          streamRef.destroy();
        } catch (_) {
          removeTempFile();
          reject(err);
        }
        return;
      }
      removeTempFile();
      reject(err);
    }

    function onAbort() {
      cleanupAndReject(new Error('Download cancelled by user'));
    }

    if (abortSignal) {
      if (abortSignal.aborted) {
        return cleanupAndReject(new Error('Download cancelled by user'));
      }
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }

    function makeRequest(currentUrl) {
      if (settled) return;
      if (abortSignal && abortSignal.aborted) {
        return cleanupAndReject(new Error('Download cancelled by user'));
      }

      if (++redirectCount > maxRedirects) {
        return cleanupAndReject(new Error('Quá nhiều lượt chuyển hướng khi tải file'));
      }

      let parsedUrl;
      try {
        parsedUrl = new URL(currentUrl);
      } catch (err) {
        return cleanupAndReject(new Error(`Invalid URL: ${currentUrl}`));
      }

      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        return cleanupAndReject(new Error(`Unsupported protocol: ${parsedUrl.protocol}`));
      }

      const client = parsedUrl.protocol === 'http:' ? http : https;

      activeReq = client.get(
        parsedUrl,
        {
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 MangaCrawler/3.0',
            Accept: '*/*',
          },
        },
        (res) => {
          if (settled) {
            res.resume?.();
            return;
          }

          // Xử lý chuyển hướng HTTP 301, 302, 303, 307, 308 (Đặc thù GitHub Releases chuyển tiếp sang S3/Azure CDN)
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume?.();
            const rawLocation = String(res.headers.location);
            if (/[\u0000-\u001f\u007f]/.test(rawLocation)) {
              return cleanupAndReject(new Error('Invalid redirect URL'));
            }
            let nextUrl;
            try {
              nextUrl = new URL(rawLocation, parsedUrl).href;
            } catch {
              return cleanupAndReject(new Error(`Invalid redirect URL: ${rawLocation}`));
            }
            return makeRequest(nextUrl);
          }

          if (res.statusCode < 200 || res.statusCode >= 300) {
            res.resume?.();
            return cleanupAndReject(new Error(`HTTP error ${res.statusCode} from ${parsedUrl.hostname}`));
          }

          const parsedLen = Number.parseInt(res.headers['content-length'] || '0', 10);
          const totalBytes = Number.isFinite(parsedLen) && parsedLen > 0 ? parsedLen : 0;
          if (totalBytes > maxBytes) {
            res.resume?.();
            return cleanupAndReject(new Error(`Download exceeds maximum allowed size (${maxBytes} bytes)`));
          }

          if (!isSafeRegularDirSync(parentDir)) {
            res.resume?.();
            return cleanupAndReject(new Error('Refusing to download into symlinked or non-directory parent'));
          }

          try {
            const existing = fs.lstatSync(cleanDestPath);
            if (existing.isSymbolicLink() || existing.isDirectory()) {
              res.resume?.();
              return cleanupAndReject(new Error('Refusing to overwrite symlink or directory in downloadDirectFile'));
            }
          } catch (err) {
            if (!err || err.code !== 'ENOENT') {
              res.resume?.();
              return cleanupAndReject(err);
            }
          }

          let receivedBytes = 0;
          let lastReport = Date.now();
          let lastReceived = 0;

          tempDestPath = `${cleanDestPath}.part-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
          fileStream = fs.createWriteStream(tempDestPath, { flags: 'wx', mode: 0o600 });

          res.on('error', cleanupAndReject);
          fileStream.on('error', cleanupAndReject);

          res.on('data', (chunk) => {
            if (settled) return;
            receivedBytes += chunk.length;
            if (receivedBytes > maxBytes) {
              cleanupAndReject(new Error(`Download exceeds maximum allowed size (${maxBytes} bytes)`));
              res.destroy();
              return;
            }
            const now = Date.now();
            if (now - lastReport >= 250) {
              const durationSec = Math.max(0.1, (now - lastReport) / 1000);
              const bytesPerSec = (receivedBytes - lastReceived) / durationSec;
              const speed = `${(bytesPerSec / 1024 / 1024).toFixed(1)} MB/s`;
              const percent =
                totalBytes > 0 ? Math.min(100, Math.round((receivedBytes / totalBytes) * 100)) : 0;

              reportProgress({
                receivedBytes,
                totalBytes,
                percent,
                speed,
              });

              lastReport = now;
              lastReceived = receivedBytes;
            }
          });

          fileStream.on('finish', () => {
            if (settled) return;
            fileStream.close(() => {
              if (settled) return;
              try {
                if (!isSafeRegularDirSync(parentDir) || isSymlinkSync(cleanDestPath)) {
                  throw new Error('Refusing to overwrite symlink or non-directory target in downloadDirectFile');
                }
                try {
                  const targetStat = fs.lstatSync(cleanDestPath);
                  if (targetStat.isSymbolicLink() || targetStat.isDirectory()) {
                    throw new Error('Refusing to overwrite symlink or directory in downloadDirectFile');
                  }
                } catch (err) {
                  if (!err || err.code !== 'ENOENT') throw err;
                }
                fs.renameSync(tempDestPath, cleanDestPath);
                tempDestPath = null;
              } catch (renameErr) {
                return cleanupAndReject(renameErr);
              }
              settled = true;
              detachAbort();
              // Báo 100% tiến độ cuối cùng
              reportProgress({
                receivedBytes,
                totalBytes: totalBytes > 0 ? totalBytes : receivedBytes,
                percent: 100,
                speed: '0.0 MB/s',
              });
              resolve({ destFilePath: cleanDestPath, totalBytes: receivedBytes });
            });
          });

          res.pipe(fileStream);
        }
      );

      activeReq.on('error', cleanupAndReject);
      activeReq.setTimeout?.(timeoutMs, () => {
        cleanupAndReject(new Error('Download request timeout'));
      });
    }

    makeRequest(url);
  });
}

module.exports = {
  downloadDirectFile,
  MAX_DOWNLOAD_BYTES,
  MAX_REDIRECTS,
  REQUEST_TIMEOUT_MS,
};
