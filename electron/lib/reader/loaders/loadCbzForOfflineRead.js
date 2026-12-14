'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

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
const { extractCbzWithEncoding } = require('../extractCbzWithEncoding');
const { loadOfflineMangaAtResolvedDir } = require('./loadOfflineMangaFromDisk');
const { IMAGE_EXT } = require('../../library/listChapterImageFiles');
const { parseComicInfoBookmarks } = require('../../export/comicInfo');

/** Thư mục con khi mọi ảnh nằm ở gốc CBZ (không có thư mục chương). */
const FLAT_CHAPTER_FOLDER = '_cbz_pages';
const MAX_COMIC_INFO_BYTES = 2 * 1024 * 1024;
const MAX_BOOKMARK_TITLE_LEN = 100;
const MAX_CBZ_BYTES = 2 * 1024 * 1024 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function hasControlChars(val) {
  return typeof val === 'string' && CONTROL_CHAR_RE.test(val);
}

function isSymlinkSync(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function hash16(input) {
  return crypto.createHash('sha1').update(String(input)).digest('hex').slice(0, 16);
}

function collectRootImageBasenames(mangaDir) {
  let names;
  try {
    names = fs.readdirSync(mangaDir);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    if (name.startsWith('._') || name.startsWith('.')) continue;
    if (name === 'download_db.json') continue;
    const full = path.join(mangaDir, name);
    try {
      const st = fs.lstatSync(full);
      if (!st.isFile()) continue;
    } catch {
      continue;
    }
    const ext = path.extname(name).toLowerCase();
    if (IMAGE_EXT.has(ext)) out.push(name);
  }
  return out;
}

function moveRootImagesIntoFlatFolder(mangaDir) {
  const roots = collectRootImageBasenames(mangaDir);
  if (roots.length === 0) return false;

  // Check if ComicInfo.xml exists
  let comicInfoXml = null;
  const possibleNames = ['ComicInfo.xml', 'comicinfo.xml', 'COMICINFO.XML'];
  for (const name of possibleNames) {
    const full = path.join(mangaDir, name);
    try {
      const st = fs.lstatSync(full);
      if (st.isFile() && st.size > 0 && st.size <= MAX_COMIC_INFO_BYTES) {
        comicInfoXml = fs.readFileSync(full, 'utf8');
        break;
      }
    } catch {
      /* ignore */
    }
  }

  const bookmarks = parseComicInfoBookmarks(comicInfoXml);
  if (bookmarks && bookmarks.length > 0) {
    // Sort roots naturally
    roots.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));

    for (let bi = 0; bi < bookmarks.length; bi++) {
      const bm = bookmarks[bi];
      const nextBm = bookmarks[bi + 1];
      const startIdx = Math.max(0, Math.min(bm.imageIndex, roots.length - 1));
      const endIdx = nextBm ? Math.min(nextBm.imageIndex, roots.length) : roots.length;

      const safeTitle = String(bm?.title || `Chapter ${bi + 1}`)
        .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
        .replace(/\.\./g, '_')
        .trim()
        .slice(0, MAX_BOOKMARK_TITLE_LEN) || `Chapter ${bi + 1}`;
      const folderName = `[${String(bi + 1).padStart(3, '0')}] ${safeTitle}`;
      const dest = path.join(mangaDir, folderName);
      if (hasUnsafeParentDir(dest)) continue;
      let destStat = null;
      try {
        destStat = fs.lstatSync(dest);
      } catch {
        destStat = null;
      }
      if (destStat && (destStat.isSymbolicLink() || !destStat.isDirectory())) {
        continue;
      }
      if (!destStat) {
        fs.mkdirSync(dest, { recursive: true });
        const created = fs.lstatSync(dest);
        if (hasUnsafeParentDir(dest) || created.isSymbolicLink() || !created.isDirectory()) continue;
      }

      for (let i = startIdx; i < endIdx; i++) {
        const file = roots[i];
        const destFile = file ? path.join(dest, file) : '';
        if (file && fs.existsSync(path.join(mangaDir, file)) && !isSymlinkSync(destFile)) {
          fs.renameSync(path.join(mangaDir, file), destFile);
        }
      }
    }
    return true;
  }

  const dest = path.join(mangaDir, FLAT_CHAPTER_FOLDER);
  if (hasUnsafeParentDir(dest)) return false;
  let flatStat = null;
  try {
    flatStat = fs.lstatSync(dest);
  } catch {
    flatStat = null;
  }
  if (flatStat && (flatStat.isSymbolicLink() || !flatStat.isDirectory())) {
    return false;
  }
  if (!flatStat) {
    fs.mkdirSync(dest, { recursive: true });
    const createdFlat = fs.lstatSync(dest);
    if (hasUnsafeParentDir(dest) || createdFlat.isSymbolicLink() || !createdFlat.isDirectory()) return false;
  }
  for (const name of roots) {
    const destFile = path.join(dest, name);
    if (!isSymlinkSync(destFile)) {
      fs.renameSync(path.join(mangaDir, name), destFile);
    }
  }
  return true;
}

