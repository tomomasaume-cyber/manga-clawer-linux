'use strict';

const fs = require('fs');
const path = require('path');

const MAX_FILTER_PATHS = 200;
const MAX_INPUT_SCAN = 2000;
const MAX_PATH_LENGTH = 4096;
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

/**
 * Filter a list of filesystem paths to those that currently exist on disk.
 * @param {string[]} paths
 * @returns {Promise<string[]>}
 */
async function filterExistingPaths(paths) {
  if (!Array.isArray(paths) || paths.length === 0) return [];
  const unique = [];
  const seen = new Set();
  const scanLimit = Math.min(paths.length, MAX_INPUT_SCAN);
  for (let i = 0; i < scanLimit; i += 1) {
    const raw = paths[i];
    if (typeof raw !== 'string') continue;
    if (CONTROL_CHAR_RE.test(raw)) continue;
    const p = raw.trim();
    if (!p || p.length > MAX_PATH_LENGTH || !path.isAbsolute(p) || seen.has(p)) continue;
    seen.add(p);
    unique.push(p);
    if (unique.length >= MAX_FILTER_PATHS) break;
  }
  const checks = await Promise.all(
    unique.map(async (p) => {
      try {
        if (await hasUnsafeParentDir(p)) return null;
        const st = await fs.promises.lstat(p);
        if (st.isSymbolicLink()) return null;
        return st.isFile() || st.isDirectory() ? p : null;
      } catch {
        return null;
      }
    }),
  );
  return checks.filter(Boolean);
}

module.exports = { filterExistingPaths };
