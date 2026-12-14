'use strict';

const fs = require('fs');
const path = require('path');
const { ipcMain, dialog } = require('electron');
const {
  removeHandlerSafe: guardRemoveHandlerSafe,
  resolveLiveWindow,
  sendToWindowSafe,
  showOpenDialogSafe: guardShowOpenDialogSafe,
  showSaveDialogSafe: guardShowSaveDialogSafe,
  writeTextAtomicAsync,
} = require('./ipcGuards');

const MAX_PIPELINE_FILES = 20000;
const MAX_PIPELINE_ACTIONS = 64;
const MAX_TEMPLATE_BYTES = 2 * 1024 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CTRL_GLOBAL_RE = /[\x00-\x1f\x7f]/g;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function isSafeAbsPath(targetPath) {
  if (typeof targetPath !== 'string' || CONTROL_CHAR_RE.test(targetPath)) return false;
  const trimmed = targetPath.trim();
  return trimmed.length > 0 && path.isAbsolute(trimmed);
}

function hasUnsafeParentDir(targetPath) {
  let cur = path.dirname(path.resolve(targetPath));
  while (true) {
    try {
      const st = fs.lstatSync(cur);
      return st.isSymbolicLink() || !st.isDirectory();
    } catch (err) {
      if (err && err.code !== 'ENOENT') return true;
      const parent = path.dirname(cur);
      if (parent === cur) return false;
      cur = parent;
    }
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

const isSafeDirectoryInput = (targetPath) => isSafeFilesystemInput(targetPath, 'directory');
const isSafeExistingFileInput = (targetPath) => isSafeFilesystemInput(targetPath, 'file');

const removeHandlerSafe = (channel) => guardRemoveHandlerSafe(ipcMain, channel);
const showOpenDialogSafe = (win, opts) => guardShowOpenDialogSafe(dialog, win, opts);
const showSaveDialogSafe = (win, opts) => guardShowSaveDialogSafe(dialog, win, opts);

function sanitizeFileName(name) {
  const cleaned = String(name || 'template')
    .replace(CTRL_GLOBAL_RE, '')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 80);
  if (!cleaned || cleaned === '.' || cleaned === '..' || WINDOWS_RESERVED_RE.test(cleaned)) {
    return 'template';
  }
  return cleaned;
}

function registerImagePipelineIpc(ipc_context) {
  let activeJob = null;

  const send = (payload) => {
    sendToWindowSafe(ipc_context?.getMainWindow, 'imagePipeline:progress', payload);
  };

  const startJob = () => {
    if (activeJob) activeJob.cancelled = true;
    const job = { cancelled: false };
    activeJob = job;
    return job;
  };

  const endJob = (job) => {
    if (activeJob === job) activeJob = null;
  };

  const errorResult = (e, extra = {}) => ({ ok: false, error: String(e?.message || e), ...extra });

  removeHandlerSafe('imagePipeline:scan');
  ipcMain.handle('imagePipeline:scan', async (_event, payload) => {
    try {
      const { scanPipelineImages } = require('../lib/export/image/pipeline/scanImages');
      const sourceDir = typeof payload?.sourceDir === 'string' ? payload.sourceDir.trim() : '';
      if (sourceDir && !isSafeDirectoryInput(sourceDir)) {
        return { ok: false, error: 'Invalid source directory', images: [] };
      }
      const sourceFiles = Array.isArray(payload?.sourceFiles)
        ? payload.sourceFiles.slice(0, MAX_PIPELINE_FILES).filter(isSafeExistingFileInput)
        : [];
      return await scanPipelineImages({
        sourceDir,
        sourceFiles,
        includeSubfolders: payload?.includeSubfolders !== false,
      });
    } catch (e) {
      return errorResult(e, { images: [] });
    }
  });

  removeHandlerSafe('imagePipeline:analyze');
  ipcMain.handle('imagePipeline:analyze', async (_event, payload) => {
    const job = startJob();
    try {
      const { analyzePipeline } = require('../lib/export/image/pipeline/analyzePipeline');
      const files = Array.isArray(payload?.files)
        ? payload.files.slice(0, MAX_PIPELINE_FILES).filter(isSafeExistingFileInput)
        : [];
      const actions = Array.isArray(payload?.actions)
        ? payload.actions.slice(0, MAX_PIPELINE_ACTIONS)
        : [];
      return await analyzePipeline({
        files,
        actions,
        overrides: payload?.overrides && typeof payload.overrides === 'object' ? payload.overrides : {},
        onProgress: send,
        isCancelled: () => job.cancelled,
      });
    } catch (e) {
      return errorResult(e, { results: [] });
    } finally {
      endJob(job);
    }
  });

  removeHandlerSafe('imagePipeline:preview');
  ipcMain.handle('imagePipeline:preview', async (_event, payload) => {
    try {
      const filePath = typeof payload?.filePath === 'string' ? payload.filePath.trim() : '';
      if (!isSafeExistingFileInput(filePath)) {
        return { ok: false, error: 'Invalid file path' };
      }
      const { previewPipeline } = require('../lib/export/image/pipeline/previewPipeline');
      const actions = Array.isArray(payload?.actions)
        ? payload.actions.slice(0, MAX_PIPELINE_ACTIONS)
        : [];
      return await previewPipeline({
        filePath,
        actions,
        fileOverrides: payload?.fileOverrides && typeof payload.fileOverrides === 'object' ? payload.fileOverrides : {},
        upToStep: Number.isInteger(payload?.upToStep) ? payload.upToStep : null,
        mode: ['stepInput', 'stepOutput', 'final'].includes(payload?.mode) ? payload.mode : 'final',
        frameIndex: Number.isInteger(payload?.frameIndex) ? payload.frameIndex : null,
        output: payload?.output && typeof payload.output === 'object' ? payload.output : {},
      });
    } catch (e) {
      return errorResult(e);
    }
  });

  removeHandlerSafe('imagePipeline:run');
  ipcMain.handle('imagePipeline:run', async (_event, payload) => {
    const output = payload?.output && typeof payload.output === 'object' ? payload.output : {};
    if (!output.inPlace && output.outputDir) {
      const outDir = typeof output.outputDir === 'string' ? output.outputDir.trim() : '';
      if (!isSafeDirectoryInput(outDir)) {
        return { ok: false, error: 'Đường dẫn thư mục xuất không hợp lệ.' };
      }
      const { validateDirectory } = require('../lib/utils/pathValidator');
      const valRes = validateDirectory(outDir);
      if (!valRes.ok && !valRes.canCreate) {
        return { ok: false, error: valRes.error || 'Thư mục xuất không tồn tại hoặc ổ đĩa chưa kết nối.' };
      }
    }

    const job = startJob();
    try {
      const { runPipeline } = require('../lib/export/image/pipeline/runPipeline');
      const files = Array.isArray(payload?.files)
        ? payload.files.slice(0, MAX_PIPELINE_FILES).filter(isSafeExistingFileInput)
        : [];
      const actions = Array.isArray(payload?.actions)
        ? payload.actions.slice(0, MAX_PIPELINE_ACTIONS)
        : [];
      let concurrency = payload?.concurrency;
      if (concurrency !== undefined) {
        const parsedConcurrency = Number(concurrency);
        concurrency = Number.isFinite(parsedConcurrency)
          ? Math.min(16, Math.max(1, Math.floor(parsedConcurrency)))
          : undefined;
      }
      return await runPipeline({
        files,
        actions,
        overrides: payload?.overrides && typeof payload.overrides === 'object' ? payload.overrides : {},
        output,
        concurrency,
        onProgress: send,
        isCancelled: () => job.cancelled,
      });
    } catch (e) {
      return errorResult(e, { done: 0, failed: [], outputs: [], cancelled: false });
    } finally {
      endJob(job);
    }
  });

  removeHandlerSafe('imagePipeline:cancel');
  ipcMain.handle('imagePipeline:cancel', async () => {
    if (activeJob) activeJob.cancelled = true;
    return { ok: true };
  });

  removeHandlerSafe('imagePipeline:exportTemplate');
  ipcMain.handle('imagePipeline:exportTemplate', async (_event, payload) => {
    try {
      const template = payload?.template;
      if (!template || typeof template !== 'object' || Array.isArray(template)) {
        return { ok: false, error: 'INVALID_TEMPLATE' };
      }
      const jsonText = JSON.stringify(template, null, 2);
      if (Buffer.byteLength(jsonText, 'utf8') > MAX_TEMPLATE_BYTES) {
        return { ok: false, error: 'TEMPLATE_TOO_LARGE' };
      }
      const mainWindow = resolveLiveWindow(ipc_context?.getMainWindow);
      const { canceled, filePath } = await showSaveDialogSafe(mainWindow, {
        defaultPath: `${sanitizeFileName(template.name)}.json`,
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (canceled || !filePath) return { ok: false, canceled: true };
      await writeTextAtomicAsync(filePath, jsonText);
      return { ok: true, filePath };
    } catch (e) {
      return errorResult(e);
    }
  });

  removeHandlerSafe('imagePipeline:importTemplate');
  ipcMain.handle('imagePipeline:importTemplate', async () => {
    try {
      const mainWindow = resolveLiveWindow(ipc_context?.getMainWindow);
      const { canceled, filePaths } = await showOpenDialogSafe(mainWindow, {
        properties: ['openFile'],
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (canceled || !filePaths?.length) return { ok: false, canceled: true };
      const chosenPath = filePaths[0];
      if (!isSafeAbsPath(chosenPath)) return { ok: false, error: 'INVALID_TEMPLATE_PATH' };
      const st = await fs.promises.lstat(chosenPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return { ok: false, error: 'INVALID_TEMPLATE_PATH' };
      }
      if (st.size > MAX_TEMPLATE_BYTES) {
        return { ok: false, error: 'TEMPLATE_TOO_LARGE' };
      }
      const text = await fs.promises.readFile(chosenPath, 'utf-8');
      return { ok: true, text };
    } catch (e) {
      return errorResult(e);
    }
  });
}

module.exports = { registerImagePipelineIpc };
