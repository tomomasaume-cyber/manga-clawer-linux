'use strict';

const fs = require('fs');
const path = require('path');
const { ipcMain, dialog } = require('electron');
const { formatFolderName } = require('../../lib/shared/mangaUtils');
const {
  removeHandlerSafe,
  resolveLiveWindow,
  showOpenDialogSafe,
  showSaveDialogSafe,
  createWindowProgressSender,
  clampMaxBytes,
  normalizeChapterInputs,
} = require('./helpers');

const MAX_COMBINE_FILES = 500;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function isSafeAbsPath(targetPath) {
  if (typeof targetPath !== 'string' || CONTROL_CHAR_RE.test(targetPath)) return false;
  const trimmed = targetPath.trim();
  return trimmed.length > 0 && path.isAbsolute(trimmed);
}

function isSafeFileName(name) {
  if (typeof name !== 'string' || CONTROL_CHAR_RE.test(name)) return false;
  const trimmed = name.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') return false;
  return !trimmed.includes('/') && !trimmed.includes('\\');
}

function isSessionUriValue(val) {
  if (typeof val !== 'string' || !val) return false;
  try {
    const cbzSession = require('../../lib/reader/cbzSessionService');
    const pdfSession = require('../../lib/reader/pdfSessionService');
    return cbzSession.isSessionUri(val) || pdfSession.isSessionUri(val);
  } catch {
    return false;
  }
}

function clampRotateThreshold(val, fallback = 1.2) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(5, Math.max(0.5, num));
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

function isSafeTargetFilePath(filePath) {
  if (!isSafeAbsPath(filePath)) return false;
  const resolved = path.resolve(filePath.trim());
  if (hasUnsafeParentDir(resolved)) return false;
  try {
    const st = fs.lstatSync(resolved);
    return !st.isSymbolicLink() && !st.isDirectory();
  } catch (err) {
    return Boolean(err && err.code === 'ENOENT');
  }
}

