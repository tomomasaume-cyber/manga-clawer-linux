'use strict';

const fs = require('fs');
const { app, BrowserWindow, protocol, session, shell, screen, Tray, Menu, nativeImage } = require('electron');
const path = require('path');
const { createSettingsStore } = require('./lib/shared/atomicSettings');
const { createDiagnosticLogger } = require('./lib/shared/diagnosticLogger');
const { createTrayManager } = require('./lib/shared/trayManager');
const { stopWorkflowScheduler } = require('./ipc/workflow');
const { globalBandwidthLimiter } = require('./lib/download/bandwidthLimiter');
const logger = require('./lib/shared/logger');
const {
  DEFAULT_WINDOW_BOUNDS,
  clampWindowBounds,
  sanitizeWindowBoundsForSave,
} = require('./lib/shared/windowState');
const { sendToWindowSafe } = require('./ipc/ipcGuards');
const {
  resolveSafeMaterializeDir,
  isAllowedAppNavigation,
  shouldOpenExternalPopupUrl,
} = require('./lib/shared/mainWindowSecurity');

const diagnosticLogger = createDiagnosticLogger(() => path.join(app.getPath('userData'), 'logs'));
logger.attachLogSink((level, message, data) => {
  diagnosticLogger.write(level, message, data);
});

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SAFE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MAX_ENV_FILE_BYTES = 64 * 1024;
const MAX_ENV_VAL_LEN = 4096;
const DISALLOWED_ENV_KEYS = new Set([
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'ELECTRON_RUN_AS_NODE',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'PATH',
  'HOME',
  'USERPROFILE',
  'SHELL',
  'COMSPEC',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
]);
const ALLOWED_WEB_PERMISSIONS = new Set(['clipboard-read', 'clipboard-sanitized-write']);

function loadProjectEnvFile(customEnvPath = null) {
  try {
    const envPath = customEnvPath ? String(customEnvPath) : path.join(__dirname, '..', '.env');
    if (!envPath || CONTROL_CHAR_RE.test(envPath)) return;
    let st;
    try {
      st = fs.lstatSync(envPath);
    } catch {
      return;
    }
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_ENV_FILE_BYTES) return;
    const raw = fs.readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = String(line || '').trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      const value = trimmed.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
      if (!key || CONTROL_CHAR_RE.test(key) || !SAFE_ENV_KEY_RE.test(key)) continue;
      if (DISALLOWED_ENV_KEYS.has(key.toUpperCase())) continue;
      if (CONTROL_CHAR_RE.test(value) || value.length > MAX_ENV_VAL_LEN) continue;
      if (typeof process.env[key] === 'undefined' || process.env[key] === '') {
        process.env[key] = value;
      }
    }
  } catch {
    /* ignore env parsing errors */
  }
}

loadProjectEnvFile();

process.on('uncaughtException', (err) => {
  console.error('[main] Uncaught exception:', err);
  diagnosticLogger.write('error', '[main] Uncaught exception', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[main] Unhandled rejection:', reason);
  diagnosticLogger.write('error', '[main] Unhandled rejection', reason);
});

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

// Check and try to install sharp on Windows if missing
const { tryInstallSharpForWindows } = require('./lib/shared/checkSharp');
const brandingStorage = require('./lib/platform/storage/brandingStorage');

// Allow HTML5 Audio (chat beep) without a prior user gesture — desktop app, not a random website.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

const { getImageRefererForUrl, isMangadexCdnHost } = require('./lib/download/connector/connectorReferer');
const {
  normalizeChapterFolderFormat,
} = require('./lib/shared/mangaUtils');
const { resolveMangaDir } = require('./lib/download/connector/connectorPathUtils');
const { clampZoomFactor, stepZoomFactor } = require('./lib/windowZoomUtils');
const { registerAllIpc } = require('./ipc');
const { GDRIVE_COVER_SCHEME, registerGDriveCoverProtocol } = require('./lib/gdrive/gdriveCoverProtocol');

if (protocol && typeof protocol.registerSchemesAsPrivileged === 'function') {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: GDRIVE_COVER_SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, bypassCSP: true },
    },
  ]);
}

