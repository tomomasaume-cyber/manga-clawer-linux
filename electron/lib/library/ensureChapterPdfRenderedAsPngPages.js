'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const { listChapterImageFiles, CHAPTER_PDF_RASTER_SUBDIR } = require('./listChapterImageFiles');

const META_BASENAME = '.pdf_png_extract.json';
const MAX_CHAPTER_PDF_PAGES = 2000;
const MAX_META_BYTES = 1 * 1024 * 1024;
const MAX_PDF_BYTES = 500 * 1024 * 1024;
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

function writeFileAtomic(targetPath, content) {
  const dir = path.dirname(targetPath);
  if (hasUnsafeParentDir(targetPath) || !isSafeRegularDirSync(dir) || isSymlinkSync(targetPath)) {
    throw new Error('Refusing atomic write to symlinked or invalid directory or file');
  }
  const tmpPath = `${targetPath}.part-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, content, { mode: 0o600, flag: 'wx' });
    if (hasUnsafeParentDir(targetPath) || !isSafeRegularDirSync(dir) || isSymlinkSync(targetPath)) {
      throw new Error('Refusing atomic write to symlinked or invalid directory or file');
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (!isSymlinkSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    } catch {}
    throw err;
  }
}

async function ensurePdfjsWorker() {
  const pdfjsLib = await import('pdfjs-dist/legacy/build/pdf.mjs');
  if (!pdfjsLib.GlobalWorkerOptions.workerSrc || pdfjsLib.GlobalWorkerOptions.workerSrc === './pdf.worker.mjs') {
    const resolved_worker_path = require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
    pdfjsLib.GlobalWorkerOptions.workerSrc = pathToFileURL(resolved_worker_path).href;
  }
}

/**
 * When a chapter folder has no raster images but contains exactly one PDF
 * (e.g. Google Drive chapter from TruyenTuoiTho), render pages under CHAPTER_PDF_RASTER_SUBDIR
 * (001.png, 002.png, …) so listChapterImageFiles / reader can display them. Cached via .pdf_png_extract.json.
 *
 * @param {string} chapterDir
 * @returns {Promise<{ ok: boolean, error?: string, extracted?: boolean }>}
 */
async function ensureChapterPdfRenderedAsPngPages(chapterDir) {
  if (typeof chapterDir !== 'string' || CONTROL_CHAR_RE.test(chapterDir)) {
    return { ok: false, error: 'Không tìm thấy thư mục chương.' };
  }
  const dir = chapterDir.trim();
  if (!dir) {
    return { ok: false, error: 'Không tìm thấy thư mục chương.' };
  }
  let dirStat;
  try {
    dirStat = fs.lstatSync(dir);
  } catch {
    return { ok: false, error: 'Không tìm thấy thư mục chương.' };
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || hasUnsafeParentDir(dir)) {
    return { ok: false, error: 'Đường dẫn không phải thư mục chương hợp lệ.' };
  }

  const listed = listChapterImageFiles(dir);
  if (listed.ok && listed.files.length > 0) {
    return { ok: true, extracted: false };
  }

  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return { ok: false, error: 'Không đọc được danh sách file.' };
  }

  const pdf_basenames = names.filter((name) => {
    if (name.startsWith('._')) return false;
    return name.toLowerCase().endsWith('.pdf');
  });
  if (pdf_basenames.length !== 1) {
    return { ok: true, extracted: false };
  }
  pdf_basenames.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  const pdf_basename = pdf_basenames[0];
  const pdf_path = path.join(dir, pdf_basename);

  let pdf_stat;
  try {
    pdf_stat = fs.lstatSync(pdf_path);
  } catch {
    return { ok: false, error: 'Không đọc được file PDF.' };
  }
  if (pdf_stat.isSymbolicLink() || !pdf_stat.isFile()) {
    return { ok: false, error: 'Tệp PDF không hợp lệ.' };
  }
  if (pdf_stat.size > MAX_PDF_BYTES) {
    return { ok: false, error: 'Tệp PDF vượt quá dung lượng cho phép.' };
  }

  const meta_path = path.join(dir, META_BASENAME);
  let cached_page_count = 0;
  const raster_dir = path.join(dir, CHAPTER_PDF_RASTER_SUBDIR);

  let existingRasterStat = null;
  try {
    existingRasterStat = fs.lstatSync(raster_dir);
  } catch {
    existingRasterStat = null;
  }
  if (existingRasterStat && (existingRasterStat.isSymbolicLink() || !existingRasterStat.isDirectory())) {
    return { ok: false, error: 'Thư mục đệm trang PDF không hợp lệ.' };
  }

  try {
    const metaStat = fs.lstatSync(meta_path);
    if (!metaStat.isSymbolicLink() && metaStat.isFile() && metaStat.size <= MAX_META_BYTES && existingRasterStat) {
      const meta = JSON.parse(fs.readFileSync(meta_path, 'utf8'));
      const rawPageCount = Number(meta && meta.pageCount);
      if (
        meta &&
        typeof meta === 'object' &&
        !Array.isArray(meta) &&
        meta.pdfBase === pdf_basename &&
        Number(meta.pdfMtimeMs) === pdf_stat.mtimeMs &&
        Number.isInteger(rawPageCount) &&
        rawPageCount > 0 &&
        rawPageCount <= MAX_CHAPTER_PDF_PAGES
      ) {
        cached_page_count = rawPageCount;
        let valid_pages = 0;
        for (let i = 1; i <= cached_page_count; i += 1) {
          const png_path = path.join(raster_dir, `${String(i).padStart(3, '0')}.png`);
          try {
            const pngStat = fs.lstatSync(png_path);
            if (!pngStat.isSymbolicLink() && pngStat.isFile() && pngStat.size > 0) {
              valid_pages += 1;
            }
          } catch {
            // Invalid or missing cached page
          }
        }
        if (valid_pages === cached_page_count) {
          return { ok: true, extracted: false };
        }
      }
    }
  } catch {
    // Re-render below
  }

  await ensurePdfjsWorker();
  // Internal renderer — see electron/lib/shared/pdfToPng.js (the
  // pdf-to-png-converter package throws "Invalid factory url" on Windows).
  const { pdfToPng } = require('../shared/pdfToPng');

  let total_pages = 0;
  try {
    const meta_pages = await pdfToPng(pdf_path, {
      disableFontFace: true,
      useSystemFonts: true,
      viewportScale: 2.0,
      returnMetadataOnly: true,
    });
    total_pages = meta_pages.length;
  } catch (e) {
    const msg = String(e?.message || e).toLowerCase();
    if (msg.includes('password') || msg.includes('encrypted') || msg.includes('no password given')) {
      return { ok: false, error: 'PDF được bảo vệ mật khẩu, không render được.' };
    }
    return { ok: false, error: String(e?.message || e) || 'Không đọc được PDF.' };
  }

  if (!total_pages) {
    return { ok: false, error: 'PDF không có trang.' };
  }
  total_pages = Math.min(total_pages, MAX_CHAPTER_PDF_PAGES);

  if (hasUnsafeParentDir(raster_dir)) {
    return { ok: false, error: 'Thư mục đệm trang PDF không hợp lệ.' };
  }
  try {
    const preRasterStat = fs.lstatSync(raster_dir);
    if (preRasterStat.isSymbolicLink() || !preRasterStat.isDirectory()) {
      return { ok: false, error: 'Thư mục đệm trang PDF không hợp lệ.' };
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      return { ok: false, error: 'Không tạo được thư mục đệm trang PDF.' };
    }
    try {
      fs.mkdirSync(raster_dir, { recursive: true });
    } catch {
      return { ok: false, error: 'Không tạo được thư mục đệm trang PDF.' };
    }
  }
  try {
    const verifyRasterStat = fs.lstatSync(raster_dir);
    if (hasUnsafeParentDir(raster_dir) || verifyRasterStat.isSymbolicLink() || !verifyRasterStat.isDirectory()) {
      return { ok: false, error: 'Thư mục đệm trang PDF không hợp lệ.' };
    }
  } catch {
    return { ok: false, error: 'Không tạo được thư mục đệm trang PDF.' };
  }

  for (let i = 1; i <= total_pages; i += 1) {
    const pages = await pdfToPng(pdf_path, {
      disableFontFace: true,
      useSystemFonts: true,
      viewportScale: 2.0,
      pagesToProcess: [i],
      returnPageContent: true,
    });
    if (pages[0]?.content) {
      const out_name = `${String(i).padStart(3, '0')}.png`;
      writeFileAtomic(path.join(raster_dir, out_name), pages[0].content);
    }
  }

  try {
    writeFileAtomic(
      meta_path,
      JSON.stringify({
        pdfBase: pdf_basename,
        pdfMtimeMs: pdf_stat.mtimeMs,
        pageCount: total_pages,
      })
    );
  } catch {
    // Non-fatal
  }

  return { ok: true, extracted: true };
}

module.exports = {
  ensureChapterPdfRenderedAsPngPages,
  META_BASENAME,
  CHAPTER_PDF_RASTER_SUBDIR,
  MAX_CHAPTER_PDF_PAGES,
  MAX_META_BYTES,
  MAX_PDF_BYTES,
};
