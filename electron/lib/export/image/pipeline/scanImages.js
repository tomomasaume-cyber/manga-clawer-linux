'use strict';

const fs = require('fs');
const path = require('path');
const fg = require('fast-glob');
const { requireSharp } = require('./frame');

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif']);
const GLOB = '*.{jpg,jpeg,png,webp,gif,avif}';
const GLOB_REC = '**/*.{jpg,jpeg,png,webp,gif,avif}';
const MAX_SCAN_IMAGES = 20000;
const MAX_SCAN_DEPTH = 20;
const DEFAULT_MAX_DEPTH = 5;
const MAX_CONCURRENCY = 32;
const DEFAULT_CONCURRENCY = 16;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DARWIN_SYSTEM_SYMLINK_PARENTS = new Set(['/var', '/tmp', '/etc']);

async function hasUnsafeParentDir(targetPath) {
  let cur = path.dirname(path.resolve(targetPath));
  while (true) {
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    if (process.platform === 'darwin' && DARWIN_SYSTEM_SYMLINK_PARENTS.has(cur)) {
      cur = parent;
      continue;
    }
    try {
      const st = await fs.promises.lstat(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return true;
    } catch (err) {
      if (err && err.code !== 'ENOENT') return true;
    }
    cur = parent;
  }
}

function hasUnsafeParentWithinRoot(resolvedRoot, targetPath) {
  let cur = path.dirname(path.resolve(targetPath));
  while (cur !== resolvedRoot) {
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return true;
    } catch {
      return true;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return true;
    cur = parent;
  }
  return false;
}

function naturalCompare(a, b) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

function isContainedPath(baseDir, targetPath) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function clampInt(val, fallback, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

async function scanPipelineImages(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const rawSourceDir = opts.sourceDir;
  const sourceDir =
    typeof rawSourceDir === 'string' && !CONTROL_CHAR_RE.test(rawSourceDir) ? rawSourceDir.trim() : '';
  const sourceFiles = opts.sourceFiles;
  const includeSubfolders = opts.includeSubfolders !== undefined ? Boolean(opts.includeSubfolders) : true;
  const safeMaxDepth = clampInt(opts.maxDepth, DEFAULT_MAX_DEPTH, 1, MAX_SCAN_DEPTH);
  const safeConcurrency = clampInt(opts.concurrency, DEFAULT_CONCURRENCY, 1, MAX_CONCURRENCY);

  const sharp = requireSharp();
  const isFilesMode = Array.isArray(sourceFiles) && sourceFiles.length > 0;
  let filePaths = [];
  if (isFilesMode) {
    filePaths = sourceFiles
      .filter(
        (p) =>
          typeof p === 'string' &&
          !CONTROL_CHAR_RE.test(p) &&
          p.trim() &&
          IMAGE_EXTS.has(path.extname(p).toLowerCase()),
      )
      .map((p) => path.normalize(p.trim()))
      .slice(0, MAX_SCAN_IMAGES);
  } else if (sourceDir && !(await hasUnsafeParentDir(sourceDir))) {
    let dirStat = null;
    try {
      dirStat = fs.lstatSync(sourceDir);
    } catch {
      dirStat = null;
    }
    if (dirStat && !dirStat.isSymbolicLink() && dirStat.isDirectory()) {
      const resolvedRoot = path.resolve(sourceDir);
      const matched = await fg(includeSubfolders ? GLOB_REC : GLOB, {
        cwd: sourceDir,
        absolute: true,
        caseSensitiveMatch: false,
        deep: includeSubfolders ? safeMaxDepth : 1,
        onlyFiles: true,
        followSymbolicLinks: false,
      });
      filePaths = matched
        .map((p) => path.normalize(p))
        .filter((p) => isContainedPath(sourceDir, p) && !hasUnsafeParentWithinRoot(resolvedRoot, p))
        .slice(0, MAX_SCAN_IMAGES);
    }
  }

  const entries = filePaths.map((absolutePath) => ({
    absolutePath,
    relativePath: !isFilesMode && sourceDir ? path.relative(sourceDir, absolutePath) : path.basename(absolutePath),
  }));
  entries.sort((a, b) => naturalCompare(a.relativePath, b.relativePath));

  const results = new Array(entries.length);
  const total = entries.length;
  let next = 0;

  async function worker() {
    while (true) {
      const index = next++;
      if (index >= total) return;
      const entry = entries[index];
      try {
        if (await hasUnsafeParentDir(entry.absolutePath)) {
          results[index] = { ...entry, size: 0, width: 0, height: 0, error: 'Unsupported or symbolic link file' };
          continue;
        }
        const stat = await fs.promises.lstat(entry.absolutePath);
        if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
          results[index] = { ...entry, size: 0, width: 0, height: 0, error: 'Unsupported or symbolic link file' };
          continue;
        }
        const meta = await sharp(entry.absolutePath).metadata();
        results[index] = { ...entry, size: stat.size, width: meta.width || 0, height: meta.height || 0 };
      } catch (err) {
        results[index] = { ...entry, size: 0, width: 0, height: 0, error: String(err?.message || err) };
      }
    }
  }

  const workers = Math.max(1, Math.min(safeConcurrency, total || 1));
  await Promise.all(Array.from({ length: workers }, worker));
  return { ok: true, images: results };
}

module.exports = {
  scanPipelineImages,
  IMAGE_EXTS,
  MAX_SCAN_IMAGES,
  MAX_SCAN_DEPTH,
  MAX_CONCURRENCY,
};
