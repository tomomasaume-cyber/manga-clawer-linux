'use strict';

const fs = require('fs');
const path = require('path');
const { ipcMain, dialog, app } = require('electron');

const {
  removeHandlerSafe: guardRemoveHandlerSafe,
  resolveLiveWindow,
  showOpenDialogSafe: guardShowOpenDialogSafe,
  sendToSenderSafe: guardSendToSenderSafe,
} = require('./ipcGuards');

const removeHandlerSafe = (channel) => guardRemoveHandlerSafe(ipcMain, channel);
const showOpenDialogSafe = (win, opts) => guardShowOpenDialogSafe(dialog, win, opts);
const sendToSenderSafe = (event, channel, data) => guardSendToSenderSafe(event?.sender, channel, data);

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_IMAGE_EXTS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.gif',
  '.bmp',
  '.avif',
  '.tif',
  '.tiff',
]);
const ENGINE_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const MODEL_ID_RE = /^[a-zA-Z0-9._:/-]{1,128}$/;
const MAX_PATH_LENGTH = 4096;
const MAX_WALK_DEPTH = 32;
const MAX_WALK_FILES = 200000;
const MAX_DELETE_PATHS = 10000;
const MAX_BATCH_IMAGES = 10000;
const MAX_ROOTS = 100;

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

function isSafeEngineId(raw) {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed || FORBIDDEN_KEYS.has(trimmed)) return false;
  return ENGINE_ID_RE.test(trimmed);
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

