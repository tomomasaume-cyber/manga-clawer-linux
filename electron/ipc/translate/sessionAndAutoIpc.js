'use strict';

const fs = require('fs');
const path = require('path');
const { ipcMain, dialog } = require('electron');
const logger = require('../../lib/shared/logger');
const { loadSettings } = require('../../lib/translate/TranslateSettings');
const StudioSession = require('../../lib/translate/StudioSession');
const AutoProcessor = require('../../lib/translate/AutoProcessor');
const {
  removeHandlerSafe,
  resolveLiveWindow,
  showOpenDialogSafe,
  sendToWebContentsSafe,
} = require('./helpers');

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CTRL_GLOBAL_RE = /[\x00-\x1f\x7f]/g;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSafeAbsPath(targetPath) {
  if (typeof targetPath !== 'string' || CONTROL_CHAR_RE.test(targetPath)) return false;
  const trimmed = targetPath.trim();
  return trimmed.length > 0 && path.isAbsolute(trimmed);
}

function isFilesystemRoot(targetPath) {
  const resolved = path.resolve(targetPath);
  return path.parse(resolved).root === resolved;
}

function isNonSymlinkDir(dirPath) {
  try {
    const st = fs.lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function hasUnsafeParentDir(targetPath) {
  let cur = path.dirname(path.resolve(targetPath));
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

function sanitizePlainObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (DANGEROUS_KEYS.has(k)) continue;
    out[k] = v;
  }
  return out;
}

function registerSessionAndAutoIpc(runtime) {
  const { getPipeline, getMainWindow, getWebContents, getAutoProcessor, setAutoProcessor } = runtime;

  // --- Studio Multi-Project & Session Persistence ---
  removeHandlerSafe(ipcMain, 'translate:listProjects');
  ipcMain.handle('translate:listProjects', async () => {
    return StudioSession.listProjects();
  });

  removeHandlerSafe(ipcMain, 'translate:createProject');
  ipcMain.handle('translate:createProject', async (_event, payload) => {
    return StudioSession.createProject(payload);
  });

  removeHandlerSafe(ipcMain, 'translate:switchProject');
  ipcMain.handle('translate:switchProject', async (_event, payload) => {
    return StudioSession.switchProject(payload);
  });

  removeHandlerSafe(ipcMain, 'translate:renameProject');
  ipcMain.handle('translate:renameProject', async (_event, payload) => {
    return StudioSession.renameProject(payload);
  });

  removeHandlerSafe(ipcMain, 'translate:deleteProject');
  ipcMain.handle('translate:deleteProject', async (_event, payload) => {
    return StudioSession.deleteProject(payload);
  });

  removeHandlerSafe(ipcMain, 'translate:saveSession');
  ipcMain.handle('translate:saveSession', async (_event, sessionData) => {
    return StudioSession.saveSession(sessionData);
  });

  removeHandlerSafe(ipcMain, 'translate:loadSession');
  ipcMain.handle('translate:loadSession', async (_event, payload) => {
    const projectId = typeof payload === 'string' ? payload : payload?.projectId;
    return StudioSession.loadSession(projectId);
  });

  removeHandlerSafe(ipcMain, 'translate:clearSession');
  ipcMain.handle('translate:clearSession', async (_event, payload) => {
    const projectId = typeof payload === 'string' ? payload : payload?.projectId;
    return StudioSession.clearSession(projectId);
  });

  removeHandlerSafe(ipcMain, 'translate:hasSession');
  ipcMain.handle('translate:hasSession', async (_event, payload) => {
    const projectId = typeof payload === 'string' ? payload : payload?.projectId;
    return StudioSession.hasSession(projectId);
  });

  removeHandlerSafe(ipcMain, 'translate:deletePageBlobs');
  ipcMain.handle('translate:deletePageBlobs', async (_event, payload) => {
    const { page, remainingPages, projectId } = payload && typeof payload === 'object' ? payload : {};
    StudioSession.deletePageBlobs(page, remainingPages, projectId);
    if (isSafeAbsPath(page?.imagePath)) {
      try {
        const { TranslateCache } = require('../../lib/translate/TranslateCache');
        const cache = new TranslateCache();
        cache.deleteImage(page.imagePath.trim());
      } catch (_) {}
    }
    return { success: true };
  });

  // --- Auto-Processing Mode ---
  removeHandlerSafe(ipcMain, 'translate:selectFolder');
  ipcMain.handle('translate:selectFolder', async (_event, payload) => {
    const rawTitle = payload && typeof payload === 'object' ? payload.title : undefined;
    const title =
      typeof rawTitle === 'string' && rawTitle.trim()
        ? rawTitle.replace(CTRL_GLOBAL_RE, ' ').trim().slice(0, 120) || 'Chọn thư mục'
        : 'Chọn thư mục';
    const win = resolveLiveWindow(getMainWindow);
    const { canceled, filePaths } = await showOpenDialogSafe(dialog, win, {
      title,
      properties: ['openDirectory'],
    });
    if (canceled || !filePaths || filePaths.length === 0) {
      return { canceled: true };
    }
    return { canceled: false, folderPath: filePaths[0] };
  });

  removeHandlerSafe(ipcMain, 'translate:scanFolderImages');
  ipcMain.handle('translate:scanFolderImages', async (_event, payload) => {
    const { folderPath } = payload && typeof payload === 'object' ? payload : {};
    if (!isSafeAbsPath(folderPath)) return { images: [], count: 0 };
    const cleanDir = folderPath.trim();
    if (!isNonSymlinkDir(cleanDir)) return { images: [], count: 0 };
    const images = AutoProcessor.scanImagesRecursive(cleanDir);
    return { images, count: images.length };
  });

  removeHandlerSafe(ipcMain, 'translate:startAutoProcess');
  ipcMain.handle('translate:startAutoProcess', async (event, payload) => {
    const { inputDir, outputDir, options } = payload && typeof payload === 'object' ? payload : {};
    if (!inputDir || !outputDir) {
      return { success: false, error: 'Vui lòng chọn cả thư mục đầu vào và thư mục đầu ra.' };
    }
    if (!isSafeAbsPath(inputDir) || !isNonSymlinkDir(inputDir.trim())) {
      return { success: false, error: 'Thư mục đầu vào không hợp lệ.' };
    }
    if (!isSafeAbsPath(outputDir) || isFilesystemRoot(outputDir.trim())) {
      return { success: false, error: 'Thư mục đầu ra không hợp lệ.' };
    }
    const cleanOutCandidate = path.resolve(outputDir.trim());
    if (hasUnsafeParentDir(cleanOutCandidate)) {
      return { success: false, error: 'Thư mục đầu ra không hợp lệ.' };
    }
    try {
      const outStat = fs.lstatSync(cleanOutCandidate);
      if (outStat.isSymbolicLink() || !outStat.isDirectory()) {
        return { success: false, error: 'Thư mục đầu ra không hợp lệ.' };
      }
    } catch (statErr) {
      if (statErr && statErr.code !== 'ENOENT') {
        return { success: false, error: 'Thư mục đầu ra không hợp lệ.' };
      }
    }

    const cleanInDir = inputDir.trim();
    const cleanOutDir = outputDir.trim();
    const safeOptions = sanitizePlainObject(options);
    const safeAutoOpts = sanitizePlainObject(options?.autoProcessing);

    const prevProcessor = getAutoProcessor();
    if (prevProcessor && prevProcessor.isProcessing) {
      try {
        prevProcessor.cancel();
      } catch {
        /* ignore */
      }
    }

    const currentPipeline = getPipeline();
    const processor = new AutoProcessor(currentPipeline);
    setAutoProcessor(processor);

    const currentSettings = sanitizePlainObject(loadSettings());
    const fullSettings = {
      ...currentSettings,
      ...safeOptions,
      autoProcessing: {
        ...sanitizePlainObject(currentSettings.autoProcessing),
        ...safeAutoOpts,
        inputDir: cleanInDir,
        outputDir: cleanOutDir,
      },
    };

    const emitAutoProgress = (progressPayload) => {
      sendToWebContentsSafe(getWebContents, event?.sender, 'translate:autoProcessProgress', progressPayload);
    };

    processor.process(cleanInDir, cleanOutDir, fullSettings, emitAutoProgress).catch((err) => {
      const msg = String(err?.message || err);
      logger.error('[IPC] AutoProcessor error:', msg);
      emitAutoProgress({
        status: 'error',
        detail: msg,
        error: msg,
      });
    });

    return { success: true };
  });

  removeHandlerSafe(ipcMain, 'translate:cancelAutoProcess');
  ipcMain.handle('translate:cancelAutoProcess', async () => {
    const processor = getAutoProcessor();
    if (processor) {
      processor.cancel();
      return { success: true };
    }
    return { success: false, error: 'Không có tiến trình Auto nào đang chạy' };
  });

  removeHandlerSafe(ipcMain, 'translate:getAutoProcessStatus');
  ipcMain.handle('translate:getAutoProcessStatus', async () => {
    const processor = getAutoProcessor();
    return {
      isProcessing: processor ? processor.isProcessing : false,
      stats: processor ? processor.stats : null,
    };
  });
}

module.exports = { registerSessionAndAutoIpc };
