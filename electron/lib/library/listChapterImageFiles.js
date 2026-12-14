'use strict';

const fs = require('fs');
const path = require('path');

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif']);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const MAX_CHAPTER_IMAGES = 10_000;

/** Raster pages extracted from a single-chapter PDF (see ensureChapterPdfRenderedAsPngPages). */
const CHAPTER_PDF_RASTER_SUBDIR = '_drive_pdf_pages';

function isSafeRegularImageFile(targetDir, entry, namePrefix = '') {
  if (!entry || typeof entry.name !== 'string') return false;
  if (!entry.isFile() || entry.isSymbolicLink()) return false;
  const name = entry.name;
  if (name.startsWith('._')) return false;
  if (namePrefix && !name.startsWith(namePrefix)) return false;
  const ext = path.extname(name).toLowerCase();
  if (!IMAGE_EXT.has(ext)) return false;
  try {
    const est = fs.lstatSync(path.join(targetDir, name));
    return !est.isSymbolicLink() && est.isFile();
  } catch {
    return false;
  }
}

/**
 * Liệt kê file ảnh trong thư mục một chương (đã tải), sort theo tên (numeric).
 * @param {string} chapterDir
 * @param {{ namePrefix?: string }} [options]
 * @returns {{ ok: boolean, error?: string, files: string[] }}
 */
function listChapterImageFiles(chapterDir, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (typeof opts.namePrefix === 'string' && CONTROL_CHAR_RE.test(opts.namePrefix)) {
    return { ok: false, error: 'Tiền tố tên tệp không hợp lệ.', files: [] };
  }
  const namePrefix = typeof opts.namePrefix === 'string' ? opts.namePrefix : '';
  if (typeof chapterDir !== 'string' || CONTROL_CHAR_RE.test(chapterDir)) {
    return { ok: false, error: 'Không tìm thấy thư mục chương.', files: [] };
  }
  const dir = chapterDir.trim();
  if (!dir) {
    return { ok: false, error: 'Không tìm thấy thư mục chương.', files: [] };
  }
  let st;
  try {
    st = fs.lstatSync(dir);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { ok: false, error: 'Không tìm thấy thư mục chương.', files: [] };
    }
    return { ok: false, error: 'Không đọc được thư mục chương.', files: [] };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return { ok: false, error: 'Không phải thư mục.', files: [] };
  }
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { ok: false, error: 'Không đọc được danh sách file.', files: [] };
  }
  const basenames = entries
    .filter((entry) => isSafeRegularImageFile(dir, entry, namePrefix))
    .map((entry) => entry.name);
  basenames.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  if (basenames.length > 0) {
    return { ok: true, files: basenames.slice(0, MAX_CHAPTER_IMAGES) };
  }

  const raster_dir = path.join(dir, CHAPTER_PDF_RASTER_SUBDIR);
  let rasterStat;
  try {
    rasterStat = fs.lstatSync(raster_dir);
  } catch {
    return { ok: true, files: [] };
  }
  if (rasterStat.isSymbolicLink() || !rasterStat.isDirectory()) {
    return { ok: true, files: [] };
  }
  let sub_entries;
  try {
    sub_entries = fs.readdirSync(raster_dir, { withFileTypes: true });
  } catch {
    return { ok: true, files: [] };
  }
  const raster_files = sub_entries
    .filter((entry) => isSafeRegularImageFile(raster_dir, entry))
    .map((entry) => `${CHAPTER_PDF_RASTER_SUBDIR}/${entry.name}`);
  raster_files.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  return { ok: true, files: raster_files.slice(0, MAX_CHAPTER_IMAGES) };
}

module.exports = { listChapterImageFiles, IMAGE_EXT, CHAPTER_PDF_RASTER_SUBDIR, MAX_CHAPTER_IMAGES };
