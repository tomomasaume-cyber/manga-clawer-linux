'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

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
const { extractCbzWithEncoding } = require('../extractCbzWithEncoding');
const { loadOfflineMangaAtResolvedDir } = require('./loadOfflineMangaFromDisk');
const { IMAGE_EXT } = require('../../library/listChapterImageFiles');

/** Thư mục con khi mọi ảnh nằm ở gốc ZIP (không có thư mục chương). */
const FLAT_CHAPTER_FOLDER = '_cbz_pages';
const MAX_ZIP_BYTES = 2 * 1024 * 1024 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function hasControlChars(val) {
  return typeof val === 'string' && CONTROL_CHAR_RE.test(val);
}

function isSymlinkSync(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function isSymlinkOrNonDirSync(targetPath) {
  try {
    const st = fs.lstatSync(targetPath);
    return st.isSymbolicLink() || !st.isDirectory();
  } catch {
    return false;
  }
}

function ensureSafeDirSync(dirPath, errMsg = 'Thư mục không hợp lệ.') {
  if (hasUnsafeParentDir(dirPath)) {
    throw new Error(errMsg);
  }
  let st = null;
  try {
    st = fs.lstatSync(dirPath);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(errMsg);
    }
    return;
  }
  fs.mkdirSync(dirPath, { recursive: true });
  const created = fs.lstatSync(dirPath);
  if (hasUnsafeParentDir(dirPath) || created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error(errMsg);
  }
}

function hash16(input) {
  return crypto.createHash('sha1').update(String(input)).digest('hex').slice(0, 16);
}

function collectRootImageBasenames(mangaDir) {
  let names;
  try {
    names = fs.readdirSync(mangaDir);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    if (name.startsWith('._') || name.startsWith('.')) continue;
    if (name === 'download_db.json') continue;
    const full = path.join(mangaDir, name);
    try {
      if (!fs.lstatSync(full).isFile()) continue;
    } catch {
      continue;
    }
    const ext = path.extname(name).toLowerCase();
    if (IMAGE_EXT.has(ext)) out.push(name);
  }
  return out;
}

function moveRootImagesIntoFlatFolder(mangaDir) {
  const roots = collectRootImageBasenames(mangaDir);
  if (roots.length === 0) return false;
  const dest = path.join(mangaDir, FLAT_CHAPTER_FOLDER);
  ensureSafeDirSync(dest);
  for (const name of roots) {
    const destFile = path.join(dest, name);
    if (!isSymlinkSync(destFile)) {
      fs.renameSync(path.join(mangaDir, name), destFile);
    }
  }
  return true;
}

/**
 * Giải nén ZIP, chuẩn hóa layout phẳng nếu cần, dựng manga/chapters giống offline thư mục.
 * @param {string} zipPath
 * @param {{ tempRoot: string }} opts
 * @returns {Promise<{ ok: boolean, error?: string, cancelled?: boolean, manga?: object, chapters?: Array, cbzTempExtractDir?: string }>}
 */
async function loadZipFromFilePath(zipPath, opts) {
  if (typeof zipPath !== 'string' || hasControlChars(zipPath) || !zipPath.trim()) {
    return { ok: false, error: 'Đường dẫn ZIP trống.' };
  }
  const rawPath = zipPath.trim();
  const resolved = path.resolve(rawPath);
  const baseName = path.basename(resolved);

  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  if (typeof safeOpts.tempRoot !== 'string' || hasControlChars(safeOpts.tempRoot) || !safeOpts.tempRoot.trim()) {
    return { ok: false, error: `${baseName}: Thư mục tạm không hợp lệ.` };
  }
  const rawTempRoot = path.resolve(safeOpts.tempRoot.trim());
  if (hasUnsafeParentDir(rawTempRoot) || isSymlinkOrNonDirSync(rawTempRoot)) {
    return { ok: false, error: `${baseName}: Thư mục tạm không hợp lệ.` };
  }
  if (hasUnsafeParentDir(resolved)) {
    return { ok: false, error: `${baseName}: Không hỗ trợ đường dẫn ZIP đi qua symlink.` };
  }

  let st;
  try {
    st = fs.lstatSync(resolved);
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      return { ok: false, error: `${baseName}: Không tìm thấy file ZIP.` };
    }
    return { ok: false, error: `${baseName}: ${String(e?.message || e)}` };
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_ZIP_BYTES) {
    return { ok: false, error: `${baseName}: Không phải file ZIP hợp lệ.` };
  }
  const lower = resolved.toLowerCase();
  if (!lower.endsWith('.zip')) {
    return { ok: false, error: `${baseName}: Chỉ hỗ trợ file .zip.` };
  }

  const titleHint = path.basename(resolved, path.extname(resolved));
  const outDir = path.join(rawTempRoot, `${Date.now()}-${hash16(resolved)}-${crypto.randomBytes(4).toString('hex')}`);

  try {
    if (hasUnsafeParentDir(outDir)) {
      throw new Error('Thư mục tạm không hợp lệ.');
    }
    await fs.promises.mkdir(outDir, { recursive: true });
    if (hasUnsafeParentDir(outDir) || isSymlinkOrNonDirSync(outDir)) {
      throw new Error('Thư mục tạm không hợp lệ.');
    }
    await extractCbzWithEncoding(resolved, outDir);
  } catch (e) {
    try {
      if (!hasUnsafeParentDir(outDir) && !isSymlinkSync(outDir)) {
        await fs.promises.rm(outDir, { recursive: true, force: true });
      }
    } catch {
      /* */
    }
    return { ok: false, error: `${baseName}: ${String(e?.message || e) || 'Không giải nén được ZIP.'}` };
  }

  let loaded = loadOfflineMangaAtResolvedDir(outDir, titleHint);
  if (!loaded.ok || !loaded.chapters?.length) {
    const moved = moveRootImagesIntoFlatFolder(outDir);
    if (moved) {
      loaded = loadOfflineMangaAtResolvedDir(outDir, titleHint);
    }
  }

  if (!loaded.ok || !loaded.chapters?.length) {
    try {
      await fs.promises.rm(outDir, { recursive: true, force: true });
    } catch {
      /* */
    }
    return {
      ok: false,
      error: loaded?.error
        ? `${baseName}: ${loaded.error}`
        : `${baseName}: Không có chương có ảnh trong ZIP (hoặc file không hợp lệ).`,
    };
  }

  const manga = {
    ...loaded.manga,
    cbzTempExtractDir: outDir,
  };

  return {
    ok: true,
    manga,
    chapters: loaded.chapters,
    cbzTempExtractDir: outDir,
  };
}

module.exports = {
  loadZipFromFilePath,
  FLAT_CHAPTER_FOLDER,
};
