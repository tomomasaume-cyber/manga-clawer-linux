'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const MAX_SETTINGS_BYTES = 10 * 1024 * 1024;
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

function sanitizePlainObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const clean = {};
  for (const [key, val] of Object.entries(obj)) {
    if (UNSAFE_KEYS.has(key)) continue;
    clean[key] = val;
  }
  return clean;
}

/**
 * Cached, atomic JSON settings store using temp-file + rename writes.
 * Prevents settings corruption on abrupt termination and avoids redundant sync disk reads.
 */
function createSettingsStore(resolveFilePath) {
  let cachedSettings = null;
  let writeSeq = 0;

  function getPath() {
    try {
      const raw = typeof resolveFilePath === 'function' ? resolveFilePath() : resolveFilePath;
      if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return '';
      return raw.trim();
    } catch {
      return '';
    }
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

  function readSettings() {
    if (cachedSettings !== null) {
      return { ...cachedSettings };
    }
    const targetPath = getPath();
    if (!targetPath || hasUnsafeParentDir(targetPath) || isSymlinkSync(path.dirname(targetPath))) {
      cachedSettings = {};
      return {};
    }
    let st;
    try {
      st = fs.lstatSync(targetPath);
    } catch {
      cachedSettings = {};
      return {};
    }
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size > MAX_SETTINGS_BYTES) {
      cachedSettings = {};
      return {};
    }
    try {
      const raw = fs.readFileSync(targetPath, 'utf8');
      const parsed = JSON.parse(raw);
      cachedSettings = sanitizePlainObject(parsed);
    } catch {
      cachedSettings = {};
    }
    return { ...cachedSettings };
  }

  function writeSettings(partial) {
    const targetPath = getPath();
    if (!targetPath) return {};
    assertWritableTarget(targetPath);

    const current = readSettings();
    const safePartial = sanitizePlainObject(partial);
    const next = { ...current, ...safePartial };
    const serialized = JSON.stringify(next, null, 2);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_SETTINGS_BYTES) {
      throw new Error('Settings payload exceeds maximum allowed size');
    }

    const dir = path.dirname(targetPath);
    ensureSafeDirSync(dir, 'Refusing to write inside symlinked directory');
    assertWritableTarget(targetPath);

    writeSeq += 1;
    const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.${writeSeq}.tmp`;
    let tmpCreated = false;
    try {
      fs.writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      tmpCreated = true;
      assertWritableTarget(targetPath);
      fs.renameSync(tmpPath, targetPath);
    } catch (err) {
      // Cleanup temp file if created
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
      // Fallback for locked file handles on Windows
      assertWritableTarget(targetPath);
      fs.writeFileSync(targetPath, serialized, { encoding: 'utf8', mode: 0o600 });
    }

    cachedSettings = next;
    return { ...next };
  }

  function invalidateCache() {
    cachedSettings = null;
  }

  return {
    readSettings,
    writeSettings,
    invalidateCache,
  };
}

module.exports = { createSettingsStore, MAX_SETTINGS_BYTES };
