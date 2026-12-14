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
const { loadOfflineMangaAtResolvedDir } = require('./loadOfflineMangaFromDisk');
const { IMAGE_EXT } = require('../../library/listChapterImageFiles');

/** Thư mục con khi mọi ảnh nằm ở gốc RAR (không có thư mục chương). */
const FLAT_CHAPTER_FOLDER = '_cbz_pages';
const MAX_RAR_ENTRIES = 20_000;
const MAX_RAR_FILE_BYTES = 100 * 1024 * 1024;
const MAX_RAR_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_RAR_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024;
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

function isRarSymlinkHeader(fh) {
  if (!fh || typeof fh !== 'object') return false;
  if (fh.flags && fh.flags.symlink === true) return true;
  const attrs = Number(fh.fileAttributes) || 0;
  return (((attrs >>> 16) & 0o170000) === 0o120000) || ((attrs & 0o170000) === 0o120000);
}

function hash16(input) {
  return crypto.createHash('sha1').update(String(input)).digest('hex').slice(0, 16);
}

function assertSafeRarEntryName(outDir, rawName) {
  if (
    typeof outDir !== 'string' ||
    hasControlChars(outDir) ||
    !outDir.trim() ||
    typeof rawName !== 'string' ||
    !rawName ||
    hasControlChars(rawName)
  ) {
    throw new Error('Đường dẫn không hợp lệ trong tệp RAR.');
  }
  const raw = rawName;
  const normalized = raw.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:\//.test(normalized)) {
    throw new Error('Đường dẫn không hợp lệ trong tệp RAR.');
  }
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '..')) {
    throw new Error('Đường dẫn không hợp lệ trong tệp RAR.');
  }
  const rootAbs = path.resolve(outDir);
  const destAbs = path.resolve(rootAbs, normalized);
  const rel = path.relative(rootAbs, destAbs);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || path.isAbsolute(rel)) {
    throw new Error('Đường dẫn không hợp lệ trong tệp RAR.');
  }
  return destAbs;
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
  if (hasUnsafeParentDir(dest)) return false;
  try {
    const st = fs.lstatSync(dest);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  } catch (err) {
    if (!err || err.code !== 'ENOENT') return false;
    fs.mkdirSync(dest, { recursive: true });
    const created = fs.lstatSync(dest);
    if (hasUnsafeParentDir(dest) || created.isSymbolicLink() || !created.isDirectory()) return false;
  }
  for (const name of roots) {
    const destFile = path.join(dest, name);
    if (!isSymlinkSync(destFile)) {
      fs.renameSync(path.join(mangaDir, name), destFile);
    }
  }
  return true;
}

/**
 * Giải nén RAR/CBR, chuẩn hóa layout phẳng nếu cần, dựng manga/chapters giống offline thư mục.
 * @param {string} rarPath
 * @param {{ tempRoot: string }} opts
 * @returns {Promise<{ ok: boolean, error?: string, manga?: object, chapters?: Array, cbzTempExtractDir?: string }>}
 */
