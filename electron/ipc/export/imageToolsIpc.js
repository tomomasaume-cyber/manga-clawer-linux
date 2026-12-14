'use strict';

const fs = require('fs');
const path = require('path');
const { ipcMain, shell } = require('electron');
const { removeHandlerSafe, createWindowProgressSender } = require('./helpers');

const MAX_TOOL_FILES = 20000;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_CONVERT_FORMATS = new Set(['png', 'jpg', 'jpeg', 'webp', 'avif', 'bmp', 'tiff']);
const ALLOWED_OUTPUT_FORMATS = new Set(['original', 'png', 'jpg', 'jpeg', 'webp', 'avif']);
const SAFE_MODE_RE = /^[a-zA-Z0-9_-]{1,40}$/;

function isSafeAbsPath(targetPath) {
  if (typeof targetPath !== 'string' || CONTROL_CHAR_RE.test(targetPath)) return false;
  const trimmed = targetPath.trim();
  return trimmed.length > 0 && path.isAbsolute(trimmed);
}

function isFilesystemRoot(targetPath) {
  const resolved = path.resolve(targetPath);
  return path.parse(resolved).root === resolved;
}

function isSymlinkOnDisk(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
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

function isSafeDirectoryInput(dirPath) {
  if (!isSafeAbsPath(dirPath)) return false;
  const resolved = path.resolve(dirPath.trim());
  if (hasUnsafeParentDir(resolved)) return false;
  try {
    const st = fs.lstatSync(resolved);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch (err) {
    return Boolean(err && err.code === 'ENOENT');
  }
}

function isNonSymlinkFile(filePath) {
  if (!isSafeAbsPath(filePath)) return false;
  const resolved = path.resolve(filePath.trim());
  if (isSymlinkOnDisk(path.dirname(resolved))) return false;
  try {
    const st = fs.lstatSync(resolved);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function sanitizePathList(list) {
  if (!Array.isArray(list)) return undefined;
  return list
    .slice(0, MAX_TOOL_FILES)
    .filter((p) => {
      if (!isSafeAbsPath(p)) return false;
      const resolved = path.resolve(p.trim());
      return !isSymlinkOnDisk(resolved) && !isSymlinkOnDisk(path.dirname(resolved));
    })
    .map((p) => p.trim());
}

function clampNum(val, min, max, fallback) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.min(max, Math.max(min, val));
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

function sanitizeMode(val, fallback) {
  const s = typeof val === 'string' ? val.trim() : '';
  return SAFE_MODE_RE.test(s) ? s : fallback;
}

function sanitizeTargetFormat(val, fallback = 'png') {
  const s = typeof val === 'string' ? val.trim().toLowerCase() : '';
  return ALLOWED_CONVERT_FORMATS.has(s) ? s : fallback;
}

function sanitizeOutputFormat(val, fallback = 'original') {
  const s = typeof val === 'string' ? val.trim().toLowerCase() : '';
  return ALLOWED_OUTPUT_FORMATS.has(s) ? s : fallback;
}

function registerImageToolsIpc(ipc_context) {
  // ─── Image Format Converter ────────────────────────────────────────────────

  removeHandlerSafe(ipcMain, 'manga:scanImageFolder');
  ipcMain.handle('manga:scanImageFolder', async (_event, payload) => {
    try {
      const sourceDir = typeof payload?.sourceDir === 'string' ? payload.sourceDir.trim() : '';
      if (sourceDir && !isSafeDirectoryInput(sourceDir)) {
        return { ok: false, error: 'Đường dẫn thư mục nguồn không hợp lệ.', images: [], skipped: [] };
      }
      const { scanImageFolder } = require('../../lib/export/image/convertFolderImages');
      return await scanImageFolder({
        sourceDir: sourceDir || payload?.sourceDir,
        sourceFiles: sanitizePathList(payload?.sourceFiles),
        includeSubfolders: Boolean(payload?.includeSubfolders),
        targetFormat: sanitizeTargetFormat(payload?.targetFormat, 'png'),
      });
    } catch (e) {
      return { ok: false, error: String(e?.message || e), images: [], skipped: [] };
    }
  });

  removeHandlerSafe(ipcMain, 'manga:cancelConvertImages');
  ipcMain.handle('manga:cancelConvertImages', async () => {
    const { requestCancelConvertFolderImages } = require('../../lib/export/image/convertFolderImages');
    requestCancelConvertFolderImages();
    return { ok: true };
  });

  removeHandlerSafe(ipcMain, 'manga:convertImages');
  ipcMain.handle('manga:convertImages', async (_event, payload) => {
    const sourceDir = typeof payload?.sourceDir === 'string' ? payload.sourceDir.trim() : '';
    const outputDir = typeof payload?.outputDir === 'string' ? payload.outputDir.trim() : '';
    if (sourceDir && !isSafeDirectoryInput(sourceDir)) {
      return { ok: false, error: 'Đường dẫn thư mục nguồn không hợp lệ.', converted: 0, skipped: 0, failed: 0, cancelled: false, errors: [], warnings: [] };
    }
    if (outputDir && !isSafeDirectoryInput(outputDir)) {
      return { ok: false, error: 'Đường dẫn thư mục xuất không hợp lệ.', converted: 0, skipped: 0, failed: 0, cancelled: false, errors: [], warnings: [] };
    }

    const {
      convertFolderImages,
      resetConvertFolderImagesCancel,
    } = require('../../lib/export/image/convertFolderImages');
    resetConvertFolderImagesCancel();

    const sendProgress = createWindowProgressSender(ipc_context, 'manga:convertImagesProgress');

    try {
      return await convertFolderImages({
        sourceDir: sourceDir || payload?.sourceDir,
        sourceFiles: sanitizePathList(payload?.sourceFiles),
        outputDir: outputDir || payload?.outputDir,
        sameAsSource: Boolean(payload?.sameAsSource),
        targetFormat: sanitizeTargetFormat(payload?.targetFormat, 'png'),
        includeSubfolders: Boolean(payload?.includeSubfolders),
        moveOriginalsToTrash: Boolean(payload?.moveOriginalsToTrash),
        onProgress: sendProgress,
        trashItem: async (filePath) => {
          if (!isSafeAbsPath(filePath)) return;
          const cleanFilePath = filePath.trim();
          if (isFilesystemRoot(cleanFilePath) || !isNonSymlinkFile(cleanFilePath)) {
            return;
          }
          await shell.trashItem(path.resolve(cleanFilePath));
        },
      });
    } catch (e) {
      const msg = String(e?.message || e);
      const safe = /sharp|Cannot find module/i.test(msg)
        ? 'Image conversion failed (native image module unavailable). Reinstall the app or run ensure:win-native for Windows builds.'
        : msg;
      return {
        ok: false,
        error: safe,
        converted: 0,
        skipped: 0,
        failed: 0,
        cancelled: false,
        errors: [],
        warnings: [],
      };
    }
  });

  // ─── Split Double Page ─────────────────────────────────────────────────────

  removeHandlerSafe(ipcMain, 'manga:scanForSplit');
  ipcMain.handle('manga:scanForSplit', async (_event, payload) => {
    try {
      const sourceDir = typeof payload?.sourceDir === 'string' ? payload.sourceDir.trim() : '';
      if (sourceDir && !isSafeDirectoryInput(sourceDir)) {
        return { ok: false, error: 'Đường dẫn thư mục nguồn không hợp lệ.', images: [], stats: {} };
      }
      const { scanForSplit } = require('../../lib/export/image/splitDoublePage');
      return await scanForSplit({
        sourceDir,
        sourceFiles: sanitizePathList(payload?.sourceFiles),
        minWidth: clampNum(payload?.minWidth, 100, 32768, 1200),
        ratioThreshold: clampNum(payload?.ratioThreshold, 0.5, 10, 1.15),
        includeSubfolders: payload?.includeSubfolders !== false,
        maxDepth: Math.floor(clampNum(payload?.maxDepth, 0, 16, 5)),
      });
    } catch (e) {
      return { ok: false, error: String(e?.message || e), images: [], stats: {} };
    }
  });

  removeHandlerSafe(ipcMain, 'manga:splitDoublePages');
  ipcMain.handle('manga:splitDoublePages', async (_event, payload) => {
    try {
      const sourceDir = typeof payload?.sourceDir === 'string' ? payload.sourceDir.trim() : '';
      const outputDir = typeof payload?.outputDir === 'string' ? payload.outputDir.trim() : '';
      if (sourceDir && !isSafeDirectoryInput(sourceDir)) {
        return { ok: false, split: 0, copied: 0, failed: 0, cancelled: false, errors: [{ error: 'Đường dẫn thư mục nguồn không hợp lệ.' }] };
      }
      if (outputDir && !isSafeDirectoryInput(outputDir)) {
        return { ok: false, split: 0, copied: 0, failed: 0, cancelled: false, errors: [{ error: 'Đường dẫn thư mục xuất không hợp lệ.' }] };
      }

      const { splitDoublePages } = require('../../lib/export/image/splitDoublePage');
      const onProgress = createWindowProgressSender(ipc_context, 'manga:splitProgress');

      return await splitDoublePages({
        sourceDir,
        sourceFiles: sanitizePathList(payload?.sourceFiles),
        outputDir: outputDir || null,
        readingDirection: payload?.readingDirection === 'rtl' ? 'rtl' : 'ltr',
        minWidth: clampNum(payload?.minWidth, 100, 32768, 1200),
        ratioThreshold: clampNum(payload?.ratioThreshold, 0.5, 10, 1.15),
        outputFormat: sanitizeOutputFormat(payload?.outputFormat, 'original'),
        includeSubfolders: payload?.includeSubfolders !== false,
        maxDepth: Math.floor(clampNum(payload?.maxDepth, 0, 16, 5)),
        excludedSplitPaths: sanitizePathList(payload?.excludedSplitPaths) || [],
        customSplitPositions: sanitizePlainObject(payload?.customSplitPositions),
        onProgress,
      });
    } catch (e) {
      return { ok: false, split: 0, copied: 0, failed: 0, cancelled: false, errors: [{ error: String(e?.message || e) }] };
    }
  });

  removeHandlerSafe(ipcMain, 'manga:cancelSplitDoublePages');
  ipcMain.handle('manga:cancelSplitDoublePages', async () => {
    const { requestCancelSplitDoublePages } = require('../../lib/export/image/splitDoublePage');
    requestCancelSplitDoublePages();
    return { ok: true };
  });

  // ─── Deskew / Straighten Image ─────────────────────────────────────────────

  removeHandlerSafe(ipcMain, 'manga:scanForDeskew');
  ipcMain.handle('manga:scanForDeskew', async (_event, payload) => {
    try {
      const sourceDir = typeof payload?.sourceDir === 'string' ? payload.sourceDir.trim() : '';
      if (sourceDir && !isSafeDirectoryInput(sourceDir)) {
        return { ok: false, error: 'Đường dẫn thư mục nguồn không hợp lệ.', images: [], stats: {} };
      }
      const { scanForDeskew } = require('../../lib/export/image/deskewImage');
      return await scanForDeskew({
        sourceDir: sourceDir || null,
        sourceFiles: sanitizePathList(payload?.sourceFiles) || null,
        includeSubfolders: payload?.includeSubfolders !== false,
        maxDepth: Math.floor(clampNum(payload?.maxDepth, 0, 16, 5)),
        autoDetect: payload?.autoDetect !== false,
      });
    } catch (e) {
      return { ok: false, error: String(e?.message || e), images: [], stats: {} };
    }
  });

  removeHandlerSafe(ipcMain, 'manga:deskewImages');
  ipcMain.handle('manga:deskewImages', async (_event, payload) => {
    try {
      const sourceDir = typeof payload?.sourceDir === 'string' ? payload.sourceDir.trim() : '';
      const outputDir = typeof payload?.outputDir === 'string' ? payload.outputDir.trim() : '';
      if (sourceDir && !isSafeDirectoryInput(sourceDir)) {
        return { ok: false, deskewed: 0, skipped: 0, failed: 0, cancelled: false, errors: [{ error: 'Đường dẫn thư mục nguồn không hợp lệ.' }] };
      }
      if (outputDir && !isSafeDirectoryInput(outputDir)) {
        return { ok: false, deskewed: 0, skipped: 0, failed: 0, cancelled: false, errors: [{ error: 'Đường dẫn thư mục xuất không hợp lệ.' }] };
      }

      const { deskewBatch } = require('../../lib/export/image/deskewImage');
      const onProgress = createWindowProgressSender(ipc_context, 'manga:deskewProgress');

      return await deskewBatch({
        sourceDir: sourceDir || null,
        sourceFiles: sanitizePathList(payload?.sourceFiles) || null,
        outputDir: outputDir || null,
        cropMode: sanitizeMode(payload?.cropMode, 'autoCrop'),
        outputFormat: sanitizeOutputFormat(payload?.outputFormat, 'original'),
        includeSubfolders: payload?.includeSubfolders !== false,
        maxDepth: Math.floor(clampNum(payload?.maxDepth, 0, 16, 5)),
        excludedPaths: sanitizePathList(payload?.excludedPaths) || [],
        customAngles: sanitizePlainObject(payload?.customAngles),
        onProgress,
      });
    } catch (e) {
      return { ok: false, deskewed: 0, skipped: 0, failed: 0, cancelled: false, errors: [{ error: String(e?.message || e) }] };
    }
  });

  removeHandlerSafe(ipcMain, 'manga:cancelDeskew');
  ipcMain.handle('manga:cancelDeskew', async () => {
    const { requestCancelDeskew } = require('../../lib/export/image/deskewImage');
    requestCancelDeskew();
    return { ok: true };
  });

  removeHandlerSafe(ipcMain, 'manga:previewDeskew');
  ipcMain.handle('manga:previewDeskew', async (_event, payload) => {
    try {
      const imagePath = typeof payload?.imagePath === 'string' ? payload.imagePath.trim() : '';
      if (!isSafeAbsPath(imagePath) || isSymlinkOnDisk(imagePath) || isSymlinkOnDisk(path.dirname(path.resolve(imagePath)))) {
        return { ok: false, error: 'Đường dẫn ảnh không hợp lệ.' };
      }
      const { previewDeskew } = require('../../lib/export/image/deskewImage');
      return await previewDeskew(
        imagePath,
        clampNum(payload?.angle, -45, 45, 0),
        sanitizeMode(payload?.cropMode, 'autoCrop')
      );
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  // ─── Crop Image ────────────────────────────────────────────────────────────

  removeHandlerSafe(ipcMain, 'manga:scanForCrop');
  ipcMain.handle('manga:scanForCrop', async (_event, payload) => {
    try {
      const sourceDir = typeof payload?.sourceDir === 'string' ? payload.sourceDir.trim() : '';
      if (sourceDir && !isSafeDirectoryInput(sourceDir)) {
        return { ok: false, error: 'Đường dẫn thư mục nguồn không hợp lệ.', images: [], stats: {} };
      }
      const { scanForCrop } = require('../../lib/export/image/cropImage');
      return await scanForCrop({
        sourceDir,
        sourceFiles: sanitizePathList(payload?.sourceFiles),
        includeSubfolders: payload?.includeSubfolders !== false,
        maxDepth: Math.floor(clampNum(payload?.maxDepth, 0, 16, 5)),
        cropMode: sanitizeMode(payload?.cropMode, 'autoTrim'),
        options: sanitizePlainObject(payload?.options),
      });
    } catch (e) {
      return { ok: false, error: String(e?.message || e), images: [], stats: {} };
    }
  });

  removeHandlerSafe(ipcMain, 'manga:cropImages');
  ipcMain.handle('manga:cropImages', async (_event, payload) => {
    try {
      const sourceDir = typeof payload?.sourceDir === 'string' ? payload.sourceDir.trim() : '';
      const outputDir = typeof payload?.outputDir === 'string' ? payload.outputDir.trim() : '';
      if (sourceDir && !isSafeDirectoryInput(sourceDir)) {
        return { ok: false, cropped: 0, skipped: 0, failed: 0, cancelled: false, errors: [{ error: 'Đường dẫn thư mục nguồn không hợp lệ.' }] };
      }
      if (outputDir && !isSafeDirectoryInput(outputDir)) {
        return { ok: false, cropped: 0, skipped: 0, failed: 0, cancelled: false, errors: [{ error: 'Đường dẫn thư mục xuất không hợp lệ.' }] };
      }

      const { cropBatch } = require('../../lib/export/image/cropImage');
      const onProgress = createWindowProgressSender(ipc_context, 'manga:cropProgress');

      return await cropBatch({
        sourceDir,
        sourceFiles: sanitizePathList(payload?.sourceFiles),
        outputDir: outputDir || null,
        inPlace: Boolean(payload?.inPlace),
        outputFormat: sanitizeOutputFormat(payload?.outputFormat, 'original'),
        cropSettings: sanitizePlainObject(payload?.cropSettings),
        customCropBoxes: sanitizePlainObject(payload?.customCropBoxes),
        selectedPaths: sanitizePathList(payload?.selectedPaths),
        excludedPaths: sanitizePathList(payload?.excludedPaths) || [],
        onProgress,
      });
    } catch (e) {
      return { ok: false, cropped: 0, skipped: 0, failed: 0, cancelled: false, errors: [{ error: String(e?.message || e) }] };
    }
  });

  removeHandlerSafe(ipcMain, 'manga:cancelCrop');
  ipcMain.handle('manga:cancelCrop', async () => {
    const { requestCancelCrop } = require('../../lib/export/image/cropImage');
    requestCancelCrop();
    return { ok: true };
  });

  removeHandlerSafe(ipcMain, 'manga:previewCrop');
  ipcMain.handle('manga:previewCrop', async (_event, payload) => {
    try {
      const imagePath = typeof payload?.imagePath === 'string' ? payload.imagePath.trim() : '';
      if (!isSafeAbsPath(imagePath) || isSymlinkOnDisk(imagePath) || isSymlinkOnDisk(path.dirname(path.resolve(imagePath)))) {
        return { ok: false, error: 'Đường dẫn ảnh không hợp lệ.' };
      }
      const { previewCrop } = require('../../lib/export/image/cropImage');
      return await previewCrop(
        imagePath,
        payload?.cropBox && typeof payload.cropBox === 'object' ? sanitizePlainObject(payload.cropBox) : null
      );
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });
}

module.exports = { registerImageToolsIpc };
