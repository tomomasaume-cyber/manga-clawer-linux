/**
 * extractCbzWithEncoding.js
 *
 * Replacement for extract-zip that handles non-UTF-8 entry names (e.g. CP437/CP850
 * from Windows-created ZIPs). Uses yauzl with decodeStrings:false and iconv-lite
 * to detect and decode the correct encoding.
 *
 * Strategy:
 *   1. Read raw entry name bytes from yauzl (decodeStrings: false).
 *   2. If the ZIP's general-purpose bit flag has bit 11 set → UTF-8 (spec-compliant).
 *   3. Otherwise try to decode as UTF-8; if the result is valid UTF-8 (no replacement
 *      chars), use it. Otherwise fall back to CP437 (the ZIP spec default for legacy).
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const stream = require('stream');
const yauzl = require('yauzl');
const iconv = require('iconv-lite');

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

const MAX_ENTRIES = 20_000;
const MAX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function hasControlChars(val) {
  return typeof val === 'string' && CONTROL_CHAR_RE.test(val);
}

function isSymlinkSync(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function ensureSafeDirSync(dirPath, errMsg = 'destDir cannot be a symlink or non-directory') {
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
  if (hasUnsafeParentDir(dirPath)) {
    throw new Error(errMsg);
  }
  const created = fs.lstatSync(dirPath);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error(errMsg);
  }
}

/**
 * Decode a raw Buffer of a ZIP entry name.
 * @param {Buffer} buf
 * @param {boolean} utf8Flag — true if bit 11 of general purpose bit flag is set
 * @returns {string}
 */
function decodeEntryName(buf, utf8Flag) {
  if (utf8Flag) {
    return buf.toString('utf8');
  }
  // Try UTF-8 first — if it round-trips cleanly, use it
  const asUtf8 = buf.toString('utf8');
  // Check for replacement character (U+FFFD) which indicates bad UTF-8 decode
  if (!asUtf8.includes('\uFFFD')) {
    return asUtf8;
  }
  // Fall back to CP437 (ZIP spec legacy encoding)
  return iconv.decode(buf, 'cp437');
}

function resolveSafeArchiveEntryPath(destDir, rawEntryName) {
  const raw = String(rawEntryName || '');
  if (!raw || CONTROL_CHAR_RE.test(raw)) {
    throw new Error(`Out of bound archive entry path: ${raw}`);
  }
  const normalized = raw.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:\//.test(normalized)) {
    throw new Error(`Out of bound archive entry path: ${raw}`);
  }
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '..')) {
    throw new Error(`Out of bound archive entry path: ${raw}`);
  }
  const stripped = normalized.replace(/\/+$/, '');
  if (!stripped || stripped === '.') {
    return null;
  }
  const rootAbs = path.resolve(String(destDir || ''));
  const destAbs = path.resolve(rootAbs, normalized);
  const rel = path.relative(rootAbs, destAbs);
  if (
    !rel
    || rel === '..'
    || rel.startsWith(`..${path.sep}`)
    || rel.startsWith('../')
    || rel.startsWith('..\\')
    || path.isAbsolute(rel)
  ) {
    throw new Error(`Out of bound archive entry path: ${raw}`);
  }
  return destAbs;
}

/**
 * Extract a ZIP/CBZ file to a destination directory, correctly handling
 * non-UTF-8 entry names.
 *
 * @param {string} zipPath   — absolute path to the .cbz / .zip file
 * @param {string} destDir   — absolute path to the destination directory (must exist)
 * @param {{ onProgress?: (extracted: number, total: number) => void }} [opts]
 * @returns {Promise<void>}
 */
