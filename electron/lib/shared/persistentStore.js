'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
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

function isSymlinkSync(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function ensureSafeDirSync(dirPath, errMsg = 'Refusing to write inside symlinked directory') {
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

/**
 * Fixed whitelist of large datasets stored in Main Process instead of Chromium localStorage.
 * Every key maps to a fixed safe filename to eliminate path-traversal risks.
 */
const STORE_KEY_FILES = Object.freeze({
  mangaFavorites: 'mangaFavorites.json',
  'crawler:followed-manga-sync-v1': 'followedMangaSync.json',
  mangaDownloadHistory: 'mangaDownloadHistory.json',
  mangaQueueSnapshot: 'mangaQueueSnapshot.json',
  mangaReaderProgressByManga: 'mangaReaderProgressByManga.json',
  mangaReaderBookmarks_v1: 'mangaReaderBookmarks.json',
  ebookReadingProgress_v1: 'ebookReadingProgress.json',
  ebookBookmarks_v1: 'ebookBookmarks.json',
  offlineReadingShelves_v1: 'offlineReadingShelves.json',
  mangaCrawlerWorkflows: 'mangaCrawlerWorkflows.json',
});

const MAX_STORE_BYTES = 50 * 1024 * 1024; // 50 MiB cap per store file

const ALLOWED_STORE_KEYS = Object.freeze(Object.keys(STORE_KEY_FILES));

/**
 * Create an atomic file-backed store inside `resolveDir()`.
 * Values are stored as raw UTF-8 JSON strings so renderer callers avoid redundant double-serialization.
 *
 * @param {string | (() => string)} resolveDir
 */
function createPersistentStore(resolveDir) {
  let writeSeq = 0;

  function getDir() {
    try {
      const raw = typeof resolveDir === 'function' ? resolveDir() : resolveDir;
      if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return '';
      return raw.trim();
    } catch {
      return '';
    }
  }

  function isAllowedKey(key) {
    return typeof key === 'string' && Object.prototype.hasOwnProperty.call(STORE_KEY_FILES, key);
  }

  function resolveKeyPath(key) {
    if (!isAllowedKey(key)) return null;
    const baseDir = getDir();
    if (!baseDir || isSymlinkSync(baseDir)) return null;
    const candidate = path.join(baseDir, STORE_KEY_FILES[key]);
    if (hasUnsafeParentDir(candidate)) return null;
    return candidate;
  }

  function quarantineCorruptFile(filePath) {
    try {
      const st = fs.lstatSync(filePath);
      if (!st || st.isSymbolicLink() || !st.isFile()) return;
      fs.renameSync(filePath, `${filePath}.corrupt-${Date.now()}`);
    } catch {
      /* ignore quarantine errors */
    }
  }

  function get(key) {
    const targetPath = resolveKeyPath(key);
    if (!targetPath) return null;
    let st;
    try {
      st = fs.lstatSync(targetPath);
    } catch {
      return null;
    }
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size > MAX_STORE_BYTES) {
      return null;
    }
    try {
      const raw = fs.readFileSync(targetPath, 'utf8');
      if (typeof raw !== 'string' || !raw.length) return null;
      // Validate JSON structure so truncated/corrupt files are quarantined cleanly
      JSON.parse(raw);
      return raw;
    } catch {
      quarantineCorruptFile(targetPath);
      return null;
    }
  }

  function getAll() {
    const out = {};
    for (const key of ALLOWED_STORE_KEYS) {
      const value = get(key);
      if (typeof value === 'string') {
        out[key] = value;
      }
    }
    return out;
  }

  function assertWritableTarget(targetPath) {
    if (hasUnsafeParentDir(targetPath)) {
      throw new Error('Refusing to write inside symlinked directory');
    }
    const parentDir = path.dirname(targetPath);
    let dirStat = null;
    try {
      dirStat = fs.lstatSync(parentDir);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
    if (dirStat && (dirStat.isSymbolicLink() || !dirStat.isDirectory())) {
      throw new Error('Refusing to write inside symlinked directory');
    }
    let st;
    try {
      st = fs.lstatSync(targetPath);
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
      throw err;
    }
    if (st && (st.isSymbolicLink() || st.isDirectory())) {
      throw new Error('Refusing to overwrite symlink or directory');
    }
  }

  function atomicWriteString(targetPath, value) {
    const dir = path.dirname(targetPath);
    ensureSafeDirSync(dir, 'Refusing to write inside symlinked directory');
    assertWritableTarget(targetPath);
    writeSeq += 1;
    const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.${writeSeq}.tmp`;
    let tmpCreated = false;
    try {
      fs.writeFileSync(tmpPath, value, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      tmpCreated = true;
      assertWritableTarget(targetPath);
      fs.renameSync(tmpPath, targetPath);
    } catch (err) {
      if (tmpCreated && !isSymlinkSync(tmpPath)) {
        try {
          if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
        } catch {
          /* ignore */
        }
      }
      if (err && /symlink|directory|maximum/i.test(String(err.message || ''))) {
        throw err;
      }
      assertWritableTarget(targetPath);
      fs.writeFileSync(targetPath, value, { encoding: 'utf8', mode: 0o600 });
    }
  }

  function set(key, value) {
    if (!isAllowedKey(key)) {
      return { ok: false, error: 'Unsupported store key' };
    }
    if (typeof value !== 'string') {
      return { ok: false, error: 'Store value must be a string' };
    }
    if (Buffer.byteLength(value, 'utf8') > MAX_STORE_BYTES) {
      return { ok: false, error: 'Store value exceeds maximum allowed size' };
    }
    const targetPath = resolveKeyPath(key);
    if (!targetPath) {
      return { ok: false, error: 'Store directory unavailable' };
    }
    try {
      atomicWriteString(targetPath, value);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  }

  function remove(key) {
    if (!isAllowedKey(key)) {
      return { ok: false, error: 'Unsupported store key' };
    }
    const targetPath = resolveKeyPath(key);
    if (!targetPath) {
      return { ok: false, error: 'Store directory unavailable' };
    }
    try {
      let st;
      try {
        st = fs.lstatSync(targetPath);
      } catch (err) {
        if (err && err.code === 'ENOENT') return { ok: true };
        throw err;
      }
      if (st.isSymbolicLink() || st.isDirectory()) {
        return { ok: false, error: 'Refusing to remove symlink or directory' };
      }
      fs.unlinkSync(targetPath);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  }

  function setMany(entries) {
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
      return { ok: false, error: 'Entries must be an object' };
    }
    let count = 0;
    for (const [key, value] of Object.entries(entries)) {
      if (!isAllowedKey(key)) continue;
      const res = set(key, value);
      if (!res.ok) return res;
      count += 1;
    }
    return { ok: true, count };
  }

  return {
    isAllowedKey,
    get,
    getAll,
    set,
    remove,
    setMany,
  };
}

module.exports = {
  STORE_KEY_FILES,
  ALLOWED_STORE_KEYS,
  MAX_STORE_BYTES,
  createPersistentStore,
};
