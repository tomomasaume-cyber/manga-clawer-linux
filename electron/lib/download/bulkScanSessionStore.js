'use strict';

/**
 * Persist bulk-scan sessions under Electron userData (survives restarts;
 * not tied to renderer localStorage origin / quota).
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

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

const FILENAME = 'bulk-scan-sessions.json';
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_STORE_BYTES = 10 * 1024 * 1024;
const MAX_SITE_ID_LEN = 128;

const DISALLOWED_SITE_IDS = new Set(['__proto__', 'constructor', 'prototype']);

function isSafeDirPath(userDataPath) {
  return (
    typeof userDataPath === 'string'
    && !CONTROL_CHAR_RE.test(userDataPath)
    && userDataPath.trim().length > 0
  );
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

function sanitizeSessionsMap(obj) {
  const clean = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return clean;
  }
  for (const key of Object.keys(obj)) {
    if (!DISALLOWED_SITE_IDS.has(key)) {
      clean[key] = obj[key];
    }
  }
  return clean;
}

function storePath(userDataPath) {
  return path.join(String(userDataPath || ''), FILENAME);
}

function readAll(userDataPath) {
  if (!isSafeDirPath(userDataPath)) return {};
  const dir = path.resolve(userDataPath.trim());
  if (hasUnsafeParentDir(dir) || isSymlinkSync(dir)) return {};
  const targetPath = storePath(dir);
  if (hasUnsafeParentDir(targetPath)) return {};
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_STORE_BYTES) {
      return {};
    }
    const raw = fs.readFileSync(targetPath, 'utf8');
    const obj = JSON.parse(raw);
    return sanitizeSessionsMap(obj);
  } catch {
    return {};
  }
}

function writeAll(userDataPath, sessions) {
  if (!isSafeDirPath(userDataPath)) return false;
  const dir = path.resolve(userDataPath.trim());
  if (hasUnsafeParentDir(dir) || isSymlinkSync(dir)) return false;
  const targetPath = storePath(dir);
  if (hasUnsafeParentDir(targetPath) || isSymlinkSync(targetPath)) return false;
  const tmpPath = `${targetPath}.part-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  let tmpCreated = false;
  try {
    try {
      const preDirStat = fs.lstatSync(dir);
      if (preDirStat.isSymbolicLink() || !preDirStat.isDirectory()) return false;
    } catch (statErr) {
      if (!statErr || statErr.code !== 'ENOENT') return false;
      fs.mkdirSync(dir, { recursive: true });
    }
    if (!isSafeRegularDirSync(dir) || hasUnsafeParentDir(targetPath) || isSymlinkSync(targetPath)) return false;
    const safeSessions = sanitizeSessionsMap(sessions);
    fs.writeFileSync(tmpPath, JSON.stringify(safeSessions, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    tmpCreated = true;
    if (!isSafeRegularDirSync(dir) || hasUnsafeParentDir(targetPath) || isSymlinkSync(targetPath)) {
      throw new Error('Unsafe bulk-scan session store target');
    }
    fs.renameSync(tmpPath, targetPath);
    return true;
  } catch {
    if (tmpCreated && !isSymlinkSync(tmpPath)) {
      try { fs.rmSync(tmpPath, { force: true }); } catch {}
    }
    return false;
  }
}

/**
 * @param {string} userDataPath
 * @param {string} siteId
 * @param {{ scannedAt?: string, items?: array, selectedUrls?: string[] }} session
 * @returns {{ ok: boolean, sessions?: object, error?: string }}
 */
function saveSession(userDataPath, siteId, session) {
  if (!isSafeDirPath(userDataPath)) {
    return { ok: false, error: 'Invalid userDataPath' };
  }
  if (typeof siteId !== 'string' || CONTROL_CHAR_RE.test(siteId)) {
    return { ok: false, error: 'Invalid siteId' };
  }
  const id = siteId.trim();
  if (!id) return { ok: false, error: 'Missing siteId' };
  if (id.length > MAX_SITE_ID_LEN || DISALLOWED_SITE_IDS.has(id)) {
    return { ok: false, error: 'Invalid siteId' };
  }
  const all = readAll(userDataPath);
  const prevEntry = Object.prototype.hasOwnProperty.call(all, id) ? all[id] : null;
  const nextItems = Array.isArray(session?.items) ? session.items : [];
  const prevItems = Array.isArray(prevEntry?.items) ? prevEntry.items : [];
  if (!nextItems.length && prevItems.length) {
    return { ok: false, error: 'Refusing to overwrite non-empty session with empty items', sessions: all };
  }
  all[id] = {
    scannedAt: session?.scannedAt || new Date().toISOString(),
    items: nextItems,
    selectedUrls: Array.isArray(session?.selectedUrls) ? session.selectedUrls : [],
  };
  if (!writeAll(userDataPath, all)) {
    return { ok: false, error: 'Failed to write bulk-scan-sessions.json' };
  }
  return { ok: true, sessions: all };
}

module.exports = {
  FILENAME,
  storePath,
  readAll,
  writeAll,
  saveSession,
};
