'use strict';

const fs = require('fs');
const path = require('path');
const { ipcMain, dialog, shell } = require('electron');
const { formatFolderName } = require('../../lib/shared/mangaUtils');
const {
  removeHandlerSafe,
  resolveLiveWindow,
  showOpenDialogSafe,
  showSaveDialogSafe,
  createWindowProgressSender,
  clampMaxBytes,
  normalizeChapterInputs,
  extractBasenameCrossPlatform,
} = require('./helpers');

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function isSafeAbsPath(targetPath) {
  if (typeof targetPath !== 'string' || CONTROL_CHAR_RE.test(targetPath)) return false;
  const trimmed = targetPath.trim();
  return trimmed.length > 0 && path.isAbsolute(trimmed);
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

function clampRotateThreshold(val, fallback = 1.4) {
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

function isSafeOpenDir(dirPath) {
  if (!isSafeAbsPath(dirPath)) return false;
  try {
    const st = fs.lstatSync(dirPath.trim());
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function registerPdfIpc(ipc_context) {
  removeHandlerSafe(ipcMain, 'manga:exportpdf');
  ipcMain.handle('manga:exportpdf', async (_event, payload) => {
    const { exportChaptersToPdf } = require('../../lib/export/exportPdf');
    const base = typeof payload?.baseSaveDir === 'string' ? payload.baseSaveDir.trim() : '';
    const mt = String(payload?.mangaTitle || '').trim();
    const mode = payload?.mode;
    const absoluteMangaDir = typeof payload?.absoluteMangaDir === 'string'
      ? payload.absoluteMangaDir.trim()
      : '';
    const rotateDoublePage = Boolean(payload?.rotateDoublePage);
    const rotateThreshold = clampRotateThreshold(payload?.rotateThreshold, 1.4);
    const pdfSeamless = Boolean(payload?.pdfSeamless);
    const openFolderAfter = Boolean(payload?.openFolderAfter);

    if (!absoluteMangaDir && (!base || !mt)) {
      return { ok: false, error: 'Thiếu đường dẫn hoặc tên truyện.' };
    }
    if (base && !isSafeDirectoryInput(base)) {
      return { ok: false, error: 'Đường dẫn thư mục lưu không hợp lệ.' };
    }
    if (absoluteMangaDir && !isSessionUriValue(absoluteMangaDir) && !isSafeDirectoryInput(absoluteMangaDir)) {
      return { ok: false, error: 'Đường dẫn truyện không hợp lệ.' };
    }

    if (mode !== 'sizeSplit' && mode !== 'singleVolume' && mode !== 'chapterSplit') {
      return { ok: false, error: 'Chế độ xuất không hợp lệ.' };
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

    if (payload?.outputDir && !isSafeDirectoryInput(String(payload.outputDir).trim())) {
      return { ok: false, error: 'Thư mục xuất không hợp lệ.' };
    }
    if (payload?.outputFile && !isSafeTargetFilePath(String(payload.outputFile).trim())) {
      return { ok: false, error: 'Tệp xuất không hợp lệ.' };
    }

    if (mode === 'sizeSplit' || mode === 'chapterSplit') {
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
      } else if (payload?.outputDir) {
        const dir = String(payload.outputDir).trim();
        outputFile = path.join(dir, `${formatFolderName(effectiveName) || 'manga'}.pdf`);
      } else if (payload?.skipDialog) {
        const fallbackDir = (absoluteMangaDir && !isSessionUriValue(absoluteMangaDir))
          ? path.dirname(absoluteMangaDir)
          : (base || path.join(require('os').homedir(), 'Downloads'));
        outputFile = path.join(fallbackDir, `${formatFolderName(effectiveName) || 'manga'}.pdf`);
      } else {
        const baseName = formatFolderName(effectiveName) || 'manga';
        const mainWindow = resolveLiveWindow(ipc_context?.getMainWindow);
        const { canceled, filePath } = await showSaveDialogSafe(dialog, mainWindow, {
          defaultPath: `${baseName}.pdf`,
          filters: [{ name: 'PDF', extensions: ['pdf'] }],
        });
        if (canceled || !filePath) {
          return { ok: false, cancelled: true };
        }
        outputFile = filePath.trim().replace(/\.pdf$/i, '');
      }
    }

    const sendProgress = createWindowProgressSender(ipc_context, 'manga:exportPdfEpubProgress');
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
        pdfSeamless,
        onProgress: sendProgress,
        ...(effectiveMangaDir ? { absoluteMangaDir: effectiveMangaDir } : {}),
      };
      if (mode === 'sizeSplit') {
        exportOpts.maxBytes = maxBytes;
      }

      const outputFiles = await exportChaptersToPdf(exportOpts);

      if (openFolderAfter && outputFiles.length > 0) {
        const folderToOpen = outputDir || path.dirname(outputFiles[0]);
        if (isSafeOpenDir(folderToOpen)) {
          await shell.openPath(folderToOpen);
        }
      }

      return { ok: true, outputFiles };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    } finally {
      await materialized.cleanup();
    }
  });

  removeHandlerSafe(ipcMain, 'manga:exportPdfFromDir');
  ipcMain.handle('manga:exportPdfFromDir', async (_event, payload) => {
    const { exportChaptersToPdf } = require('../../lib/export/exportPdf');

    const mangaDir = typeof payload?.mangaDir === 'string' ? payload.mangaDir.trim() : '';
    if (!mangaDir) return { ok: false, error: 'Thiếu đường dẫn thư mục.' };

    if (isSessionUriValue(mangaDir)) {
      return {
        ok: false,
        error: 'Để xuất từ file đang đọc, dùng nút Export trong reader.',
      };
    }

    if (!isSafeAbsPath(mangaDir)) {
      return { ok: false, error: 'Đường dẫn thư mục không hợp lệ.' };
    }
    try {
      const dirStat = fs.lstatSync(mangaDir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        return { ok: false, error: 'Đường dẫn thư mục không hợp lệ.' };
      }
    } catch (statErr) {
      if (statErr && statErr.code !== 'ENOENT') {
        return { ok: false, error: 'Không thể truy cập thư mục.' };
      }
    }

    if (payload?.outputDir && !isSafeDirectoryInput(String(payload.outputDir).trim())) {
      return { ok: false, error: 'Thư mục xuất không hợp lệ.' };
    }

    const mode = payload?.mode;
    if (!['singleVolume', 'sizeSplit', 'chapterSplit'].includes(mode)) {
      return { ok: false, error: 'Chế độ xuất không hợp lệ.' };
    }

    const normalized = normalizeChapterInputs(payload?.chapters, { includeFolderBasename: false });
    if (!normalized.length) return { ok: false, error: 'Chưa chọn chương nào.' };

    const mangaTitle = extractBasenameCrossPlatform(mangaDir);
    const outputBaseName = payload?.outputBaseName ? String(payload.outputBaseName).trim() : '';
    const effectiveName = outputBaseName || mangaTitle;

    const rotateDoublePage = Boolean(payload?.rotateDoublePage);
    const pdfSeamless = Boolean(payload?.pdfSeamless);

    let outputDir;
    let outputFile;
    let maxBytes;

    if (mode === 'sizeSplit' || mode === 'chapterSplit') {
      maxBytes = clampMaxBytes(payload?.maxMbPerFile, 200);
      outputDir = payload?.outputDir
        ? String(payload.outputDir).trim()
        : path.dirname(mangaDir);
    } else {
      const dir = payload?.outputDir
        ? String(payload.outputDir).trim()
        : path.dirname(mangaDir);
      outputFile = path.join(dir, `${formatFolderName(effectiveName) || 'manga'}.pdf`);
    }

    const sendProgress = createWindowProgressSender(ipc_context, 'manga:exportPdfFromDirProgress');

    try {
      const exportOpts = {
        mode,
        baseSaveDir: path.dirname(mangaDir),
        mangaTitle: effectiveName,
        chapters: normalized,
        outputDir,
        outputFile,
        chapterFolderFormat: ipc_context?.getChapterFolderSettings?.(),
        rotateDoublePage,
        pdfSeamless,
        generateToc: payload?.generateToc !== false,
        onProgress: sendProgress,
        absoluteMangaDir: mangaDir,
      };
      if (mode === 'sizeSplit') exportOpts.maxBytes = maxBytes;

      const outputFiles = await exportChaptersToPdf(exportOpts);

      if (payload?.openFolderAfter && outputFiles.length > 0) {
        const folderToOpen = outputDir || path.dirname(outputFiles[0]);
        if (isSafeOpenDir(folderToOpen)) {
          await shell.openPath(folderToOpen);
        }
      }

      return { ok: true, outputFiles };
    } catch (e) {
      const errorMsg = String(e?.message || e);

      if (errorMsg.includes('sharp') || errorMsg.includes('canvas') || errorMsg.includes('Could not load')) {
        const { isSharpAvailable } = require('../../lib/shared/checkSharp');

        let helpMsg = 'Không thể export PDF: thiếu module sharp hoặc canvas.\n\n';
        if (process.platform === 'win32') {
          helpMsg += 'Trên Windows:\n' +
            '1. App sẽ tự động cài sharp khi khởi động lần đầu\n' +
            '2. Nếu vẫn lỗi, restart app và thử lại\n' +
            '3. Hoặc cài thủ công: mở Command Prompt tại thư mục app, chạy:\n' +
            '   npm install --force sharp\n\n';
        } else {
          helpMsg += 'Cài thủ công: npm install --force sharp\n\n';
        }

        helpMsg += 'Sharp available: ' + (isSharpAvailable() ? 'Yes' : 'No') + '\n';
        helpMsg += 'Platform: ' + process.platform + '\n';
        helpMsg += 'Lỗi chi tiết: ' + errorMsg;

        return { ok: false, error: helpMsg };
      }

      return { ok: false, error: errorMsg };
    }
  });
}

module.exports = { registerPdfIpc };
