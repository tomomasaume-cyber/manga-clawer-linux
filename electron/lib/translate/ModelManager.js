/**
 * ModelManager — Quản lý download, cache, và load ONNX models.
 *
 * Tương tự Koharu: user tải model khi cần, cache tại local disk.
 * Models được tải từ HuggingFace Hub.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const axios = require('axios');
const crypto = require('crypto');
const logger = require('../shared/logger');

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_PATH_LENGTH = 4096;
const MAX_URL_LENGTH = 4096;
const MAX_MODEL_FILE_BYTES = 2 * 1024 * 1024 * 1024; // 2GB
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

function isSafeDirSync(targetPath) {
  if (hasUnsafeParentDir(targetPath)) return false;
  try {
    const st = fs.lstatSync(targetPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function isSafeFileSync(targetPath) {
  if (hasUnsafeParentDir(targetPath)) return false;
  try {
    const st = fs.lstatSync(targetPath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function parseIpv4Octets(hostname) {
  const parts = hostname.split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    octets.push(n);
  }
  return octets;
}

function isBlockedIpv4Octets(octets) {
  if (!octets) return false;
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

function isBlockedHost(hostname) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === 'metadata.google.internal' || host === 'metadata.goog') return true;
  const v4 = parseIpv4Octets(host);
  if (v4) return isBlockedIpv4Octets(v4);
  if (host === '::1' || host === '::' || host === '0:0:0:0:0:0:0:1' || host === '0:0:0:0:0:0:0:0') {
    return true;
  }
  if (/^f[cd][0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)) {
    return true;
  }
  if (host.startsWith('::ffff:')) {
    const tail = host.slice('::ffff:'.length);
    const mappedV4 = parseIpv4Octets(tail);
    if (mappedV4) return isBlockedIpv4Octets(mappedV4);
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(tail);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      return isBlockedIpv4Octets([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
    }
    return true;
  }
  return false;
}

function isSafePublicHttpsUrl(raw) {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  if (isBlockedHost(parsed.hostname)) return false;
  return true;
}

/** Thư mục cache mặc định. */
function getDefaultModelDir() {
  if (app && typeof app.getPath === 'function') {
    return path.join(app.getPath('userData'), 'models');
  }
  const baseDir = require('../shared/platformPaths').getFallbackUserDataDir();
  return path.join(baseDir, 'models');
}

const MODEL_ALIASES = {
  'koharu-rf-detr': 'comic-text-detector',
  'yolov5-manga': 'comic-text-detector',
  'paddleocr-vl-1.6': 'manga-ocr-base',
  'baberu-ocr': 'manga-ocr-base',
  'hayai-ocr': 'manga-ocr-base',
  'lama': 'lama-inpainting',
};

/**
 * Registry các model hỗ trợ.
 * Mỗi entry chứa metadata cần thiết để download và load.
 */
