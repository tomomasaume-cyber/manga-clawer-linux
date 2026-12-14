'use strict';

const fs = require('fs');
const path = require('path');
const { ipcMain } = require('electron');
const logger = require('../../lib/shared/logger');
const StudioSession = require('../../lib/translate/StudioSession');
const {
  removeHandlerSafe,
  sendToWebContentsSafe,
  decodeFileUriToPath,
  parseImageBuffer,
  bufferToImageDataUrl,
  resolveTranslatedChapterSaveDir,
} = require('./helpers');

const MAX_CHAPTER_IMAGES = 1000;
const MAX_IMAGE_FILE_BYTES = 50 * 1024 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif', '.avif', '.tiff', '.tif']);
const SAFE_RASTER_DATA_URL_RE = /^data:image\/(?:png|jpe?g|webp|gif|bmp|avif|tiff?);base64,/i;

function isSafeAbsPath(targetPath) {
  if (typeof targetPath !== 'string' || CONTROL_CHAR_RE.test(targetPath)) return false;
  const trimmed = targetPath.trim();
  return trimmed.length > 0 && path.isAbsolute(trimmed);
}

function isSafeFolderBasename(name) {
  if (typeof name !== 'string' || CONTROL_CHAR_RE.test(name)) return false;
  const trimmed = name.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') return false;
  return !trimmed.includes('/') && !trimmed.includes('\\');
}

