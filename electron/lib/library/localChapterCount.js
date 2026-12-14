'use strict';

const fs = require('fs');
const path = require('path');
const { resolveMangaDir } = require('../download/connector/connectorPathUtils');
const { countImageChapterFoldersOnDisk } = require('../reader/loaders/loadOfflineMangaFromDisk');

const MAX_DB_FILE_BYTES = 10 * 1024 * 1024;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function isInsideRoot(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath);
  return Boolean(rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Đếm chương đọc được tại đúng thư mục truyện (đường dẫn tuyệt đối).
 */
function countCompletedChaptersAtPath(mangaDirAbs) {
  if (typeof mangaDirAbs !== 'string' || CONTROL_CHAR_RE.test(mangaDirAbs)) return 0;
  const rawPath = mangaDirAbs.trim();
  if (!rawPath) return 0;

  const mangaDir = path.resolve(rawPath);
  let realMangaDir;
  try {
    const dirStat = fs.lstatSync(mangaDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return 0;
    realMangaDir = fs.realpathSync(mangaDir);
  } catch {
    return 0;
  }

  const dbFile = path.join(realMangaDir, 'download_db.json');
  let dbStat = null;
  try {
    dbStat = fs.lstatSync(dbFile);
  } catch {
    dbStat = null;
  }

  if (dbStat) {
    if (dbStat.isSymbolicLink() || !dbStat.isFile() || dbStat.size > MAX_DB_FILE_BYTES) {
      return countImageChapterFoldersOnDisk(realMangaDir);
    }
    try {
      const realDbFile = fs.realpathSync(dbFile);
      if (!isInsideRoot(realMangaDir, realDbFile)) {
        return countImageChapterFoldersOnDisk(realMangaDir);
      }

      const raw = fs.readFileSync(realDbFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return countImageChapterFoldersOnDisk(realMangaDir);
      }
      const chapters =
        parsed.chapters && typeof parsed.chapters === 'object' && !Array.isArray(parsed.chapters)
          ? parsed.chapters
          : {};
      let completedDbCount = 0;
      for (const [k, ch] of Object.entries(chapters)) {
        if (DANGEROUS_KEYS.has(k)) continue;
        if (ch && typeof ch === 'object' && ch.status === 'completed') {
          completedDbCount += 1;
        }
      }

      let entries;
      try {
        entries = fs.readdirSync(realMangaDir, { withFileTypes: true });
      } catch {
        return completedDbCount;
      }

      const subdirs = entries.filter(
        (e) =>
          !e.isSymbolicLink() &&
          e.isDirectory() &&
          !e.name.startsWith('.') &&
          !e.name.startsWith('._')
      );

      // If subdirectories on disk don't exceed completed DB count, no unindexed extras exist
      if (subdirs.length <= completedDbCount) {
        return completedDbCount;
      }

      // Check if extra subdirs actually contain images or archives
      const onDiskCount = countImageChapterFoldersOnDisk(realMangaDir);
      return Math.max(completedDbCount, onDiskCount);
    } catch {
      return countImageChapterFoldersOnDisk(realMangaDir);
    }
  }

  return countImageChapterFoldersOnDisk(realMangaDir);
}

/**
 * Số chương đã hoàn thành theo download_db.json (khớp thư mục lưu khi tải).
 * Không có JSON hoặc không đọc được JSON: đếm thư mục chương có ảnh (legacy).
 */
function countCompletedChaptersOnDisk(baseSaveDir, mangaTitle) {
  if (
    typeof baseSaveDir !== 'string' ||
    typeof mangaTitle !== 'string' ||
    CONTROL_CHAR_RE.test(baseSaveDir) ||
    CONTROL_CHAR_RE.test(mangaTitle)
  ) {
    return 0;
  }
  const base = baseSaveDir.trim();
  const title = mangaTitle.trim();
  if (!base || !title) return 0;

  let realBaseDir;
  try {
    const baseStat = fs.lstatSync(base);
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) return 0;
    realBaseDir = fs.realpathSync(base);
  } catch {
    return 0;
  }

  const mangaDir = resolveMangaDir(realBaseDir, title);
  let realMangaDir;
  try {
    const mangaStat = fs.lstatSync(mangaDir);
    if (mangaStat.isSymbolicLink() || !mangaStat.isDirectory()) return 0;
    realMangaDir = fs.realpathSync(mangaDir);
    if (!isInsideRoot(realBaseDir, realMangaDir)) return 0;
  } catch {
    return 0;
  }

  return countCompletedChaptersAtPath(realMangaDir);
}

module.exports = { countCompletedChaptersOnDisk, countCompletedChaptersAtPath, MAX_DB_FILE_BYTES };
