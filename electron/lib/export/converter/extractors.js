'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { safeExtractZip } = require('../../extras/safeExtractZip');
const { IMAGE_EXT } = require('../../library/listChapterImageFiles');

const MAX_WALK_DEPTH = 16;
const MAX_IMAGES = 20_000;
const MAX_BOOK_FILE_BYTES = 2 * 1024 * 1024 * 1024;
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

function ensureSafeDirSync(dirPath) {
  if (hasUnsafeParentDir(dirPath)) {
    throw new Error('Thư mục tạm trích xuất không được là symlink hoặc không phải thư mục.');
  }
  let st = null;
  try {
    st = fs.lstatSync(dirPath);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error('Thư mục tạm trích xuất không được là symlink hoặc không phải thư mục.');
    }
    return;
  }
  fs.mkdirSync(dirPath, { recursive: true });
  const created = fs.lstatSync(dirPath);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error('Thư mục tạm trích xuất không được là symlink hoặc không phải thư mục.');
  }
}

function findImagesRecursively(dir, baseRel = '', depth = 0, state = { count: 0 }) {
  if (typeof dir !== 'string' || hasControlChars(dir) || !dir.trim() || depth > MAX_WALK_DEPTH || state.count >= MAX_IMAGES) {
    return [];
  }
  if (depth === 0) {
    if (hasUnsafeParentDir(dir)) {
      return [];
    }
    let rootStat = null;
    try {
      rootStat = fs.lstatSync(dir);
    } catch {
      rootStat = null;
    }
    if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return [];
    }
  }
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const results = [];
  for (const entry of entries) {
    if (state.count >= MAX_IMAGES) break;
    if (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()) continue;
    const fullPath = path.join(dir, entry.name);
    let entryStat;
    try {
      entryStat = fs.lstatSync(fullPath);
    } catch {
      continue;
    }
    if (entryStat.isSymbolicLink()) continue;
    const relPath = baseRel ? `${baseRel}/${entry.name}` : entry.name;

    if (entryStat.isDirectory()) {
      results.push(...findImagesRecursively(fullPath, relPath, depth + 1, state));
    } else if (entryStat.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (IMAGE_EXT.has(ext)) {
        state.count += 1;
        results.push({
          path: fullPath,
          name: entry.name,
          relPath,
        });
      }
    }
  }

  if (depth === 0) {
    results.sort((a, b) => a.relPath.localeCompare(b.relPath, undefined, { numeric: true, sensitivity: 'base' }));
  }
  return results;
}

/**
 * Trích xuất toàn bộ ảnh từ file sách hoặc thư mục ảnh.
 * @param {string} sourcePath
 * @param {string} tempExtractDir
 * @param {object} [opts]
 * @param {function} [opts.onProgress]
 * @param {AbortSignal} [opts.signal]
 */
