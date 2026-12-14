'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const logger = require('../../shared/logger');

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

const BLOB_FIELDS = ['cleanDataUrl', 'originalDataUrl', 'translatedImageDataUrl', 'dataUrl'];
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const ALLOWED_IMAGE_MIME_RE = /^image\/(?:png|jpeg|jpg|webp|gif|avif|bmp)$/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_BLOB_BYTES = 50 * 1024 * 1024;
const MAX_BLOB_DATA_URL_CHARS = Math.ceil((MAX_BLOB_BYTES * 4) / 3) + 128;
const MAX_META_BYTES = 64 * 1024;

function isSafeDirPath(dir) {
  return typeof dir === 'string' && !CONTROL_CHAR_RE.test(dir) && dir.trim().length > 0;
}

function isSymlinkSync(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function isValidBlobHash(hash) {
  return typeof hash === 'string' && SHA256_HEX_RE.test(hash);
}

function isContainedRel(rel) {
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Sanitize image MIME type so non-image or active (SVG/HTML) types are rejected/neutralized.
 */
function sanitizeImageMime(mime) {
  const normalized = String(mime || '').trim().toLowerCase();
  if (ALLOWED_IMAGE_MIME_RE.test(normalized)) {
    return normalized;
  }
  return null;
}

/**
 * Atomically write a buffer or UTF-8 string via temp file + rename.
 */
function writeFileAtomicSync(targetPath, data, encoding) {
  const parentDir = path.dirname(targetPath);
  if (hasUnsafeParentDir(targetPath) || isSymlinkSync(parentDir) || isSymlinkSync(targetPath)) {
    throw new Error('Refusing to overwrite symlink target');
  }
  const tmpPath = `${targetPath}.part-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  let tmpCreated = false;
  try {
    const writeOpts = encoding
      ? { encoding, mode: 0o600, flag: 'wx' }
      : { mode: 0o600, flag: 'wx' };
    fs.writeFileSync(tmpPath, data, writeOpts);
    tmpCreated = true;
    if (hasUnsafeParentDir(targetPath) || isSymlinkSync(parentDir) || isSymlinkSync(targetPath)) {
      throw new Error('Refusing to overwrite symlink target');
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    if (tmpCreated && !isSymlinkSync(tmpPath)) {
      try { fs.rmSync(tmpPath, { force: true }); } catch (_) {}
    }
    throw err;
  }
}

/**
 * Tính SHA-256 hash cho content string.
 * @param {string} content
 * @returns {string} hex hash
 */
function hashContent(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

/**
 * Trích xuất blob data từ dataUrl, lưu vào blobs/ folder, trả về blob reference.
 */
function storeBlobFromDataUrl(dataUrl, blobsDir) {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  if (!dataUrl.startsWith('data:')) return null;
  if (dataUrl.length > MAX_BLOB_DATA_URL_CHARS) return null;
  if (!isSafeDirPath(blobsDir)) return null;
  const cleanBlobsDir = path.resolve(blobsDir.trim());
  if (isSymlinkSync(cleanBlobsDir) || hasUnsafeParentDir(path.join(cleanBlobsDir, '__probe__'))) return null;

  try {
    const base64Match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
    if (!base64Match) return null;

    const mimeType = sanitizeImageMime(base64Match[1]);
    if (!mimeType) {
      logger.warn(`[StudioSession] Rejected unsafe blob MIME type: ${base64Match[1]}`);
      return null;
    }
    const base64Data = base64Match[2];
    const buffer = Buffer.from(base64Data, 'base64');
    if (buffer.length > MAX_BLOB_BYTES) {
      logger.warn('[StudioSession] Rejected oversized blob payload');
      return null;
    }

    const hash = hashContent(base64Data);

    fs.mkdirSync(cleanBlobsDir, { recursive: true });
    if (isSymlinkSync(cleanBlobsDir)) return null;

    const blobPath = path.join(cleanBlobsDir, `${hash}.bin`);
    if (isSymlinkSync(blobPath)) {
      logger.warn(`[StudioSession] Blocked symlink blob write target: ${hash}`);
      return null;
    }
    if (!fs.existsSync(blobPath)) {
      writeFileAtomicSync(blobPath, buffer);
    }

    const metaPath = path.join(cleanBlobsDir, `${hash}.meta`);
    if (isSymlinkSync(metaPath)) {
      logger.warn(`[StudioSession] Blocked symlink meta write target: ${hash}`);
      return null;
    }
    if (!fs.existsSync(metaPath)) {
      writeFileAtomicSync(metaPath, JSON.stringify({ mime: mimeType }), 'utf-8');
    }

    return `blob://${hash}`;
  } catch (err) {
    logger.warn('[StudioSession] storeBlobFromDataUrl error:', err.message);
    return null;
  }
}

/**
 * Resolve blob reference -> dataUrl.
 */
function resolveBlobRef(ref, blobsDir) {
  if (!ref || typeof ref !== 'string' || !ref.startsWith('blob://')) return ref || null;
  if (!isSafeDirPath(blobsDir)) return null;
  const cleanBlobsDir = path.resolve(blobsDir.trim());
  if (isSymlinkSync(cleanBlobsDir) || hasUnsafeParentDir(path.join(cleanBlobsDir, '__probe__'))) return null;

  try {
    const hash = ref.slice('blob://'.length);
    if (!isValidBlobHash(hash)) {
      logger.warn(`[StudioSession] Invalid blob reference blocked: ${ref}`);
      return null;
    }

    const blobPath = path.join(cleanBlobsDir, `${hash}.bin`);
    let blobStat = null;
    try {
      blobStat = fs.lstatSync(blobPath);
    } catch {
      blobStat = null;
    }
    if (!blobStat) {
      logger.warn(`[StudioSession] Blob not found: ${hash}`);
      return null;
    }
    if (blobStat.isSymbolicLink() || !blobStat.isFile()) {
      logger.warn(`[StudioSession] Blocked symlink or non-file blob: ${hash}`);
      return null;
    }
    if (blobStat.size > MAX_BLOB_BYTES) {
      logger.warn(`[StudioSession] Rejected oversized blob: ${hash}`);
      return null;
    }

    // Containment check via realpath to block symlink escapes outside blobsDir
    const realBlobsDir = fs.realpathSync(cleanBlobsDir);
    const realBlobPath = fs.realpathSync(blobPath);
    const rel = path.relative(realBlobsDir, realBlobPath);
    if (!isContainedRel(rel)) {
      logger.warn(`[StudioSession] Blocked blob symlink outside blobsDir: ${hash}`);
      return null;
    }

    const realStat = fs.statSync(realBlobPath);
    if (!realStat.isFile() || realStat.size > MAX_BLOB_BYTES) {
      logger.warn(`[StudioSession] Rejected oversized or non-file resolved blob: ${hash}`);
      return null;
    }

    const buffer = fs.readFileSync(realBlobPath);
    let mime = 'image/png';
    const metaPath = path.join(cleanBlobsDir, `${hash}.meta`);
    try {
      const metaStat = fs.lstatSync(metaPath);
      if (!metaStat.isSymbolicLink() && metaStat.isFile() && metaStat.size <= MAX_META_BYTES) {
        const realMetaPath = fs.realpathSync(metaPath);
        const metaRel = path.relative(realBlobsDir, realMetaPath);
        if (isContainedRel(metaRel)) {
          const meta = JSON.parse(fs.readFileSync(realMetaPath, 'utf-8'));
          const safeMetaMime = sanitizeImageMime(meta?.mime);
          if (safeMetaMime) mime = safeMetaMime;
        }
      }
    } catch (_) {}

    return `data:${mime};base64,${buffer.toString('base64')}`;
  } catch (err) {
    logger.warn('[StudioSession] resolveBlobRef error:', err.message);
    return null;
  }
}

function mapFieldsInObject(obj, fields, transformer) {
  if (!obj || typeof obj !== 'object') return obj;
  const copy = { ...obj };
  for (const field of fields) {
    const nextVal = transformer(copy[field]);
    if (nextVal !== undefined) {
      copy[field] = nextVal;
    }
  }
  return copy;
}

function serializeDataUrlField(val, blobsDir) {
  if (val && typeof val === 'string' && val.startsWith('data:')) {
    const mimeMatch = val.match(/^data:([^;]+);base64,/);
    if (mimeMatch && !sanitizeImageMime(mimeMatch[1])) {
      return null;
    }
    return storeBlobFromDataUrl(val, blobsDir) || val;
  }
  return undefined;
}

function serializePagesBlobs(pages, blobsDir) {
  return (Array.isArray(pages) ? pages : []).map((page) => {
    const serialized = mapFieldsInObject(page, BLOB_FIELDS, (val) => serializeDataUrlField(val, blobsDir));
    if (serialized && typeof serialized === 'object' && Array.isArray(serialized.layers)) {
      serialized.layers = serialized.layers.map((layer) =>
        mapFieldsInObject(layer, BLOB_FIELDS, (val) => serializeDataUrlField(val, blobsDir))
      );
    }
    return serialized;
  });
}

function hydratePagesBlobs(pages, blobsDir) {
  return (Array.isArray(pages) ? pages : []).map((page) => {
    const resolved = mapFieldsInObject(page, BLOB_FIELDS, (val) => {
      if (val && typeof val === 'string' && val.startsWith('blob://')) {
        return resolveBlobRef(val, blobsDir);
      }
      return undefined;
    });
    if (resolved && typeof resolved === 'object' && Array.isArray(resolved.layers)) {
      resolved.layers = resolved.layers.map((layer) =>
        mapFieldsInObject(layer, BLOB_FIELDS, (val) => {
          if (val && typeof val === 'string' && val.startsWith('blob://')) {
            return resolveBlobRef(val, blobsDir);
          }
          return undefined;
        })
      );
    }
    return resolved;
  });
}

function extractHashesFromObject(obj, targetSet) {
  if (!obj || typeof obj !== 'object') return;
  for (const field of BLOB_FIELDS) {
    const val = obj[field];
    if (!val || typeof val !== 'string') continue;
    if (val.startsWith('blob://')) {
      const hash = val.slice('blob://'.length);
      if (isValidBlobHash(hash)) targetSet.add(hash);
    } else if (val.startsWith('data:') && val.length <= MAX_BLOB_DATA_URL_CHARS) {
      const base64Match = val.match(/^data:[^;]+;base64,(.+)$/);
      if (base64Match) {
        targetSet.add(hashContent(base64Match[1]));
      }
    }
  }
}

function extractHashesFromPage(pageObj, targetSet) {
  if (!pageObj) return;
  extractHashesFromObject(pageObj, targetSet);
  if (Array.isArray(pageObj.layers)) {
    for (const layer of pageObj.layers) {
      extractHashesFromObject(layer, targetSet);
    }
  }
}

module.exports = {
  BLOB_FIELDS,
  SHA256_HEX_RE,
  isValidBlobHash,
  hashContent,
  storeBlobFromDataUrl,
  resolveBlobRef,
  serializePagesBlobs,
  hydratePagesBlobs,
  extractHashesFromPage,
};
