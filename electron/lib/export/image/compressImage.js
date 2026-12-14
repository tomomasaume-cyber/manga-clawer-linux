'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const fg = require('fast-glob');

const DARWIN_SYSTEM_SYMLINK_PARENTS = new Set(['/var', '/tmp', '/etc']);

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

function isContainedRel(rel) {
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const IMAGE_GLOB = '*.{jpg,jpeg,png,webp}';
const IMAGE_GLOB_REC = '**/*.{jpg,jpeg,png,webp}';
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_COMPRESS_IMAGE_BYTES = 100 * 1024 * 1024;

let _sharpCache;
function getSharp() {
  if (_sharpCache === undefined) {
    try { _sharpCache = require('sharp'); } catch { _sharpCache = null; }
  }
  return _sharpCache;
}

function normalizeExt(ext) {
  const e = String(ext || '').toLowerCase();
  return e.startsWith('.') ? e : `.${e}`;
}

function isCompressibleImage(ext) {
  return IMAGE_EXTS.has(normalizeExt(ext));
}

function isSamePath(a, b) {
  const pa = path.resolve(a);
  const pb = path.resolve(b);
  if (process.platform === 'win32' || process.platform === 'darwin') {
    return pa.toLowerCase() === pb.toLowerCase();
  }
  return pa === pb;
}

/**
 * Scan a folder or file list for compressible images.
 * Returns { ok, images: [{ absolutePath, relativePath, fileName, ext, originalSize }], sourceDir }
 */
async function scanCompressibleImages(opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const {
    sourceDir,
    sourceFiles,
    includeSubfolders = false,
  } = safeOpts;
  const isFilesMode = Array.isArray(sourceFiles) && sourceFiles.length > 0;
  if (typeof sourceDir === 'string' && CONTROL_CHAR_RE.test(sourceDir)) {
    return { ok: false, error: 'Invalid source directory', images: [] };
  }
  const dirValue = typeof sourceDir === 'string' ? sourceDir.trim() : '';

  if (!isFilesMode && !dirValue) {
    return { ok: false, error: 'No source specified', images: [] };
  }

  let found = [];
  let root = '';

  if (isFilesMode) {
    found = sourceFiles.filter((f) => {
      if (typeof f !== 'string' || CONTROL_CHAR_RE.test(f) || !f.trim()) return false;
      const clean = f.trim();
      if (hasUnsafeParentDir(clean)) return false;
      try {
        const st = fs.lstatSync(clean);
        return !st.isSymbolicLink() && st.isFile();
      } catch {
        return false;
      }
    });
    root = dirValue ? path.resolve(dirValue) : '';
    if (root && hasUnsafeParentDir(root)) {
      return { ok: false, error: 'Invalid source directory', images: [] };
    }
  } else {
    root = path.resolve(dirValue);
    if (hasUnsafeParentDir(root)) {
      return { ok: false, error: 'Invalid source directory', images: [] };
    }
    let rootStat;
    try {
      rootStat = fs.lstatSync(root);
    } catch {
      return { ok: false, error: 'Invalid source directory', images: [] };
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return { ok: false, error: 'Invalid source directory', images: [] };
    }
    const pattern = includeSubfolders ? IMAGE_GLOB_REC : IMAGE_GLOB;
    found = await fg.glob(pattern, {
      cwd: root,
      onlyFiles: true,
      followSymbolicLinks: false,
      caseSensitiveMatch: false,
      absolute: true,
      dot: false,
      deep: includeSubfolders ? 10 : 1,
    });
  }

  const images = [];
  const sortedPaths = found.sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
  );
  for (const absolutePath of sortedPaths) {
    const ext = path.extname(absolutePath);
    if (!isCompressibleImage(ext)) continue;
    let size = 0;
    try {
      const stat = fs.lstatSync(absolutePath);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      size = stat.size;
    } catch {
      // skip files we can't stat
      continue;
    }
    const relativePath = isFilesMode
      ? (root ? path.relative(root, absolutePath) : path.basename(absolutePath))
      : path.relative(root, absolutePath);
    images.push({
      absolutePath,
      relativePath,
      fileName: path.basename(absolutePath),
      ext: normalizeExt(ext),
      originalSize: size,
    });
  }

  return { ok: true, images, sourceDir: root };
}

/**
 * Build output path for a compressed image.
 */
function buildCompressOutputPath({ absolutePath, relativePath, sourceDir, inPlace, outputDir }) {
  for (const field of [absolutePath, relativePath, sourceDir, outputDir]) {
    if (typeof field === 'string' && CONTROL_CHAR_RE.test(field)) {
      throw new Error('Đường dẫn xuất nén ảnh không hợp lệ.');
    }
  }
  if (inPlace) return absolutePath;
  if (!outputDir) return absolutePath;

  const fileName = path.basename(absolutePath);
  const baseOut = path.resolve(outputDir);
  if (!sourceDir) return path.join(outputDir, fileName);

  const rawRel = typeof relativePath === 'string' ? relativePath : fileName;
  if (path.isAbsolute(rawRel)) {
    throw new Error('Đường dẫn tương đối xuất nén ảnh không hợp lệ.');
  }
  const relDir = path.dirname(rawRel);
  const outDir = relDir === '.' ? outputDir : path.join(outputDir, relDir);
  const targetPath = path.join(outDir, fileName);
  const relCheck = path.relative(baseOut, path.resolve(targetPath));
  if (!isContainedRel(relCheck)) {
    throw new Error('Đường dẫn xuất nén ảnh vượt ra ngoài thư mục đích.');
  }
  return targetPath;
}