function isSafeRegularDir(dirPath) {
  if (!isSafeAbsPath(dirPath)) return false;
  try {
    const st = fs.lstatSync(dirPath.trim());
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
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

function readSafeImageFile(rawPath) {
  if (!isSafeAbsPath(rawPath)) return null;
  const filePath = rawPath.trim();
  const ext = path.extname(filePath).toLowerCase();
  if (!ALLOWED_IMAGE_EXTS.has(ext)) return null;
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    if (st.size <= 0 || st.size > MAX_IMAGE_FILE_BYTES) return null;
    return fs.readFileSync(filePath);
  } catch {
    return null;
  }
}

function registerPipelineIpc(runtime) {
  const { ipc_context, getPipeline, getActivePipeline, getWebContents } = runtime;

  // --- Translation (Full Pipeline) ---
  removeHandlerSafe(ipcMain, 'translate:translateImage');
  ipcMain.handle('translate:translateImage', async (event, payload) => {
    const { imageDataUrl, imagePath, forceFresh } = payload && typeof payload === 'object' ? payload : {};
    const pipe = getPipeline();
    const imageBuffer = parseImageBuffer(imagePath, imageDataUrl);

    const result = await pipe.translateImage(
      imageBuffer,
      forceFresh ? { forceFresh: true } : undefined,
      (progress) => {
        sendToWebContentsSafe(getWebContents, event?.sender, 'translate:progress', progress);
      }
    );

    const dataUrl = bufferToImageDataUrl(result.finalImage);
    const cleanDataUrl = bufferToImageDataUrl(result.cleanImage);

    return {
      translatedImageDataUrl: dataUrl,
      cleanDataUrl,
      width: result.width || 0,
      height: result.height || 0,
      detections: result.detections,
      ocrResults: result.ocrResults,
      translations: result.translations,
      timings: result.timings,
      detectedCount: result.detectedCount || 0,
      ocrCount: result.ocrCount || 0,
      sentCount: result.sentCount || 0,
      receivedCount: result.receivedCount || 0,
      failedCount: result.failedCount || 0,
      hasQuotaError: Boolean(result.hasQuotaError),
    };
  });

  // --- Selective Pipeline Steps ---
  removeHandlerSafe(ipcMain, 'translate:runDetection');
  ipcMain.handle('translate:runDetection', async (event, payload) => {
    const { imageDataUrl, imagePath, overrideSettings } = payload && typeof payload === 'object' ? payload : {};
    const pipe = getPipeline();
    const imageBuffer = parseImageBuffer(imagePath, imageDataUrl);
    const detections = await pipe.runDetection(imageBuffer, sanitizePlainObject(overrideSettings), (progress) => {
      sendToWebContentsSafe(getWebContents, event?.sender, 'translate:progress', progress);
    });
    return { detections };
  });

  removeHandlerSafe(ipcMain, 'translate:runOCR');
  ipcMain.handle('translate:runOCR', async (event, payload) => {
    const { imageDataUrl, imagePath, detections, layers, overrideSettings } =
      payload && typeof payload === 'object' ? payload : {};
    const pipe = getPipeline();
    const imageBuffer = parseImageBuffer(imagePath, imageDataUrl);
    const targetDetections = detections || layers || [];
    const ocrResults = await pipe.runOCR(imageBuffer, targetDetections, sanitizePlainObject(overrideSettings), (progress) => {
      sendToWebContentsSafe(getWebContents, event?.sender, 'translate:progress', progress);
    });
    return { ocrResults };
  });

  removeHandlerSafe(ipcMain, 'translate:runTranslation');
  ipcMain.handle('translate:runTranslation', async (event, payload) => {
    const { segments, layers, overrideSettings } = payload && typeof payload === 'object' ? payload : {};
    const pipe = getPipeline();
    const targetSegments = segments || layers || [];
    const translations = await pipe.runTranslation(targetSegments, sanitizePlainObject(overrideSettings), (progress) => {
      sendToWebContentsSafe(getWebContents, event?.sender, 'translate:progress', progress);
    });
    return { translations };
  });

  removeHandlerSafe(ipcMain, 'translate:runInpainting');
  ipcMain.handle('translate:runInpainting', async (event, payload) => {
    const { imageDataUrl, imagePath, regions, layers, overrideSettings } =
      payload && typeof payload === 'object' ? payload : {};
    const pipe = getPipeline();
    const imageBuffer = parseImageBuffer(imagePath, imageDataUrl);
    const targetRegions = regions || layers || [];
    const result = await pipe.runInpainting(imageBuffer, targetRegions, sanitizePlainObject(overrideSettings), (progress) => {
      sendToWebContentsSafe(getWebContents, event?.sender, 'translate:progress', progress);
    });
    return { cleanDataUrl: bufferToImageDataUrl(result.cleanImage) };
  });

  removeHandlerSafe(ipcMain, 'translate:translateTextSegments');
  ipcMain.handle('translate:translateTextSegments', async (_event, payload) => {
    const { segments, sourceLanguage, targetLanguage, customPrompt } =
      payload && typeof payload === 'object' ? payload : {};
    const pipe = getPipeline();
    return await pipe.translateTextSegments(segments, { sourceLanguage, targetLanguage, customPrompt });
  });

  removeHandlerSafe(ipcMain, 'translate:translateChapter');
  ipcMain.handle('translate:translateChapter', async (event, payload) => {
    const pipe = getPipeline();
    let {
      imagePaths,
      outputDir,
      baseSaveDir,
      mangaTitle,
      chapterTitle,
      folderBasename,
      offlineMangaDirAbsolute,
    } = payload && typeof payload === 'object' ? payload : {};

    if (outputDir) {
      if (!isSafeAbsPath(outputDir)) {
        outputDir = undefined;
      } else {
        const trimmedOut = outputDir.trim();
        try {
          const stOut = fs.lstatSync(trimmedOut);
          outputDir = !stOut.isSymbolicLink() && stOut.isDirectory() ? trimmedOut : undefined;
        } catch (err) {
          outputDir = err && err.code === 'ENOENT' ? trimmedOut : undefined;
        }
      }
    }

    if (!imagePaths || imagePaths.length === 0) {
      const { resolveChapterDir } = require('../../lib/download/connector/connectorPathUtils');
      const { listChapterImageFiles } = require('../../lib/library/listChapterImageFiles');
      const { formatChapterFolderName } = require('../../lib/shared/mangaUtils');

      let chapterDir;
      const mangaRoot = ipc_context?.resolveMangaRootForRead
        ? ipc_context.resolveMangaRootForRead(baseSaveDir, mangaTitle, offlineMangaDirAbsolute)
        : null;
      const cf = ipc_context?.getChapterFolderSettings
        ? ipc_context.getChapterFolderSettings()
        : null;

      if (folderBasename && mangaRoot) {
        if (isSafeFolderBasename(folderBasename)) {
          chapterDir = path.join(mangaRoot, folderBasename.trim());
        }
      } else if (String(offlineMangaDirAbsolute || '').trim() && mangaRoot) {
        chapterDir = path.join(mangaRoot, formatChapterFolderName(chapterTitle, cf));
      } else if (baseSaveDir && mangaTitle && chapterTitle) {
        chapterDir = resolveChapterDir(baseSaveDir, mangaTitle, chapterTitle, cf);
      }

      if (chapterDir && isSafeRegularDir(chapterDir)) {
        const listRes = listChapterImageFiles(chapterDir);
        if (listRes.ok && Array.isArray(listRes.files) && listRes.files.length > 0) {
          imagePaths = listRes.files.map((f) => path.join(chapterDir, f));
        }
      }
    }

    let images = [];

    if (Array.isArray(payload?.imageItems) && payload.imageItems.length > 0) {
      for (const item of payload.imageItems.slice(0, MAX_CHAPTER_IMAGES)) {
        if (!item || typeof item !== 'object') continue;
        let buffer = null;
        if (item.path) {
          buffer = readSafeImageFile(item.path);
        }
        if (!buffer && typeof item.dataUrl === 'string') {
          try {
            if (item.dataUrl.startsWith('file://')) {
              const fp = decodeFileUriToPath(item.dataUrl);
              buffer = readSafeImageFile(fp);
            } else if (SAFE_RASTER_DATA_URL_RE.test(item.dataUrl)) {
              const base64 = item.dataUrl.replace(SAFE_RASTER_DATA_URL_RE, '');
              if (base64.length <= Math.ceil((MAX_IMAGE_FILE_BYTES * 4) / 3) + 4) {
                buffer = Buffer.from(base64, 'base64');
              }
            }
          } catch (_) {}
        }
        if (buffer && buffer.length > 0 && buffer.length <= MAX_IMAGE_FILE_BYTES) {
          images.push({
            path: isSafeAbsPath(item.path) ? item.path.trim() : (typeof item.filename === 'string' && !CONTROL_CHAR_RE.test(item.filename) ? item.filename : 'image.png'),
            buffer,
          });
        }
      }
    }

    if (images.length === 0 && Array.isArray(imagePaths) && imagePaths.length > 0) {
      for (const p of imagePaths.slice(0, MAX_CHAPTER_IMAGES)) {
        const buf = readSafeImageFile(p);
        if (buf) {
          images.push({ path: p.trim(), buffer: buf });
        }
      }
    }

    if (images.length === 0) {
      throw new Error('Không tìm thấy dữ liệu ảnh hợp lệ nào trong chương để dịch.');
    }

    const targetProjectId = payload?.projectId;

    const results = await pipe.translateChapter(images, undefined, (progress) => {
      sendToWebContentsSafe(getWebContents, event?.sender, 'translate:chapterProgress', progress);

      if (progress.step === 'page_step_done') {
        try {
          StudioSession.checkpointPageStep(targetProjectId, progress.path, progress);
          sendToWebContentsSafe(getWebContents, event?.sender, 'translate:chapterStepDone', progress);
        } catch (stepErr) {
          logger.warn('[IPC] Error processing streaming chapterStepDone:', String(stepErr?.message || stepErr));
        }
      }

      if (progress.step === 'page_done' && progress.pageResult) {
        try {
          const cleanDataUrl = bufferToImageDataUrl(progress.pageResult.cleanImage);

          const pagePayload = {
            index: progress.pageIndex,
            imagePath: progress.pageResult.path,
            cleanDataUrl,
            translations: progress.pageResult.translations || [],
            detections: progress.pageResult.detections || [],
            ocrResults: progress.pageResult.ocrResults || [],
            width: progress.pageResult.width,
            height: progress.pageResult.height,
            translatedCount: progress.pageResult.translatedCount,
            totalCount: progress.pageResult.totalCount,
          };

          sendToWebContentsSafe(getWebContents, event?.sender, 'translate:chapterPageDone', pagePayload);
          StudioSession.checkpointPage(targetProjectId, progress.pageResult.path, pagePayload);
        } catch (streamErr) {
          logger.warn('[IPC] Error processing streaming chapterPageDone:', String(streamErr?.message || streamErr));
        }
      }
    });

    const saveDir = resolveTranslatedChapterSaveDir(outputDir, imagePaths, images);

    return {
      success: true,
      outputDir: saveDir,
      savedPaths: [],
      totalImages: results.length,
      translatedImages: results.filter((r) => !r.error).length,
      hasQuotaError: Boolean(results.hasQuotaError),
      totalDetected: results.totalDetected || 0,
      totalOcr: results.totalOcr || 0,
      totalSent: results.totalSent || results.totalOcr || 0,
      totalReceived: results.totalReceived || results.totalTranslated || 0,
      totalTranslated: results.totalTranslated || 0,
      totalFailed: results.totalFailed || 0,
      pages: results.map((r, index) => ({
        index,
        imagePath: r.path,
        cleanDataUrl: bufferToImageDataUrl(r.cleanImage),
        savedPath: '',
        translations: r.translations || [],
        detections: r.detections || [],
        ocrResults: r.ocrResults || [],
        timings: r.timings || {},
        hasQuotaError: Boolean(r.hasQuotaError),
        translatedCount: r.translatedCount || 0,
        totalCount: r.totalCount || 0,
        failedCount: r.failedCount || 0,
        error: r.error || null,
      })),
    };
  });

  removeHandlerSafe(ipcMain, 'translate:cancelTranslation');
  ipcMain.handle('translate:cancelTranslation', () => {
    const activePipe = getActivePipeline();
    if (activePipe) activePipe.cancel();
    return { success: true };
  });
}

module.exports = { registerPipelineIpc };
