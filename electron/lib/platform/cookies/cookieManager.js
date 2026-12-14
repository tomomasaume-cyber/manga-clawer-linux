'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_COOKIE_VALUE_LENGTH = 16_384;
const MAX_COOKIE_FILE_BYTES = 2 * 1024 * 1024;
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

function ensureSafeDirSync(dirPath, errorMessage) {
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
    fs.mkdirSync(dirPath, { recursive: true });
  }
  if (!isSafeRegularDirSync(dirPath)) {
    throw new Error(errorMessage);
  }
}

// Registry is injected from main.js after all modules are loaded, avoiding circular deps.
let _registry = null;

function setRegistry(registry) {
  _registry = registry;
}

function getRegistry() {
  return _registry;
}

const FORBIDDEN_STORE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

let store = Object.create(null);
let cookieFilePath = null;

function _isLegacyAuthStoreKey(key) {
  return typeof key === 'string' && /_auth$/.test(key);
}

function _stripLegacyAuthKeys() {
  let removed = false;
  for (const key of Object.keys(store)) {
    if (_isLegacyAuthStoreKey(key)) {
      delete store[key];
      removed = true;
    }
  }
  return removed;
}

function init(userDataPath) {
  if (typeof userDataPath !== 'string' || CONTROL_CHAR_RE.test(userDataPath) || !userDataPath.trim()) {
    throw new Error('Invalid userDataPath');
  }
  const cleanUserDataPath = path.resolve(userDataPath.trim());
  const candidatePath = path.join(cleanUserDataPath, 'site-cookies.json');
  if (hasUnsafeParentDir(candidatePath)) {
    throw new Error('Invalid userDataPath: symbolic link or non-directory not allowed');
  }
  try {
    const dirStat = fs.lstatSync(cleanUserDataPath);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error('Invalid userDataPath: symbolic link or non-directory not allowed');
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  cookieFilePath = candidatePath;
  store = Object.create(null);
  try {
    const st = fs.lstatSync(candidatePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error('Refusing to read cookie file through symbolic link');
    }
    if (st.size > MAX_COOKIE_FILE_BYTES) {
      throw new Error('Cookie file exceeds maximum allowed size');
    }
    const raw = fs.readFileSync(candidatePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed)) {
        if (!FORBIDDEN_STORE_KEYS.has(k)) {
          store[k] = v;
        }
      }
    }
  } catch (err) {
    if (err instanceof SyntaxError || err.code === 'ENOENT') {
      store = Object.create(null);
    } else {
      cookieFilePath = null;
      store = Object.create(null);
      throw err;
    }
  }
  if (_stripLegacyAuthKeys()) {
    try {
      _writeDisk();
    } catch (err) {
      console.error('[CookieManager] Failed to strip leftover auth tokens:', err.message);
    }
  }
}

function get(siteId) {
  if (typeof siteId !== 'string' || FORBIDDEN_STORE_KEYS.has(siteId)) return '';
  if (!Object.prototype.hasOwnProperty.call(store, siteId)) return '';
  return typeof store[siteId] === 'string' ? store[siteId] : '';
}

function _cookieSendKey(siteId) {
  return `${siteId}_cookieSend`;
}

function isCookieSendEnabled(siteId) {
  if (typeof siteId !== 'string' || !siteId || FORBIDDEN_STORE_KEYS.has(siteId)) {
    return true;
  }
  const k = _cookieSendKey(siteId);
  if (Object.prototype.hasOwnProperty.call(store, k)) {
    return store[k] !== false;
  }
  return true;
}

/**
 * Cookie string actually sent with HTTP requests (respects send toggle).
 */
function getEffectiveCookie(siteId) {
  if (!isCookieSendEnabled(siteId)) return '';
  return get(siteId);
}

function _writeDisk() {
  if (!cookieFilePath) return;
  const dir = path.dirname(cookieFilePath);
  ensureSafeDirSync(dir, 'Refusing to write cookie file through symbolic link');
  if (hasUnsafeParentDir(cookieFilePath) || isSymlinkSync(cookieFilePath)) {
    throw new Error('Refusing to write cookie file through symbolic link');
  }
  const suffix = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = `${cookieFilePath}.tmp-${suffix}`;
  let tmpCreated = false;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    tmpCreated = true;
    if (hasUnsafeParentDir(cookieFilePath) || !isSafeRegularDirSync(dir) || isSymlinkSync(cookieFilePath)) {
      throw new Error('Refusing to write cookie file through symbolic link');
    }
    fs.renameSync(tmpPath, cookieFilePath);
  } catch (err) {
    if (tmpCreated && !isSymlinkSync(tmpPath)) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        /* ignore cleanup errors */
      }
    }
    throw err;
  }
}

/**
 * Normalize cookie input từ user:
 * - Nếu là Cookie request header (một dòng, nhiều name=value; name2=value2) → giữ nguyên
 * - Nếu là Set-Cookie response header (có attributes như expires/path/domain) → strip attributes
 * - Hỗ trợ nhiều dòng Set-Cookie
 */
