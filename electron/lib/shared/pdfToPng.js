'use strict';

/**
 * In-house replacement for the `pdf-to-png-converter` package.
 *
 * Why this exists — pdf-to-png-converter@3.18.0 is broken on Windows with
 * pdfjs-dist v5, in three ways, and exposes no option to override any of them:
 *
 *  1. It builds cMapUrl / standardFontDataUrl with path.resolve() +
 *     path.normalize() and appends `path.sep`. On Windows that produces
 *     "C:\...\node_modules\pdfjs-dist\cmaps\", and pdfjs v5 rejects any
 *     factory URL that does not end with '/' verbatim:
 *       Invalid factory url: "C:\...\cmaps\" must include trailing slash.
 *     → EVERY PDF fails on Windows, in every feature that used the package
 *       (Convert, offline PDF reading, chapter PDF rasterizing).
 *  2. It resolves `./node_modules/pdfjs-dist/...` against process.cwd(), so
 *     even with the slash fixed the asset folders are only found when the
 *     app happens to be launched from its own install directory.
 *  3. It resolves outputFolder with path.join(process.cwd(), outputFolder),
 *     which corrupts an absolute output folder on Windows
 *     ("C:\cwd\C:\Users\...\Temp\...").
 *
 * This module keeps the exact call shape the app already uses —
 *   pdfToPng(pdfPath, { viewportScale, pagesToProcess, returnMetadataOnly,
 *                       returnPageContent, outputFolder, outputFileMaskFunc,
 *                       disableFontFace, useSystemFonts, enableXfa,
 *                       pdfFilePassword, verbosityLevel })
 *   → [{ pageNumber, name, content, path, width, height, rotation }]
 * — but renders with pdfjs-dist + @napi-rs/canvas directly (the same stack
 * electron/lib/reader/workers/pdfRenderWorker.js already uses), with factory
 * URLs from ./pdfjsAssets.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { getPdfjsFactoryParams } = require('./pdfjsAssets');

const MAX_VIEWPORT_SCALE = 100;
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
const MAX_CANVAS_PIXELS = 100_000_000;
const MAX_PDF_BYTES = 250 * 1024 * 1024;
const MAX_PAGES_PER_CALL = 2000;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

let pdfjsPromise = null;

async function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      const pdfjsLib = await import('pdfjs-dist/legacy/build/pdf.mjs');
      if (
        !pdfjsLib.GlobalWorkerOptions.workerSrc ||
        pdfjsLib.GlobalWorkerOptions.workerSrc === './pdf.worker.mjs'
      ) {
        const workerPath = require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
        pdfjsLib.GlobalWorkerOptions.workerSrc = pathToFileURL(workerPath).href;
      }
      return pdfjsLib;
    })();
  }
  return pdfjsPromise;
}

async function toPlainUint8Array(pdfFile) {
  if (pdfFile === null || pdfFile === undefined) {
    throw new Error('INVALID_PDF_INPUT');
  }
  if (typeof pdfFile === 'string') {
    if (CONTROL_CHAR_RE.test(pdfFile)) {
      throw new Error('INVALID_PDF_INPUT');
    }
    const trimmed = pdfFile.trim();
    if (!trimmed) {
      throw new Error('INVALID_PDF_INPUT');
    }
    if (hasUnsafeParentDir(trimmed)) {
      throw new Error('UNSUPPORTED_PDF_FILE');
    }
    const st = await fs.promises.lstat(trimmed);
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      throw new Error('UNSUPPORTED_PDF_FILE');
    }
    if (st.size > MAX_PDF_BYTES) {
      throw new Error('PDF_FILE_TOO_LARGE');
    }
    const buffer = await fs.promises.readFile(trimmed);
    // Copy out of the pooled Buffer: pdfjs rejects Buffer inputs directly.
    return new Uint8Array(buffer);
  }
  if (Buffer.isBuffer(pdfFile)) {
    if (pdfFile.length > MAX_PDF_BYTES) throw new Error('PDF_FILE_TOO_LARGE');
    return new Uint8Array(pdfFile);
  }
  if (pdfFile instanceof Uint8Array) {
    if (pdfFile.byteLength > MAX_PDF_BYTES) throw new Error('PDF_FILE_TOO_LARGE');
    return pdfFile;
  }
  if (pdfFile instanceof ArrayBuffer) {
    if (pdfFile.byteLength > MAX_PDF_BYTES) throw new Error('PDF_FILE_TOO_LARGE');
    return new Uint8Array(pdfFile);
  }
  throw new Error('INVALID_PDF_INPUT');
}

/**
 * Render pages of a PDF to PNG.
 * @param {string|Buffer|Uint8Array|ArrayBuffer} pdfFile
 * @param {object} [props] see module header for the supported options
 * @returns {Promise<Array<{ pageNumber: number, name: string, content: Buffer|undefined, path: string, width: number, height: number, rotation: number }>>}
 */
