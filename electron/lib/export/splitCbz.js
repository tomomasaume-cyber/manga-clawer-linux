'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { finished } = require('stream/promises');
const archiver = require('archiver');
const { extractCbzWithEncoding } = require('../reader/extractCbzWithEncoding');

const MAX_WALK_DEPTH = 16;
const MAX_TOTAL_IMAGES = 20_000;
const MAX_PARTS = 500;
const MAX_INPUT_CBZ_BYTES = 2 * 1024 * 1024 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DARWIN_SYSTEM_SYMLINK_PARENTS = new Set(['/var', '/tmp', '/etc']);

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

function ensureSafeDirSync(dirPath, errMsg = 'Thư mục xuất không được là symlink.') {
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
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error(errMsg);
  }
}

/**
 * Build the Part_File name for a given part index.
 * Pure function — exported for testing.
 *
 * @param {string} baseName       — base name (without .cbz)
 * @param {number} partIndex1Based — 1-based part index
 * @param {number} totalParts      — total number of parts
 * @returns {string}               — e.g. "MyManga - Part 01.cbz"
 */
function buildPartFileName(baseName, partIndex1Based, totalParts) {
  const width = Math.max(2, String(totalParts).length);
  const num = String(partIndex1Based).padStart(width, '0');
  return `${baseName} - Part ${num}.cbz`;
}

/**
 * Bin-pack chapters into parts such that each part's total bytes ≤ maxBytes,
 * except when a single chapter exceeds maxBytes (it gets its own part).
 * Chapters are never split across parts.
 * Pure function — exported for testing.
 *
 * @param {Array<{ name: string, totalBytes: number }>} chapters
 * @param {number} maxBytes
 * @returns {Array<string[]>}  — array of parts, each part is an array of chapter names
 */
function packChaptersIntoParts(chapters, maxBytes) {
  if (!Array.isArray(chapters)) return [];
  const parts = [];
  let currentPart = [];
  let currentSize = 0;

  for (const ch of chapters) {
    if (currentPart.length > 0 && currentSize + ch.totalBytes > maxBytes) {
      // Flush current part
      parts.push(currentPart);
      currentPart = [];
      currentSize = 0;
    }
    currentPart.push(ch.name);
    currentSize += ch.totalBytes;
  }

  if (currentPart.length > 0) {
    parts.push(currentPart);
  }

  return parts;
}

/**
 * Write a zip archive to outPath using the provided feedArchive callback.
 *
 * @param {string} outPath
 * @param {(archive: import('archiver').Archiver) => void} feedArchive
 */
function isValidSingleLevelName(name) {
  if (typeof name !== 'string' || !name || name.length > 200 || /[\u0000-\u001f\u007f]/.test(name)) return false;
  if (name === '.' || name === '..') return false;
  if (name.includes('/') || name.includes('\\') || /^[a-zA-Z]:/.test(name)) return false;
  return true;
}