/**
 * Gốc thư mục truyện: ưu tiên đường dẫn tuyệt đối (offline) nếu hợp lệ, không thì Save To + tên.
 */
function resolveMangaRootForRead(baseSaveDir, mangaTitle, offlineMangaDirAbsolute) {
  for (const candidate of [baseSaveDir, mangaTitle, offlineMangaDirAbsolute]) {
    if (typeof candidate === 'string' && CONTROL_CHAR_RE.test(candidate)) {
      return null;
    }
  }
  const absRaw = String(offlineMangaDirAbsolute || '').trim();
  if (absRaw) {
    if (!path.isAbsolute(absRaw)) return null;
    try {
      const r = path.resolve(absRaw);
      const st = fs.lstatSync(r);
      if (!st.isSymbolicLink() && st.isDirectory()) return r;
      return null;
    } catch {
      return null;
    }
  }
  const base = String(baseSaveDir || '').trim();
  const mt = String(mangaTitle || '').trim();
  if (!base || !mt) return null;
  return resolveMangaDir(base, mt);
}

/** Ảnh CDN cần Referer = domain connector (Java: connector.getDomain() khi download). */
function registerConnectorImageRefererHeaders() {
  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    const ref = getImageRefererForUrl(details.url);
    let hostname = '';
    try {
      hostname = new URL(details.url).hostname.toLowerCase();
    } catch {
      /* fall through */
    }
    const isMangaDex = isMangadexCdnHost(hostname);

    if (ref || isMangaDex) {
      const nextHeaders = {
        ...details.requestHeaders,
      };
      if (ref) {
        for (const k of Object.keys(nextHeaders)) {
          if (k.toLowerCase() === 'referer') {
            delete nextHeaders[k];
          }
        }
        nextHeaders.Referer = ref;
      }
      if (isMangaDex) {
        // MangaDex CDN (uploads.mangadex.org) cấm Browser User-Agent (trả về 403 Bot Challenge).
        // Dùng app User-Agent riêng cho request ảnh để Chromium không gửi Browser UA.
        delete nextHeaders['User-Agent'];
        delete nextHeaders['user-agent'];
        nextHeaders['User-Agent'] = 'MangaCrawler/3.0';
      }
      callback({
        requestHeaders: nextHeaders,
      });
      return;
    }
    callback({ requestHeaders: details.requestHeaders });
  });
}

const connectors = require('./lib/platform/connectors');

const cookieManager = require('./lib/platform/cookies/cookieManager');

// Inject connector registry into cookieManager to break circular dependency
cookieManager.setRegistry(connectors);

/** Renderer gửi khi bấm Dừng — downloadChapter kiểm tra giữa các trang. */
let mangaDownloadAbortRequested = false;

const isDev = !app.isPackaged;

let mainWindow = null;

/** Thư mục giải nén CBZ tạm (dưới temp); dọn khi mở CBZ khác hoặc renderer gọi release.
 *  Còn dùng cho các định dạng khác (ZIP/RAR/EPUB/PDF/MOBI) vẫn cần extract thật. */
let lastCbzTempExtractDir = null;

/** Active CBZ session id (see electron/lib/reader/cbzSessionService.js).
 *  Khi mở CBZ mới, session cũ được close để giải phóng file handle + bộ nhớ. */
let lastCbzSessionId = null;

/** Active PDF session id (see electron/lib/reader/pdfSessionService.js).
 *  Tương tự CBZ: chỉ giữ 1 file đang đọc, mở file mới là đóng cái cũ. */
let lastPdfSessionId = null;

/** Đóng mọi session reader (CBZ + PDF) đang sống — dùng trước khi mở file mới. */
function closeActiveReaderSessions() {
  if (lastCbzSessionId) {
    try {
      require('./lib/reader/cbzSessionService').closeSession(lastCbzSessionId);
    } catch { /* */ }
    lastCbzSessionId = null;
  }
  if (lastPdfSessionId) {
    try {
      require('./lib/reader/pdfSessionService').closeSession(lastPdfSessionId);
    } catch { /* */ }
    lastPdfSessionId = null;
  }
}

