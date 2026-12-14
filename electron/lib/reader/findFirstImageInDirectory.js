'use strict';

const fs = require('fs');
const path = require('path');

const IMAGE_EXT_SET = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.avif']);
const COVER_BASE_SET = new Set(['cover', 'folder', 'front', 'thumbnail', 'thumb']);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const MAX_WALK_DEPTH = 16;
const MAX_WALK_ENTRIES = 50_000;

/**
 * Find the cover image (or first image in natural chapter/page order) inside a directory.
 * Subdirectories are pushed onto the stack in reverse sorted order so natural pre-order DFS
 * visits Chapter 1 before Chapter 2..20.
 */
function findFirstImageInDirectory(dirPath) {
  if (typeof dirPath !== 'string' || CONTROL_CHAR_RE.test(dirPath)) {
    return { ok: false, error: 'Đường dẫn không hợp lệ.' };
  }
  const d = dirPath.trim();
  if (!d) return { ok: false, error: 'Đường dẫn không hợp lệ.' };

  const root = path.resolve(d);
  try {
    let rootStat;
    try {
      rootStat = fs.lstatSync(root);
    } catch {
      return { ok: false, error: 'Không tìm thấy thư mục.' };
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return { ok: false, error: 'Đường dẫn không phải thư mục hợp lệ.' };
    }

    const stack = [{ dir: root, depth: 0 }];
    let fallbackImagePath = '';
    let visitedEntries = 0;

    while (stack.length > 0 && visitedEntries < MAX_WALK_ENTRIES) {
      const { dir: cur, depth } = stack.pop();
      let entries = [];
      try {
        entries = fs.readdirSync(cur, { withFileTypes: true });
      } catch {
        continue;
      }

      entries.sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
      );

      const subdirs = [];
      for (const ent of entries) {
        if (visitedEntries >= MAX_WALK_ENTRIES) break;
        visitedEntries += 1;
        if (typeof ent.isSymbolicLink === 'function' && ent.isSymbolicLink()) continue;

        const full = path.join(cur, ent.name);
        let entStat;
        try {
          entStat = fs.lstatSync(full);
        } catch {
          continue;
        }
        if (entStat.isSymbolicLink()) continue;
        if (entStat.isDirectory()) {
          if (depth < MAX_WALK_DEPTH) {
            subdirs.push({ dir: full, depth: depth + 1 });
          }
          continue;
        }
        if (!entStat.isFile()) continue;
        const ext = path.extname(ent.name).toLowerCase();
        if (!IMAGE_EXT_SET.has(ext)) continue;

        const baseName = path.basename(ent.name, ext).toLowerCase().trim();
        if (COVER_BASE_SET.has(baseName)) {
          return { ok: true, path: full };
        }
        if (!fallbackImagePath) {
          fallbackImagePath = full;
        }
      }

      for (let i = subdirs.length - 1; i >= 0; i -= 1) {
        stack.push(subdirs[i]);
      }
    }

    if (fallbackImagePath) {
      return { ok: true, path: fallbackImagePath };
    }
    return { ok: false, error: 'Không tìm thấy file ảnh.' };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

module.exports = {
  IMAGE_EXT_SET,
  COVER_BASE_SET,
  MAX_WALK_DEPTH,
  MAX_WALK_ENTRIES,
  findFirstImageInDirectory,
};
