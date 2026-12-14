'use strict';

const { app, ipcMain, dialog, nativeImage, shell } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const updater = require('../lib/platform/connectors/api-clients/updater');
const brandingStorage = require('../lib/platform/storage/brandingStorage');
const { normalizeChapterFolderFormat } = require('../lib/shared/mangaUtils');

const MAX_BACKUP_BYTES = 20 * 1024 * 1024;
const MAX_ICON_BYTES = 5 * 1024 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function isSafeAbsPath(targetPath) {
  if (typeof targetPath !== 'string' || CONTROL_CHAR_RE.test(targetPath)) return false;
  const trimmed = targetPath.trim();
  return trimmed.length > 0 && path.isAbsolute(trimmed);
}

function hasUnsafeParentDir(resolvedPath) {
  let cur = path.dirname(resolvedPath);
  while (cur) {
    try {
      const st = fs.lstatSync(cur);
      return st.isSymbolicLink() || !st.isDirectory();
    } catch (err) {
      if (!err || err.code !== 'ENOENT') return true;
      const parent = path.dirname(cur);
      if (parent === cur) return false;
      cur = parent;
    }
  }
  return false;
}

function isBlockedIpv4(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (octets.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isBlockedHost(hostname) {
  const clean = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!clean) return true;
  if (clean === 'localhost' || clean.endsWith('.localhost') || clean.endsWith('.local')) return true;
  if (isBlockedIpv4(clean)) return true;
  if (clean === '::' || clean === '::1') return true;
  if (/^(?:fc|fd)[0-9a-f]{2}:/i.test(clean) || /^fe[89ab][0-9a-f]:/i.test(clean)) return true;
  return false;
}

function isSafePublicHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || CONTROL_CHAR_RE.test(rawUrl)) return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (isBlockedHost(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

function autoBackupFilePath() {
  return path.join(app.getPath('userData'), 'manga-clawer-auto-backup.json');
}

const {
  removeHandlerSafe: guardRemoveHandlerSafe,
  resolveLiveWindow,
  isWebContentsAlive,
  showOpenDialogSafe: guardShowOpenDialogSafe,
  showSaveDialogSafe: guardShowSaveDialogSafe,
  writeTextAtomic,
} = require('./ipcGuards');

const removeHandlerSafe = (channel) => guardRemoveHandlerSafe(ipcMain, channel);
const showOpenDialogSafe = (win, opts) => guardShowOpenDialogSafe(dialog, win, opts);
const showSaveDialogSafe = (win, opts) => guardShowSaveDialogSafe(dialog, win, opts);

function registerSettingsIpc(ipc_context) {
  removeHandlerSafe('app:defaultDownloadPath');
  ipcMain.handle('app:defaultDownloadPath', () => ipc_context.getDefaultMangaSaveDir());

  removeHandlerSafe('app:getSavedDownloadPath');
  ipcMain.handle('app:getSavedDownloadPath', () => {
    const dir = ipc_context.readSettings().lastSaveDir;
    return typeof dir === 'string' && dir.trim() ? dir.trim() : null;
  });

  removeHandlerSafe('app:setSavedDownloadPath');
  ipcMain.handle('app:setSavedDownloadPath', (_event, dir) => {
    if (isSafeAbsPath(dir)) {
      ipc_context.writeSettings({ lastSaveDir: dir.trim() });
    }
  });

  removeHandlerSafe('app:validateSaveDir');
  ipcMain.handle('app:validateSaveDir', (_event, dir) => {
    const { validateDirectory } = require('../lib/utils/pathValidator');
    return validateDirectory(dir);
  });

  removeHandlerSafe('app:getChapterFolderSettings');
  ipcMain.handle('app:getChapterFolderSettings', () => ipc_context.getChapterFolderSettings());

  removeHandlerSafe('app:setChapterFolderSettings');
  ipcMain.handle('app:setChapterFolderSettings', (_event, partial) => {
    const cur = ipc_context.readSettings();
    const norm = normalizeChapterFolderFormat({
      mode: partial?.mode ?? cur.chapterFolderMode,
      prefix: partial?.prefix ?? cur.chapterFolderPrefix,
      padDigits: partial?.padDigits ?? cur.chapterFolderPadDigits,
      layout: partial?.layout ?? cur.chapterFolderLayout,
    });
    ipc_context.writeSettings({
      chapterFolderMode: norm.mode,
      chapterFolderPrefix: norm.prefix,
      chapterFolderPadDigits: norm.padDigits,
      chapterFolderLayout: norm.layout,
    });
    return norm;
  });

  removeHandlerSafe('backup:getAutoBackupPath');
  ipcMain.handle('backup:getAutoBackupPath', () => autoBackupFilePath());

  removeHandlerSafe('backup:writeAutoBackup');
  ipcMain.handle('backup:writeAutoBackup', (_event, jsonText) => {
    try {
      const text = String(jsonText ?? '');
      if (Buffer.byteLength(text, 'utf8') > MAX_BACKUP_BYTES) {
        return { ok: false, error: 'Tệp sao lưu vượt quá giới hạn 20MB.' };
      }
      const p = autoBackupFilePath();
      writeTextAtomic(p, text);
      return { ok: true, path: p };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('dialog:selectDirectory');
  ipcMain.handle('dialog:selectDirectory', async (_event, defaultPath) => {
    const opts = {
      properties: ['openDirectory', 'createDirectory'],
    };
    if (isSafeAbsPath(defaultPath)) {
      opts.defaultPath = defaultPath.trim();
    }
    const mainWindow = resolveLiveWindow(ipc_context.getMainWindow);
    const { canceled, filePaths } = await showOpenDialogSafe(mainWindow, opts);
    if (canceled || !filePaths?.length) return null;
    return filePaths[0];
  });

  // ── Auto-update ──────────────────────────────────────────────────────────
  removeHandlerSafe('update:check');
  ipcMain.handle('update:check', async (_event, payload) => {
    try {
      const { versionJsonUrl } = payload && typeof payload === 'object' ? payload : {};
      if (
        versionJsonUrl !== undefined &&
        versionJsonUrl !== null &&
        String(versionJsonUrl).trim() !== '' &&
        !isSafePublicHttpUrl(versionJsonUrl)
      ) {
        return { ok: false, error: 'URL kiểm tra cập nhật không hợp lệ.' };
      }
      const result = await updater.checkForUpdate(versionJsonUrl);
      return { ok: true, ...result };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('update:download');
  ipcMain.handle('update:download', async (_event, payload) => {
    try {
      const { downloadInfo } = payload && typeof payload === 'object' ? payload : {};
      const filePath = await updater.downloadUpdate(downloadInfo, (progress) => {
        const main_window = resolveLiveWindow(ipc_context.getMainWindow);
        if (main_window && isWebContentsAlive(main_window.webContents)) {
          main_window.webContents.send('update:downloadProgress', progress);
        }
      });
      return { ok: true, filePath };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('update:install');
  ipcMain.handle('update:install', async (_event, payload) => {
    try {
      const { filePath } = payload && typeof payload === 'object' ? payload : {};
      let targetFilePath = filePath;
      if (filePath !== undefined && filePath !== null && String(filePath).trim() !== '') {
        if (!isSafeAbsPath(filePath)) {
          return { ok: false, error: 'Đường dẫn gói cập nhật không hợp lệ.' };
        }
        const cleanFilePath = filePath.trim();
        if (hasUnsafeParentDir(path.resolve(cleanFilePath))) {
          return { ok: false, error: 'Đường dẫn gói cập nhật không hợp lệ.' };
        }
        try {
          const st = fs.lstatSync(cleanFilePath);
          if (st.isSymbolicLink() || !st.isFile()) {
            return { ok: false, error: 'Đường dẫn gói cập nhật không hợp lệ.' };
          }
        } catch (statErr) {
          if (statErr && statErr.code !== 'ENOENT') {
            return { ok: false, error: 'Không thể truy cập gói cập nhật.' };
          }
        }
        targetFilePath = cleanFilePath;
      }
      const result = await updater.installUpdate(targetFilePath);
      return { ok: true, ...result };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  // ── Branding Customization ────────────────────────────────────────────────
  removeHandlerSafe('branding:get');
  ipcMain.handle('branding:get', async () => {
    try {
      return { ok: true, config: brandingStorage.getBrandingConfig() };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('branding:set');
  ipcMain.handle('branding:set', async (_event, payload) => {
    try {
      const safePayload = payload && typeof payload === 'object' ? payload : {};
      const { appName, iconType, iconBase64, customIconDataUrl, showTitleBarIcon } = safePayload;
      const rawBase64 = iconBase64 || customIconDataUrl;
      let iconBuffer = null;
      if (rawBase64 && typeof rawBase64 === 'string') {
        const cleanBase64 = rawBase64.replace(/^data:image\/[^;]+;base64,/, '');
        if (cleanBase64.length > Math.ceil((MAX_ICON_BYTES * 4) / 3) + 4) {
          return { ok: false, error: 'Biểu tượng vượt quá giới hạn 5MB.' };
        }
        iconBuffer = Buffer.from(cleanBase64, 'base64');
        if (iconBuffer.length > MAX_ICON_BYTES) {
          return { ok: false, error: 'Biểu tượng vượt quá giới hạn 5MB.' };
        }
      }
      const config = brandingStorage.saveBrandingConfig({
        appName,
        iconType,
        iconBuffer,
        showTitleBarIcon,
      });

      const mainWindow = resolveLiveWindow(ipc_context.getMainWindow);
      if (mainWindow) {
        const titleToSet = String(config.appName || '').trim() ? config.appName : ' ';
        mainWindow.setTitle(titleToSet);

        const nativeImg = brandingStorage.resolveNativeIcon(config);
        if (process.platform !== 'darwin' && nativeImg && !nativeImg.isEmpty()) {
          mainWindow.setIcon(nativeImg);
        }
        if (process.platform === 'darwin' && app.dock) {
          if (nativeImg && !nativeImg.isEmpty()) {
            app.dock.setIcon(nativeImg);
          }
        }
        if (isWebContentsAlive(mainWindow.webContents)) {
          mainWindow.webContents.send('branding:changed', config);
        }
      }
      ipc_context.refreshTrayBranding?.();
      return { ok: true, config };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('branding:reset');
  ipcMain.handle('branding:reset', async () => {
    try {
      const config = brandingStorage.resetBrandingConfig();
      const mainWindow = resolveLiveWindow(ipc_context.getMainWindow);
      if (mainWindow) {
        mainWindow.setTitle(config.appName);

        const nativeImg = brandingStorage.resolveNativeIcon(config);
        if (process.platform !== 'darwin' && nativeImg && !nativeImg.isEmpty()) {
          mainWindow.setIcon(nativeImg);
        }
        if (process.platform === 'darwin' && app.dock && nativeImg && !nativeImg.isEmpty()) {
          app.dock.setIcon(nativeImg);
        }
        if (isWebContentsAlive(mainWindow.webContents)) {
          mainWindow.webContents.send('branding:changed', config);
        }
      }
      ipc_context.refreshTrayBranding?.();
      return { ok: true, config };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  // ── System Tray & Diagnostic Logs ─────────────────────────────────────────
  removeHandlerSafe('system:getTraySettings');
  ipcMain.handle('system:getTraySettings', () => {
    try {
      const s = ipc_context.readSettings?.() || {};
      return { ok: true, minimizeToTray: Boolean(s.minimizeToTray) };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('system:setTraySettings');
  ipcMain.handle('system:setTraySettings', (_event, payload) => {
    try {
      const safePayload = payload && typeof payload === 'object' ? payload : {};
      const enabled = Boolean(safePayload.minimizeToTray);
      ipc_context.writeSettings?.({ minimizeToTray: enabled });
      ipc_context.syncTray?.(enabled);
      return { ok: true, minimizeToTray: enabled };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('diagnostics:getInfo');
  ipcMain.handle('diagnostics:getInfo', () => {
    try {
      const logger = ipc_context.diagnosticLogger;
      if (!logger) {
        return { ok: false, error: 'Diagnostic logger unavailable' };
      }
      return { ok: true, ...logger.getInfo() };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('diagnostics:openLogsFolder');
  ipcMain.handle('diagnostics:openLogsFolder', async () => {
    try {
      const logger = ipc_context.diagnosticLogger;
      const dir = logger?.ensureLogsDir?.();
      if (!isSafeAbsPath(dir)) return { ok: false, error: 'Logs directory unavailable' };
      const st = fs.lstatSync(dir.trim());
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return { ok: false, error: 'Logs directory unavailable' };
      }
      const err = await shell.openPath(dir.trim());
      return err ? { ok: false, error: err } : { ok: true, path: dir.trim() };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('diagnostics:exportBundle');
  ipcMain.handle('diagnostics:exportBundle', async () => {
    try {
      const logger = ipc_context.diagnosticLogger;
      if (!logger) return { ok: false, error: 'Diagnostic logger unavailable' };

      const stamp = new Date().toISOString().slice(0, 10);
      const mainWindow = resolveLiveWindow(ipc_context.getMainWindow);
      const { canceled, filePath } = await showSaveDialogSafe(mainWindow, {
        defaultPath: path.join(app.getPath('downloads'), `manga-crawler-diagnostics-${stamp}.json`),
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (canceled || !filePath) {
        return { ok: true, canceled: true };
      }

      const rawSettings = ipc_context.readSettings?.() || {};
      const settingsSummary = {
        minimizeToTray: Boolean(rawSettings.minimizeToTray),
        zoomFactor: Number(rawSettings.zoomFactor || 1),
        chapterFolderMode: rawSettings.chapterFolderMode || 'default',
        chapterFolderLayout: rawSettings.chapterFolderLayout || 'flat',
        hasCustomSaveDir: Boolean(String(rawSettings.lastSaveDir || '').trim()),
      };
      const bundle = logger.buildDiagnosticBundle({
        appInfo: {
          version: typeof app.getVersion === 'function' ? app.getVersion() : '',
          electronVersion: process.versions?.electron || '',
          chromeVersion: process.versions?.chrome || '',
          osType: os.type(),
          osRelease: os.release(),
          platform: process.platform,
          arch: process.arch,
        },
        settingsSummary,
      });

      const payload = `${JSON.stringify(bundle, null, 2)}\n`;
      writeTextAtomic(filePath, payload);
      return { ok: true, canceled: false, filePath, sizeBytes: Buffer.byteLength(payload, 'utf8') };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('branding:pickIconFile');
  ipcMain.handle('branding:pickIconFile', async () => {
    try {
      const mainWindow = resolveLiveWindow(ipc_context.getMainWindow);
      const { canceled, filePaths } = await showOpenDialogSafe(mainWindow, {
        title: 'Chọn ảnh làm biểu tượng ứng dụng',
        properties: ['openFile'],
        filters: [
          { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'ico', 'svg', 'bmp'] },
        ],
      });
      if (canceled || !filePaths?.length) {
        return { canceled: true };
      }
      const filePath = filePaths[0];
      if (!isSafeAbsPath(filePath)) {
        return { ok: false, error: 'settings.branding.errorFileNotFound' };
      }
      let st;
      try {
        st = fs.lstatSync(filePath);
      } catch {
        return { ok: false, error: 'settings.branding.errorFileNotFound' };
      }
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_ICON_BYTES) {
        return { ok: false, error: 'settings.branding.errorReadFailed' };
      }
      const fileBuf = fs.readFileSync(filePath);
      const ext = path.extname(filePath).toLowerCase();
      const mimeType = ext === '.png' ? 'image/png'
        : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
        : ext === '.webp' ? 'image/webp'
        : ext === '.svg' ? 'image/svg+xml'
        : ext === '.ico' ? 'image/x-icon'
        : ext === '.bmp' ? 'image/bmp'
        : 'image/png';

      let width = 0;
      let height = 0;
      try {
        const img = nativeImage.createFromBuffer(fileBuf);
        if (!img.isEmpty()) {
          const size = img.getSize();
          width = size.width;
          height = size.height;
        }
      } catch (_) {}

      const dataUrl = `data:${mimeType};base64,${fileBuf.toString('base64')}`;
      return {
        ok: true,
        filePath,
        fileName: path.basename(filePath),
        dataUrl,
        width,
        height,
      };
    } catch (err) {
      console.error('[branding:pickIconFile]', err);
      return { ok: false, error: 'settings.branding.errorReadFailed' };
    }
  });
}

module.exports = { registerSettingsIpc };
