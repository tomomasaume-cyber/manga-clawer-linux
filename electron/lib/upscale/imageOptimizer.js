'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');
const { warn, info } = require('../shared/logger');

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_IMAGE_INPUT_BYTES = 256 * 1024 * 1024;
const VALID_FORMATS = new Set(['original', 'jpg', 'jpeg', 'webp', 'png']);
const DARWIN_SYSTEM_SYMLINK_PARENTS = new Set(['/var', '/tmp', '/etc']);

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

async function isSymlinkAsync(p) {
  try {
    const st = await fs.promises.lstat(p);
    return st.isSymbolicLink();
  } catch {
    return false;
  }
}

async function isSafeRegularDirAsync(dirPath) {
  try {
    if (hasUnsafeParentDir(dirPath)) return false;
    const st = await fs.promises.lstat(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

async function ensureSafeDirAsync(dirPath, errorMessage) {
  if (hasUnsafeParentDir(dirPath)) {
    throw new Error(errorMessage);
  }
  try {
    const st = await fs.promises.lstat(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(errorMessage);
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
    await fs.promises.mkdir(dirPath, { recursive: true });
  }
  if (!(await isSafeRegularDirAsync(dirPath))) {
    throw new Error(errorMessage);
  }
}

function isSameFilePath(a, b) {
  const ra = path.resolve(String(a || ''));
  const rb = path.resolve(String(b || ''));
  if (process.platform === 'win32' || process.platform === 'darwin') {
    return ra.toLowerCase() === rb.toLowerCase();
  }
  return ra === rb;
}

async function copyFileAtomic(srcPath, destPath) {
  const destDir = path.dirname(destPath);
  if (
    hasUnsafeParentDir(srcPath)
    || hasUnsafeParentDir(destPath)
    || await isSymlinkAsync(srcPath)
    || await isSymlinkAsync(destPath)
    || !(await isSafeRegularDirAsync(destDir))
  ) {
    throw new Error('Refusing to copy through symlink or non-directory');
  }
  const tmpCopy = `${destPath}.copy_${process.pid}_${crypto.randomBytes(6).toString('hex')}`;
  try {
    await fs.promises.copyFile(srcPath, tmpCopy);
    if (await isSymlinkAsync(destPath) || !(await isSafeRegularDirAsync(destDir))) {
      throw new Error('Refusing to copy through symlink or non-directory');
    }
    await fs.promises.rename(tmpCopy, destPath);
  } catch (err) {
    try { await fs.promises.rm(tmpCopy, { force: true }); } catch {}
    throw err;
  }
}

/**
 * Optimizes an upscaled image (Caesium Engine).
 * Downscales dimensions (e.g. 80%, 75%) and compresses with high-fidelity algorithms (mozjpeg, webp, png9).
 * If sharp fails or file is invalid, safely falls back to standard file copy.
 *
 * @param {string} srcPath - Path to source image file
 * @param {string} destPath - Path to destination file
 * @param {Object} [options]
 * @param {boolean} [options.enabled=true] - Whether compression is enabled
 * @param {number} [options.resizeRatio=0.8] - Scale factor (e.g. 0.8 = 80%, 1.0 = 100% no dimension change)
 * @param {number} [options.quality=85] - Compression quality (1-100, default 85)
 * @param {string} [options.format='original'] - Target format ('original', 'jpg', 'webp', 'png')
 * @returns {Promise<{success: boolean, fallbackCopied?: boolean, originalBytes: number, optimizedBytes: number, savedBytes: number, savedPercent: number, width?: number, height?: number, error?: string}>}
 */
async function optimizeUpscaledImage(srcPath, destPath, options = {}) {
  if (
    typeof srcPath !== 'string'
    || CONTROL_CHAR_RE.test(srcPath)
    || !srcPath.trim()
    || typeof destPath !== 'string'
    || CONTROL_CHAR_RE.test(destPath)
    || !destPath.trim()
  ) {
    return {
      success: false,
      fallbackCopied: false,
      error: 'Invalid source or destination path',
      originalBytes: 0,
      optimizedBytes: 0,
      savedBytes: 0,
      savedPercent: 0,
    };
  }

  const opts = options && typeof options === 'object' ? options : {};
  const enabled = opts.enabled !== false;
  const parsedRatio = Number(opts.resizeRatio ?? 0.8);
  const resizeRatio = Number.isFinite(parsedRatio) ? parsedRatio : 0.8;
  const parsedQuality = Number(opts.quality ?? 85);
  const quality = Number.isFinite(parsedQuality) ? Math.max(1, Math.min(100, Math.round(parsedQuality))) : 85;
  const parsedMaxBytes = Number(opts.maxInputBytes);
  const inputLimit = Number.isFinite(parsedMaxBytes) && parsedMaxBytes > 0
    ? Math.min(MAX_IMAGE_INPUT_BYTES, Math.floor(parsedMaxBytes))
    : MAX_IMAGE_INPUT_BYTES;
  const cleanSrcPath = path.resolve(srcPath.trim());
  const cleanDestPath = path.resolve(destPath.trim());
  const samePath = isSameFilePath(cleanSrcPath, cleanDestPath);
  const destDir = path.dirname(cleanDestPath);

  if (
    hasUnsafeParentDir(cleanSrcPath)
    || hasUnsafeParentDir(cleanDestPath)
    || await isSymlinkAsync(cleanSrcPath)
    || await isSymlinkAsync(cleanDestPath)
    || await isSymlinkAsync(destDir)
  ) {
    return {
      success: false,
      fallbackCopied: false,
      error: 'Refusing to process symlinked path',
      originalBytes: 0,
      optimizedBytes: 0,
      savedBytes: 0,
      savedPercent: 0,
    };
  }

  let origStat;
  try {
    origStat = await fs.promises.lstat(cleanSrcPath);
    if (origStat.isSymbolicLink() || !origStat.isFile()) {
      return {
        success: false,
        fallbackCopied: false,
        error: 'Refusing to process non-regular source path',
        originalBytes: 0,
        optimizedBytes: 0,
        savedBytes: 0,
        savedPercent: 0,
      };
    }
    if (origStat.size > inputLimit) {
      return {
        success: false,
        fallbackCopied: false,
        error: 'Source image exceeds maximum size limit',
        originalBytes: origStat.size,
        optimizedBytes: 0,
        savedBytes: 0,
        savedPercent: 0,
      };
    }
  } catch (err) {
    origStat = { size: 0 };
  }

  // Ensure destination directory exists
  try {
    await ensureSafeDirAsync(destDir, 'Refusing to process symlinked or non-directory path');
  } catch (dirErr) {
    return {
      success: false,
      fallbackCopied: false,
      error: dirErr.message,
      originalBytes: origStat.size,
      optimizedBytes: 0,
      savedBytes: 0,
      savedPercent: 0,
    };
  }

  // If compression is disabled, perform straight copy (or no-op if identical file)
  if (!enabled) {
    if (samePath) {
      return {
        success: true,
        originalBytes: origStat.size,
        optimizedBytes: origStat.size,
        savedBytes: 0,
        savedPercent: 0,
      };
    }
    try {
      await copyFileAtomic(cleanSrcPath, cleanDestPath);
      const destStat = await fs.promises.stat(cleanDestPath);
      return {
        success: true,
        originalBytes: origStat.size,
        optimizedBytes: destStat.size,
        savedBytes: 0,
        savedPercent: 0,
      };
    } catch (err) {
      return {
        success: false,
        fallbackCopied: false,
        error: err.message,
        originalBytes: origStat.size,
        optimizedBytes: 0,
        savedBytes: 0,
        savedPercent: 0,
      };
    }
  }

  const tempDest = `${cleanDestPath}.tmp_${process.pid}_${crypto.randomBytes(6).toString('hex')}`;

  try {
    // Read to buffer first to avoid file-locking on Windows
    const inputBuffer = await fs.promises.readFile(cleanSrcPath);
    let pipeline = sharp(inputBuffer);
    const metadata = await pipeline.metadata();

    let targetWidth = metadata.width;
    let targetHeight = metadata.height;

    // Apply Lanczos3 downscaling if ratio is between 0 and 1.0
    if (resizeRatio > 0 && resizeRatio < 1.0 && targetWidth && targetHeight) {
      targetWidth = Math.max(1, Math.round(targetWidth * resizeRatio));
      targetHeight = Math.max(1, Math.round(targetHeight * resizeRatio));

      pipeline = pipeline.resize(targetWidth, targetHeight, {
        kernel: sharp.kernel.lanczos3,
        withoutEnlargement: true,
      });
    }

    // Determine target format from options or destination file extension
    const destExt = path.extname(cleanDestPath).toLowerCase();
    const rawOptFormat = String(opts.format || 'original').toLowerCase();
    const optFormat = VALID_FORMATS.has(rawOptFormat) ? rawOptFormat : 'original';
    let format = optFormat !== 'original' ? optFormat : destExt.replace('.', '');

    // WebP specification caps maximum dimension at 16383px; fallback to JPEG if exceeded
    if (format === 'webp' && (targetWidth > 16383 || targetHeight > 16383)) {
      format = 'jpg';
    }

    if (format === 'jpg' || format === 'jpeg') {
      pipeline = pipeline.jpeg({
        quality,
        mozjpeg: true,
        chromaSubsampling: '4:4:4',
      });
    } else if (format === 'webp') {
      pipeline = pipeline.webp({
        quality,
        effort: 4,
      });
    } else if (format === 'png') {
      pipeline = pipeline.png({
        compressionLevel: 9,
        effort: 7,
      });
    }

    // Atomic write to temporary file first, then rename to destination
    await pipeline.toFile(tempDest);
    if (await isSymlinkAsync(cleanDestPath) || !(await isSafeRegularDirAsync(destDir))) {
      throw new Error('Refusing to overwrite symlinked or non-directory path');
    }
    await fs.promises.rename(tempDest, cleanDestPath);

    const destStat = await fs.promises.stat(cleanDestPath);
    const savedBytes = Math.max(0, origStat.size - destStat.size);
    const savedPercent = origStat.size > 0 ? Math.round((savedBytes / origStat.size) * 100) : 0;

    return {
      success: true,
      originalBytes: origStat.size,
      optimizedBytes: destStat.size,
      savedBytes,
      savedPercent,
      width: targetWidth,
      height: targetHeight,
    };
  } catch (err) {
    try {
      if (fs.existsSync(tempDest)) {
        await fs.promises.unlink(tempDest);
      }
    } catch {}

    warn(`[CaesiumEngine] Failed to optimize image ${cleanSrcPath}: ${err.message}. Falling back.`);

    // If optimizing in-place and failed, destPath was never truncated because we wrote to tempDest!
    if (samePath) {
      return {
        success: false,
        fallbackCopied: true,
        error: err.message,
        originalBytes: origStat.size,
        optimizedBytes: origStat.size,
        savedBytes: 0,
        savedPercent: 0,
      };
    }

    try {
      await copyFileAtomic(cleanSrcPath, cleanDestPath);
      const destStat = await fs.promises.stat(cleanDestPath);
      return {
        success: false,
        fallbackCopied: true,
        error: err.message,
        originalBytes: origStat.size,
        optimizedBytes: destStat.size,
        savedBytes: 0,
        savedPercent: 0,
      };
    } catch (copyErr) {
      return {
        success: false,
        fallbackCopied: false,
        error: copyErr.message,
        originalBytes: origStat.size,
        optimizedBytes: 0,
        savedBytes: 0,
        savedPercent: 0,
      };
    }
  }
}

module.exports = {
  optimizeUpscaledImage,
  MAX_IMAGE_INPUT_BYTES,
};

