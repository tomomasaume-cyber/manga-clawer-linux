/**
 * TranslateCache — Cache kết quả dịch.
 *
 * Tránh dịch lại cùng một ảnh với cùng settings.
 * Key: sha256(imageBuffer) + settingsHash → cached result.
 *
 * Tương tự cách Koharu cache intermediate results.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app } = require('electron');
const logger = require('../shared/logger');

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_PATH_LENGTH = 4096;
const MAX_CACHE_JSON_BYTES = 10 * 1024 * 1024;
const MAX_CACHE_IMAGE_BYTES = 50 * 1024 * 1024;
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

function isUnsafeCacheTarget(targetPath) {
  return isSymlinkOnDisk(targetPath) || hasUnsafeParentDir(targetPath);
}

function readSafeCacheFile(filePath, maxBytes, encoding) {
  if (hasUnsafeParentDir(filePath)) return null;
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) {
    return null;
  }
  return encoding ? fs.readFileSync(filePath, encoding) : fs.readFileSync(filePath);
}

function getCacheDir() {
  if (app && typeof app.getPath === 'function') {
    return path.join(app.getPath('userData'), 'translate-cache');
  }
  const baseDir = require('../shared/platformPaths').getFallbackUserDataDir();
  return path.join(baseDir, 'translate-cache');
}

function isValidHashInput(value) {
  return Buffer.isBuffer(value) || typeof value === 'string' || ArrayBuffer.isView(value);
}

function writeFileAtomicSync(targetPath, data, encoding) {
  if (isUnsafeCacheTarget(targetPath)) {
    throw new Error('Refusing to write cache file via symlink');
  }
  const tmpPath = `${targetPath}.part-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    const opts = encoding ? { encoding, flag: 'wx', mode: 0o600 } : { flag: 'wx', mode: 0o600 };
    fs.writeFileSync(tmpPath, data, opts);
    if (isUnsafeCacheTarget(targetPath)) {
      throw new Error('Refusing to write cache file via symlink');
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch (_) {}
    throw err;
  }
}

class TranslateCache {
  constructor(cacheDir) {
    if (cacheDir !== undefined) {
      if (
        typeof cacheDir !== 'string'
        || CONTROL_CHAR_RE.test(cacheDir)
        || !cacheDir.trim()
        || cacheDir.trim().length > MAX_PATH_LENGTH
      ) {
        throw new Error('Thư mục cache không hợp lệ.');
      }
    }
    const resolvedDir = path.resolve(
      cacheDir !== undefined ? cacheDir.trim() : getCacheDir()
    );
    if (isUnsafeCacheTarget(resolvedDir)) {
      throw new Error('Thư mục cache không được phép là symlink.');
    }
    this._dir = resolvedDir;
    if (!fs.existsSync(this._dir)) {
      fs.mkdirSync(this._dir, { recursive: true });
    }
    if (isUnsafeCacheTarget(this._dir)) {
      throw new Error('Thư mục cache không được phép là symlink.');
    }
  }

  /**
   * Tạo cache key từ image hash + settings liên quan.
   * Chỉ hash các settings ảnh hưởng output (không hash api keys).
   */
  _makeKey(imageBuffer, settings) {
    if (!isValidHashInput(imageBuffer)) return null;
    const s = settings && typeof settings === 'object' ? settings : {};
    const CACHE_VERSION = 'v5_bubble_box';
    const imageHash = crypto.createHash('sha256').update(imageBuffer).digest('hex').slice(0, 16);
    const settingsSig = [
      CACHE_VERSION,
      s.detectionModel || 'koharu-rf-detr',
      s.translationProvider,
      s.ocrProvider,
      s.sourceLanguage,
      s.targetLanguage,
      s.enableInpainting ? '1' : '0',
      s.enableTypesetting ? '1' : '0',
      s.confidenceThreshold || 0.4,
    ].join('|');
    const settingsHash = crypto.createHash('md5').update(settingsSig).digest('hex').slice(0, 8);
    return `${imageHash}_${settingsHash}`;
  }

  /**
   * Kiểm tra cache hit.
   * @param {Buffer} imageBuffer
   * @param {object} settings
   * @returns {{hit: boolean, data?: {finalImage: Buffer, translations: Array, timings: object}}}
   */
  get(imageBuffer, settings) {
    const key = this._makeKey(imageBuffer, settings);
    if (!key) return { hit: false };
    const metaPath = path.join(this._dir, `${key}.json`);
    const imgPath = path.join(this._dir, `${key}.png`);

    try {
      const rawMeta = readSafeCacheFile(metaPath, MAX_CACHE_JSON_BYTES, 'utf-8');
      if (!rawMeta) return { hit: false };
      const finalImage = readSafeCacheFile(imgPath, MAX_CACHE_IMAGE_BYTES);
      if (!finalImage) return { hit: false };
      const meta = JSON.parse(rawMeta);
      return {
        hit: true,
        data: {
          finalImage,
          translations: meta.translations || [],
          timings: meta.timings || {},
          cachedAt: meta.cachedAt,
        },
      };
    } catch (err) {
      logger.warn('[TranslateCache] Failed to read cache:', err.message);
      return { hit: false };
    }
  }

  /**
   * Lưu kết quả vào cache.
   * @param {Buffer} imageBuffer — ảnh gốc (để tạo key)
   * @param {object} settings
   * @param {Buffer} finalImage — ảnh đã dịch
   * @param {Array} translations
   * @param {object} timings
   */
  set(imageBuffer, settings, finalImage, translations, timings) {
    const key = this._makeKey(imageBuffer, settings);
    if (!key || !isValidHashInput(finalImage)) return;
    const metaPath = path.join(this._dir, `${key}.json`);
    const imgPath = path.join(this._dir, `${key}.png`);

    try {
      writeFileAtomicSync(imgPath, finalImage);
      writeFileAtomicSync(metaPath, JSON.stringify({
        translations,
        timings,
        cachedAt: new Date().toISOString(),
      }), 'utf-8');
    } catch (err) {
      logger.warn('[TranslateCache] Failed to write cache:', err.message);
    }
  }

  /**
   * Tạo key cache riêng cho bước Detection (bóc tách khung thoại).
   */
  _makeDetectionKey(imageBuffer, settings = {}) {
    if (!isValidHashInput(imageBuffer)) return null;
    const s = settings && typeof settings === 'object' ? settings : {};
    const imageHash = crypto.createHash('sha256').update(imageBuffer).digest('hex').slice(0, 16);
    const sig = `det|${s.detectionModel || 'koharu-rf-detr'}|${s.confidenceThreshold || 0.4}`;
    const detHash = crypto.createHash('md5').update(sig).digest('hex').slice(0, 8);
    return `${imageHash}_det_${detHash}`;
  }

  /**
   * Kiểm tra cache kết quả Detection.
   * @param {Buffer} imageBuffer
   * @param {object} settings
   * @returns {{hit: boolean, detections?: Array}}
   */
  getDetections(imageBuffer, settings = {}) {
    const key = this._makeDetectionKey(imageBuffer, settings);
    if (!key) return { hit: false };
    const filePath = path.join(this._dir, `${key}.json`);
    try {
      const raw = readSafeCacheFile(filePath, MAX_CACHE_JSON_BYTES, 'utf-8');
      if (!raw) return { hit: false };
      const data = JSON.parse(raw);
      return { hit: true, detections: data.detections || [] };
    } catch (_) {
      return { hit: false };
    }
  }

  /**
   * Lưu cache kết quả Detection.
   */
  setDetections(imageBuffer, settings = {}, detections = []) {
    const key = this._makeDetectionKey(imageBuffer, settings);
    if (!key) return;
    const filePath = path.join(this._dir, `${key}.json`);
    try {
      writeFileAtomicSync(filePath, JSON.stringify({
        detections,
        cachedAt: new Date().toISOString(),
      }), 'utf-8');
    } catch (err) {
      logger.warn('[TranslateCache] Failed to write detection cache:', err.message);
    }
  }

  /**
   * Tạo key cache riêng cho bước OCR.
   */
  _makeOcrKey(imageBuffer, detections = [], settings = {}) {
    if (!isValidHashInput(imageBuffer)) return null;
    const safeDetections = Array.isArray(detections) ? detections : [];
    const s = settings && typeof settings === 'object' ? settings : {};
    const imageHash = crypto.createHash('sha256').update(imageBuffer).digest('hex').slice(0, 16);
    const boxSig = safeDetections.map(d => (d && Array.isArray(d.bbox) ? d.bbox.map(Math.round).join(',') : '')).join(';');
    const sig = `ocr|${s.ocrProvider || 'local'}|${s.sourceLanguage || 'ja'}|${boxSig}`;
    const ocrHash = crypto.createHash('md5').update(sig).digest('hex').slice(0, 8);
    return `${imageHash}_ocr_${ocrHash}`;
  }

  /**
   * Kiểm tra cache kết quả OCR.
   * @param {Buffer} imageBuffer
   * @param {Array} detections
   * @param {object} settings
   * @returns {{hit: boolean, ocrResults?: Array}}
   */
  getOcr(imageBuffer, detections = [], settings = {}) {
    const key = this._makeOcrKey(imageBuffer, detections, settings);
    if (!key) return { hit: false };
    const filePath = path.join(this._dir, `${key}.json`);
    try {
      const raw = readSafeCacheFile(filePath, MAX_CACHE_JSON_BYTES, 'utf-8');
      if (!raw) return { hit: false };
      const data = JSON.parse(raw);
      return { hit: true, ocrResults: data.ocrResults || [] };
    } catch (_) {
      return { hit: false };
    }
  }

  /**
   * Lưu cache kết quả OCR.
   */
  setOcr(imageBuffer, detections = [], settings = {}, ocrResults = []) {
    const key = this._makeOcrKey(imageBuffer, detections, settings);
    if (!key) return;
    const filePath = path.join(this._dir, `${key}.json`);
    try {
      writeFileAtomicSync(filePath, JSON.stringify({
        ocrResults,
        cachedAt: new Date().toISOString(),
      }), 'utf-8');
    } catch (err) {
      logger.warn('[TranslateCache] Failed to write ocr cache:', err.message);
    }
  }

  /**
   * Xóa toàn bộ cache.
   * @returns {{deletedFiles: number, freedBytes: number}}
   */
  clear() {
    let deletedFiles = 0;
    let freedBytes = 0;

    try {
      if (isUnsafeCacheTarget(this._dir)) {
        return { deletedFiles: 0, freedBytes: 0 };
      }
      const files = fs.readdirSync(this._dir);
      for (const file of files) {
        const fp = path.join(this._dir, file);
        try {
          const stat = fs.lstatSync(fp);
          if (stat.isSymbolicLink() || !stat.isFile()) continue;
          freedBytes += stat.size;
          fs.unlinkSync(fp);
          deletedFiles++;
        } catch (_) { /* ignore */ }
      }
    } catch (_) { /* ignore */ }

    logger.info(`[TranslateCache] Cleared ${deletedFiles} files, freed ${(freedBytes / 1e6).toFixed(1)}MB`);
    return { deletedFiles, freedBytes };
  }

  /**
   * Xóa cache của 1 ảnh cụ thể (theo buffer hoặc filePath).
   * @param {Buffer|string} imageBufferOrPath
   * @returns {number} số file cache đã xóa
   */
  deleteImage(imageBufferOrPath) {
    try {
      let buffer = null;
      if (Buffer.isBuffer(imageBufferOrPath)) {
        buffer = imageBufferOrPath;
      } else if (isSafeAbsPath(imageBufferOrPath)) {
        buffer = readSafeCacheFile(imageBufferOrPath.trim(), MAX_CACHE_IMAGE_BYTES);
      }
      if (!buffer) return 0;
      if (isUnsafeCacheTarget(this._dir)) return 0;
      const imageHash = crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 16);
      const files = fs.readdirSync(this._dir);
      let deleted = 0;
      for (const file of files) {
        if (file.startsWith(imageHash)) {
          const fp = path.join(this._dir, file);
          try {
            const st = fs.lstatSync(fp);
            if (st.isSymbolicLink() || !st.isFile()) continue;
            fs.unlinkSync(fp);
            deleted++;
          } catch (_) {}
        }
      }
      if (deleted > 0) {
        logger.info(`[TranslateCache] Deleted ${deleted} cache files for image`);
      }
      return deleted;
    } catch (_) {
      return 0;
    }
  }

  /**
   * Tổng dung lượng cache (bytes).
   */
  getDiskUsage() {
    let total = 0;
    try {
      if (isUnsafeCacheTarget(this._dir)) {
        return 0;
      }
      const files = fs.readdirSync(this._dir);
      for (const file of files) {
        try {
          const st = fs.lstatSync(path.join(this._dir, file));
          if (!st.isSymbolicLink() && st.isFile()) {
            total += st.size;
          }
        } catch (_) { /* ignore */ }
      }
    } catch (_) { /* ignore */ }
    return total;
  }
}

module.exports = { TranslateCache, getCacheDir };
