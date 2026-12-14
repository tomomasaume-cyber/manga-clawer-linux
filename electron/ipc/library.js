'use strict';

const fs = require('fs');
const path = require('path');
const { app, ipcMain } = require('electron');
const { fetchRemoteImageAsDataUrl } = require('../lib/export/image/fetchRemoteImageForUi');
const {
  isInsideDir,
  getImageMimeType,
  resolveSafeChapterDir,
} = require('../lib/library/chapterDirResolver');

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_PATH_LENGTH = 4096;
const MAX_URL_LENGTH = 4096;
const MAX_LOCAL_IMAGE_BYTES = 50 * 1024 * 1024;
const MAX_CHAPTERS = 10000;
const ALLOWED_LOCAL_IMAGE_EXTS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.gif',
  '.bmp',
  '.avif',
  '.tif',
  '.tiff',
]);

function isSafeAbsPath(raw) {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_PATH_LENGTH) return false;
  return path.isAbsolute(trimmed);
}

function hasControlChars(raw) {
  return typeof raw === 'string' && CONTROL_CHAR_RE.test(raw);
}

function hasUnsafeParentDir(resolvedPath) {
  let cur = path.dirname(resolvedPath);
  while (cur) {
    try {
      const st = fs.lstatSync(cur);
      return st.isSymbolicLink() || !st.isDirectory();
    } catch (err) {
      if (!err || err.code !== 'ENOENT') return true;
      const parent = path.dirname(cur);
      if (parent === cur) return false;
      cur = parent;
    }
  }
  return false;
}