async function pdfToPng(pdfFile, props = {}) {
  const safeProps = props && typeof props === 'object' ? props : {};
  const viewportScale = safeProps.viewportScale ?? 1;
  if (
    typeof viewportScale !== 'number' ||
    !Number.isFinite(viewportScale) ||
    viewportScale <= 0 ||
    viewportScale > MAX_VIEWPORT_SCALE
  ) {
    throw new Error(
      `viewportScale must be a finite number greater than 0 and at most ${MAX_VIEWPORT_SCALE}, received: ${viewportScale}`
    );
  }
  if (safeProps.outputFileMaskFunc !== undefined && typeof safeProps.outputFileMaskFunc !== 'function') {
    throw new Error('outputFileMaskFunc must be a function.');
  }
  const returnMetadataOnly = safeProps.returnMetadataOnly === true;
  if (safeProps.outputFolder !== undefined && safeProps.outputFolder !== null) {
    if (typeof safeProps.outputFolder !== 'string' || CONTROL_CHAR_RE.test(safeProps.outputFolder)) {
      throw new Error('INVALID_OUTPUT_FOLDER');
    }
  }
  const rawOutputFolder = typeof safeProps.outputFolder === 'string' ? safeProps.outputFolder.trim() : '';
  const outputDir =
    rawOutputFolder && !returnMetadataOnly
      ? path.resolve(rawOutputFolder)
      : undefined;
  if (outputDir) {
    if (hasUnsafeParentDir(outputDir)) {
      throw new Error('Refusing to write into symlinked or non-directory output folder');
    }
    try {
      const preDirStat = await fs.promises.lstat(outputDir);
      if (preDirStat && (preDirStat.isSymbolicLink() || !preDirStat.isDirectory())) {
        throw new Error('Refusing to write into symlinked or non-directory output folder');
      }
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
  }

  const data = await toPlainUint8Array(pdfFile);
  const pdfjsLib = await loadPdfjs();

  const pdfDoc = await pdfjsLib
    .getDocument({
      data,
      ...getPdfjsFactoryParams(),
      disableFontFace: safeProps.disableFontFace ?? true,
      useSystemFonts: safeProps.useSystemFonts ?? false,
      enableXfa: safeProps.enableXfa ?? true,
      password: safeProps.pdfFilePassword ?? undefined,
      verbosity: safeProps.verbosityLevel ?? 0,
      isEvalSupported: false,
    })
    .promise;

  try {
    const cappedTotalPages = Math.min(pdfDoc.numPages, MAX_PAGES_PER_CALL);
    const allPages = Array.from({ length: cappedTotalPages }, (_, i) => i + 1);
    const requested = Array.isArray(safeProps.pagesToProcess) ? safeProps.pagesToProcess : allPages;
    const pagesToProcess = requested
      .filter((n) => Number.isInteger(n) && n >= 1 && n <= pdfDoc.numPages)
      .slice(0, MAX_PAGES_PER_CALL);

    const defaultMask =
      typeof pdfFile === 'string' && pdfFile.trim() ? path.parse(pdfFile.trim()).name : 'buffer';

    if (outputDir) {
      if (hasUnsafeParentDir(outputDir)) {
        throw new Error('Refusing to write into symlinked or non-directory output folder');
      }
      try {
        const preDirStat = await fs.promises.lstat(outputDir);
        if (preDirStat && (preDirStat.isSymbolicLink() || !preDirStat.isDirectory())) {
          throw new Error('Refusing to write into symlinked or non-directory output folder');
        }
      } catch (err) {
        if (err && err.code !== 'ENOENT') throw err;
      }
      await fs.promises.mkdir(outputDir, { recursive: true });
      const postDirStat = await fs.promises.lstat(outputDir);
      if (hasUnsafeParentDir(outputDir) || !postDirStat || postDirStat.isSymbolicLink() || !postDirStat.isDirectory()) {
        throw new Error('Refusing to write into symlinked or non-directory output folder');
      }
    }

    const { createCanvas } = returnMetadataOnly ? {} : require('@napi-rs/canvas');

    const results = [];
    for (const pageNumber of pagesToProcess) {
      const name = safeProps.outputFileMaskFunc
        ? safeProps.outputFileMaskFunc(pageNumber)
        : `${defaultMask}_page_${pageNumber}.png`;
      if (typeof name !== 'string' || CONTROL_CHAR_RE.test(name) || !name.trim()) {
        throw new Error(`outputFileMaskFunc returned an invalid filename for page ${pageNumber}.`);
      }

      const page = await pdfDoc.getPage(pageNumber);
      try {
        const viewport = page.getViewport({ scale: viewportScale });

        if (returnMetadataOnly) {
          results.push({
            pageNumber,
            name,
            content: undefined,
            path: '',
            width: viewport.width,
            height: viewport.height,
            rotation: page.rotate,
          });
          continue;
        }

        const width = Math.max(1, Math.floor(viewport.width));
        const height = Math.max(1, Math.floor(viewport.height));
        if (width * height > MAX_CANVAS_PIXELS) {
          throw new Error(
            `Canvas ${width}×${height} px exceeds the ${MAX_CANVAS_PIXELS.toLocaleString()} pixel limit. Reduce viewportScale.`
          );
        }

        const canvas = createCanvas(width, height);
        const context = canvas.getContext('2d');
        await page.render({ canvasContext: context, canvas, viewport }).promise;
        const content = canvas.toBuffer('image/png');

        const output = {
          pageNumber,
          name,
          content,
          path: '',
          width: viewport.width,
          height: viewport.height,
          rotation: page.rotate,
        };

        if (outputDir) {
          if (path.isAbsolute(name)) {
            throw new Error(`Output file name escapes the output folder: ${name}`);
          }
          const filePath = path.join(outputDir, name);
          const rel = path.relative(outputDir, filePath);
          if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
            throw new Error(`Output file name escapes the output folder: ${name}`);
          }
          const loopDirStat = await fs.promises.lstat(outputDir);
          if (hasUnsafeParentDir(outputDir) || !loopDirStat || loopDirStat.isSymbolicLink() || !loopDirStat.isDirectory()) {
            throw new Error('Refusing to write into symlinked or non-directory output folder');
          }
          try {
            const outStat = await fs.promises.lstat(filePath);
            if (outStat && (outStat.isSymbolicLink() || outStat.isDirectory())) {
              throw new Error(`Refusing to overwrite symlink or directory: ${name}`);
            }
          } catch (err) {
            if (err && err.code !== 'ENOENT') throw err;
          }
          await fs.promises.writeFile(filePath, content, { flag: 'wx', mode: 0o600 });
          output.path = filePath;
          if (safeProps.returnPageContent === false) {
            output.content = undefined;
          }
        }

        results.push(output);
      } finally {
        try { page.cleanup(); } catch { /* */ }
      }
    }
    return results;
  } finally {
    try { await pdfDoc.cleanup(); } catch { /* */ }
    try { await pdfDoc.destroy(); } catch { /* */ }
  }
}

module.exports = { pdfToPng, MAX_PDF_BYTES, MAX_VIEWPORT_SCALE, MAX_CANVAS_PIXELS, MAX_PAGES_PER_CALL };