async function loadRarFromFilePath(rarPath, opts) {
  if (typeof rarPath !== 'string' || hasControlChars(rarPath) || !rarPath.trim()) {
    return { ok: false, error: 'Đường dẫn RAR trống.' };
  }
  const rawPath = rarPath.trim();
  const resolved = path.resolve(rawPath);
  const baseName = path.basename(resolved);

  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  if (typeof safeOpts.tempRoot !== 'string' || hasControlChars(safeOpts.tempRoot) || !safeOpts.tempRoot.trim()) {
    return { ok: false, error: `${baseName}: Invalid temp directory.` };
  }
  const rawTempRoot = path.resolve(safeOpts.tempRoot.trim());
  if (hasUnsafeParentDir(rawTempRoot)) {
    return { ok: false, error: `${baseName}: Invalid temp directory.` };
  }
  let tempRootStat = null;
  try {
    tempRootStat = fs.lstatSync(rawTempRoot);
  } catch {
    tempRootStat = null;
  }
  if (tempRootStat && (tempRootStat.isSymbolicLink() || !tempRootStat.isDirectory())) {
    return { ok: false, error: `${baseName}: Invalid temp directory.` };
  }
  if (hasUnsafeParentDir(resolved)) {
    return { ok: false, error: `${baseName}: Refusing archive inside symlinked directory.` };
  }

  let st;
  try {
    st = fs.lstatSync(resolved);
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      return { ok: false, error: `${baseName}: File not found.` };
    }
    return { ok: false, error: `${baseName}: ${String(e?.message || e)}` };
  }

  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_RAR_ARCHIVE_BYTES) {
    return { ok: false, error: `${baseName}: Not a valid file.` };
  }

  const lower = resolved.toLowerCase();
  if (!lower.endsWith('.cbr') && !lower.endsWith('.rar')) {
    return { ok: false, error: `${baseName}: Only .cbr and .rar files are supported.` };
  }

  const titleHint = path.basename(resolved, path.extname(resolved));
  const outDir = path.join(rawTempRoot, `${Date.now()}-${hash16(resolved)}-${crypto.randomBytes(4).toString('hex')}`);

  try {
    if (hasUnsafeParentDir(outDir)) {
      throw new Error('Invalid temp extraction directory.');
    }
    await fs.promises.mkdir(outDir, { recursive: true });
    const outDirStat = fs.lstatSync(outDir);
    if (hasUnsafeParentDir(outDir) || outDirStat.isSymbolicLink() || !outDirStat.isDirectory()) {
      throw new Error('Invalid temp extraction directory.');
    }

    // Use CJS require for node-unrar-js (main field points to CJS dist)
    const { createExtractorFromFile } = require('node-unrar-js');

    const extractor = await createExtractorFromFile({
      filepath: resolved,
      targetPath: outDir,
    });

    // First pass: scan file list to detect password-protected entries
    const list = extractor.getFileList();
    // Must consume the iterator fully to avoid memory leak
    const fileHeaders = [...list.fileHeaders];

    if (fileHeaders.length > MAX_RAR_ENTRIES) {
      throw new Error(`RAR exceeds maximum allowed entry count (${MAX_RAR_ENTRIES}).`);
    }

    const hasEncrypted = fileHeaders.some(
      (fh) => fh.flags && fh.flags.encrypted === true,
    );

    if (hasEncrypted) {
      try {
        await fs.promises.rm(outDir, { recursive: true, force: true });
      } catch {
        /* non-fatal */
      }
      return { ok: false, error: `${baseName}: RAR file is password-protected.` };
    }

    let totalUnpSize = 0;
    for (const fh of fileHeaders) {
      if (isRarSymlinkHeader(fh)) {
        throw new Error('Unsupported symlink entry in RAR archive.');
      }
      assertSafeRarEntryName(outDir, fh?.name);
      const unpSize = Number(fh?.unpSize) || 0;
      if (unpSize > MAX_RAR_FILE_BYTES) {
        throw new Error(`RAR entry exceeds maximum file size (${MAX_RAR_FILE_BYTES}).`);
      }
      totalUnpSize += unpSize;
      if (totalUnpSize > MAX_RAR_TOTAL_BYTES) {
        throw new Error(`RAR exceeds maximum total extracted size (${MAX_RAR_TOTAL_BYTES}).`);
      }
    }

    // Extract all files
    const extracted = extractor.extract({});
    // Must consume the iterator fully
    for (const _file of extracted.files) {
      // Iterating triggers extraction to disk (targetPath)
    }
  } catch (e) {
    try {
      if (!hasUnsafeParentDir(outDir) && !isSymlinkSync(outDir)) {
        await fs.promises.rm(outDir, { recursive: true, force: true });
      }
    } catch {
      /* non-fatal */
    }
    const msg = String(e?.message || e) || 'RAR extraction failed.';
    // Check for password-related errors from the library
    if (
      msg.toLowerCase().includes('password') ||
      msg.toLowerCase().includes('missing_password') ||
      msg.toLowerCase().includes('bad_password') ||
      (e?.reason && (e.reason === 'ERAR_MISSING_PASSWORD' || e.reason === 'ERAR_BAD_PASSWORD'))
    ) {
      return { ok: false, error: `${baseName}: RAR file is password-protected.` };
    }
    return { ok: false, error: `${baseName}: ${msg}` };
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
      /* non-fatal */
    }
    return {
      ok: false,
      error: loaded?.error
        ? `${baseName}: ${loaded.error}`
        : `${baseName}: No image chapters found in RAR (or invalid file).`,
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
  loadRarFromFilePath,
  assertSafeRarEntryName,
  FLAT_CHAPTER_FOLDER,
  MAX_RAR_ENTRIES,
  MAX_RAR_FILE_BYTES,
  MAX_RAR_TOTAL_BYTES,
};
