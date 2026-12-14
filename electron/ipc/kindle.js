'use strict';

const fs = require('fs');
const path = require('path');
const { ipcMain, dialog } = require('electron');

const MAX_STAT_FILES = 200;
const MAX_KINDLE_CHAPTERS = 10000;
const ALLOWED_FORMATS = new Set(['epub', 'pdf']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DARWIN_SYSTEM_SYMLINK_PARENTS = new Set(['/var', '/tmp', '/etc']);

function isSafeAbsPath(targetPath) {
  if (typeof targetPath !== 'string' || CONTROL_CHAR_RE.test(targetPath)) return false;
  const trimmed = targetPath.trim();
  return trimmed.length > 0 && path.isAbsolute(trimmed);
}

function hasUnsafeParentDir(targetPath) {
  let cur = path.dirname(path.resolve(targetPath));
  while (true) {
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    if (process.platform === 'darwin' && DARWIN_SYSTEM_SYMLINK_PARENTS.has(cur)) {
      cur = parent;
      continue;
    }
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return true;
    } catch (err) {
      if (err && err.code !== 'ENOENT') return true;
    }
    cur = parent;
  }
}

function isSafeFilesystemInput(targetPath, expectedType) {
  if (!isSafeAbsPath(targetPath)) return false;
  const resolved = path.resolve(targetPath.trim());
  if (hasUnsafeParentDir(resolved)) return false;
  try {
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink()) return false;
    return expectedType === 'directory' ? st.isDirectory() : st.isFile();
  } catch (err) {
    return Boolean(err && err.code === 'ENOENT');
  }
}

let sendToKindleService = null;
function getSendToKindleService() {
  if (!sendToKindleService) {
    const { createSendToKindleService } = require('../lib/export/kindle/SendToKindleService');
    sendToKindleService = createSendToKindleService();
  }
  return sendToKindleService;
}

const {
  removeHandlerSafe: guardRemoveHandlerSafe,
  resolveLiveWindow,
  showOpenDialogSafe: guardShowOpenDialogSafe,
  sendToSenderSafe,
} = require('./ipcGuards');

const removeHandlerSafe = (channel) => guardRemoveHandlerSafe(ipcMain, channel);
const showOpenDialogSafe = (win, opts) => guardShowOpenDialogSafe(dialog, win, opts);

