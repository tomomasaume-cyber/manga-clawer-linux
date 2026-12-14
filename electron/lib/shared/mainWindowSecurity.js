'use strict';

const path = require('path');
const { fileURLToPath } = require('url');

const MAX_URL_LENGTH = 8192;

function hasControlChars(str) {
  return /[\u0000-\u001f\u007f]/.test(str);
}

/**
 * Resolves a chapter destination directory inside `tempRoot` and returns `null`
 * if `folderBasename` attempts directory traversal, uses an absolute path,
 * or contains NUL bytes.
 */
function resolveSafeMaterializeDir(tempRoot, folderBasename) {
  if (typeof tempRoot !== 'string' || typeof folderBasename !== 'string') {
    return null;
  }
  const fb = folderBasename.trim();
  if (
    !fb
    || fb.includes('\0')
    || hasControlChars(fb)
    || path.isAbsolute(fb)
    || /^[a-zA-Z]:[\\/]/.test(fb)
    || fb.startsWith('\\\\')
    || fb.startsWith('//')
    || fb.split(/[\\/]/).includes('..')
  ) {
    return null;
  }
  const rootStr = tempRoot.trim();
  if (!rootStr || rootStr.includes('\0') || hasControlChars(rootStr)) {
    return null;
  }

  const rootAbs = path.resolve(rootStr);
  const destAbs = path.resolve(rootAbs, fb);
  const rel = path.relative(rootAbs, destAbs);
  if (
    !rel
    || rel === '.'
    || rel === '..'
    || rel.startsWith(`..${path.sep}`)
    || rel.startsWith('../')
    || rel.startsWith('..\\')
    || path.isAbsolute(rel)
  ) {
    return null;
  }
  return destAbs;
}

/**
 * Allows opening external popups only for explicit `http:` / `https:` URLs.
 */
function shouldOpenExternalPopupUrl(targetUrl) {
  if (typeof targetUrl !== 'string') return false;
  const trimmed = targetUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH || hasControlChars(trimmed)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && Boolean(parsed.hostname)
      && !parsed.username
      && !parsed.password
    );
  } catch {
    return false;
  }
}

/**
 * Restricts mainWindow navigation to the Vite dev server (dev) or `dist/index.html` (prod).
 */
function isAllowedAppNavigation(targetUrl, options) {
  if (typeof targetUrl !== 'string') return false;
  const trimmed = targetUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH || hasControlChars(trimmed)) {
    return false;
  }

  const { isDev = false, distIndexPath = '' } = options && typeof options === 'object' ? options : {};

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (isDev) {
    return (
      parsed.protocol === 'http:'
      && !parsed.username
      && !parsed.password
      && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
      && parsed.port === '5173'
    );
  }

  if (
    parsed.protocol !== 'file:'
    || typeof distIndexPath !== 'string'
    || !distIndexPath
    || distIndexPath.includes('\0')
    || hasControlChars(distIndexPath)
  ) {
    return false;
  }

  try {
    const targetPath = path.resolve(fileURLToPath(parsed));
    const expectedPath = path.resolve(distIndexPath);
    if (process.platform === 'win32') {
      return targetPath.toLowerCase() === expectedPath.toLowerCase();
    }
    return targetPath === expectedPath;
  } catch {
    return false;
  }
}

module.exports = {
  resolveSafeMaterializeDir,
  shouldOpenExternalPopupUrl,
  isAllowedAppNavigation,
  MAX_URL_LENGTH,
};
