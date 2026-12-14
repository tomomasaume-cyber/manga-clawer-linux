'use strict';

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const MAX_PDF_BYTES = 250 * 1024 * 1024;
const MAX_TEXT_ITEMS_PER_PAGE = 50_000;
const MAX_PAGE_HTML_CHARS = 2 * 1024 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function hasControlChars(val) {
  return typeof val === 'string' && CONTROL_CHAR_RE.test(val);
}

/**
 * Import pdfjs-dist with the worker pointed at the bundled worker file.
 * In Electron's main process (Node.js) there is no DOM Worker, but pdfjs v5
 * requires a non-empty workerSrc. Pointing it at the local file:// URL of the
 * bundled pdf.worker.mjs makes pdfjs use a Node.js worker_thread internally.
 */
async function getPdfjsLib() {
  const pdfjsLib = await import('pdfjs-dist/legacy/build/pdf.mjs');
  if (!pdfjsLib.GlobalWorkerOptions.workerSrc || pdfjsLib.GlobalWorkerOptions.workerSrc === './pdf.worker.mjs') {
    const resolved_worker_path = require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
    pdfjsLib.GlobalWorkerOptions.workerSrc = pathToFileURL(resolved_worker_path).href;
  }
  return pdfjsLib;
}

/**
 * Open a PDF document, handling password errors uniformly.
 * @param {object} pdfjsLib
 * @param {string} resolved  — absolute path
 * @param {string} baseName  — for error messages
 */
async function openPdfDoc(pdfjsLib, resolved, baseName) {
  const { getPdfjsFactoryParams } = require('../../shared/pdfjsAssets');
  const loadingTask = pdfjsLib.getDocument({
    url: resolved,
    // Without these, pdfjs has no CMap / standard-font data and fails on
    // CJK or non-embedded-font PDFs ("Ensure that the `cMapUrl` API
    // parameter is provided"). See electron/lib/shared/pdfjsAssets.js.
    ...getPdfjsFactoryParams(),
    useSystemFonts: true,
    disableFontFace: true,
  });
  try {
    return await loadingTask.promise;
  } catch (e) {
    const msg = String(e?.message || e).toLowerCase();
    if (
      msg.includes('password') ||
      msg.includes('encrypted') ||
      msg.includes('passwordexception') ||
      msg.includes('no password given')
    ) {
      throw Object.assign(new Error(`${baseName}: PDF is password-protected.`), { isPasswordError: true });
    }
    throw e;
  }
}

/**
 * Load PDF metadata (title, pageCount) without rendering pages.
 *
 * @param {string} absolutePath
 * @returns {Promise<{ ok: boolean, title?: string, pageCount?: number, coverDataUrl?: string|null, error?: string }>}
 */
async function loadTextPdfFromFilePath(absolutePath) {
  if (typeof absolutePath !== 'string' || hasControlChars(absolutePath) || !absolutePath.trim()) {
    return { ok: false, error: 'PDF path is empty.' };
  }
  const rawPath = absolutePath.trim();
  const resolved = path.resolve(rawPath);
  const baseName = path.basename(resolved);

  let st;
  try {
    st = fs.lstatSync(resolved);
  } catch {
    return { ok: false, error: `${baseName}: File not found.` };
  }
  if (st.isSymbolicLink()) {
    return { ok: false, error: `${baseName}: Refusing symlink file.` };
  }
  if (!st.isFile()) {
    return { ok: false, error: `${baseName}: Not a file.` };
  }
  if (st.size > MAX_PDF_BYTES) {
    return { ok: false, error: `${baseName}: PDF exceeds maximum allowed size.` };
  }

  let pdfDoc = null;
  try {
    const pdfjsLib = await getPdfjsLib();
    pdfDoc = await openPdfDoc(pdfjsLib, resolved, baseName);
    const pageCount = pdfDoc.numPages;

    let title = path.basename(resolved, path.extname(resolved));
    try {
      const metadata = await pdfDoc.getMetadata();
      const infoTitle = metadata?.info?.Title;
      if (infoTitle && String(infoTitle).trim()) {
        const cleanedTitle = String(infoTitle)
          .replace(/[\u0000-\u001f\u007f]/g, '')
          .trim()
          .slice(0, 256);
        if (cleanedTitle) {
          title = cleanedTitle;
        }
      }
    } catch {
      // Metadata is optional — use filename as fallback
    }

    return { ok: true, title, pageCount, coverDataUrl: null };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  } finally {
    if (pdfDoc) {
      try { await pdfDoc.destroy(); } catch { /* ignore */ }
    }
  }
}

