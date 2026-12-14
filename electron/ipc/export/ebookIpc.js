'use strict';

const fs = require('fs');
const path = require('path');
const { ipcMain, dialog } = require('electron');
const { formatFolderName } = require('../../lib/shared/mangaUtils');
const { ensureSafeDirSync } = require('../ipcGuards');
const {
  removeHandlerSafe,
  resolveLiveWindow,
  showOpenDialogSafe,
  createWindowProgressSender,
  clampMaxMb,
  clampMaxBytes,
  diagnoseInvalidMangaDir,
} = require('./helpers');

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_CONVERT_FORMATS = new Set(['epub', 'pdf', 'cbz', 'mobi', 'azw3']);
const ALLOWED_PACK_FORMATS = new Set(['cbz', 'pdf', 'epub', 'mobi']);
const DARWIN_SYSTEM_SYMLINK_PARENTS = new Set(['/var', '/tmp', '/etc']);
const MAX_PATH_LENGTH = 4096;
const MAX_BATCH_INPUTS = 500;
const MAX_PACK_CHAPTERS = 10000;

function isSafeAbsPath(raw) {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_PATH_LENGTH) return false;
  return path.isAbsolute(trimmed);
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

function isSafeFilesystemInput(raw, expectedType) {
  if (!isSafeAbsPath(raw)) return false;
  const resolved = path.resolve(raw.trim());
  if (hasUnsafeParentDir(resolved)) return false;
  try {
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink()) return false;
    return expectedType === 'directory' ? st.isDirectory() : st.isFile();
  } catch (err) {
    return Boolean(err && err.code === 'ENOENT');
  }
}