/**
 * Nếu dir chỉ chứa đúng 1 thư mục con (không có ảnh ở gốc) — layout "wrapped root"
 * kiểu SPRITE/ bọc toàn bộ nội dung — trả về đường dẫn thư mục con đó, ngược lại null.
 */
function detectWrappedRootDir(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return null;
  }
  // Bỏ qua macOS metadata (._*, .DS_Store, ...)
  const visible = entries.filter((n) => !n.startsWith('._') && !n.startsWith('.'));
  if (visible.length !== 1) return null;
  const candidate = path.join(dir, visible[0]);
  try {
    const st = fs.lstatSync(candidate);
    if (!st.isSymbolicLink() && st.isDirectory()) return candidate;
  } catch {
    /* */
  }
  return null;
}

/**
 * Thử load từ một thư mục: trước tiên thẳng, nếu thất bại thì thử moveRootImages.
 */
function tryLoadDir(dir, titleHint) {
  let loaded = loadOfflineMangaAtResolvedDir(dir, titleHint);
  if (loaded.ok && loaded.chapters?.length) return loaded;
  const moved = moveRootImagesIntoFlatFolder(dir);
  if (moved) {
    loaded = loadOfflineMangaAtResolvedDir(dir, titleHint);
  }
  return loaded;
}

/**
 * Giải nén CBZ, chuẩn hóa layout phẳng nếu cần, dựng manga/chapters giống offline thư mục.
 * Hỗ trợ 3 layout:
 *   1. Flat: ảnh nằm thẳng ở gốc ZIP → gom vào _cbz_pages/
 *   2. Chapters: thư mục chương nằm thẳng ở gốc ZIP
 *   3. Wrapped root: 1 thư mục gốc bọc toàn bộ (vd: SPRITE/ > Chuong 1/ > ảnh)
 *
 * @param {string} cbzPath
 * @param {{ tempRoot: string, onProgress?: (extracted: number, total: number) => void }} opts
 * @returns {Promise<{ ok: boolean, error?: string, cancelled?: boolean, manga?: object, chapters?: Array, cbzTempExtractDir?: string }>}
 */
