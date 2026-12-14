'use strict';

const fs = require('fs');
const path = require('path');
const { countCompletedChaptersAtPath } = require('./localChapterCount');
const { findLocalCoverInMangaDir } = require('./findLocalCoverFile');
const { IMAGE_EXT } = require('./listChapterImageFiles');
const { defaultLibraryScanCache } = require('./libraryScanCache');

const COVER_RE = /^(cover|poster|folder|thumb|thumbnail|front)\.(jpe?g|png|webp|avif|gif|bmp)$/i;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const MAX_DB_BYTES = 10 * 1024 * 1024;
const MAX_MANGA_ITEMS = 10_000;

function isSymlinkSync(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function findLocalCoverFast(mangaDir, entries) {
  if (Array.isArray(entries)) {
    for (const ent of entries) {
      if (typeof ent.isSymbolicLink === 'function' && ent.isSymbolicLink()) continue;
      if (ent.isDirectory && ent.isDirectory()) continue;
      const n = typeof ent === 'string' ? ent : ent.name;
      if (typeof n !== 'string' || n.startsWith('.') || n.startsWith('._')) continue;
      if (COVER_RE.test(n)) {
        const fp = path.join(mangaDir, n);
        try {
          const st = fs.lstatSync(fp);
          if (!st.isSymbolicLink() && st.isFile() && st.size > 0) return path.resolve(fp);
        } catch {
          /* */
        }
      }
    }
    for (const ent of entries) {
      if (typeof ent.isSymbolicLink === 'function' && ent.isSymbolicLink()) continue;
      if (ent.isDirectory && ent.isDirectory()) continue;
      const n = typeof ent === 'string' ? ent : ent.name;
      if (typeof n !== 'string' || n.startsWith('.') || n.startsWith('._')) continue;
      const ext = path.extname(n).toLowerCase();
      if (IMAGE_EXT.has(ext)) {
        const fp = path.join(mangaDir, n);
        try {
          const st = fs.lstatSync(fp);
          if (!st.isSymbolicLink() && st.isFile() && st.size > 0) return path.resolve(fp);
        } catch {
          /* */
        }
      }
    }
  }
  return findLocalCoverInMangaDir(mangaDir) || undefined;
}

function parseDbFile(mangaDir) {
  const dbFile = path.join(mangaDir, 'download_db.json');
  let hasDb = false;
  let mangaUrl = '';
  let siteId = '';
  try {
    const st = fs.lstatSync(dbFile);
    if (!st.isSymbolicLink() && st.isFile()) {
      hasDb = true;
      if (st.size <= MAX_DB_BYTES) {
        const raw = fs.readFileSync(dbFile, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          mangaUrl = String(parsed.mangaUrl || '').trim();
          siteId = String(parsed.connector || '').trim();
        }
      }
    }
  } catch {
    /* ignore missing or corrupt db */
  }
  return { hasDb, mangaUrl, siteId };
}

const COMIC_ARCHIVE_EXTS = new Set([
  '.cbz',
  '.zip',
  '.cbr',
  '.rar',
  '.pdf',
  '.epub',
  '.mobi',
  '.azw',
  '.azw3',
]);

function getComicArchivesInDir(dirPath) {
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    const archives = [];
    for (const ent of entries) {
      if (ent.isSymbolicLink() || !ent.isFile()) continue;
      const n = ent.name;
      if (n.startsWith('.') || n.startsWith('._')) continue;
      const ext = path.extname(n).toLowerCase();
      if (COMIC_ARCHIVE_EXTS.has(ext)) {
        archives.push(n);
      }
    }
    return archives;
  } catch {
    return [];
  }
}

async function getComicArchivesInDirAsync(dirPath) {
  try {
    const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
    const archives = [];
    for (const ent of entries) {
      if (ent.isSymbolicLink() || !ent.isFile()) continue;
      const n = ent.name;
      if (n.startsWith('.') || n.startsWith('._')) continue;
      const ext = path.extname(n).toLowerCase();
      if (COMIC_ARCHIVE_EXTS.has(ext)) {
        archives.push(n);
      }
    }
    return archives;
  } catch {
    return [];
  }
}

