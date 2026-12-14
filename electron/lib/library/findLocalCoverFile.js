'use strict';

const fs = require('fs');
const path = require('path');
const { extractChapterNumberString } = require('../shared/mangaUtils');
const { listChapterImageFiles, IMAGE_EXT } = require('./listChapterImageFiles');

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/** Thứ tự ưu tiên tên file bìa phổ biến (chữ thường, khớp chính xác trước). */
const COVER_NAMES = [
  'cover',
  'poster',
  'folder',
  'thumb',
  'thumbnail',
  'front',
];

const COVER_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp', '.avif', '.gif', '.bmp'];

const COVER_RE = /^(cover|poster|folder|thumb|thumbnail|front)\.(jpe?g|png|webp|avif|gif|bmp)$/i;
const MAX_SUBDIRS_TO_SCAN = 200;
const MAX_DIRECT_IMAGES_CHECK = 100;

function isSafePathString(p) {
  return typeof p === 'string' && !CONTROL_CHAR_RE.test(p) && p.trim().length > 0;
}

function isPathInsideRoot(rootReal, candidateReal) {
  const rel = path.relative(rootReal, candidateReal);
  return Boolean(rel && rel !== '.' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function isSafeNonEmptyFileInside(rootReal, fp) {
  try {
    const lstat = fs.lstatSync(fp);
    let stat = lstat;
    if (lstat.isSymbolicLink()) {
      const real = fs.realpathSync(fp);
      if (!isPathInsideRoot(rootReal, real)) return false;
      stat = fs.statSync(real);
    }
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

function isSafeDirInside(rootReal, dp) {
  try {
    const lstat = fs.lstatSync(dp);
    let stat = lstat;
    if (lstat.isSymbolicLink()) {
      const real = fs.realpathSync(dp);
      if (!isPathInsideRoot(rootReal, real)) return false;
      stat = fs.statSync(real);
    }
    return stat.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Tìm file bìa trong thư mục gốc truyện (cover.jpg, poster.png, …, không phân biệt hoa thường).
 * Nếu không có, tự động fallback:
 * 1. Ảnh trực tiếp ở gốc thư mục (oneshot / flat layout).
 * 2. Ảnh đầu tiên của Chapter 1 (hoặc chapter nhỏ nhất có ảnh).
 * @param {string} mangaDir
 * @returns {string | null} đường dẫn tuyệt đối tới file ảnh hoặc null
 */
function findLocalCoverInMangaDir(mangaDir) {
  if (!isSafePathString(mangaDir)) return null;
  const abs = path.resolve(mangaDir.trim());
  if (!abs) return null;
  let st;
  let rootReal;
  try {
    st = fs.lstatSync(abs);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    rootReal = fs.realpathSync(abs);
  } catch {
    return null;
  }

  // 1. Kiểm tra các tên file bìa chuẩn trước
  for (const name of COVER_NAMES) {
    for (const ext of COVER_EXTENSIONS) {
      const fp = path.join(abs, `${name}${ext}`);
      if (isSafeNonEmptyFileInside(rootReal, fp)) {
        return path.resolve(fp);
      }
    }
  }

  // 2. Khớp regex không phân biệt hoa thường
  let names;
  try {
    names = fs.readdirSync(abs);
  } catch {
    return null;
  }
  for (const n of names) {
    if (!COVER_RE.test(n)) continue;
    const fp = path.join(abs, n);
    if (isSafeNonEmptyFileInside(rootReal, fp)) return path.resolve(fp);
  }

  // 3. Fallback: Ảnh trực tiếp ở thư mục truyện (oneshot / flat layout)
  const directImages = names
    .filter((n) => !n.startsWith('.') && !n.startsWith('._') && IMAGE_EXT.has(path.extname(n).toLowerCase()))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
    .slice(0, MAX_DIRECT_IMAGES_CHECK);

  for (const imgName of directImages) {
    const fp = path.join(abs, imgName);
    if (isSafeNonEmptyFileInside(rootReal, fp)) return path.resolve(fp);
  }

  // 4. Fallback: Ảnh đầu tiên của Chapter 1 (hoặc chapter nhỏ nhất có ảnh)
  const subdirs = names.filter((n) => {
    if (n.startsWith('.') || n.startsWith('._')) return false;
    return isSafeDirInside(rootReal, path.join(abs, n));
  });

  subdirs.sort((a, b) => {
    const na = extractChapterNumberString(a);
    const nb = extractChapterNumberString(b);
    if (na != null && nb != null) {
      const fa = parseFloat(na);
      const fb = parseFloat(nb);
      if (!Number.isNaN(fa) && !Number.isNaN(fb) && fa !== fb) return fa - fb;
      return na.localeCompare(nb, undefined, { numeric: true, sensitivity: 'base' });
    }
    if (na != null) return -1;
    if (nb != null) return 1;
    return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
  });

  for (const sub of subdirs.slice(0, MAX_SUBDIRS_TO_SCAN)) {
    const subDir = path.join(abs, sub);
    const listed = listChapterImageFiles(subDir);
    if (listed.ok && Array.isArray(listed.files) && listed.files.length > 0) {
      for (const f of listed.files) {
        const fp = path.join(subDir, f);
        if (isSafeNonEmptyFileInside(rootReal, fp)) {
          return path.resolve(fp);
        }
      }
    }
  }

  return null;
}

module.exports = {
  findLocalCoverInMangaDir,
  COVER_NAMES,
  MAX_SUBDIRS_TO_SCAN,
  MAX_DIRECT_IMAGES_CHECK,
};