function getCbzTempRoot() {
  return path.join(app.getPath('temp'), 'manga-crawler-cbz');
}

function isAllowedCbzTempPath(dir) {
  if (typeof dir !== 'string' || !dir || CONTROL_CHAR_RE.test(dir)) return false;
  const root = path.resolve(getCbzTempRoot());
  const child = path.resolve(dir.trim());
  const rel = path.relative(root, child);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  try {
    const st = fs.lstatSync(child);
    if (st.isSymbolicLink()) return false;
  } catch (err) {
    if (err && err.code !== 'ENOENT') return false;
  }
  return true;
}

/**
 * Để export PDF/CBZ/EPUB từ một CBZ đang mở dưới dạng session, ta cần file
 * thật trên đĩa — materialize các chương được chọn vào temp dir, rồi để
 * caller chạy export như đang đọc một thư mục offline bình thường. Caller
 * phải gọi `cleanup()` sau khi xong (hoặc khi lỗi).
 *
 * Trả `{ ok:true, materialized:false, dir, cleanup }` khi `absoluteMangaDir`
 * không phải session URI — caller cứ truyền `dir` vào pipeline cũ.
 *
 * @param {string} absoluteMangaDir
 * @param {Array<{folderBasename?: string, title?: string}>} chapters
 * @param {(folderBasename: string, done: number, total: number) => void} [onProgress]
 */
