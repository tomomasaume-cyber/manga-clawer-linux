'use strict';

/**
 * PDF rendering worker — runs pdfjs + @napi-rs/canvas in a worker_threads
 * thread so the Electron main process event loop stays free.
 *
 * Protocol (parentPort messages):
 *   Main → Worker:
 *     { id, type: 'openSession',  sessionId, pdfPath, scale }
 *     { id, type: 'renderPage',   sessionId, pageIndex }
 *     { id, type: 'closeSession', sessionId }
 *     { id, type: 'closeAll' }
 *
 *   Worker → Main:
 *     { id, ok: true,  numPages }                 (openSession success)
 *     { id, ok: true,  buffer: Buffer }           (renderPage success)
 *     { id, ok: true }                            (closeSession / closeAll)
 *     { id, ok: false, error: string }            (any failure)
 */

const { parentPort } = require('worker_threads');
const { pathToFileURL } = require('url');
const fs = require('fs');

const MAX_PDF_FILE_BYTES = 250 * 1024 * 1024;
const MAX_CONCURRENT_SESSIONS = 16;
const MIN_RENDER_SCALE = 0.25;
const MAX_RENDER_SCALE = 4.0;
const MAX_CANVAS_DIM = 8192;
const MAX_CANVAS_PIXELS = 33_554_432;

/** sessionId → { pdfDoc, scale, numPages } */
const SESSIONS = new Map();

let pdfjsPromise = null;

async function loadPdfjs() {
  if (pdfjsPromise) return pdfjsPromise;
  pdfjsPromise = (async () => {
    const mod = await import('pdfjs-dist/legacy/build/pdf.mjs');
    // In this worker thread pdfjs still uses fake-worker (isNodeJS=true), but
    // that's fine — the fake-worker runs inside this worker thread, not the
    // Electron main thread.
    const workerPath = require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
    mod.GlobalWorkerOptions.workerSrc = pathToFileURL(workerPath).href;
    return mod;
  })();
  return pdfjsPromise;
}

// Serial chain: one task at a time to avoid concurrent writes to the same pdfDoc.
let chain = Promise.resolve();

if (parentPort) {
  parentPort.on('message', (task) => {
    chain = chain.then(() => handleTask(task, parentPort)).catch(() => {});
  });
}

async function handleTask(task, port = parentPort) {
  if (!task || typeof task !== 'object' || !port) return;
  const { id, type } = task;
  try {
    if (type === 'openSession') {
      await handleOpenSession(id, task, port);
    } else if (type === 'renderPage') {
      await handleRenderPage(id, task, port);
    } else if (type === 'closeSession') {
      handleCloseSession(id, task, port);
    } else if (type === 'closeAll') {
      handleCloseAll(id, port);
    } else {
      port.postMessage({ id, ok: false, error: `Unknown task type: ${type}` });
    }
  } catch (e) {
    port.postMessage({ id, ok: false, error: String(e?.message || e) });
  }
}

async function handleOpenSession(id, task, port = parentPort) {
  const { sessionId, pdfPath, scale } = task || {};
  if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 128) {
    port.postMessage({ id, ok: false, error: 'Invalid sessionId' });
    return;
  }
  if (typeof pdfPath !== 'string' || !pdfPath.trim() || pdfPath.includes('\0')) {
    port.postMessage({ id, ok: false, error: 'Invalid pdfPath' });
    return;
  }
  if (!SESSIONS.has(sessionId) && SESSIONS.size >= MAX_CONCURRENT_SESSIONS) {
    port.postMessage({ id, ok: false, error: 'Quá nhiều phiên PDF đang mở cùng lúc.' });
    return;
  }

  let st;
  try {
    st = await fs.promises.stat(pdfPath);
  } catch (e) {
    port.postMessage({ id, ok: false, error: String(e?.message || e) });
    return;
  }
  if (!st.isFile() || st.size <= 0 || st.size > MAX_PDF_FILE_BYTES) {
    port.postMessage({ id, ok: false, error: 'Tệp PDF không hợp lệ hoặc vượt quá giới hạn dung lượng.' });
    return;
  }

  const pdfjsLib = await loadPdfjs();

  let data;
  try {
    data = await fs.promises.readFile(pdfPath);
  } catch (e) {
    port.postMessage({ id, ok: false, error: String(e?.message || e) });
    return;
  }

  let pdfDoc;
  try {
    const { getPdfjsFactoryParams } = require('../../shared/pdfjsAssets');
    pdfDoc = await pdfjsLib.getDocument({
      data: new Uint8Array(data),
      // CMap / standard-font / wasm data for CJK & non-embedded-font PDFs —
      // see electron/lib/shared/pdfjsAssets.js.
      ...getPdfjsFactoryParams(),
      useSystemFonts: true,
      disableFontFace: true,
      isEvalSupported: false,
    }).promise;
  } catch (e) {
    const msg = String(e?.message || e).toLowerCase();
    if (
      msg.includes('password') ||
      msg.includes('encrypted') ||
      msg.includes('passwordexception') ||
      msg.includes('no password given')
    ) {
      port.postMessage({ id, ok: false, error: 'PDF có mật khẩu, không đọc được.' });
      return;
    }
    port.postMessage({ id, ok: false, error: String(e?.message || e) || 'Không mở được PDF.' });
    return;
  }

  const numPages = Number(pdfDoc.numPages) || 0;
  if (numPages <= 0) {
    try { await pdfDoc.destroy(); } catch { /* */ }
    port.postMessage({ id, ok: false, error: 'PDF không có trang nào.' });
    return;
  }

  const existing = SESSIONS.get(sessionId);
  if (existing) {
    try { existing.pdfDoc.destroy(); } catch { /* */ }
  }

  const rawScale = Number(scale);
  const safeScale = Number.isFinite(rawScale)
    ? Math.max(MIN_RENDER_SCALE, Math.min(MAX_RENDER_SCALE, rawScale))
    : 1.5;

  SESSIONS.set(sessionId, { pdfDoc, scale: safeScale, numPages });
  port.postMessage({ id, ok: true, numPages });
}

