'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DB_FILENAME = 'download_db.json';
const MAX_DB_BYTES = 50 * 1024 * 1024;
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

function ensureSafeDirSync(dirPath) {
  if (hasUnsafeParentDir(dirPath)) {
    throw new Error('Refusing symlink or non-directory mangaDir');
  }
  let st = null;
  try {
    st = fs.lstatSync(dirPath);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error('Refusing symlink or non-directory mangaDir');
    }
    return;
  }
  fs.mkdirSync(dirPath, { recursive: true });
  const created = fs.lstatSync(dirPath);
  if (hasUnsafeParentDir(dirPath) || created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error('Refusing symlink or non-directory mangaDir');
  }
}

function isSafeChapterTitle(title) {
  return typeof title === 'string' && title.length > 0 && !CONTROL_CHAR_RE.test(title);
}

function resolveSafePagePath(chapterDir, fileName) {
  if (
    typeof chapterDir !== 'string' ||
    CONTROL_CHAR_RE.test(chapterDir) ||
    !chapterDir.trim() ||
    typeof fileName !== 'string' ||
    CONTROL_CHAR_RE.test(fileName) ||
    !fileName.trim()
  ) {
    return null;
  }
  if (
    path.isAbsolute(fileName) ||
    /^[a-zA-Z]:[\\/]/.test(fileName) ||
    fileName.split(/[\\/]/).includes('..')
  ) {
    return null;
  }
  const rootAbs = path.resolve(chapterDir);
  const destAbs = path.resolve(rootAbs, fileName);
  const rel = path.relative(rootAbs, destAbs);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return null;
  }
  return destAbs;
}

function createChaptersMap(source) {
  const map = Object.create(null);
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    for (const key of Object.keys(source)) {
      if (isSafeChapterTitle(key)) {
        map[key] = source[key];
      }
    }
  }
  return map;
}

function nowIso() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

class DownloadDatabase {
  constructor(mangaDir) {
    if (typeof mangaDir !== 'string' || CONTROL_CHAR_RE.test(mangaDir) || !mangaDir.trim()) {
      throw new Error('Invalid mangaDir');
    }
    const cleanDir = mangaDir.trim();
    this.mangaDir = cleanDir;
    this.dbFile = path.join(cleanDir, DB_FILENAME);
    this.record = {
      mangaTitle: '',
      mangaUrl: '',
      connector: '',
      lastUpdated: '',
      chapters: createChaptersMap(),
    };
  }