async function runArchiveToFile(outPath, feedArchive) {
  if (isSymlinkSync(outPath) || hasUnsafeParentDir(outPath)) {
    throw new Error('Refusing to overwrite symlink output path');
  }
  const tmpOutPath = `${outPath}.part-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const output = fs.createWriteStream(tmpOutPath, { flags: 'wx', mode: 0o600 });
  const archive = archiver('zip');
  archive.on('error', (err) => {
    output.destroy(err);
  });
  try {
    archive.pipe(output);
    feedArchive(archive);
    await archive.finalize();
    await finished(output);
    if (isSymlinkSync(outPath) || hasUnsafeParentDir(outPath)) {
      throw new Error('Refusing to overwrite symlink output path');
    }
    fs.renameSync(tmpOutPath, outPath);
  } catch (err) {
    output.destroy();
    try {
      fs.unlinkSync(tmpOutPath);
    } catch {
      /* ignore temp cleanup errors */
    }
    throw err;
  }
}

/**
 * Recursively collect relative file paths under a directory.
 *
 * @param {string} dir
 * @param {string} [base]
 * @returns {string[]}
 */
function collectFilesRecursive(dir, base = '', depth = 0, state = { count: 0 }) {
  if (depth > MAX_WALK_DEPTH || state.count >= MAX_TOTAL_IMAGES) return [];
  const results = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return results;
  }
  for (const entry of entries) {
    if (state.count >= MAX_TOTAL_IMAGES) break;
    if (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()) continue;
    const fullEntry = path.join(dir, entry.name);
    let entryStat;
    try {
      entryStat = fs.lstatSync(fullEntry);
    } catch {
      continue;
    }
    if (entryStat.isSymbolicLink()) continue;
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entryStat.isDirectory()) {
      results.push(...collectFilesRecursive(fullEntry, rel, depth + 1, state));
    } else if (entryStat.isFile()) {
      state.count += 1;
      results.push(rel);
    }
  }
  return results;
}

/**
 * Natural-sort comparator for file names (handles numeric sequences).
 * e.g. "page2.jpg" < "page10.jpg"
 */
function naturalCompare(a, b) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

/**
 * Split a CBZ file into multiple Part_Files by:
 *   1. Extract all files from the CBZ
 *   2. Collect ALL image files recursively, sort by natural order
 *   3. Bin-pack images into parts by maxBytes (each image is one unit)
 *   4. Pack each group of images flat into a Part CBZ (no subdirs)
 *
 * @param {object} opts
 * @param {string}   opts.inputFile  — absolute path to source .cbz file
 * @param {string}   opts.outputDir  — destination directory
 * @param {number}   opts.maxBytes   — max bytes per Part_File
 * @param {(p: { done: number, total: number, label: string }) => void} [opts.onProgress]
 * @returns {Promise<{ ok: true, outputFiles: string[] } | { ok: false, error: string }>}
 */
async function splitCbz(opts) {
  if (!opts || typeof opts !== 'object') {
    return { ok: false, error: 'Tham số không hợp lệ.' };
  }
  if (typeof opts.inputFile !== 'string' || hasControlChars(opts.inputFile) || !opts.inputFile.trim()) {
    return { ok: false, error: 'Đường dẫn file đầu vào không hợp lệ.' };
  }
  if (typeof opts.outputDir !== 'string' || hasControlChars(opts.outputDir) || !opts.outputDir.trim()) {
    return { ok: false, error: 'Thư mục xuất không hợp lệ.' };
  }
  const inputFile = opts.inputFile.trim();
  const outputDir = opts.outputDir.trim();
  const maxBytes = Number(opts.maxBytes);
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : undefined;

  let existingOutStat = null;
  try {
    existingOutStat = fs.lstatSync(outputDir);
  } catch {
    existingOutStat = null;
  }
  if (
    hasUnsafeParentDir(outputDir) ||
    (existingOutStat && (existingOutStat.isSymbolicLink() || !existingOutStat.isDirectory()))
  ) {
    return { ok: false, error: 'Thư mục xuất không được là symlink hoặc không phải thư mục.' };
  }
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    return { ok: false, error: 'Kích thước tối đa mỗi phần phải lớn hơn 0.' };
  }

  // Allow caller to override the base name used for Part files
  if (opts.outputBaseName !== undefined && opts.outputBaseName !== null) {
    if (typeof opts.outputBaseName !== 'string' || hasControlChars(opts.outputBaseName)) {
      return { ok: false, error: 'Tên file xuất không hợp lệ.' };
    }
  }
  const customBaseName = typeof opts.outputBaseName === 'string' ? opts.outputBaseName.trim() : '';
  if (customBaseName && !isValidSingleLevelName(customBaseName)) {
    return { ok: false, error: 'Tên file xuất không hợp lệ.' };
  }
  const baseName = customBaseName || path.basename(inputFile, path.extname(inputFile));
  if (!isValidSingleLevelName(baseName)) {
    return { ok: false, error: 'Tên file xuất không hợp lệ.' };
  }

  const tempDir = path.join(
    os.tmpdir(),
    `splitCbz_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`
  );

  try {
    let inputStat = null;
    try {
      inputStat = fs.lstatSync(inputFile);
    } catch {
      inputStat = null;
    }
    if (!inputStat) {
      return { ok: false, error: `Không tìm thấy file: ${inputFile}` };
    }
    if (hasUnsafeParentDir(inputFile) || inputStat.isSymbolicLink() || !inputStat.isFile()) {
      return { ok: false, error: `File đầu vào không hợp lệ (symlink hoặc thư mục): ${inputFile}` };
    }
    if (inputStat.size > MAX_INPUT_CBZ_BYTES) {
      return { ok: false, error: `File đầu vào vượt quá giới hạn dung lượng: ${inputFile}` };
    }

    ensureSafeDirSync(outputDir, 'Thư mục xuất không được là symlink hoặc không phải thư mục.');
    ensureSafeDirSync(tempDir, 'Thư mục tạm không hợp lệ.');

    // 1. Extract
    try {
      await extractCbzWithEncoding(inputFile, tempDir);
    } catch (e) {
      return { ok: false, error: `Không giải nén được: ${String(e?.message || e)}` };
    }

    // 2. Collect ALL image files recursively, then natural-sort
    const imageExts = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif', '.bmp']);
    const allRelPaths = collectFilesRecursive(tempDir);
    const imagePaths = allRelPaths
      .filter((f) => imageExts.has(path.extname(f).toLowerCase()))
      .sort(naturalCompare);

    if (imagePaths.length === 0) {
      return { ok: false, error: 'File CBZ không chứa ảnh nào.' };
    }

    // Build image metadata: { relPath, absPath, size }
    const images = [];
    for (const relPath of imagePaths) {
      const absPath = path.join(tempDir, relPath);
      try {
        const st = fs.lstatSync(absPath);
        if (!st.isSymbolicLink() && st.isFile()) {
          images.push({ relPath, absPath, size: st.size || 0 });
        }
      } catch (_) { /* ignore */ }
    }

    // 3. Bin-pack images into parts by maxBytes
    // Each image is one unit — never split an image across parts.
    // If a single image exceeds maxBytes, it gets its own part.
    const parts = []; // Array<Array<image>>
    let currentPart = [];
    let currentSize = 0;

    for (const img of images) {
      if (currentPart.length > 0 && currentSize + img.size > maxBytes) {
        parts.push(currentPart);
        currentPart = [];
        currentSize = 0;
      }
      currentPart.push(img);
      currentSize += img.size;
    }
    if (currentPart.length > 0) parts.push(currentPart);
    if (parts.length > MAX_PARTS) {
      return { ok: false, error: `Số phần tách vượt quá giới hạn cho phép (${MAX_PARTS}).` };
    }

    // 4. Pack each part into a flat CBZ (images at root, renamed sequentially)
    const totalParts = parts.length;
    const outputFiles = [];
    const total = images.length;
    let done = 0;

    onProgress?.({ done: 0, total, label: '' });

    // Compute global sequential index for renaming (so readers sort correctly)
    let globalIndex = 1;

    for (let i = 0; i < parts.length; i++) {
      const partImages = parts[i];
      const outFileName = buildPartFileName(baseName, i + 1, totalParts);
      const outPath = path.join(outputDir, outFileName);

      // Determine zero-pad width for this part's image numbering
      const padWidth = String(partImages.length).length;

      await runArchiveToFile(outPath, (archive) => {
        let localIndex = 1;
        for (const img of partImages) {
          const ext = path.extname(img.relPath).toLowerCase();
          const entryName = String(localIndex).padStart(padWidth, '0') + ext;
          archive.file(img.absPath, { name: entryName, store: true });
          done += 1;
          localIndex += 1;
          globalIndex += 1;
          onProgress?.({ done, total, label: outFileName });
        }
      });

      outputFiles.push(outPath);
    }

    return { ok: true, outputFiles };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch (_) { /* ignore */ }
  }
}

module.exports = {
  splitCbz,
  buildPartFileName,
  packChaptersIntoParts,
  MAX_WALK_DEPTH,
  MAX_TOTAL_IMAGES,
  MAX_PARTS,
};
