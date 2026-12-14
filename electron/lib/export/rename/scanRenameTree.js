const fs = require('fs');
const path = require('path');

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function scanRenameTree(opts) {
  if (!opts || typeof opts !== 'object') {
    return { ok: false, error: 'Invalid options', entries: [] };
  }
  const {
    rootDir,
    sourceFiles,
    includeFolders = true,
    includeFiles = true,
    includeSubfolders = true,
    maxDepth = 4,
  } = opts;

  const rawMaxDepth = Number(maxDepth);
  const safeMaxDepth = Number.isFinite(rawMaxDepth) ? Math.min(20, Math.max(0, Math.floor(rawMaxDepth))) : 4;
  const MAX_ENTRIES = 50_000;

  if (Array.isArray(sourceFiles) && sourceFiles.length > 0) {
    const entries = [];
    for (const f of sourceFiles) {
      if (typeof f !== 'string' || CONTROL_CHAR_RE.test(f)) continue;
      const trimmed = f.trim();
      if (!trimmed) continue;
      const file_abs = path.resolve(trimmed);
      try {
        if (!fs.existsSync(file_abs)) continue;
        const stat = fs.lstatSync(file_abs);
        if (stat.isSymbolicLink()) continue;
        if (stat.isFile() && includeFiles) {
          const name = path.basename(file_abs);
          entries.push({
            absPath: file_abs,
            relPath: name,
            parentRel: '',
            name,
            kind: 'file',
            ext: path.extname(name),
          });
        } else if (stat.isDirectory() && includeFolders) {
          const name = path.basename(file_abs);
          entries.push({
            absPath: file_abs,
            relPath: name,
            parentRel: '',
            name,
            kind: 'folder',
            ext: '',
          });
        }
      } catch {
        // ignore inaccessible files
      }
    }
    return { ok: true, entries };
  }

  if (typeof rootDir !== 'string' || CONTROL_CHAR_RE.test(rootDir)) {
    return { ok: false, error: 'Invalid root directory', entries: [] };
  }
  const raw_root = rootDir.trim();
  if (!raw_root) {
    return { ok: false, error: 'Invalid root directory', entries: [] };
  }
  const root_abs = path.resolve(raw_root);
  try {
    const rootStat = fs.lstatSync(root_abs);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return { ok: false, error: 'Invalid root directory', entries: [] };
    }
  } catch {
    return { ok: false, error: 'Invalid root directory', entries: [] };
  }
  const entries = [];

  function walk(current_abs, parent_rel, current_depth = 0) {
    if (entries.length >= MAX_ENTRIES) return;
    let dirents;
    try {
      dirents = fs.readdirSync(current_abs, { withFileTypes: true });
    } catch (err) {
      return;
    }
    for (const dirent of dirents) {
      if (entries.length >= MAX_ENTRIES) break;
      if (dirent.name === '.' || dirent.name === '..') continue;
      if (dirent.name.startsWith('.__rename_tmp_')) continue;
      if (dirent.isSymbolicLink()) continue;
      const child_abs = path.join(current_abs, dirent.name);
      const child_rel = parent_rel ? path.join(parent_rel, dirent.name) : dirent.name;
      if (dirent.isDirectory()) {
        if (includeFolders) {
          entries.push({
            absPath: child_abs,
            relPath: child_rel,
            parentRel: parent_rel,
            name: dirent.name,
            kind: 'folder',
            ext: '',
          });
        }
        if (includeSubfolders && current_depth < safeMaxDepth) {
          walk(child_abs, child_rel, current_depth + 1);
        }
      } else if (dirent.isFile() && includeFiles) {
        entries.push({
          absPath: child_abs,
          relPath: child_rel,
          parentRel: parent_rel,
          name: dirent.name,
          kind: 'file',
          ext: path.extname(dirent.name),
        });
      }
    }
  }

  walk(root_abs, '');
  return { ok: true, entries };
}

module.exports = { scanRenameTree };