const MODEL_REGISTRY = {
  'comic-text-detector': {
    id: 'comic-text-detector',
    name: 'Comic Text Detector',
    description: 'Phát hiện vùng text và bong bóng hội thoại trong manga (ogkalu/comic-text-and-bubble-detector)',
    files: [
      {
        url: 'https://huggingface.co/ogkalu/comic-text-and-bubble-detector/resolve/main/detector.onnx',
        filename: 'detector.onnx',
        sizeBytes: 168_481_531, // ~168MB
      },
    ],
    purpose: 'detection',
  },
  'koharu-rf-detr': {
    id: 'koharu-rf-detr',
    name: 'Koharu Layout RF-DETR Seg 2XL',
    description: 'Phát hiện vùng text và bong bóng hội thoại chuẩn Koharu (RF-DETR Seg 2XL / Comic Text Detector)',
    aliasOf: 'comic-text-detector',
    files: [
      {
        url: 'https://huggingface.co/ogkalu/comic-text-and-bubble-detector/resolve/main/detector.onnx',
        filename: 'detector.onnx',
        sizeBytes: 168_481_531,
      },
    ],
    purpose: 'detection',
  },
  'yolov5-manga': {
    id: 'yolov5-manga',
    name: 'YOLOv5 Manga',
    description: 'Phát hiện vùng hội thoại Manga tối ưu hóa YOLOv5',
    aliasOf: 'comic-text-detector',
    files: [
      {
        url: 'https://huggingface.co/ogkalu/comic-text-and-bubble-detector/resolve/main/detector.onnx',
        filename: 'detector.onnx',
        sizeBytes: 168_481_531,
      },
    ],
    purpose: 'detection',
  },
  'manga-ocr-base': {
    id: 'manga-ocr-base',
    name: 'Manga OCR',
    description: 'Nhận diện chữ Nhật trong manga (hỗ trợ ngang/dọc, furigana)',
    files: [
      {
        url: 'https://huggingface.co/onnx-community/manga-ocr-base-ONNX/resolve/main/onnx/encoder_model_quantized.onnx',
        filename: 'encoder.onnx',
        sizeBytes: 86_967_767, // ~87MB
      },
      {
        url: 'https://huggingface.co/onnx-community/manga-ocr-base-ONNX/resolve/main/onnx/decoder_model_quantized.onnx',
        filename: 'decoder.onnx',
        sizeBytes: 29_627_936, // ~30MB
      },
      {
        url: 'https://huggingface.co/kha-white/manga-ocr-base/resolve/main/vocab.txt',
        filename: 'vocab.txt',
        sizeBytes: 24_072, // ~24KB
      },
    ],
    purpose: 'ocr',
  },
  'paddleocr-vl-1.6': {
    id: 'paddleocr-vl-1.6',
    name: 'PaddleOCR-VL 1.6',
    description: 'Nhận diện chữ Nhật/Manga siêu tốc chuẩn PaddleOCR-VL 1.6 (ONNX)',
    aliasOf: 'manga-ocr-base',
    files: [
      {
        url: 'https://huggingface.co/onnx-community/manga-ocr-base-ONNX/resolve/main/onnx/encoder_model_quantized.onnx',
        filename: 'encoder.onnx',
        sizeBytes: 86_967_767,
      },
      {
        url: 'https://huggingface.co/onnx-community/manga-ocr-base-ONNX/resolve/main/onnx/decoder_model_quantized.onnx',
        filename: 'decoder.onnx',
        sizeBytes: 29_627_936,
      },
      {
        url: 'https://huggingface.co/kha-white/manga-ocr-base/resolve/main/vocab.txt',
        filename: 'vocab.txt',
        sizeBytes: 24_072,
      },
    ],
    purpose: 'ocr',
  },
  'baberu-ocr': {
    id: 'baberu-ocr',
    name: 'Baberu OCR',
    description: 'Mô hình OCR Baberu nhận diện bong bóng thoại',
    aliasOf: 'manga-ocr-base',
    files: [
      {
        url: 'https://huggingface.co/onnx-community/manga-ocr-base-ONNX/resolve/main/onnx/encoder_model_quantized.onnx',
        filename: 'encoder.onnx',
        sizeBytes: 86_967_767,
      },
      {
        url: 'https://huggingface.co/onnx-community/manga-ocr-base-ONNX/resolve/main/onnx/decoder_model_quantized.onnx',
        filename: 'decoder.onnx',
        sizeBytes: 29_627_936,
      },
      {
        url: 'https://huggingface.co/kha-white/manga-ocr-base/resolve/main/vocab.txt',
        filename: 'vocab.txt',
        sizeBytes: 24_072,
      },
    ],
    purpose: 'ocr',
  },
  'hayai-ocr': {
    id: 'hayai-ocr',
    name: 'Hayai OCR',
    description: 'Mô hình Hayai OCR siêu nhẹ',
    aliasOf: 'manga-ocr-base',
    files: [
      {
        url: 'https://huggingface.co/onnx-community/manga-ocr-base-ONNX/resolve/main/onnx/encoder_model_quantized.onnx',
        filename: 'encoder.onnx',
        sizeBytes: 86_967_767,
      },
      {
        url: 'https://huggingface.co/onnx-community/manga-ocr-base-ONNX/resolve/main/onnx/decoder_model_quantized.onnx',
        filename: 'decoder.onnx',
        sizeBytes: 29_627_936,
      },
      {
        url: 'https://huggingface.co/kha-white/manga-ocr-base/resolve/main/vocab.txt',
        filename: 'vocab.txt',
        sizeBytes: 24_072,
      },
    ],
    purpose: 'ocr',
  },
  'lama-inpainting': {
    id: 'lama-inpainting',
    name: 'LaMa Inpainting',
    description: 'Xóa text gốc và phục hồi artwork (LaMa — Large Mask Inpainting)',
    files: [
      {
        url: 'https://huggingface.co/Carve/LaMa-ONNX/resolve/main/lama_fp32.onnx',
        filename: 'lama_fp32.onnx',
        sizeBytes: 208_044_816, // ~208MB
      },
    ],
    purpose: 'inpainting',
  },
  'lama': {
    id: 'lama',
    name: 'LaMa Inpainting',
    description: 'Xóa text gốc và phục hồi artwork (LaMa — Large Mask Inpainting)',
    aliasOf: 'lama-inpainting',
    files: [
      {
        url: 'https://huggingface.co/Carve/LaMa-ONNX/resolve/main/lama_fp32.onnx',
        filename: 'lama_fp32.onnx',
        sizeBytes: 208_044_816,
      },
    ],
    purpose: 'inpainting',
  },
};

