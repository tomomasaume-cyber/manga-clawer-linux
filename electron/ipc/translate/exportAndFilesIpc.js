'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { ipcMain, dialog, shell } = require('electron');
const logger = require('../../lib/shared/logger');
const { ensureSafeDirSync } = require('../ipcGuards');
const {
  removeHandlerSafe,
  resolveLiveWindow,
  showSaveDialogSafe,
  bufferToImageDataUrl,
} = require('./helpers');

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.avif']);
const SAFE_RASTER_DATA_URL_RE = /^data:image\/(png|jpe?g|webp|gif|bmp|avif|tiff?);base64,([A-Za-z0-9+/=\s]+)$/i;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_PATH_LENGTH = 4096;
const MAX_EXPORT_IMAGE_BYTES = 50 * 1024 * 1024;
const MAX_EXPORT_PAGES = 1000;
const MAX_SCAN_DEPTH = 16;
const MAX_SCAN_FILES = 20000;
const DARWIN_SYSTEM_SYMLINK_PARENTS = new Set(['/var', '/tmp', '/etc']);

function isSafeAbsPath(raw) {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_PATH_LENGTH) return false;
  return path.isAbsolute(trimmed);
}

function isSymlinkOnDisk(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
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

function assertNotSymlinkPath(targetPath, label) {
  if (isSymlinkOnDisk(targetPath) || hasUnsafeParentDir(targetPath)) {
    throw new Error(`${label} không được phép là symlink.`);
  }
}

function writeBufferAtomicSync(targetPath, buffer) {
  assertNotSymlinkPath(targetPath, 'File đích');
  ensureSafeDirSync(path.dirname(targetPath), 'Thư mục lưu ảnh không hợp lệ hoặc là symlink.');
  const tmpPath = `${targetPath}.part-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, buffer, { flag: 'wx', mode: 0o600 });
    assertNotSymlinkPath(targetPath, 'File đích');
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

function isSafeRegularImageEntry(parentDir, entry) {
  if (!entry || typeof entry.name !== 'string') return false;
  if (!entry.isFile() || entry.isSymbolicLink() || entry.name.startsWith('.')) return false;
  if (!IMAGE_EXTS.has(path.extname(entry.name).toLowerCase())) return false;
  try {
    const st = fs.lstatSync(path.join(parentDir, entry.name));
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

function decodeSafeImageDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string' || CONTROL_CHAR_RE.test(dataUrl)) {
    throw new Error('Dữ liệu ảnh không hợp lệ.');
  }
  const m = SAFE_RASTER_DATA_URL_RE.exec(dataUrl.trim());
  if (!m) {
    throw new Error('Định dạng data URL ảnh không được hỗ trợ.');
  }
  const b64 = m[2].replace(/\s+/g, '');
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length) {
    throw new Error('Dữ liệu ảnh rỗng.');
  }
  if (buf.length > MAX_EXPORT_IMAGE_BYTES) {
    throw new Error('Kích thước ảnh xuất vượt quá giới hạn.');
  }
  return buf;
}

function sanitizeFilenameStem(raw, fallback = 'Translated_Chapter') {
  if (typeof raw !== 'string') return fallback;
  let cleaned = raw
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\.\.+/g, '_')
    .trim()
    .slice(0, 120);
  if (!cleaned || WINDOWS_RESERVED_NAME_RE.test(cleaned)) {
    return fallback;
  }
  return cleaned;
}

function readRegularImageFile(imagePath) {
  if (!isSafeAbsPath(imagePath)) {
    throw new Error('Đường dẫn ảnh không hợp lệ.');
  }
  const abs = imagePath.trim();
  if (hasUnsafeParentDir(abs)) {
    throw new Error('Đường dẫn ảnh không hợp lệ.');
  }
  let st;
  try {
    st = fs.lstatSync(abs);
  } catch {
    throw new Error(`File không tồn tại: ${abs}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('Đường dẫn ảnh không phải là file hợp lệ.');
  }
  if (st.size > MAX_EXPORT_IMAGE_BYTES) {
    throw new Error('Kích thước file ảnh vượt quá giới hạn.');
  }
  return fs.readFileSync(abs);
}

