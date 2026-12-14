'use strict';

const crypto = require('crypto');
const Jimp = require('jimp');
const fs = require('fs');
const os = require('os');
const path = require('path');
const logger = require('../../shared/logger').createLogger('RotateDoublePage');

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_IMAGE_FILE_BYTES = 100 * 1024 * 1024;
const SAFE_TEMP_PREFIX_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const DARWIN_SYSTEM_SYMLINK_PARENTS = new Set(['/var', '/tmp', '/etc']);

function isSymlinkSync(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function hasControlChars(val) {
  return typeof val === 'string' && CONTROL_CHAR_RE.test(val);
}

function hasUnsafeParentDir(targetPath) {
  let cur = path.dirname(path.resolve(targetPath));
  while (true) {
    if (!((process.platform === 'darwin' || os.type() === 'Darwin') && DARWIN_SYSTEM_SYMLINK_PARENTS.has(cur))) {
      try {
        const st = fs.lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) return true;
      } catch (err) {
        if (!err || err.code !== 'ENOENT') return true;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

async function assertSafeInputFile(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim() || hasControlChars(filePath)) {
    throw new Error('Đường dẫn ảnh không hợp lệ');
  }
  const clean = filePath.trim();
  if (hasUnsafeParentDir(clean)) {
    throw new Error('Refusing symlink or non-regular input file');
  }
  const st = await fs.promises.lstat(clean);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('Refusing symlink or non-regular input file');
  }
  if (st.size > MAX_IMAGE_FILE_BYTES) {
    throw new Error('Input image exceeds maximum allowed size');
  }
  return st;
}

async function assertSafeOutputTarget(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || hasControlChars(targetPath)) {
    throw new Error('Đường dẫn ảnh đầu ra không hợp lệ');
  }
  if (isSymlinkSync(path.dirname(targetPath)) || hasUnsafeParentDir(targetPath)) {
    throw new Error('Refusing symlink output directory');
  }
  let st = null;
  try {
    st = await fs.promises.lstat(targetPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error('Refusing to overwrite symlink output target');
  }
}

let _sharp = null;
function getSharp() {
  if (_sharp === null) {
    try {
      _sharp = require('sharp');
    } catch (_) {
      _sharp = false;
    }
  }
  return _sharp || null;
}

/**
 * Phát hiện xem ảnh có phải trang đôi (spread) không dựa trên tỷ lệ khung hình.
 * Trang đôi thường có width > height và tỷ lệ >= 1.2 (landscape).
 *
 * @param {number} width
 * @param {number} height
 * @param {number} [threshold=1.2] - Ngưỡng tỷ lệ width/height để coi là trang đôi
 * @returns {boolean}
 */
function isDoublePage(width, height, threshold = 1.2) {
  if (width <= 0 || height <= 0) return false;
  const ratio = width / height;
  return ratio >= threshold;
}

/**
 * Xoay ảnh 90 độ ngược chiều kim đồng hồ (counter-clockwise) và lưu vào file mới.
 *
 * @param {string} inputPath - Đường dẫn file ảnh gốc
 * @param {string} outputPath - Đường dẫn file ảnh đầu ra
 * @returns {Promise<void>}
 */
function safeTempImagePath(outputPath) {
  const ext = path.extname(outputPath) || '.jpg';
  return `${outputPath}.part-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;
}

async function rotateImage90Clockwise(inputPath, outputPath) {
  await assertSafeInputFile(inputPath);
  await assertSafeOutputTarget(outputPath);
  const sharp = getSharp();
  const tmpPath = safeTempImagePath(outputPath);
  try {
    if (sharp) {
      await sharp(inputPath).rotate(270).toFile(tmpPath);
      await assertSafeOutputTarget(outputPath);
      fs.renameSync(tmpPath, outputPath);
      return;
    }
    const image = await Jimp.read(inputPath);
    image.rotate(90);
    await new Promise((resolve, reject) => {
      image.write(tmpPath, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
    await assertSafeOutputTarget(outputPath);
    fs.renameSync(tmpPath, outputPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {}
    throw err;
  }
}

const SUPPORTED_IMAGE_EXTS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.avif', '.gif', '.bmp', '.tiff', '.tif'
]);

function isSupportedImageFile(filePath) {
  if (!filePath || typeof filePath !== 'string' || hasControlChars(filePath)) return false;
  const ext = path.extname(filePath).toLowerCase();
  return SUPPORTED_IMAGE_EXTS.has(ext);
}

/**
 * Kiểm tra và xoay ảnh nếu là trang đôi.
 * Trả về true nếu đã xoay, false nếu không xoay.
 *
 * @param {string} inputPath
 * @param {string} outputPath
 * @param {object} [options]
 * @param {number} [options.threshold=1.2] - Ngưỡng tỷ lệ để coi là trang đôi
 * @returns {Promise<boolean>} - true nếu đã xoay
 */
async function processImageForDoublePageRotation(inputPath, outputPath, options = {}) {
  await assertSafeInputFile(inputPath);
  await assertSafeOutputTarget(outputPath);
  const opts = options && typeof options === 'object' ? options : {};

  if (!isSupportedImageFile(inputPath)) {
    if (path.resolve(inputPath) !== path.resolve(outputPath)) {
      await assertSafeOutputTarget(outputPath);
      try {
        fs.copyFileSync(inputPath, outputPath);
      } catch (_) {}
    }
    return false;
  }

  const threshold = typeof opts.threshold === 'number' && Number.isFinite(opts.threshold) && opts.threshold > 0
    ? opts.threshold
    : 1.2;
  const sharp = getSharp();

  if (sharp) {
    const tmpPath = safeTempImagePath(outputPath);
    try {
      const meta = await sharp(inputPath).metadata();
      const width = meta.width || 0;
      const height = meta.height || 0;
      const ratio = width > 0 && height > 0 ? width / height : 0;

      logger.debug(` ${path.basename(inputPath)}: ${width}×${height} (ratio: ${ratio.toFixed(2)})`);

      if (isDoublePage(width, height, threshold)) {
        logger.debug(`  → Rotating 90° counter-clockwise (threshold: ${threshold}) via sharp`);
        await sharp(inputPath).rotate(270).toFile(tmpPath);
        await assertSafeOutputTarget(outputPath);
        fs.renameSync(tmpPath, outputPath);
        return true;
      }

      if (path.resolve(inputPath) !== path.resolve(outputPath)) {
        await assertSafeOutputTarget(outputPath);
        fs.copyFileSync(inputPath, outputPath);
      }
      return false;
    } catch (error) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {}
      logger.error(`Error processing ${path.basename(inputPath)} with sharp:`, error.message);
      if (path.resolve(inputPath) !== path.resolve(outputPath)) {
        try {
          await assertSafeOutputTarget(outputPath);
          fs.copyFileSync(inputPath, outputPath);
        } catch (_) {}
      }
      throw new Error(`Lỗi xử lý ảnh ${path.basename(inputPath)}: ${error.message}`);
    }
  }

  // Fallback to Jimp (for environments without sharp)
  const tmpPath = safeTempImagePath(outputPath);
  try {
    const image = await Jimp.read(inputPath);
    const width = image.bitmap.width;
    const height = image.bitmap.height;
    const ratio = width > 0 && height > 0 ? width / height : 0;

    logger.debug(` ${path.basename(inputPath)}: ${width}×${height} (ratio: ${ratio.toFixed(2)})`);

    if (isDoublePage(width, height, threshold)) {
      logger.debug(`  → Rotating 90° counter-clockwise (threshold: ${threshold}) via Jimp`);
      image.rotate(90);

      await new Promise((resolve, reject) => {
        image.write(tmpPath, (err) => {
          if (err) reject(err);
          else resolve();
        });
      });
      await assertSafeOutputTarget(outputPath);
      fs.renameSync(tmpPath, outputPath);
      return true;
    }

    if (path.resolve(inputPath) !== path.resolve(outputPath)) {
      await assertSafeOutputTarget(outputPath);
      fs.copyFileSync(inputPath, outputPath);
    }
    return false;
  } catch (error) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {}
    logger.error(`Error processing ${path.basename(inputPath)}:`, error.message);
    if (path.resolve(inputPath) !== path.resolve(outputPath)) {
      try {
        await assertSafeOutputTarget(outputPath);
        fs.copyFileSync(inputPath, outputPath);
      } catch (copyErr) {
        logger.error(`Failed to copy fallback:`, copyErr.message);
      }
    }
    throw new Error(`Lỗi xử lý ảnh ${path.basename(inputPath)}: ${error.message}`);
  }
}

/**
 * Tạo thư mục tạm để xử lý xoay trang đôi.
 */
function createTempProcessingDir(prefix = 'manga-rotate-') {
  if (typeof prefix !== 'string' || !SAFE_TEMP_PREFIX_RE.test(prefix) || prefix.includes('..')) {
    throw new Error('Invalid temp directory prefix');
  }
  const baseDir = path.join(os.tmpdir(), 'manga-rotate-temp');
  if (isSymlinkSync(baseDir) || hasUnsafeParentDir(baseDir)) {
    throw new Error('Refusing symlink temp directory');
  }
  if (!fs.existsSync(baseDir)) {
    fs.mkdirSync(baseDir, { recursive: true });
  }
  if (isSymlinkSync(baseDir) || hasUnsafeParentDir(baseDir)) {
    throw new Error('Refusing symlink temp directory');
  }
  return fs.mkdtempSync(path.join(baseDir, prefix));
}

/**
 * Xử lý xoay trang đôi cho danh sách ảnh (dùng chung cho CBZ, PDF, EPUB, MOBI).
 *
 * @param {Array<{full?: string, path?: string, title?: string, baseName?: string, ext?: string}>} allItems
 * @param {boolean} rotateDoublePage
 * @param {number} [rotateThreshold=1.2]
 * @param {Function} [onProgress]
 * @returns {Promise<{processedItems: Array, tempDir: string|null, rotatedCount: number}>}
 */
async function processRotateDoublePage(allItems, rotateDoublePage, rotateThreshold = 1.2, onProgress) {
  if (!rotateDoublePage || !Array.isArray(allItems) || !allItems.length) {
    return { processedItems: allItems, tempDir: null, rotatedCount: 0 };
  }

  logger.debug(`Rotate double-page enabled (threshold: ${rotateThreshold})`);
  const tempDir = createTempProcessingDir();
  const processedItems = [];
  let rotatedCount = 0;

  for (let i = 0; i < allItems.length; i++) {
    const item = allItems[i];
    if (!item || typeof item !== 'object') continue;
    const srcPath = item.full || item.path || '';

    if (!isSupportedImageFile(srcPath)) {
      processedItems.push(item);
      continue;
    }

    const rawExt = String(item.ext || path.extname(srcPath) || '.jpg').trim().toLowerCase();
    const ext = SUPPORTED_IMAGE_EXTS.has(rawExt) ? rawExt : '.jpg';
    const tempOutput = path.join(tempDir, `${i}${ext}`);

    try {
      const wasRotated = await processImageForDoublePageRotation(srcPath, tempOutput, { threshold: rotateThreshold });
      if (wasRotated) rotatedCount++;
      processedItems.push({
        ...item,
        full: tempOutput,
        path: tempOutput,
      });
      onProgress?.({
        done: i + 1,
        total: allItems.length,
        label: `${item.title || path.basename(srcPath)} (${i + 1}/${allItems.length})`,
        rotated: rotatedCount,
      });
    } catch (e) {
      logger.error(`Failed to process ${path.basename(srcPath)}:`, e.message);
      processedItems.push(item);
    }
  }

  return { processedItems, tempDir, rotatedCount };
}

/**
 * Xử lý batch nhiều ảnh với callback tiến độ.
 *
 * @param {Array<{input: string, output: string}>} items
 * @param {object} [options]
 * @param {number} [options.threshold=1.2]
 * @param {(progress: {done: number, total: number, rotated: number}) => void} [options.onProgress]
 * @returns {Promise<{total: number, rotated: number}>}
 */
async function processBatchImages(items, options = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    return { total: 0, rotated: 0 };
  }
  const opts = options && typeof options === 'object' ? options : {};
  const threshold = opts.threshold || 1.2;
  const onProgress = opts.onProgress;

  let rotatedCount = 0;
  const total = items.length;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || typeof item !== 'object') continue;
    const wasRotated = await processImageForDoublePageRotation(
      item.input,
      item.output,
      { threshold }
    );

    if (wasRotated) {
      rotatedCount++;
    }

    if (onProgress) {
      onProgress({ done: i + 1, total, rotated: rotatedCount });
    }
  }

  return { total, rotated: rotatedCount };
}

module.exports = {
  isDoublePage,
  rotateImage90Clockwise,
  processImageForDoublePageRotation,
  processBatchImages,
  processRotateDoublePage,
  createTempProcessingDir,
};
