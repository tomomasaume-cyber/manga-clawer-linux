'use strict';

/**
 * prepareKindleFiles — turn an Offline Library manga (image-folder chapters)
 * into one or more Kindle-ready files (EPUB or PDF), auto-split below the 200MB cap.
 */

const fs = require('fs');
const path = require('path');

const {
  exportChaptersToPdf: defaultExportPdf,
  safePdfBaseName,
} = require('../exportPdf');
const {
  exportChaptersToEpub: defaultExportEpub,
  safeEpubBaseName,
} = require('../exportEpub');
const { SPLIT_TARGET_BYTES } = require('./kindleContentTypes');

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const MAX_KINDLE_CHAPTERS = 5_000;
const DARWIN_SYSTEM_SYMLINK_PARENTS = new Set(['/var', '/tmp', '/etc']);

function isSymlinkSync(targetPath) {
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

function isSafeDirectoryInput(targetPath) {
  if (!targetPath || hasUnsafeParentDir(targetPath)) return false;
  try {
    const st = fs.lstatSync(path.resolve(targetPath));
    return !st.isSymbolicLink() && st.isDirectory();
  } catch (err) {
    return Boolean(err && err.code === 'ENOENT');
  }
}

function isPathWithinDir(parentDir, candidatePath) {
  if (typeof parentDir !== 'string' || typeof candidatePath !== 'string') return false;
  if (!parentDir || !candidatePath || CONTROL_CHAR_RE.test(parentDir) || CONTROL_CHAR_RE.test(candidatePath)) {
    return false;
  }
  const isWin = process.platform === 'win32';
  const parentResolved = path.resolve(parentDir);
  const candidateResolved = path.resolve(candidatePath);
  const a = isWin ? parentResolved.toLowerCase() : parentResolved;
  const b = isWin ? candidateResolved.toLowerCase() : candidateResolved;
  const rel = path.relative(a, b);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isSafeFolderBasename(name) {
  if (typeof name !== 'string' || CONTROL_CHAR_RE.test(name)) return false;
  const trimmed = name.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') return false;
  if (trimmed.includes('/') || trimmed.includes('\\') || /^[a-zA-Z]:/.test(trimmed)) return false;
  return true;
}

/**
 * @param {unknown} raw
 * @returns {'epub'|'pdf'}
 */
function normalizeFormat(raw) {
  const v = String(raw || '')
    .trim()
    .toLowerCase();
  if (v === 'epub') return 'epub';
  // Default PDF for manga image quality through Amazon Send to Kindle.
  return 'pdf';
}

/**
 * @param {object} params
 * @param {string} params.absoluteMangaDir
 * @param {string} params.mangaTitle
 * @param {Array<{title: string, folderBasename?: string}>} params.chapters
 * @param {object} params.chapterFolderFormat
 * @param {string} params.outputDir
 * @param {'epub'|'pdf'} [params.format]
 * @param {string} [params.author]
 * @param {boolean} [params.rotateDoublePage]
 * @param {boolean} [params.pdfSeamless]
 * @param {(p: {done: number, total: number, label: string}) => void} [params.onProgress]
 * @param {object} [deps]
 * @param {Function} [deps.exportChaptersToPdf]
 * @param {Function} [deps.exportChaptersToEpub]
 * @returns {Promise<{ ok: boolean, files?: string[], format?: string, error?: string }>}
 */
async function prepareKindleFiles(params, deps = {}) {
  if (!params || typeof params !== 'object') {
    return { ok: false, error: 'Tham số không hợp lệ.' };
  }
  const safeDeps = deps && typeof deps === 'object' ? deps : {};
  const exportChaptersToPdf = safeDeps.exportChaptersToPdf || defaultExportPdf;
  const exportChaptersToEpub = safeDeps.exportChaptersToEpub || defaultExportEpub;
  const format = normalizeFormat(params.format);

  if (typeof params.absoluteMangaDir !== 'string' || CONTROL_CHAR_RE.test(params.absoluteMangaDir)) {
    return { ok: false, error: 'Đường dẫn truyện không hợp lệ.' };
  }
  if (typeof params.outputDir !== 'string' || CONTROL_CHAR_RE.test(params.outputDir)) {
    return { ok: false, error: 'Thư mục tạm không hợp lệ.' };
  }

  const absoluteMangaDir = params.absoluteMangaDir.trim();
  const mangaTitle = String(params.mangaTitle || '').replace(CONTROL_CHAR_RE, ' ').trim();
  const chapters = Array.isArray(params.chapters) ? params.chapters : [];
  const outputDir = params.outputDir.trim();

  if (!absoluteMangaDir || !isSafeDirectoryInput(absoluteMangaDir)) {
    return { ok: false, error: 'Thiếu hoặc sai đường dẫn truyện.' };
  }
  if (!outputDir || !isSafeDirectoryInput(outputDir)) {
    return { ok: false, error: 'Thiếu hoặc sai thư mục tạm.' };
  }
  if (chapters.length > MAX_KINDLE_CHAPTERS) {
    return { ok: false, error: `Số lượng chương vượt quá giới hạn tối đa (${MAX_KINDLE_CHAPTERS}).` };
  }

  const normalized = chapters
    .map((c) => {
      const title = String(c?.title || '').replace(CONTROL_CHAR_RE, ' ').trim();
      const folderBasename = isSafeFolderBasename(c?.folderBasename) ? c.folderBasename.trim() : undefined;
      return {
        title,
        ...(folderBasename ? { folderBasename } : {}),
      };
    })
    .filter((c) => c.title || c.folderBasename);
  if (!normalized.length) return { ok: false, error: 'Không có chương nào để gửi.' };

  const safeAuthor = typeof params.author === 'string'
    ? params.author.replace(CONTROL_CHAR_RE, ' ').trim()
    : params.author;

  const common = {
    mode: 'sizeSplit',
    baseSaveDir: '',
    mangaTitle: mangaTitle || 'Manga',
    chapters: normalized,
    outputDir,
    maxBytes: SPLIT_TARGET_BYTES,
    chapterFolderFormat: params.chapterFolderFormat,
    absoluteMangaDir,
    onProgress: typeof params.onProgress === 'function' ? params.onProgress : undefined,
  };

  try {
    let files;
    if (format === 'pdf') {
      files = await exportChaptersToPdf({
        ...common,
        rotateDoublePage: Boolean(params.rotateDoublePage),
        pdfSeamless: Boolean(params.pdfSeamless),
      });
    } else {
      files = await exportChaptersToEpub({
        ...common,
        author: safeAuthor,
      });
    }

    if (!Array.isArray(files) || files.length === 0) {
      return {
        ok: false,
        error: format === 'pdf' ? 'Không tạo được file PDF nào.' : 'Không tạo được file EPUB nào.',
      };
    }

    // Single part → drop the "- Part 01" suffix for a clean document title.
    if (files.length === 1 && typeof files[0] === 'string' && !CONTROL_CHAR_RE.test(files[0])) {
      const base =
        format === 'pdf'
          ? safePdfBaseName(mangaTitle || 'Manga')
          : safeEpubBaseName(mangaTitle || 'Manga');
      const cleanName = `${base}.${format}`;
      const cleanPath = path.join(outputDir, cleanName);
      const resolvedClean = path.resolve(cleanPath);
      const isInsideOut = isPathWithinDir(outputDir, cleanPath);
      if (
        isInsideOut &&
        isPathWithinDir(outputDir, files[0]) &&
        resolvedClean !== path.resolve(files[0]) &&
        !isSymlinkSync(outputDir) &&
        !isSymlinkSync(files[0]) &&
        !isSymlinkSync(cleanPath)
      ) {
        try {
          fs.renameSync(files[0], cleanPath);
          return { ok: true, files: [cleanPath], format };
        } catch {
          /* keep original name on rename failure */
        }
      }
    }

    return { ok: true, files, format };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

module.exports = { prepareKindleFiles, normalizeFormat, MAX_KINDLE_CHAPTERS };
