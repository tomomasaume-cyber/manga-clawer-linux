'use strict';

const fs = require('fs');
const path = require('path');
const { ipcMain, dialog } = require('electron');
const { detectFormat } = require('../lib/reader/formatDetector');
const { loadZipFromFilePath } = require('../lib/reader/loaders/loadZipForOfflineRead');
const { loadRarFromFilePath } = require('../lib/reader/loaders/loadRarForOfflineRead');
const { loadPdfFromFilePath } = require('../lib/reader/loaders/loadPdfForOfflineRead');
const { loadEpubFromFilePath } = require('../lib/reader/loaders/loadEpubForOfflineRead');
const { loadMobiFromFilePath } = require('../lib/reader/loaders/loadMobiForOfflineRead');
const { listArchivesInDirectory } = require('../lib/reader/listArchivesInDirectory');
const { detectEbookContentType } = require('../lib/reader/detectEbookContentType');
const { loadTextEpubFromFilePath, readSpineItem } = require('../lib/reader/loaders/loadTextEpub');
const { loadTextPdfFromFilePath, readPdfPage } = require('../lib/reader/loaders/loadTextPdf');
const { findFirstImageInDirectory } = require('../lib/reader/findFirstImageInDirectory');

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const MAX_PATH_LENGTH = 4096;
const MAX_SPINE_HREF_LENGTH = 1024;
const MAX_EBOOK_SESSION_CACHE = 64;
const MAX_HIDDEN_PATHS = 5000;
const MAX_PDF_PAGE_INDEX = 100000;

/** Cache extractDir cho EPUB text reader: absolutePath -> extractDir */
const ebookSessionCache = new Map();

function isSafeAbsPath(raw) {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_PATH_LENGTH) return false;
  return path.isAbsolute(trimmed);
}

function isSymlinkOnDisk(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function isSafeSpineHref(raw) {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SPINE_HREF_LENGTH) return false;
  if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return false;
  if (SCHEME_RE.test(trimmed)) return false;
  const segments = trimmed.split(/[\\/]/);
  return !segments.some((seg) => seg === '..');
}

function sanitizeHiddenPaths(rawPaths) {
  if (!Array.isArray(rawPaths)) return [];
  const out = [];
  for (const item of rawPaths) {
    if (out.length >= MAX_HIDDEN_PATHS) break;
    if (isSafeAbsPath(item)) {
      out.push(item.trim());
    }
  }
  return out;
}

function removeHandlerSafe(channel) {
  try {
    ipcMain.removeHandler(channel);
  } catch {
    /* channel not yet registered */
  }
}