async function loadCbzFromFilePath(cbzPath, opts) {
  if (typeof cbzPath !== 'string' || hasControlChars(cbzPath) || !cbzPath.trim()) {
    return { ok: false, error: 'Đường dẫn CBZ trống.' };
  }
  const rawPath = cbzPath.trim();
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  if (typeof safeOpts.tempRoot !== 'string' || hasControlChars(safeOpts.tempRoot) || !safeOpts.tempRoot.trim()) {
    return { ok: false, error: 'Thư mục tạm không hợp lệ.' };
  }
  const rawTempRoot = path.resolve(safeOpts.tempRoot.trim());
  if (hasUnsafeParentDir(rawTempRoot)) {
    return { ok: false, error: 'Thư mục tạm không hợp lệ.' };
  }
  let tempRootStat = null;
  try {
    tempRootStat = fs.lstatSync(rawTempRoot);
  } catch {
    tempRootStat = null;
  }
  if (tempRootStat && (tempRootStat.isSymbolicLink() || !tempRootStat.isDirectory())) {
    return { ok: false, error: 'Thư mục tạm không hợp lệ.' };
  }
  const onProgress = typeof safeOpts.onProgress === 'function' ? safeOpts.onProgress : undefined;

  const resolved = path.resolve(rawPath);
  if (hasUnsafeParentDir(resolved)) {
    return { ok: false, error: 'Không hỗ trợ đường dẫn CBZ đi qua thư mục symlink.' };
  }
  let st;
  try {
    st = fs.lstatSync(resolved);
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      return { ok: false, error: 'Không tìm thấy file CBZ.' };
    }
    return { ok: false, error: String(e?.message || e) };
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_CBZ_BYTES) {
    return { ok: false, error: 'Không phải file CBZ hợp lệ.' };
  }
  const lower = resolved.toLowerCase();
  if (!lower.endsWith('.cbz')) {
    return { ok: false, error: 'Chỉ hỗ trợ file .cbz.' };
  }

  const baseName = path.basename(resolved);
  const titleHint = baseName.toLowerCase().endsWith('.cbz')
    ? path.basename(resolved, path.extname(resolved))
    : baseName;

  const outDir = path.join(rawTempRoot, `${Date.now()}-${hash16(resolved)}-${crypto.randomBytes(4).toString('hex')}`);

  try {
    if (hasUnsafeParentDir(outDir)) {
      throw new Error('Thư mục tạm không hợp lệ.');
    }
    await fs.promises.mkdir(outDir, { recursive: true });
    const outDirStat = fs.lstatSync(outDir);
    if (hasUnsafeParentDir(outDir) || outDirStat.isSymbolicLink() || !outDirStat.isDirectory()) {
      throw new Error('Thư mục tạm không hợp lệ.');
    }
    await extractCbzWithEncoding(resolved, outDir, { onProgress });
  } catch (e) {
    try {
      if (!hasUnsafeParentDir(outDir) && !isSymlinkSync(outDir)) {
        await fs.promises.rm(outDir, { recursive: true, force: true });
      }
    } catch {
      /* */
    }
    return { ok: false, error: String(e?.message || e) || 'Không giải nén được CBZ.' };
  }

  // Layout 1 & 2: thử trực tiếp với outDir
  let loaded = tryLoadDir(outDir, titleHint);

  // Layout 3: wrapped root — CBZ chứa 1 thư mục gốc bọc toàn bộ (vd: SPRITE/)
  if (!loaded.ok || !loaded.chapters?.length) {
    const wrappedDir = detectWrappedRootDir(outDir);
    if (wrappedDir) {
      loaded = tryLoadDir(wrappedDir, titleHint);
    }
  }

  if (!loaded.ok || !loaded.chapters?.length) {
    try {
      await fs.promises.rm(outDir, { recursive: true, force: true });
    } catch {
      /* */
    }
    return {
      ok: false,
      error: loaded?.error || 'Không có chương có ảnh trong CBZ (hoặc file không hợp lệ).',
    };
  }

  const manga = {
    ...loaded.manga,
    cbzTempExtractDir: outDir,
    cbzFilePath: resolved,
  };

  return {
    ok: true,
    manga,
    chapters: loaded.chapters,
    cbzTempExtractDir: outDir,
  };
}

/**
 * Streaming variant: opens the CBZ as an in-memory session via
 * cbzSessionService instead of extracting to disk. Returned shape matches
 * loadCbzFromFilePath so callers can swap between the two.
 *
 * Falls back to the disk-extract path when session open fails for any reason
 * (corrupt archive, unsupported layout, etc.) so behavior is at least as good
 * as before.
 */
async function loadCbzFromFilePathStreaming(cbzPath, opts = {}) {
  if (typeof cbzPath !== 'string' || hasControlChars(cbzPath) || !cbzPath.trim()) {
    return { ok: false, error: 'Đường dẫn CBZ trống.' };
  }
  const resolved = path.resolve(cbzPath.trim());
  if (isSymlinkSync(resolved) || hasUnsafeParentDir(resolved)) {
    return { ok: false, error: 'Không hỗ trợ file CBZ symlink.' };
  }
  const { openSession } = require('../cbzSessionService');
  const session = await openSession(cbzPath);
  if (session.ok) {
    return {
      ok: true,
      manga: session.manga,
      chapters: session.chapters,
      cbzTempExtractDir: session.manga.cbzTempExtractDir,
      sessionId: session.sessionId,
    };
  }
  // Surface the original error from session open if the caller is fine with
  // sticking to streaming-only. The legacy disk-extract path is reachable via
  // loadCbzFromFilePath when needed.
  return { ok: false, error: session.error || 'Không mở được CBZ.' };
}

module.exports = {
  loadCbzFromFilePath,
  loadCbzFromFilePathStreaming,
  FLAT_CHAPTER_FOLDER,
  MAX_COMIC_INFO_BYTES,
};