async function extractImagesFromBook(sourcePath, tempExtractDir, opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const onProgress = typeof safeOpts.onProgress === 'function' ? safeOpts.onProgress : () => {};
  const { signal } = safeOpts;
  if (typeof sourcePath !== 'string' || hasControlChars(sourcePath) || !sourcePath.trim()) {
    return { ok: false, error: 'Đường dẫn file nguồn không hợp lệ.' };
  }
  const rawSource = sourcePath.trim();
  const resolved = path.resolve(rawSource);

  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch {
    return { ok: false, error: `Không tìm thấy file nguồn: ${path.basename(resolved)}` };
  }
  if (hasUnsafeParentDir(resolved) || stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) {
    return { ok: false, error: 'Đường dẫn nguồn không hợp lệ (symlink hoặc không phải tệp/thư mục).' };
  }
  if (stat.isFile() && stat.size > MAX_BOOK_FILE_BYTES) {
    return { ok: false, error: 'Tệp nguồn vượt quá giới hạn dung lượng.' };
  }
  const title = path.basename(resolved, path.extname(resolved));

  if (signal?.aborted) throw new Error('Đã hủy trích xuất');

  // Trường hợp nguồn là Thư mục
  if (stat.isDirectory()) {
    onProgress({ message: 'Đang quét ảnh trong thư mục...' });
    const images = findImagesRecursively(resolved);
    if (!images.length) {
      return { ok: false, error: 'Không tìm thấy ảnh hợp lệ trong thư mục nguồn.' };
    }
    return { ok: true, images, title };
  }

  // Trường hợp nguồn là File sách
  if (typeof tempExtractDir !== 'string' || hasControlChars(tempExtractDir) || !tempExtractDir.trim()) {
    return { ok: false, error: 'Thư mục tạm trích xuất không hợp lệ.' };
  }
  const rawTempDir = tempExtractDir.trim();
  const resolvedTempDir = path.resolve(rawTempDir);
  try {
    ensureSafeDirSync(resolvedTempDir);
  } catch (dirErr) {
    return { ok: false, error: dirErr.message };
  }

  const ext = path.extname(resolved).toLowerCase();

  // 1. Định dạng ZIP / CBZ / EPUB
  if (['.cbz', '.zip', '.epub'].includes(ext)) {
    onProgress({ message: `Đang giải nén ${ext.toUpperCase()}: ${path.basename(resolved)}` });
    try {
      await safeExtractZip(resolved, { dir: resolvedTempDir });
    } catch (zipErr) {
      return { ok: false, error: `Lỗi giải nén ${ext}: ${String(zipErr?.message || zipErr)}` };
    }

    const images = findImagesRecursively(resolvedTempDir);
    if (!images.length) {
      return { ok: false, error: `Không tìm thấy ảnh bên trong tệp ${ext.toUpperCase()}.` };
    }
    return { ok: true, images, title };
  }

  // 2. Định dạng PDF
  if (ext === '.pdf') {
    onProgress({ message: `Đang trích xuất các trang PDF: ${path.basename(resolved)}` });
    try {
      // Internal renderer — pdf-to-png-converter is broken on Windows with
      // pdfjs v5 ("Invalid factory url ... must include trailing slash").
      // See electron/lib/shared/pdfToPng.js.
      const { pdfToPng } = require('../../shared/pdfToPng');
      const pngPages = await pdfToPng(resolved, {
        outputFolder: resolvedTempDir,
        viewportScale: 1.5,
      });

      const images = pngPages.map((p, idx) => ({
        path: p.path,
        name: path.basename(p.path),
        relPath: path.basename(p.path),
        pageIndex: idx + 1,
      }));

      return { ok: true, images, title };
    } catch (pdfErr) {
      return { ok: false, error: `Lỗi trích xuất PDF: ${String(pdfErr?.message || pdfErr)}` };
    }
  }

  // 3. Định dạng MOBI
  if (['.mobi', '.azw', '.azw3'].includes(ext)) {
    onProgress({ message: `Đang giải nén ${ext.toUpperCase()}: ${path.basename(resolved)}` });
    try {
      const { loadMobiFromFilePath } = require('../../reader/loaders/loadMobiForOfflineRead');
      const mobiResult = await loadMobiFromFilePath(resolved, {
        tempRoot: resolvedTempDir,
      });

      if (!mobiResult.ok) {
        return { ok: false, error: mobiResult.error || 'Không thể giải nén MOBI' };
      }

      let images = findImagesRecursively(resolvedTempDir);
      // If EPUB comic spine pages exist (_epub_pages), use them to avoid raw duplicate assets (e.g. OEBPS/Images)
      const spinePages = images.filter((img) => img.path.includes('_epub_pages'));
      if (spinePages.length > 0) {
        images = spinePages;
      }
      if (!images.length && mobiResult.textEbookPath && fs.existsSync(mobiResult.textEbookPath) && !isSymlinkSync(mobiResult.textEbookPath)) {
        try {
          const epubExtractDir = path.join(resolvedTempDir, 'epub_unpacked');
          ensureSafeDirSync(epubExtractDir);
          await safeExtractZip(mobiResult.textEbookPath, { dir: epubExtractDir });
          images = findImagesRecursively(epubExtractDir);
        } catch (_) {}
      }

      if (!images.length) {
        return { ok: false, error: 'Không tìm thấy ảnh sau khi giải nén MOBI.' };
      }
      return { ok: true, images, title };
    } catch (mobiErr) {
      return { ok: false, error: `Lỗi giải nén MOBI: ${String(mobiErr?.message || mobiErr)}` };
    }
  }

  return { ok: false, error: `Định dạng tệp không được hỗ trợ: ${ext}` };
}

module.exports = {
  findImagesRecursively,
  extractImagesFromBook,
  MAX_WALK_DEPTH,
  MAX_IMAGES,
};
