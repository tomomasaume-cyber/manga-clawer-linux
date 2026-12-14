'use strict';

const fs = require('fs');
const path = require('path');
const { resolveMangaDir } = require('../download/connector/connectorPathUtils');
const { scanChaptersFromImageFoldersOnly } = require('../reader/loaders/loadOfflineMangaFromDisk');

const DB_FILENAME = 'download_db.json';
const MAX_DB_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TITLES = 20000;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function isInsideRoot(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath);
  return Boolean(rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function normalizeSafeTitle(rawTitle) {
  if (typeof rawTitle !== 'string' || CONTROL_CHAR_RE.test(rawTitle)) return '';
  return rawTitle.trim();
}

/**
 * Tiêu đề chương đã tải xong trên đĩa — dùng cho frontier «chỉ chương mới» (khớp mobile).
 * @param {string} baseSaveDir
 * @param {string} mangaTitle
 * @returns {string[]}
 */
function listCompletedLocalChapterTitles(baseSaveDir, mangaTitle) {
  if (
    typeof baseSaveDir !== 'string' ||
    typeof mangaTitle !== 'string' ||
    CONTROL_CHAR_RE.test(baseSaveDir) ||
    CONTROL_CHAR_RE.test(mangaTitle)
  ) {
    return [];
  }

  const base = baseSaveDir.trim();
  const mt = mangaTitle.trim();
  if (!base || !mt) return [];

  let realBaseDir;
  try {
    const baseStat = fs.lstatSync(base);
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) return [];
    realBaseDir = fs.realpathSync(base);
  } catch {
    return [];
  }

  const mangaDir = resolveMangaDir(realBaseDir, mt);
  let realMangaDir;
  try {
    const mangaStat = fs.lstatSync(mangaDir);
    if (mangaStat.isSymbolicLink() || !mangaStat.isDirectory()) return [];
    realMangaDir = fs.realpathSync(mangaDir);
    if (!isInsideRoot(realBaseDir, realMangaDir)) return [];
  } catch {
    return [];
  }

  const seenTitles = new Set();
  const titles = [];
  const addTitle = (candidate) => {
    if (titles.length >= MAX_TITLES) return;
    const t = normalizeSafeTitle(candidate);
    if (!t || seenTitles.has(t)) return;
    seenTitles.add(t);
    titles.push(t);
  };

  const dbFile = path.join(realMangaDir, DB_FILENAME);
  let dbStat = null;
  try {
    dbStat = fs.lstatSync(dbFile);
  } catch {
    dbStat = null;
  }

  if (dbStat && !dbStat.isSymbolicLink() && dbStat.isFile() && dbStat.size <= MAX_DB_FILE_BYTES) {
    try {
      const realDbFile = fs.realpathSync(dbFile);
      if (isInsideRoot(realMangaDir, realDbFile)) {
        const parsed = JSON.parse(fs.readFileSync(realDbFile, 'utf8'));
        const chapters =
          parsed &&
          typeof parsed === 'object' &&
          !Array.isArray(parsed) &&
          parsed.chapters &&
          typeof parsed.chapters === 'object' &&
          !Array.isArray(parsed.chapters)
            ? parsed.chapters
            : null;
        if (chapters) {
          for (const [key, entry] of Object.entries(chapters)) {
            if (DANGEROUS_KEYS.has(key)) continue;
            if (entry && typeof entry === 'object' && entry.status === 'completed') {
              addTitle(key);
            }
          }
        }
      }
    } catch {
      /* fall through to folder scan */
    }
  }

  if (titles.length > 0) return titles;

  const scanned = scanChaptersFromImageFoldersOnly(realMangaDir);
  if (Array.isArray(scanned)) {
    for (const ch of scanned) {
      addTitle(ch?.title || ch?.folderBasename);
    }
  }
  return titles;
}

module.exports = { listCompletedLocalChapterTitles, MAX_DB_FILE_BYTES, MAX_TITLES };