function isSafeDirectoryInput(dirPath) {
  if (!isSafeAbsPath(dirPath)) return false;
  const resolved = path.resolve(dirPath.trim());
  if (hasUnsafeParentDir(resolved)) return false;
  try {
    const st = fs.lstatSync(resolved);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch (err) {
    return Boolean(err && err.code === 'ENOENT');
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

function isSafePublicHttpUrl(raw) {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  if (isBlockedHost(parsed.hostname)) return false;
  return true;
}

function removeHandlerSafe(channel) {
  try {
    ipcMain.removeHandler(channel);
  } catch {
    /* channel not yet registered */
  }
}

function resolveSessionReaderModule(uri) {
  const cbzSession = require('../lib/reader/cbzSessionService');
  if (cbzSession.isSessionUri(uri)) {
    return { kind: 'cbz', mod: cbzSession };
  }
  const pdfSession = require('../lib/reader/pdfSessionService');
  if (pdfSession.isSessionUri(uri)) {
    return { kind: 'pdf', mod: pdfSession };
  }
  return null;
}

function registerLibraryIpc(ipc_context) {
  removeHandlerSafe('manga:countLocalChapters');
  ipcMain.handle('manga:countLocalChapters', (_event, payload = {}) => {
    const { baseSaveDir, mangaTitle } = payload || {};
    const { countCompletedChaptersOnDisk } = require('../lib/library/localChapterCount');
    if (hasControlChars(baseSaveDir) || hasControlChars(mangaTitle)) {
      return { ok: false, error: 'Đường dẫn hoặc tên truyện không hợp lệ.', count: 0 };
    }
    const base = String(baseSaveDir || '').trim();
    const title = String(mangaTitle || '').trim();
    if (!base || !title || !isSafeAbsPath(base)) {
      return { ok: false, error: 'Thiếu đường dẫn hoặc tên truyện.', count: 0 };
    }
    try {
      const count = countCompletedChaptersOnDisk(base, title);
      return { ok: true, count };
    } catch (e) {
      return { ok: false, error: String(e?.message || e), count: 0 };
    }
  });

  removeHandlerSafe('manga:computeFavoriteChapterSync');
  ipcMain.handle('manga:computeFavoriteChapterSync', (_event, payload = {}) => {
    const { baseSaveDir, mangaTitle, remoteChapters } = payload || {};
    const { computeFavoriteChapterSync } = require('../lib/library/computeFavoriteChapterSync');
    if (hasControlChars(baseSaveDir) || hasControlChars(mangaTitle)) {
      return { ok: false, error: 'Đường dẫn hoặc tên truyện không hợp lệ.' };
    }
    const base = String(baseSaveDir || '').trim();
    const title = String(mangaTitle || '').trim();
    if (!base || !title || !isSafeAbsPath(base)) {
      return { ok: false, error: 'Thiếu đường dẫn hoặc tên truyện.' };
    }
    if (Array.isArray(remoteChapters) && remoteChapters.length > MAX_CHAPTERS) {
      return { ok: false, error: 'Số lượng chương vượt quá giới hạn.' };
    }
    try {
      const result = computeFavoriteChapterSync(base, title, remoteChapters);
      return { ok: true, ...result };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('manga:listLocalMangaLibrary');
  ipcMain.handle('manga:listLocalMangaLibrary', async (_event, payload = {}) => {
    const baseSaveDir = payload?.baseSaveDir;
    const force = payload?.force === true;
    const { listLocalMangaUnderSaveDirAsync, listLocalMangaUnderSaveDir } = require('../lib/library/listLocalMangaLibrary');
    if (!isSafeAbsPath(baseSaveDir)) {
      return { ok: false, error: 'Thư mục lưu không hợp lệ.', items: [] };
    }
    const base = baseSaveDir.trim();
    try {
      const fn = listLocalMangaUnderSaveDirAsync || listLocalMangaUnderSaveDir;
      const items = await fn(base, true, 2, 0, { force });
      return { ok: true, items };
    } catch (e) {
      return { ok: false, error: String(e?.message || e), items: [] };
    }
  });

  removeHandlerSafe('manga:loadOfflineFromAbsolutePath');
  ipcMain.handle('manga:loadOfflineFromAbsolutePath', (_event, payload = {}) => {
    const { absoluteMangaDir } = payload || {};
    if (hasControlChars(absoluteMangaDir)) {
      return { ok: false, error: 'Đường dẫn không hợp lệ.' };
    }
    const sessionHit = resolveSessionReaderModule(absoluteMangaDir);
    if (sessionHit?.kind === 'cbz') {
      const cbzSession = sessionHit.mod;
      const sid = cbzSession.sessionIdFromUri(absoluteMangaDir);
      const session = cbzSession.getSession(sid);
      if (!session) {
        return { ok: false, error: 'Phiên CBZ đã đóng. Hãy mở lại file CBZ.' };
      }
      const chapters = [];
      for (const [folderBasename, state] of session.chaptersMap.entries()) {
        chapters.push({
          folderBasename,
          title: state.title,
          url: state.url,
        });
      }
      const manga = {
        title: session.title,
        mangaUrl: '',
        siteId: '',
        coverUrl: '',
        offlineOnly: true,
        offlineMangaDirAbsolute: cbzSession.sessionUri(sid),
        cbzTempExtractDir: cbzSession.sessionUri(sid),
        cbzFilePath: session.zipPath,
      };
      return { ok: true, manga, chapters };
    }
    if (sessionHit?.kind === 'pdf') {
      const pdfSession = sessionHit.mod;
      const sid = pdfSession.sessionIdFromUri(absoluteMangaDir);
      const session = pdfSession.getSession(sid);
      if (!session) {
        return { ok: false, error: 'Phiên PDF đã đóng. Hãy mở lại file PDF.' };
      }
      const manga = {
        title: session.title,
        mangaUrl: '',
        siteId: '',
        coverUrl: '',
        offlineOnly: true,
        offlineMangaDirAbsolute: pdfSession.sessionUri(sid),
        cbzTempExtractDir: pdfSession.sessionUri(sid),
        pdfFilePath: session.pdfPath,
      };
      const chapters = [
        {
          folderBasename: pdfSession.PDF_PAGES_FOLDER,
          title: session.title,
          url: `offline:${encodeURIComponent(pdfSession.PDF_PAGES_FOLDER)}`,
        },
      ];
      return { ok: true, manga, chapters };
    }
    if (!isSafeDirectoryInput(absoluteMangaDir)) {
      return { ok: false, error: 'Đường dẫn truyện không hợp lệ.' };
    }
    const { loadOfflineMangaFromAbsolutePath } = require('../lib/reader/loaders/loadOfflineMangaFromDisk');
    try {
      return loadOfflineMangaFromAbsolutePath(absoluteMangaDir.trim());
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('manga:loadOfflineFromDisk');
  ipcMain.handle('manga:loadOfflineFromDisk', (_event, payload = {}) => {
    const { baseSaveDir, mangaTitle } = payload || {};
    const { loadOfflineMangaFromDisk } = require('../lib/reader/loaders/loadOfflineMangaFromDisk');
    if (hasControlChars(baseSaveDir) || hasControlChars(mangaTitle)) {
      return { ok: false, error: 'Đường dẫn hoặc tên truyện không hợp lệ.' };
    }
    const base = String(baseSaveDir || '').trim();
    const mt = String(mangaTitle || '').trim();
    if (!base || !mt || !isSafeDirectoryInput(base)) {
      return { ok: false, error: 'Thiếu thư mục lưu hoặc tên truyện.' };
    }
    try {
      return loadOfflineMangaFromDisk(base, mt);
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('manga:fetchRemoteImageAsDataUrl');
  ipcMain.handle('manga:fetchRemoteImageAsDataUrl', async (_event, imageUrl) => {
    if (!isSafePublicHttpUrl(imageUrl)) {
      return null;
    }
    try {
      return await fetchRemoteImageAsDataUrl(imageUrl.trim());
    } catch {
      return null;
    }
  });

  removeHandlerSafe('manga:listChapterImageFiles');
  ipcMain.handle(
    'manga:listChapterImageFiles',
    async (_event, payload = {}) => {
      const { baseSaveDir, mangaTitle, chapterTitle, folderBasename, offlineMangaDirAbsolute, volume } = payload || {};
      if (hasControlChars(chapterTitle) || hasControlChars(folderBasename) || hasControlChars(mangaTitle)) {
        return { ok: false, error: 'Tham số không hợp lệ.', files: [] };
      }
      const sessionHit = resolveSessionReaderModule(offlineMangaDirAbsolute);
      if (sessionHit) {
        const sid = sessionHit.mod.sessionIdFromUri(offlineMangaDirAbsolute);
        const fb = String(folderBasename || '').trim();
        if (!fb) {
          return { ok: false, error: 'Thiếu thư mục chương.', files: [] };
        }
        return sessionHit.mod.listChapterFiles(sid, fb);
      }

      if (baseSaveDir && !isSafeDirectoryInput(baseSaveDir)) {
        return { ok: false, error: 'Đường dẫn không hợp lệ.', files: [] };
      }
      if (offlineMangaDirAbsolute && !isSafeDirectoryInput(offlineMangaDirAbsolute)) {
        return { ok: false, error: 'Đường dẫn không hợp lệ.', files: [] };
      }

      const ct = String(chapterTitle || '').trim();
      const mangaRoot = ipc_context.resolveMangaRootForRead(baseSaveDir, mangaTitle, offlineMangaDirAbsolute);
      if (!mangaRoot || !ct) {
        return { ok: false, error: 'Thiếu đường dẫn hoặc tên.', files: [] };
      }

      const dirRes = resolveSafeChapterDir({
        mangaRoot,
        baseSaveDir,
        mangaTitle,
        chapterTitle: ct,
        folderBasename,
        offlineMangaDirAbsolute,
        volume,
        chapterFolderSettings: ipc_context.getChapterFolderSettings(),
      });
      if (!dirRes.ok) {
        return { ok: false, error: dirRes.error, files: [] };
      }

      const { listChapterImageFiles } = require('../lib/library/listChapterImageFiles');
      let listResult = listChapterImageFiles(dirRes.chapterDir, dirRes.listOptions);
      if (listResult.ok && Array.isArray(listResult.files) && listResult.files.length === 0) {
        const { ensureChapterPdfRenderedAsPngPages } = require('../lib/library/ensureChapterPdfRenderedAsPngPages');
        const ensured = await ensureChapterPdfRenderedAsPngPages(dirRes.chapterDir);
        if (!ensured.ok) {
          return { ok: false, error: ensured.error || 'Không render được PDF chương.', files: [] };
        }
        listResult = listChapterImageFiles(dirRes.chapterDir, dirRes.listOptions);
      }
      return listResult;
    }
  );

  removeHandlerSafe('manga:filterChaptersWithLocalImages');
  ipcMain.handle('manga:filterChaptersWithLocalImages', (_event, payload = {}) => {
    const { baseSaveDir, mangaTitle, chapters, absoluteMangaDir } = payload || {};
    if (Array.isArray(chapters) && chapters.length > MAX_CHAPTERS) {
      return { ok: false, error: 'Số lượng chương vượt quá giới hạn.', chapters: [] };
    }
    if (hasControlChars(absoluteMangaDir) || hasControlChars(baseSaveDir) || hasControlChars(mangaTitle)) {
      return { ok: false, error: 'Tham số không hợp lệ.', chapters: [] };
    }
    const sessionHit = resolveSessionReaderModule(absoluteMangaDir);
    if (sessionHit?.kind === 'cbz') {
      const cbzSession = sessionHit.mod;
      const sid = cbzSession.sessionIdFromUri(absoluteMangaDir);
      const session = cbzSession.getSession(sid);
      if (!session) return { ok: false, error: 'Phiên CBZ đã đóng.', chapters: [] };
      const items = Array.isArray(chapters) ? chapters : [];
      const keep = items.filter((c) =>
        session.chaptersMap.has(String(c?.folderBasename || '').trim())
      );
      return { ok: true, chapters: keep };
    }
    if (sessionHit?.kind === 'pdf') {
      const pdfSession = sessionHit.mod;
      const sid = pdfSession.sessionIdFromUri(absoluteMangaDir);
      const session = pdfSession.getSession(sid);
      if (!session) return { ok: false, error: 'Phiên PDF đã đóng.', chapters: [] };
      const items = Array.isArray(chapters) ? chapters : [];
      const keep = items.filter(
        (c) => String(c?.folderBasename || '').trim() === pdfSession.PDF_PAGES_FOLDER
      );
      return { ok: true, chapters: keep };
    }

    const { filterChaptersWithLocalImages, filterChaptersWithLocalImagesAbsolute } = require('../lib/library/filterChaptersWithLocalImages');
    const absDir = String(absoluteMangaDir || '').trim();
    if (absDir) {
      if (!isSafeDirectoryInput(absDir)) {
        return { ok: false, error: 'Đường dẫn truyện không hợp lệ.', chapters: [] };
      }
      try {
        const list = filterChaptersWithLocalImagesAbsolute(absDir, chapters);
        return { ok: true, chapters: list };
      } catch (e) {
        return { ok: false, error: String(e?.message || e), chapters: [] };
      }
    }
    const base = String(baseSaveDir || '').trim();
    const mt = String(mangaTitle || '').trim();
    if (!base || !mt || !isSafeDirectoryInput(base)) {
      return { ok: false, error: 'Thiếu đường dẫn hoặc tên truyện.', chapters: [] };
    }
    try {
      const list = filterChaptersWithLocalImages(base, mt, chapters, ipc_context.getChapterFolderSettings());
      return { ok: true, chapters: list };
    } catch (e) {
      return { ok: false, error: String(e?.message || e), chapters: [] };
    }
  });

  removeHandlerSafe('manga:checkChapterSubfolders');
  ipcMain.handle('manga:checkChapterSubfolders', async (_event, payload = {}) => {
    const { checkChaptersWithSubfolderImages } = require('../lib/export/exportCbz');
    if (hasControlChars(payload?.baseSaveDir) || hasControlChars(payload?.mangaTitle)) {
      return { ok: false, affected: [], error: 'Tham số không hợp lệ.' };
    }
    const base = String(payload?.baseSaveDir || '').trim();
    const mt = String(payload?.mangaTitle || '').trim();
    const chapters = Array.isArray(payload?.chapters) ? payload.chapters : [];
    if (!base || !mt || !isSafeDirectoryInput(base)) return { ok: false, affected: [] };
    if (chapters.length > MAX_CHAPTERS) {
      return { ok: false, affected: [], error: 'Số lượng chương vượt quá giới hạn.' };
    }
    try {
      const affected = checkChaptersWithSubfolderImages(base, mt, chapters, ipc_context.getChapterFolderSettings());
      return { ok: true, affected };
    } catch (e) {
      return { ok: false, affected: [], error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('manga:readLocalChapterImage');
  ipcMain.handle(
    'manga:readLocalChapterImage',
    async (_event, payload = {}) => {
      const { baseSaveDir, mangaTitle, chapterTitle, fileName, folderBasename, offlineMangaDirAbsolute, volume } = payload || {};
      if (hasControlChars(fileName) || hasControlChars(folderBasename) || hasControlChars(chapterTitle) || hasControlChars(mangaTitle)) {
        return { ok: false, error: 'Tham số không hợp lệ.' };
      }
      const sessionHit = resolveSessionReaderModule(offlineMangaDirAbsolute);
      if (sessionHit) {
        const sid = sessionHit.mod.sessionIdFromUri(offlineMangaDirAbsolute);
        const fb = String(folderBasename || '').trim();
        const fn = String(fileName || '').replace(/\\/g, '/').trim();
        if (!fb || !fn || fn.includes('..')) {
          return { ok: false, error: 'Tham số không hợp lệ.' };
        }
        const res = await sessionHit.mod.readEntryBytes(sid, fb, fn);
        if (!res.ok) return { ok: false, error: res.error || 'Không đọc được ảnh.' };
        return { ok: true, dataUrl: `data:${res.mime};base64,${res.buffer.toString('base64')}` };
      }

      if (baseSaveDir && !isSafeDirectoryInput(baseSaveDir)) {
        return { ok: false, error: 'Đường dẫn không hợp lệ.' };
      }
      if (offlineMangaDirAbsolute && !isSafeDirectoryInput(offlineMangaDirAbsolute)) {
        return { ok: false, error: 'Đường dẫn không hợp lệ.' };
      }

      const ct = String(chapterTitle || '').trim();
      const normalized = String(fileName || '').replace(/\\/g, '/').trim();
      const mangaRoot = ipc_context.resolveMangaRootForRead(baseSaveDir, mangaTitle, offlineMangaDirAbsolute);
      if (!mangaRoot || !ct || !normalized) {
        return { ok: false, error: 'Tham số không hợp lệ.' };
      }
      if (normalized.includes('\0') || normalized.includes('..')) {
        return { ok: false, error: 'Tên file không hợp lệ.' };
      }
      const pathSegments = normalized.split('/').filter(Boolean);
      if (pathSegments.length === 0 || pathSegments.length > 2) {
        return { ok: false, error: 'Tên file không hợp lệ.' };
      }
      const { CHAPTER_PDF_RASTER_SUBDIR } = require('../lib/library/listChapterImageFiles');
      if (pathSegments.length === 2 && pathSegments[0] !== CHAPTER_PDF_RASTER_SUBDIR) {
        return { ok: false, error: 'Tên file không hợp lệ.' };
      }

      const dirRes = resolveSafeChapterDir({
        mangaRoot,
        baseSaveDir,
        mangaTitle,
        chapterTitle: ct,
        folderBasename,
        offlineMangaDirAbsolute,
        volume,
        chapterFolderSettings: ipc_context.getChapterFolderSettings(),
      });
      if (!dirRes.ok) {
        return { ok: false, error: dirRes.error };
      }

      const resolvedFile = path.resolve(dirRes.chapterDir, ...pathSegments);
      if (!isInsideDir(dirRes.chapterDir, resolvedFile)) {
        return { ok: false, error: 'Đường dẫn không hợp lệ.' };
      }
      const fileExt = path.extname(resolvedFile).toLowerCase();
      if (!ALLOWED_LOCAL_IMAGE_EXTS.has(fileExt)) {
        return { ok: false, error: 'Định dạng file không được hỗ trợ.' };
      }
      try {
        const st = fs.lstatSync(resolvedFile);
        if (st.isSymbolicLink() || !st.isFile()) {
          return { ok: false, error: 'Đường dẫn file không hợp lệ.' };
        }
        if (st.size <= 0) {
          return { ok: false, error: 'File rỗng.' };
        }
        if (st.size > MAX_LOCAL_IMAGE_BYTES) {
          return { ok: false, error: 'Kích thước ảnh vượt quá giới hạn.' };
        }
        const realChapterDir = fs.realpathSync(dirRes.chapterDir);
        const realFile = fs.realpathSync(resolvedFile);
        if (!isInsideDir(realChapterDir, realFile)) {
          return { ok: false, error: 'Đường dẫn không hợp lệ.' };
        }
        const buf = fs.readFileSync(realFile);
        if (!buf.length) return { ok: false, error: 'File rỗng.' };
        const mime = getImageMimeType(realFile);
        return { ok: true, dataUrl: `data:${mime};base64,${buf.toString('base64')}`, absPath: resolvedFile };
      } catch (e) {
        if (e && e.code === 'ENOENT') {
          return { ok: false, error: 'Không tìm thấy file.' };
        }
        return { ok: false, error: String(e?.message || e) };
      }
    }
  );

  removeHandlerSafe('manga:filterExistingPaths');
  ipcMain.handle('manga:filterExistingPaths', async (_event, payload = {}) => {
    const { filterExistingPaths } = require('../lib/library/filterExistingPaths');
    try {
      const rawPaths = Array.isArray(payload?.paths) ? payload.paths : [];
      if (rawPaths.length > MAX_CHAPTERS) {
        return { ok: false, existingPaths: [], error: 'Số lượng đường dẫn vượt quá giới hạn.' };
      }
      const paths = rawPaths.slice(0, MAX_CHAPTERS);
      const existingPaths = await filterExistingPaths(paths);
      const gdriveReadCacheDir =
        app && typeof app.getPath === 'function'
          ? path.resolve(path.join(app.getPath('userData'), 'gdrive', 'read-cache'))
          : '';
      return { ok: true, existingPaths, gdriveReadCacheDir };
    } catch (e) {
      return { ok: false, existingPaths: [], error: String(e?.message || e) };
    }
  });
}

module.exports = { registerLibraryIpc };
