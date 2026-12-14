'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');

const MAX_CACHE_BYTES = 20 * 1024 * 1024;
const MAX_ENTRIES = 20000;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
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

function isSafeRegularDirSync(dirPath) {
  try {
    const st = fs.lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory() && !hasUnsafeParentDir(dirPath);
  } catch {
    return false;
  }
}

function normalizeCacheKey(mangaDirAbs) {
  if (typeof mangaDirAbs !== 'string' || CONTROL_CHAR_RE.test(mangaDirAbs)) return '';
  const trimmed = mangaDirAbs.trim();
  if (!trimmed) return '';
  return path.resolve(trimmed);
}

function resolveDefaultCacheFilePath() {
  try {
    const { app } = require('electron');
    if (app && typeof app.getPath === 'function') {
      return path.join(app.getPath('userData'), 'library-scan-cache.json');
    }
  } catch {
    /* not in electron main */
  }
  return path.join(os.tmpdir(), 'manga-crawler-library-scan-cache.json');
}

class LibraryScanCache {
  constructor(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    if (opts.filePath !== undefined && opts.filePath !== null) {
      this.filePath =
        typeof opts.filePath === 'string' && !CONTROL_CHAR_RE.test(opts.filePath) && opts.filePath.trim()
          ? opts.filePath.trim()
          : '';
    } else {
      this.filePath = resolveDefaultCacheFilePath();
    }
    this.map = new Map();
    this.flushTimer = null;
    this.loaded = false;
  }

  loadFromDisk() {
    this.loaded = true;
    if (!this.filePath || hasUnsafeParentDir(this.filePath)) {
      return;
    }
    let st;
    try {
      st = fs.lstatSync(this.filePath);
    } catch {
      return;
    }
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size > MAX_CACHE_BYTES) {
      return;
    }
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const data = JSON.parse(raw);
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        for (const [key, val] of Object.entries(data)) {
          if (UNSAFE_KEYS.has(key) || !String(key).trim()) continue;
          if (this.map.size >= MAX_ENTRIES) break;
          if (
            val &&
            typeof val === 'object' &&
            !Array.isArray(val) &&
            val.item &&
            typeof val.item === 'object' &&
            !Array.isArray(val.item)
          ) {
            this.map.set(key, val);
          }
        }
      }
    } catch {
      /* ignore corrupted cache */
    }
  }

  ensureLoaded() {
    if (!this.loaded) {
      this.loadFromDisk();
    }
  }

  get(mangaDirAbs, currentDirMtimeMs, currentDbMtimeMs) {
    this.ensureLoaded();
    const key = normalizeCacheKey(mangaDirAbs);
    if (!key) return null;
    const cached = this.map.get(key);
    if (!cached) return null;

    if (
      cached.dirMtimeMs === currentDirMtimeMs &&
      cached.dbMtimeMs === currentDbMtimeMs
    ) {
      return cached.item ? { ...cached.item } : null;
    }
    return null;
  }

  set(mangaDirAbs, dirMtimeMs, dbMtimeMs, item) {
    this.ensureLoaded();
    const key = normalizeCacheKey(mangaDirAbs);
    if (!key || UNSAFE_KEYS.has(key)) return;
    if (!this.map.has(key) && this.map.size >= MAX_ENTRIES) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey);
      }
    }
    this.map.set(key, {
      dirMtimeMs,
      dbMtimeMs,
      item: item && typeof item === 'object' && !Array.isArray(item) ? { ...item } : item,
    });
    this.scheduleFlush();
  }

  invalidate(mangaDirAbs) {
    this.ensureLoaded();
    const key = normalizeCacheKey(mangaDirAbs);
    if (!key) return;
    if (this.map.delete(key)) {
      this.scheduleFlush();
    }
  }

  clear() {
    this.ensureLoaded();
    this.map.clear();
    this.scheduleFlush();
  }

  scheduleFlush(delayMs = 500) {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushNow();
    }, delayMs);
    if (typeof this.flushTimer.unref === 'function') {
      this.flushTimer.unref();
    }
  }

  flushNow() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.filePath || hasUnsafeParentDir(this.filePath)) return;
    let tmpFile = null;
    try {
      const dir = path.dirname(this.filePath);
      try {
        const dirStat = fs.lstatSync(dir);
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
          return;
        }
      } catch (err) {
        if (!err || err.code !== 'ENOENT') return;
        fs.mkdirSync(dir, { recursive: true });
      }
      if (hasUnsafeParentDir(this.filePath) || !isSafeRegularDirSync(dir) || isSymlinkSync(this.filePath)) {
        return;
      }
      const obj = Object.create(null);
      for (const [key, val] of this.map.entries()) {
        if (UNSAFE_KEYS.has(key)) continue;
        obj[key] = val;
      }
      tmpFile = `${this.filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}`;
      fs.writeFileSync(tmpFile, JSON.stringify(obj), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      if (hasUnsafeParentDir(this.filePath) || !isSafeRegularDirSync(dir) || isSymlinkSync(this.filePath)) {
        throw new Error('Unsafe scan cache target');
      }
      fs.renameSync(tmpFile, this.filePath);
      tmpFile = null;
    } catch {
      if (tmpFile) {
        try {
          if (!isSymlinkSync(tmpFile) && fs.existsSync(tmpFile)) {
            fs.unlinkSync(tmpFile);
          }
        } catch {
          /* ignore cleanup failure */
        }
      }
    }
  }
}

const defaultInstance = new LibraryScanCache();

module.exports = {
  LibraryScanCache,
  defaultLibraryScanCache: defaultInstance,
  MAX_CACHE_BYTES,
  MAX_ENTRIES,
};
