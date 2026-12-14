'use strict';

const path = require('path');
const {
  formatChapterFolderName,
  isFlatChapterLayout,
  getFlatChapterImageNamePrefix,
} = require('../shared/mangaUtils');
const { resolveChapterDir } = require('../download/connector/connectorPathUtils');

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function isInsideDir(rootDir, targetPath) {
  if (typeof rootDir !== 'string' || typeof targetPath !== 'string') return false;
  if (!rootDir.trim() || !targetPath.trim() || CONTROL_CHAR_RE.test(rootDir) || CONTROL_CHAR_RE.test(targetPath)) {
    return false;
  }
  const isWin = process.platform === 'win32';
  const resolvedRoot = path.resolve(rootDir.trim());
  const resolvedTarget = path.resolve(targetPath.trim());
  const a = isWin ? resolvedRoot.toLowerCase() : resolvedRoot;
  const b = isWin ? resolvedTarget.toLowerCase() : resolvedTarget;
  const rel = path.relative(a, b);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function getImageMimeType(filePath) {
  const ext = path.extname(path.basename(String(filePath || ''))).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.avif') return 'image/avif';
  if (ext === '.bmp') return 'image/bmp';
  return 'image/jpeg';
}

function resolveSafeChapterDir({
  mangaRoot,
  baseSaveDir = '',
  mangaTitle = '',
  chapterTitle = '',
  folderBasename = '',
  offlineMangaDirAbsolute = '',
  volume = undefined,
  chapterFolderSettings = {},
} = {}) {
  if (typeof mangaRoot !== 'string' || CONTROL_CHAR_RE.test(mangaRoot) || !mangaRoot.trim()) {
    return { ok: false, error: 'Đường dẫn gốc không hợp lệ.' };
  }
  for (const field of [folderBasename, chapterTitle, offlineMangaDirAbsolute, baseSaveDir, mangaTitle]) {
    if (field !== undefined && field !== null && typeof field === 'string' && CONTROL_CHAR_RE.test(field)) {
      return { ok: false, error: 'Tham số đường dẫn chứa ký tự không hợp lệ.' };
    }
  }

  const resolvedRoot = path.resolve(mangaRoot.trim());
  const fb = String(folderBasename || '').trim();
  const ct = String(chapterTitle || '').trim();
  const cf = chapterFolderSettings || {};

  if (fb === '.') {
    return { ok: true, chapterDir: resolvedRoot, listOptions: {} };
  }

  if (fb) {
    if (
      CONTROL_CHAR_RE.test(fb) ||
      path.isAbsolute(fb) ||
      /^[a-zA-Z]:[\\/]/.test(fb) ||
      /^[\\/]{2}/.test(fb)
    ) {
      return { ok: false, error: 'Tên thư mục chương không hợp lệ.' };
    }
    const segments = fb.replace(/\\/g, '/').split('/').filter(Boolean);
    if (segments.length === 0 || segments.some((s) => s === '.' || s === '..')) {
      return { ok: false, error: 'Tên thư mục chương không hợp lệ.' };
    }
    const candidate = path.resolve(resolvedRoot, ...segments);
    if (!isInsideDir(resolvedRoot, candidate)) {
      return { ok: false, error: 'Đường dẫn không hợp lệ.' };
    }
    return { ok: true, chapterDir: candidate, listOptions: {} };
  }

  if (isFlatChapterLayout(cf)) {
    return {
      ok: true,
      chapterDir: resolvedRoot,
      listOptions: ct ? { namePrefix: getFlatChapterImageNamePrefix(ct, cf) } : {},
    };
  }

  if (String(offlineMangaDirAbsolute || '').trim()) {
    const folderName = formatChapterFolderName(ct, cf);
    const candidate = path.resolve(resolvedRoot, folderName);
    if (!isInsideDir(resolvedRoot, candidate)) {
      return { ok: false, error: 'Đường dẫn chương không hợp lệ.' };
    }
    return {
      ok: true,
      chapterDir: candidate,
      listOptions: {},
    };
  }

  return {
    ok: true,
    chapterDir: resolveChapterDir(String(baseSaveDir || '').trim(), String(mangaTitle || '').trim(), ct, cf, volume),
    listOptions: {},
  };
}

module.exports = {
  isInsideDir,
  getImageMimeType,
  resolveSafeChapterDir,
};