function isNotSymlinkFile(filePath) {
  if (!isSafeAbsPath(filePath)) return false;
  const resolved = path.resolve(filePath.trim());
  if (hasUnsafeParentDir(resolved)) return false;
  try {
    const st = fs.lstatSync(resolved);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function registerCbzIpc(ipc_context) {
  removeHandlerSafe(ipcMain, 'dialog:selectCbzFiles');
  ipcMain.handle('dialog:selectCbzFiles', async () => {
    const mainWindow = resolveLiveWindow(ipc_context?.getMainWindow);
    const { canceled, filePaths } = await showOpenDialogSafe(dialog, mainWindow, {
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'CBZ Files', extensions: ['cbz'] }],
    });
    return canceled ? [] : (filePaths || []);
  });

  removeHandlerSafe(ipcMain, 'dialog:selectImageFiles');
  ipcMain.handle('dialog:selectImageFiles', async () => {
    const mainWindow = resolveLiveWindow(ipc_context?.getMainWindow);
    const { canceled, filePaths } = await showOpenDialogSafe(dialog, mainWindow, {
      properties: ['openFile', 'multiSelections'],
      filters: [
        {
          name: 'Images',
          extensions: ['jpg', 'jpeg', 'png', 'webp', 'bmp', 'avif', 'tiff', 'gif'],
        },
      ],
    });
    return canceled ? [] : (filePaths || []);
  });

  removeHandlerSafe(ipcMain, 'dialog:selectFiles');
  ipcMain.handle('dialog:selectFiles', async () => {
    const mainWindow = resolveLiveWindow(ipc_context?.getMainWindow);
    const { canceled, filePaths } = await showOpenDialogSafe(dialog, mainWindow, {
      properties: ['openFile', 'multiSelections'],
    });
    return canceled ? [] : (filePaths || []);
  });

  removeHandlerSafe(ipcMain, 'manga:estimateCbzSizeSplit');
  ipcMain.handle('manga:estimateCbzSizeSplit', async (_event, payload) => {
    const { estimateSizeSplitCbzExport } = require('../../lib/export/exportCbz');
    const base = typeof payload?.baseSaveDir === 'string' ? payload.baseSaveDir.trim() : '';
    const mt = String(payload?.mangaTitle || '').trim();
    const absoluteMangaDir = typeof payload?.absoluteMangaDir === 'string'
      ? payload.absoluteMangaDir.trim()
      : '';
    if (!absoluteMangaDir && (!base || !mt)) {
      return { ok: false, error: 'Thiếu đường dẫn hoặc tên truyện.' };
    }
    if (base && !isSafeAbsPath(base)) {
      return { ok: false, error: 'Đường dẫn thư mục lưu không hợp lệ.' };
    }
    if (absoluteMangaDir && !isSessionUriValue(absoluteMangaDir) && !isSafeAbsPath(absoluteMangaDir)) {
      return { ok: false, error: 'Đường dẫn truyện không hợp lệ.' };
    }
    const normalized = normalizeChapterInputs(payload?.chapters);
    if (!normalized.length) {
      return { ok: false, error: 'Chưa chọn chương nào.' };
    }
    const maxBytes = clampMaxBytes(payload?.maxMbPerFile, 200);
    try {
      return estimateSizeSplitCbzExport({
        baseSaveDir: base,
        mangaTitle: mt,
        chapters: normalized,
        maxBytes,
        chapterFolderFormat: ipc_context?.getChapterFolderSettings?.(),
        flattenSubfolders: Boolean(payload?.flattenSubfolders),
        absoluteMangaDir,
      });
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe(ipcMain, 'manga:exportCbz');
  ipcMain.handle('manga:exportCbz', async (_event, payload) => {
    const { exportChaptersToCbz } = require('../../lib/export/exportCbz');
    const base = typeof payload?.baseSaveDir === 'string' ? payload.baseSaveDir.trim() : '';
    const mt = String(payload?.mangaTitle || '').trim();
    const mode = payload?.mode;
    const absoluteMangaDir = typeof payload?.absoluteMangaDir === 'string'
      ? payload.absoluteMangaDir.trim()
      : '';
    const rotateDoublePage = Boolean(payload?.rotateDoublePage);
    const rotateThreshold = clampRotateThreshold(payload?.rotateThreshold, 1.2);

    if (!absoluteMangaDir && (!base || !mt)) {
      return { ok: false, error: 'Thiếu đường dẫn hoặc tên truyện.' };
    }
    if (base && !isSafeDirectoryInput(base)) {
      return { ok: false, error: 'Đường dẫn thư mục lưu không hợp lệ.' };
    }
    if (absoluteMangaDir && !isSessionUriValue(absoluteMangaDir) && !isSafeDirectoryInput(absoluteMangaDir)) {
      return { ok: false, error: 'Đường dẫn truyện không hợp lệ.' };
    }
    if (mode !== 'sizeSplit' && mode !== 'singleVolume') {
      return { ok: false, error: 'Chế độ xuất không hợp lệ.' };
    }

    if (payload?.outputDir && !isSafeDirectoryInput(String(payload.outputDir).trim())) {
      return { ok: false, error: 'Thư mục xuất không hợp lệ.' };
    }
    if (payload?.outputFile && !isSafeTargetFilePath(String(payload.outputFile).trim())) {
      return { ok: false, error: 'Tệp xuất không hợp lệ.' };
    }

    const normalized = normalizeChapterInputs(payload?.chapters);
    if (!normalized.length) {
      return { ok: false, error: 'Chưa chọn chương nào.' };
    }

    let outputDir;
    let outputFile;
    let maxBytes;
    const outputBaseName = payload?.outputBaseName ? String(payload.outputBaseName).trim() : '';
    const effectiveName = outputBaseName || mt;

    if (mode === 'sizeSplit') {
      maxBytes = clampMaxBytes(payload?.maxMbPerFile, 200);
      if (payload?.outputDir) {
        outputDir = String(payload.outputDir).trim();
      } else if (payload?.skipDialog) {
        outputDir = (absoluteMangaDir && !isSessionUriValue(absoluteMangaDir)) ? absoluteMangaDir : base;
      } else {
        const mainWindow = resolveLiveWindow(ipc_context?.getMainWindow);
        const { canceled, filePaths } = await showOpenDialogSafe(dialog, mainWindow, {
          properties: ['openDirectory', 'createDirectory'],
        });
        if (canceled || !filePaths?.length) {
          return { ok: false, cancelled: true };
        }
        outputDir = filePaths[0];
      }
    } else {
      if (payload?.outputFile) {
        outputFile = String(payload.outputFile).trim();
        if (!outputFile.toLowerCase().endsWith('.cbz')) outputFile += '.cbz';
      } else if (payload?.outputDir) {
        outputFile = path.join(
          String(payload.outputDir).trim(),
          `${formatFolderName(effectiveName) || 'manga'}.cbz`
        );
      } else if (payload?.skipDialog) {
        const fallbackDir = (absoluteMangaDir && !isSessionUriValue(absoluteMangaDir))
          ? path.dirname(absoluteMangaDir)
          : base;
        outputFile = path.join(fallbackDir, `${formatFolderName(effectiveName) || 'manga'}.cbz`);
      } else {
        const defaultName = `${formatFolderName(effectiveName) || 'manga'}.cbz`;
        const mainWindow = resolveLiveWindow(ipc_context?.getMainWindow);
        const { canceled, filePath } = await showSaveDialogSafe(dialog, mainWindow, {
          defaultPath: defaultName,
          filters: [{ name: 'Comic CBZ', extensions: ['cbz'] }],
        });
        if (canceled || !filePath) {
          return { ok: false, cancelled: true };
        }
        outputFile = filePath.trim();
        if (!outputFile.toLowerCase().endsWith('.cbz')) {
          outputFile += '.cbz';
        }
      }
    }

    const sendProgress = createWindowProgressSender(ipc_context, 'manga:exportCbzProgress');
    const materialized = await ipc_context.materializeIfSession(absoluteMangaDir, normalized);
    if (!materialized.ok) return { ok: false, error: materialized.error };
    const effectiveMangaDir = materialized.materialized ? materialized.dir : absoluteMangaDir;

    try {
      const exportOpts = {
        mode,
        baseSaveDir: base,
        mangaTitle: effectiveName,
        chapters: normalized,
        outputDir,
        outputFile,
        chapterFolderFormat: ipc_context?.getChapterFolderSettings?.(),
        flattenSubfolders: Boolean(payload?.flattenSubfolders),
        rotateDoublePage,
        rotateThreshold,
        generateToc: payload?.generateToc !== false,
        onProgress: sendProgress,
        ...(effectiveMangaDir ? { absoluteMangaDir: effectiveMangaDir } : {}),
      };
      if (mode === 'sizeSplit') {
        exportOpts.maxBytes = maxBytes;
      }
      const outputFiles = await exportChaptersToCbz(exportOpts);
      return { ok: true, outputFiles };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    } finally {
      await materialized.cleanup();
    }
  });

  removeHandlerSafe(ipcMain, 'manga:combineCbz');
  ipcMain.handle('manga:combineCbz', async (_event, payload) => {
    const { combineCbz } = require('../../lib/export/combineCbz');
    const inputFiles = payload?.inputFiles;

    if (
      !Array.isArray(inputFiles) ||
      inputFiles.length < 2 ||
      inputFiles.length > MAX_COMBINE_FILES ||
      !inputFiles.every(
        (f) =>
          isSafeAbsPath(f) &&
          /\.cbz$/i.test(f.trim()) &&
          isNotSymlinkFile(f.trim())
      )
    ) {
      return { ok: false, error: 'Danh sách file CBZ nguồn không hợp lệ.' };
    }

    const outputDir = payload?.outputDir
      ? String(payload.outputDir).trim()
      : path.dirname(inputFiles[0].trim());
    if (!isSafeDirectoryInput(outputDir)) {
      return { ok: false, error: 'Thư mục đầu ra không hợp lệ.' };
    }

    const { validateDirectory } = require('../../lib/utils/pathValidator');
    const valRes = validateDirectory(outputDir);
    if (!valRes.ok && !valRes.canCreate) {
      return { ok: false, error: valRes.error || 'Thư mục đầu ra không tồn tại hoặc ổ đĩa chưa kết nối.' };
    }

    let outputFileName;
    if (payload?.outputFileName !== undefined && payload?.outputFileName !== null && payload?.outputFileName !== '') {
      if (!isSafeFileName(payload.outputFileName)) {
        return { ok: false, error: 'Tên tệp đầu ra không hợp lệ.' };
      }
      outputFileName = payload.outputFileName.trim();
    }

    const onProgress = createWindowProgressSender(ipc_context, 'manga:combineCbzProgress');

    try {
      return await combineCbz({
        inputFiles: inputFiles.map((f) => f.trim()),
        outputDir,
        outputFileName,
        onProgress,
      });
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe(ipcMain, 'manga:splitCbz');
  ipcMain.handle('manga:splitCbz', async (_event, payload) => {
    const { splitCbz } = require('../../lib/export/splitCbz');
    const inputFile = typeof payload?.inputFile === 'string' ? payload.inputFile.trim() : '';

    if (!isSafeAbsPath(inputFile) || !isNotSymlinkFile(inputFile)) {
      return { ok: false, error: 'Đường dẫn file CBZ nguồn không hợp lệ.' };
    }

    const maxBytes = clampMaxBytes(payload?.maxMbPerFile, 200);
    const outputDir = payload?.outputDir
      ? String(payload.outputDir).trim()
      : path.dirname(inputFile);
    if (!isSafeAbsPath(outputDir)) {
      return { ok: false, error: 'Thư mục đầu ra không hợp lệ.' };
    }

    const { validateDirectory } = require('../../lib/utils/pathValidator');
    const valRes = validateDirectory(outputDir);
    if (!valRes.ok && !valRes.canCreate) {
      return { ok: false, error: valRes.error || 'Thư mục đầu ra không tồn tại hoặc ổ đĩa chưa kết nối.' };
    }

    let outputBaseName = '';
    if (payload?.outputBaseName !== undefined && payload?.outputBaseName !== null && payload?.outputBaseName !== '') {
      if (!isSafeFileName(payload.outputBaseName)) {
        return { ok: false, error: 'Tên tệp đầu ra không hợp lệ.' };
      }
      outputBaseName = payload.outputBaseName.trim();
    }

    const onProgress = createWindowProgressSender(ipc_context, 'manga:splitCbzProgress');

    try {
      return await splitCbz({
        inputFile,
        outputDir,
        maxBytes,
        onProgress,
        ...(outputBaseName ? { outputBaseName } : {}),
      });
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });
}

module.exports = { registerCbzIpc };
