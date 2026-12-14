'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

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
const { loadOfflineMangaAtResolvedDir } = require('./loadOfflineMangaFromDisk');

/** Thư mục con chứa các trang PDF đã render thành PNG. */
const PDF_PAGES_FOLDER = '_pdf_pages';
const MAX_PDF_PAGES = 2000;
const MIN_PDF_SCALE = 0.5;
const MAX_PDF_SCALE = 4.0;
const MAX_PDF_BYTES = 2 * 1024 * 1024 * 1024;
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

function isUnsafeExistingDirSync(dirPath) {
  try {
    const st = fs.lstatSync(dirPath);
    return st.isSymbolicLink() || !st.isDirectory();
  } catch (err) {
    return !err || err.code !== 'ENOENT';
  }
}

function hash16(input) {
  return crypto.createHash('sha1').update(String(input)).digest('hex').slice(0, 16);
}

async function ensurePdfjsWorker() {
  const { pathToFileURL } = require('url');
  const pdfjsLib = await import('pdfjs-dist/legacy/build/pdf.mjs');
  if (!pdfjsLib.GlobalWorkerOptions.workerSrc || pdfjsLib.GlobalWorkerOptions.workerSrc === './pdf.worker.mjs') {
    const resolved_worker_path = require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
    pdfjsLib.GlobalWorkerOptions.workerSrc = pathToFileURL(resolved_worker_path).href;
  }
}

/**
 * Render PDF thành ảnh PNG, dựng manga/chapters giống offline thư mục.
 * @param {string} pdfPath
 * @param {{ tempRoot: string, scale?: number, onProgress?: (extracted: number, total: number) => void }} opts
 */