function parseSetCookieInput(raw) {
  const lines = raw.split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean);

  // Nếu chỉ có 1 dòng, kiểm tra xem có phải Set-Cookie format không
  // Set-Cookie format: "name=val; expires=...; path=/; ..."
  // Cookie request format: "name=val; name2=val2; name3=val3"
  // Phân biệt: Set-Cookie có các attribute keywords sau dấu ";"
  const SET_COOKIE_ATTRS = /;\s*(expires|path|domain|max-age|samesite|secure|httponly)\b/i;

  if (lines.length === 1 && !SET_COOKIE_ATTRS.test(lines[0])) {
    // Đây là Cookie request header format → giữ nguyên
    return lines[0];
  }

  // Xử lý từng dòng như Set-Cookie header
  const pairs = [];
  for (const line of lines) {
    // Tách theo "; " lấy phần name=value đầu tiên, bỏ attributes
    const firstSegment = line.split(/;\s*/)[0].trim();
    if (!firstSegment || !firstSegment.includes('=')) continue;
    const key = firstSegment.split('=')[0].trim().toLowerCase();
    const ATTRS = ['expires', 'path', 'domain', 'max-age', 'samesite', 'secure', 'httponly'];
    if (!ATTRS.includes(key)) {
      pairs.push(firstSegment);
    }
  }

  return pairs.length > 0 ? pairs.join('; ') : raw;
}

function set(siteId, value) {
  if (typeof siteId !== 'string' || CONTROL_CHAR_RE.test(siteId)) {
    return { ok: false, error: 'Unknown siteId' };
  }
  const rawValue = value == null ? '' : String(value);
  // Strip newlines và parse Set-Cookie format nếu có
  const cleaned = parseSetCookieInput(rawValue.trim()).replace(/[\r\n]/g, '').trim();

  // Empty after trim → treat as delete
  if (!cleaned) {
    return _delete(siteId);
  }

  if (CONTROL_CHAR_RE.test(cleaned)) {
    return { ok: false, error: 'Cookie contains invalid control character' };
  }
  if (cleaned.length > MAX_COOKIE_VALUE_LENGTH) {
    return { ok: false, error: `Cookie exceeds maximum length (${MAX_COOKIE_VALUE_LENGTH} chars)` };
  }

  // Validate siteId exists in registry
  const registry = getRegistry();
  if (!registry || !registry.get(siteId) || FORBIDDEN_STORE_KEYS.has(siteId)) {
    return { ok: false, error: 'Unknown siteId' };
  }

  const hasPrev = Object.prototype.hasOwnProperty.call(store, siteId);
  const prevVal = store[siteId];
  store[siteId] = cleaned;
  try {
    _writeDisk();
  } catch (err) {
    if (hasPrev) store[siteId] = prevVal;
    else delete store[siteId];
    // Log error but NOT the cookie value
    const message = err?.message || String(err);
    console.error('[CookieManager] Failed to write cookie file:', message);
    return { ok: false, error: message };
  }
  return { ok: true };
}

function setCookieSendEnabled(siteId, enabled) {
  if (typeof siteId !== 'string' || CONTROL_CHAR_RE.test(siteId)) {
    return { ok: false, error: 'siteId phải là string không rỗng.' };
  }
  const id = siteId.trim();
  if (!id || FORBIDDEN_STORE_KEYS.has(id)) {
    return { ok: false, error: 'siteId phải là string không rỗng.' };
  }
  const registry = getRegistry();
  if (!registry || !registry.get(id)) {
    return { ok: false, error: 'Unknown siteId' };
  }
  const key = _cookieSendKey(id);
  const hasPrev = Object.prototype.hasOwnProperty.call(store, key);
  const prevVal = store[key];
  store[key] = Boolean(enabled);
  try {
    _writeDisk();
  } catch (err) {
    if (hasPrev) store[key] = prevVal;
    else delete store[key];
    console.error('[CookieManager] Failed to write cookie send flag:', err.message);
    return { ok: false, error: err.message };
  }
  return { ok: true };
}

function _delete(siteId) {
  if (typeof siteId !== 'string' || CONTROL_CHAR_RE.test(siteId)) {
    return { ok: true };
  }
  const id = siteId.trim();
  if (!id || FORBIDDEN_STORE_KEYS.has(id)) {
    return { ok: true };
  }
  const sendKey = _cookieSendKey(id);
  const authKey = `${id}_auth`;
  const snapshot = [id, sendKey, authKey].map((k) => [
    k,
    Object.prototype.hasOwnProperty.call(store, k),
    store[k],
  ]);

  delete store[id];
  delete store[sendKey];
  delete store[authKey];
  try {
    _writeDisk();
  } catch (err) {
    for (const [k, existed, prev] of snapshot) {
      if (existed) store[k] = prev;
      else delete store[k];
    }
    console.error('[CookieManager] Failed to write cookie file:', err.message);
    return { ok: false, error: err.message };
  }
  return { ok: true };
}

function getStatus() {
  const registry = getRegistry();
  const connectors = registry && registry.listConnectors ? registry.listConnectors() : [];
  const result = {};
  for (const c of connectors) {
    if (!c || typeof c.id !== 'string' || FORBIDDEN_STORE_KEYS.has(c.id)) continue;
    const val = Object.prototype.hasOwnProperty.call(store, c.id) ? store[c.id] : '';
    result[c.id] = val ? val.length : false;
    result[c.id + '_cookieSend'] = isCookieSendEnabled(c.id);
  }
  return result;
}

// Export delete under its proper name
module.exports = {
  init,
  get,
  getEffectiveCookie,
  isCookieSendEnabled,
  set,
  setCookieSendEnabled,
  delete: _delete,
  getStatus,
  setRegistry,
  MAX_COOKIE_VALUE_LENGTH,
  MAX_COOKIE_FILE_BYTES,
  // Expose for testing: reset internal state
  _reset() {
    store = Object.create(null);
    cookieFilePath = null;
  },
};