class ModelManager {
  /**
   * @param {string} [modelDir] — thư mục lưu models, mặc định ~/.manga-crawler/models
   */
  constructor(modelDir) {
    if (modelDir !== undefined) {
      if (
        typeof modelDir !== 'string'
        || CONTROL_CHAR_RE.test(modelDir)
        || !modelDir.trim()
        || modelDir.trim().length > MAX_PATH_LENGTH
      ) {
        throw new Error('Thư mục models không hợp lệ.');
      }
    }
    const rawDir = modelDir !== undefined ? modelDir.trim() : getDefaultModelDir();
    if (isSymlinkOnDisk(rawDir) || hasUnsafeParentDir(rawDir)) {
      throw new Error('Thư mục models không được phép là symlink.');
    }
    this._modelDir = path.resolve(rawDir);
    this._sessions = new Map(); // model-id → InferenceSession (lazy)
    this._downloadAbortControllers = new Map();
    this._activeDownloads = new Map();
  }

  /** Trả về thư mục cache models. */
  get modelDir() {
    return this._modelDir;
  }

  _resolveCanonicalModelId(modelId) {
    if (typeof modelId !== 'string') return null;
    const id = modelId.trim();
    if (!id) return null;
    const aliased = Object.prototype.hasOwnProperty.call(MODEL_ALIASES, id) ? MODEL_ALIASES[id] : id;
    if (Object.prototype.hasOwnProperty.call(MODEL_REGISTRY, aliased)) {
      return aliased;
    }
    return null;
  }

  _getRegisteredModelEntry(modelId) {
    const canonicalId = this._resolveCanonicalModelId(modelId);
    if (!canonicalId) return null;
    return { canonicalId, info: MODEL_REGISTRY[canonicalId] };
  }

  _resolveContainedModelDir(canonicalId) {
    const rootAbs = path.resolve(String(this._modelDir || ''));
    const dirAbs = path.resolve(rootAbs, canonicalId);
    const rel = path.relative(rootAbs, dirAbs);
    if (rel !== canonicalId) {
      throw new Error(`Invalid model directory for ${canonicalId}`);
    }
    return dirAbs;
  }

