'use strict';

/**
 * Per-chapter source size (image bytes on disk) for Send to Kindle selection UI.
 * Estimate only — converted EPUB/PDF size may differ.
 */

const fs = require('fs');
const path = require('path');

const MAX_WALK_DEPTH = 32;
const MAX_WALK_ENTRIES = 50000;
const MAX_CHAPTERS = 10000;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function isInsideRoot(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isSafeBasename(name) {
  if (typeof name !== 'string' || CONTROL_CHAR_RE.test(name)) return false;
  const trimmed = name.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') return false;
  if (trimmed.includes('/') || trimmed.includes('\\')) return false;
  return true;
}

/**
 * @param {string} dir
 * @returns {Promise<number>}
 */
async function folderSizeBytes(dir) {
  if (typeof dir !== 'string' || CONTROL_CHAR_RE.test(dir)) return 0;
  const root = dir.trim();
  if (!root) return 0;

  let rootStat;
  try {
    rootStat = await fs.promises.lstat(root);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return 0;
  } catch {
    return 0;
  }

  let bytes = 0;
  let seenEntries = 0;
  const visitedDirs = new Set();

  async function walk(current, currentStat, depth) {
    if (depth > MAX_WALK_DEPTH || seenEntries >= MAX_WALK_ENTRIES) return;
    const dirKey = `${currentStat.dev}:${currentStat.ino}`;
    if (visitedDirs.has(dirKey)) return;
    visitedDirs.add(dirKey);

    let entries;
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (seenEntries >= MAX_WALK_ENTRIES) break;
      seenEntries += 1;

      if (entry.isSymbolicLink()) continue;
      const p = path.join(current, entry.name);
      try {
        const st = await fs.promises.lstat(p);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          await walk(p, st, depth + 1);
        } else if (st.isFile() && Number.isFinite(st.size) && st.size > 0) {
          bytes += st.size;
        }
      } catch {
        /* skip unreadable */
      }
    }
  }

  await walk(root, rootStat, 0);
  return bytes;
}

/**
 * @param {string} absoluteMangaDir
 * @param {Array<{ title?: string, folderBasename?: string }>} chapters
 * @returns {Promise<Array<{ title: string, folderBasename: string, sizeBytes: number }>>}
 */
async function getChapterSourceSizes(absoluteMangaDir, chapters) {
  const rawMangaDir = typeof absoluteMangaDir === 'string' && !CONTROL_CHAR_RE.test(absoluteMangaDir)
    ? absoluteMangaDir.trim()
    : '';
  const list = Array.isArray(chapters) ? chapters.slice(0, MAX_CHAPTERS) : [];
  const out = [];

  let realMangaDir = '';
  if (rawMangaDir) {
    try {
      const rootStat = await fs.promises.lstat(rawMangaDir);
      if (!rootStat.isSymbolicLink() && rootStat.isDirectory()) {
        realMangaDir = await fs.promises.realpath(rawMangaDir);
      }
    } catch {
      realMangaDir = '';
    }
  }

  for (const c of list) {
    const rawTitle = c?.title;
    const title = typeof rawTitle === 'string' ? rawTitle.replace(CONTROL_CHAR_RE, ' ').trim() : String(rawTitle || '').trim();
    const rawFolderBasename = c?.folderBasename;
    const hasSafeRawBasename = typeof rawFolderBasename === 'string' && !CONTROL_CHAR_RE.test(rawFolderBasename);
    const folderBasename = hasSafeRawBasename ? rawFolderBasename.trim() : '';
    let sizeBytes = 0;

    if (realMangaDir && hasSafeRawBasename && isSafeBasename(folderBasename)) {
      const candidatePath = path.join(realMangaDir, folderBasename);
      try {
        const st = await fs.promises.lstat(candidatePath);
        if (!st.isSymbolicLink() && st.isDirectory()) {
          const realCandidate = await fs.promises.realpath(candidatePath);
          if (isInsideRoot(realMangaDir, realCandidate)) {
            sizeBytes = await folderSizeBytes(realCandidate);
          }
        }
      } catch {
        sizeBytes = 0;
      }
    }

    out.push({ title, folderBasename, sizeBytes });
  }
  return out;
}

/**
 * Compact MB label for UI (source estimate).
 * @param {number} bytes
 * @returns {string}
 */
function formatSourceSizeMb(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0';
  const mb = n / (1024 * 1024);
  if (mb < 0.1) return '<0.1';
  if (mb < 10) return mb.toFixed(1);
  return String(Math.round(mb));
}

module.exports = {
  folderSizeBytes,
  getChapterSourceSizes,
  formatSourceSizeMb,
  MAX_WALK_DEPTH,
  MAX_WALK_ENTRIES,
  MAX_CHAPTERS,
};