/**
 * Extract text content of a single PDF page as an HTML fragment.
 *
 * @param {string} absolutePath
 * @param {number} pageIndex  — 0-based
 * @returns {Promise<{ ok: boolean, html?: string, error?: string }>}
 */
async function readPdfPage(absolutePath, pageIndex) {
  if (typeof absolutePath !== 'string' || hasControlChars(absolutePath) || !absolutePath.trim()) {
    return { ok: false, error: 'PDF path is empty.' };
  }
  if (!Number.isInteger(pageIndex) || pageIndex < 0) {
    return { ok: false, error: 'Page index out of range.' };
  }
  const rawPath = absolutePath.trim();
  const resolved = path.resolve(rawPath);
  const baseName = path.basename(resolved);

  let st;
  try {
    st = fs.lstatSync(resolved);
  } catch {
    return { ok: false, error: `${baseName}: File not found.` };
  }
  if (st.isSymbolicLink()) {
    return { ok: false, error: `${baseName}: Refusing symlink file.` };
  }
  if (!st.isFile()) {
    return { ok: false, error: `${baseName}: Not a file.` };
  }
  if (st.size > MAX_PDF_BYTES) {
    return { ok: false, error: `${baseName}: PDF exceeds maximum allowed size.` };
  }

  let pdfDoc = null;
  try {
    const pdfjsLib = await getPdfjsLib();
    pdfDoc = await openPdfDoc(pdfjsLib, resolved, baseName);
    const pageCount = pdfDoc.numPages;

    if (pageIndex >= pageCount) {
      return { ok: false, error: 'Page index out of range.' };
    }

    const page = await pdfDoc.getPage(pageIndex + 1); // pdfjs is 1-based
    const textContent = await page.getTextContent();

    return { ok: true, html: buildHtmlFromTextItems(textContent.items) };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  } finally {
    if (pdfDoc) {
      try { await pdfDoc.destroy(); } catch { /* ignore */ }
    }
  }
}

/**
 * Convert pdfjs text items into HTML paragraphs.
 */
function buildHtmlFromTextItems(items) {
  if (!Array.isArray(items) || items.length === 0) return '<p></p>';

  const bounded = items.length > MAX_TEXT_ITEMS_PER_PAGE
    ? items.slice(0, MAX_TEXT_ITEMS_PER_PAGE)
    : items;
  const textItems = bounded.filter((item) => item && typeof item.str === 'string' && item.str.trim() !== '');
  if (textItems.length === 0) return '<p></p>';

  const paragraphs = [];
  let currentParagraph = [];
  let prevY = null;
  let prevFontSize = null;
  let totalChars = 0;

  for (const item of textItems) {
    const y = item.transform ? item.transform[5] : 0;
    const fontSize = Math.abs(item.height || (item.transform ? item.transform[3] : 12)) || 12;

    if (prevY !== null && prevFontSize !== null) {
      const gap = Math.abs(prevY - y);
      if (gap > prevFontSize * 1.5) {
        if (currentParagraph.length > 0) {
          paragraphs.push(currentParagraph.join(' '));
          currentParagraph = [];
        }
      }
    }

    const remaining = MAX_PAGE_HTML_CHARS - totalChars;
    if (remaining <= 0) break;
    const chunkStr = item.str.length > remaining ? item.str.slice(0, remaining) : item.str;
    currentParagraph.push(chunkStr);
    totalChars += chunkStr.length + 1;
    prevY = y;
    prevFontSize = fontSize;
  }

  if (currentParagraph.length > 0) {
    paragraphs.push(currentParagraph.join(' '));
  }

  if (paragraphs.length === 0) return '<p></p>';

  return paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join('\n');
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

module.exports = {
  loadTextPdfFromFilePath,
  readPdfPage,
  buildHtmlFromTextItems,
  escapeHtml,
  MAX_PDF_BYTES,
  MAX_TEXT_ITEMS_PER_PAGE,
  MAX_PAGE_HTML_CHARS,
};