async function materializeIfSession(absoluteMangaDir, chapters, onProgress) {
  const cbzSession = require('./lib/reader/cbzSessionService');
  const pdfSession = require('./lib/reader/pdfSessionService');

  // Chọn service phù hợp dựa theo URI; nếu không phải session thì trả nguyên dir.
  const sessionMod = cbzSession.isSessionUri(absoluteMangaDir)
    ? cbzSession
    : pdfSession.isSessionUri(absoluteMangaDir)
      ? pdfSession
      : null;
  if (!sessionMod) {
    return {
      ok: true,
      materialized: false,
      dir: String(absoluteMangaDir || ''),
      cleanup: async () => { },
    };
  }
  const sid = sessionMod.sessionIdFromUri(absoluteMangaDir);
  const session = sessionMod.getSession(sid);
  if (!session) {
    return { ok: false, error: 'Phiên đã đóng. Hãy mở lại file.' };
  }

  const cbzTempRoot = getCbzTempRoot();
  try {
    if (fs.lstatSync(cbzTempRoot).isSymbolicLink()) {
      return { ok: false, error: 'Thư mục tạm không hợp lệ.' };
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') return { ok: false, error: 'Thư mục tạm không hợp lệ.' };
  }
  const tempRoot = path.join(
    cbzTempRoot,
    `export-${Date.now()}-${require('crypto').randomBytes(4).toString('hex')}`,
  );
  await fs.promises.mkdir(tempRoot, { recursive: true });
  try {
    if (fs.lstatSync(cbzTempRoot).isSymbolicLink() || fs.lstatSync(tempRoot).isSymbolicLink()) {
      return { ok: false, error: 'Thư mục tạm không hợp lệ.' };
    }
  } catch {
    return { ok: false, error: 'Thư mục tạm không hợp lệ.' };
  }

  // Danh sách chương cần materialize:
  //   - CBZ session: từ `chapters` truyền vào, hoặc toàn bộ session khi rỗng.
  //   - PDF session: luôn là chương ảo duy nhất `_pdf_pages`.
  let targets;
  if (sessionMod === pdfSession) {
    targets = [{ folderBasename: pdfSession.PDF_PAGES_FOLDER }];
  } else {
    targets = Array.isArray(chapters) && chapters.length > 0
      ? chapters
      : [...session.chaptersMap.keys()].map((fb) => ({ folderBasename: fb }));
  }
  const total = targets.length;
  let done = 0;

  for (const ch of targets) {
    const fb = String(ch?.folderBasename || '').trim();
    if (!fb) continue;
    if (
      sessionMod === cbzSession &&
      !session.chaptersMap.has(fb)
    ) {
      continue;
    }
    const destDir = resolveSafeMaterializeDir(tempRoot, fb);
    if (!destDir) {
      try { await fs.promises.rm(tempRoot, { recursive: true, force: true }); } catch { /* */ }
      return { ok: false, error: 'Đường dẫn chương không hợp lệ.' };
    }
    const res = await sessionMod.materializeChapter(sid, fb, destDir);
    if (!res.ok) {
      try { await fs.promises.rm(tempRoot, { recursive: true, force: true }); } catch { /* */ }
      return { ok: false, error: res.error || 'Không trích xuất được chương.' };
    }
    done += 1;
    if (onProgress) onProgress(fb, done, total);
  }

  return {
    ok: true,
    materialized: true,
    dir: tempRoot,
    cleanup: async () => {
      try { await fs.promises.rm(tempRoot, { recursive: true, force: true }); } catch { /* */ }
    },
  };
}

function settingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

const settingsStore = createSettingsStore(settingsPath);

function readSettings() {
  return settingsStore.readSettings();
}

function writeSettings(partial) {
  return settingsStore.writeSettings(partial);
}

const trayManager = createTrayManager({
  Tray,
  Menu,
  nativeImage,
  getMainWindow: () => mainWindow,
  getBrandingConfig: () => brandingStorage.getBrandingConfig(),
  resolveNativeIcon: (cfg) => brandingStorage.resolveNativeIcon(cfg),
  onQuit: () => {
    trayManager.markQuitting();
    app.quit();
  },
});

function getChapterFolderSettings() {
  const s = readSettings();
  return normalizeChapterFolderFormat({
    mode: s.chapterFolderMode,
    prefix: s.chapterFolderPrefix,
    padDigits: s.chapterFolderPadDigits,
    layout: s.chapterFolderLayout,
  });
}

/** Thư mục mặc định: <Downloads của OS>/Manga — đa nền tảng qua Electron (Windows, macOS, Linux). */
function getDefaultMangaSaveDir() {
  return path.join(app.getPath('downloads'), 'Manga');
}

function createWindow() {
  const brandingConfig = brandingStorage.getBrandingConfig();
  const initialTitle = brandingConfig.appName?.trim() ? brandingConfig.appName : ' ';
  const nativeIcon = brandingStorage.resolveNativeIcon(brandingConfig);
  const displays = (() => {
    try {
      return screen.getAllDisplays();
    } catch {
      return [];
    }
  })();
  const savedBounds = readSettings()?.windowBounds;
  const clampedBounds = clampWindowBounds(savedBounds, displays, DEFAULT_WINDOW_BOUNDS);
  const hasSavedCoords = typeof clampedBounds.x === 'number' && typeof clampedBounds.y === 'number';

  mainWindow = new BrowserWindow({
    width: clampedBounds.width,
    height: clampedBounds.height,
    ...(hasSavedCoords ? { x: clampedBounds.x, y: clampedBounds.y } : { center: true }),
    minWidth: DEFAULT_WINDOW_BOUNDS.minWidth,
    minHeight: DEFAULT_WINDOW_BOUNDS.minHeight,
    frame: false,
    title: initialTitle,
    backgroundColor: '#0e0e0e',
    icon: !nativeIcon.isEmpty() ? nativeIcon : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  if (clampedBounds.isMaximized) {
    mainWindow.maximize();
  }

  let boundsSaveTimer = null;
  let zoomSaveTimer = null;
  let pendingZoomFactor = null;
  const persistWindowBounds = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try {
      const isMax = mainWindow.isMaximized();
      const rawBounds = isMax ? mainWindow.getNormalBounds() : mainWindow.getBounds();
      const sanitized = sanitizeWindowBoundsForSave(rawBounds, isMax);
      if (sanitized) {
        writeSettings({ windowBounds: sanitized });
      }
    } catch {
      /* ignore */
    }
  };
  const scheduleBoundsSave = () => {
    if (boundsSaveTimer) clearTimeout(boundsSaveTimer);
    boundsSaveTimer = setTimeout(() => {
      boundsSaveTimer = null;
      persistWindowBounds();
    }, 300);
  };
  const flushZoomSave = () => {
    if (pendingZoomFactor == null) return;
    const toSave = pendingZoomFactor;
    pendingZoomFactor = null;
    try {
      writeSettings({ zoomFactor: toSave });
    } catch {
      /* ignore */
    }
  };
  const scheduleZoomSave = (factor) => {
    pendingZoomFactor = factor;
    if (zoomSaveTimer) clearTimeout(zoomSaveTimer);
    zoomSaveTimer = setTimeout(() => {
      zoomSaveTimer = null;
      flushZoomSave();
    }, 300);
  };

  mainWindow.on('resize', scheduleBoundsSave);
  mainWindow.on('move', scheduleBoundsSave);
  mainWindow.on('maximize', scheduleBoundsSave);
  mainWindow.on('unmaximize', scheduleBoundsSave);
  mainWindow.on('close', (event) => {
    if (boundsSaveTimer) {
      clearTimeout(boundsSaveTimer);
      boundsSaveTimer = null;
    }
    if (zoomSaveTimer) {
      clearTimeout(zoomSaveTimer);
      zoomSaveTimer = null;
    }
    flushZoomSave();
    persistWindowBounds();
    if (trayManager.handleWindowClose(event)) {
      return;
    }
  });
  mainWindow.on('closed', () => {
    if (boundsSaveTimer) {
      clearTimeout(boundsSaveTimer);
      boundsSaveTimer = null;
    }
    if (zoomSaveTimer) {
      clearTimeout(zoomSaveTimer);
      zoomSaveTimer = null;
    }
    pendingZoomFactor = null;
    mainWindow = null;
  });

  if (process.platform === 'darwin' && app.dock && !nativeIcon.isEmpty()) {
    app.dock.setIcon(nativeIcon);
  }

  const savedZoom = clampZoomFactor(readSettings()?.zoomFactor);

  mainWindow.webContents.once('dom-ready', () => {
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.setZoomFactor(savedZoom);
    }
  });

  mainWindow.webContents.once('did-finish-load', () => {
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.setZoomFactor(savedZoom);
      sendToWindowSafe(() => mainWindow, 'window:zoomChanged', { zoomFactor: savedZoom, source: 'init' });
    }
  });

  mainWindow.webContents.on('zoom-changed', (_event, zoomDirection) => {
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.webContents || mainWindow.webContents.isDestroyed()) {
      return;
    }
    const next = stepZoomFactor(
      mainWindow.webContents.getZoomFactor(),
      zoomDirection === 'in' ? 'in' : 'out'
    );
    mainWindow.webContents.setZoomFactor(next);
    scheduleZoomSave(next);
    sendToWindowSafe(() => mainWindow, 'window:zoomChanged', { zoomFactor: next, source: 'wheel' });
  });

  const distIndexPath = path.join(__dirname, '..', 'dist', 'index.html');
  mainWindow.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (shouldOpenExternalPopupUrl(url)) {
      Promise.resolve(shell.openExternal(url)).catch(() => {});
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, navigationUrl) => {
    if (!isAllowedAppNavigation(navigationUrl, { isDev, distIndexPath })) {
      event.preventDefault();
      if (shouldOpenExternalPopupUrl(navigationUrl)) {
        Promise.resolve(shell.openExternal(navigationUrl)).catch(() => {});
      }
    }
  });

  if (isDev) {
    mainWindow.loadURL('http://localhost:5173');
  } else {
    mainWindow.loadFile(distIndexPath);
  }
}

