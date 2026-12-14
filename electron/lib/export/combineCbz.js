'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { finished } = require('stream/promises');
const archiver = require('archiver');
const { extractCbzWithEncoding } = require('../reader/extractCbzWithEncoding');

const MAX_INPUT_FILES = 500;
const MAX_WALK_DEPTH = 16;
const MAX_TOTAL_IMAGES = 20_000;
const MAX_INPUT_CBZ_BYTES = 1024 * 1024 * 1024;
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
 * Deduplicate an array of folder names by appending _2, _3, … for collisions.
 * Pure function — exported for testing.
 *
 * @param {string[]} names
 * @returns {string[]}
 */
function deduplicateFolderNames(names) {
  if (!Array.isArray(names)) return [];
  const seen = new Set();
  return names.map((name) => {
    let candidate = name;
    let n = 2;
    while (seen.has(candidate)) {
      candidate = `${name}_${n}`;
      n += 1;
    }
    seen.add(candidate);
    return candidate;
  });
}

/**
 * Ensure a file name ends with .cbz (case-insensitive append).
 * Pure function — exported for testing.
 *
 * @param {string} name
 * @returns {string}
 */
function normalizeCbzExtension(name) {
  if (typeof name === 'string' && name.toLowerCase().endsWith('.cbz')) {
    return name;
  }
  return (name || '') + '.cbz';
}

/**
 * Resolve the default output directory from the first input file path.
 * Pure function — exported for testing.
 *
 * @param {string} firstInputFile
 * @returns {string}
 */
function resolveDefaultOutputDir(firstInputFile) {
  if (typeof firstInputFile !== 'string' || hasControlChars(firstInputFile) || !firstInputFile.trim()) return '';
  return path.dirname(firstInputFile.trim());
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
 * Natural-sort comparator for file names.
 */
function naturalCompare(a, b) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

/**
 * Combine multiple CBZ files into a single flat CBZ file.
 * All images from all source CBZs are collected, natural-sorted per source file,
 * then concatenated in order and packed flat (no subdirs) with sequential numbering.
 *
 * @param {object} opts
 * @param {string[]} opts.inputFiles       — absolute paths to source .cbz files (≥ 2)
 * @param {string}   opts.outputDir        — destination directory
 * @param {string}   [opts.outputFileName] — output file name (without .cbz); auto if omitted
 * @param {(p: { done: number, total: number, label: string }) => void} [opts.onProgress]
 * @returns {Promise<{ ok: true, outputFile: string } | { ok: false, error: string }>}
 */
async function combineCbz(opts) {
  if (!opts || typeof opts !== 'object') {
    return { ok: false, error: 'Tham số không hợp lệ.' };
  }
  const rawInputFiles = Array.isArray(opts.inputFiles) ? opts.inputFiles : [];
  if (
    rawInputFiles.length === 0 ||
    rawInputFiles.length > MAX_INPUT_FILES ||
    rawInputFiles.some((f) => typeof f !== 'string' || hasControlChars(f) || !f.trim())
  ) {
    return { ok: false, error: 'Danh sách file đầu vào không hợp lệ.' };
  }
  const inputFiles = rawInputFiles.map((f) => f.trim());
  if (typeof opts.outputDir !== 'string' || hasControlChars(opts.outputDir) || !opts.outputDir.trim()) {
    return { ok: false, error: 'Thư mục xuất không hợp lệ.' };
  }
  const outputDir = opts.outputDir.trim();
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

  if (opts.outputFileName !== undefined && opts.outputFileName !== null) {
    if (typeof opts.outputFileName !== 'string' || hasControlChars(opts.outputFileName)) {
      return { ok: false, error: 'Tên file xuất không hợp lệ.' };
    }
  }
  let outputFileName = typeof opts.outputFileName === 'string' ? opts.outputFileName.trim() : '';
  if (outputFileName) {
    if (!isValidSingleLevelName(outputFileName)) {
      return { ok: false, error: 'Tên file xuất không hợp lệ.' };
    }
  } else {
    const firstBase = path.basename(inputFiles[0], path.extname(inputFiles[0]));
    outputFileName = `${firstBase}_combined`;
    if (!isValidSingleLevelName(outputFileName)) {
      return { ok: false, error: 'Tên file xuất không hợp lệ.' };
    }
  }
  const outputFile = path.join(outputDir, normalizeCbzExtension(outputFileName));
  if (isSymlinkSync(outputFile)) {
    return { ok: false, error: 'Từ chối ghi đè file đích symlink.' };
  }

  const tempDir = path.join(os.tmpdir(), `combineCbz_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`);

  try {
    for (const f of inputFiles) {
      let st = null;
      try {
        st = fs.lstatSync(f);
      } catch {
        st = null;
      }
      if (!st) {
        return { ok: false, error: `Không tìm thấy file: ${f}` };
      }
      if (hasUnsafeParentDir(f) || st.isSymbolicLink() || !st.isFile()) {
        return { ok: false, error: `File đầu vào không hợp lệ (symlink hoặc thư mục): ${f}` };
      }
      if (st.size > MAX_INPUT_CBZ_BYTES) {
        return { ok: false, error: `File đầu vào vượt quá giới hạn dung lượng: ${f}` };
      }
    }

    ensureSafeDirSync(outputDir, 'Thư mục xuất không được là symlink hoặc không phải thư mục.');

    // Extract each CBZ into its own sub-temp dir, collect all images in order
    const imageExts = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif', '.bmp']);
    const allImages = []; // [{ absPath, srcLabel }]

    for (let i = 0; i < inputFiles.length; i++) {
      const cbzPath = inputFiles[i];
      const srcLabel = path.basename(cbzPath, path.extname(cbzPath));
      const subDir = path.join(tempDir, `src_${i}`);
      ensureSafeDirSync(subDir, 'Thư mục tạm không hợp lệ.');

      try {
        await extractCbzWithEncoding(cbzPath, subDir);
      } catch (e) {
        return { ok: false, error: `Không giải nén được: ${cbzPath} — ${String(e?.message || e)}` };
      }

      // Collect all image files from this source, natural-sort
      const relPaths = collectFilesRecursive(subDir)
        .filter((f) => imageExts.has(path.extname(f).toLowerCase()))
        .sort(naturalCompare);

      for (const relPath of relPaths) {
        allImages.push({ absPath: path.join(subDir, relPath), srcLabel });
      }
    }

    if (allImages.length === 0) {
      return { ok: false, error: 'Các file CBZ không chứa ảnh nào.' };
    }
    if (allImages.length > MAX_TOTAL_IMAGES) {
      return { ok: false, error: `Tổng số ảnh vượt quá giới hạn cho phép (${MAX_TOTAL_IMAGES}).` };
    }

    // Pack all images flat with global sequential numbering
    const total = allImages.length;
    const padWidth = String(total).length;
    let done = 0;

    onProgress?.({ done: 0, total, label: '' });

    await runArchiveToFile(outputFile, (archive) => {
      allImages.forEach((img, idx) => {
        const ext = path.extname(img.absPath).toLowerCase();
        const entryName = String(idx + 1).padStart(padWidth, '0') + ext;
        archive.file(img.absPath, { name: entryName, store: true });
        done += 1;
        onProgress?.({ done, total, label: img.srcLabel });
      });
    });

    return { ok: true, outputFile };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch (_) { /* ignore */ }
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

module.exports = {
  combineCbz,
  deduplicateFolderNames,
  normalizeCbzExtension,
  resolveDefaultOutputDir,
  MAX_INPUT_FILES,
  MAX_WALK_DEPTH,
  MAX_TOTAL_IMAGES,
};
