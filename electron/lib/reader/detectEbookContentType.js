'use strict';

const fs = require('fs');
const path = require('path');

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const MAX_EBOOK_BYTES = 500 * 1024 * 1024;

/**
 * Detect whether an EPUB or PDF file contains text-based or image-based content.
 *
 * @param {string} absolutePath
 * @returns {Promise<{ ok: boolean, contentType?: 'text'|'image', error?: string }>}
 */
async function detectEbookContentType(absolutePath) {
  if (typeof absolutePath !== 'string') {
    return { ok: false, error: 'Path is empty.' };
  }
  if (CONTROL_CHAR_RE.test(absolutePath)) {
    return { ok: false, error: 'Path contains invalid characters.' };
  }
  const trimmed = absolutePath.trim();
  if (!trimmed) {
    return { ok: false, error: 'Path is empty.' };
  }

  const resolved = path.resolve(trimmed);
  const baseName = path.basename(resolved);

  let st;
  try {
    st = fs.lstatSync(resolved);
  } catch {
    return { ok: false, error: `${baseName}: File not found.` };
  }

  if (st.isSymbolicLink() || !st.isFile()) {
    return { ok: false, error: `${baseName}: Not a file.` };
  }
  if (st.size > MAX_EBOOK_BYTES) {
    return { ok: false, error: `${baseName}: File exceeds maximum allowed size.` };
  }

  const ext = path.extname(resolved).toLowerCase();

  if ((ext === '.epub' || ext === '.pdf') && st.size <= 0) {
    return { ok: false, error: `${baseName}: File is empty.` };
  }

  if (ext === '.epub') {
    return detectEpubContentType(resolved, baseName);
  }

  if (ext === '.pdf') {
    return detectPdfContentType(resolved, baseName);
  }

  // MOBI/AZW are always text-based — route to EbookReader after conversion
  if (ext === '.mobi' || ext === '.azw' || ext === '.azw3') {
    return { ok: true, contentType: 'image' }; // handled by loadMobiFromFilePath → MangaReader
  }

  return { ok: false, error: `${baseName}: Unsupported file type '${ext}'.` };
}

/**
 * Inspect an EPUB's OPF manifest spine to determine text vs image content.
 * Returns 'text' if XHTML/HTML spine items >= image spine items (majority or tie).
 */
async function detectEpubContentType(filePath, baseName) {
  try {
    const { EPub } = require('epub2');
    const epub = await EPub.createAsync(filePath);

    const manifest = epub.manifest || {};
    const spineContents = epub.spine && epub.spine.contents ? epub.spine.contents : [];

    if (spineContents.length === 0) {
      // No spine items — fall back to checking manifest directly
      return { ok: true, contentType: 'text' };
    }

    let xhtmlCount = 0;
    let imageCount = 0;

    const spineLimit = Math.min(spineContents.length, 5000);
    for (let i = 0; i < spineLimit; i += 1) {
      const spineItem = spineContents[i];
      const id = spineItem && spineItem.id;
      if (!id || !Object.prototype.hasOwnProperty.call(manifest, id)) continue;
      const manifestItem = manifest[id];
      if (!manifestItem) continue;

      const mediaType = (manifestItem['media-type'] || '').toLowerCase().trim();

      if (
        mediaType === 'application/xhtml+xml' ||
        mediaType === 'text/html'
      ) {
        xhtmlCount++;
      } else if (mediaType.startsWith('image/')) {
        imageCount++;
      }
    }

    // Majority rule: text if xhtmlCount >= imageCount (tie goes to text)
    const contentType = xhtmlCount >= imageCount ? 'text' : 'image';
    return { ok: true, contentType };
  } catch (e) {
    return { ok: false, error: `${baseName}: ${e.message || String(e)}` };
  }
}

/**
 * Inspect a PDF's first 5 pages to determine if any have a text layer.
 * Returns 'text' if at least one page has extractable text, 'image' otherwise.
 */
async function detectPdfContentType(filePath, baseName) {
  try {
    const { pathToFileURL } = require('url');
    const pdfjsLib = await import('pdfjs-dist/legacy/build/pdf.mjs');
    // pdfjs v5 requires a non-empty workerSrc — point it at the bundled worker file
    if (!pdfjsLib.GlobalWorkerOptions.workerSrc || pdfjsLib.GlobalWorkerOptions.workerSrc === './pdf.worker.mjs') {
      const resolved_worker_path = require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
      pdfjsLib.GlobalWorkerOptions.workerSrc = pathToFileURL(resolved_worker_path).href;
    }

    const { getPdfjsFactoryParams } = require('../shared/pdfjsAssets');
    const loadingTask = pdfjsLib.getDocument({
      url: filePath,
      // CMap / standard-font data for CJK & non-embedded-font PDFs —
      // see electron/lib/shared/pdfjsAssets.js.
      ...getPdfjsFactoryParams(),
      useSystemFonts: true,
      disableFontFace: true,
    });

    let pdfDoc;
    try {
      pdfDoc = await loadingTask.promise;
    } catch (e) {
      try {
        await loadingTask.destroy?.();
      } catch {}
      const msg = String(e?.message || e).toLowerCase();
      if (
        msg.includes('password') ||
        msg.includes('encrypted') ||
        msg.includes('passwordexception') ||
        msg.includes('no password given')
      ) {
        return { ok: false, error: `${baseName}: PDF is password-protected.` };
      }
      throw e;
    }

    try {
      const numPages = pdfDoc.numPages;
      const pagesToCheck = Math.min(numPages, 5);

      for (let i = 1; i <= pagesToCheck; i++) {
        const page = await pdfDoc.getPage(i);
        const textContent = await page.getTextContent();
        if (textContent.items && textContent.items.length > 0) {
          return { ok: true, contentType: 'text' };
        }
      }

      return { ok: true, contentType: 'image' };
    } finally {
      try {
        await pdfDoc.destroy();
      } catch {}
    }
  } catch (e) {
    return { ok: false, error: `${baseName}: ${e.message || String(e)}` };
  }
}

module.exports = { detectEbookContentType, MAX_EBOOK_BYTES };