function registerToolsIpc(ipc_context) {
  removeHandlerSafe('duplicate:selectFolders');
  ipcMain.handle('duplicate:selectFolders', async () => {
    const mainWindow = resolveLiveWindow(ipc_context.getMainWindow);
    const { canceled, filePaths } = await showOpenDialogSafe(mainWindow, {
      properties: ['openDirectory', 'multiSelections'],
    });
    if (canceled || !filePaths?.length) return { ok: true, folders: [] };
    return { ok: true, folders: filePaths };
  });

  removeHandlerSafe('duplicate:listFiles');
  ipcMain.handle('duplicate:listFiles', async (_event, payload) => {
    const { listImportedImages } = require('../lib/export/image/duplicateImageScanner');
    try {
      return await listImportedImages(payload);
    } catch (e) {
      return { ok: false, error: String(e?.message || e), files: [], total: 0 };
    }
  });

  removeHandlerSafe('duplicate:scan');
  ipcMain.handle('duplicate:scan', async (event, payload) => {
    const { scanDuplicateImages } = require('../lib/export/image/duplicateImageScanner');
    const safePayload = payload && typeof payload === 'object' ? payload : {};
    const rawRoots = safePayload.roots;
    let roots = rawRoots;
    if (Array.isArray(rawRoots)) {
      if (rawRoots.length > MAX_ROOTS) {
        return { ok: false, error: 'Too many scan roots.', buckets: [] };
      }
      roots = rawRoots.filter((r) => isSafeAbsPath(r) && !isSymlinkOnDisk(r.trim())).map((r) => r.trim());
    }
    const rawFiles = safePayload.files;
    let files = rawFiles;
    if (Array.isArray(rawFiles)) {
      files = rawFiles.filter((f) => isSafeAbsPath(f) && !isSymlinkOnDisk(f.trim())).map((f) => f.trim()).slice(0, 50000);
    }
    const recursive = Boolean(safePayload.recursive);
    const maxDepth = Number.isFinite(Number(safePayload.maxDepth))
      ? Math.max(0, Math.min(Math.floor(Number(safePayload.maxDepth)), MAX_WALK_DEPTH))
      : undefined;
    const smartMode = Boolean(safePayload.smartMode);
    try {
      const onProgress = (processed, total, currentFile) => {
        sendToSenderSafe(event, 'duplicate:scan-progress', { processed, total, currentFile });
      };
      return await scanDuplicateImages(roots, { recursive, maxDepth, files, smartMode }, onProgress);
    } catch (e) {
      return { ok: false, error: String(e?.message || e), buckets: [] };
    }
  });

  removeHandlerSafe('duplicate:cancel-scan');
  ipcMain.handle('duplicate:cancel-scan', async () => {
    const { cancelScan } = require('../lib/export/image/duplicateImageScanner');
    cancelScan();
    return { ok: true };
  });

  const DUPLICATE_PREVIEW_MAX_BYTES = 200 * 1024 * 1024; // Up to 200MB images

  removeHandlerSafe('duplicate:readPreview');
  ipcMain.handle('duplicate:readPreview', async (_event, payload) => {
    const safePayload = payload && typeof payload === 'object' ? payload : {};
    if (!isSafeAbsPath(safePayload.filePath)) {
      return { ok: false, error: 'Valid absolute file path is required.' };
    }
    const fp = path.resolve(safePayload.filePath.trim());
    const ext = path.extname(fp).toLowerCase();
    if (!ALLOWED_IMAGE_EXTS.has(ext)) {
      return { ok: false, error: 'Unsupported image format.' };
    }
    let st;
    try {
      st = fs.lstatSync(fp);
    } catch {
      return { ok: false, error: 'File not found.' };
    }
    if (st.isSymbolicLink() || !st.isFile()) return { ok: false, error: 'Not a regular file.' };
    if (st.size > DUPLICATE_PREVIEW_MAX_BYTES) {
      return { ok: false, error: 'File too large for preview.' };
    }

    // For large images (> 5MB), generate a lightweight thumbnail using sharp to prevent IPC/memory bottleneck
    if (st.size > 5 * 1024 * 1024) {
      try {
        const sharp = require('sharp');
        const thumbBuf = await sharp(fp)
          .resize({ width: 1400, withoutEnlargement: true })
          .webp({ quality: 85 })
          .toBuffer();
        return { ok: true, dataUrl: `data:image/webp;base64,${thumbBuf.toString('base64')}` };
      } catch {
        // Fall back to direct file read if sharp fails
      }
    }

    const mime =
      ext === '.png'
        ? 'image/png'
        : ext === '.gif'
          ? 'image/gif'
          : ext === '.webp'
            ? 'image/webp'
            : ext === '.avif'
              ? 'image/avif'
              : ext === '.bmp'
                ? 'image/bmp'
                : 'image/jpeg';
    try {
      const buf = fs.readFileSync(fp);
      const b64 = buf.toString('base64');
      return { ok: true, dataUrl: `data:${mime};base64,${b64}` };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('duplicate:deleteFiles');
  ipcMain.handle('duplicate:deleteFiles', async (_event, payload) => {
    if (!payload || typeof payload !== 'object') {
      return { ok: false, error: 'Invalid delete payload.', deleted: [], errors: [] };
    }
    const rawRoots = Array.isArray(payload.allowedRoots) ? payload.allowedRoots : [];
    const rawList = Array.isArray(payload.paths) ? payload.paths : [];
    if (rawRoots.length === 0 || rawRoots.length > MAX_ROOTS) {
      return { ok: false, error: 'Invalid allowedRoots.', deleted: [], errors: [] };
    }
    if (rawList.length > MAX_DELETE_PATHS) {
      return { ok: false, error: 'Too many files requested for deletion.', deleted: [], errors: [] };
    }
    const roots = [];
    for (const r of rawRoots) {
      if (!isSafeDirectoryInput(r)) {
        return { ok: false, error: 'Invalid root path.', deleted: [], errors: [] };
      }
      roots.push(r.trim());
    }
    const list = [];
    for (const p of rawList) {
      if (!isSafeAbsPath(p)) {
        return { ok: false, error: 'Invalid file path.', deleted: [], errors: [] };
      }
      const cleanP = p.trim();
      const resolvedP = path.resolve(cleanP);
      if (isSymlinkOnDisk(resolvedP) || hasUnsafeParentDir(resolvedP)) {
        return { ok: false, error: 'Invalid file path.', deleted: [], errors: [] };
      }
      list.push(cleanP);
    }
    const { deleteFilesUnderRoots } = require('../lib/export/image/duplicateImageScanner');
    try {
      return { ok: true, ...(await deleteFilesUnderRoots(list, roots)) };
    } catch (e) {
      return { ok: false, error: String(e?.message || e), deleted: [], errors: [] };
    }
  });

  removeHandlerSafe('fs:getFileSize');
  ipcMain.handle('fs:getFileSize', async (_e, filePath) => {
    if (!isSafeAbsPath(filePath)) {
      return { ok: false, size: 0 };
    }
    try {
      const st = fs.lstatSync(filePath.trim());
      if (st.isSymbolicLink() || !st.isFile()) {
        return { ok: false, size: 0 };
      }
      return { ok: true, size: st.size };
    } catch {
      return { ok: false, size: 0 };
    }
  });

  removeHandlerSafe('fs:getFolderSize');
  ipcMain.handle('fs:getFolderSize', async (_event, dir) => {
    if (!isSafeAbsPath(dir)) {
      return { bytes: 0, files: 0, error: 'invalid-path' };
    }
    const cleanDir = dir.trim();
    try {
      const stat = await fs.promises.lstat(cleanDir);
      if (stat.isSymbolicLink()) {
        return { bytes: 0, files: 0, error: 'invalid-path' };
      }
      if (!stat.isDirectory()) {
        return { bytes: 0, files: 0, error: 'not-a-directory' };
      }
    } catch (e) {
      if (e && e.code === 'ENOENT') {
        return { bytes: 0, files: 0, error: 'not-found' };
      }
      return { bytes: 0, files: 0, error: String(e?.message || e) };
    }
    let bytes = 0;
    let files = 0;
    const visitedDirs = new Set();

    async function walk(current, depth) {
      if (depth > MAX_WALK_DEPTH || files >= MAX_WALK_FILES) return;
      let dirStat;
      try {
        dirStat = await fs.promises.lstat(current);
      } catch {
        return;
      }
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
      const dirKey = `${dirStat.dev}:${dirStat.ino}`;
      if (visitedDirs.has(dirKey)) return;
      visitedDirs.add(dirKey);

      let entries;
      try {
        entries = await fs.promises.readdir(current, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (files >= MAX_WALK_FILES) break;
        if (entry.isSymbolicLink()) continue;
        const p = path.join(current, entry.name);
        try {
          if (entry.isDirectory()) {
            await walk(p, depth + 1);
          } else if (entry.isFile()) {
            const s = await fs.promises.lstat(p);
            if (!s.isSymbolicLink() && s.isFile()) {
              bytes += s.size;
              files += 1;
            }
          }
        } catch {
          // skip unreadable entries
        }
      }
    }
    await walk(cleanDir, 0);
    return { bytes, files };
  });

  let prevCpuTimes = null;

  removeHandlerSafe('system:getMetrics');
  ipcMain.handle('system:getMetrics', async () => {
    try {
      const os = require('os');
      const totalMemBytes = os.totalmem();
      let appMemBytes = 0;
      let appCpuPercent = 0;

      // 1. App Process metrics from Electron
      if (typeof app?.getAppMetrics === 'function') {
        const metrics = app.getAppMetrics();
        for (const m of metrics) {
          if (m.memory?.workingSetSize) {
            appMemBytes += m.memory.workingSetSize * 1024;
          }
          if (m.cpu?.percentCPUUsage) {
            appCpuPercent += m.cpu.percentCPUUsage;
          }
        }
      }

      if (!appMemBytes) {
        try {
          appMemBytes = process.memoryUsage().rss;
        } catch {}
      }

      // 2. System CPU calculation
      let systemCpuPercent = 0;
      const cpus = os.cpus();
      if (cpus && cpus.length > 0) {
        let idle = 0;
        let total = 0;
        for (const cpu of cpus) {
          for (const type in cpu.times) {
            total += cpu.times[type];
          }
          idle += cpu.times.idle;
        }
        if (prevCpuTimes) {
          const idleDiff = idle - prevCpuTimes.idle;
          const totalDiff = total - prevCpuTimes.total;
          if (totalDiff > 0) {
            systemCpuPercent = Math.max(0, Math.min(100, Math.round((1 - idleDiff / totalDiff) * 100)));
          }
        }
        prevCpuTimes = { idle, total };
      }

      const effectiveCpu = Math.max(Math.round(appCpuPercent), systemCpuPercent);

      const ramUsedGB = (appMemBytes / (1024 ** 3)).toFixed(1);
      const ramTotalGB = (totalMemBytes / (1024 ** 3)).toFixed(1);
      const ramPercent = Math.min(100, Math.max(0, Math.round((appMemBytes / totalMemBytes) * 100)));
      const cpuPercent = Math.min(100, Math.max(0, effectiveCpu));

      return {
        ok: true,
        ramUsedGB: parseFloat(ramUsedGB) || 0,
        ramTotalGB: parseFloat(ramTotalGB) || 0,
        ramPercent,
        cpuPercent,
      };
    } catch {
      return {
        ok: false,
        ramUsedGB: 0,
        ramTotalGB: 0,
        ramPercent: 0,
        cpuPercent: 0,
      };
    }
  });

  // ── Upscale IPC handlers ──
  let _upscaleEngine = null;

  function getUpscaleResourcesPath() {
    if (app.isPackaged) {
      return process.resourcesPath;
    }
    const devResources = path.join(app.getAppPath(), 'resources');
    if (fs.existsSync(devResources)) {
      return devResources;
    }
    return app.getAppPath();
  }

  removeHandlerSafe('upscale:listModels');
  ipcMain.handle('upscale:listModels', async () => {
    const { getAllModels, getAllEngines } = require('../lib/upscale/engineConfigs');
    return { ok: true, engines: getAllEngines(), models: getAllModels() };
  });

  removeHandlerSafe('upscale:checkBinary');
  ipcMain.handle('upscale:checkBinary', async (_event, engineId) => {
    if (!isSafeEngineId(engineId)) {
      return { ok: false, error: 'Invalid engineId' };
    }
    const cleanEngineId = engineId.trim();
    const { BinaryManager } = require('../lib/upscale/BinaryManager');
    const resourcesPath = getUpscaleResourcesPath();
    const userDataPath = app.getPath('userData');
    const bm = new BinaryManager(resourcesPath, userDataPath);
    const available = bm.isBinaryAvailable(cleanEngineId);
    const binaryPath = bm.resolveBinaryPath(cleanEngineId);
    return { ok: true, available, binaryPath };
  });

  removeHandlerSafe('upscale:getGpuList');
  ipcMain.handle('upscale:getGpuList', async () => {
    const { UpscaleEngine } = require('../lib/upscale/UpscaleEngine');
    const gpus = UpscaleEngine.discoveredGpus || [];
    return { ok: true, gpus };
  });

  removeHandlerSafe('upscale:getHardwareInfo');
  ipcMain.handle('upscale:getHardwareInfo', async () => {
    const { UpscaleEngine } = require('../lib/upscale/UpscaleEngine');
    const resourcesPath = getUpscaleResourcesPath();
    const userDataPath = app.getPath('userData');
    const engine = new UpscaleEngine(resourcesPath, userDataPath);
    return { ok: true, info: engine.getHardwareAccelerationInfo() };
  });

  removeHandlerSafe('upscale:start');
  ipcMain.handle('upscale:start', async (event, payload) => {
    const { UpscaleEngine } = require('../lib/upscale/UpscaleEngine');
    const resourcesPath = getUpscaleResourcesPath();
    const userDataPath = app.getPath('userData');

    const safePayload = payload && typeof payload === 'object' ? payload : {};
    const {
      images = [],
      engineId = 'waifu2x',
      modelId = 'cunet',
      scale = 2,
      denoise = -1,
      tileSize = 0,
      outputFormat = 'original',
      skipExisting = false,
      gpuId = 'auto',
      engineMode = 'auto',
      compress = null,
    } = safePayload;

    if (!isSafeEngineId(engineId)) {
      return { ok: false, error: 'Invalid engineId', completed: 0, failed: 0, total: 0 };
    }
    if (typeof modelId !== 'string' || CONTROL_CHAR_RE.test(modelId) || !MODEL_ID_RE.test(modelId.trim())) {
      return { ok: false, error: 'Invalid modelId', completed: 0, failed: 0, total: 0 };
    }
    if (!Array.isArray(images) || images.length > MAX_BATCH_IMAGES) {
      return { ok: false, error: 'Invalid or oversized images array', completed: 0, failed: 0, total: 0 };
    }
    if (safePayload.inputPath !== undefined && safePayload.inputPath !== null && safePayload.inputPath !== '') {
      if (!isSafeAbsPath(safePayload.inputPath) || isSymlinkOnDisk(safePayload.inputPath.trim()) || hasUnsafeParentDir(path.resolve(safePayload.inputPath.trim()))) {
        return { ok: false, error: 'Invalid inputPath', completed: 0, failed: 0, total: 0 };
      }
    }
    if (safePayload.outputPath !== undefined && safePayload.outputPath !== null && safePayload.outputPath !== '') {
      if (!isSafeAbsPath(safePayload.outputPath) || isSymlinkOnDisk(safePayload.outputPath.trim()) || hasUnsafeParentDir(path.resolve(safePayload.outputPath.trim()))) {
        return { ok: false, error: 'Invalid outputPath', completed: 0, failed: 0, total: 0 };
      }
    }

    // Cancel any previous run
    if (_upscaleEngine) {
      _upscaleEngine.cancel();
    }

    const sampleOut = images[0]?.outputPath || images[0]?.outputDir;
    if (sampleOut) {
      if (!isSafeAbsPath(sampleOut) || isSymlinkOnDisk(sampleOut.trim()) || hasUnsafeParentDir(path.resolve(sampleOut.trim()))) {
        return { ok: false, error: 'Thư mục xuất không hợp lệ.' };
      }
      const targetDir = path.extname(sampleOut.trim()) ? path.dirname(sampleOut.trim()) : sampleOut.trim();
      const { validateDirectory } = require('../lib/utils/pathValidator');
      const valRes = validateDirectory(targetDir);
      if (!valRes.ok && !valRes.canCreate) {
        return { ok: false, error: valRes.error || 'Thư mục xuất không tồn tại hoặc ổ đĩa chưa kết nối.' };
      }
    }

    const cleanCompress = compress && typeof compress === 'object' ? sanitizePlainObject(compress) : null;
    const engine = new UpscaleEngine(resourcesPath, userDataPath);
    _upscaleEngine = engine;

    try {
      const result = await engine.upscaleBatch({
        images,
        engineId: engineId.trim(),
        modelId: modelId.trim(),
        scale,
        denoise,
        tileSize,
        gpuId,
        engineMode,
        outputFormat,
        skipExisting,
        compress: cleanCompress,
        onProgress: (data) => {
          sendToSenderSafe(event, 'upscale:progress', data);
        },
      });
      return { ok: true, ...result };
    } catch (e) {
      return { ok: false, error: String(e?.message || e), completed: 0, failed: 0, total: 0 };
    } finally {
      if (_upscaleEngine === engine) {
        _upscaleEngine = null;
      }
    }
  });

  removeHandlerSafe('upscale:cancel');
  ipcMain.handle('upscale:cancel', async () => {
    if (_upscaleEngine) {
      _upscaleEngine.cancel();
      return { ok: true };
    }
    return { ok: true, message: 'No active upscale process' };
  });

  removeHandlerSafe('upscale:downloadEngine');
  ipcMain.handle('upscale:downloadEngine', async (event, engineId) => {
    if (!isSafeEngineId(engineId)) {
      return { ok: false, error: 'Invalid engineId' };
    }
    const cleanEngineId = engineId.trim();
    try {
      const { downloadEngine, getPlatformDir } = require('../lib/upscale/BinaryDownloader');
      const { BinaryManager } = require('../lib/upscale/BinaryManager');
      const resourcesPath = getUpscaleResourcesPath();
      const userDataPath = app.getPath('userData');
      const platformDir = getPlatformDir();

      // In packaged app, process.resourcesPath is read-only, so install into userData/upscale
      // In dev mode, install into resources/upscale (or userData if dev resources isn't writable)
      let destRoot = path.join(userDataPath, 'upscale');
      if (!app.isPackaged) {
        const devResources = path.join(app.getAppPath(), 'resources', 'upscale');
        if (fs.existsSync(devResources)) {
          destRoot = devResources;
        }
      }

      const res = await downloadEngine(cleanEngineId, {
        platform: platformDir,
        destRoot,
        force: true,
        onLog: (msg) => console.log(`[IPC upscale:downloadEngine] ${msg}`),
      });

      if (!res.ok) {
        return { ok: false, error: res.error || 'Download failed.' };
      }

      // Re-check if binary is now available
      const bm = new BinaryManager(resourcesPath, userDataPath);
      const available = bm.isBinaryAvailable(cleanEngineId);
      const binaryPath = bm.resolveBinaryPath(cleanEngineId);
      return { ok: true, available, binaryPath };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  // ── Compress IPC handlers ──

  removeHandlerSafe('compress:scan');
  ipcMain.handle('compress:scan', async (_event, payload) => {
    const safePayload = payload && typeof payload === 'object' ? sanitizePlainObject(payload) : {};
    if (safePayload.dirPath !== undefined && safePayload.dirPath !== null && safePayload.dirPath !== '') {
      if (!isSafeDirectoryInput(safePayload.dirPath)) {
        return { ok: false, error: 'Invalid directory path.', images: [] };
      }
    }
    const { scanCompressibleImages } = require('../lib/export/image/compressImage');
    try {
      return await scanCompressibleImages(safePayload);
    } catch (e) {
      return { ok: false, error: String(e?.message || e), images: [] };
    }
  });

  removeHandlerSafe('compress:start');
  ipcMain.handle('compress:start', async (event, payload) => {
    const {
      batchCompressImages,
      resetCompressCancel,
    } = require('../lib/export/image/compressImage');

    const {
      images = [],
      quality = 90,
      resizePercent = 100,
      sourceDir = '',
      inPlace = false,
      outputDir = '',
    } = payload && typeof payload === 'object' ? payload : {};

    if (!Array.isArray(images) || images.length > MAX_BATCH_IMAGES) {
      return { ok: false, error: 'Invalid or oversized images list.', completed: 0, failed: 0, total: 0 };
    }
    if (sourceDir !== undefined && sourceDir !== null && sourceDir !== '') {
      if (!isSafeDirectoryInput(sourceDir)) {
        return { ok: false, error: 'Invalid sourceDir.', completed: 0, failed: 0, total: 0 };
      }
    }
    if (outputDir !== undefined && outputDir !== null && outputDir !== '') {
      if (!isSafeDirectoryInput(outputDir)) {
        return { ok: false, error: 'Invalid outputDir.', completed: 0, failed: 0, total: 0 };
      }
    }

    const qNum = Number(quality);
    const clampedQuality = Number.isFinite(qNum) ? Math.max(1, Math.min(Math.round(qNum), 100)) : 90;
    const rNum = Number(resizePercent);
    const clampedResize = Number.isFinite(rNum) ? Math.max(1, Math.min(Math.round(rNum), 100)) : 100;

    resetCompressCancel();

    const sendProgress = (data) => {
      sendToSenderSafe(event, 'compress:progress', data);
    };

    try {
      const result = await batchCompressImages({
        images,
        quality: clampedQuality,
        resizePercent: clampedResize,
        sourceDir: typeof sourceDir === 'string' ? sourceDir.trim() : '',
        inPlace: Boolean(inPlace),
        outputDir: typeof outputDir === 'string' ? outputDir.trim() : '',
        onProgress: sendProgress,
      });
      return { ok: true, ...result };
    } catch (e) {
      return { ok: false, error: String(e?.message || e), completed: 0, failed: 0, total: 0 };
    }
  });

  removeHandlerSafe('compress:cancel');
  ipcMain.handle('compress:cancel', async () => {
    const { requestCancelCompress } = require('../lib/export/image/compressImage');
    requestCancelCompress();
    return { ok: true };
  });
}

module.exports = { registerToolsIpc };