function hasSafeRegularDbSync(dirPath) {
  try {
    const st = fs.lstatSync(path.join(dirPath, 'download_db.json'));
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function hasChildManga(dirPath) {
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isSymbolicLink() || !ent.isDirectory() || ent.name.startsWith('.') || ent.name.startsWith('._')) continue;
      const subPath = path.join(dirPath, ent.name);
      if (hasSafeRegularDbSync(subPath)) return true;

      let innerEntries;
      try {
        innerEntries = fs.readdirSync(subPath, { withFileTypes: true });
      } catch {
        continue;
      }
      const hasArchive = innerEntries.some(
        (ie) =>
          !ie.isSymbolicLink() &&
          ie.isFile() &&
          !ie.name.startsWith('.') &&
          !ie.name.startsWith('._') &&
          COMIC_ARCHIVE_EXTS.has(path.extname(ie.name).toLowerCase())
      );
      if (hasArchive) return true;

      const hasInnerDirs = innerEntries.some(
        (ie) => !ie.isSymbolicLink() && ie.isDirectory() && !ie.name.startsWith('.') && !ie.name.startsWith('._')
      );
      if (hasInnerDirs) {
        const count = countCompletedChaptersAtPath(subPath);
        if (count > 0) return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

async function hasChildMangaAsync(dirPath) {
  try {
    const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isSymbolicLink() || !ent.isDirectory() || ent.name.startsWith('.') || ent.name.startsWith('._')) continue;
      const subPath = path.join(dirPath, ent.name);
      if (hasSafeRegularDbSync(subPath)) return true;

      let innerEntries;
      try {
        innerEntries = await fs.promises.readdir(subPath, { withFileTypes: true });
      } catch {
        continue;
      }
      const hasArchive = innerEntries.some(
        (ie) =>
          !ie.isSymbolicLink() &&
          ie.isFile() &&
          !ie.name.startsWith('.') &&
          !ie.name.startsWith('._') &&
          COMIC_ARCHIVE_EXTS.has(path.extname(ie.name).toLowerCase())
      );
      if (hasArchive) return true;

      const hasInnerDirs = innerEntries.some(
        (ie) => !ie.isSymbolicLink() && ie.isDirectory() && !ie.name.startsWith('.') && !ie.name.startsWith('._')
      );
      if (hasInnerDirs) {
        const count = countCompletedChaptersAtPath(subPath);
        if (count > 0) return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Liệt kê thư mục truyện con của thư mục Lưu tại có ít nhất một chương đọc được (DB hoặc ảnh),
 * hoặc chứa tệp nén truyện tranh (CBZ, CBR, ZIP...).
 * Hỗ trợ quét lồng nhau (nested categories/subdirectories) nhiều cấp.
 * @param {string} baseSaveDir
 * @param {boolean} [allowNested=true]
 * @param {number} [maxDepth=2]
 * @param {number} [currentDepth=0]
 * @param {object} [options={}]
 * @returns {Array<{ mangaTitle: string, chapterCount: number, hasDb: boolean, absolutePath: string, category?: string, archiveKind?: 'cbz'|'archive' }>}
 */
function listLocalMangaUnderSaveDir(baseSaveDir, allowNested = true, maxDepth = 2, currentDepth = 0, options = {}) {
  if (typeof baseSaveDir !== 'string' || CONTROL_CHAR_RE.test(baseSaveDir)) return [];
  const trimmed = baseSaveDir.trim();
  if (!trimmed) return [];
  const base = path.resolve(trimmed);
  let baseSt;
  try {
    baseSt = fs.lstatSync(base);
  } catch {
    return [];
  }
  if (baseSt.isSymbolicLink() || !baseSt.isDirectory()) return [];
  const rawMaxDepth = Number(maxDepth);
  const clampedMaxDepth = Number.isFinite(rawMaxDepth) ? Math.min(10, Math.max(0, Math.floor(rawMaxDepth))) : 2;
  let names;
  try {
    names = fs.readdirSync(base);
  } catch {
    return [];
  }
  const out = [];
  const seen = new Set();
  const force = options?.force === true;
  const cache = options?.cache || defaultLibraryScanCache;

  for (const name of names) {
    if (out.length >= MAX_MANGA_ITEMS) break;
    if (name.startsWith('.') || name.startsWith('._')) continue;
    const mangaDir = path.join(base, name);
    let st;
    try {
      st = fs.lstatSync(mangaDir);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) continue;

    const absPath = path.resolve(mangaDir);
    const dbFile = path.join(mangaDir, 'download_db.json');
    let hasDb = false;
    let dbMtimeMs = null;
    try {
      const dbSt = fs.lstatSync(dbFile);
      if (!dbSt.isSymbolicLink() && dbSt.isFile()) {
        hasDb = true;
        dbMtimeMs = dbSt.mtimeMs;
      }
    } catch {
      /* no db */
    }

    if (!force && cache) {
      const cached = cache.get(absPath, st.mtimeMs, dbMtimeMs);
      if (cached) {
        if (!seen.has(cached.absolutePath)) {
          seen.add(cached.absolutePath);
          out.push(cached);
        }
        continue;
      }
    }

    // Fast path: Nếu có download_db.json, đây chắc chắn là 1 bộ truyện (không thể là Category)
    if (hasDb) {
      const chapterCount = countCompletedChaptersAtPath(mangaDir);
      if (chapterCount > 0) {
        const { mangaUrl, siteId } = parseDbFile(mangaDir);
        let dirEntries;
        try {
          dirEntries = fs.readdirSync(mangaDir, { withFileTypes: true });
        } catch {
          dirEntries = [];
        }
        const localCoverPath = findLocalCoverFast(mangaDir, dirEntries);
        const item = {
          mangaTitle: name,
          chapterCount,
          hasDb: true,
          mangaUrl,
          siteId,
          absolutePath: absPath,
          ...(localCoverPath ? { localCoverPath } : {}),
        };
        if (cache) cache.set(absPath, st.mtimeMs, dbMtimeMs, item);
        if (!seen.has(absPath)) {
          seen.add(absPath);
          out.push(item);
        }
        continue;
      }
    }

    // Nếu thư mục này chứa các bộ truyện con bên trong -> nó là Category/Container, quét đệ quy tiếp
    if (allowNested && currentDepth < clampedMaxDepth && hasChildManga(mangaDir)) {
      const subManga = listLocalMangaUnderSaveDir(mangaDir, allowNested, clampedMaxDepth, currentDepth + 1, options);
      for (const sm of subManga) {
        if (out.length >= MAX_MANGA_ITEMS) break;
        if (!seen.has(sm.absolutePath)) {
          seen.add(sm.absolutePath);
          out.push({
            ...sm,
            category: sm.category || name,
          });
        }
      }
      continue;
    }

    const chapterCount = countCompletedChaptersAtPath(mangaDir);
    if (chapterCount > 0) {
      const { mangaUrl, siteId } = parseDbFile(mangaDir);
      let dirEntries;
      try {
        dirEntries = fs.readdirSync(mangaDir, { withFileTypes: true });
      } catch {
        dirEntries = [];
      }
      const localCoverPath = findLocalCoverFast(mangaDir, dirEntries);
      const item = {
        mangaTitle: name,
        chapterCount,
        hasDb: false,
        mangaUrl,
        siteId,
        absolutePath: absPath,
        ...(localCoverPath ? { localCoverPath } : {}),
      };
      if (cache) cache.set(absPath, st.mtimeMs, null, item);
      if (!seen.has(absPath)) {
        seen.add(absPath);
        out.push(item);
      }
      continue;
    }

    const archiveFiles = getComicArchivesInDir(mangaDir);
    if (archiveFiles.length > 0) {
      const isPureCbz = archiveFiles.every((f) => f.toLowerCase().endsWith('.cbz'));
      let dirEntries;
      try {
        dirEntries = fs.readdirSync(mangaDir, { withFileTypes: true });
      } catch {
        dirEntries = [];
      }
      const localCoverPath = findLocalCoverFast(mangaDir, dirEntries);
      const item = {
        mangaTitle: name,
        chapterCount: archiveFiles.length,
        hasDb: false,
        mangaUrl: '',
        siteId: '',
        archiveKind: isPureCbz ? 'cbz' : 'archive',
        absolutePath: absPath,
        ...(localCoverPath ? { localCoverPath } : {}),
      };
      if (cache) cache.set(absPath, st.mtimeMs, null, item);
      if (!seen.has(absPath)) {
        seen.add(absPath);
        out.push(item);
      }
      continue;
    }
  }

  if (currentDepth === 0 && cache) {
    cache.scheduleFlush();
  }

  return currentDepth === 0
    ? out.sort((a, b) =>
        a.mangaTitle.localeCompare(b.mangaTitle, undefined, { numeric: true, sensitivity: 'base' })
      )
    : out;
}

/**
 * Phiên bản bất đồng bộ của listLocalMangaUnderSaveDir.
 * @param {string} baseSaveDir
 * @param {boolean} [allowNested=true]
 * @param {number} [maxDepth=2]
 * @param {number} [currentDepth=0]
 * @param {object} [options={}]
 * @returns {Promise<Array<{ mangaTitle: string, chapterCount: number, hasDb: boolean, absolutePath: string, category?: string, archiveKind?: 'cbz'|'archive' }>>}
 */
async function listLocalMangaUnderSaveDirAsync(baseSaveDir, allowNested = true, maxDepth = 2, currentDepth = 0, options = {}) {
  if (typeof baseSaveDir !== 'string' || CONTROL_CHAR_RE.test(baseSaveDir)) return [];
  const trimmed = baseSaveDir.trim();
  if (!trimmed) return [];
  const base = path.resolve(trimmed);
  let baseSt;
  try {
    baseSt = await fs.promises.lstat(base);
  } catch {
    return [];
  }
  if (baseSt.isSymbolicLink() || !baseSt.isDirectory()) return [];
  const rawMaxDepth = Number(maxDepth);
  const clampedMaxDepth = Number.isFinite(rawMaxDepth) ? Math.min(10, Math.max(0, Math.floor(rawMaxDepth))) : 2;
  let names;
  try {
    names = await fs.promises.readdir(base);
  } catch {
    return [];
  }

  const force = options?.force === true;
  const cache = options?.cache || defaultLibraryScanCache;

  const tasks = names
    .filter((name) => !name.startsWith('.') && !name.startsWith('._'))
    .map(async (name) => {
      const mangaDir = path.join(base, name);
      let st;
      try {
        st = await fs.promises.lstat(mangaDir);
        if (st.isSymbolicLink() || !st.isDirectory()) return null;
      } catch {
        return null;
      }

      const absPath = path.resolve(mangaDir);
      const dbFile = path.join(mangaDir, 'download_db.json');
      let hasDb = false;
      let dbMtimeMs = null;
      try {
        const dbSt = await fs.promises.lstat(dbFile);
        if (!dbSt.isSymbolicLink() && dbSt.isFile()) {
          hasDb = true;
          dbMtimeMs = dbSt.mtimeMs;
        }
      } catch {
        /* no db */
      }

      if (!force && cache) {
        const cached = cache.get(absPath, st.mtimeMs, dbMtimeMs);
        if (cached) {
          return [cached];
        }
      }

      // Fast path: Nếu có download_db.json, đây chắc chắn là 1 bộ truyện (không thể là Category)
      if (hasDb) {
        const chapterCount = countCompletedChaptersAtPath(mangaDir);
        if (chapterCount > 0) {
          const { mangaUrl, siteId } = parseDbFile(mangaDir);
          let dirEntries;
          try {
            dirEntries = await fs.promises.readdir(mangaDir, { withFileTypes: true });
          } catch {
            dirEntries = [];
          }
          const localCoverPath = findLocalCoverFast(mangaDir, dirEntries);
          const item = {
            mangaTitle: name,
            chapterCount,
            hasDb: true,
            mangaUrl,
            siteId,
            absolutePath: absPath,
            ...(localCoverPath ? { localCoverPath } : {}),
          };
          if (cache) cache.set(absPath, st.mtimeMs, dbMtimeMs, item);
          return [item];
        }
      }

      // Nếu thư mục này chứa các bộ truyện con bên trong -> nó là Category/Container, quét đệ quy tiếp
      if (allowNested && currentDepth < clampedMaxDepth && (await hasChildMangaAsync(mangaDir))) {
        const subManga = await listLocalMangaUnderSaveDirAsync(mangaDir, allowNested, clampedMaxDepth, currentDepth + 1, options);
        return subManga.map((sm) => ({ ...sm, category: sm.category || name }));
      }

      const chapterCount = countCompletedChaptersAtPath(mangaDir);
      if (chapterCount > 0) {
        const { mangaUrl, siteId } = parseDbFile(mangaDir);
        let dirEntries;
        try {
          dirEntries = await fs.promises.readdir(mangaDir, { withFileTypes: true });
        } catch {
          dirEntries = [];
        }
        const localCoverPath = findLocalCoverFast(mangaDir, dirEntries);
        const item = {
          mangaTitle: name,
          chapterCount,
          hasDb: false,
          mangaUrl,
          siteId,
          absolutePath: absPath,
          ...(localCoverPath ? { localCoverPath } : {}),
        };
        if (cache) cache.set(absPath, st.mtimeMs, null, item);
        return [item];
      }

      const archiveFiles = await getComicArchivesInDirAsync(mangaDir);
      if (archiveFiles.length > 0) {
        const isPureCbz = archiveFiles.every((f) => f.toLowerCase().endsWith('.cbz'));
        let dirEntries;
        try {
          dirEntries = await fs.promises.readdir(mangaDir, { withFileTypes: true });
        } catch {
          dirEntries = [];
        }
        const localCoverPath = findLocalCoverFast(mangaDir, dirEntries);
        const item = {
          mangaTitle: name,
          chapterCount: archiveFiles.length,
          hasDb: false,
          mangaUrl: '',
          siteId: '',
          archiveKind: isPureCbz ? 'cbz' : 'archive',
          absolutePath: absPath,
          ...(localCoverPath ? { localCoverPath } : {}),
        };
        if (cache) cache.set(absPath, st.mtimeMs, null, item);
        return [item];
      }

      return null;
    });

  const results = await Promise.all(tasks);
  const seen = new Set();
  const out = [];
  for (const group of results) {
    if (!group) continue;
    for (const item of group) {
      if (out.length >= MAX_MANGA_ITEMS) break;
      if (!seen.has(item.absolutePath)) {
        seen.add(item.absolutePath);
        out.push(item);
      }
    }
    if (out.length >= MAX_MANGA_ITEMS) break;
  }

  if (currentDepth === 0 && cache) {
    cache.scheduleFlush();
  }

  return currentDepth === 0
    ? out.sort((a, b) =>
        a.mangaTitle.localeCompare(b.mangaTitle, undefined, { numeric: true, sensitivity: 'base' })
      )
    : out;
}

module.exports = {
  listLocalMangaUnderSaveDir,
  listLocalMangaUnderSaveDirAsync,
  MAX_DB_BYTES,
  MAX_MANGA_ITEMS,
};
