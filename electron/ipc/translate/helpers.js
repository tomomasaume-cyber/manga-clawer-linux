'use strict';

const fs = require('fs');
const path = require('path');

const {
  removeHandlerSafe,
  resolveLiveWindow,
  isWebContentsAlive,
  showOpenDialogSafe,
  showSaveDialogSafe,
} = require('../ipcGuards');

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_PATH_LENGTH = 4096;
const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
const MAX_BASE64_LENGTH = 70 * 1024 * 1024;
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
  '.svg',
]);
const DATA_IMAGE_URL_RE = /^data:image\/[a-zA-Z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)$/i;

function isSafeAbsPath(raw) {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_PATH_LENGTH) return false;
  return path.isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed);
}

function readSafeImageFile(rawPath) {
  if (!isSafeAbsPath(rawPath)) {
    throw new Error('Đường dẫn file ảnh không hợp lệ.');
  }
  const cleanPath = rawPath.trim();
  const ext = path.extname(cleanPath).toLowerCase();
  if (!ALLOWED_IMAGE_EXTS.has(ext)) {
    throw new Error('Định dạng file không phải là ảnh được hỗ trợ.');
  }
  let st;
  try {
    st = fs.lstatSync(cleanPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new Error(`File không tồn tại: ${cleanPath}`);
    }
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('Đường dẫn ảnh không phải là file hợp lệ.');
  }
  if (st.size > MAX_IMAGE_BYTES) {
    throw new Error('Kích thước ảnh vượt quá giới hạn.');
  }
  return fs.readFileSync(cleanPath);
}

function sendToWebContentsSafe(getWebContents, sender, channel, data) {
  const wc = typeof getWebContents === 'function' ? getWebContents(sender) : null;
  if (!isWebContentsAlive(wc) || typeof wc.send !== 'function') return;
  try {
    wc.send(channel, data);
  } catch {
    /* ignore destroyed webContents write error */
  }
}

function createWindowHelpers(ipc_context) {
  const getMainWindow = () => {
    if (typeof ipc_context?.getMainWindow === 'function') {
      return ipc_context.getMainWindow();
    }
    return ipc_context?.mainWindow || null;
  };

  const getWebContents = (sender) => {
    if (isWebContentsAlive(sender)) return sender;
    const win = resolveLiveWindow(getMainWindow);
    if (win && isWebContentsAlive(win.webContents)) return win.webContents;
    return null;
  };

  return { getMainWindow, getWebContents };
}

function decodeFileUriToPath(uri) {
  const raw = String(uri || '');
  if (CONTROL_CHAR_RE.test(raw)) {
    throw new Error('Invalid file URI');
  }
  if (!raw.startsWith('file://')) return raw;
  let decoded;
  try {
    decoded = decodeURIComponent(raw.replace(/^file:\/\//, ''));
  } catch {
    throw new Error('Invalid file URI');
  }
  if (CONTROL_CHAR_RE.test(decoded)) {
    throw new Error('Invalid file URI');
  }
  return decoded.replace(/^\/([A-Za-z]:[\\/])/, '$1');
}

function parseImageBuffer(imagePath, imageDataUrl) {
  if (imagePath) {
    return readSafeImageFile(imagePath);
  }
  if (imageDataUrl) {
    if (typeof imageDataUrl !== 'string' || imageDataUrl.length > MAX_BASE64_LENGTH) {
      throw new Error('Invalid image data');
    }
    if (imageDataUrl.startsWith('file://')) {
      const filePath = decodeFileUriToPath(imageDataUrl);
      return readSafeImageFile(filePath);
    }
    if (imageDataUrl.startsWith('data:')) {
      const match = DATA_IMAGE_URL_RE.exec(imageDataUrl.trim());
      if (!match) {
        throw new Error('Unsupported data URL');
      }
      const buf = Buffer.from(match[1].replace(/\s+/g, ''), 'base64');
      if (buf.length > MAX_IMAGE_BYTES) {
        throw new Error('Image data exceeds size limit');
      }
      return buf;
    }
    if (CONTROL_CHAR_RE.test(imageDataUrl)) {
      throw new Error('Invalid base64 image data');
    }
    const buf = Buffer.from(imageDataUrl, 'base64');
    if (buf.length > MAX_IMAGE_BYTES) {
      throw new Error('Image data exceeds size limit');
    }
    return buf;
  }
  throw new Error('No image provided');
}

function bufferToImageDataUrl(buf) {
  if (!buf || !Buffer.isBuffer(buf) || buf.length === 0) return null;
  let mimeType = 'image/jpeg';
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    mimeType = 'image/png';
  } else if (
    buf.length >= 12 &&
    buf.slice(0, 4).toString('ascii') === 'RIFF' &&
    buf.slice(8, 12).toString('ascii') === 'WEBP'
  ) {
    mimeType = 'image/webp';
  }
  return `data:${mimeType};base64,${buf.toString('base64')}`;
}

function resolveTranslatedChapterSaveDir(outputDir, imagePaths, images = []) {
  if (outputDir) {
    return isSafeAbsPath(outputDir) ? outputDir.trim() : null;
  }
  if (Array.isArray(imagePaths) && imagePaths.length > 0 && imagePaths[0]) {
    return isSafeAbsPath(imagePaths[0]) ? path.join(path.dirname(imagePaths[0].trim()), '_translated') : null;
  }
  const firstImgPath = Array.isArray(images) && images[0]?.path ? String(images[0].path) : '';
  if (isSafeAbsPath(firstImgPath)) {
    return path.join(path.dirname(firstImgPath.trim()), '_translated');
  }
  return null;
}

module.exports = {
  removeHandlerSafe,
  resolveLiveWindow,
  showOpenDialogSafe,
  showSaveDialogSafe,
  sendToWebContentsSafe,
  createWindowHelpers,
  decodeFileUriToPath,
  parseImageBuffer,
  bufferToImageDataUrl,
  resolveTranslatedChapterSaveDir,
};
