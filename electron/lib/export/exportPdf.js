'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');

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
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    if (!(process.platform === 'darwin' && DARWIN_SYSTEM_SYMLINK_PARENTS.has(cur))) {
      try {
        const st = fs.lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) return true;
      } catch (err) {
        if (!err || err.code !== 'ENOENT') return true;
      }
    }
    cur = parent;
  }
}
const { resolveChapterDir, resolveMangaDir } = require('../download/connector/connectorPathUtils');
const { listChapterImageFiles, IMAGE_EXT } = require('../library/listChapterImageFiles');
const {
  formatFolderName,
  formatChapterTitle,
  isFlatChapterLayout,
  getFlatChapterImageNamePrefix,
  sortChaptersForExport,
} = require('../shared/mangaUtils');
const { processImageForDoublePageRotation, processRotateDoublePage } = require('./image/rotateDoublePage');
const { generatePdf } = require('./pdfGenerator');

const MAX_PDF_BASENAME = 180;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_RECURSE_DEPTH = 8;

function assertSafeOutputPath(p, label = 'Đường dẫn xuất PDF') {
  if (typeof p !== 'string' || !p.trim() || CONTROL_CHAR_RE.test(p)) {
    throw new Error(`${label} không hợp lệ.`);
  }
  const clean = path.resolve(p.trim());
  if (isSymlinkSync(path.dirname(clean)) || hasUnsafeParentDir(clean)) {
    throw new Error('Không cho phép ghi đè symlink.');
  }
  try {
    const st = fs.lstatSync(clean);
    if (st.isSymbolicLink()) {
      throw new Error('Không cho phép ghi đè symlink.');
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') throw err;
  }
  return clean;
}

function assertRegularImageFile(filePath, displayName) {
  if (hasUnsafeParentDir(filePath)) {
    throw new Error(`Ảnh nguồn không hợp lệ hoặc là symlink: ${displayName}`);
  }
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch (e) {
    throw new Error(`Không đọc được file: ${displayName} (${String(e?.message || e)})`);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Ảnh nguồn không hợp lệ hoặc là symlink: ${displayName}`);
  }
  return st;
}

// ─── Naming helpers ───────────────────────────────────────────────────────────

/**
 * Tên file .pdf cho single volume.
 * @param {string} mangaTitle
 * @returns {string}
 */
function safePdfBaseName(mangaTitle) {
  return formatFolderName(mangaTitle, MAX_PDF_BASENAME).trim() || 'Manga';
}

/**
 * Tên file .pdf cho một phần khi chia theo dung lượng (Part 01, 02, …).
 * @param {string} mangaTitle
 * @param {number} partIndex1Based
 * @param {number} totalParts
 * @returns {string}
 */
function safePartPdfBaseName(mangaTitle, partIndex1Based, totalParts) {
  const m = safePdfBaseName(mangaTitle);
  const width = Math.max(2, String(totalParts).length);
  const part = String(partIndex1Based).padStart(width, '0');
  const joined = `${m} - Part ${part}`;
  return formatFolderName(joined, MAX_PDF_BASENAME) || `Part-${part}`;
}

/**
 * Tên file .pdf cho một chương khi chia theo chương.
 * @param {string} mangaTitle
 * @param {string} chapterTitle
 * @returns {string}
 */
function safeChapterPdfBaseName(mangaTitle, chapterTitle) {
  const m = formatFolderName(mangaTitle, 80).trim() || 'Manga';
  const c = formatChapterTitle(chapterTitle).substring(0, 80);
  const joined = `${m} - ${c}`;
  return formatFolderName(joined, MAX_PDF_BASENAME) || `${m}-chapter`;
}

// ─── Path helpers ─────────────────────────────────────────────────────────────

/**
 * @param {string} mangaDirResolved
 * @param {string} chapterDirResolved
 */
function assertChapterDirUnderManga(mangaDirResolved, chapterDirResolved) {
  const isWin = process.platform === 'win32';
  const a = isWin ? mangaDirResolved.toLowerCase() : mangaDirResolved;
  const b = isWin ? chapterDirResolved.toLowerCase() : chapterDirResolved;
  const rel = path.relative(a, b);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error('Đường dẫn chương không hợp lệ.');
  }
}

// ─── Image collection ─────────────────────────────────────────────────────────

/**
 * Thu thập file ảnh từ thư mục chương.
 * Nếu flatten=true, đệ quy vào thư mục con và sắp xếp tự nhiên.
 * @param {string} chapterDir
 * @param {boolean} flatten
 * @returns {string[]} — đường dẫn tương đối từ chapterDir
 */
function collectChapterImages(chapterDir, flatten, listOptions = {}) {
  if (!flatten) {
    const result = listChapterImageFiles(chapterDir, listOptions);
    if (result.ok && result.files && result.files.length > 0) {
      return result.files;
    }
  }

  function recurse(dir, base, depth = 0) {
    const results = [];
    if (depth > MAX_RECURSE_DEPTH) return results;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return results; }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      const fullEntry = path.join(dir, e.name);
      let st;
      try {
        st = fs.lstatSync(fullEntry);
      } catch (_) {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      const rel = base ? `${base}/${e.name}` : e.name;
      if (st.isDirectory()) {
        results.push(...recurse(fullEntry, rel, depth + 1));
      } else if (st.isFile() && IMAGE_EXT.has(path.extname(e.name).toLowerCase())) {
        results.push(rel);
      }
    }
    return results;
  }

  const allFiles = recurse(chapterDir, '');
  allFiles.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  return allFiles;
}

// ─── Rotate double-page ───────────────────────────────────────────────────────

/**
 * Tạo thư mục tạm để xử lý ảnh (xoay trang đôi).
 * @returns {string}
 */
function createTempProcessingDir() {
  const tempRoot = path.join(os.tmpdir(), 'manga-pdf-rotate');
  if (isSymlinkSync(tempRoot) || hasUnsafeParentDir(tempRoot)) {
    throw new Error('Không cho phép sử dụng thư mục tạm symlink.');
  }
  if (!fs.existsSync(tempRoot)) {
    fs.mkdirSync(tempRoot, { recursive: true });
  }
  if (isSymlinkSync(tempRoot) || hasUnsafeParentDir(tempRoot)) {
    throw new Error('Không cho phép sử dụng thư mục tạm symlink.');
  }
  const uniqueDir = path.join(tempRoot, `process-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`);
  fs.mkdirSync(uniqueDir, { recursive: true });
  return uniqueDir;
}

/**
 * Dọn dẹp thư mục tạm.
 * @param {string} dir
 */
function cleanupTempDir(dir) {
  try {
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch (_) {
    // Ignore cleanup errors
  }
}

// ─── Export modes ─────────────────────────────────────────────────────────────

/**
 * @param {object} opts
 * @param {string} opts.baseSaveDir
 * @param {string} opts.mangaTitle
 * @param {Array<{title: string, folderBasename?: string}>} opts.chapters
 * @param {string} opts.outputFile — đường dẫn đầy đủ bao gồm .pdf
 * @param {object} opts.chapterFolderFormat
 * @param {boolean} [opts.flattenSubfolders]
 * @param {boolean} [opts.rotateDoublePage]
 * @param {number} [opts.rotateThreshold]
 * @param {boolean} [opts.pdfSeamless]
 * @param {string} [opts.absoluteMangaDir]
 * @param {(p: {done: number, total: number, label: string}) => void} [opts.onProgress]
 * @returns {Promise<string[]>}
 */
async function exportSingleVolumePdf(opts) {
  for (const field of [opts.baseSaveDir, opts.absoluteMangaDir]) {
    if (typeof field === 'string' && CONTROL_CHAR_RE.test(field)) {
      throw new Error('Đường dẫn nguồn truyện không hợp lệ.');
    }
  }
  const base = String(opts.baseSaveDir || '').trim();
  const mt = String(opts.mangaTitle || '').trim();
  const chapters = sortChaptersForExport(opts.chapters);
  const outputFile = assertSafeOutputPath(opts.outputFile, 'Đường dẫn file .pdf');
  const chapterFolderFormat = opts.chapterFolderFormat;
  const onProgress = opts.onProgress;
  const flatten = Boolean(opts.flattenSubfolders);
  const rotateDoublePage = Boolean(opts.rotateDoublePage);
  const rotateThreshold = opts.rotateThreshold || 1.2;
  const pdfSeamless = Boolean(opts.pdfSeamless);

  const absDir = String(opts.absoluteMangaDir || '').trim();
  const mangaDir = absDir ? path.resolve(absDir) : resolveMangaDir(base, mt);
  const mangaResolved = path.resolve(mangaDir);

  // Thu thập ảnh từ tất cả chương
  const allItems = [];
  for (const ch of chapters) {
    const ct = String(ch.title || '').trim();
    if (!ct) continue;
    if (typeof ch.folderBasename === 'string' && CONTROL_CHAR_RE.test(ch.folderBasename)) {
      throw new Error('Tên thư mục chương không hợp lệ.');
    }
    const fb = String(ch.folderBasename || '').trim();
    const chapterDir = fb ? path.join(mangaResolved, fb) : resolveChapterDir(base, mt, ct, chapterFolderFormat, ch.volume);
    assertChapterDirUnderManga(mangaResolved, path.resolve(chapterDir));
    const listOptions =
      isFlatChapterLayout(chapterFolderFormat) && !fb
        ? { namePrefix: getFlatChapterImageNamePrefix(ct, chapterFolderFormat) }
        : {};
    const files = collectChapterImages(chapterDir, flatten, listOptions);
    if (!files.length) throw new Error(`Không có ảnh trong chương: ${ct}`);
    for (const name of files) {
      if (path.basename(name).includes('..')) continue;
      const fullPath = path.join(chapterDir, name);
      assertRegularImageFile(fullPath, path.basename(name));
      allItems.push({ full: fullPath, title: ct, baseName: path.basename(name), ext: path.extname(name).toLowerCase() });
    }
  }
  if (!allItems.length) throw new Error('Không có ảnh để đóng gói.');

  const { processedItems, tempDir } = await processRotateDoublePage(allItems, rotateDoublePage, rotateThreshold, onProgress);

  try {
    await generatePdf({
      images: processedItems.map((item) => ({ path: item.full, title: item.title })),
      outputPath: outputFile,
      metadata: { title: mt, creator: 'Manga Crawler Export' },
      seamless: pdfSeamless,
      generateToc: opts.generateToc,
      onProgress,
    });
    return [outputFile];
  } finally {
    if (tempDir) cleanupTempDir(tempDir);
  }
}

/**
 * @param {object} opts
 * @param {string} opts.baseSaveDir
 * @param {string} opts.mangaTitle
 * @param {Array<{title: string, folderBasename?: string}>} opts.chapters
 * @param {string} opts.outputDir
 * @param {number} opts.maxBytes
 * @param {object} opts.chapterFolderFormat
 * @param {boolean} [opts.flattenSubfolders]
 * @param {boolean} [opts.rotateDoublePage]
 * @param {number} [opts.rotateThreshold]
 * @param {boolean} [opts.pdfSeamless]
 * @param {string} [opts.absoluteMangaDir]
 * @param {(p: {done: number, total: number, label: string}) => void} [opts.onProgress]
 * @returns {Promise<string[]>}
 */
async function exportSizeSplitPdf(opts) {
  for (const field of [opts.baseSaveDir, opts.absoluteMangaDir, opts.outputDir]) {
    if (typeof field === 'string' && CONTROL_CHAR_RE.test(field)) {
      throw new Error('Đường dẫn xuất PDF không hợp lệ.');
    }
  }
  const base = String(opts.baseSaveDir || '').trim();
  const mt = String(opts.mangaTitle || '').trim();
  const chapters = sortChaptersForExport(opts.chapters);
  const outputDir = String(opts.outputDir || '').trim();
  const chapterFolderFormat = opts.chapterFolderFormat;
  const onProgress = opts.onProgress;
  const maxBytes = Number(opts.maxBytes);
  const flatten = Boolean(opts.flattenSubfolders);
  const rotateDoublePage = Boolean(opts.rotateDoublePage);
  const rotateThreshold = opts.rotateThreshold || 1.2;
  const pdfSeamless = Boolean(opts.pdfSeamless);

  if (!Number.isFinite(maxBytes) || maxBytes < 1024 * 1024) {
    throw new Error('Giới hạn dung lượng mỗi file không hợp lệ (tối thiểu 1 MB).');
  }

  const absDir = String(opts.absoluteMangaDir || '').trim();
  const mangaDir = absDir ? path.resolve(absDir) : resolveMangaDir(base, mt);
  const mangaResolved = path.resolve(mangaDir);

  // Thu thập ảnh từ tất cả chương
  const allItems = [];
  for (const ch of chapters) {
    const ct = String(ch.title || '').trim();
    if (!ct) continue;
    if (typeof ch.folderBasename === 'string' && CONTROL_CHAR_RE.test(ch.folderBasename)) {
      throw new Error('Tên thư mục chương không hợp lệ.');
    }
    const fb = String(ch.folderBasename || '').trim();
    const chapterDir = fb ? path.join(mangaResolved, fb) : resolveChapterDir(base, mt, ct, chapterFolderFormat, ch.volume);
    assertChapterDirUnderManga(mangaResolved, path.resolve(chapterDir));
    const listOptions =
      isFlatChapterLayout(chapterFolderFormat) && !fb
        ? { namePrefix: getFlatChapterImageNamePrefix(ct, chapterFolderFormat) }
        : {};
    const files = collectChapterImages(chapterDir, flatten, listOptions);
    if (!files.length) throw new Error(`Không có ảnh trong chương: ${ct}`);
    for (const name of files) {
      if (path.basename(name).includes('..')) continue;
      const fullPath = path.join(chapterDir, name);
      assertRegularImageFile(fullPath, path.basename(name));
      allItems.push({ full: fullPath, title: ct, baseName: path.basename(name), ext: path.extname(name).toLowerCase() });
    }
  }
  if (!allItems.length) throw new Error('Không có ảnh để đóng gói.');

  const { processedItems, tempDir } = await processRotateDoublePage(allItems, rotateDoublePage, rotateThreshold, onProgress);

  const outputFiles = [];

  try {
    // Bin-pack theo dung lượng
    const segments = [];
    let current = [];
    let currentSize = 0;
    const flush = () => { if (current.length) { segments.push(current); current = []; currentSize = 0; } };

    for (const item of processedItems) {
      const st = assertRegularImageFile(item.full, item.baseName);
      const sz = st.size;
      if (current.length > 0 && currentSize + sz > maxBytes) flush();
      if (sz > maxBytes) {
        if (current.length > 0) flush();
        segments.push([{ ...item, sz }]);
        continue;
      }
      current.push({ ...item, sz });
      currentSize += sz;
    }
    flush();

    const totalParts = segments.length;

    for (let i = 0; i < segments.length; i++) {
      const fileBase = `${safePartPdfBaseName(mt, i + 1, totalParts)}.pdf`;
      const outPath = assertSafeOutputPath(path.join(outputDir, fileBase));
      console.log(`[ExportPDF] Generating part ${i + 1}/${totalParts}: ${fileBase}`);
      await generatePdf({
        images: segments[i].map((item) => ({ path: item.full, title: item.title })),
        outputPath: outPath,
        metadata: { title: `${mt} - Part ${String(i + 1).padStart(2, '0')}`, creator: 'Manga Crawler Export' },
        seamless: pdfSeamless,
        generateToc: opts.generateToc,
        onProgress,
      });
      outputFiles.push(outPath);
    }
  } finally {
    if (tempDir) cleanupTempDir(tempDir);
  }

  return outputFiles;
}

/**
 * @param {object} opts
 * @param {string} opts.baseSaveDir
 * @param {string} opts.mangaTitle
 * @param {Array<{title: string, folderBasename?: string}>} opts.chapters
 * @param {string} opts.outputDir
 * @param {object} opts.chapterFolderFormat
 * @param {boolean} [opts.flattenSubfolders]
 * @param {boolean} [opts.rotateDoublePage]
 * @param {number} [opts.rotateThreshold]
 * @param {boolean} [opts.pdfSeamless]
 * @param {string} [opts.absoluteMangaDir]
 * @param {(p: {done: number, total: number, label: string}) => void} [opts.onProgress]
 * @returns {Promise<string[]>}
 */
async function exportChapterSplitPdf(opts) {
  for (const field of [opts.baseSaveDir, opts.absoluteMangaDir, opts.outputDir]) {
    if (typeof field === 'string' && CONTROL_CHAR_RE.test(field)) {
      throw new Error('Đường dẫn xuất PDF không hợp lệ.');
    }
  }
  const base = String(opts.baseSaveDir || '').trim();
  const mt = String(opts.mangaTitle || '').trim();
  const chapters = sortChaptersForExport(opts.chapters);
  const outputDir = String(opts.outputDir || '').trim();
  const chapterFolderFormat = opts.chapterFolderFormat;
  const onProgress = opts.onProgress;
  const flatten = Boolean(opts.flattenSubfolders);
  const rotateDoublePage = Boolean(opts.rotateDoublePage);
  const rotateThreshold = opts.rotateThreshold || 1.2;
  const pdfSeamless = Boolean(opts.pdfSeamless);

  const absDir = String(opts.absoluteMangaDir || '').trim();
  const mangaDir = absDir ? path.resolve(absDir) : resolveMangaDir(base, mt);
  const mangaResolved = path.resolve(mangaDir);

  const outputFiles = [];

  for (const ch of chapters) {
    const ct = String(ch.title || '').trim();
    if (!ct) continue;
    if (typeof ch.folderBasename === 'string' && CONTROL_CHAR_RE.test(ch.folderBasename)) {
      throw new Error('Tên thư mục chương không hợp lệ.');
    }
    const fb = String(ch.folderBasename || '').trim();
    const chapterDir = fb ? path.join(mangaResolved, fb) : resolveChapterDir(base, mt, ct, chapterFolderFormat, ch.volume);
    assertChapterDirUnderManga(mangaResolved, path.resolve(chapterDir));
    const listOptions =
      isFlatChapterLayout(chapterFolderFormat) && !fb
        ? { namePrefix: getFlatChapterImageNamePrefix(ct, chapterFolderFormat) }
        : {};
    const files = collectChapterImages(chapterDir, flatten, listOptions);
    if (!files.length) throw new Error(`Không có ảnh trong chương: ${ct}`);

    const chapterItems = [];
    for (const name of files) {
      if (path.basename(name).includes('..')) continue;
      const fullPath = path.join(chapterDir, name);
      assertRegularImageFile(fullPath, path.basename(name));
      chapterItems.push({ full: fullPath, title: ct, baseName: path.basename(name), ext: path.extname(name).toLowerCase() });
    }

    const { processedItems, tempDir } = await processRotateDoublePage(chapterItems, rotateDoublePage, rotateThreshold, onProgress);

    const fileBase = `${safeChapterPdfBaseName(mt, ct)}.pdf`;
    const outPath = assertSafeOutputPath(path.join(outputDir, fileBase));
    console.log(`[ExportPDF] Generating chapter "${ct}": ${fileBase}`);

    try {
      await generatePdf({
        images: processedItems.map((item) => ({ path: item.full, title: item.title })),
        outputPath: outPath,
        metadata: { title: `${mt} - ${ct}`, creator: 'Manga Crawler Export' },
        seamless: pdfSeamless,
        generateToc: opts.generateToc,
        onProgress,
      });
      outputFiles.push(outPath);
    } finally {
      if (tempDir) cleanupTempDir(tempDir);
    }
  }

  return outputFiles;
}

// ─── Entry point ──────────────────────────────────────────────────────────────

/**
 * @param {object} opts
 * @param {'singleVolume'|'sizeSplit'|'chapterSplit'} opts.mode
 * @param {string} opts.baseSaveDir
 * @param {string} opts.mangaTitle
 * @param {Array<{title: string, folderBasename?: string}>} opts.chapters
 * @param {string} [opts.outputDir]   — dùng cho sizeSplit / chapterSplit
 * @param {string} [opts.outputFile]  — dùng cho singleVolume (đường dẫn đầy đủ .pdf)
 * @param {number} [opts.maxBytes]    — dùng cho sizeSplit
 * @param {object} opts.chapterFolderFormat
 * @param {boolean} [opts.flattenSubfolders]
 * @param {boolean} [opts.rotateDoublePage]
 * @param {number} [opts.rotateThreshold]
 * @param {boolean} [opts.pdfSeamless]
 * @param {string} [opts.absoluteMangaDir]
 * @param {(p: {done: number, total: number, label: string}) => void} [opts.onProgress]
 * @returns {Promise<string[]>}
 */
async function exportChaptersToPdf(opts) {
  if (!opts || typeof opts !== 'object') {
    throw new Error('Tham số xuất PDF không hợp lệ.');
  }
  const mode = opts.mode;

  if (mode === 'sizeSplit') {
    if (typeof opts.outputDir !== 'string' || CONTROL_CHAR_RE.test(opts.outputDir) || !opts.outputDir.trim()) {
      throw new Error('Thư mục đích không hợp lệ.');
    }
    return exportSizeSplitPdf({ ...opts, outputDir: opts.outputDir.trim() });
  }

  if (mode === 'singleVolume') {
    if (typeof opts.outputFile !== 'string' || CONTROL_CHAR_RE.test(opts.outputFile) || !opts.outputFile.trim()) {
      throw new Error('Đường dẫn file .pdf không hợp lệ.');
    }
    return exportSingleVolumePdf({ ...opts, outputFile: opts.outputFile.trim() });
  }

  if (mode === 'chapterSplit') {
    if (typeof opts.outputDir !== 'string' || CONTROL_CHAR_RE.test(opts.outputDir) || !opts.outputDir.trim()) {
      throw new Error('Thư mục đích không hợp lệ.');
    }
    return exportChapterSplitPdf({ ...opts, outputDir: opts.outputDir.trim() });
  }

  throw new Error('Chế độ xuất không hợp lệ.');
}

module.exports = {
  exportChaptersToPdf,
  collectChapterImages,
  safePartPdfBaseName,
  safePdfBaseName,
  safeChapterPdfBaseName,
};
