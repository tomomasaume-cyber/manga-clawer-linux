'use strict';

const fs = require('fs');
const path = require('path');
const { ipcMain, dialog, shell } = require('electron');
const {
  removeHandlerSafe,
  resolveLiveWindow,
  showOpenDialogSafe,
  sendToWebContentsSafe,
} = require('./helpers');
const { ensureSafeDirSync } = require('../ipcGuards');

const SAFE_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function parseSafeModelId(val) {
  if (typeof val !== 'string' || CONTROL_CHAR_RE.test(val)) return '';
  const trimmed = val.trim();
  if (!SAFE_ID_RE.test(trimmed) || trimmed === '.' || trimmed === '..') return '';
  return trimmed;
}

function isInsideOrEqual(rootReal, targetReal) {
  const rel = path.relative(rootReal, targetReal);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function registerModelsIpc(runtime) {
  const { getModelManager, getMainWindow, getWebContents } = runtime;

  removeHandlerSafe(ipcMain, 'translate:getModelStatus');
  ipcMain.handle('translate:getModelStatus', () => {
    try {
      const mm = getModelManager();
      return mm.listRegisteredModels();
    } catch {
      return [];
    }
  });

  removeHandlerSafe(ipcMain, 'translate:downloadModel');
  ipcMain.handle('translate:downloadModel', async (event, payload) => {
    const { modelId } = payload && typeof payload === 'object' ? payload : {};
    const id = parseSafeModelId(modelId);
    if (!id) {
      return { success: false, error: 'Model ID không hợp lệ.' };
    }
    const mm = getModelManager();
    try {
      await mm.downloadModel(id, (progress) => {
        sendToWebContentsSafe(getWebContents, event?.sender, 'translate:modelDownloadProgress', progress);
      });
      return { success: true };
    } catch (err) {
      return { success: false, error: String(err?.message || err) };
    }
  });

  removeHandlerSafe(ipcMain, 'translate:cancelModelDownload');
  ipcMain.handle('translate:cancelModelDownload', (_event, payload) => {
    const { modelId } = payload && typeof payload === 'object' ? payload : {};
    const id = parseSafeModelId(modelId);
    if (!id) {
      return { success: false, error: 'Model ID không hợp lệ.' };
    }
    const mm = getModelManager();
    mm.cancelDownload(id);
    return { success: true };
  });

  removeHandlerSafe(ipcMain, 'translate:deleteModel');
  ipcMain.handle('translate:deleteModel', async (_event, payload) => {
    const { modelId } = payload && typeof payload === 'object' ? payload : {};
    const id = parseSafeModelId(modelId);
    if (!id) {
      return { success: false, error: 'Model ID không hợp lệ.' };
    }
    const mm = getModelManager();
    try {
      await mm.deleteModel(id);
      return { success: true };
    } catch (err) {
      return { success: false, error: String(err?.message || err) };
    }
  });

  removeHandlerSafe(ipcMain, 'translate:importModelFile');
  ipcMain.handle('translate:importModelFile', async (_event, payload) => {
    const { modelId, targetFilename } = payload && typeof payload === 'object' ? payload : {};
    const cleanModelId = parseSafeModelId(modelId);
    if (!cleanModelId) {
      return { success: false, error: 'Model ID không hợp lệ.' };
    }
    let cleanTargetFilename;
    if (targetFilename !== undefined && targetFilename !== null && targetFilename !== '') {
      cleanTargetFilename = parseSafeModelId(String(targetFilename));
      if (!cleanTargetFilename) {
        return { success: false, error: 'Tên tệp model không hợp lệ.' };
      }
    }

    const mm = getModelManager();
    const info = mm.getModelInfo(cleanModelId);
    if (!info) return { success: false, error: 'Model không tồn tại.' };

    const win = resolveLiveWindow(getMainWindow);
    const { canceled, filePaths } = await showOpenDialogSafe(dialog, win, {
      title: `Chọn file ONNX cho ${info.name}${cleanTargetFilename ? ` (${cleanTargetFilename})` : ''}`,
      filters: [
        { name: 'ONNX Models (*.onnx)', extensions: ['onnx'] },
        { name: 'All Files', extensions: ['*'] },
      ],
      properties: ['openFile'],
    });

    if (canceled || !filePaths || filePaths.length === 0) {
      return { canceled: true };
    }

    const selectedFile = filePaths[0];
    if (
      typeof selectedFile !== 'string' ||
      CONTROL_CHAR_RE.test(selectedFile) ||
      !path.isAbsolute(selectedFile)
    ) {
      return { success: false, error: 'Tệp model không hợp lệ.' };
    }
    try {
      const st = fs.lstatSync(selectedFile);
      if (st.isSymbolicLink() || !st.isFile()) {
        return { success: false, error: 'Không chấp nhận symlink hoặc thư mục làm tệp model.' };
      }
    } catch (statErr) {
      if (statErr && statErr.code !== 'ENOENT') {
        return { success: false, error: 'Không thể truy cập tệp model.' };
      }
    }

    try {
      const res = await mm.importModelFile(cleanModelId, selectedFile, cleanTargetFilename);
      return { success: true, ...res };
    } catch (err) {
      return { success: false, error: String(err?.message || err) };
    }
  });

  removeHandlerSafe(ipcMain, 'translate:openModelFolder');
  ipcMain.handle('translate:openModelFolder', async (_event, payload) => {
    try {
      const { modelId } = payload && typeof payload === 'object' ? payload : {};
      const mm = getModelManager();
      if (
        typeof mm?.modelDir !== 'string' ||
        !mm.modelDir.trim() ||
        CONTROL_CHAR_RE.test(mm.modelDir)
      ) {
        return { success: false, error: 'Thư mục model không hợp lệ.' };
      }
      const resolvedBase = path.resolve(mm.modelDir.trim());
      try {
        ensureSafeDirSync(resolvedBase, 'Thư mục model không hợp lệ.');
      } catch (dirErr) {
        return { success: false, error: dirErr.message };
      }
      const realBase = fs.realpathSync(resolvedBase);

      if (modelId !== undefined && modelId !== null && (typeof modelId !== 'string' || CONTROL_CHAR_RE.test(modelId))) {
        return { success: false, error: 'Model ID không hợp lệ.' };
      }
      const cleanModelId = typeof modelId === 'string' ? modelId.trim() : '';
      if (cleanModelId && !parseSafeModelId(cleanModelId)) {
        return { success: false, error: 'Model ID không hợp lệ.' };
      }

      const targetDir = cleanModelId ? path.join(realBase, cleanModelId) : realBase;
      try {
        ensureSafeDirSync(targetDir, 'Model ID không hợp lệ.');
      } catch (dirErr) {
        return { success: false, error: dirErr.message };
      }

      const realTarget = fs.realpathSync(targetDir);
      if (!isInsideOrEqual(realBase, realTarget)) {
        return { success: false, error: 'Model ID không hợp lệ.' };
      }

      const openErr = await shell.openPath(realTarget);
      if (openErr) {
        return { success: false, error: openErr };
      }
      return { success: true, folderPath: realTarget };
    } catch (err) {
      return { success: false, error: String(err?.message || err) };
    }
  });
}

module.exports = { registerModelsIpc };