function sendLog(msg, level = 'info') {
  diagnosticLogger.write(level, String(msg || ''));
  sendToWindowSafe(() => mainWindow, 'manga:log', { msg, level, t: Date.now() });
}

const { setPluginConsoleSender } = require('./lib/plugins/pluginConsoleBridge');
setPluginConsoleSender((payload) => {
  sendToWindowSafe(() => mainWindow, 'manga:pluginConsole', payload);
});

function sendDownloadProgress(payload) {
  sendToWindowSafe(() => mainWindow, 'manga:downloadProgress', payload);
}

function sendCbzLoadProgress(payload) {
  sendToWindowSafe(() => mainWindow, 'manga:cbzLoadProgress', payload);
}

function createIpcContext() {
  return {
    getMainWindow: () => mainWindow,
    readSettings,
    writeSettings,
    getChapterFolderSettings,
    getDefaultMangaSaveDir,
    sendLog,
    sendDownloadProgress,
    sendCbzLoadProgress,
    isAbortRequested: () => mangaDownloadAbortRequested,
    setAbortRequested: (flag_value) => {
      mangaDownloadAbortRequested = Boolean(flag_value);
    },
    getCbzTempDir: () => lastCbzTempExtractDir,
    setCbzTempDir: (dir_value) => {
      lastCbzTempExtractDir = dir_value;
    },
    getCbzSessionId: () => lastCbzSessionId,
    setCbzSessionId: (session_id) => {
      lastCbzSessionId = session_id;
    },
    getPdfSessionId: () => lastPdfSessionId,
    setPdfSessionId: (session_id) => {
      lastPdfSessionId = session_id;
    },
    closeActiveReaderSessions,
    getCbzTempRoot,
    isAllowedCbzTempPath,
    resolveMangaRootForRead,
    materializeIfSession,
    shell,
    trashItem: async (filePath) => shell.trashItem(filePath),
    diagnosticLogger,
    syncTray: (enabled) => trayManager.syncTray(enabled),
    refreshTrayBranding: () => trayManager.refreshBranding(),
  };
}

