'use strict';

const fs = require('fs');
const path = require('path');

const {
  removeHandlerSafe,
  resolveLiveWindow,
  sendToWindowSafe,
  showOpenDialogSafe,
  showSaveDialogSafe,
} = require('../ipcGuards');

const MAX_CHAPTER_INPUTS = 10000;
const MAX_DIAGNOSE_SUBDIRS = 50;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CTRL_GLOBAL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

function sanitizeTitleText(rawTitle) {
  if (rawTitle == null) return '';
  return String(rawTitle)
    .replace(/\r\n|\r|\n/g, ' ')
    .replace(CTRL_GLOBAL_RE, '')
    .trim();
}

function isSafeBasename(name) {
  if (typeof name !== 'string' || !name || CONTROL_CHAR_RE.test(name)) return false;
  if (name === '.' || name === '..') return false;
  if (name.includes('/') || name.includes('\\')) return false;
  return true;
}

/**
 * Dynamically resolve the current main window on every emit so recreated
 * windows continue receiving progress events.
 */
function createWindowProgressSender(ipc_context, channel) {
  return (payload) => {
    sendToWindowSafe(ipc_context?.getMainWindow, channel, payload);
  };
}

function clampMaxMb(maxMbPerFile, defaultMb = 200) {
  const safeDefaultRaw = Number(defaultMb);
  const safeDefault = Number.isFinite(safeDefaultRaw)
    ? Math.min(4096, Math.max(1, safeDefaultRaw))
    : 200;
  const raw =
    maxMbPerFile === '' || maxMbPerFile === null || maxMbPerFile === undefined
      ? NaN
      : Number(maxMbPerFile);
  return Number.isFinite(raw) ? Math.min(4096, Math.max(1, raw)) : safeDefault;
}

function clampMaxBytes(maxMbPerFile, defaultMb = 200) {
  const mbClamped = clampMaxMb(maxMbPerFile, defaultMb);
  return Math.floor(mbClamped * 1024 * 1024);
}

function normalizeChapterInputs(chapters, { includeFolderBasename = true } = {}) {
  if (!Array.isArray(chapters)) return [];
  return chapters
    .slice(0, MAX_CHAPTER_INPUTS)
    .map((c) => {
      const entry = { title: sanitizeTitleText(c?.title) };
      if (includeFolderBasename && typeof c?.folderBasename === 'string') {
        const fb = c.folderBasename.trim();
        if (isSafeBasename(fb)) entry.folderBasename = fb;
      }
      return entry;
    })
    .filter((c) => c.title);
}

function extractBasenameCrossPlatform(dirPath) {
  if (typeof dirPath !== 'string' || CONTROL_CHAR_RE.test(dirPath)) return '';
  const cleaned = dirPath.trim().replace(/[\\/]+$/, '');
  if (!cleaned) return '';
  const parts = cleaned.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return '';
  const last = parts[parts.length - 1];
  if (last === '.' || last === '..') return '';
  return last;
}

function diagnoseInvalidMangaDir(targetDir, loadedError) {
  if (typeof targetDir !== 'string' || !targetDir.trim() || CONTROL_CHAR_RE.test(targetDir)) {
    return 'Không thể đọc nội dung thư mục (Đường dẫn không hợp lệ).';
  }

  let entries;
  try {
    const dirStat = fs.lstatSync(targetDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return 'Không thể đọc nội dung thư mục (Đường dẫn không hợp lệ).';
    }
    entries = fs.readdirSync(targetDir, { withFileTypes: true });
  } catch (err) {
    return `Không thể đọc nội dung thư mục (${err?.message || 'Lỗi truy cập'}).`;
  }

  const visible = entries.filter(
    (e) => !e.isSymbolicLink() && !e.name.startsWith('.') && !e.name.startsWith('._')
  );
  if (visible.length === 0) {
    return 'Thư mục được chọn hoàn toàn trống, không chứa bất kỳ tệp hoặc thư mục nào.';
  }

  const subdirs = visible.filter((e) => e.isDirectory());
  const files = visible.filter((e) => e.isFile());

  const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.avif', '.gif', '.bmp']);
  const COMIC_EXT = new Set(['.cbz', '.zip', '.pdf', '.epub', '.mobi', '.cbr', '.rar', '.7z']);

  if (loadedError && loadedError.includes('nhiều bộ truyện')) {
    const sample = subdirs.slice(0, 3).map((d) => `"${d.name}"`).join(', ');
    return `Thư mục được chọn là thư mục gốc chứa nhiều bộ truyện khác nhau (${sample}${subdirs.length > 3 ? '...' : ''}). Vui lòng chọn trực tiếp thư mục của một bộ truyện cụ thể.`;
  }

  if (subdirs.length === 0 && files.length > 0) {
    const presentExts = [...new Set(files.map((f) => path.extname(f.name).toLowerCase()))].filter(Boolean);
    const hasAnySupported = files.some(
      (f) => IMAGE_EXT.has(path.extname(f.name).toLowerCase()) || COMIC_EXT.has(path.extname(f.name).toLowerCase())
    );
    if (!hasAnySupported) {
      return `Thư mục chỉ chứa các tệp không được hỗ trợ (${presentExts.slice(0, 4).join(', ')}). Cần có tệp ảnh (.jpg, .png, .webp...) hoặc tệp sách (.cbz, .zip, .epub, .pdf).`;
    }
  }

  if (subdirs.length > 0) {
    const { collectChapterImages } = require('../../lib/export/exportCbz');
    let anyImageInSub = false;
    for (const d of subdirs.slice(0, MAX_DIAGNOSE_SUBDIRS)) {
      const subPath = path.join(targetDir, d.name);
      const subImages = collectChapterImages(subPath, true);
      if (subImages.length > 0) {
        anyImageInSub = true;
        break;
      }
    }
    if (!anyImageInSub) {
      const sampleNames = subdirs.slice(0, 3).map((d) => `"${d.name}"`).join(', ');
      return `Các thư mục con (${sampleNames}${subdirs.length > 3 ? '...' : ''}) không chứa tệp hình ảnh (.jpg, .png, .webp...). Mỗi thư mục chương cần chứa trực tiếp các tệp ảnh.`;
    }
  }

  return loadedError || 'Không tìm thấy chương hoặc hình ảnh trong thư mục đã chọn.';
}

module.exports = {
  removeHandlerSafe,
  resolveLiveWindow,
  showOpenDialogSafe,
  showSaveDialogSafe,
  createWindowProgressSender,
  clampMaxMb,
  clampMaxBytes,
  normalizeChapterInputs,
  extractBasenameCrossPlatform,
  diagnoseInvalidMangaDir,
};