  /** Danh sách tất cả model trong registry. */
  listRegisteredModels() {
    return Object.values(MODEL_REGISTRY)
      .filter((m) => !m.aliasOf)
      .map((m) => {
        const modelDir = path.join(this._modelDir, m.id);
        const dirSafe = !isSymlinkOnDisk(this._modelDir) && isSafeDirSync(modelDir);
        return {
          ...m,
          installed: this.isModelInstalled(m.id),
          diskSize: this._getModelDiskSize(m.id),
          installDir: modelDir,
          files: m.files.map((f) => {
            let isInstalled = dirSafe && isSafeFileSync(path.join(modelDir, f.filename));
            if (!isInstalled && dirSafe) {
              if (m.id === 'comic-text-detector' && (isSafeFileSync(path.join(modelDir, 'model.onnx')) || isSafeFileSync(path.join(modelDir, 'detector_int8.onnx')))) {
                isInstalled = true;
              } else if (f.filename === 'encoder.onnx' && (isSafeFileSync(path.join(modelDir, 'encoder_model_quantized.onnx')) || isSafeFileSync(path.join(modelDir, 'encoder_model.onnx')))) {
                isInstalled = true;
              } else if (f.filename === 'decoder.onnx' && (isSafeFileSync(path.join(modelDir, 'decoder_model_quantized.onnx')) || isSafeFileSync(path.join(modelDir, 'decoder_model.onnx')))) {
                isInstalled = true;
              } else if (f.filename === 'vocab.txt' && isSafeFileSync(path.join(modelDir, 'vocab.txt'))) {
                isInstalled = true;
              }
            }
            if (!isInstalled && f.filename === 'vocab.txt' && isSafeFileSync(path.join(__dirname, 'assets/vocab.txt'))) {
              isInstalled = true;
            }
            return {
              ...f,
              installed: isInstalled,
              filePath: path.join(modelDir, f.filename),
            };
          }),
        };
      });
  }

  /**
   * Import file model thủ công từ một file trên máy tính.
   * @param {string} modelId
   * @param {string} sourceFilePath
   * @param {string} [targetFilename]
   * @returns {Promise<{success: boolean, filename: string, destPath: string, installed: boolean}>}
   */
  async importModelFile(modelId, sourceFilePath, targetFilename) {
    const entry = this._getRegisteredModelEntry(modelId);
    if (!entry) throw new Error(`Model không tồn tại: ${modelId}`);
    const { canonicalId: targetId, info } = entry;
    if (!isSafeAbsPath(sourceFilePath)) {
      throw new Error(`Đường dẫn file nguồn không hợp lệ: ${sourceFilePath}`);
    }
    const cleanSource = sourceFilePath.trim();
    if (hasUnsafeParentDir(cleanSource)) {
      throw new Error('File nguồn không hợp lệ (không hỗ trợ symlink).');
    }
    let srcStat;
    try {
      srcStat = fs.lstatSync(cleanSource);
    } catch {
      throw new Error(`File nguồn không tồn tại: ${cleanSource}`);
    }
    if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
      throw new Error('File nguồn không hợp lệ (không hỗ trợ symlink).');
    }
    if (srcStat.size <= 0 || srcStat.size > MAX_MODEL_FILE_BYTES) {
      throw new Error('Kích thước file nguồn không hợp lệ.');
    }

    const dir = this._resolveContainedModelDir(targetId);
    if (
      isSymlinkOnDisk(this._modelDir) ||
      isSymlinkOnDisk(dir) ||
      hasUnsafeParentDir(this._modelDir) ||
      hasUnsafeParentDir(dir)
    ) {
      throw new Error('Thư mục model không được phép là symlink.');
    }
    fs.mkdirSync(dir, { recursive: true });
    if (
      isSymlinkOnDisk(this._modelDir) ||
      isSymlinkOnDisk(dir) ||
      hasUnsafeParentDir(this._modelDir) ||
      hasUnsafeParentDir(dir)
    ) {
      throw new Error('Thư mục model không được phép là symlink.');
    }