async function loadPdfFromFilePath(pdfPath, opts) {
  if (typeof pdfPath !== 'string' || hasControlChars(pdfPath) || !pdfPath.trim()) {
    return { ok: false, error: 'Đường dẫn PDF trống.' };
  }
  const rawPath = pdfPath.trim();
  const resolved = path.resolve(rawPath);
  const baseName = path.basename(resolved);

  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  if (typeof safeOpts.tempRoot !== 'string' || hasControlChars(safeOpts.tempRoot) || !safeOpts.tempRoot.trim()) {
    return { ok: false, error: `${baseName}: Invalid temp directory.` };
  }
  const rawTempRoot = path.resolve(safeOpts.tempRoot.trim());
  if (hasUnsafeParentDir(rawTempRoot) || isUnsafeExistingDirSync(rawTempRoot)) {
    return { ok: false, error: `${baseName}: Invalid temp directory.` };
  }
  if (hasUnsafeParentDir(resolved)) {
    return { ok: false, error: `${baseName}: Refusing PDF inside symlinked directory.` };
  }
  const rawScale = Number(safeOpts.scale);
  const scale = Number.isFinite(rawScale) && rawScale > 0
    ? Math.min(MAX_PDF_SCALE, Math.max(MIN_PDF_SCALE, rawScale))
    : 2.0;
  const onProgress = typeof safeOpts.onProgress === 'function' ? safeOpts.onProgress : undefined;

  let st;
  try { st = fs.lstatSync(resolved); } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: false, error: `${baseName}: File not found.` };
    return { ok: false, error: `${baseName}: ${String(e?.message || e)}` };
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_PDF_BYTES) {
    return { ok: false, error: `${baseName}: Not a valid file.` };
  }
  if (!resolved.toLowerCase().endsWith('.pdf')) return { ok: false, error: `${baseName}: Only .pdf files are supported.` };

  const titleHint = path.basename(resolved, path.extname(resolved));
  const outDir = path.join(rawTempRoot, `${Date.now()}-${hash16(resolved)}-${crypto.randomBytes(4).toString('hex')}`);
  const pagesDir = path.join(outDir, PDF_PAGES_FOLDER);

  try {
    if (hasUnsafeParentDir(pagesDir)) {
      throw new Error('Refusing symlinked or non-directory pages folder.');
    }
    await fs.promises.mkdir(pagesDir, { recursive: true });
    const pagesStat = await fs.promises.lstat(pagesDir);
    if (hasUnsafeParentDir(pagesDir) || pagesStat.isSymbolicLink() || !pagesStat.isDirectory()) {
      throw new Error('Refusing symlinked or non-directory pages folder.');
    }

    await ensurePdfjsWorker();
    // Internal renderer — see electron/lib/shared/pdfToPng.js (the
    // pdf-to-png-converter package throws "Invalid factory url" on Windows).
    const { pdfToPng } = require('../../shared/pdfToPng');

    // Step 1: get page count first so we can report accurate progress
    let totalPages = 0;
    try {
      const meta = await pdfToPng(resolved, {
        disableFontFace: true,
        useSystemFonts: true,
        viewportScale: scale,
        returnMetadataOnly: true,
      });
      totalPages = meta.length;
    } catch (e) {
      const msg = String(e?.message || e).toLowerCase();
      if (msg.includes('password') || msg.includes('encrypted') || msg.includes('passwordexception') || msg.includes('no password given')) {
        try { await fs.promises.rm(outDir, { recursive: true, force: true }); } catch { /* */ }
        return { ok: false, error: `${baseName}: PDF is password-protected.` };
      }
      throw e;
    }

    if (totalPages === 0) {
      try { await fs.promises.rm(outDir, { recursive: true, force: true }); } catch { /* */ }
      return { ok: false, error: `${baseName}: No pages found in PDF.` };
    }
    if (totalPages > MAX_PDF_PAGES) {
      try { await fs.promises.rm(outDir, { recursive: true, force: true }); } catch { /* */ }
      return { ok: false, error: `${baseName}: PDF exceeds maximum allowed page count (${MAX_PDF_PAGES}).` };
    }

    onProgress?.(0, totalPages);

    // Step 2: render page by page for progress reporting
    for (let i = 1; i <= totalPages; i++) {
      const pages = await pdfToPng(resolved, {
        disableFontFace: true,
        useSystemFonts: true,
        viewportScale: scale,
        pagesToProcess: [i],
        returnPageContent: true,
      });
      if (pages[0]?.content) {
        const fileName = `${String(i).padStart(3, '0')}.png`;
        await fs.promises.writeFile(path.join(pagesDir, fileName), pages[0].content, { flag: 'wx', mode: 0o600 });
      }
      onProgress?.(i, totalPages);
    }
  } catch (e) {
    try { await fs.promises.rm(outDir, { recursive: true, force: true }); } catch { /* */ }
    return { ok: false, error: `${baseName}: ${String(e?.message || e) || 'PDF rendering failed.'}` };
  }

  const loaded = loadOfflineMangaAtResolvedDir(outDir, titleHint);
  if (!loaded.ok || !loaded.chapters?.length) {
    try { await fs.promises.rm(outDir, { recursive: true, force: true }); } catch { /* */ }
    return {
      ok: false,
      error: loaded?.error ? `${baseName}: ${loaded.error}` : `${baseName}: No image chapters found in PDF.`,
    };
  }

  return {
    ok: true,
    manga: { ...loaded.manga, cbzTempExtractDir: outDir, pdfFilePath: resolved },
    chapters: loaded.chapters,
    cbzTempExtractDir: outDir,
  };
}

/**
 * Streaming variant: opens the PDF as a pdfjs document held in memory and
 * renders pages on demand instead of rasterizing the whole file to disk.
 * Returned shape matches loadPdfFromFilePath so callers can swap freely.
 *
 * On any failure (encrypted, corrupt, pdfjs init error) returns ok:false so
 * the caller can fall back to the legacy render-to-disk pipeline.
 */
async function loadPdfFromFilePathStreaming(pdfPath, opts = {}) {
  if (typeof pdfPath !== 'string' || hasControlChars(pdfPath) || !pdfPath.trim()) {
    return { ok: false, error: 'Đường dẫn PDF trống.' };
  }
  if (isSymlinkSync(path.resolve(pdfPath.trim())) || hasUnsafeParentDir(path.resolve(pdfPath.trim()))) {
    return { ok: false, error: 'Không hỗ trợ file PDF symlink.' };
  }
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const { openSession } = require('../pdfSessionService');
  const session = await openSession(pdfPath, safeOpts);
  if (session.ok) {
    return {
      ok: true,
      manga: session.manga,
      chapters: session.chapters,
      cbzTempExtractDir: session.manga.cbzTempExtractDir,
      sessionId: session.sessionId,
    };
  }
  return { ok: false, error: session.error || 'Không mở được PDF.' };
}

module.exports = {
  loadPdfFromFilePath,
  loadPdfFromFilePathStreaming,
  PDF_PAGES_FOLDER,
  MAX_PDF_PAGES,
  MIN_PDF_SCALE,
  MAX_PDF_SCALE,
};
