'use strict';

const fs = require('fs');
const path = require('path');
const {
  writeFixedLayoutEpub,
  estimateEpubPartBytes,
  safeEpubBaseName,
  safePdfBaseName,
} = require('../exportEpub');

const MIN_MAX_MB = 1;
const MAX_MAX_MB = 2048;
const DEFAULT_MAX_MB = 200;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_IMAGE_FILE_BYTES = 100 * 1024 * 1024;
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
    if (!(process.platform === 'darwin' && DARWIN_SYSTEM_SYMLINK_PARENTS.has(cur))) {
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

function ensureSafeDirSync(dirPath, errMsg = 'Thư mục đích không được là symlink.') {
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

function isSafeImageEntry(img) {
  if (!img || typeof img !== 'object' || typeof img.path !== 'string') return false;
  if (hasControlChars(img.path)) return false;
  const cleanPath = img.path.trim();
  if (!cleanPath) return false;
  if (hasUnsafeParentDir(cleanPath)) return false;
  try {
    const st = fs.lstatSync(cleanPath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    if (st.size > MAX_IMAGE_FILE_BYTES) return false;
  } catch (err) {
    if (!err || err.code !== 'ENOENT') return false;
  }
  return true;
}

function clampMaxMb(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_MAX_MB;
  return Math.max(MIN_MAX_MB, Math.min(MAX_MAX_MB, num));
}

function isPathContained(baseDir, targetPath) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Đóng gói danh sách ảnh thành 1 file EPUB 3 chuẩn Kindle-safe.
 * @param {object} params
 * @param {Array<{ path: string, title?: string }>} params.images
 * @param {string} params.outputPath
 * @param {object} [params.metadata]
 * @param {string} [params.metadata.title]
 * @param {string} [params.metadata.author]
 * @param {function} [params.onProgress]
 * @param {AbortSignal} [params.signal]
 */
async function buildEpubFromImages(params = {}) {
  const opts = params && typeof params === 'object' ? params : {};
  const { images, outputPath, signal } = opts;

  if (!Array.isArray(images) || images.length === 0) {
    return { ok: false, error: 'Không có ảnh để đóng gói EPUB.' };
  }
  if (typeof outputPath !== 'string' || hasControlChars(outputPath) || !outputPath.trim()) {
    return { ok: false, error: 'Thiếu đường dẫn file đầu ra.' };
  }
  const cleanOutputPath = outputPath.trim();
  if (images.some((img) => !isSafeImageEntry(img))) {
    return { ok: false, error: 'Danh sách ảnh chứa đường dẫn không hợp lệ hoặc symlink.' };
  }
  const cleanImages = images.map((img) => ({ ...img, path: img.path.trim() }));

  const safeMeta = opts.metadata && typeof opts.metadata === 'object' ? opts.metadata : {};
  const progressFn = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};

  const outDir = path.dirname(cleanOutputPath);
  if (isSymlinkSync(cleanOutputPath) || hasUnsafeParentDir(cleanOutputPath)) {
    return { ok: false, error: 'Đường dẫn file đầu ra không được là symlink.' };
  }
  try {
    ensureSafeDirSync(outDir, 'Thư mục đầu ra không được là symlink.');
  } catch (dirErr) {
    return { ok: false, error: dirErr.message };
  }

  const title = safeMeta.title || path.basename(cleanOutputPath, '.epub') || 'Comic';
  const creator = safeMeta.author || safeMeta.creator || 'Manga Crawler';

  progressFn({ message: `Đang tạo file EPUB: ${path.basename(cleanOutputPath)}`, percent: 10 });

  if (signal?.aborted) {
    throw new Error('Đã hủy đóng gói EPUB');
  }

  await writeFixedLayoutEpub({
    images: cleanImages,
    outputPath: cleanOutputPath,
    metadata: { title, creator },
  });

  progressFn({ message: `Đã tạo xong file EPUB: ${path.basename(cleanOutputPath)}`, percent: 100 });

  return { ok: true, outputPath: cleanOutputPath };
}

/**
 * Xuất danh sách ảnh hoặc chapter sang EPUB theo các chế độ đóng gói.
 * @param {object} params
 * @param {Array<{ path: string, title?: string, sz?: number }>} params.images
 * @param {string} params.mangaTitle
 * @param {string} params.outputDir
 * @param {'singleVolume'|'sizeSplit'} [params.packMode='singleVolume']
 * @param {number} [params.maxMbPerFile=200]
 * @param {object} [params.metadata]
 * @param {function} [params.onProgress]
 * @param {AbortSignal} [params.signal]
 */
async function exportEpubCore(params = {}) {
  const opts = params && typeof params === 'object' ? params : {};
  const {
    images = [],
    mangaTitle = 'Manga',
    outputDir: rawOutputDir,
    packMode = 'singleVolume',
    maxMbPerFile = 200,
    signal,
  } = opts;

  if (!Array.isArray(images) || images.length === 0) {
    return { ok: false, error: 'Không có ảnh để xuất EPUB.' };
  }
  const validImages = images
    .filter((img) => isSafeImageEntry(img))
    .map((img) => ({ ...img, path: img.path.trim() }));
  if (validImages.length === 0) {
    return { ok: false, error: 'Không có ảnh để xuất EPUB.' };
  }
  if (typeof rawOutputDir !== 'string' || hasControlChars(rawOutputDir) || !rawOutputDir.trim()) {
    return { ok: false, error: 'Thiếu thư mục đích.' };
  }
  const outputDir = rawOutputDir.trim();
  try {
    ensureSafeDirSync(outputDir, 'Thư mục đích không được là symlink.');
  } catch (dirErr) {
    return { ok: false, error: dirErr.message };
  }

  const safeMeta = opts.metadata && typeof opts.metadata === 'object' ? opts.metadata : {};
  const progressFn = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const displayTitle = typeof mangaTitle === 'string' && mangaTitle.trim() ? mangaTitle.trim() : 'Manga';
  let safeTitle = String(safeEpubBaseName(displayTitle) || '').trim();
  if (!safeTitle || safeTitle === '.' || safeTitle === '..') {
    safeTitle = 'Manga';
  }
  const outputFiles = [];

  if (packMode === 'singleVolume') {
    const outFile = path.join(outputDir, `${safeTitle}.epub`);
    if (!isPathContained(outputDir, outFile) || isSymlinkSync(outFile) || hasUnsafeParentDir(outFile)) {
      return { ok: false, error: 'Đường dẫn file EPUB đầu ra không hợp lệ.' };
    }
    const buildRes = await buildEpubFromImages({
      images: validImages,
      outputPath: outFile,
      metadata: { ...safeMeta, title: displayTitle },
      onProgress: progressFn,
      signal,
    });
    if (!buildRes || !buildRes.ok) {
      return buildRes || { ok: false, error: 'Không tạo được file EPUB.' };
    }
    outputFiles.push(outFile);
    return { ok: true, outputFiles };
  }

  // sizeSplit mode
  const maxBytes = clampMaxMb(maxMbPerFile) * 1024 * 1024;
  const sized = validImages.map((img) => {
    let sz = Number.isFinite(img.sz) && img.sz > 0 ? img.sz : 0;
    if (!sz) {
      try {
        sz = fs.lstatSync(img.path).size;
      } catch {
        sz = 100000;
      }
    }
    return { ...img, sz };
  });

  const segments = [];
  let current = [];
  const flush = () => {
    if (current.length) {
      segments.push(current);
      current = [];
    }
  };

  for (const item of sized) {
    if (current.length > 0 && estimateEpubPartBytes([...current, item]) > maxBytes) flush();
    if (estimateEpubPartBytes([item]) > maxBytes) {
      if (current.length > 0) flush();
      segments.push([item]);
      continue;
    }
    current.push(item);
  }
  flush();

  const totalParts = segments.length;
  for (let i = 0; i < totalParts; i += 1) {
    if (signal?.aborted) throw new Error('Đã hủy đóng gói EPUB');
    const partNum = i + 1;
    const partTitle = totalParts > 1 ? `${safeTitle}_Part_${String(partNum).padStart(2, '0')}` : safeTitle;
    const outFile = path.join(outputDir, `${partTitle}.epub`);
    if (!isPathContained(outputDir, outFile) || isSymlinkSync(outFile)) {
      return { ok: false, error: 'Đường dẫn file EPUB đầu ra không hợp lệ.' };
    }

    const buildRes = await buildEpubFromImages({
      images: segments[i],
      outputPath: outFile,
      metadata: { ...safeMeta, title: `${displayTitle} (Phần ${partNum}/${totalParts})` },
      onProgress: (p) => progressFn({ ...p, part: partNum, totalParts }),
      signal,
    });
    if (!buildRes || !buildRes.ok) {
      return buildRes || { ok: false, error: 'Không tạo được file EPUB.' };
    }
    outputFiles.push(outFile);
  }

  return { ok: true, outputFiles };
}

module.exports = {
  buildEpubFromImages,
  exportEpubCore,
};