async function handleRenderPage(id, task, port = parentPort) {
  const { sessionId, pageIndex } = task || {};
  const session = SESSIONS.get(sessionId);
  if (!session) {
    port.postMessage({ id, ok: false, error: 'Session không tồn tại trong PDF worker.' });
    return;
  }

  const totalPages = session.numPages || Number(session.pdfDoc?.numPages) || 0;
  if (!Number.isInteger(pageIndex) || pageIndex < 1 || (totalPages > 0 && pageIndex > totalPages)) {
    port.postMessage({ id, ok: false, error: 'Số trang PDF không hợp lệ.' });
    return;
  }

  const { createCanvas } = require('@napi-rs/canvas');
  const page = await session.pdfDoc.getPage(pageIndex);
  try {
    let viewport = page.getViewport({ scale: session.scale });
    let width = Math.max(1, Math.floor(viewport.width));
    let height = Math.max(1, Math.floor(viewport.height));
    if (width > MAX_CANVAS_DIM || height > MAX_CANVAS_DIM || width * height > MAX_CANVAS_PIXELS) {
      const factor = Math.min(
        MAX_CANVAS_DIM / width,
        MAX_CANVAS_DIM / height,
        Math.sqrt(MAX_CANVAS_PIXELS / (width * height))
      );
      viewport = page.getViewport({ scale: session.scale * factor });
      width = Math.max(1, Math.min(MAX_CANVAS_DIM, Math.floor(viewport.width)));
      height = Math.max(1, Math.min(MAX_CANVAS_DIM, Math.floor(viewport.height)));
    }
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');
    await page.render({ canvasContext: ctx, viewport, canvas }).promise;
    // canvas.encode() is async — offloads PNG compression to Rust thread pool
    // so it doesn't block even within this worker thread.
    const buffer = await canvas.encode('png');
    port.postMessage({ id, ok: true, buffer });
  } finally {
    try { page.cleanup(); } catch { /* */ }
  }
}

function handleCloseSession(id, task, port = parentPort) {
  const { sessionId } = task || {};
  const session = SESSIONS.get(sessionId);
  if (session) {
    try { session.pdfDoc.destroy(); } catch { /* */ }
    SESSIONS.delete(sessionId);
  }
  port.postMessage({ id, ok: true });
}

function handleCloseAll(id, port = parentPort) {
  for (const [sid, session] of SESSIONS) {
    try { session.pdfDoc.destroy(); } catch { /* */ }
    SESSIONS.delete(sid);
  }
  port.postMessage({ id, ok: true });
}

module.exports = {
  handleTask,
  handleOpenSession,
  handleRenderPage,
  handleCloseSession,
  handleCloseAll,
  MAX_PDF_FILE_BYTES,
  MAX_CONCURRENT_SESSIONS,
  MIN_RENDER_SCALE,
  MAX_RENDER_SCALE,
  MAX_CANVAS_DIM,
  MAX_CANVAS_PIXELS,
  _SESSIONS: SESSIONS,
};