function registerKindleIpc(ipc_context) {
  // ─── Send to Kindle (Amazon web-upload, up to 200MB, no SMTP) ───────────────
  removeHandlerSafe('kindle:getChapterSizes');
  ipcMain.handle('kindle:getChapterSizes', async (_event, payload) => {
    try {
      const {
        getChapterSourceSizes,
      } = require('../lib/library/getChapterSourceSizes');
      const rawMangaDir = payload?.absoluteMangaDir;
      if (!isSafeFilesystemInput(rawMangaDir, 'directory')) {
        return { ok: false, error: 'Thiếu hoặc sai đường dẫn truyện.', chapters: [] };
      }
      const absoluteMangaDir = rawMangaDir.trim();
      const chapters = Array.isArray(payload?.chapters)
        ? payload.chapters.slice(0, MAX_KINDLE_CHAPTERS)
        : [];
      const sized = await getChapterSourceSizes(absoluteMangaDir, chapters);
      return { ok: true, chapters: sized };
    } catch (e) {
      return { ok: false, error: String(e?.message || e), chapters: [] };
    }
  });

  removeHandlerSafe('kindle:isLoggedIn');
  ipcMain.handle('kindle:isLoggedIn', async () => {
    try {
      const svc = getSendToKindleService();
      const loggedIn = await svc.isLoggedIn();
      const account = loggedIn ? await svc.getAccountLabel() : null;
      return { ok: true, loggedIn, account };
    } catch (e) {
      return { ok: false, loggedIn: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('kindle:login');
  ipcMain.handle('kindle:login', async () => {
    try {
      const svc = getSendToKindleService();
      const loggedIn = await svc.login();
      const account = loggedIn ? await svc.getAccountLabel() : null;
      return { ok: true, loggedIn, account };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('kindle:logout');
  ipcMain.handle('kindle:logout', async () => {
    try {
      await getSendToKindleService().logout();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('kindle:send');
  ipcMain.handle('kindle:send', async (event, payload) => {
    const svc = getSendToKindleService();
    const sendProgress = (p) => {
      sendToSenderSafe(event?.sender, 'kindle:progress', p);
    };
    try {
      const rawMangaDir = payload?.absoluteMangaDir;
      if (!isSafeFilesystemInput(rawMangaDir, 'directory')) {
        return { ok: false, error: 'Đường dẫn thư mục truyện không hợp lệ.' };
      }
      const absoluteMangaDir = rawMangaDir.trim();
      const rawFormat = payload?.format ? String(payload.format).trim().toLowerCase() : 'epub';
      const safeFormat = ALLOWED_FORMATS.has(rawFormat) ? rawFormat : 'epub';
      const chapters = Array.isArray(payload?.chapters)
        ? payload.chapters.slice(0, MAX_KINDLE_CHAPTERS)
        : [];
      return await svc.send({
        absoluteMangaDir,
        mangaTitle: String(payload?.mangaTitle || '').trim(),
        chapters,
        title: payload?.title ? String(payload.title).trim() : undefined,
        author: payload?.author ? String(payload.author).trim() : undefined,
        format: safeFormat,
        deleteLocalAfterUpload: payload?.deleteLocalAfterUpload !== false,
        chapterFolderFormat: ipc_context?.getChapterFolderSettings?.(),
        onProgress: sendProgress,
      });
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('kindle:pickFiles');
  ipcMain.handle('kindle:pickFiles', async () => {
    try {
      const mainWindow = resolveLiveWindow(ipc_context?.getMainWindow);
      const { canceled, filePaths } = await showOpenDialogSafe(mainWindow, {
        title: 'Send to Kindle',
        properties: ['openFile', 'multiSelections'],
        filters: [
          { name: 'Kindle documents', extensions: ['epub', 'pdf'] },
          { name: 'All files', extensions: ['*'] },
        ],
      });
      if (canceled) return { ok: true, canceled: true, files: [] };
      return { ok: true, files: Array.isArray(filePaths) ? filePaths : [] };
    } catch (e) {
      return { ok: false, error: String(e?.message || e), files: [] };
    }
  });

  removeHandlerSafe('kindle:sendFile');
  ipcMain.handle('kindle:sendFile', async (event, payload) => {
    const svc = getSendToKindleService();
    const sendProgress = (p) => {
      sendToSenderSafe(event?.sender, 'kindle:progress', p);
    };
    try {
      const rawFilePath = payload?.filePath;
      if (!isSafeFilesystemInput(rawFilePath, 'file')) {
        return { ok: false, error: 'Đường dẫn tệp không hợp lệ.' };
      }
      const filePath = rawFilePath.trim();
      const { isSupportedFile } = require('../lib/export/kindle/kindleContentTypes');
      if (!isSupportedFile(filePath)) {
        return { ok: false, error: 'Định dạng tệp không được hỗ trợ cho Send to Kindle.' };
      }

      return await svc.sendFile({
        filePath,
        title: payload?.title ? String(payload.title).trim() : undefined,
        author: payload?.author ? String(payload.author).trim() : undefined,
        onProgress: sendProgress,
      });
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('kindle:statFiles');
  ipcMain.handle('kindle:statFiles', async (_event, payload) => {
    try {
      const paths = Array.isArray(payload?.paths) ? payload.paths.slice(0, MAX_STAT_FILES) : [];
      const files = [];
      for (const p of paths) {
        if (!isSafeAbsPath(p)) continue;
        const filePath = p.trim();
        if (hasUnsafeParentDir(filePath)) {
          files.push({
            filePath,
            name: path.basename(filePath),
            sizeBytes: 0,
            missing: true,
          });
          continue;
        }
        try {
          const st = fs.lstatSync(filePath);
          if (st.isSymbolicLink() || !st.isFile()) {
            files.push({
              filePath,
              name: path.basename(filePath),
              sizeBytes: 0,
              missing: true,
            });
          } else {
            files.push({
              filePath,
              name: path.basename(filePath),
              sizeBytes: st.size,
            });
          }
        } catch {
          files.push({
            filePath,
            name: path.basename(filePath),
            sizeBytes: 0,
            missing: true,
          });
        }
      }
      return { ok: true, files };
    } catch (e) {
      return { ok: false, error: String(e?.message || e), files: [] };
    }
  });
}

module.exports = { registerKindleIpc };
