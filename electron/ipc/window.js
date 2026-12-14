'use strict';

const fs = require('fs');
const path = require('path');
const { ipcMain, shell, clipboard, Notification } = require('electron');
const { resolveMangaDir, resolveChapterDir } = require('../lib/download/connector/connectorPathUtils');
const {
  DEFAULT_ZOOM_FACTOR,
  clampZoomFactor,
  stepZoomFactor,
} = require('../lib/windowZoomUtils');

const ALLOWED_PROGRESS_MODES = new Set(['none', 'normal', 'indeterminate', 'error', 'paused']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CTRL_GLOBAL_RE = /[\x00-\x1f\x7f]/g;
const BLOCKED_OPEN_EXTS = new Set([
  '.exe', '.bat', '.cmd', '.com', '.msi', '.ps1', '.vbs', '.vbe',
  '.js', '.jse', '.wsf', '.wsh', '.scr', '.pif', '.sh', '.command',
  '.app', '.dmg', '.pkg', '.deb', '.rpm', '.jar',
]);

function isSafeAbsPath(targetPath) {
  if (typeof targetPath !== 'string' || CONTROL_CHAR_RE.test(targetPath)) return false;
  const trimmed = targetPath.trim();
  return trimmed.length > 0 && path.isAbsolute(trimmed);
}

function isInsideRoot(rootReal, targetReal) {
  const rel = path.relative(rootReal, targetReal);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

const {
  removeHandlerSafe: guardRemoveHandlerSafe,
  removeListenersSafe: guardRemoveListenersSafe,
  resolveLiveWindow,
  isWebContentsAlive,
  ensureSafeDirSync,
} = require('./ipcGuards');

const removeHandlerSafe = (channel) => guardRemoveHandlerSafe(ipcMain, channel);
const removeListenersSafe = (channel) => guardRemoveListenersSafe(ipcMain, channel);

function applyAndBroadcastZoom(mainWindow, ipc_context, nextFactor, source = 'ui') {
  const clamped = clampZoomFactor(nextFactor);
  if (mainWindow && !mainWindow.isDestroyed() && isWebContentsAlive(mainWindow.webContents)) {
    const wc = mainWindow.webContents;
    if (Math.abs(wc.getZoomFactor() - clamped) >= 0.005) {
      wc.setZoomFactor(clamped);
    }
    try {
      const prevSaved = clampZoomFactor(ipc_context.readSettings?.()?.zoomFactor);
      if (Math.abs(prevSaved - clamped) >= 0.005) {
        ipc_context.writeSettings?.({ zoomFactor: clamped });
      }
    } catch {
      /* ignore settings write errors */
    }
    wc.send('window:zoomChanged', { zoomFactor: clamped, source });
  }
  return { ok: true, zoomFactor: clamped };
}

function registerWindowIpc(ipc_context) {
  removeHandlerSafe('clipboard:readText');
  ipcMain.handle('clipboard:readText', () => {
    try {
      return clipboard.readText();
    } catch {
      return '';
    }
  });

  removeListenersSafe('window:minimize');
  ipcMain.on('window:minimize', () => {
    const main_window = resolveLiveWindow(ipc_context.getMainWindow);
    if (main_window) main_window.minimize();
  });

  removeListenersSafe('window:maximize');
  ipcMain.on('window:maximize', () => {
    const main_window = resolveLiveWindow(ipc_context.getMainWindow);
    if (!main_window) return;
    if (main_window.isMaximized()) {
      main_window.unmaximize();
    } else {
      main_window.maximize();
    }
  });

  removeListenersSafe('window:close');
  ipcMain.on('window:close', () => {
    const main_window = resolveLiveWindow(ipc_context.getMainWindow);
    if (main_window) main_window.close();
  });

  removeHandlerSafe('window:getZoomFactor');
  ipcMain.handle('window:getZoomFactor', () => {
    const main_window = resolveLiveWindow(ipc_context.getMainWindow);
    if (main_window && isWebContentsAlive(main_window.webContents)) {
      return { ok: true, zoomFactor: clampZoomFactor(main_window.webContents.getZoomFactor()) };
    }
    const saved = ipc_context.readSettings?.()?.zoomFactor;
    return { ok: true, zoomFactor: clampZoomFactor(saved) };
  });

  removeHandlerSafe('window:setZoomFactor');
  ipcMain.handle('window:setZoomFactor', (_event, payload = {}) => {
    const safePayload = payload && typeof payload === 'object' ? payload : {};
    const main_window = resolveLiveWindow(ipc_context.getMainWindow);
    const source = String(safePayload.source || 'ui');
    return applyAndBroadcastZoom(main_window, ipc_context, safePayload.zoomFactor, source);
  });

  removeHandlerSafe('window:stepZoom');
  ipcMain.handle('window:stepZoom', (_event, payload = {}) => {
    const safePayload = payload && typeof payload === 'object' ? payload : {};
    const main_window = resolveLiveWindow(ipc_context.getMainWindow);
    const dir = safePayload.direction === 'out' ? 'out' : 'in';
    const current =
      main_window && isWebContentsAlive(main_window.webContents)
        ? main_window.webContents.getZoomFactor()
        : ipc_context.readSettings?.()?.zoomFactor;
    const next = stepZoomFactor(current, dir);
    return applyAndBroadcastZoom(main_window, ipc_context, next, String(safePayload.source || 'ui'));
  });

  removeHandlerSafe('window:resetZoom');
  ipcMain.handle('window:resetZoom', (_event, payload = {}) => {
    const safePayload = payload && typeof payload === 'object' ? payload : {};
    const main_window = resolveLiveWindow(ipc_context.getMainWindow);
    return applyAndBroadcastZoom(
      main_window,
      ipc_context,
      DEFAULT_ZOOM_FACTOR,
      String(safePayload.source || 'ui')
    );
  });

  removeListenersSafe('window:setProgressBar');
  ipcMain.on('window:setProgressBar', (_event, payload = {}) => {
    const safePayload = payload && typeof payload === 'object' ? payload : {};
    const main_window = resolveLiveWindow(ipc_context.getMainWindow);
    if (!main_window) return;
    try {
      const raw = Number(safePayload.progress);
      const progress = Number.isFinite(raw) && raw >= 0 ? Math.min(1, raw) : -1;
      const mode = ALLOWED_PROGRESS_MODES.has(safePayload.mode) ? safePayload.mode : undefined;
      if (process.platform === 'win32' && mode) {
        main_window.setProgressBar(progress, { mode });
      } else {
        main_window.setProgressBar(progress);
      }
    } catch {
      /* ignore unsupported progress call */
    }
  });

  removeHandlerSafe('app:notify');
  ipcMain.handle('app:notify', (_event, payload = {}) => {
    try {
      if (typeof Notification?.isSupported === 'function' && !Notification.isSupported()) {
        return { ok: false, error: 'Notifications unsupported' };
      }
      const safePayload = payload && typeof payload === 'object' ? payload : {};
      const title = String(safePayload.title || '').replace(CTRL_GLOBAL_RE, ' ').trim().slice(0, 200);
      if (!title) return { ok: false, error: 'Empty title' };
      const body = String(safePayload.body || '').replace(CTRL_GLOBAL_RE, ' ').trim().slice(0, 500);
      const notification = new Notification({
        title,
        body,
        silent: Boolean(safePayload.silent),
      });
      notification.on('click', () => {
        const main_window = resolveLiveWindow(ipc_context.getMainWindow);
        if (main_window) {
          if (main_window.isMinimized()) main_window.restore();
          main_window.focus();
        }
      });
      notification.show();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('shell:showItemInFolder');
  ipcMain.handle('shell:showItemInFolder', async (_event, fullPath) => {
    const target = typeof fullPath === 'string' ? fullPath.trim() : '';
    if (!isSafeAbsPath(target)) {
      return { ok: false, error: 'Đường dẫn không hợp lệ.' };
    }
    try {
      shell.showItemInFolder(target);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('shell:openMangaFolder');
  ipcMain.handle('shell:openMangaFolder', async (_event, payload) => {
    const { baseSaveDir, mangaTitle } = payload && typeof payload === 'object' ? payload : {};
    if (!isSafeAbsPath(baseSaveDir) || typeof mangaTitle !== 'string' || CONTROL_CHAR_RE.test(mangaTitle) || !mangaTitle.trim()) {
      return { ok: false, error: 'Thiếu hoặc sai đường dẫn hoặc tên truyện.' };
    }
    const base = baseSaveDir.trim();
    const title = mangaTitle.trim();
    let realBase;
    try {
      const baseStat = fs.lstatSync(base);
      if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
        return { ok: false, error: 'Thư mục gốc không hợp lệ.' };
      }
      realBase = fs.realpathSync(base);
    } catch {
      return { ok: false, error: 'Thư mục gốc không tồn tại.' };
    }

    const dir = resolveMangaDir(realBase, title);
    let realDir;
    try {
      const dirStat = fs.lstatSync(dir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        return { ok: false, error: 'Thư mục truyện không hợp lệ.' };
      }
      realDir = fs.realpathSync(dir);
      if (!isInsideRoot(realBase, realDir)) {
        return { ok: false, error: 'Thư mục truyện không hợp lệ.' };
      }
    } catch {
      return { ok: false, error: 'Thư mục truyện chưa tồn tại (chưa có chương nào được tải).' };
    }

    const err = await shell.openPath(realDir);
    return err ? { ok: false, error: err } : { ok: true };
  });

  removeHandlerSafe('shell:resolveMangaDir');
  ipcMain.handle('shell:resolveMangaDir', async (_event, payload) => {
    const { baseSaveDir, mangaTitle } = payload && typeof payload === 'object' ? payload : {};
    if (!isSafeAbsPath(baseSaveDir) || typeof mangaTitle !== 'string' || CONTROL_CHAR_RE.test(mangaTitle) || !mangaTitle.trim()) {
      return { ok: false, error: 'Thiếu đường dẫn hoặc tên truyện.' };
    }
    const base = baseSaveDir.trim();
    const title = mangaTitle.trim();
    try {
      return { ok: true, path: resolveMangaDir(base, title) };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('shell:openChapterFolder');
  ipcMain.handle('shell:openChapterFolder', async (_event, payload) => {
    const { baseSaveDir, mangaTitle, chapterTitle } =
      payload && typeof payload === 'object' ? payload : {};
    if (
      !isSafeAbsPath(baseSaveDir)
      || typeof mangaTitle !== 'string' || CONTROL_CHAR_RE.test(mangaTitle) || !mangaTitle.trim()
      || typeof chapterTitle !== 'string' || CONTROL_CHAR_RE.test(chapterTitle) || !chapterTitle.trim()
    ) {
      return { ok: false, error: 'Thiếu đường dẫn, tên truyện hoặc tên chương.' };
    }
    const base = baseSaveDir.trim();
    const mt = mangaTitle.trim();
    const ct = chapterTitle.trim();
    let realBase;
    try {
      const baseStat = fs.lstatSync(base);
      if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
        return { ok: false, error: 'Thư mục gốc không hợp lệ.' };
      }
      realBase = fs.realpathSync(base);
    } catch {
      return { ok: false, error: 'Thư mục gốc không tồn tại.' };
    }
    const dir = resolveChapterDir(realBase, mt, ct, ipc_context?.getChapterFolderSettings?.());
    try {
      ensureSafeDirSync(dir, 'Thư mục chương không hợp lệ.');
      const realDir = fs.realpathSync(dir);
      if (!isInsideRoot(realBase, realDir)) {
        return { ok: false, error: 'Thư mục chương không hợp lệ.' };
      }
      const err = await shell.openPath(realDir);
      return err ? { ok: false, error: err } : { ok: true };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('shell:openExternal');
  ipcMain.handle('shell:openExternal', async (_event, url) => {
    if (typeof url !== 'string' || CONTROL_CHAR_RE.test(url)) {
      return { ok: false, error: 'Invalid URL' };
    }
    const u = url.trim();
    if (!u) {
      return { ok: false, error: 'Invalid URL' };
    }
    let parsed;
    try {
      parsed = new URL(u);
    } catch {
      return { ok: false, error: 'Invalid URL' };
    }
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password
    ) {
      return { ok: false, error: 'Invalid URL' };
    }
    try {
      await shell.openExternal(u);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('shell:openPath');
  ipcMain.handle('shell:openPath', async (_event, targetPath) => {
    if (!isSafeAbsPath(targetPath)) {
      return { ok: false, error: 'Đường dẫn không hợp lệ.' };
    }
    const p = targetPath.trim();
    const ext = path.extname(p).toLowerCase();
    if (BLOCKED_OPEN_EXTS.has(ext)) {
      return { ok: false, error: 'Loại tệp không được phép mở trực tiếp.' };
    }
    try {
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) {
        return { ok: false, error: 'Không chấp nhận mở symlink trực tiếp.' };
      }
    } catch (statErr) {
      if (statErr && statErr.code !== 'ENOENT') {
        return { ok: false, error: 'Không thể truy cập đường dẫn.' };
      }
    }
    const err = await shell.openPath(p);
    return err ? { ok: false, error: err } : { ok: true };
  });
}

module.exports = { registerWindowIpc };
