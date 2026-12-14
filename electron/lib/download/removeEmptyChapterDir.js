'use strict';

const fs = require('fs');
const path = require('path');

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/**
 * True when a directory entry is ignorable junk (macOS metadata), not real download content.
 * @param {string} name
 * @returns {boolean}
 */
function isIgnorableDirEntry(name) {
  const n = String(name || '');
  if (n === '.DS_Store' || n.startsWith('._')) return true;
  const lower = n.toLowerCase();
  return lower === 'thumbs.db' || lower === 'desktop.ini';
}

/**
 * Remove a chapter directory only when it has no real download content.
 * Keeps folders that contain any file (even empty) so resume/partial downloads stay intact.
 * Treats .DS_Store / AppleDouble (._*) regular files as empty junk and removes them with the folder.
 *
 * @param {string} chapterDir - Absolute path to the chapter folder
 * @returns {boolean} true if the directory was removed
 */
function removeEmptyChapterDir(chapterDir) {
  if (typeof chapterDir !== 'string' || CONTROL_CHAR_RE.test(chapterDir)) return false;
  const target = chapterDir.trim();
  if (!target) return false;
  const resolved = path.resolve(target);
  if (path.parse(resolved).root === resolved) return false;

  let st;
  try {
    st = fs.lstatSync(resolved);
  } catch {
    return false;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return false;

  let entries;
  try {
    entries = fs.readdirSync(resolved, { withFileTypes: true });
  } catch {
    return false;
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile() || !isIgnorableDirEntry(entry.name)) {
      return false;
    }
  }

  try {
    for (const entry of entries) {
      const entryPath = path.join(resolved, entry.name);
      const entryStat = fs.lstatSync(entryPath);
      if (entryStat.isSymbolicLink() || !entryStat.isFile()) return false;
      fs.unlinkSync(entryPath);
    }
    fs.rmdirSync(resolved);
    return true;
  } catch {
    return false;
  }
}

module.exports = { removeEmptyChapterDir, isIgnorableDirEntry };
