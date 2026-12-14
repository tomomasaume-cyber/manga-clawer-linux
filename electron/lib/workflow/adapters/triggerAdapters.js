'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const {
  formatFolderName,
  extractChapterNumberString,
  sortChaptersForExport,
  parseRangeValues,
  matchesRange,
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

function assertNoControlChars(value, label) {
  if (typeof value === 'string' && CONTROL_CHAR_RE.test(value)) {
    throw new Error(`${label} chứa ký tự điều khiển không hợp lệ.`);
  }
}

function isContainedPath(rootDir, targetPath) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function assertHttpUrl(rawUrl, fallbackError) {
  if (typeof rawUrl === 'string' && CONTROL_CHAR_RE.test(rawUrl)) {
    throw new Error(`URL chứa ký tự điều khiển không hợp lệ: ${rawUrl}`);
  }
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error(fallbackError || `URL không hợp lệ: ${rawUrl}`);
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw new Error(`URL không hợp lệ (chỉ hỗ trợ HTTP/HTTPS): ${rawUrl}`);
  }
  return parsed.toString();
}

function safeFolderSegment(raw, fallback) {
  const s = String(formatFolderName(raw, 255) || '').trim();
  return !s || s === '.' || s === '..' ? fallback : s;
}

function createTriggerAdapters({ activeConnectors, ipc_context }) {
  return {
    manga_crawler: async (node, inputs, onProgress = () => {}, signal) => {
      const rawUrl = node.data?.defaultUrl ?? inputs.url ?? '';
      assertNoControlChars(rawUrl, 'URL truyện');
      const url = String(rawUrl).trim();
      if (!url) {
        throw new Error('Chưa nhập URL truyện đầu vào trong khối "Tải Truyện Từ Web"');
      }
      assertHttpUrl(url);

      onProgress({ message: `Đang kết nối tới URL: ${url}`, step: 'trigger' });

      let mangaTitle = node.data?.mangaTitle || '';
      let coverUrl = node.data?.coverUrl || '';
      let chapters = node.data?.cachedChapters || null;
      let siteId = node.data?.siteId || null;

      if (!siteId && activeConnectors?.detectSiteIdFromUrl) {
        siteId = activeConnectors.detectSiteIdFromUrl(url);
      }

      if ((!chapters || chapters.length === 0) && activeConnectors) {
        onProgress({ message: `Đang nạp thông tin từ máy chủ ${siteId ? `[${siteId}]` : ''}...`, step: 'trigger' });
        try {
          const res = await activeConnectors.load(siteId, url, {
            sendLog: (msg) => onProgress({ message: msg, step: 'trigger' }),
          });
          if (res && res.ok) {
            mangaTitle = res.manga?.title || res.title || mangaTitle || 'Truyện Tranh';
            coverUrl = res.manga?.coverUrl || res.coverUrl || coverUrl || '';
            chapters = res.chapters || [];
            siteId = res.manga?.siteId || siteId;
            onProgress({
              message: `Đã nạp thành công "${mangaTitle}" (Tìm thấy ${chapters.length} chapter)`,
              step: 'trigger',
              type: 'success',
            });
          } else {
            throw new Error(res?.error || `Không thể nạp thông tin từ URL: ${url}`);
          }
        } catch (err) {
          throw new Error(`Lỗi kết nối URL truyện: ${err.message}`);
        }
      }

      if (!chapters || chapters.length === 0) {
        throw new Error(`Không tìm thấy chapter nào từ URL: ${url}`);
      }

      const strategy = node.data?.strategy || 'all';
      const latestCount = Math.max(1, Number(node.data?.latestCount) || 1);
      const rangeValue = node.data?.rangeValue || '';
      const selectedChapterIds = Array.isArray(node.data?.selectedChapterIds) ? node.data.selectedChapterIds : [];

      let filtered = [];
      if (strategy === 'all') {
        filtered = [...chapters];
      } else if (strategy === 'custom') {
        const idSet = new Set(selectedChapterIds);
        if (idSet.size > 0) {
          filtered = chapters.filter(
            (ch, idx) =>
              idSet.has(ch.id) || idSet.has(ch.url) || idSet.has(String(idx)) || idSet.has(ch.title)
          );
        }
        if (filtered.length === 0) {
          filtered = [...chapters];
        }
      } else if (strategy === 'latest') {
        const sorted = sortChaptersForExport ? sortChaptersForExport(chapters) : [...chapters];
        filtered = sorted.slice(-latestCount);
      } else if (strategy === 'range') {
        if (!rangeValue.trim()) {
          filtered = [...chapters];
        } else {
          const ranges = parseRangeValues(rangeValue);
          filtered = chapters.filter((ch, idx) => {
            const chapNum =
              typeof ch.chapterNumber === 'number'
                ? ch.chapterNumber
                : parseFloat(ch.title?.match(/\d+(\.\d+)?/)?.[0]) || idx + 1;
            return matchesRange(chapNum, ranges);
          });
        }
      }

      if (filtered.length === 0) {
        throw new Error('Danh sách chapter sau khi lọc trống, không có chapter nào phù hợp để tải');
      }

      onProgress({
        message: `Đã lọc ${filtered.length}/${chapters.length} chapter sẵn sàng tải`,
        step: 'filter',
        type: 'info',
      });

      const defaultDir = resolveDefaultSaveDir(ipc_context);
      const rawOutputBaseDir = node.data?.outputBaseDir;
      assertNoControlChars(rawOutputBaseDir, 'Đường dẫn thư mục lưu');
      const baseSaveDir = (typeof rawOutputBaseDir === 'string' ? rawOutputBaseDir.trim() : '') || defaultDir;
      if (isSymlinkSync(baseSaveDir) || hasUnsafeParentDir(baseSaveDir)) {
        throw new Error('Thư mục lưu truyện không được là symlink.');
      }
      if (!fs.existsSync(baseSaveDir)) {
        fs.mkdirSync(baseSaveDir, { recursive: true });
      }
      if (isSymlinkSync(baseSaveDir) || hasUnsafeParentDir(baseSaveDir)) {
        throw new Error('Thư mục lưu truyện không được là symlink.');
      }

      const concurrency = resolveDownloadConcurrency(node, ipc_context);

      onProgress({
        message: `Bắt đầu tải ${filtered.length} chapter của "${mangaTitle}" vào: ${baseSaveDir}`,
        step: 'download',
        totalChapters: filtered.length,
        currentChapter: 0,
      });

      let savedMangaDir = null;
      const completedChapters = [];
      const failedChapters = [];

      for (let i = 0; i < filtered.length; i++) {
        if (signal?.aborted) {
          onProgress({ message: 'Tiến trình tải bị dừng bởi người dùng', step: 'download', type: 'warn' });
          break;
        }

        const ch = filtered[i];
        const chapterUrl = ch.url || ch.chapterUrl;
        const chapterTitle = ch.title || `Chapter ${i + 1}`;

        onProgress({
          message: `[${i + 1}/${filtered.length}] Đang chuẩn bị tải: ${chapterTitle}`,
          step: 'download',
          currentChapter: i + 1,
          totalChapters: filtered.length,
          chapterTitle,
        });

        if (activeConnectors && typeof activeConnectors.downloadChapter === 'function') {
          const resolvedSiteId =
            siteId ||
            (activeConnectors.detectSiteIdFromUrl
              ? activeConnectors.detectSiteIdFromUrl(chapterUrl) || activeConnectors.detectSiteIdFromUrl(url)
              : null);

          let res;
          try {
            res = await activeConnectors.downloadChapter(resolvedSiteId, {
              site: resolvedSiteId,
              mangaTitle,
              mangaUrl: url,
              chapterUrl,
              chapterTitle,
              volume: ch.volume,
              baseSaveDir,
              numberOfThreads: concurrency,
              coverUrl,
              chapterFolderFormat: ipc_context?.getChapterFolderSettings
                ? ipc_context.getChapterFolderSettings()
                : undefined,
              onProgress: (p) => {
                onProgress({
                  message: `[${i + 1}/${filtered.length}] ${chapterTitle}: đã tải ${p.current || 0}/${p.total || 0} trang (${p.percent || 0}%)`,
                  step: 'download',
                  chapterPercent: p.percent,
                  currentChapter: i + 1,
                  totalChapters: filtered.length,
                });
              },
              onLog: (msg, level) => {
                onProgress({
                  message: msg,
                  step: 'download',
                  type: level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'info',
                });
                ipc_context?.sendLog?.(msg, level);
              },
              shouldAbort: () => signal?.aborted,
            });
          } catch (dlErr) {
            if (signal?.aborted) throw dlErr;
            const safeTitle = safeFolderSegment(mangaTitle, 'Manga');
            const safeChapter = safeFolderSegment(chapterTitle, `Chapter_${i + 1}`);
            const chapterDir = path.join(baseSaveDir, safeTitle, safeChapter);
            res = await activeConnectors.downloadChapter(resolvedSiteId, chapterUrl, chapterDir);
            if (res && res.ok && !res.outputDir) res.outputDir = chapterDir;
          }

          if (res && res.ok) {
            const outDir =
              res.outputDir ||
              path.join(baseSaveDir, formatFolderName(mangaTitle, 255), formatFolderName(chapterTitle, 255));
            completedChapters.push({ ...ch, outputDir: outDir });
            if (!savedMangaDir) {
              savedMangaDir = path.dirname(outDir);
            }
            onProgress({
              message: `Đã tải xong [${i + 1}/${filtered.length}] ${chapterTitle}`,
              step: 'download',
              type: 'success',
            });
          } else {
            if (res?.aborted || signal?.aborted) break;
            const errMsg = res?.error || 'Lỗi không xác định khi tải ảnh chapter';
            failedChapters.push({ chapterTitle, error: errMsg });
            onProgress({
              message: `Tải thất bại ${chapterTitle}: ${errMsg}`,
              step: 'download',
              type: 'error',
            });
          }
        } else {
          const safeTitle = safeFolderSegment(mangaTitle, 'Manga');
          const safeChapter = safeFolderSegment(chapterTitle, `Chapter_${i + 1}`);
          const chapterDir = path.join(baseSaveDir, safeTitle, safeChapter);
          if (!isContainedPath(baseSaveDir, chapterDir) || isSymlinkSync(chapterDir) || hasUnsafeParentDir(chapterDir)) {
            failedChapters.push({ chapterTitle, error: 'Đường dẫn thư mục chapter không hợp lệ' });
            continue;
          }
          fs.mkdirSync(chapterDir, { recursive: true });
          const mockPagePath = path.join(chapterDir, 'page_001.jpg');
          if (!isSymlinkSync(chapterDir) && !hasUnsafeParentDir(mockPagePath) && !isSymlinkSync(mockPagePath)) {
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
        savedMangaDir = path.join(baseSaveDir, formatFolderName(mangaTitle, 255));
      }

      onProgress({
        message: `Hoàn tất tải truyện! Thành công ${completedChapters.length}/${filtered.length} chapter tại: ${savedMangaDir}`,
        step: 'download',
        type: 'success',
      });

      return {
        images_dir: savedMangaDir,
        chapter_list: completedChapters,
        mangaTitle,
        baseSaveDir,
        coverUrl,
        siteId,
        completedChapters,
        totalChapters: filtered.length,
      };
    },

    manual_trigger: async (node, inputs, onProgress = () => {}) => {
      const rawUrl = node.data?.defaultUrl ?? inputs.url ?? '';
      assertNoControlChars(rawUrl, 'URL truyện');
      const url = String(rawUrl).trim();
      if (!url) {
        throw new Error('Chưa nhập URL truyện đầu vào trong khối "Nhập URL Truyện"');
      }
      assertHttpUrl(url);

      onProgress({ message: `Đang kết nối tới URL: ${url}`, step: 'trigger' });

      let mangaTitle = node.data?.mangaTitle || '';
      let coverUrl = node.data?.coverUrl || '';
      let chapters = node.data?.cachedChapters || null;
      let siteId = node.data?.siteId || null;

      if (!siteId && activeConnectors?.detectSiteIdFromUrl) {
        siteId = activeConnectors.detectSiteIdFromUrl(url);
      }

      if ((!chapters || chapters.length === 0) && activeConnectors) {
        onProgress({ message: `Đang nạp thông tin từ máy chủ ${siteId ? `[${siteId}]` : ''}...`, step: 'trigger' });
        try {
          const res = await activeConnectors.load(siteId, url, {
            sendLog: (msg) => onProgress({ message: msg, step: 'trigger' }),
          });
          if (res && res.ok) {
            mangaTitle = res.manga?.title || res.title || mangaTitle || 'Truyện Tranh';
            coverUrl = res.manga?.coverUrl || res.coverUrl || coverUrl || '';
            chapters = res.chapters || [];
            siteId = res.manga?.siteId || siteId;
            onProgress({
              message: `Đã nạp thành công "${mangaTitle}" (Tìm thấy ${chapters.length} chapter)`,
              step: 'trigger',
              type: 'success',
            });
          } else {
            throw new Error(res?.error || `Không thể nạp thông tin từ URL: ${url}`);
          }
        } catch (err) {
          throw new Error(`Lỗi kết nối URL truyện: ${err.message}`);
        }
      }

      if (!chapters || chapters.length === 0) {
        throw new Error(`Không tìm thấy chapter nào từ URL: ${url}`);
      }

      return {
        url,
        mangaUrl: url,
        siteId,
        mangaTitle,
        coverUrl,
        chapter_list: chapters || [],
      };
    },

    folder_trigger: async (node, inputs, onProgress = () => {}) => {
      const rawFolderPath = node.data?.folderPath ?? inputs.images_dir ?? '';
      assertNoControlChars(rawFolderPath, 'Đường dẫn thư mục');
      const folderPath = String(rawFolderPath).trim();
      if (!folderPath) {
        throw new Error('Chưa chọn thư mục đầu vào trong khối "Thư Mục Trên Máy"');
      }
      let st = null;
      try {
        st = fs.lstatSync(folderPath);
      } catch {
        throw new Error(`Thư mục không tồn tại: ${folderPath}`);
      }
      if (hasUnsafeParentDir(folderPath) || st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`Đường dẫn không phải là thư mục hợp lệ: ${folderPath}`);
      }

      const mangaTitle = (node.data?.mangaTitle || '').trim() || path.basename(folderPath);
      onProgress({
        message: `Đã chọn thư mục nguồn: "${mangaTitle}" (${folderPath})`,
        step: 'trigger',
      });

      return {
        images_dir: folderPath,
        mangaTitle,
        baseSaveDir: path.dirname(folderPath),
        signal: { status: 'ready', folderPath },
      };
    },

    chapter_selector: async (node, inputs, onProgress = () => {}) => {
      const url = (typeof inputs.url === 'string' ? inputs.url : inputs.url?.url) || node.data?.defaultUrl || '';
      let chapterList = inputs.chapter_list || inputs.url?.chapter_list || null;
      let mangaTitle = inputs.mangaTitle || inputs.url?.mangaTitle || '';
      let coverUrl = inputs.coverUrl || inputs.url?.coverUrl || '';
      let siteId = inputs.siteId || inputs.url?.siteId || null;
      const mangaUrl = inputs.mangaUrl || inputs.url || url;

      if (!siteId && activeConnectors?.detectSiteIdFromUrl && url) {
        siteId = activeConnectors.detectSiteIdFromUrl(url);
      }

      if ((!chapterList || chapterList.length === 0) && url && activeConnectors) {
        assertHttpUrl(url);
        onProgress({ message: `Đang lấy danh sách chapter từ: ${url}`, step: 'filter' });
        const res = await activeConnectors.load(siteId, url, {
          sendLog: (msg) => onProgress({ message: msg, step: 'filter' }),
        });
        if (res && res.ok && Array.isArray(res.chapters)) {
          chapterList = res.chapters;
          mangaTitle = res.manga?.title || res.title || mangaTitle;
          coverUrl = res.manga?.coverUrl || res.coverUrl || coverUrl;
          siteId = res.manga?.siteId || siteId;
        } else {
          throw new Error(res?.error || `Không thể lấy danh sách chapter từ: ${url}`);
        }
      }

      if (!chapterList || !Array.isArray(chapterList) || chapterList.length === 0) {
        throw new Error('Danh sách chapter trống, vui lòng kiểm tra lại URL truyện');
      }

      const strategy = node.data?.strategy || 'all';
      const latestCount = Math.max(1, Number(node.data?.latestCount) || 1);
      const rangeValue = node.data?.rangeValue || '';
      const selectedChapterIds = Array.isArray(node.data?.selectedChapterIds) ? node.data.selectedChapterIds : [];

      let filtered = [];

      if (strategy === 'all') {
        filtered = [...chapterList];
      } else if (strategy === 'custom') {
        const idSet = new Set(selectedChapterIds);
        if (idSet.size > 0) {
          filtered = chapterList.filter(
            (ch, idx) =>
              idSet.has(ch.id) || idSet.has(ch.url) || idSet.has(String(idx)) || idSet.has(ch.title)
          );
        }
        if (filtered.length === 0) {
          filtered = [...chapterList];
        }
      } else if (strategy === 'latest') {
        const sorted = sortChaptersForExport ? sortChaptersForExport(chapterList) : [...chapterList];
        filtered = sorted.slice(-latestCount);
      } else if (strategy === 'range') {
        const ranges = parseRangeValues(rangeValue);
        filtered = chapterList.filter((ch, idx) => {
          const numStr =
            ch.chapterNumber != null
              ? String(ch.chapterNumber)
              : extractChapterNumberString
                ? extractChapterNumberString(ch.title)
                : null;
          const num = numStr != null && !isNaN(parseFloat(numStr)) ? parseFloat(numStr) : idx + 1;
          return matchesRange(num, ranges);
        });
        if (filtered.length === 0 && ranges.length > 0) {
          filtered = chapterList.filter((_, idx) => matchesRange(idx + 1, ranges));
        }
      } else {
        filtered = [...chapterList];
      }

      if (filtered.length === 0) {
        throw new Error(`Quy tắc lọc "${strategy}" không khớp chapter nào trong tổng số ${chapterList.length} chapter`);
      }

      onProgress({
        message: `Đã chọn ${filtered.length}/${chapterList.length} chapter để tải: [${filtered
          .map((c) => c.title || c.chapterName)
          .slice(0, 3)
          .join(', ')}${filtered.length > 3 ? '...' : ''}]`,
        step: 'filter',
        type: 'success',
      });

      return {
        url,
        mangaUrl,
        siteId,
        mangaTitle,
        coverUrl,
        chapter_list: filtered,
      };
    },
  };
}

module.exports = { createTriggerAdapters };