    let destFilename = targetFilename;
    if (destFilename) {
      if (!info.files.some((f) => f.filename === destFilename)) {
        throw new Error(
          `File ${destFilename} không thuộc model ${info.name}. Các file hợp lệ: ${info.files.map((f) => f.filename).join(', ')}`
        );
      }
    } else {
      if (info.files.length === 1) {
        destFilename = info.files[0].filename;
      } else {
        const base = path.basename(cleanSource).toLowerCase();
        const matched = info.files.find((f) =>
          base.includes(f.filename.toLowerCase().replace('.onnx', ''))
        );
        if (matched) {
          destFilename = matched.filename;
        } else {
          const exact = info.files.find((f) => f.filename.toLowerCase() === base);
          if (exact) {
            destFilename = exact.filename;
          } else {
            throw new Error(
              `Không xác định được file đích cho model "${info.name}". Các file yêu cầu: ${info.files.map((f) => f.filename).join(', ')}`
            );
          }
        }
      }
    }

    const destPath = path.join(dir, destFilename);
    if (isSymlinkOnDisk(destPath)) {
      throw new Error('File đích model không được phép là symlink.');
    }
    const tmpPath = `${destPath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    try {
      const tmpFd = fs.openSync(tmpPath, 'wx', 0o600);
      fs.closeSync(tmpFd);
      fs.copyFileSync(cleanSource, tmpPath);
      if (isSymlinkOnDisk(dir) || isSymlinkOnDisk(destPath) || hasUnsafeParentDir(destPath)) {
        throw new Error('File đích model không được phép là symlink.');
      }
      fs.renameSync(tmpPath, destPath);
    } catch (err) {
      try { fs.rmSync(tmpPath, { force: true }); } catch {}
      throw err;
    }
    logger.info(`[ModelManager] Imported ${destFilename} for ${targetId} from ${cleanSource}`);

    return {
      success: true,
      filename: destFilename,
      destPath,
      installed: this.isModelInstalled(targetId),
    };
  }

  /** Kiểm tra model đã tải về chưa. */
  isModelInstalled(modelId) {
    if (isSymlinkOnDisk(this._modelDir) || hasUnsafeParentDir(this._modelDir)) return false;
    const entry = this._getRegisteredModelEntry(modelId);
    if (!entry) return false;
    const { canonicalId: targetId, info } = entry;
    const candidateDirs = [this._resolveContainedModelDir(targetId)];
    if (typeof modelId === 'string' && modelId.trim() !== targetId && !modelId.includes('..') && !modelId.includes('/') && !modelId.includes('\\')) {
      candidateDirs.unshift(path.join(this._modelDir, modelId.trim()));
    }
    return candidateDirs.some((dir) => {
      if (!isSafeDirSync(dir)) return false;
      return info.files.every((f) => {
        if (isSafeFileSync(path.join(dir, f.filename))) return true;
        if (targetId === 'comic-text-detector' || modelId === 'comic-text-detector') {
          if (isSafeFileSync(path.join(dir, 'model.onnx')) || isSafeFileSync(path.join(dir, 'detector_int8.onnx'))) return true;
        }
        if (f.filename === 'encoder.onnx') {
          if (isSafeFileSync(path.join(dir, 'encoder_model_quantized.onnx')) || isSafeFileSync(path.join(dir, 'encoder_model.onnx'))) return true;
        }
        if (f.filename === 'decoder.onnx') {
          if (isSafeFileSync(path.join(dir, 'decoder_model_quantized.onnx')) || isSafeFileSync(path.join(dir, 'decoder_model.onnx'))) return true;
        }
        if (f.filename === 'vocab.txt') {
          if (isSafeFileSync(path.join(dir, 'vocab.txt')) || isSafeFileSync(path.join(__dirname, 'assets/vocab.txt'))) return true;
        }
        return false;
      });
    });
  }

  /** Đường dẫn tới file model chính (file đầu tiên). */
  getModelPath(modelId, filename) {
    const entry = this._getRegisteredModelEntry(modelId);
    if (!entry) throw new Error(`Unknown model: ${modelId}`);
    const { canonicalId: targetId, info } = entry;
    let fn = info.files[0].filename;
    if (filename !== undefined) {
      if (
        typeof filename !== 'string'
        || CONTROL_CHAR_RE.test(filename)
        || !filename.trim()
        || filename.includes('/')
        || filename.includes('\\')
        || filename.includes('..')
      ) {
        throw new Error(`Invalid model filename: ${filename}`);
      }
      fn = filename.trim();
    }

    const candidateDirs = [this._resolveContainedModelDir(targetId)];
    if (typeof modelId === 'string' && modelId.trim() !== targetId) {
      candidateDirs.unshift(path.join(this._modelDir, modelId.trim()));
    }

    for (const dir of candidateDirs) {
      if (!isSafeDirSync(dir)) continue;
      const p = path.join(dir, fn);
      if (isSafeFileSync(p)) return p;
      if (targetId === 'comic-text-detector' || modelId === 'comic-text-detector') {
        for (const alt of ['detector.onnx', 'model.onnx', 'detector_int8.onnx']) {
          if (isSafeFileSync(path.join(dir, alt))) return path.join(dir, alt);
        }
      }
    }
    return path.join(this._resolveContainedModelDir(targetId), fn);
  }

  /** Trả về tất cả file paths của model. */
  getModelPaths(modelId) {
    const entry = this._getRegisteredModelEntry(modelId);
    if (!entry) throw new Error(`Unknown model: ${modelId}`);
    const { canonicalId: targetId, info } = entry;

    const candidateDirs = [this._resolveContainedModelDir(targetId)];
    if (typeof modelId === 'string' && modelId.trim() !== targetId) {
      candidateDirs.unshift(path.join(this._modelDir, modelId.trim()));
    }

    const activeDir = candidateDirs.find((d) => isSafeDirSync(d)) || path.join(this._modelDir, targetId);
    const paths = {};
    for (const f of info.files) {
      let resolved = path.join(activeDir, f.filename);
      if (!isSafeFileSync(resolved)) {
        for (const dir of candidateDirs) {
          if (!isSafeDirSync(dir)) continue;
          if (isSafeFileSync(path.join(dir, f.filename))) {
            resolved = path.join(dir, f.filename);
            break;
          }
          if (f.filename === 'encoder.onnx') {
            for (const alt of ['encoder_model_quantized.onnx', 'encoder_model.onnx']) {
              if (isSafeFileSync(path.join(dir, alt))) { resolved = path.join(dir, alt); break; }
            }
          } else if (f.filename === 'decoder.onnx') {
            for (const alt of ['decoder_model_quantized.onnx', 'decoder_model.onnx']) {
              if (isSafeFileSync(path.join(dir, alt))) { resolved = path.join(dir, alt); break; }
            }
          }
          if (isSafeFileSync(resolved)) break;
        }
      }
      if (f.filename === 'vocab.txt' && !isSafeFileSync(resolved)) {
        const bundled = path.join(__dirname, 'assets/vocab.txt');
        if (isSafeFileSync(bundled)) resolved = bundled;
      }
      paths[f.filename] = resolved;
    }
    return paths;
  }

  /**
   * Download model nếu chưa có. Trả về khi model sẵn sàng.
   * @param {string} modelId
   * @param {(progress: {modelId: string, file: string, downloaded: number, total: number, percent: number}) => void} [onProgress]
   * @returns {Promise<void>}
   */
  async ensureModel(modelId, onProgress) {
    if (this.isModelInstalled(modelId)) return;
    const targetId = this._resolveCanonicalModelId(modelId);
    if (!targetId) throw new Error(`Unknown model: ${modelId}`);
    await this.downloadModel(targetId, onProgress);
  }

  /**
   * Download model (force re-download nếu đã có).
   * Hỗ trợ tải song song nhiều model khác nhau, đồng thời chống duplicate cùng 1 model.
   * @param {string} modelId
   * @param {(progress: object) => void} [onProgress]
   */
  async downloadModel(modelId, onProgress) {
    const targetId = this._resolveCanonicalModelId(modelId);
    if (!targetId) throw new Error(`Unknown model: ${modelId}`);
    if (this._activeDownloads.has(targetId)) {
      return this._activeDownloads.get(targetId);
    }
    const p = this._executeDownloadModel(targetId, onProgress);
    this._activeDownloads.set(targetId, p);
    try {
      await p;
    } finally {
      this._activeDownloads.delete(targetId);
    }
  }

  async _executeDownloadModel(modelId, onProgress) {
    const entry = this._getRegisteredModelEntry(modelId);
    if (!entry) throw new Error(`Unknown model: ${modelId}`);
    const { canonicalId, info } = entry;

    const dir = this._resolveContainedModelDir(canonicalId);
    if (
      isSymlinkOnDisk(this._modelDir) ||
      isSymlinkOnDisk(dir) ||
      hasUnsafeParentDir(this._modelDir) ||
      hasUnsafeParentDir(dir)
    ) {
      throw new Error(`Thư mục model không được phép là symlink: ${canonicalId}`);
    }
    fs.mkdirSync(dir, { recursive: true });
    if (
      isSymlinkOnDisk(this._modelDir) ||
      isSymlinkOnDisk(dir) ||
      hasUnsafeParentDir(this._modelDir) ||
      hasUnsafeParentDir(dir)
    ) {
      throw new Error(`Thư mục model không được phép là symlink: ${canonicalId}`);
    }

    for (const fileSpec of info.files) {
      if (!isSafePublicHttpsUrl(fileSpec.url)) {
        throw new Error(`URL tải model không hợp lệ: ${fileSpec.filename}`);
      }
      const destPath = path.join(dir, fileSpec.filename);
      if (isSymlinkOnDisk(destPath)) {
        throw new Error(`File đích model không được phép là symlink: ${fileSpec.filename}`);
      }
      const tmpPath = `${destPath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;

      const abortController = new AbortController();
      this._downloadAbortControllers.set(canonicalId, abortController);

      try {
        logger.info(`[ModelManager] Downloading ${canonicalId}/${fileSpec.filename}...`);

        const response = await axios.get(fileSpec.url, {
          responseType: 'stream',
          signal: abortController.signal,
          headers: { 'User-Agent': 'MangaCrawler/1.0' },
          timeout: 30_000,
        });

        const finalUrl = response?.request?.res?.responseUrl;
        if (finalUrl && !isSafePublicHttpsUrl(finalUrl)) {
          try { response.data?.destroy?.(); } catch {}
          throw new Error('Blocked unsafe redirect while downloading model');
        }

        const total = parseInt(response.headers['content-length'] || fileSpec.sizeBytes, 10);
        if (Number.isFinite(total) && total > MAX_MODEL_FILE_BYTES) {
          try { response.data?.destroy?.(); } catch {}
          throw new Error(`Model file size exceeds limit (${MAX_MODEL_FILE_BYTES} bytes)`);
        }
        let downloaded = 0;

        const writer = fs.createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 });