/**
 * Compress a single image using sharp.
 * Returns { ok, outputPath, originalSize, compressedSize, skipped }
 */
async function compressSingleImage(opts = {}) {
  if (!opts || typeof opts !== 'object') {
    throw new Error('Tham số nén ảnh không hợp lệ.');
  }
  const {
    inputPath: rawInputPath,
    outputPath: rawOutputPath,
    quality: rawQuality = 90,
    resizePercent: rawResizePercent = 100,
  } = opts;
  if (
    typeof rawInputPath !== 'string' ||
    typeof rawOutputPath !== 'string' ||
    CONTROL_CHAR_RE.test(rawInputPath) ||
    CONTROL_CHAR_RE.test(rawOutputPath)
  ) {
    throw new Error('Đường dẫn nén ảnh không hợp lệ.');
  }
  const inputPath = rawInputPath.trim();
  const outputPath = rawOutputPath.trim();
  if (!inputPath || !outputPath) {
    throw new Error('Đường dẫn nén ảnh không hợp lệ.');
  }
  const quality = Math.max(1, Math.min(100, Math.round(Number(rawQuality) || 90)));
  const parsedResize = Number(rawResizePercent);
  const resizePercent = Number.isFinite(parsedResize) ? Math.max(1, Math.min(100, parsedResize)) : 100;

  const sharp = getSharp();
  if (!sharp) throw new Error('Sharp module not available');

  if (hasUnsafeParentDir(inputPath)) {
    throw new Error('Ảnh nguồn nằm trong thư mục symlink không hợp lệ.');
  }
  const inputStat = fs.lstatSync(inputPath);
  if (inputStat.isSymbolicLink() || !inputStat.isFile() || inputStat.size > MAX_COMPRESS_IMAGE_BYTES) {
    throw new Error('Ảnh nguồn là symlink hoặc vượt quá kích thước cho phép.');
  }
  if (hasUnsafeParentDir(outputPath)) {
    throw new Error('Thư mục xuất ảnh không được phép là symlink.');
  }
  try {
    const outStat = fs.lstatSync(outputPath);
    if (outStat.isSymbolicLink()) {
      throw new Error('Không cho phép ghi đè symlink.');
    }
  } catch (outErr) {
    if (outErr && outErr.code !== 'ENOENT') throw outErr;
  }
  const originalSize = inputStat.size;
  const ext = normalizeExt(path.extname(inputPath));

  // Ensure output directory exists and is not a symlink
  const outDir = path.dirname(outputPath);
  if (isSymlinkSync(outDir) || hasUnsafeParentDir(outputPath)) {
    throw new Error('Thư mục xuất ảnh không được phép là symlink.');
  }
  if (!fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true });
  }
  if (isSymlinkSync(outDir) || hasUnsafeParentDir(outputPath)) {
    throw new Error('Thư mục xuất ảnh không được phép là symlink.');
  }

  // Read to buffer first to prevent sharp from memory-mapping the file on Windows,
  // which locks the file and prevents overwrite/rename.
  const inputBuffer = await fs.promises.readFile(inputPath);
  let pipeline = sharp(inputBuffer);

  // Optional resize
  if (resizePercent > 0 && resizePercent < 100) {
    const metadata = await sharp(inputBuffer).metadata();
    if (metadata.width) {
      const newWidth = Math.round(metadata.width * resizePercent / 100);
      pipeline = pipeline.resize({ width: newWidth, withoutEnlargement: true });
    }
  }

  // Write to unique .part temp file in target directory, then atomically rename
  const isInPlace = isSamePath(inputPath, outputPath);
  const tempPath = `${outputPath}.part-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;

  try {
    // Format-specific encoding with optimized settings
    if (ext === '.jpg' || ext === '.jpeg') {
      await pipeline.jpeg({ quality, mozjpeg: true }).toFile(tempPath);
    } else if (ext === '.png') {
      // PNG is lossless — quality slider controls compressionLevel effort
      // compressionLevel 9 = max compression, adaptiveFiltering for better ratios
      await pipeline.png({ compressionLevel: 9, adaptiveFiltering: true }).toFile(tempPath);
    } else if (ext === '.webp') {
      await pipeline.webp({ quality }).toFile(tempPath);
    } else {
      throw new Error(`Unsupported format: ${ext}`);
    }

    const compressedStat = fs.statSync(tempPath);
    const compressedSize = compressedStat.size;

    // If compressed is larger or equal, keep original
    if (compressedSize >= originalSize) {
      try { fs.unlinkSync(tempPath); } catch {}
      if (!isInPlace) {
        const copyTemp = `${outputPath}.part-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;
        try {
          fs.copyFileSync(inputPath, copyTemp);
          if (isSymlinkSync(outDir) || isSymlinkSync(outputPath) || hasUnsafeParentDir(outputPath)) {
            throw new Error('Không cho phép ghi đè symlink.');
          }
          fs.renameSync(copyTemp, outputPath);
        } catch (copyErr) {
          try { if (fs.existsSync(copyTemp)) fs.unlinkSync(copyTemp); } catch {}
          throw copyErr;
        }
      }
      return { ok: true, outputPath, originalSize, compressedSize: originalSize, skipped: true };
    }

    // Finalize atomically
    if (isSymlinkSync(outDir) || isSymlinkSync(outputPath) || hasUnsafeParentDir(outputPath)) {
      throw new Error('Không cho phép ghi đè symlink.');
    }
    fs.renameSync(tempPath, outputPath);
    return { ok: true, outputPath, originalSize, compressedSize, skipped: false };
  } catch (err) {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      /* ignore cleanup */
    }
    throw err;
  }
}

