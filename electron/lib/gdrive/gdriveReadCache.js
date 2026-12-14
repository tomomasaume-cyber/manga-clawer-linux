'use strict';

/**
 * Size-bounded LRU cache of downloaded ebook/comic files used for "read online".
 * LRU order is file mtime (touched on every hit).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CACHE_EXT_RE = /\.(cbz|mobi|pdf|epub|zip|cbr)$/i;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024;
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

function isSymlinkSync(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function isSafeRegularDirSync(p) {
  try {
    if (hasUnsafeParentDir(p)) return false;
    const st = fs.lstatSync(p);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function extFor(name) {
  const m = CACHE_EXT_RE.exec(String(name || ''));
  return m ? `.${m[1].toLowerCase()}` : '.cbz';
}

function parseCacheFileName(fileName) {
  const base = path.basename(String(fileName || '').trim());
  const m = CACHE_EXT_RE.exec(base);
  if (!m) return null;
  const format = m[1].toLowerCase();
  const stem = base.slice(0, base.length - m[0].length);
  const sepIdx = stem.lastIndexOf('-');
  const fileId = sepIdx > 0 ? stem.slice(0, sepIdx) : '';
  return { fileId, format };
}

function isPathInsideDir(targetPath, dirPath) {
  if (typeof targetPath !== 'string' || typeof dirPath !== 'string') return false;
  if (CONTROL_CHAR_RE.test(targetPath) || CONTROL_CHAR_RE.test(dirPath)) return false;
  const rawTarget = targetPath.trim().replace(/\\/g, '/');
  const rawDir = dirPath.trim().replace(/\\/g, '/');
  if (!rawTarget || !rawDir) return false;
  const resolvedTarget = path.resolve(rawTarget);
  const resolvedDir = path.resolve(rawDir);
  const normTarget = process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget;
  const normDir = process.platform === 'win32' ? resolvedDir.toLowerCase() : resolvedDir;
  const rel = path.relative(normDir, normTarget);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !path.isAbsolute(rel))
  );
}

function createReadCache(opts) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const { dir, maxBytes = DEFAULT_MAX_BYTES, download } = safeOpts;
  if (typeof dir !== 'string' || CONTROL_CHAR_RE.test(dir) || !dir.trim()) {
    throw new Error('Invalid cache dir');
  }
  const cleanDir = dir.trim();
  const resolvedCacheDir = path.resolve(cleanDir);
  const inflight = new Map();
  const parsedMax = Number(maxBytes);
  let limit = Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : DEFAULT_MAX_BYTES;

  /** Cache files are versioned so a Drive "replace" (same fileId, new content) is never served stale. */
  const versionTag = ({ md5, modifiedTime, size }) => {
    const raw = String(md5 || modifiedTime || size || 'v');
    return raw.replace(/[^A-Za-z0-9]/g, '').slice(0, 40) || 'v';
  };
  const fileFor = (vol) => path.join(resolvedCacheDir, `${vol.fileId}-${versionTag(vol)}${extFor(vol.name)}`);

  function removeOtherVersions(fileId, keepPath) {
    if (!isSafeRegularDirSync(resolvedCacheDir)) return;
    for (const entry of fs.readdirSync(resolvedCacheDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      const p = path.join(resolvedCacheDir, entry.name);
      if (p !== keepPath && entry.name.startsWith(`${fileId}-`) && CACHE_EXT_RE.test(entry.name)) {
        try {
          const st = fs.lstatSync(p);
          if (!st.isSymbolicLink() && st.isFile()) fs.unlinkSync(p);
        } catch {
          /* ignore */
        }
      }
    }
  }

  function listFiles() {
    if (!isSafeRegularDirSync(resolvedCacheDir)) return [];
    const results = [];
    for (const n of fs.readdirSync(resolvedCacheDir)) {
      if (!CACHE_EXT_RE.test(n)) continue;
      const p = path.join(resolvedCacheDir, n);
      try {
        const st = fs.lstatSync(p);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        results.push({ path: p, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        /* ignore unreadable */
      }
    }
    return results;
  }

  function usage() {
    const files = listFiles();
    return { bytes: files.reduce((a, f) => a + f.size, 0), files: files.length };
  }

  function listEntries() {
    if (!isSafeRegularDirSync(resolvedCacheDir)) return [];
    const entries = [];
    for (const n of fs.readdirSync(resolvedCacheDir)) {
      const parsed = parseCacheFileName(n);
      if (!parsed) continue;
      const p = path.join(resolvedCacheDir, n);
      try {
        const st = fs.lstatSync(p);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        entries.push({
          fileId: parsed.fileId,
          fileName: n,
          path: p,
          size: st.size,
          mtimeMs: st.mtimeMs,
          format: parsed.format,
        });
      } catch {
        /* ignore unreadable */
      }
    }
    return entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  function removeFile(targetPath) {
    if (typeof targetPath !== 'string' || CONTROL_CHAR_RE.test(targetPath)) {
      return { ok: false, error: 'invalid-path' };
    }
    const raw = targetPath.trim();
    if (!raw) return { ok: false, error: 'missing' };
    if (!isSafeRegularDirSync(resolvedCacheDir)) {
      return { ok: false, error: 'invalid-path' };
    }
    const resolved = path.resolve(raw);
    if (!isPathInsideDir(resolved, resolvedCacheDir) || resolved === resolvedCacheDir) {
      return { ok: false, error: 'invalid-path' };
    }
    if (!CACHE_EXT_RE.test(path.basename(resolved))) {
      return { ok: false, error: 'invalid-ext' };
    }
    try {
      let lstat;
      try {
        lstat = fs.lstatSync(resolved);
      } catch (e) {
        if (e && e.code === 'ENOENT') {
          return { ok: true, removedPath: resolved };
        }
        return { ok: false, error: 'invalid-path' };
      }
      if (lstat.isSymbolicLink() || lstat.isDirectory()) {
        return { ok: false, error: 'invalid-path' };
      }
      const realDir = fs.realpathSync(resolvedCacheDir);
      const realTarget = fs.realpathSync(resolved);
      if (!isPathInsideDir(realTarget, realDir) || realTarget === realDir) {
        return { ok: false, error: 'invalid-path' };
      }
      fs.unlinkSync(resolved);
      return { ok: true, removedPath: resolved };
    } catch (e) {
      if (e && e.code === 'ENOENT') {
        return { ok: false, error: 'invalid-path' };
      }
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  function evict(keepPath) {
    const files = listFiles().sort((a, b) => a.mtimeMs - b.mtimeMs);
    let total = files.reduce((a, f) => a + f.size, 0);
    for (const f of files) {
      if (total <= limit) break;
      if (f.path === keepPath) continue;
      try {
        const st = fs.lstatSync(f.path);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        fs.unlinkSync(f.path);
        total -= f.size;
      } catch {
        /* ignore */
      }
    }
  }

  async function ensure(vol, opts) {
    const safeVol = vol && typeof vol === 'object' ? vol : {};
    const { fileId, name = '', size = 0, md5 = null, modifiedTime = null } = safeVol;
    const { onProgress, signal } = opts && typeof opts === 'object' ? opts : {};
    if (typeof fileId !== 'string' || !ID_RE.test(fileId) || FORBIDDEN_KEYS.has(fileId)) {
      throw new Error('Invalid fileId');
    }
    if (isSymlinkSync(resolvedCacheDir) || hasUnsafeParentDir(resolvedCacheDir)) {
      throw new Error('Refusing to use symlinked cache directory');
    }
    const target = fileFor({ fileId, name, size, md5, modifiedTime });
    if (inflight.has(target)) return inflight.get(target);
    const job = (async () => {
      try {
        const dirStat = fs.lstatSync(resolvedCacheDir);
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
          throw new Error('Refusing to use symlinked or invalid cache directory');
        }
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
        fs.mkdirSync(resolvedCacheDir, { recursive: true });
      }
      if (!isSafeRegularDirSync(resolvedCacheDir)) {
        throw new Error('Refusing to use symlinked or invalid cache directory');
      }
      let existingStat = null;
      try {
        existingStat = fs.lstatSync(target);
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
      if (existingStat) {
        if (existingStat.isSymbolicLink() || existingStat.isDirectory()) {
          throw new Error('Refusing to use symlinked or non-file cache entry');
        }
        if (!size || existingStat.size === Number(size)) {
          const t = new Date();
          fs.utimesSync(target, t, t);
          return target;
        }
        fs.unlinkSync(target);
      }
      await download(fileId, target, { expectedSize: Number(size) || 0, expectedMd5: md5, onProgress, signal });
      if (!isSafeRegularDirSync(resolvedCacheDir)) {
        throw new Error('Refusing to use symlinked or invalid cache directory');
      }
      let downloadedStat = null;
      try {
        downloadedStat = fs.lstatSync(target);
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
      if (downloadedStat && (downloadedStat.isSymbolicLink() || !downloadedStat.isFile())) {
        throw new Error('Refusing to use symlinked or non-file cache entry');
      }
      removeOtherVersions(fileId, target);
      evict(target);
      return target;
    })().finally(() => inflight.delete(target));
    inflight.set(target, job);
    return job;
  }

  function clear() {
    if (!isSafeRegularDirSync(resolvedCacheDir)) {
      return { removedPaths: [] };
    }
    const removedPaths = [];
    for (const f of listFiles()) {
      try {
        const st = fs.lstatSync(f.path);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        fs.unlinkSync(f.path);
        removedPaths.push(f.path);
      } catch {
        /* ignore */
      }
    }
    for (const entry of fs.readdirSync(resolvedCacheDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      if (entry.name.endsWith('.part')) {
        const partPath = path.join(resolvedCacheDir, entry.name);
        try {
          const st = fs.lstatSync(partPath);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          fs.unlinkSync(partPath);
          removedPaths.push(partPath);
        } catch {
          /* ignore */
        }
      }
    }
    return { removedPaths };
  }

  return {
    dir: resolvedCacheDir,
    ensure,
    usage,
    listEntries,
    removeFile,
    maxBytes: () => limit,
    clear,
    setMaxBytes(bytes) {
      const num = Number(bytes);
      const safe = Number.isFinite(num) && num > 0 ? num : DEFAULT_MAX_BYTES;
      limit = Math.max(100 * 1024 * 1024, safe);
      evict(null);
    },
  };
}

module.exports = { createReadCache, DEFAULT_MAX_BYTES, isPathInsideDir, parseCacheFileName };