function extractCbzWithEncoding(zipPath, destDir, opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const { onProgress } = safeOpts;
  if (
    typeof zipPath !== 'string' ||
    hasControlChars(zipPath) ||
    !zipPath.trim() ||
    typeof destDir !== 'string' ||
    hasControlChars(destDir) ||
    !destDir.trim()
  ) {
    return Promise.reject(new Error('Invalid zipPath or destDir'));
  }
  const cleanZipPath = zipPath.trim();
  const cleanDestDir = destDir.trim();

  if (hasUnsafeParentDir(cleanZipPath)) {
    return Promise.reject(new Error('Refusing archive inside symlinked parent directory'));
  }

  let zipStat = null;
  try {
    zipStat = fs.lstatSync(cleanZipPath);
  } catch (statErr) {
    return Promise.reject(statErr);
  }
  if (zipStat.isSymbolicLink() || !zipStat.isFile()) {
    return Promise.reject(new Error('Refusing symlink or non-regular archive file'));
  }
  if (zipStat.size > MAX_ARCHIVE_BYTES) {
    return Promise.reject(new Error('Archive exceeds maximum allowed size'));
  }
  if (isSymlinkSync(cleanDestDir) || hasUnsafeParentDir(cleanDestDir)) {
    return Promise.reject(new Error('destDir cannot be a symlink'));
  }

  const maxEntries = Number.isInteger(safeOpts.maxEntries) && safeOpts.maxEntries > 0 ? safeOpts.maxEntries : MAX_ENTRIES;
  const maxFileBytes = Number.isInteger(safeOpts.maxFileBytes) && safeOpts.maxFileBytes > 0 ? safeOpts.maxFileBytes : MAX_FILE_BYTES;
  const maxTotalBytes = Number.isInteger(safeOpts.maxTotalBytes) && safeOpts.maxTotalBytes > 0 ? safeOpts.maxTotalBytes : MAX_TOTAL_BYTES;

  return new Promise((resolve, reject) => {
    let canonicalRoot;
    try {
      ensureSafeDirSync(cleanDestDir, 'destDir cannot be a symlink or non-directory');
      canonicalRoot = fs.realpathSync(cleanDestDir);
    } catch (mkdirErr) {
      return reject(mkdirErr);
    }

    yauzl.open(cleanZipPath, { lazyEntries: true, decodeStrings: false }, (err, zipfile) => {
      if (err) return reject(err);

      const total = zipfile.entryCount || 0;
      if (total > maxEntries) {
        try { zipfile.close(); } catch { /* ignore */ }
        return reject(new Error(`Archive exceeds maximum allowed entry count (${maxEntries})`));
      }

      let extracted = 0;
      let seenEntries = 0;
      let totalExtractedBytes = 0;
      let pending = 0;
      let zipDone = false;
      let settled = false;
      let aborted = false;
      const activeStreams = new Set();

      function resolveOnce() {
        if (settled || aborted) return;
        settled = true;
        resolve();
      }

      function failOnce(e) {
        if (settled) return;
        settled = true;
        aborted = true;
        for (const streamObj of activeStreams) {
          try { streamObj.destroy?.(); } catch { /* ignore */ }
        }
        activeStreams.clear();
        try { zipfile.close(); } catch { /* ignore */ }
        reject(e instanceof Error ? e : new Error(String(e || 'ZIP extraction error')));
      }

      function checkDone() {
        if (!aborted && zipDone && pending === 0) {
          resolveOnce();
        }
      }

      zipfile.readEntry();

      zipfile.on('error', (e) => {
        failOnce(e);
      });

      zipfile.on('entry', (entry) => {
        if (aborted) return;

        try {
          seenEntries += 1;
          if (seenEntries > maxEntries) {
            throw new Error(`Archive exceeds maximum allowed entry count (${maxEntries})`);
          }

          // entry.fileName is a Buffer when decodeStrings:false
          const nameBuf = entry.fileName;
          // Bit 11 of generalPurposeBitFlag = UTF-8
          const utf8Flag = Boolean(entry.generalPurposeBitFlag & 0x800);
          const entryName = decodeEntryName(nameBuf, utf8Flag);

          const unixMode = (entry.externalFileAttributes >>> 16) & 0o170000;
          if (unixMode === 0o120000) {
            throw new Error(`Unsupported symlink entry in archive: ${entryName}`);
          }

          const destPath = resolveSafeArchiveEntryPath(canonicalRoot, entryName);
          if (!destPath) {
            zipfile.readEntry();
            return;
          }

          const parentDir = /[\\/]$/.test(entryName) ? destPath : path.dirname(destPath);
          ensureSafeDirSync(parentDir, `parentDir cannot be a symlink or non-directory: ${entryName}`);
          const realParent = fs.realpathSync(parentDir);
          const relParent = path.relative(canonicalRoot, realParent);
          if (relParent !== '' && (relParent === '..' || relParent.startsWith(`..${path.sep}`) || path.isAbsolute(relParent))) {
            throw new Error(`Out of bound archive entry path: ${entryName}`);
          }

          if (/[\\/]$/.test(entryName)) {
            zipfile.readEntry();
            return;
          }

          if (entry.uncompressedSize > maxFileBytes) {
            throw new Error(`Archive file "${entryName}" exceeds maxFileBytes (${maxFileBytes})`);
          }
          if (totalExtractedBytes + entry.uncompressedSize > maxTotalBytes) {
            throw new Error(`Archive exceeds maxTotalBytes (${maxTotalBytes})`);
          }

          if (isSymlinkSync(destPath)) {
            throw new Error(`Refusing to overwrite symlink extraction target: ${entryName}`);
          }

          pending += 1;
          zipfile.openReadStream(entry, (streamErr, readStream) => {
            if (streamErr) {
              pending -= 1;
              failOnce(streamErr);
              return;
            }
            if (aborted) {
              pending -= 1;
              try { readStream.destroy(); } catch { /* ignore */ }
              return;
            }

            let fileBytes = 0;
            const limiter = new stream.Transform({
              transform(chunk, _enc, cb) {
                fileBytes += chunk.length;
                totalExtractedBytes += chunk.length;
                if (fileBytes > maxFileBytes) {
                  return cb(new Error(`Archive file "${entryName}" exceeds maxFileBytes (${maxFileBytes})`));
                }
                if (totalExtractedBytes > maxTotalBytes) {
                  return cb(new Error(`Archive exceeds maxTotalBytes (${maxTotalBytes})`));
                }
                cb(null, chunk);
              },
            });

            const tmpPath = `${destPath}.part-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
            const writeStream = fs.createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 });
            activeStreams.add(readStream);
            activeStreams.add(limiter);
            activeStreams.add(writeStream);
            let entryDone = false;
            let writeFinished = false;
            let tmpOpened = false;

            const cleanupTmp = () => {
              if (!tmpOpened) return;
              try {
                if (!isSymlinkSync(tmpPath) && fs.existsSync(tmpPath)) {
                  fs.unlinkSync(tmpPath);
                }
              } catch { /* ignore */ }
            };

            const finishEntry = (entryErr) => {
              if (entryDone) return;
              entryDone = true;
              pending -= 1;
              activeStreams.delete(readStream);
              activeStreams.delete(limiter);
              activeStreams.delete(writeStream);
              if (entryErr) {
                cleanupTmp();
                failOnce(entryErr);
                return;
              }
              if (aborted) {
                cleanupTmp();
                return;
              }
              try {
                ensureSafeDirSync(parentDir, `parentDir cannot be a symlink or non-directory: ${entryName}`);
                const preRenameRealParent = fs.realpathSync(parentDir);
                const preRenameRel = path.relative(canonicalRoot, preRenameRealParent);
                if (
                  preRenameRel !== '' &&
                  (preRenameRel === '..' || preRenameRel.startsWith(`..${path.sep}`) || path.isAbsolute(preRenameRel))
                ) {
                  throw new Error(`Out of bound archive entry path: ${entryName}`);
                }
                if (isSymlinkSync(destPath)) {
                  throw new Error(`Refusing to overwrite symlink extraction target: ${entryName}`);
                }
                fs.renameSync(tmpPath, destPath);
              } catch (renameErr) {
                cleanupTmp();
                failOnce(renameErr);
                return;
              }
              extracted += 1;
              if (onProgress) onProgress(extracted, total);
              zipfile.readEntry();
              checkDone();
            };

            writeStream.on('open', () => { tmpOpened = true; });
            writeStream.on('error', finishEntry);
            writeStream.on('finish', () => { writeFinished = true; });
            writeStream.on('close', () => {
              if (writeFinished && !entryDone) finishEntry(null);
            });
            limiter.on('error', finishEntry);
            readStream.on('error', finishEntry);
            readStream.pipe(limiter).pipe(writeStream);
          });
        } catch (entryErr) {
          failOnce(entryErr);
        }
      });

      zipfile.on('end', () => {
        zipDone = true;
        checkDone();
      });
    });
  });
}

module.exports = {
  extractCbzWithEncoding,
  decodeEntryName,
  resolveSafeArchiveEntryPath,
  MAX_ENTRIES,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
};