function purgeCbzTempRootSync() {
  try {
    const root = getCbzTempRoot();
    const st = fs.lstatSync(root);
    if (!st.isSymbolicLink() && st.isDirectory()) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  } catch {
    /* ignore */
  }
}

if (gotSingleInstanceLock) {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (!mainWindow.isVisible()) mainWindow.show();
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    } else if (app.isReady()) {
      createWindow();
    }
  });

  app.whenReady().then(() => {
    session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
      callback(ALLOWED_WEB_PERMISSIONS.has(permission));
    });

    // Bỏ Electron/xxx và manga-crawler/xxx khỏi User-Agent mặc định để tránh bị chặn bởi Cloudflare
    app.userAgentFallback = session.defaultSession.getUserAgent()
      .replace(/Electron\/\S+\s?/, '')
      .replace(/manga-crawler\/\S+\s?/, '');

    if (process.platform === 'win32') {
      tryInstallSharpForWindows().catch(() => {});
    }

    diagnosticLogger.pruneOldLogs();
    purgeCbzTempRootSync();
    cookieManager.init(app.getPath('userData'));
    registerConnectorImageRefererHeaders();
    registerGDriveCoverProtocol({
      protocol,
      coversDir: path.join(app.getPath('userData'), 'gdrive', 'covers'),
    });
    registerAllIpc(createIpcContext());
    try {
      createWindow();
    } catch (e) {
      console.error('createWindow failed:', e);
    }
    trayManager.syncTray(Boolean(readSettings()?.minimizeToTray));
    globalBandwidthLimiter.setLimitKBps(readSettings()?.downloadSpeedLimitKBps || 0);
  });

  app.on('before-quit', () => {
    stopWorkflowScheduler();
    trayManager.markQuitting();
    trayManager.destroyTray();
    closeActiveReaderSessions();
    purgeCbzTempRootSync();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('activate', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (!mainWindow.isVisible()) mainWindow.show();
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    } else if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
}

module.exports = {
  loadProjectEnvFile,
  resolveMangaRootForRead,
  isAllowedCbzTempPath,
  DISALLOWED_ENV_KEYS,
  ALLOWED_WEB_PERMISSIONS,
};
