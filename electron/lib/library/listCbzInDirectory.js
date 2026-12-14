'use strict';

const fs = require('fs');
const path = require('path');
const fg = require('fast-glob');

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const MAX_CBZ_RESULTS = 10_000;

/**
 * Liệt kê mọi file .cbz trong thư mục (đệ quy).
 * @param {string} dir
 * @returns {Promise<{ ok: boolean, error?: string, files: Array<{ absolutePath: string, name: string }> }>}
 */
async function listCbzInDirectory(dir) {
  if (typeof dir !== 'string' || CONTROL_CHAR_RE.test(dir)) {
    return { ok: false, error: 'Đường dẫn thư mục không hợp lệ.', files: [] };
  }
  const trimmed = dir.trim();
  if (!trimmed) {
    return { ok: false, error: 'Thiếu đường dẫn thư mục.', files: [] };
  }
  const root = path.resolve(trimmed);
  let st;
  try {
    st = fs.lstatSync(root);
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      return { ok: false, error: 'Không tìm thấy thư mục.', files: [] };
    }
    return { ok: false, error: String(e?.message || e), files: [] };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return { ok: false, error: 'Không phải thư mục.', files: [] };
  }

  const entries = await fg('**/*.cbz', {
    cwd: root,
    absolute: true,
    onlyFiles: true,
    caseSensitiveMatch: false,
    followSymbolicLinks: false,
    deep: 12,
  });

  const resolvedRoot = path.resolve(root);
  const hasUnsafeParentWithinRoot = (targetPath) => {
    let cur = path.dirname(path.resolve(targetPath));
    while (cur !== resolvedRoot) {
      try {
        const pst = fs.lstatSync(cur);
        if (pst.isSymbolicLink() || !pst.isDirectory()) return true;
      } catch {
        return true;
      }
      const parent = path.dirname(cur);
      if (parent === cur) return true;
      cur = parent;
    }
    return false;
  };

  const seen = new Set();
  const files = [];
  for (const raw of entries) {
    if (files.length >= MAX_CBZ_RESULTS) break;
    const absolutePath = path.resolve(raw);
    if (!absolutePath.toLowerCase().endsWith('.cbz')) continue;
    if (seen.has(absolutePath)) continue;
    if (hasUnsafeParentWithinRoot(absolutePath)) continue;
    try {
      const est = fs.lstatSync(absolutePath);
      if (est.isSymbolicLink() || !est.isFile()) continue;
    } catch {
      continue;
    }
    seen.add(absolutePath);
    files.push({
      absolutePath,
      name: path.basename(absolutePath),
    });
  }

  files.sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
  );

  return { ok: true, files };
}

module.exports = { listCbzInDirectory, MAX_CBZ_RESULTS };
