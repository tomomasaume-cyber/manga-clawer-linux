'use strict';

/**
 * Small encrypted key/value store for Google OAuth client credentials & tokens.
 * Uses Electron safeStorage (OS keychain-backed) when available. Values are
 * never logged.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const PLAIN_PREFIX = 'PLAIN1:';
const DISALLOWED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_KEY_LENGTH = 128;
const MAX_VALUE_LENGTH = 64 * 1024;
const MAX_CRED_FILE_BYTES = 1 * 1024 * 1024;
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

function isValidKey(key) {
  return (
    typeof key === 'string'
    && key.length > 0
    && key.length <= MAX_KEY_LENGTH
    && !DISALLOWED_KEYS.has(key)
    && !CONTROL_CHAR_RE.test(key)
  );
}

function isValidStoredValue(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') {
    return !CONTROL_CHAR_RE.test(value) && Buffer.byteLength(value, 'utf8') <= MAX_VALUE_LENGTH;
  }
  return false;
}

function isSymlinkPath(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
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

function ensureSafeDirSync(dirPath, errorMessage, mkdirOptions = { recursive: true }) {
  if (hasUnsafeParentDir(dirPath)) {
    throw new Error(errorMessage);
  }
  try {
    const st = fs.lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(errorMessage);
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
    fs.mkdirSync(dirPath, mkdirOptions);
  }
  if (!isSafeRegularDirSync(dirPath)) {
    throw new Error(errorMessage);
  }
}

function createCredentialStore({ filePath, safeStorage, logger = console, maxFileBytes = MAX_CRED_FILE_BYTES } = {}) {
  if (typeof filePath === 'string' && CONTROL_CHAR_RE.test(filePath)) {
    throw new Error('Invalid credential store path');
  }
  const trimmedPath = typeof filePath === 'string' ? filePath.trim() : '';
  const resolvedFilePath = trimmedPath ? path.resolve(trimmedPath) : '';
  const parsedMax = Number(maxFileBytes);
  const fileSizeLimit = Number.isFinite(parsedMax) && parsedMax > 0
    ? Math.floor(parsedMax)
    : MAX_CRED_FILE_BYTES;
  let cache = null;

  const canEncrypt = () => {
    try {
      return Boolean(safeStorage && safeStorage.isEncryptionAvailable && safeStorage.isEncryptionAvailable());
    } catch {
      return false;
    }
  };

  function load() {
    if (cache) return cache;
    cache = Object.create(null);
    if (!resolvedFilePath) return cache;
    try {
      if (hasUnsafeParentDir(resolvedFilePath) || isSymlinkPath(path.dirname(resolvedFilePath))) return cache;
      const st = fs.lstatSync(resolvedFilePath);
      if (st.isSymbolicLink() || !st.isFile() || st.size > fileSizeLimit) return cache;
      const raw = fs.readFileSync(resolvedFilePath);
      const text = raw.toString('utf8');
      let json;
      if (text.startsWith(PLAIN_PREFIX)) {
        json = Buffer.from(text.slice(PLAIN_PREFIX.length), 'base64').toString('utf8');
      } else {
        json = safeStorage.decryptString(raw);
      }
      if (typeof json !== 'string' || Buffer.byteLength(json, 'utf8') > fileSizeLimit * 2) {
        cache = Object.create(null);
        return cache;
      }
      const parsed = JSON.parse(json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (isValidKey(k) && isValidStoredValue(v)) {
            cache[k] = v;
          }
        }
      }
    } catch {
      cache = Object.create(null);
    }
    return cache;
  }

  function persist() {
    if (!resolvedFilePath) return;
    const parentDir = path.dirname(resolvedFilePath);
    if (hasUnsafeParentDir(resolvedFilePath) || isSymlinkPath(parentDir)) {
      throw new Error('Refusing to access symlinked credential store directory');
    }
    if (isSymlinkPath(resolvedFilePath)) {
      throw new Error('Refusing to modify symlinked credential store');
    }
    const data = load();
    const keys = Object.keys(data);
    if (!keys.length) {
      try {
        fs.rmSync(resolvedFilePath, { force: true });
      } catch {
        /* ignore */
      }
      return;
    }
    ensureSafeDirSync(
      parentDir,
      'Refusing to modify symlinked or non-directory credential store',
      { recursive: true, mode: 0o700 }
    );
    if (isSymlinkPath(resolvedFilePath)) {
      throw new Error('Refusing to modify symlinked credential store');
    }
    const plain = {};
    for (const k of keys) {
      if (isValidKey(k) && isValidStoredValue(data[k])) plain[k] = data[k];
    }
    const json = JSON.stringify(plain);
    let payload;
    if (canEncrypt()) {
      payload = safeStorage.encryptString(json);
    } else {
      if (logger && logger.warn) logger.warn('[gdrive] safeStorage unavailable — credentials stored obfuscated only');
      payload = Buffer.from(PLAIN_PREFIX + Buffer.from(json, 'utf8').toString('base64'), 'utf8');
    }
    const tmp = `${resolvedFilePath}.part-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    try {
      fs.writeFileSync(tmp, payload, { mode: 0o600, flag: 'wx' });
      if (!isSafeRegularDirSync(parentDir) || isSymlinkPath(resolvedFilePath)) {
        throw new Error('Refusing to modify symlinked or non-directory credential store');
      }
      fs.renameSync(tmp, resolvedFilePath);
      if (process.platform !== 'win32') {
        try { fs.chmodSync(resolvedFilePath, 0o600); } catch { /* ignore */ }
      }
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch {}
      throw err;
    }
  }

  return {
    get(key) {
      if (!isValidKey(key)) return null;
      const data = load();
      if (!Object.prototype.hasOwnProperty.call(data, key)) return null;
      const v = data[key];
      return v === undefined || v === null || v === '' ? null : v;
    },
    set(key, value) {
      if (!isValidKey(key)) return;
      if (!isValidStoredValue(value)) {
        throw new Error('Invalid credential value');
      }
      load()[key] = value;
      persist();
    },
    delete(key) {
      if (!isValidKey(key)) return;
      delete load()[key];
      persist();
    },
    clear() {
      cache = Object.create(null);
      persist();
    },
  };
}

module.exports = { createCredentialStore, MAX_CRED_FILE_BYTES, MAX_VALUE_LENGTH };