function validateOutputTargetPath(targetPath) {
  if (!isSafeAbsPath(targetPath)) {
    throw new Error('Đường dẫn lưu không hợp lệ.');
  }
  const abs = targetPath.trim();
  const parentDir = path.dirname(abs);
  assertNotSymlinkPath(parentDir, 'Thư mục lưu');
  if (isSymlinkOnDisk(abs)) {
    throw new Error('File đích không được phép là symlink.');
  }
  try {
    const existing = fs.lstatSync(abs);
    if (!existing.isFile()) {
      throw new Error('Đường dẫn lưu đang là thư mục.');
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') throw err;
  }
  return abs;
}

function registerExportAndFilesIpc(runtime) {
  const { getModelManager, getMainWindow } = runtime;

  // --- Export Single Edited Page with Layers ---
  removeHandlerSafe(ipcMain, 'translate:exportEditedPage');
  ipcMain.handle('translate:exportEditedPage', async (_event, payload) => {
    try {
      const { imagePath, layers, renderedDataUrl, options } =
        payload && typeof payload === 'object' ? payload : {};
      const safeOptions = sanitizePlainObject(options);

      if (imagePath !== undefined && imagePath !== null && imagePath !== '' && !isSafeAbsPath(imagePath)) {
        throw new Error('Đường dẫn ảnh gốc không hợp lệ.');
      }
      const cleanImagePath = typeof imagePath === 'string' && imagePath.trim() ? imagePath.trim() : '';

      const origExt = cleanImagePath ? path.extname(cleanImagePath) : '.png';
      const ext = origExt.toLowerCase() === '.png' ? '.png' : origExt.toLowerCase() === '.webp' ? '.webp' : '.jpg';
      const basename = path.basename(cleanImagePath || 'image', path.extname(cleanImagePath || '')) + '_translated' + ext;

      let savePath = safeOptions.savePath;
      if (savePath !== undefined && savePath !== null && savePath !== '') {
        savePath = validateOutputTargetPath(savePath);
      } else {
        const rawSaveDir = safeOptions.outputDir || (cleanImagePath ? path.join(path.dirname(cleanImagePath), '_translated') : null);
        if (!rawSaveDir) throw new Error('Không xác định được thư mục lưu ảnh');
        if (!isSafeAbsPath(rawSaveDir)) throw new Error('Thư mục lưu ảnh không hợp lệ');
        assertNotSymlinkPath(rawSaveDir.trim(), 'Thư mục lưu ảnh');
        savePath = validateOutputTargetPath(path.join(rawSaveDir.trim(), basename));
      }

      const targetDir = path.dirname(savePath);
      ensureSafeDirSync(targetDir, 'Thư mục lưu ảnh không hợp lệ hoặc là symlink.');
      assertNotSymlinkPath(savePath, 'File đích');

      if (renderedDataUrl) {
        const finalBuffer = decodeSafeImageDataUrl(renderedDataUrl);
        writeBufferAtomicSync(savePath, finalBuffer);

        return {
          success: true,
          savePath,
          savedBytes: finalBuffer.length,
          dataUrl: renderedDataUrl,
        };
      }

      const TypesettingStep = require('../../lib/translate/pipeline/TypesettingStep');
      if (!cleanImagePath) throw new Error(`File không tồn tại: ${imagePath}`);

      const origBuffer = readRegularImageFile(cleanImagePath);
      const format = ext === '.png' ? 'png' : ext === '.webp' ? 'webp' : 'jpeg';

      const step = new TypesettingStep();
      const finalBuffer = await step.typeset(origBuffer, Array.isArray(layers) ? layers : [], {
        ...safeOptions,
        format,
        quality: safeOptions.quality || 92,
        fillBackground: safeOptions.fillBackground === true,
      });

      writeBufferAtomicSync(savePath, finalBuffer);

      const dataUrl = finalBuffer.length < 4 * 1024 * 1024 ? bufferToImageDataUrl(finalBuffer) : null;

      return {
        success: true,
        savePath,
        savedBytes: finalBuffer.length,
        dataUrl,
      };
    } catch (err) {
      const msg = String(err?.message || err);
      logger.error('[translate:exportEditedPage] Lỗi:', msg);
      return {
        success: false,
        error: msg,
      };
    }
  });

  // --- Export Entire Edited Chapter with Layers ---
  removeHandlerSafe(ipcMain, 'translate:exportEditedChapter');
  ipcMain.handle('translate:exportEditedChapter', async (_event, payload) => {
    try {
      const { pages, outputDir, options } = payload && typeof payload === 'object' ? payload : {};
      const TypesettingStep = require('../../lib/translate/pipeline/TypesettingStep');
      if (!Array.isArray(pages) || pages.length === 0) throw new Error('Không có trang nào để xuất');
      if (pages.length > MAX_EXPORT_PAGES) throw new Error('Số lượng trang vượt quá giới hạn.');

      let saveDir = null;
      if (outputDir !== undefined && outputDir !== null && outputDir !== '') {
        if (!isSafeAbsPath(outputDir)) throw new Error('Thư mục lưu không hợp lệ.');
        saveDir = outputDir.trim();
        assertNotSymlinkPath(saveDir, 'Thư mục lưu');
      }
      const safeOptions = sanitizePlainObject(options);

      let step = null;
      const savedPaths = [];
      const errors = [];

      for (let i = 0; i < pages.length; i++) {
        const page = pages[i];
        if (!page || typeof page !== 'object' || !page.imagePath || !isSafeAbsPath(page.imagePath)) {
          savedPaths.push('');
          continue;
        }
        const cleanPagePath = page.imagePath.trim();
        if (
          !page.renderedDataUrl &&
          (!fs.existsSync(cleanPagePath) || isSymlinkOnDisk(cleanPagePath) || hasUnsafeParentDir(cleanPagePath))
        ) {
          savedPaths.push('');
          continue;
        }
        try {
          const origExt = path.extname(cleanPagePath) || '.jpg';
          const ext = origExt.toLowerCase() === '.png' ? '.png' : origExt.toLowerCase() === '.webp' ? '.webp' : '.jpg';
          const basename = path.basename(cleanPagePath, path.extname(cleanPagePath)) + '_translated' + ext;
          const rawSavePath = page.savedPath || path.join(saveDir || path.join(path.dirname(cleanPagePath), '_translated'), basename);
          const savePath = validateOutputTargetPath(rawSavePath);
          ensureSafeDirSync(path.dirname(savePath), 'Thư mục lưu không hợp lệ hoặc là symlink.');
          assertNotSymlinkPath(savePath, 'File đích');

          if (page.renderedDataUrl) {
            const finalBuffer = decodeSafeImageDataUrl(page.renderedDataUrl);
            writeBufferAtomicSync(savePath, finalBuffer);
            savedPaths.push(savePath);
          } else {
            if (!step) step = new TypesettingStep();
            const origBuffer = readRegularImageFile(cleanPagePath);
            const format = ext === '.png' ? 'png' : ext === '.webp' ? 'webp' : 'jpeg';
            const finalBuffer = await step.typeset(origBuffer, Array.isArray(page.layers) ? page.layers : [], {
              ...safeOptions,
              format,
              quality: safeOptions.quality || 92,
              fillBackground: safeOptions.fillBackground === true,
            });
            writeBufferAtomicSync(savePath, finalBuffer);
            savedPaths.push(savePath);
          }
        } catch (pageErr) {
          const pageMsg = String(pageErr?.message || pageErr);
          logger.error(`[exportEditedChapter] Lỗi tại trang ${i + 1}: ${pageMsg}`);
          errors.push({ pageIndex: i, error: pageMsg });
          savedPaths.push(typeof page.savedPath === 'string' ? page.savedPath : '');
        }
      }

      return {
        success: true,
        outputDir: saveDir,
        savedPaths,
        total: savedPaths.filter(Boolean).length,
        errors: errors.length > 0 ? errors : undefined,
      };
    } catch (err) {
      const msg = String(err?.message || err);
      logger.error('[translate:exportEditedChapter] Lỗi:', msg);
      return {
        success: false,
        error: msg,
        savedPaths: [],
        total: 0,
      };
    }
  });

  // --- CBZ Export ---
  removeHandlerSafe(ipcMain, 'translate:exportCbz');
  ipcMain.handle('translate:exportCbz', async (_event, payload) => {
    const { imagePaths, outputFile, title } = payload && typeof payload === 'object' ? payload : {};
    if (!Array.isArray(imagePaths) || imagePaths.length === 0) {
      return { success: false, error: 'Không có ảnh nào để xuất CBZ.' };
    }
    if (imagePaths.length > MAX_EXPORT_PAGES) {
      return { success: false, error: 'Số lượng ảnh vượt quá giới hạn xuất CBZ.' };
    }

    const archiver = require('archiver');
    const { finished } = require('stream/promises');

    let targetFile = outputFile;
    if (targetFile !== undefined && targetFile !== null && targetFile !== '') {
      try {
        targetFile = validateOutputTargetPath(targetFile);
      } catch (err) {
        return { success: false, error: String(err?.message || err) };
      }
    } else {
      const safeStem = sanitizeFilenameStem(title, 'Translated_Chapter');
      const defaultName = `${safeStem}.cbz`;
      const win = resolveLiveWindow(getMainWindow);
      const { canceled, filePath } = await showSaveDialogSafe(dialog, win, {
        title: 'Lưu file CBZ bản dịch',
        defaultPath: defaultName,
        filters: [{ name: 'Comic Book Archive', extensions: ['cbz'] }],
      });
      if (canceled || !filePath) return { canceled: true };
      try {
        targetFile = validateOutputTargetPath(filePath);
      } catch (err) {
        return { success: false, error: String(err?.message || err) };
      }
    }

    const validFiles = [];
    for (let i = 0; i < imagePaths.length; i++) {
      const p = imagePaths[i];
      if (!isSafeAbsPath(p)) continue;
      const abs = p.trim();
      const ext = path.extname(abs).toLowerCase();
      if (!IMAGE_EXTS.has(ext) || hasUnsafeParentDir(abs)) continue;
      try {
        const st = fs.lstatSync(abs);
        if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_EXPORT_IMAGE_BYTES) continue;
      } catch {
        continue;
      }
      validFiles.push({
        abs,
        entryName: `page_${String(validFiles.length + 1).padStart(4, '0')}${ext}`,
      });
    }

    if (validFiles.length === 0) {
      return { success: false, error: 'Không có file ảnh hợp lệ để xuất CBZ.' };
    }

    const parentDir = path.dirname(targetFile);
    try {
      ensureSafeDirSync(parentDir, 'Thư mục lưu CBZ không hợp lệ hoặc là symlink.');
      assertNotSymlinkPath(targetFile, 'File đích');
    } catch (dirErr) {
      return { success: false, error: String(dirErr?.message || dirErr) };
    }

    const tmpOutPath = `${targetFile}.part-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    const output = fs.createWriteStream(tmpOutPath);
    const archive = archiver('zip', { zlib: { level: 9 } });

    try {
      output.on('error', (err) => {
        try { archive.abort(); } catch {}
        try { output.destroy(); } catch {}
      });
      archive.on('error', (err) => {
        output.destroy(err);
      });
      archive.pipe(output);

      for (const item of validFiles) {
        archive.file(item.abs, { name: item.entryName });
      }

      await archive.finalize();
      await finished(output);
      assertNotSymlinkPath(targetFile, 'File đích');
      fs.renameSync(tmpOutPath, targetFile);

      return { success: true, filePath: targetFile };
    } catch (err) {
      try { archive.abort(); } catch {}
      try { output.destroy(); } catch {}
      try {
        if (fs.existsSync(tmpOutPath)) fs.unlinkSync(tmpOutPath);
      } catch {}
      const msg = String(err?.message || err);
      logger.error('[translate:exportCbz] Lỗi:', msg);
      return { success: false, error: msg };
    }
  });

  // --- Open Folder / File ---
  removeHandlerSafe(ipcMain, 'translate:openFolder');
  ipcMain.handle('translate:openFolder', async (_event, payload) => {
    const rawTarget = typeof payload === 'string' ? payload : payload?.folderPath || payload?.filePath;
    if (!isSafeAbsPath(rawTarget)) {
      return { success: false, error: 'Đường dẫn không hợp lệ.' };
    }
    const targetPath = rawTarget.trim();
    if (hasUnsafeParentDir(targetPath)) {
      return { success: false, error: 'Không hỗ trợ mở symlink.' };
    }
    try {
      const stat = fs.lstatSync(targetPath);
      if (stat.isSymbolicLink()) {
        return { success: false, error: 'Không hỗ trợ mở symlink.' };
      }
      if (stat.isFile()) {
        shell.showItemInFolder(targetPath);
        return { success: true };
      }
      if (stat.isDirectory()) {
        const openErr = await shell.openPath(targetPath);
        if (openErr) {
          return { success: false, error: openErr };
        }
        return { success: true };
      }
      return { success: false, error: 'Đường dẫn không hợp lệ.' };
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { success: false, error: 'Đường dẫn không tồn tại.' };
      }
      return { success: false, error: String(err?.message || err) };
    }
  });

  // --- Disk usage & Clear cache ---
  removeHandlerSafe(ipcMain, 'translate:getDiskUsage');
  ipcMain.handle('translate:getDiskUsage', () => {
    const mm = getModelManager();
    const { TranslateCache } = require('../../lib/translate/TranslateCache');
    const StudioSession = require('../../lib/translate/StudioSession');
    const cache = new TranslateCache();
    const sessionBytes = StudioSession.getDiskUsage();
    const cacheBytes = cache.getDiskUsage() + sessionBytes;
    return {
      modelBytes: mm.getTotalDiskUsage(),
      cacheBytes,
      sessionBytes,
      totalBytes: mm.getTotalDiskUsage() + cacheBytes,
      modelDir: mm.modelDir,
    };
  });

  removeHandlerSafe(ipcMain, 'translate:clearCache');
  ipcMain.handle('translate:clearCache', () => {
    const { TranslateCache } = require('../../lib/translate/TranslateCache');
    const StudioSession = require('../../lib/translate/StudioSession');
    const cache = new TranslateCache();
    const cacheResult = cache.clear();
    const sessionBytes = StudioSession.getDiskUsage();
    StudioSession.clearSession();
    return {
      deletedFiles: (cacheResult?.deletedFiles || 0) + 1,
      freedBytes: (cacheResult?.freedBytes || 0) + sessionBytes,
    };
  });

  // --- Image Directory Scanning & Reading ---
  removeHandlerSafe(ipcMain, 'translate:listImagesInDir');
  ipcMain.handle('translate:listImagesInDir', (_event, payload) => {
    const { dirPath } = payload && typeof payload === 'object' ? payload : {};
    if (!isSafeAbsPath(dirPath)) {
      return { ok: false, error: 'Thư mục không hợp lệ.', files: [] };
    }
    const cleanDir = dirPath.trim();
    if (hasUnsafeParentDir(cleanDir)) {
      return { ok: false, error: 'Thư mục không hợp lệ.', files: [] };
    }
    try {
      const rootStat = fs.lstatSync(cleanDir);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        return { ok: false, error: 'Thư mục không hợp lệ.', files: [] };
      }
      const entries = fs.readdirSync(cleanDir, { withFileTypes: true });
      const files = entries
        .filter((e) => isSafeRegularImageEntry(cleanDir, e))
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
        .slice(0, MAX_SCAN_FILES)
        .map((n) => path.join(cleanDir, n));
      return { ok: true, files, dirName: path.basename(cleanDir) };
    } catch (e) {
      if (e && e.code === 'ENOENT') {
        return { ok: false, error: 'Thư mục không tồn tại.', files: [] };
      }
      return { ok: false, error: String(e?.message || e), files: [] };
    }
  });

  removeHandlerSafe(ipcMain, 'translate:listImagesInDirRecursive');
  ipcMain.handle('translate:listImagesInDirRecursive', (_event, payload) => {
    const { dirPath } = payload && typeof payload === 'object' ? payload : {};
    if (!isSafeAbsPath(dirPath)) {
      return { ok: false, error: 'Thư mục không hợp lệ.', files: [], subfolderCount: 0 };
    }
    const cleanDir = dirPath.trim();
    if (hasUnsafeParentDir(cleanDir)) {
      return { ok: false, error: 'Thư mục không hợp lệ.', files: [], subfolderCount: 0 };
    }
    try {
      const rootStat = fs.lstatSync(cleanDir);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        return { ok: false, error: 'Thư mục không hợp lệ.', files: [], subfolderCount: 0 };
      }

      const results = [];
      const visitedDirs = new Set();
      let subfolderCount = 0;

      const scanDir = (currentDir, relPrefix, depth) => {
        if (depth > MAX_SCAN_DEPTH || results.length >= MAX_SCAN_FILES) return;
        let dirStat;
        try {
          dirStat = fs.lstatSync(currentDir);
        } catch {
          return;
        }
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
        const dirKey = `${dirStat.dev}:${dirStat.ino}`;
        if (visitedDirs.has(dirKey)) return;
        visitedDirs.add(dirKey);

        const entries = fs.readdirSync(currentDir, { withFileTypes: true });
        const dirs = entries
          .filter((e) => e.isDirectory() && !e.isSymbolicLink() && !e.name.startsWith('.') && !e.name.startsWith('_'))
          .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
        const imageFiles = entries
          .filter((e) => isSafeRegularImageEntry(currentDir, e))
          .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

        for (const f of imageFiles) {
          if (results.length >= MAX_SCAN_FILES) break;
          const relPath = relPrefix ? path.join(relPrefix, f.name) : f.name;
          results.push({
            absPath: path.join(currentDir, f.name),
            relPath,
            filename: f.name,
            subfolder: relPrefix || '',
          });
        }

        for (const d of dirs) {
          if (results.length >= MAX_SCAN_FILES || depth + 1 > MAX_SCAN_DEPTH) break;
          subfolderCount++;
          const nextRel = relPrefix ? path.join(relPrefix, d.name) : d.name;
          scanDir(path.join(currentDir, d.name), nextRel, depth + 1);
        }
      };

      scanDir(cleanDir, '', 0);

      return {
        ok: true,
        files: results.map((r) => r.absPath),
        fileDetails: results,
        dirName: path.basename(cleanDir),
        subfolderCount,
        totalFiles: results.length,
      };
    } catch (e) {
      if (e && e.code === 'ENOENT') {
        return { ok: false, error: 'Thư mục không tồn tại.', files: [], subfolderCount: 0 };
      }
      return { ok: false, error: String(e?.message || e), files: [], subfolderCount: 0 };
    }
  });

  removeHandlerSafe(ipcMain, 'translate:readImageDataUrl');
  ipcMain.handle('translate:readImageDataUrl', (_event, payload) => {
    const { filePath } = payload && typeof payload === 'object' ? payload : {};
    if (!isSafeAbsPath(filePath)) {
      return { ok: false, error: 'Đường dẫn file không hợp lệ.' };
    }
    const rawPath = filePath.trim();
    const ext = path.extname(rawPath).toLowerCase();
    if (!IMAGE_EXTS.has(ext)) {
      return { ok: false, error: 'Định dạng file không phải là ảnh được hỗ trợ.' };
    }
    if (hasUnsafeParentDir(rawPath)) {
      return { ok: false, error: 'Đường dẫn file không hợp lệ.' };
    }
    try {
      const st = fs.lstatSync(rawPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return { ok: false, error: 'Đường dẫn không phải là file.' };
      }
      if (st.size > MAX_EXPORT_IMAGE_BYTES) {
        return { ok: false, error: 'Kích thước ảnh vượt quá giới hạn.' };
      }
      const mime =
        ext === '.png'
          ? 'image/png'
          : ext === '.webp'
            ? 'image/webp'
            : ext === '.gif'
              ? 'image/gif'
              : ext === '.bmp'
                ? 'image/bmp'
                : ext === '.avif'
                  ? 'image/avif'
                  : 'image/jpeg';
      const buf = fs.readFileSync(rawPath);
      return { ok: true, dataUrl: `data:${mime};base64,${buf.toString('base64')}` };
    } catch (e) {
      if (e && e.code === 'ENOENT') {
        return { ok: false, error: 'File không tồn tại.' };
      }
      return { ok: false, error: String(e?.message || e) };
    }
  });
}

module.exports = { registerExportAndFilesIpc };
