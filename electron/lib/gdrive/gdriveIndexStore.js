'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { DEFAULT_SHEET_URL } = require('./gdriveMetadataProviders');

const FILE_NAME = 'index.json.gz';
const INDEXER_VERSION = 4;
const MAX_INDEX_DECOMPRESSED_BYTES = 128 * 1024 * 1024;
const MAX_INDEX_COMPRESSED_BYTES = 64 * 1024 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DISALLOWED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_SANITIZE_DEPTH = 32;

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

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

function isSymlinkPath(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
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

function sanitizePlainValue(value, depth = 0) {
  if (depth > MAX_SANITIZE_DEPTH) return undefined;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizePlainValue(item, depth + 1));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (DISALLOWED_KEYS.has(k)) continue;
    const sanitized = sanitizePlainValue(v, depth + 1);
    if (sanitized !== undefined) {
      out[k] = sanitized;
    }
  }
  return out;
}

function defaultMetadataSettings() {
  return {
    sheetUrl: DEFAULT_SHEET_URL,
    useSheet: true,
    useOnline: true,
  };
}

function emptyState() {
  return {
    schema: 1,
    sources: [],
    drive: { items: {}, changesPageToken: null, lastSyncAt: 0, lastFullScanAt: 0, indexerVersion: 0, scanCheckpoints: {} },
    catalogs: {},
    access: {},
    updates: [],
    metadata: {},
    metadataSettings: defaultMetadataSettings(),
  };
}

function withDefaults(raw) {
  const base = emptyState();
  const s = isPlainObject(raw) ? sanitizePlainValue(raw) : {};
  const driveObj = isPlainObject(s.drive) ? s.drive : {};
  return {
    ...base,
    ...s,
    sources: Array.isArray(s.sources) ? s.sources : [],
    drive: {
      ...base.drive,
      ...driveObj,
      items: isPlainObject(driveObj.items) ? driveObj.items : {},
      scanCheckpoints: isPlainObject(driveObj.scanCheckpoints) ? driveObj.scanCheckpoints : {},
    },
    catalogs: isPlainObject(s.catalogs) ? s.catalogs : {},
    access: isPlainObject(s.access) ? s.access : {},
    updates: Array.isArray(s.updates) ? s.updates : [],
    metadata: isPlainObject(s.metadata) ? s.metadata : {},
    metadataSettings: {
      ...base.metadataSettings,
      ...(isPlainObject(s.metadataSettings) ? s.metadataSettings : {}),
    },
  };
}

function createIndexStore({
  dir,
  maxDecompressedBytes = MAX_INDEX_DECOMPRESSED_BYTES,
  maxCompressedBytes = MAX_INDEX_COMPRESSED_BYTES,
} = {}) {
  if (typeof dir !== 'string' || CONTROL_CHAR_RE.test(dir) || !dir.trim()) {
    throw new Error('Invalid index store directory');
  }
  const resolvedDir = path.resolve(dir.trim());
  const filePath = path.join(resolvedDir, FILE_NAME);
  const parsedLimit = Number(maxDecompressedBytes);
  const decompressedLimit = Number.isFinite(parsedLimit) && parsedLimit > 0
    ? Math.floor(parsedLimit)
    : MAX_INDEX_DECOMPRESSED_BYTES;
  const parsedCompressedLimit = Number(maxCompressedBytes);
  const compressedLimit = Number.isFinite(parsedCompressedLimit) && parsedCompressedLimit > 0
    ? Math.floor(parsedCompressedLimit)
    : MAX_INDEX_COMPRESSED_BYTES;

  return {
    filePath,
    load() {
      if (isSymlinkPath(resolvedDir) || hasUnsafeParentDir(filePath)) return emptyState();
      let st;
      try {
        st = fs.lstatSync(filePath);
      } catch {
        return emptyState();
      }
      if (st.isSymbolicLink() || !st.isFile() || st.size > compressedLimit) {
        return emptyState();
      }
      try {
        const json = zlib.gunzipSync(fs.readFileSync(filePath), { maxOutputLength: decompressedLimit }).toString('utf8');
        return withDefaults(JSON.parse(json));
      } catch {
        try {
          if (!hasUnsafeParentDir(filePath) && isSafeRegularDirSync(resolvedDir) && !isSymlinkPath(filePath)) {
            fs.renameSync(filePath, `${filePath}.corrupt-${Date.now()}`);
          }
        } catch {
          /* ignore */
        }
        return emptyState();
      }
    },
    save(state) {
      if (!isPlainObject(state)) {
        throw new TypeError('Index state must be a plain object');
      }
      ensureSafeDirSync(resolvedDir, 'Refusing to write index store through symlink or non-directory');
      if (hasUnsafeParentDir(filePath) || isSymlinkPath(filePath)) {
        throw new Error('Refusing to write index store through symlink');
      }
      const safeState = sanitizePlainValue(state);
      const tmp = `${filePath}.part-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
      try {
        fs.writeFileSync(tmp, zlib.gzipSync(Buffer.from(JSON.stringify(safeState), 'utf8')), { flag: 'wx', mode: 0o600 });
        if (hasUnsafeParentDir(filePath) || !isSafeRegularDirSync(resolvedDir) || isSymlinkPath(filePath)) {
          throw new Error('Refusing to write index store through symlink or non-directory');
        }
        fs.renameSync(tmp, filePath);
      } catch (err) {
        try {
          if (!isSymlinkPath(tmp)) fs.rmSync(tmp, { force: true });
        } catch {}
        throw err;
      }
    },
  };
}

module.exports = {
  createIndexStore,
  emptyState,
  withDefaults,
  INDEXER_VERSION,
  MAX_INDEX_DECOMPRESSED_BYTES,
  MAX_INDEX_COMPRESSED_BYTES,
};