// ── Cancellation ──

let compressCancelled = false;

function requestCancelCompress() {
  compressCancelled = true;
}

function resetCompressCancel() {
  compressCancelled = false;
}

/**
 * Batch compress images with progress reporting.
 */
async function batchCompressImages(opts = {}) {
  resetCompressCancel();
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const {
    images: rawImages = [],
    quality = 90,
    resizePercent = 100,
    sourceDir = '',
    inPlace = false,
    outputDir = '',
    onProgress = () => {},
  } = safeOpts;
  const images = Array.isArray(rawImages) ? rawImages : [];
  if (!inPlace && typeof outputDir === 'string' && outputDir.trim()) {
    if (CONTROL_CHAR_RE.test(outputDir)) {
      throw new Error('Thư mục xuất nén ảnh không hợp lệ.');
    }
    if (isSymlinkSync(outputDir.trim()) || hasUnsafeParentDir(outputDir.trim())) {
      throw new Error('Thư mục xuất ảnh không được phép là symlink.');
    }
  }

  const total = images.length;
  let completed = 0;
  let failed = 0;
  let skipped = 0;
  let totalOriginalSize = 0;
  let totalCompressedSize = 0;
  const errors = [];
  const results = [];

  for (let i = 0; i < total; i++) {
    if (compressCancelled) break;

    const img = images[i];
    if (!img || typeof img !== 'object' || typeof img.input !== 'string' || !img.input.trim()) {
      failed++;
      const errMsg = 'Thông tin ảnh nén không hợp lệ.';
      errors.push({ input: '', error: errMsg });
      results.push({ input: '', success: false, error: errMsg });
      continue;
    }
    let outPath;
    try {
      outPath = buildCompressOutputPath({
        absolutePath: img.input,
        relativePath: img.relativePath,
        sourceDir,
        inPlace,
        outputDir,
      });
    } catch (pathErr) {
      failed++;
      const errMsg = String(pathErr?.message || pathErr);
      errors.push({ input: img.input, error: errMsg });
      results.push({ input: img.input, success: false, error: errMsg });
      continue;
    }

    onProgress({
      current: i + 1,
      total,
      currentFile: img.fileName || path.basename(img.input),
      inputPath: img.input,
      status: 'processing',
    });

    try {
      const result = await compressSingleImage({
        inputPath: img.input,
        outputPath: outPath,
        quality,
        resizePercent,
      });

      totalOriginalSize += result.originalSize;
      totalCompressedSize += result.compressedSize;

      if (result.skipped) {
        skipped++;
      } else {
        completed++;
      }

      onProgress({
        current: i + 1,
        total,
        currentFile: img.fileName || path.basename(img.input),
        inputPath: img.input,
        status: result.skipped ? 'skipped' : 'done',
        originalSize: result.originalSize,
        compressedSize: result.compressedSize,
      });

      results.push({
        input: img.input,
        success: true,
        skipped: result.skipped,
        originalSize: result.originalSize,
        compressedSize: result.compressedSize,
      });
    } catch (e) {
      failed++;
      const errMsg = String(e?.message || e);
      errors.push({ input: img.input, error: errMsg });
      results.push({ input: img.input, success: false, error: errMsg });

      onProgress({
        current: i + 1,
        total,
        currentFile: img.fileName || path.basename(img.input),
        inputPath: img.input,
        status: 'error',
        error: errMsg,
      });
    }
  }

  return {
    completed,
    failed,
    skipped,
    total,
    cancelled: compressCancelled,
    totalOriginalSize,
    totalCompressedSize,
    savedBytes: totalOriginalSize - totalCompressedSize,
    errors,
    results,
  };
}

module.exports = {
  scanCompressibleImages,
  buildCompressOutputPath,
  compressSingleImage,
  batchCompressImages,
  requestCancelCompress,
  resetCompressCancel,
  isCompressibleImage,
};