function registerReaderIpc(ipc_context) {
  function showOpenDialogWithOptionalParent(options) {
    const win = ipc_context.getMainWindow?.();
    if (win && !win.isDestroyed?.()) {
      return dialog.showOpenDialog(win, options);
    }
    return dialog.showOpenDialog(options);
  }

  function cleanupCbzTempDirSync(dirPath) {
    if (!isSafeAbsPath(dirPath)) return;
    const resolved = path.resolve(dirPath.trim());
    if (!ipc_context.isAllowedCbzTempPath?.(resolved)) return;
    try {
      const st = fs.lstatSync(resolved);
      if (st.isSymbolicLink() || !st.isDirectory()) return;
      fs.rmSync(resolved, { recursive: true, force: true });
    } catch {
      /* ignore cleanup errors */
    }
  }

  async function cleanupExtractDirIfAllowed(extractDir) {
    if (!isSafeAbsPath(extractDir)) return;
    const resolved = path.resolve(extractDir.trim());
    if (!ipc_context.isAllowedCbzTempPath?.(resolved)) return;
    if (isSymlinkOnDisk(resolved)) return;
    try {
      if (fs.existsSync(resolved)) {
        await fs.promises.rm(resolved, { recursive: true, force: true });
      }
    } catch {
      /* ignore cleanup errors */
    }
  }

  async function runLoadCbzFromFile(cbzPath) {
    ipc_context.closeActiveReaderSessions();
    if (ipc_context.getCbzTempDir()) {
      cleanupCbzTempDirSync(ipc_context.getCbzTempDir());
      ipc_context.setCbzTempDir(null);
    }

    const baseName = path.basename(cbzPath);
    ipc_context.sendLog(`Đang mở: ${baseName}…`, 'info');
    ipc_context.sendCbzLoadProgress({ phase: 'extracting', extracted: 0, total: 0, filePath: cbzPath });

    const { loadCbzFromFilePathStreaming, loadCbzFromFilePath } = require('../lib/reader/loaders/loadCbzForOfflineRead');
    let result = await loadCbzFromFilePathStreaming(cbzPath);

    if (result.ok) {
      ipc_context.setCbzSessionId(result.sessionId || null);
    } else {
      ipc_context.sendLog(`Mở nhanh CBZ thất bại (${result.error || ''}), fallback giải nén…`, 'warn');
      let lastReportedPct = -1;
      const onProgress = (extracted, total) => {
        if (total > 0) {
          const pct = Math.floor((extracted / total) * 100);
          if (pct !== lastReportedPct) {
            lastReportedPct = pct;
            ipc_context.sendCbzLoadProgress({ phase: 'extracting', extracted, total, pct, filePath: cbzPath });
          }
        }
      };
      result = await loadCbzFromFilePath(cbzPath, { tempRoot: ipc_context.getCbzTempRoot(), onProgress });
      if (result.ok) {
        ipc_context.setCbzTempDir(path.resolve(result.cbzTempExtractDir));
      }
    }

    if (result.ok) {
      ipc_context.sendLog(`Đã mở: ${baseName} (${result.chapters?.length ?? 0} chương)`, 'success');
      ipc_context.sendCbzLoadProgress({ phase: 'done', pct: 100, filePath: cbzPath });
    } else {
      ipc_context.sendLog(`Mở CBZ thất bại: ${result.error || 'Lỗi không xác định'}`, 'error');
      ipc_context.sendCbzLoadProgress({ phase: 'error', error: result.error, filePath: cbzPath });
    }
    return result;
  }

  async function runLoadArchiveFromFile(filePath) {
    ipc_context.closeActiveReaderSessions();
    if (ipc_context.getCbzTempDir()) {
      cleanupCbzTempDirSync(ipc_context.getCbzTempDir());
      ipc_context.setCbzTempDir(null);
    }
    const format = detectFormat(filePath);
    let result;
    if (format === 'cbz' || format === 'zip') {
      const { loadCbzFromFilePathStreaming, loadCbzFromFilePath } = require('../lib/reader/loaders/loadCbzForOfflineRead');
      result = await loadCbzFromFilePathStreaming(filePath);
      if (result.ok) {
        ipc_context.setCbzSessionId(result.sessionId || null);
      } else if (format === 'zip') {
        result = await loadZipFromFilePath(filePath, { tempRoot: ipc_context.getCbzTempRoot() });
      } else {
        result = await loadCbzFromFilePath(filePath, { tempRoot: ipc_context.getCbzTempRoot() });
      }
    } else if (format === 'rar') {
      result = await loadRarFromFilePath(filePath, { tempRoot: ipc_context.getCbzTempRoot() });
    } else if (format === 'pdf') {
      const { loadPdfFromFilePathStreaming } = require('../lib/reader/loaders/loadPdfForOfflineRead');
      result = await loadPdfFromFilePathStreaming(filePath);
      if (result.ok) {
        ipc_context.setPdfSessionId(result.sessionId || null);
      } else {
        ipc_context.sendLog(`Mở nhanh PDF thất bại (${result.error || ''}), fallback render…`, 'warn');
        result = await loadPdfFromFilePath(filePath, {
          tempRoot: ipc_context.getCbzTempRoot(),
          onProgress: (extracted, total) => {
            const pct = total > 0 ? Math.round((extracted / total) * 100) : 0;
            ipc_context.sendCbzLoadProgress({ pct, extracted, total, filePath });
          },
        });
      }
    } else if (format === 'epub') {
      result = await loadEpubFromFilePath(filePath, { tempRoot: ipc_context.getCbzTempRoot() });
    } else if (format === 'mobi') {
      result = await loadMobiFromFilePath(filePath, {
        tempRoot: ipc_context.getCbzTempRoot(),
        onProgress: (extracted, total) => {
          const pct = total > 0 ? Math.round((extracted / total) * 100) : 0;
          ipc_context.sendCbzLoadProgress({ pct, extracted, total, filePath });
        },
      });
    } else {
      const ext = path.extname(String(filePath || '')).toLowerCase() || String(filePath || '');
      return { ok: false, error: `Unsupported file format: ${ext}` };
    }
    if (result.ok && result.cbzTempExtractDir) {
      const cbzSession = require('../lib/reader/cbzSessionService');
      const pdfSession = require('../lib/reader/pdfSessionService');
      if (
        !cbzSession.isSessionUri(result.cbzTempExtractDir) &&
        !pdfSession.isSessionUri(result.cbzTempExtractDir)
      ) {
        ipc_context.setCbzTempDir(path.resolve(result.cbzTempExtractDir));
      }
    }
    return { ...result, sourceFile: filePath };
  }

  removeHandlerSafe('manga:listCbzInDirectory');
  ipcMain.handle('manga:listCbzInDirectory', async (_event, payload = {}) => {
    const rawDir = payload?.dir;
    if (!isSafeAbsPath(rawDir) || isSymlinkOnDisk(rawDir.trim())) {
      return { ok: false, error: 'Đường dẫn thư mục không hợp lệ.', files: [] };
    }
    const { listCbzInDirectory } = require('../lib/library/listCbzInDirectory');
    try {
      return await listCbzInDirectory(rawDir.trim());
    } catch (e) {
      return { ok: false, error: String(e?.message || e), files: [] };
    }
  });

  removeHandlerSafe('manga:findFirstImageInDirectory');
  ipcMain.handle('manga:findFirstImageInDirectory', (_event, payload = {}) => {
    if (!isSafeAbsPath(payload?.dir)) {
      return { ok: false, error: 'Đường dẫn không hợp lệ.' };
    }
    const d = payload.dir.trim();
    if (!ipc_context.isAllowedCbzTempPath(d) || isSymlinkOnDisk(d)) {
      return { ok: false, error: 'Đường dẫn không hợp lệ.' };
    }
    return findFirstImageInDirectory(d);
  });

  removeHandlerSafe('manga:loadCbzFromAbsolutePath');
  ipcMain.handle('manga:loadCbzFromAbsolutePath', async (_event, payload = {}) => {
    if (!isSafeAbsPath(payload?.absoluteCbzPath)) {
      return { ok: false, error: 'Đường dẫn file CBZ không hợp lệ.' };
    }
    const p = payload.absoluteCbzPath.trim();
    if (isSymlinkOnDisk(p)) {
      return { ok: false, error: 'Không hỗ trợ mở symlink.' };
    }
    return runLoadCbzFromFile(p);
  });

  removeHandlerSafe('manga:pickAndLoadCbz');
  ipcMain.handle('manga:pickAndLoadCbz', async () => {
    const { canceled, filePaths } = await showOpenDialogWithOptionalParent({
      filters: [{ name: 'Comic CBZ', extensions: ['cbz'] }],
      properties: ['openFile'],
    });
    if (canceled || !filePaths?.length) {
      return { ok: false, cancelled: true };
    }
    const picked = filePaths[0];
    if (!isSafeAbsPath(picked) || isSymlinkOnDisk(picked.trim())) {
      return { ok: false, error: 'Đường dẫn file CBZ không hợp lệ.' };
    }
    return runLoadCbzFromFile(picked.trim());
  });

  removeHandlerSafe('manga:releaseCbzTempDir');
  ipcMain.handle('manga:releaseCbzTempDir', async (_event, payload = {}) => {
    const rawDir = payload?.dir;
    if (typeof rawDir === 'string' && !CONTROL_CHAR_RE.test(rawDir)) {
      const trimmedDir = rawDir.trim();
      const cbzSession = require('../lib/reader/cbzSessionService');
      if (cbzSession.isSessionUri(trimmedDir)) {
        const sid = cbzSession.sessionIdFromUri(trimmedDir);
        cbzSession.closeSession(sid);
        if (ipc_context.getCbzSessionId() === sid) ipc_context.setCbzSessionId(null);
        return { ok: true };
      }
      const pdfSession = require('../lib/reader/pdfSessionService');
      if (pdfSession.isSessionUri(trimmedDir)) {
        const sid = pdfSession.sessionIdFromUri(trimmedDir);
        pdfSession.closeSession(sid);
        if (ipc_context.getPdfSessionId() === sid) ipc_context.setPdfSessionId(null);
        return { ok: true };
      }
    }
    if (!isSafeAbsPath(rawDir) || !ipc_context.isAllowedCbzTempPath(rawDir.trim())) {
      return { ok: false, error: 'Đường dẫn không hợp lệ.' };
    }
    const resolved = path.resolve(rawDir.trim());
    if (isSymlinkOnDisk(resolved)) {
      return { ok: false, error: 'Không được phép xóa symlink.' };
    }
    try {
      const st = fs.lstatSync(resolved);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return { ok: false, error: 'Đường dẫn không phải thư mục hợp lệ.' };
      }
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        return { ok: false, error: String(err?.message || err) };
      }
    }
    try {
      if (fs.existsSync(resolved)) {
        await fs.promises.rm(resolved, { recursive: true, force: true });
      }
      if (ipc_context.getCbzTempDir() === resolved) {
        ipc_context.setCbzTempDir(null);
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('manga:pickAndLoadArchive');
  ipcMain.handle('manga:pickAndLoadArchive', async () => {
    const { canceled, filePaths } = await showOpenDialogWithOptionalParent({
      filters: [{ name: 'Comic / eBook', extensions: ['cbz', 'zip', 'cbr', 'rar', 'pdf', 'epub', 'mobi', 'azw', 'azw3'] }],
      properties: ['openFile'],
    });
    if (canceled || !filePaths?.length) {
      return { ok: false, cancelled: true };
    }
    const picked = filePaths[0];
    if (!isSafeAbsPath(picked) || isSymlinkOnDisk(picked.trim())) {
      return { ok: false, error: 'Đường dẫn file không hợp lệ.' };
    }
    return runLoadArchiveFromFile(picked.trim());
  });

  removeHandlerSafe('manga:loadArchiveFromAbsolutePath');
  ipcMain.handle('manga:loadArchiveFromAbsolutePath', async (_event, payload = {}) => {
    if (!isSafeAbsPath(payload?.absolutePath)) {
      return { ok: false, error: 'Đường dẫn file không hợp lệ.' };
    }
    const p = payload.absolutePath.trim();
    if (isSymlinkOnDisk(p)) {
      return { ok: false, error: 'Không hỗ trợ mở symlink.' };
    }
    return runLoadArchiveFromFile(p);
  });

  removeHandlerSafe('manga:listArchivesInDirectory');
  ipcMain.handle('manga:listArchivesInDirectory', async (_event, payload = {}) => {
    const rawDir = payload?.dir;
    if (!isSafeAbsPath(rawDir) || isSymlinkOnDisk(rawDir.trim())) {
      return { ok: false, error: 'Đường dẫn thư mục không hợp lệ.', files: [] };
    }
    try {
      return await listArchivesInDirectory(rawDir.trim());
    } catch (e) {
      return { ok: false, error: String(e?.message || e), files: [] };
    }
  });

  removeHandlerSafe('ebook:detectContentType');
  ipcMain.handle('ebook:detectContentType', async (_event, payload = {}) => {
    if (!isSafeAbsPath(payload?.absolutePath)) {
      return { ok: false, error: 'Đường dẫn file không hợp lệ.' };
    }
    const p = payload.absolutePath.trim();
    if (isSymlinkOnDisk(p)) {
      return { ok: false, error: 'Không hỗ trợ đọc symlink.' };
    }
    try {
      return await detectEbookContentType(p);
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('ebook:loadTextEpub');
  ipcMain.handle('ebook:loadTextEpub', async (_event, payload = {}) => {
    if (!isSafeAbsPath(payload?.absolutePath)) {
      return { ok: false, error: 'Đường dẫn file không hợp lệ.' };
    }
    const p = payload.absolutePath.trim();
    if (isSymlinkOnDisk(p)) {
      return { ok: false, error: 'Không hỗ trợ đọc symlink.' };
    }
    try {
      const result = await loadTextEpubFromFilePath(p, { tempRoot: ipc_context.getCbzTempRoot() });
      if (result.ok && result.extractDir) {
        const previousExtractDir = ebookSessionCache.get(p);
        if (previousExtractDir && path.resolve(previousExtractDir) !== path.resolve(result.extractDir)) {
          await cleanupExtractDirIfAllowed(previousExtractDir);
        }
        if (!ebookSessionCache.has(p) && ebookSessionCache.size >= MAX_EBOOK_SESSION_CACHE) {
          const oldestKey = ebookSessionCache.keys().next().value;
          const oldestDir = ebookSessionCache.get(oldestKey);
          ebookSessionCache.delete(oldestKey);
          if (oldestDir) {
            await cleanupExtractDirIfAllowed(oldestDir);
          }
        }
        ebookSessionCache.set(p, result.extractDir);
      }
      return result;
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('ebook:readSpineItem');
  ipcMain.handle('ebook:readSpineItem', async (_event, payload = {}) => {
    if (!isSafeAbsPath(payload?.absolutePath) || !isSafeSpineHref(payload?.spineItemHref)) {
      return { ok: false, error: 'Đường dẫn hoặc href không hợp lệ.' };
    }
    const p = payload.absolutePath.trim();
    const href = payload.spineItemHref.trim();
    const extractDir = ebookSessionCache.get(p);
    if (!extractDir) return { ok: false, error: 'Ebook chưa được load. Hãy gọi ebook:loadTextEpub trước.' };
    try {
      return await readSpineItem(extractDir, href);
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('ebook:loadTextPdf');
  ipcMain.handle('ebook:loadTextPdf', async (_event, payload = {}) => {
    if (!isSafeAbsPath(payload?.absolutePath)) {
      return { ok: false, error: 'Đường dẫn file không hợp lệ.' };
    }
    const p = payload.absolutePath.trim();
    if (isSymlinkOnDisk(p)) {
      return { ok: false, error: 'Không hỗ trợ đọc symlink.' };
    }
    try {
      return await loadTextPdfFromFilePath(p);
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('ebook:readPdfPage');
  ipcMain.handle('ebook:readPdfPage', async (_event, payload = {}) => {
    if (!isSafeAbsPath(payload?.absolutePath)) {
      return { ok: false, error: 'Đường dẫn file không hợp lệ.' };
    }
    const p = payload.absolutePath.trim();
    if (isSymlinkOnDisk(p)) {
      return { ok: false, error: 'Không hỗ trợ đọc symlink.' };
    }
    const pageIndex = payload?.pageIndex;
    if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex > MAX_PDF_PAGE_INDEX) {
      return { ok: false, error: 'Số trang PDF không hợp lệ.' };
    }
    try {
      return await readPdfPage(p, pageIndex);
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('ebook:releaseEbook');
  ipcMain.handle('ebook:releaseEbook', async (_event, payload = {}) => {
    if (!isSafeAbsPath(payload?.absolutePath)) {
      return { ok: false, error: 'Đường dẫn file không hợp lệ.' };
    }
    const p = payload.absolutePath.trim();
    const extractDir = ebookSessionCache.get(p);
    ebookSessionCache.delete(p);
    if (extractDir) {
      await cleanupExtractDirIfAllowed(extractDir);
    }
    return { ok: true };
  });

  const { getReadCacheSummary, clearReadCache } = require('../lib/reader/cache/readCacheSummary');

  removeHandlerSafe('cache:getSummary');
  ipcMain.handle('cache:getSummary', async (_event, payload = {}) => {
    const safePayload = payload && typeof payload === 'object' ? payload : {};
    try {
      const summary = await getReadCacheSummary({
        hiddenAbsolutePaths: sanitizeHiddenPaths(safePayload.hiddenAbsolutePaths),
        tempRoot: ipc_context.getCbzTempRoot(),
      });
      return { ok: true, ...summary };
    } catch (e) {
      return { ok: false, bytes: 0, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('cache:clear');
  ipcMain.handle('cache:clear', async (_event, payload = {}) => {
    const safePayload = payload && typeof payload === 'object' ? payload : {};
    try {
      await clearReadCache({
        hiddenAbsolutePaths: sanitizeHiddenPaths(safePayload.hiddenAbsolutePaths),
        tempRoot: ipc_context.getCbzTempRoot(),
      });
      ebookSessionCache.clear();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });
}

module.exports = { registerReaderIpc };
