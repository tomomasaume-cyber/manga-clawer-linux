'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { session } = require('electron');

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const MAX_WALK_DEPTH = 16;
const MAX_WALK_ENTRIES = 50_000;
const MAX_HIDDEN_PATHS = 500;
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

const SENSITIVE_SYSTEM_DIRS = new Set([
  '/system',
  '/usr',
  '/bin',
  '/sbin',
  '/etc',
  '/private/etc',
  '/var',
  '/private/var',
  '/applications',
  '/users',
  '/library',
  'c:\\windows',
  'c:\\program files',
  'c:\\program files (x86)',
  'c:\\users',
]);

function isSensitivePath(targetPath) {
  if (typeof targetPath !== 'string' || CONTROL_CHAR_RE.test(targetPath)) return true;
  const trimmed = targetPath.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) return true;
  const resolved = path.resolve(trimmed);
  const home = path.resolve(os.homedir());
  const lowerResolved = resolved.replace(/[\\/]+$/, '').toLowerCase();
  let realLower = lowerResolved;
  try {
    realLower = fs.realpathSync(resolved).replace(/[\\/]+$/, '').toLowerCase();
  } catch {}
  return (
    path.parse(resolved).root === resolved ||
    resolved === home ||
    resolved === '/' ||
    resolved.length <= 3 ||
    SENSITIVE_SYSTEM_DIRS.has(lowerResolved) ||
    SENSITIVE_SYSTEM_DIRS.has(realLower)
  );
}

/**
 * @param {string} dir
 * @returns {Promise<number>}
 */
async function folderSizeBytes(dir) {
  if (typeof dir !== 'string' || CONTROL_CHAR_RE.test(dir)) return 0;
  const root = dir.trim();
  if (!root || hasUnsafeParentDir(root)) return 0;
  let bytes = 0;
  let visitedEntries = 0;
  async function walk(current, depth = 0) {
    if (depth > MAX_WALK_DEPTH || visitedEntries >= MAX_WALK_ENTRIES) return;
    let entries;
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (visitedEntries >= MAX_WALK_ENTRIES) break;
      visitedEntries += 1;
      if (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()) continue;
      const p = path.join(current, entry.name);
      try {
        if (entry.isDirectory()) {
          await walk(p, depth + 1);
        } else if (entry.isFile()) {
          const st = await fs.promises.lstat(p);
          if (!st.isSymbolicLink()) {
            bytes += st.size;
          }
        }
      } catch {
        /* skip unreadable */
      }
    }
  }
  try {
    const st = await fs.promises.lstat(root);
    if (st.isSymbolicLink() || !st.isDirectory()) return 0;
  } catch {
    return 0;
  }
  await walk(root, 0);
  return bytes;
}

/**
 * @returns {Promise<number>}
 */
function httpCacheSizeBytes() {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(Number(val) || 0);
    };
    try {
      const maybePromise = session.defaultSession.getCacheSize((size) => finish(size));
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then((size) => finish(size), () => finish(0));
      }
    } catch {
      finish(0);
    }
  });
}

/**
 * @param {{ hiddenAbsolutePaths?: string[], tempRoot?: string }} opts
 */
async function getReadCacheSummary(opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const hidden = Array.isArray(safeOpts.hiddenAbsolutePaths)
    ? safeOpts.hiddenAbsolutePaths.slice(0, MAX_HIDDEN_PATHS)
    : [];
  let hiddenBytes = 0;
  let hiddenCount = 0;
  for (const raw of hidden) {
    if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) continue;
    const p = raw.trim();
    if (!p) continue;
    const sz = await folderSizeBytes(p);
    if (sz <= 0) continue;
    hiddenBytes += sz;
    hiddenCount += 1;
  }
  const httpCacheBytes = await httpCacheSizeBytes();
  const rawTempRoot = safeOpts.tempRoot;
  const tempRoot =
    typeof rawTempRoot === 'string' && !CONTROL_CHAR_RE.test(rawTempRoot) ? rawTempRoot.trim() : '';
  const tempBytes = tempRoot ? await folderSizeBytes(tempRoot) : 0;
  return {
    bytes: hiddenBytes + httpCacheBytes + tempBytes,
    hiddenCount,
    hiddenBytes,
    httpCacheBytes,
    tempBytes,
  };
}

/**
 * @param {{ hiddenAbsolutePaths?: string[], tempRoot?: string }} opts
 */
async function clearReadCache(opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const hidden = Array.isArray(safeOpts.hiddenAbsolutePaths)
    ? safeOpts.hiddenAbsolutePaths.slice(0, MAX_HIDDEN_PATHS)
    : [];
  for (const raw of hidden) {
    if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) continue;
    const p = raw.trim();
    if (!p || isSensitivePath(p) || hasUnsafeParentDir(p)) continue;
    try {
      const st = await fs.promises.lstat(p);
      if (st.isSymbolicLink()) continue;
      await fs.promises.rm(p, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    try {
      const maybePromise = session.defaultSession.clearCache(() => finish());
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(() => finish(), () => finish());
      }
    } catch {
      finish();
    }
  });
  const rawTempRoot = safeOpts.tempRoot;
  const tempRoot =
    typeof rawTempRoot === 'string' && !CONTROL_CHAR_RE.test(rawTempRoot) ? rawTempRoot.trim() : '';
  if (tempRoot && !isSensitivePath(tempRoot) && !hasUnsafeParentDir(tempRoot)) {
    try {
      const st = await fs.promises.lstat(tempRoot).catch((err) => {
        if (err && err.code === 'ENOENT') return null;
        throw err;
      });
      if (!st || !st.isSymbolicLink()) {
        await fs.promises.rm(tempRoot, { recursive: true, force: true });
        if (!hasUnsafeParentDir(tempRoot)) {
          await fs.promises.mkdir(tempRoot, { recursive: true });
        }
      }
    } catch {
      /* best-effort */
    }
  }
  return { ok: true };
}

module.exports = {
  folderSizeBytes,
  getReadCacheSummary,
  clearReadCache,
  isSensitivePath,
  MAX_WALK_DEPTH,
  MAX_WALK_ENTRIES,
  MAX_HIDDEN_PATHS,
};
