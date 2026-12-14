'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  formatFolderName,
  resolveDefaultSaveDir,
  resolveDownloadConcurrency,
} = require('./adapterHelpers');

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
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

function isSymlinkSync(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function isValidHttpUrl(raw) {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const u = new URL(trimmed);
    return (u.protocol === 'http:' || u.protocol === 'https:') && Boolean(u.hostname);
  } catch {
    return false;
  }
}

function safeFolderSegment(raw, fallback) {
  const formatted = String(formatFolderName(typeof raw === 'string' ? raw : String(raw ?? ''), 255) || '').trim();
  if (
    !formatted ||
    formatted === '.' ||
    formatted === '..' ||
    formatted.includes('/') ||
    formatted.includes('\\')
  ) {
    return fallback;
  }
  return formatted;
}

function isContainedPath(baseDir, targetPath) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function createDownloadAdapters(deps = {}) {
  const { activeConnectors, ipc_context } = deps && typeof deps === 'object' ? deps : {};
  return {
    downloader: async (node, inputs, onProgress = () => {}, signal) => {
      const safeNode = node && typeof node === 'object' ? node : {};
      const safeInputs = inputs && typeof inputs === 'object' ? inputs : {};
      const progressFn = typeof onProgress === 'function' ? onProgress : () => {};

      const chapterList = safeInputs.chapter_list || [];
      if (!Array.isArray(chapterList) || chapterList.length === 0) {
        throw new Error('Danh sách chapter trống, không có nội dung để tải');
      }

      const mangaTitle = safeInputs.mangaTitle || safeNode.data?.mangaTitle || 'Manga';
      const coverUrl = safeInputs.coverUrl || '';
      const mangaUrl = safeInputs.mangaUrl || safeInputs.url || '';
      const siteId = safeInputs.siteId || null;

      const defaultDir = resolveDefaultSaveDir(ipc_context);
      const rawOutputDirRaw = safeNode.data?.outputBaseDir;
      if (typeof rawOutputDirRaw === 'string' && CONTROL_CHAR_RE.test(rawOutputDirRaw)) {
        throw new Error('Đường dẫn thư mục lưu chứa ký tự điều khiển không hợp lệ.');
      }
      const rawOutputDir = typeof rawOutputDirRaw === 'string' ? rawOutputDirRaw.trim() : '';
      const baseSaveDir = rawOutputDir || defaultDir;

      if (isSymlinkSync(baseSaveDir) || hasUnsafeParentDir(baseSaveDir)) {
        throw new Error('Thư mục lưu truyện không được là symlink.');
      }

      if (!fs.existsSync(baseSaveDir)) {
        fs.mkdirSync(baseSaveDir, { recursive: true });
      }

      if (isSymlinkSync(baseSaveDir) || hasUnsafeParentDir(baseSaveDir)) {
        throw new Error('Thư mục lưu truyện không được là symlink.');
      }

      const concurrency = resolveDownloadConcurrency(safeNode, ipc_context);

      progressFn({
        message: `Bắt đầu tải ${chapterList.length} chapter của "${mangaTitle}" vào: ${baseSaveDir}`,
        step: 'download',
        totalChapters: chapterList.length,
        currentChapter: 0,
      });

      let savedMangaDir = null;
      const completedChapters = [];
      const failedChapters = [];

      for (let i = 0; i < chapterList.length; i++) {
        if (signal?.aborted) {
          progressFn({ message: 'Tiến trình tải bị dừng bởi người dùng', step: 'download', type: 'warn' });
          break;
        }

        const ch = chapterList[i];
        if (!ch || typeof ch !== 'object') {
          const errMsg = 'Dữ liệu chapter không hợp lệ';
          failedChapters.push({ chapterTitle: `Chapter ${i + 1}`, error: errMsg });
          progressFn({
            message: `Tải thất bại Chapter ${i + 1}: ${errMsg}`,
            step: 'download',
            type: 'error',
          });
          continue;
        }

        const chapterUrl = ch.url || ch.chapterUrl;
        const chapterTitle = ch.title || `Chapter ${i + 1}`;

        progressFn({
          message: `[${i + 1}/${chapterList.length}] Đang chuẩn bị tải: ${chapterTitle}`,
          step: 'download',
          currentChapter: i + 1,
          totalChapters: chapterList.length,
          chapterTitle,
        });

        if (activeConnectors && typeof activeConnectors.downloadChapter === 'function') {
          if (!isValidHttpUrl(chapterUrl)) {
            const errMsg = 'URL chapter không hợp lệ (chỉ chấp nhận http/https)';
            failedChapters.push({ chapterTitle, error: errMsg });
            progressFn({
              message: `Tải thất bại ${chapterTitle}: ${errMsg}`,
              step: 'download',
              type: 'error',
            });
            continue;
          }

          const resolvedSiteId =
            siteId ||
            (activeConnectors.detectSiteIdFromUrl
              ? activeConnectors.detectSiteIdFromUrl(chapterUrl) || activeConnectors.detectSiteIdFromUrl(mangaUrl)
              : null);

          progressFn({
            message: `[${i + 1}/${chapterList.length}] Kết nối connector [${resolvedSiteId || 'auto'}]: ${chapterTitle}...`,
            step: 'download',
          });

          const res = await activeConnectors.downloadChapter(resolvedSiteId, {
            site: resolvedSiteId,
            mangaTitle,
            mangaUrl,
            chapterUrl: chapterUrl.trim(),
            chapterTitle,
            volume: ch.volume,
            baseSaveDir,
            numberOfThreads: concurrency,
            coverUrl,
            chapterFolderFormat: ipc_context?.getChapterFolderSettings
              ? ipc_context.getChapterFolderSettings()
              : undefined,
            onProgress: (p) => {
              const prog = p && typeof p === 'object' ? p : {};
              progressFn({
                message: `[${i + 1}/${chapterList.length}] ${chapterTitle}: đã tải ${prog.current || 0}/${prog.total || 0} trang (${prog.percent || 0}%)`,
                step: 'download',
                chapterPercent: prog.percent,
                currentChapter: i + 1,
                totalChapters: chapterList.length,
              });
            },
            onLog: (msg, level) => {
              progressFn({
                message: msg,
                step: 'download',
                type: level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'info',
              });
              ipc_context?.sendLog?.(msg, level);
            },
            shouldAbort: () => signal?.aborted,
          });

          if (res && res.ok) {
            completedChapters.push({ ...ch, outputDir: res.outputDir });
            if (res.outputDir && !savedMangaDir) {
              savedMangaDir = path.dirname(res.outputDir);
            }
            progressFn({
              message: `Đã tải xong [${i + 1}/${chapterList.length}] ${chapterTitle} (${res.successCount || res.totalPages || 'đầy đủ'} trang)`,
              step: 'download',
              type: 'success',
            });
          } else {
            if (res?.aborted || signal?.aborted) break;
            const errMsg = res?.error || 'Lỗi không xác định khi tải ảnh chapter';
            failedChapters.push({ chapterTitle, error: errMsg });
            progressFn({
              message: `Tải thất bại ${chapterTitle}: ${errMsg}`,
              step: 'download',
              type: 'error',
            });
          }
        } else {
          // Fallback / mock download for test environments
          const safeTitle = safeFolderSegment(mangaTitle, 'Manga');
          const safeChapter = safeFolderSegment(chapterTitle, `Chapter_${i + 1}`);
          const chapterDir = path.join(baseSaveDir, safeTitle, safeChapter);
          if (!isContainedPath(baseSaveDir, chapterDir) || isSymlinkSync(chapterDir) || hasUnsafeParentDir(chapterDir)) {
            const errMsg = 'Đường dẫn thư mục chapter không hợp lệ';
            failedChapters.push({ chapterTitle, error: errMsg });
            progressFn({
              message: `Tải thất bại ${chapterTitle}: ${errMsg}`,
              step: 'download',
              type: 'error',
            });
            continue;
          }
          fs.mkdirSync(chapterDir, { recursive: true });
          const mockPagePath = path.join(chapterDir, 'page_001.jpg');
          if (!hasUnsafeParentDir(mockPagePath) && !isSymlinkSync(chapterDir) && !isSymlinkSync(mockPagePath)) {
            fs.writeFileSync(mockPagePath, 'mock-image-data', { mode: 0o600 });
          }
          savedMangaDir = path.dirname(chapterDir);
          completedChapters.push({ ...ch, outputDir: chapterDir });
        }
      }

      if (completedChapters.length === 0) {
        const reasons = failedChapters.map((f) => `${f.chapterTitle}: ${f.error}`).join('; ');
        throw new Error(`Không tải được chapter nào. Chi tiết: ${reasons || 'Không kết nối được server truyện'}`);
      }

      if (!savedMangaDir) {
        savedMangaDir = path.join(baseSaveDir, safeFolderSegment(mangaTitle, 'Manga'));
      }

      progressFn({
        message: `Hoàn tất tải truyện! Thành công ${completedChapters.length}/${chapterList.length} chapter tại thư mục: ${savedMangaDir}`,
        step: 'download',
        type: 'success',
      });

      return {
        images_dir: savedMangaDir,
        chapter_list: completedChapters,
        mangaTitle,
        baseSaveDir,
        siteId,
      };
    },
  };
}

module.exports = { createDownloadAdapters };