function isSafeRegularBookFile(targetDir, entry) {
  if (!entry || typeof entry.name !== 'string') return false;
  if (!entry.isFile() || entry.isSymbolicLink()) return false;
  try {
    const st = fs.lstatSync(path.join(targetDir, entry.name));
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function sanitizePlainObject(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const clean = {};
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    clean[key] = raw[key];
  }
  return clean;
}

function registerEbookIpc(ipc_context) {
  let activeEbookAbortController = null;

  removeHandlerSafe(ipcMain, 'ebook:selectFiles');
  ipcMain.handle('ebook:selectFiles', async () => {
    const mainWindow = resolveLiveWindow(ipc_context.getMainWindow);
    const { canceled, filePaths } = await showOpenDialogSafe(dialog, mainWindow, {
      properties: ['openFile', 'multiSelections'],
      filters: [
        {
          name: 'Comic & Ebook Files',
          extensions: ['cbz', 'zip', 'pdf', 'epub', 'mobi', 'azw', 'azw3'],
        },
      ],
    });
    return canceled ? [] : (filePaths || []);
  });

  removeHandlerSafe(ipcMain, 'ebook:getKindleGenStatus');
  ipcMain.handle('ebook:getKindleGenStatus', async () => {
    const { getKindleCompilerStatus, repairKindleCompilerIfZip } = require('../../lib/export/tools/kindleGenManager');
    await repairKindleCompilerIfZip();
    return getKindleCompilerStatus();
  });

  removeHandlerSafe(ipcMain, 'ebook:downloadKindleGen');
  ipcMain.handle('ebook:downloadKindleGen', async () => {
    const { downloadKindleCompiler } = require('../../lib/export/tools/kindleGenManager');
    const sendProgress = createWindowProgressSender(ipc_context, 'ebook:toolProgress');
    return await downloadKindleCompiler(sendProgress);
  });

  removeHandlerSafe(ipcMain, 'ebook:importKindleGen');
  ipcMain.handle('ebook:importKindleGen', async (_event, payload) => {
    let filePath = typeof payload === 'string' ? payload : payload?.filePath;
    if (filePath !== undefined && filePath !== null && filePath !== '') {
      if (!isSafeFilesystemInput(filePath, 'file')) {
        return { ok: false, error: 'Đường dẫn file không hợp lệ.' };
      }
      filePath = filePath.trim();
    } else {
      const isWin = process.platform === 'win32';
      const mainWindow = resolveLiveWindow(ipc_context.getMainWindow);
      const { canceled, filePaths } = await showOpenDialogSafe(dialog, mainWindow, {
        properties: ['openFile'],
        title: 'Chọn file KindleGen hoặc Calibre',
        filters: isWin
          ? [
              { name: 'Công cụ biên dịch hoặc file nén (*.exe, *.zip)', extensions: ['exe', 'zip'] },
              { name: 'Tất cả file (*.*)', extensions: ['*'] },
            ]
          : [
              { name: 'Tất cả file (*.*)', extensions: ['*'] },
            ],
      });
      if (canceled || !filePaths?.length) {
        return { ok: false, canceled: true };
      }
      if (!isSafeFilesystemInput(filePaths[0], 'file')) {
        return { ok: false, error: 'Đường dẫn file không hợp lệ.' };
      }
      filePath = filePaths[0].trim();
    }
    const { importKindleCompiler } = require('../../lib/export/tools/kindleGenManager');
    return await importKindleCompiler(filePath);
  });

  removeHandlerSafe(ipcMain, 'ebook:convertBook');
  ipcMain.handle('ebook:convertBook', async (_event, payload) => {
    const safePayload = payload && typeof payload === 'object' ? payload : {};
    if (!isSafeFilesystemInput(safePayload.inputPath, 'file')) {
      return { ok: false, error: 'Đường dẫn file nguồn không hợp lệ.' };
    }
    const targetFmt = String(safePayload.targetFormat || '').trim().toLowerCase();
    if (!ALLOWED_CONVERT_FORMATS.has(targetFmt)) {
      return { ok: false, error: 'Định dạng đích không được hỗ trợ.' };
    }
    let cleanOutputDir = safePayload.outputDir;
    if (cleanOutputDir !== undefined && cleanOutputDir !== null && cleanOutputDir !== '') {
      if (!isSafeFilesystemInput(cleanOutputDir, 'directory')) {
        return { ok: false, error: 'Thư mục đầu ra không hợp lệ.' };
      }
      cleanOutputDir = cleanOutputDir.trim();
    }

    activeEbookAbortController = new AbortController();
    const { convertSingleBook } = require('../../lib/export/converter/formatConverter');
    const onProgress = createWindowProgressSender(ipc_context, 'ebook:convertProgress');
    try {
      return await convertSingleBook({
        inputPath: safePayload.inputPath.trim(),
        targetFormat: targetFmt,
        outputDir: cleanOutputDir,
        options: sanitizePlainObject(safePayload.options),
        onProgress,
        signal: activeEbookAbortController.signal,
      });
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    } finally {
      activeEbookAbortController = null;
    }
  });

  removeHandlerSafe(ipcMain, 'ebook:batchConvert');
  ipcMain.handle('ebook:batchConvert', async (_event, payload) => {
    const safePayload = payload && typeof payload === 'object' ? payload : {};
    const inPlace = Boolean(safePayload.inPlace);
    const targetFmt = String(safePayload.targetFormat || '').trim().toLowerCase();
    if (!ALLOWED_CONVERT_FORMATS.has(targetFmt)) {
      return { ok: false, error: 'Định dạng đích không được hỗ trợ.' };
    }

    const rawInputs = Array.isArray(safePayload.inputPaths) ? safePayload.inputPaths : [];
    if (rawInputs.length === 0) {
      return { ok: false, error: 'Chưa chọn file nào để chuyển đổi.' };
    }
    if (rawInputs.length > MAX_BATCH_INPUTS) {
      return { ok: false, error: 'Số lượng file chuyển đổi vượt quá giới hạn.' };
    }
    const cleanInputs = [];
    for (const p of rawInputs) {
      if (!isSafeFilesystemInput(p, 'file')) {
        return { ok: false, error: 'Danh sách chứa đường dẫn file không hợp lệ.' };
      }
      cleanInputs.push(p.trim());
    }

    let effectiveOutputDir = '';
    if (!inPlace) {
      if (!isSafeFilesystemInput(safePayload.outputDir, 'directory')) {
        return { ok: false, error: 'Thư mục đầu ra không hợp lệ.' };
      }
      effectiveOutputDir = safePayload.outputDir.trim();
      const { validateDirectory } = require('../../lib/utils/pathValidator');
      const valRes = validateDirectory(effectiveOutputDir);
      if (!valRes.ok && !valRes.canCreate) {
        return { ok: false, error: valRes.error || 'Thư mục đầu ra không tồn tại hoặc ổ đĩa chưa kết nối.' };
      }
    }

    activeEbookAbortController = new AbortController();
    const { batchConvertBooks } = require('../../lib/export/converter/formatConverter');
    const onItemProgress = createWindowProgressSender(ipc_context, 'ebook:batchProgress');
    try {
      const results = await batchConvertBooks({
        inputPaths: cleanInputs,
        targetFormat: targetFmt,
        outputDir: inPlace ? '' : effectiveOutputDir,
        inPlace,
        options: sanitizePlainObject(safePayload.options),
        onItemProgress,
        signal: activeEbookAbortController.signal,
      });
      return { ok: true, results };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    } finally {
      activeEbookAbortController = null;
    }
  });

  removeHandlerSafe(ipcMain, 'ebook:cancel');
  ipcMain.handle('ebook:cancel', async () => {
    if (activeEbookAbortController) {
      activeEbookAbortController.abort();
      activeEbookAbortController = null;
    }
    return { ok: true };
  });

  removeHandlerSafe(ipcMain, 'ebook:scanMangaDir');
  ipcMain.handle('ebook:scanMangaDir', async (_event, payload) => {
    const rawDir = typeof payload === 'string' ? payload : (payload?.dir || payload?.path || '');
    if (!isSafeAbsPath(rawDir)) {
      return { ok: false, error: 'Đường dẫn thư mục không hợp lệ.', chapters: [] };
    }
    const targetDir = rawDir.trim();
    if (hasUnsafeParentDir(targetDir)) {
      return { ok: false, error: 'Đường dẫn không phải là thư mục hợp lệ.', chapters: [] };
    }
    let st;
    try {
      st = fs.lstatSync(targetDir);
    } catch {
      return { ok: false, error: 'Thư mục không tồn tại.', chapters: [] };
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { ok: false, error: 'Đường dẫn không phải là thư mục hợp lệ.', chapters: [] };
    }

    try {
      const { loadOfflineMangaFromAbsolutePath } = require('../../lib/reader/loaders/loadOfflineMangaFromDisk');
      const loaded = loadOfflineMangaFromAbsolutePath(targetDir);
      if (loaded?.ok && Array.isArray(loaded.chapters) && loaded.chapters.length > 0) {
        const resolvedRoot =
          typeof loaded.manga?.offlineMangaDirAbsolute === 'string' && loaded.manga.offlineMangaDirAbsolute.trim()
            ? loaded.manga.offlineMangaDirAbsolute.trim()
            : targetDir;
        const mappedChapters = loaded.chapters.map((c) => ({
          title: String(c.title || c.folderBasename || '').trim(),
          folderBasename: String(c.folderBasename || '').trim(),
          url: c.url,
          path:
            c.folderBasename && c.folderBasename !== '.'
              ? path.join(resolvedRoot, c.folderBasename)
              : resolvedRoot,
        }));
        return {
          ok: true,
          manga: loaded.manga || { title: path.basename(targetDir), offlineMangaDirAbsolute: targetDir },
          chapters: mappedChapters,
        };
      }

      const COMIC_EXTS = new Set(['.cbz', '.zip', '.pdf', '.epub', '.mobi', '.cbr', '.rar', '.7z']);
      const entries = fs.readdirSync(targetDir, { withFileTypes: true });
      const bookFiles = entries
        .filter((e) => isSafeRegularBookFile(targetDir, e) && COMIC_EXTS.has(path.extname(e.name).toLowerCase()))
        .map((e) => ({
          title: path.basename(e.name, path.extname(e.name)),
          folderBasename: e.name,
          path: path.join(targetDir, e.name),
          isSingleFile: true,
        }));

      if (bookFiles.length > 0) {
        bookFiles.sort((a, b) =>
          a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: 'base' })
        );
        return {
          ok: true,
          manga: { title: path.basename(targetDir), offlineMangaDirAbsolute: targetDir },
          chapters: bookFiles,
        };
      }

      return {
        ok: false,
        error: diagnoseInvalidMangaDir(targetDir, loaded?.error),
        chapters: [],
      };
    } catch (err) {
      return { ok: false, error: String(err?.message || err), chapters: [] };
    }
  });

  removeHandlerSafe(ipcMain, 'ebook:packManga');
  ipcMain.handle('ebook:packManga', async (_event, payload) => {
    const { sourceDir, chapters, targetFormat, outputDir, outputBaseName, options } = payload || {};
    const sendProgress = createWindowProgressSender(ipc_context, 'ebook:packProgress');

    const targetFmt = String(targetFormat || 'cbz').trim().toLowerCase();
    if (!ALLOWED_PACK_FORMATS.has(targetFmt)) {
      return { ok: false, error: `Định dạng không hỗ trợ: ${targetFmt}` };
    }

    const normalizedChapters = Array.isArray(chapters) ? chapters : [];
    if (!normalizedChapters.length) {
      return { ok: false, error: 'Chưa chọn chương nào để đóng gói.' };
    }
    if (normalizedChapters.length > MAX_PACK_CHAPTERS) {
      return { ok: false, error: 'Số lượng chương vượt quá giới hạn đóng gói.' };
    }

    let cleanSourceDir = '';
    if (sourceDir !== undefined && sourceDir !== null && sourceDir !== '') {
      if (!isSafeFilesystemInput(sourceDir, 'directory')) {
        return { ok: false, error: 'Thư mục nguồn không hợp lệ.' };
      }
      cleanSourceDir = sourceDir.trim();
    }

    const rawOutDir = outputDir || cleanSourceDir;
    if (!isSafeFilesystemInput(rawOutDir, 'directory')) {
      return { ok: false, error: 'Thư mục đích không hợp lệ.' };
    }
    const effectiveOutputDir = rawOutDir.trim();

    const { validateDirectory } = require('../../lib/utils/pathValidator');
    const valRes = validateDirectory(effectiveOutputDir);
    if (!valRes.ok && !valRes.canCreate) {
      return { ok: false, error: valRes.error || 'Thư mục đầu ra không tồn tại hoặc ổ đĩa chưa kết nối.' };
    }
    try {
      ensureSafeDirSync(effectiveOutputDir, 'Thư mục đích không hợp lệ.');
    } catch (dirErr) {
      return { ok: false, error: dirErr.message };
    }

    const safeOptions = sanitizePlainObject(options);
    const effectiveMangaTitle =
      String(outputBaseName || '').trim() || (cleanSourceDir ? path.basename(cleanSourceDir) : 'Manga');
    const safeTitle = formatFolderName(effectiveMangaTitle) || 'manga';

    const { sortChaptersForExport } = require('../../lib/shared/mangaUtils');
    const { prepareChaptersForPackaging } = require('../../lib/export/mangaPackHelper');
    const sortedChapters = sortChaptersForExport(normalizedChapters);

    let packWorkRoot = null;
    try {
      const prepRes = await prepareChaptersForPackaging({
        chapters: sortedChapters,
        sourceDir: cleanSourceDir,
        onProgress: (p) => sendProgress(p),
      });
      packWorkRoot = prepRes.tempRoot;
      const { preparedChapters, allImages, effectiveMangaDir } = prepRes;

      if (!allImages.length) {
        return { ok: false, error: 'Không tìm thấy hình ảnh nào trong các chương đã chọn.' };
      }

      if (targetFmt === 'cbz') {
        const { exportChaptersToCbz } = require('../../lib/export/exportCbz');
        const mode = safeOptions.packMode === 'sizeSplit' ? 'sizeSplit' : 'singleVolume';
        const maxBytes = clampMaxBytes(safeOptions.maxMbPerFile, 200);
        const outputFile = path.join(effectiveOutputDir, `${safeTitle}.cbz`);

        const resultFiles = await exportChaptersToCbz({
          mode,
          baseSaveDir: effectiveMangaDir ? path.dirname(effectiveMangaDir) : effectiveOutputDir,
          mangaTitle: effectiveMangaTitle,
          chapters: preparedChapters.map((c) => ({
            title: c.title,
            folderBasename: c.folderBasename,
          })),
          outputDir: effectiveOutputDir,
          outputFile: mode === 'singleVolume' ? outputFile : undefined,
          maxBytes,
          chapterFolderFormat: ipc_context?.getChapterFolderSettings
            ? ipc_context.getChapterFolderSettings()
            : undefined,
          rotateDoublePage: Boolean(safeOptions.rotateDoublePage),
          absoluteMangaDir: effectiveMangaDir,
          onProgress: (p) =>
            sendProgress({
              ...p,
              message: `Đang đóng gói CBZ: ${p.label || ''} (${p.done}/${p.total})`,
            }),
        });
        return {
          ok: true,
          files: resultFiles,
          message: `Đóng gói thành công ${resultFiles.length} file CBZ.`,
        };
      }

      if (targetFmt === 'pdf') {
        const { exportChaptersToPdf } = require('../../lib/export/exportPdf');
        const mode =
          safeOptions.packMode === 'sizeSplit'
            ? 'sizeSplit'
            : safeOptions.packMode === 'chapterSplit'
            ? 'chapterSplit'
            : 'singleVolume';
        const maxBytes = clampMaxBytes(safeOptions.maxMbPerFile, 200);
        const outputFile = path.join(effectiveOutputDir, `${safeTitle}.pdf`);

        const resultFiles = await exportChaptersToPdf({
          mode,
          baseSaveDir: effectiveMangaDir ? path.dirname(effectiveMangaDir) : effectiveOutputDir,
          mangaTitle: effectiveMangaTitle,
          chapters: preparedChapters.map((c) => ({
            title: c.title,
            folderBasename: c.folderBasename,
          })),
          outputDir: effectiveOutputDir,
          outputFile: mode === 'singleVolume' ? outputFile : undefined,
          maxBytes,
          chapterFolderFormat: ipc_context?.getChapterFolderSettings
            ? ipc_context.getChapterFolderSettings()
            : undefined,
          rotateDoublePage: Boolean(safeOptions.rotateDoublePage),
          pdfSeamless: Boolean(safeOptions.pdfSeamless),
          absoluteMangaDir: effectiveMangaDir,
          onProgress: (p) =>
            sendProgress({
              ...p,
              message: `Đang xuất PDF: ${p.label || ''} (${p.done}/${p.total})`,
            }),
        });
        return {
          ok: true,
          files: resultFiles,
          message: `Đóng gói thành công ${resultFiles.length} file PDF.`,
        };
      }

      if (targetFmt === 'epub') {
        const { exportEpubCore } = require('../../lib/export/epub/exportEpubCore');
        const { processRotateDoublePage } = require('../../lib/export/image/rotateDoublePage');

        const rotateDoublePage = Boolean(safeOptions.rotateDoublePage);
        const { processedItems, tempDir } = await processRotateDoublePage(
          allImages.map((img) => ({ full: img.path, path: img.path, title: img.title })),
          rotateDoublePage,
          1.2,
          (p) => sendProgress({ ...p, message: `Đang xử lý xoay trang đôi EPUB (${p.done}/${p.total})...` })
        );

        try {
          const packMode = safeOptions.packMode === 'sizeSplit' ? 'sizeSplit' : 'singleVolume';
          const res = await exportEpubCore({
            images: processedItems.map((img) => ({ path: img.path || img.full, title: img.title })),
            mangaTitle: effectiveMangaTitle,
            outputDir: effectiveOutputDir,
            packMode,
            maxMbPerFile: clampMaxMb(safeOptions.maxMbPerFile, 200),
            metadata: { author: typeof safeOptions.author === 'string' ? safeOptions.author : '' },
            onProgress: (p) => sendProgress({ ...p, message: 'Đang tạo EPUB...' }),
          });
          if (res.ok) {
            return {
              ok: true,
              files: res.outputFiles,
              message: `Đóng gói thành công ${res.outputFiles.length} file EPUB.`,
            };
          }
          return res;
        } finally {
          if (tempDir) {
            try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
          }
        }
      }

      if (targetFmt === 'mobi') {
        const { exportMobiCore } = require('../../lib/export/mobi/exportMobiCore');
        const { processRotateDoublePage } = require('../../lib/export/image/rotateDoublePage');

        const rotateDoublePage = Boolean(safeOptions.rotateDoublePage);
        const { processedItems, tempDir } = await processRotateDoublePage(
          allImages.map((img) => ({ full: img.path, path: img.path, title: img.title })),
          rotateDoublePage,
          1.2,
          (p) => sendProgress({ ...p, message: `Đang xử lý xoay trang đôi MOBI (${p.done}/${p.total})...` })
        );

        try {
          const packMode = safeOptions.packMode === 'sizeSplit' ? 'sizeSplit' : 'singleVolume';
          const res = await exportMobiCore({
            images: processedItems.map((img) => ({ path: img.path || img.full, title: img.title })),
            mangaTitle: effectiveMangaTitle,
            outputDir: effectiveOutputDir,
            packMode,
            maxMbPerFile: clampMaxMb(safeOptions.maxMbPerFile, 200),
            onProgress: (p) => sendProgress(p),
          });
          if (res.ok) {
            return {
              ok: true,
              files: res.outputFiles,
              message: `Đóng gói thành công ${res.outputFiles.length} file MOBI.`,
            };
          }
          return res;
        } finally {
          if (tempDir) {
            try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
          }
        }
      }

      return { ok: false, error: `Định dạng không hỗ trợ: ${targetFmt}` };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    } finally {
      if (packWorkRoot) {
        try { fs.rmSync(packWorkRoot, { recursive: true, force: true }); } catch {}
      }
    }
  });
}

module.exports = { registerEbookIpc };
