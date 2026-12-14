'use strict';

/**
 * Minimal Google Drive v3 client (fetch-based so it is trivially mockable).
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { FOLDER_MIME, escapeQueryValue, naturalCompare } = require('./gdriveIndexer');
const { ID_RE } = require('./gdriveCatalogPack');

const BASE = 'https://www.googleapis.com/drive/v3';
const SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';
const FILE_FIELDS = 'id,name,mimeType,parents,size,md5Checksum,modifiedTime,createdTime,ownedByMe,sharedWithMeTime,trashed,shortcutDetails';
const MAX_RETRIES = 5;
const MAX_RETRY_AFTER_SEC = 120;
const SAFE_FILE_ID_RE = /^[A-Za-z0-9_-]{1,256}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const VALID_CORPORA = new Set(['allDrives', 'user', 'domain', 'drive']);
const MAX_PAGES = 2000;
const MAX_DOWNLOAD_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_META_BYTES = 16 * 1024;
const RATE_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded']);
const QUOTA_REASONS = new Set(['downloadQuotaExceeded', 'quotaExceeded']);
const NO_DOWNLOAD_REASONS = new Set(['cannotDownloadFile', 'copyRequiresWriterPermission', 'fileNotDownloadable']);
const ABUSE_REASONS = new Set(['cannotDownloadAbusiveFile']);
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

function assertSafeFileId(id) {
  if (typeof id !== 'string' || CONTROL_CHAR_RE.test(id)) {
    throw codedError('GDRIVE_INVALID_ID', 'Invalid file ID');
  }
  const trimmed = id.trim();
  if (!trimmed || !SAFE_FILE_ID_RE.test(trimmed)) {
    throw codedError('GDRIVE_INVALID_ID', 'Invalid file ID');
  }
  return trimmed;
}

function isSymlinkPath(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function assertDriveApiUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl || CONTROL_CHAR_RE.test(rawUrl)) {
    throw codedError('GDRIVE_UNSAFE_URL', 'Untrusted Drive API URL');
  }
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw codedError('GDRIVE_UNSAFE_URL', 'Untrusted Drive API URL');
  }
  if (
    u.protocol !== 'https:'
    || u.hostname.toLowerCase() !== 'www.googleapis.com'
    || !u.pathname.startsWith('/drive/v3/')
    || u.username
    || u.password
  ) {
    throw codedError('GDRIVE_UNSAFE_URL', 'Untrusted Drive API URL');
  }
  return u.toString();
}

function assertValidToken(token) {
  if (typeof token !== 'string' || CONTROL_CHAR_RE.test(token) || !token.trim() || token.length > 8192) {
    throw codedError('GDRIVE_AUTH_FAILED', 'Invalid access token');
  }
  return token;
}

function codedError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function abortError() {
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function errorReason(body) {
  return (body && body.error && Array.isArray(body.error.errors) && body.error.errors[0] && body.error.errors[0].reason) || '';
}

function errorReasons(body) {
  const err = body && body.error;
  if (!err) return [];
  const out = [];
  if (Array.isArray(err.errors)) {
    for (const e of err.errors) {
      if (e && e.reason) out.push(String(e.reason));
    }
  }
  if (Array.isArray(err.details)) {
    for (const d of err.details) {
      if (d && d.reason) out.push(String(d.reason));
    }
  }
  return out;
}

function isInsufficientScope(body) {
  const err = body && body.error;
  if (!err) return false;
  if (errorReason(body) === 'insufficientPermissions') return true;
  if (Array.isArray(err.details) && err.details.some((d) => d && d.reason === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT')) {
    return true;
  }
  return /insufficient authentication scopes/i.test(String(err.message || ''));
}

function readMeta(metaPath) {
  try {
    const st = fs.lstatSync(metaPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_META_BYTES) return null;
    return JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  } catch {
    return null;
  }
}

function createDriveApi({
  auth,
  fetchImpl = (...a) => fetch(...a),
  sleep = abortableSleep,
  maxPages = MAX_PAGES,
  maxDownloadBytes = MAX_DOWNLOAD_BYTES,
}) {
  const parsedMaxPages = Number(maxPages);
  const pageLimit = Number.isFinite(parsedMaxPages) && parsedMaxPages > 0
    ? Math.min(MAX_PAGES, Math.floor(parsedMaxPages))
    : MAX_PAGES;
  const parsedMaxBytes = Number(maxDownloadBytes);
  const downloadByteLimit = Number.isFinite(parsedMaxBytes) && parsedMaxBytes > 0
    ? Math.min(MAX_DOWNLOAD_BYTES, Math.floor(parsedMaxBytes))
    : MAX_DOWNLOAD_BYTES;

  async function request(url, { signal, headers = {}, raw = false } = {}) {
    assertDriveApiUrl(url);
    for (let attempt = 0; ; attempt += 1) {
      if (signal && signal.aborted) throw abortError();
      const token = assertValidToken(await auth.getValidToken());
      let res;
      try {
        res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}`, ...headers }, signal });
      } catch (e) {
        if ((e && e.name === 'AbortError') || (signal && signal.aborted)) throw abortError();
        if (attempt < MAX_RETRIES) {
          await sleep(1000 * 2 ** attempt, signal);
          continue;
        }
        throw codedError('GDRIVE_NETWORK', String((e && e.message) || e));
      }
      if (res.ok) return raw ? res : res.json();
      let body = null;
      let rawText = '';
      try {
        if (raw) {
          rawText = await res.text();
          body = JSON.parse(rawText);
        } else {
          body = await res.json();
        }
      } catch {
        body = null;
      }
      const retryable = res.status === 429 || res.status >= 500 || (res.status === 403 && RATE_REASONS.has(errorReason(body)));
      if (retryable && attempt < MAX_RETRIES) {
        const rawRetryAfter = Number(res.headers && res.headers.get && res.headers.get('retry-after')) || 0;
        const retryAfter = Number.isFinite(rawRetryAfter) && rawRetryAfter > 0
          ? Math.min(rawRetryAfter, MAX_RETRY_AFTER_SEC)
          : 0;
        await sleep(retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt, signal);
        continue;
      }
      const message = (body && body.error && body.error.message) || `HTTP ${res.status}`;
      if (res.status === 403 && isInsufficientScope(body)) {
        if (auth && typeof auth.disconnect === 'function') auth.disconnect();
        throw codedError('GDRIVE_INSUFFICIENT_SCOPE', message, { status: res.status });
      }
      if (res.status === 403) {
        const reasons = errorReasons(body);
        const detailText = `${message}\n${rawText}`;
        const quotaReason = reasons.find((r) => QUOTA_REASONS.has(r));
        if (quotaReason || /download quota.*exceeded|quota exceeded/i.test(detailText)) {
          throw codedError('GDRIVE_QUOTA_EXCEEDED', message, { status: res.status, reason: quotaReason || 'downloadQuotaExceeded' });
        }
        const noDlReason = reasons.find((r) => NO_DOWNLOAD_REASONS.has(r));
        if (noDlReason || /only the owner and editors can download|cannot download this file|file not downloadable/i.test(detailText)) {
          throw codedError('GDRIVE_DOWNLOAD_DISABLED', message, { status: res.status, reason: noDlReason || 'cannotDownloadFile' });
        }
        const abuseReason = reasons.find((r) => ABUSE_REASONS.has(r));
        if (abuseReason || /identified as malware or spam/i.test(detailText)) {
          throw codedError('GDRIVE_ABUSE_FLAGGED', message, { status: res.status, reason: abuseReason || 'cannotDownloadAbusiveFile' });
        }
      }
      if (res.status === 403 || res.status === 404) throw codedError('GDRIVE_DENIED', message, { status: res.status });
      if (res.status === 401) throw codedError('GDRIVE_AUTH_FAILED', message, { status: res.status });
      throw codedError('GDRIVE_HTTP', message, { status: res.status });
    }
  }

  function listUrl(q, { pageToken, fields = FILE_FIELDS, corpora = 'allDrives' } = {}) {
    if (!VALID_CORPORA.has(corpora)) {
      throw codedError('GDRIVE_INVALID_PARAM', 'Invalid corpora parameter');
    }
    if (typeof fields !== 'string' || CONTROL_CHAR_RE.test(fields)) {
      throw codedError('GDRIVE_INVALID_PARAM', 'Invalid fields parameter');
    }
    let url = `${BASE}/files?q=${encodeURIComponent(q)}`
      + `&fields=${encodeURIComponent(`nextPageToken,incompleteSearch,files(${fields})`)}`
      + `&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true&corpora=${corpora}`;
    if (pageToken) url += `&pageToken=${encodeURIComponent(pageToken)}`;
    return url;
  }

  async function listQuery(q, opts = {}) {
    const data = await request(listUrl(q, opts), { signal: opts.signal });
    return { files: data.files || [], nextPageToken: data.nextPageToken || null, incompleteSearch: Boolean(data.incompleteSearch) };
  }

  async function listAllWith(q, corpora, { onPage, signal, fields } = {}) {
    const all = [];
    let pageToken = null;
    let incomplete = false;
    let pages = 0;
    const seenTokens = new Set();
    do {
      pages += 1;
      if (pages > pageLimit) {
        throw codedError('GDRIVE_PAGINATION_LIMIT', 'Drive pagination limit exceeded');
      }
      const page = await listQuery(q, { pageToken, signal, fields, corpora });
      if (page.incompleteSearch) incomplete = true;
      if (onPage) onPage(page.files);
      all.push(...page.files);
      if (page.nextPageToken) {
        if (seenTokens.has(page.nextPageToken)) {
          throw codedError('GDRIVE_PAGINATION_LIMIT', 'Duplicate Drive pagination token');
        }
        seenTokens.add(page.nextPageToken);
      }
      pageToken = page.nextPageToken;
    } while (pageToken);
    return { files: all, incomplete };
  }

  /**
   * Lists every page. When Drive flags `incompleteSearch` on the allDrives corpus,
   * re-runs the query on the user corpus and merges results by id.
   */
  async function listAll(q, opts = {}) {
    const first = await listAllWith(q, 'allDrives', opts);
    if (!first.incomplete) return first.files;
    const second = await listAllWith(q, 'user', opts);
    const byId = new Map(first.files.map((f) => [f.id, f]));
    for (const f of second.files) byId.set(f.id, f);
    return [...byId.values()];
  }

  async function listFolders(folderId = 'sharedWithMe', { signal } = {}) {
    if (folderId != null && (typeof folderId !== 'string' || CONTROL_CHAR_RE.test(folderId))) {
      throw codedError('GDRIVE_INVALID_ID', 'Invalid folder ID');
    }
    const rawId = String(folderId || 'sharedWithMe').trim();
    if (rawId !== 'sharedWithMe' && rawId !== 'root' && !ID_RE.test(rawId)) {
      throw codedError('GDRIVE_INVALID_ID', 'Invalid folder ID');
    }
    const folderClause = `(mimeType = '${FOLDER_MIME}' or mimeType = '${SHORTCUT_MIME}')`;
    const parentClause = rawId === 'sharedWithMe'
      ? 'sharedWithMe = true'
      : `'${escapeQueryValue(rawId)}' in parents`;
    const q = `${parentClause} and trashed = false and ${folderClause}`;
    const files = await listAll(q, {
      fields: 'id,name,mimeType,modifiedTime,ownedByMe,sharedWithMeTime,shortcutDetails,trashed',
      signal,
    });
    const byId = new Map();
    for (const f of files) {
      if (!f || f.trashed) continue;
      const isShortcut = f.mimeType === SHORTCUT_MIME;
      let targetId = f.id;
      if (isShortcut) {
        const details = f.shortcutDetails;
        if (!details || details.targetMimeType !== FOLDER_MIME || !ID_RE.test(String(details.targetId || ''))) {
          continue;
        }
        targetId = details.targetId;
      } else if (f.mimeType !== FOLDER_MIME) {
        continue;
      }
      const entry = {
        id: targetId,
        name: String(f.name || targetId),
        modifiedTime: f.modifiedTime || null,
        ownedByMe: Boolean(f.ownedByMe),
        sharedWithMe: Boolean(f.sharedWithMeTime),
        isShortcut,
      };
      const prev = byId.get(targetId);
      if (!prev || (prev.isShortcut && !entry.isShortcut)) {
        byId.set(targetId, entry);
      }
    }
    return [...byId.values()]
      .map(({ isShortcut: _ignored, ...rest }) => rest)
      .sort((a, b) => naturalCompare(a.name, b.name));
  }

  async function getFile(id, { fields = FILE_FIELDS, signal } = {}) {
    const safeId = assertSafeFileId(id);
    return request(`${BASE}/files/${encodeURIComponent(safeId)}?fields=${encodeURIComponent(fields)}&supportsAllDrives=true`, { signal });
  }

  async function getFileAccess(id) {
    try {
      await getFile(id, { fields: 'id' });
      return 'ok';
    } catch (e) {
      if (e.code === 'GDRIVE_DENIED') return 'denied';
      throw e;
    }
  }

  async function getStartPageToken() {
    const data = await request(`${BASE}/changes/startPageToken?supportsAllDrives=true`);
    return data.startPageToken;
  }

  async function listChanges(pageToken, { signal } = {}) {
    if (typeof pageToken !== 'string' || CONTROL_CHAR_RE.test(pageToken) || !pageToken.trim()) {
      throw codedError('GDRIVE_INVALID_TOKEN', 'Invalid changes pageToken');
    }
    const changes = [];
    let next = pageToken.trim();
    let newStartPageToken = null;
    let pages = 0;
    const seenTokens = new Set([next]);
    const fields = `nextPageToken,newStartPageToken,changes(fileId,removed,file(${FILE_FIELDS}))`;
    while (next) {
      pages += 1;
      if (pages > pageLimit) {
        throw codedError('GDRIVE_PAGINATION_LIMIT', 'Drive changes pagination limit exceeded');
      }
      let data;
      try {
        data = await request(`${BASE}/changes?pageToken=${encodeURIComponent(next)}&fields=${encodeURIComponent(fields)}`
          + '&pageSize=1000&includeRemoved=true&supportsAllDrives=true&includeItemsFromAllDrives=true', { signal });
      } catch (e) {
        if (e.status === 400 || e.status === 410) throw codedError('GDRIVE_INVALID_TOKEN', e.message, { status: e.status });
        throw e;
      }
      changes.push(...(data.changes || []));
      if (data.nextPageToken) {
        if (seenTokens.has(data.nextPageToken)) {
          throw codedError('GDRIVE_PAGINATION_LIMIT', 'Duplicate Drive changes pagination token');
        }
        seenTokens.add(data.nextPageToken);
      }
      next = data.nextPageToken || null;
      if (data.newStartPageToken) newStartPageToken = data.newStartPageToken;
    }
    return { changes, newStartPageToken: newStartPageToken || pageToken };
  }

  async function hashFile(filePath) {
    if (hasUnsafeParentDir(filePath)) {
      throw codedError('GDRIVE_UNSAFE_PATH', 'Refusing to hash non-regular file');
    }
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw codedError('GDRIVE_UNSAFE_PATH', 'Refusing to hash non-regular file');
    }
    const hash = crypto.createHash('md5');
    await new Promise((resolve, reject) => {
      fs.createReadStream(filePath).on('data', (c) => hash.update(c)).on('end', resolve).on('error', reject);
    });
    return hash.digest('hex');
  }

  async function streamToPart(res, partPath, { append, offset, expectedSize, onProgress, signal }) {
    if (signal && signal.aborted) throw abortError();
    if (!res || !res.body) {
      throw codedError('GDRIVE_NETWORK', 'Empty response body');
    }
    const total = expectedSize || offset + (Number(res.headers && res.headers.get && res.headers.get('content-length')) || 0);
    let received = offset;
    let lastEmit = 0;
    const writer = fs.createWriteStream(partPath, { flags: append ? 'a' : 'w', mode: 0o600 });
    const reader = Readable.fromWeb(res.body);
    const onAbort = () => {
      reader.destroy(abortError());
      writer.destroy();
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    try {
      await new Promise((resolve, reject) => {
        let settled = false;
        const rejectAfterClose = (e) => {
          if (settled) return;
          settled = true;
          try { reader.unpipe(writer); } catch {}
          const finishReject = () => reject(e);
          if (writer.closed || writer.destroyed && !writer.writable && typeof writer.fd !== 'number') {
            writer.destroy();
            finishReject();
            return;
          }
          writer.once('close', finishReject);
          try { writer.destroy(); } catch { finishReject(); }
        };
        const fail = (e) => rejectAfterClose(e);
        reader.on('data', (chunk) => {
          if (settled) return;
          received += chunk.length;
          if (expectedSize > 0 && received > expectedSize) {
            reader.destroy();
            fail(codedError('GDRIVE_SIZE_MISMATCH', 'Download exceeded expected size'));
            return;
          }
          if (received > downloadByteLimit) {
            reader.destroy();
            fail(codedError('GDRIVE_DOWNLOAD_TOO_LARGE', 'Download exceeded maximum size limit'));
            return;
          }
          const now = Date.now();
          if (onProgress && total > 0 && now - lastEmit > 150) {
            lastEmit = now;
            onProgress(Math.min(1, received / total));
          }
        });
        reader.on('error', fail);
        writer.on('error', fail);
        writer.on('finish', () => {
          if (settled) return;
          settled = true;
          resolve();
        });
        reader.pipe(writer);
      });
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  async function downloadToFile(fileId, destPath, { expectedSize = 0, expectedMd5 = null, onProgress, signal } = {}) {
    const safeFileId = assertSafeFileId(fileId);
    if (typeof destPath !== 'string' || CONTROL_CHAR_RE.test(destPath) || !destPath.trim()) {
      throw codedError('GDRIVE_INVALID_PATH', 'Destination path is required');
    }
    const trimmedDest = destPath.trim();
    if (!path.isAbsolute(trimmedDest)) {
      throw codedError('GDRIVE_INVALID_PATH', 'Destination path must be absolute');
    }
    const resolvedDest = path.resolve(trimmedDest);
    const parentDir = path.dirname(resolvedDest);
    const partPath = `${resolvedDest}.part`;
    const metaPath = `${partPath}.meta`;
    if (
      hasUnsafeParentDir(resolvedDest)
      || isSymlinkPath(parentDir)
      || isSymlinkPath(resolvedDest)
      || isSymlinkPath(partPath)
      || isSymlinkPath(metaPath)
    ) {
      throw codedError('GDRIVE_UNSAFE_PATH', 'Refusing to download through symlink');
    }
    fs.mkdirSync(parentDir, { recursive: true });
    if (hasUnsafeParentDir(resolvedDest) || isSymlinkPath(parentDir)) {
      throw codedError('GDRIVE_UNSAFE_PATH', 'Refusing to download through symlink');
    }
    const discardPart = () => {
      fs.rmSync(partPath, { force: true });
      fs.rmSync(metaPath, { force: true });
    };

    // A .part written for another version of the file cannot be resumed.
    const meta = readMeta(metaPath);
    let partExists = false;
    let offset = 0;
    try {
      const partStat = fs.lstatSync(partPath);
      if (partStat.isSymbolicLink() || !partStat.isFile()) {
        throw codedError('GDRIVE_UNSAFE_PATH', 'Refusing to resume symlinked part file');
      }
      partExists = true;
      offset = partStat.size;
    } catch (statErr) {
      if (statErr && statErr.code === 'GDRIVE_UNSAFE_PATH') throw statErr;
      partExists = false;
      offset = 0;
    }
    if (
      partExists
      && meta
      && ((meta.md5 || null) !== (expectedMd5 || null) || (Number(meta.size) || 0) !== (Number(expectedSize) || 0))
    ) {
      discardPart();
      offset = 0;
    }
    if (expectedSize > 0 && offset > expectedSize) {
      discardPart();
      offset = 0;
    }
    const metaTmp = `${metaPath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    try {
      fs.writeFileSync(metaTmp, JSON.stringify({ md5: expectedMd5 || null, size: Number(expectedSize) || 0 }), { flag: 'wx', mode: 0o600 });
      if (isSymlinkPath(parentDir) || isSymlinkPath(metaPath)) {
        throw codedError('GDRIVE_UNSAFE_PATH', 'Refusing to overwrite symlinked meta file');
      }
      fs.renameSync(metaTmp, metaPath);
    } catch (metaErr) {
      try { fs.rmSync(metaTmp, { force: true }); } catch {}
      throw metaErr;
    }
    const url = `${BASE}/files/${encodeURIComponent(safeFileId)}?alt=media&supportsAllDrives=true`;

    if (!(expectedSize > 0 && offset === expectedSize)) {
      let res;
      try {
        res = await request(url, { signal, headers: offset > 0 ? { Range: `bytes=${offset}-` } : {}, raw: true });
      } catch (e) {
        if (offset > 0 && e.status === 416) {
          fs.rmSync(partPath, { force: true });
          offset = 0;
          res = await request(url, { signal, raw: true });
        } else {
          throw e;
        }
      }
      const append = offset > 0 && res.status === 206;
      try {
        await streamToPart(res, partPath, { append, offset: append ? offset : 0, expectedSize, onProgress, signal });
      } catch (streamErr) {
        if (streamErr && (streamErr.code === 'GDRIVE_SIZE_MISMATCH' || streamErr.code === 'GDRIVE_DOWNLOAD_TOO_LARGE')) {
          discardPart();
        }
        throw streamErr;
      }
    }
    const finalPartStat = fs.lstatSync(partPath);
    if (finalPartStat.isSymbolicLink() || !finalPartStat.isFile()) {
      discardPart();
      throw codedError('GDRIVE_UNSAFE_PATH', 'Refusing to commit symlinked part file');
    }
    if (expectedSize > 0 && finalPartStat.size !== expectedSize) {
      discardPart();
      throw codedError('GDRIVE_SIZE_MISMATCH', `Size mismatch for ${path.basename(resolvedDest)}`);
    }
    if (expectedMd5) {
      const actual = await hashFile(partPath);
      if (actual.toLowerCase() !== String(expectedMd5).toLowerCase()) {
        discardPart();
        throw codedError('GDRIVE_MD5_MISMATCH', `MD5 mismatch for ${path.basename(resolvedDest)}`);
      }
    }
    if (hasUnsafeParentDir(resolvedDest) || isSymlinkPath(parentDir) || isSymlinkPath(resolvedDest)) {
      discardPart();
      throw codedError('GDRIVE_UNSAFE_PATH', 'Refusing to overwrite symlink');
    }
    fs.renameSync(partPath, resolvedDest);
    fs.rmSync(metaPath, { force: true });
    if (onProgress) onProgress(1);
    return resolvedDest;
  }

  return { listQuery, listAll, listFolders, getFile, getFileAccess, getStartPageToken, listChanges, downloadToFile };
}

module.exports = { createDriveApi, FILE_FIELDS, MAX_PAGES, MAX_DOWNLOAD_BYTES };