        await new Promise((resolve, reject) => {
          let settled = false;
          const finishFail = (err) => {
            if (settled) return;
            settled = true;
            try { response.data?.destroy?.(); } catch { /* ignore */ }
            if (writer.closed) {
              try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
              reject(err);
              return;
            }
            writer.once('close', () => {
              try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
              reject(err);
            });
            try {
              writer.destroy();
            } catch {
              try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
              reject(err);
            }
          };

          writer.on('error', finishFail);
          response.data.on('error', finishFail);
          writer.on('finish', () => {
            if (settled) return;
            settled = true;
            resolve();
          });
          response.data.on('data', (chunk) => {
            if (settled) return;
            downloaded += chunk.length;
            if (downloaded > MAX_MODEL_FILE_BYTES) {
              finishFail(new Error(`Model stream exceeded max size (${MAX_MODEL_FILE_BYTES} bytes)`));
              return;
            }
            if (onProgress) {
              onProgress({
                modelId: canonicalId,
                file: fileSpec.filename,
                downloaded,
                total,
                percent: total > 0 ? Math.round((downloaded / total) * 100) : 0,
              });
            }
          });
          response.data.pipe(writer);
        });

        if (isSymlinkOnDisk(destPath)) {
          throw new Error(`File đích model không được phép là symlink: ${fileSpec.filename}`);
        }
        // Rename tmp → final
        fs.renameSync(tmpPath, destPath);
        logger.info(`[ModelManager] Downloaded ${canonicalId}/${fileSpec.filename} (${(downloaded / 1e6).toFixed(1)}MB)`);
      } catch (err) {
        // Cleanup tmp file on error
        try { fs.rmSync(tmpPath, { force: true }); } catch (_) { /* ignore */ }
        this._downloadAbortControllers.delete(canonicalId);

        if (axios.isCancel(err)) {
          throw new Error(`Download cancelled: ${canonicalId}`);
        }
        throw new Error(`Failed to download ${canonicalId}/${fileSpec.filename}: ${err.message}`);
      }
    }

    this._downloadAbortControllers.delete(canonicalId);
  }

  /** Hủy download đang chạy. */
  cancelDownload(modelId) {
    const targetId = this._resolveCanonicalModelId(modelId);
    if (!targetId) return;
    const ctrl = this._downloadAbortControllers.get(targetId);
    if (ctrl) {
      ctrl.abort();
      this._downloadAbortControllers.delete(targetId);
    }
    this._activeDownloads.delete(targetId);
  }

  /** Xóa model đã cache. */
  async deleteModel(modelId) {
    const targetId = this._resolveCanonicalModelId(modelId);
    if (!targetId) {
      throw new Error(`Unknown model: ${modelId}`);
    }
    const dir = this._resolveContainedModelDir(targetId);
    if (isSymlinkOnDisk(this._modelDir) || isSymlinkOnDisk(dir)) {
      throw new Error(`Refusing to delete symlinked model directory: ${targetId}`);
    }
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      logger.info(`[ModelManager] Deleted model: ${targetId}`);
    }
    // Dispose session nếu đang load
    const session = this._sessions.get(targetId);
    if (session) {
      try { await session.release(); } catch (_) { /* ignore */ }
      this._sessions.delete(targetId);
    }
  }

  /** Kích thước model trên disk (bytes). */
  _getModelDiskSize(modelId) {
    const entry = this._getRegisteredModelEntry(modelId);
    if (!entry) return 0;
    const targetId = entry.canonicalId;
    const dir = this._resolveContainedModelDir(targetId);
    if (isSymlinkOnDisk(dir) || !fs.existsSync(dir)) return 0;
    let total = 0;
    try {
      const names = fs.readdirSync(dir);
      for (const fn of names) {
        if (fn.endsWith('.onnx')) {
          try {
            const st = fs.lstatSync(path.join(dir, fn));
            if (!st.isSymbolicLink() && st.isFile()) {
              total += st.size;
            }
          } catch (_) {}
        }
      }
    } catch (_) {}
    return total;
  }

  /** Trả về model info từ registry. */
  getModelInfo(modelId) {
    const entry = this._getRegisteredModelEntry(modelId);
    return entry ? entry.info : null;
  }

  /** Tổng kích thước tất cả model đã tải (bytes). */
  getTotalDiskUsage() {
    let total = 0;
    for (const [id, m] of Object.entries(MODEL_REGISTRY)) {
      if (!m.aliasOf) {
        total += this._getModelDiskSize(id);
      }
    }
    return total;
  }
}

module.exports = { ModelManager, MODEL_REGISTRY, getDefaultModelDir };