  readFromDisk() {
    if (hasUnsafeParentDir(this.dbFile) || isSymlinkSync(this.mangaDir) || isSymlinkSync(this.dbFile)) return;
    if (!fs.existsSync(this.dbFile)) return;
    try {
      const st = fs.lstatSync(this.dbFile);
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_DB_BYTES) {
        return;
      }
      const raw = fs.readFileSync(this.dbFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        this.record = {
          mangaTitle: parsed.mangaTitle || '',
          mangaUrl: parsed.mangaUrl || '',
          connector: parsed.connector || '',
          lastUpdated: parsed.lastUpdated || '',
          chapters: createChaptersMap(parsed.chapters),
        };
      }
    } catch {
      this.record.chapters = createChaptersMap();
    }
  }

  save() {
    if (hasUnsafeParentDir(this.dbFile) || isSymlinkSync(this.mangaDir) || isSymlinkSync(this.dbFile)) {
      return;
    }
    const tempFile = path.join(
      this.mangaDir,
      `${DB_FILENAME}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`
    );
    let tmpCreated = false;
    try {
      this.record.lastUpdated = nowIso();
      ensureSafeDirSync(this.mangaDir);
      fs.writeFileSync(tempFile, JSON.stringify(this.record, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      tmpCreated = true;
      const target = path.join(this.mangaDir, DB_FILENAME);
      if (hasUnsafeParentDir(target) || isSymlinkSync(this.mangaDir) || isSymlinkSync(target)) {
        throw new Error('Refusing symlink db target');
      }
      fs.renameSync(tempFile, target);
    } catch {
      if (tmpCreated && !isSymlinkSync(tempFile)) {
        try {
          if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
        } catch {
          /* ignore */
        }
      }
    }
  }

  initChapter(chapterTitle, chapterUrl, expectedCount, pages, options = {}) {
    if (!isSafeChapterTitle(chapterTitle)) return;
    const existing = this.record.chapters[chapterTitle];
    const force_reinit = Boolean(options && options.force);
    if (existing && existing.status === 'completed' && !force_reinit) return;

    this.record.chapters[chapterTitle] = {
      url: chapterUrl,
      status: 'downloading',
      expectedFileCount: expectedCount,
      downloadedAt: '',
      pages: Array.isArray(pages) ? pages : [],
    };
    this.save();
  }

  /**
   * True when chapter has at least one non-skipped page in the manifest.
   * Empty/null pages must not be treated as "fully downloaded".
   * @param {string} chapterTitle
   * @returns {boolean}
   */
  hasDownloadablePages(chapterTitle) {
    if (!isSafeChapterTitle(chapterTitle)) return false;
    const chapter = this.record.chapters[chapterTitle];
    if (!chapter || !Array.isArray(chapter.pages) || chapter.pages.length === 0) return false;
    return chapter.pages.some((page) => page && page.status !== 'skipped');
  }

  markPageCompleted(chapterTitle, pageIndex, fileSize) {
    if (!isSafeChapterTitle(chapterTitle)) return;
    const chapter = this.record.chapters[chapterTitle];
    if (!chapter || !Array.isArray(chapter.pages)) return;
    for (const page of chapter.pages) {
      if (page && page.index === pageIndex) {
        page.status = 'completed';
        page.fileSize = fileSize;
        break;
      }
    }
    this.save();
  }

  markPageFailed(chapterTitle, pageIndex) {
    if (!isSafeChapterTitle(chapterTitle)) return;
    const chapter = this.record.chapters[chapterTitle];
    if (!chapter || !Array.isArray(chapter.pages)) return;
    for (const page of chapter.pages) {
      if (page && page.index === pageIndex) {
        page.status = 'failed';
        break;
      }
    }
    this.save();
  }

  markChapterCompleted(chapterTitle) {
    if (!isSafeChapterTitle(chapterTitle)) return;
    const chapter = this.record.chapters[chapterTitle];
    if (!chapter) return;
    chapter.status = 'completed';
    chapter.downloadedAt = nowIso();
    this.save();
  }

  markChapterIncomplete(chapterTitle) {
    if (!isSafeChapterTitle(chapterTitle)) return;
    const chapter = this.record.chapters[chapterTitle];
    if (!chapter) return;
    chapter.status = 'incomplete';
    this.save();
  }

  getMissingPages(chapterTitle, chapterDir) {
    if (!isSafeChapterTitle(chapterTitle)) return [];
    const chapter = this.record.chapters[chapterTitle];
    if (!chapter || !Array.isArray(chapter.pages)) return [];
    const dirIsSymlink = typeof chapterDir === 'string' && (isSymlinkSync(chapterDir) || hasUnsafeParentDir(path.join(chapterDir, '__probe__')));
    const missing = [];
    for (const page of chapter.pages) {
      if (!page || page.status === 'skipped') continue;
      if (page.status !== 'completed') {
        missing.push(page);
      } else {
        const fp = dirIsSymlink ? null : resolveSafePagePath(chapterDir, page.fileName);
        let size = 0;
        if (fp && !hasUnsafeParentDir(fp)) {
          try {
            const st = fs.lstatSync(fp);
            size = !st.isSymbolicLink() && st.isFile() ? st.size : 0;
          } catch {
            size = 0;
          }
        }
        if (!fp || size === 0) {
          page.status = 'pending';
          missing.push(page);
        }
      }
    }
    return missing;
  }

  isChapterComplete(chapterTitle, chapterDir) {
    if (!isSafeChapterTitle(chapterTitle)) return false;
    if (typeof chapterDir !== 'string' || isSymlinkSync(chapterDir) || hasUnsafeParentDir(path.join(chapterDir, '__probe__'))) return false;
    const chapter = this.record.chapters[chapterTitle];
    if (!chapter || chapter.status !== 'completed') return false;
    if (!this.hasDownloadablePages(chapterTitle)) return false;
    let completed_file_count = 0;
    for (const page of chapter.pages) {
      if (!page || page.status === 'skipped') continue;
      if (page.status !== 'completed') return false;
      const fp = resolveSafePagePath(chapterDir, page.fileName);
      if (!fp || hasUnsafeParentDir(fp)) return false;
      try {
        const st = fs.lstatSync(fp);
        if (st.isSymbolicLink() || !st.isFile() || st.size === 0) return false;
      } catch {
        return false;
      }
      completed_file_count += 1;
    }
    return completed_file_count > 0;
  }

  hasChapter(chapterTitle) {
    if (!isSafeChapterTitle(chapterTitle)) return false;
    return Object.prototype.hasOwnProperty.call(this.record.chapters, chapterTitle);
  }
}

function loadOrCreate(mangaDir, mangaTitle, mangaUrl, connector) {
  const db = new DownloadDatabase(mangaDir);
  if (!hasUnsafeParentDir(db.dbFile) && !isSymlinkSync(db.mangaDir) && !isSymlinkSync(db.dbFile) && fs.existsSync(db.dbFile)) {
    db.readFromDisk();
  } else {
    db.record = {
      mangaTitle,
      mangaUrl,
      connector,
      lastUpdated: '',
      chapters: createChaptersMap(),
    };
  }
  return db;
}

module.exports = { DownloadDatabase, loadOrCreate, MAX_DB_BYTES, resolveSafePagePath };
