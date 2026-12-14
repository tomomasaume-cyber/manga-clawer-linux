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
const cheerio = require('cheerio');
const { extractCbzWithEncoding } = require('../extractCbzWithEncoding');
const { loadOfflineMangaAtResolvedDir } = require('./loadOfflineMangaFromDisk');

/** Flat chapter folder name for EPUB pages */
const EPUB_PAGES_FOLDER = '_epub_pages';
const MAX_XML_BYTES = 10 * 1024 * 1024;
const MAX_EPUB_IMAGES = 10_000;
const MAX_OPF_WALK_DEPTH = 10;
const MAX_EPUB_BYTES = 2 * 1024 * 1024 * 1024;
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

function isUnsafeExistingDirSync(dirPath) {
  try {
    const st = fs.lstatSync(dirPath);
    return st.isSymbolicLink() || !st.isDirectory();
  } catch (err) {
    return !err || err.code !== 'ENOENT';
  }
}

async function ensureSafeDirAsync(dirPath, errorMessage) {
  if (hasUnsafeParentDir(dirPath)) {
    throw new Error(errorMessage);
  }
  try {
    const st = await fs.promises.lstat(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(errorMessage);
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
    await fs.promises.mkdir(dirPath, { recursive: true });
  }
  const postStat = await fs.promises.lstat(dirPath);
  if (hasUnsafeParentDir(dirPath) || postStat.isSymbolicLink() || !postStat.isDirectory()) {
    throw new Error(errorMessage);
  }
}

/** Image media types recognised in OPF manifests */
const IMAGE_MEDIA_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/avif',
]);

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif']);

function hash16(input) {
  return crypto.createHash('sha1').update(String(input)).digest('hex').slice(0, 16);
}

function isPathStrictlyInside(rootRealDir, targetPath) {
  try {
    const lexicalRel = path.relative(rootRealDir, path.resolve(targetPath));
    if (!lexicalRel || lexicalRel === '..' || lexicalRel.startsWith(`..${path.sep}`) || path.isAbsolute(lexicalRel)) {
      return false;
    }
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) return false;
    const realTarget = fs.realpathSync(targetPath);
    const realRel = path.relative(rootRealDir, realTarget);
    return Boolean(realRel) && realRel !== '..' && !realRel.startsWith(`..${path.sep}`) && !path.isAbsolute(realRel);
  } catch {
    return false;
  }
}

function sanitizeRelativeResourceRef(rawRef) {
  const clean = String(rawRef || '').split(/[?#]/)[0].trim();
  if (!clean || CONTROL_CHAR_RE.test(clean)) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(clean)) return null;
  const slashNormalized = clean.replace(/\\/g, '/');
  if (slashNormalized.startsWith('/')) return null;
  let decoded = slashNormalized;
  try {
    decoded = decodeURIComponent(slashNormalized);
  } catch {
    /* keep raw normalized string if invalid percent-encoding */
  }
  if (!decoded || CONTROL_CHAR_RE.test(decoded) || decoded.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(decoded)) {
    return null;
  }
  return decoded;
}

/**
 * Recursively find the first *.opf file under a directory.
 * @param {string} dir
 * @returns {string|null} absolute path to the OPF file, or null
 */
function findOpfFile(dir, depth = 0) {
  if (depth > MAX_OPF_WALK_DEPTH) return null;
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return null;
  }
  for (const name of entries) {
    if (name.startsWith('.')) continue;
    const full = path.join(dir, name);
    let st;
    try {
      st = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isFile() && name.toLowerCase().endsWith('.opf')) {
      return full;
    }
    if (st.isDirectory()) {
      const found = findOpfFile(full, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Parse the OPF file and return an ordered list of resolved image paths.
 * @param {string} opfPath  — absolute path to the .opf file
 * @param {string} extractDir — root of the extracted EPUB
 * @returns {{ ok: boolean, images?: string[], error?: string }}
 */
function parseOpfSpine(opfPath, extractDir) {
  let rootRealDir;
  let opfRealPath;
  try {
    rootRealDir = fs.realpathSync(extractDir);
    if (fs.lstatSync(opfPath).isSymbolicLink()) {
      return { ok: false, error: 'Invalid OPF file path.' };
    }
    opfRealPath = fs.realpathSync(opfPath);
  } catch {
    return { ok: false, error: 'Invalid OPF file path.' };
  }
  if (!isPathStrictlyInside(rootRealDir, opfRealPath)) {
    return { ok: false, error: 'Invalid OPF file path.' };
  }

  let xml;
  try {
    const opfStat = fs.lstatSync(opfRealPath);
    if (!opfStat.isFile() || opfStat.size > MAX_XML_BYTES) {
      return { ok: false, error: 'OPF file exceeds maximum allowed size.' };
    }
    xml = fs.readFileSync(opfRealPath, 'utf8');
  } catch (e) {
    return { ok: false, error: `Cannot read OPF: ${e.message}` };
  }

  let $;
  try {
    $ = cheerio.load(xml, { xmlMode: true });
  } catch (e) {
    return { ok: false, error: `Cannot parse OPF: ${e.message}` };
  }

  const opfDir = path.dirname(opfRealPath);

  // Build manifest: id → { absHref, mediaType }
  const manifest = new Map();
  $('manifest item').each((_, el) => {
    const id = $(el).attr('id');
    const href = $(el).attr('href');
    const mediaType = ($(el).attr('media-type') || '').toLowerCase().trim();
    const safeHref = sanitizeRelativeResourceRef(href);
    if (id && safeHref) {
      const absHref = path.resolve(opfDir, safeHref);
      if (isPathStrictlyInside(rootRealDir, absHref)) {
        manifest.set(id, { absHref, mediaType });
      }
    }
  });

  if (manifest.size === 0) {
    return { ok: false, error: 'OPF manifest is empty or missing.' };
  }

  // Walk spine in order
  const images = [];
  $('spine itemref').each((_, el) => {
    if (images.length >= MAX_EPUB_IMAGES) return false;
    const idref = $(el).attr('idref');
    if (!idref) return;
    const item = manifest.get(idref);
    if (!item) return;

    const { absHref, mediaType } = item;
    if (!isPathStrictlyInside(rootRealDir, absHref)) return;

    if (IMAGE_MEDIA_TYPES.has(mediaType)) {
      // Direct image spine item
      try {
        if (fs.lstatSync(absHref).isFile()) {
          images.push(absHref);
        }
      } catch { /* skip unreadable */ }
    } else if (
      mediaType === 'application/xhtml+xml' ||
      mediaType === 'text/html' ||
      mediaType === ''
    ) {
      // XHTML page — extract the single <img src>
      let xhtml;
      try {
        const xStat = fs.lstatSync(absHref);
        if (!xStat.isFile() || xStat.size > MAX_XML_BYTES) return;
        xhtml = fs.readFileSync(absHref, 'utf8');
      } catch {
        return; // skip unreadable XHTML
      }
      let $x;
      try {
        $x = cheerio.load(xhtml, { xmlMode: false });
      } catch {
        return;
      }
      const imgEl = $x('img').first();
      const safeSrc = sanitizeRelativeResourceRef(imgEl.attr('src'));
      if (!safeSrc) return;
      // src is relative to the XHTML file's directory
      const xhtmlDir = path.dirname(fs.realpathSync(absHref));
      const imgAbs = path.resolve(xhtmlDir, safeSrc);
      if (!isPathStrictlyInside(rootRealDir, imgAbs)) return;
      try {
        if (fs.lstatSync(imgAbs).isFile()) {
          images.push(imgAbs);
        }
      } catch { /* skip unreadable */ }
    }
  });

  return { ok: true, images };
}

/**
 * Zero-pad a number to at least 3 digits.
 * @param {number} n
 * @returns {string}
 */
function pad3(n) {
  return String(n).padStart(3, '0');
}

/**
 * Extract an EPUB file, parse its OPF spine, copy images into a flat
 * `_epub_pages/` subfolder, and return a manga/chapters structure.
 *
 * @param {string} epubPath
 * @param {{ tempRoot: string }} opts
 * @returns {Promise<{ ok: boolean, manga?: object, chapters?: Array, cbzTempExtractDir?: string, error?: string }>}
 */
async function loadEpubFromFilePath(epubPath, opts) {
  if (typeof epubPath !== 'string' || hasControlChars(epubPath) || !epubPath.trim()) {
    return { ok: false, error: 'EPUB path is empty.' };
  }
  const rawPath = epubPath.trim();
  const resolved = path.resolve(rawPath);
  const baseName = path.basename(resolved);

  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  if (typeof safeOpts.tempRoot !== 'string' || hasControlChars(safeOpts.tempRoot) || !safeOpts.tempRoot.trim()) {
    return { ok: false, error: `${baseName}: Invalid temp directory.` };
  }
  const rawTempRoot = path.resolve(safeOpts.tempRoot.trim());
  if (hasUnsafeParentDir(rawTempRoot) || isUnsafeExistingDirSync(rawTempRoot)) {
    return { ok: false, error: `${baseName}: Invalid temp directory.` };
  }
  if (hasUnsafeParentDir(resolved)) {
    return { ok: false, error: `${baseName}: Refusing EPUB inside symlinked directory.` };
  }

  // --- Validate ---
  let st;
  try {
    st = fs.lstatSync(resolved);
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      return { ok: false, error: `${baseName}: File not found.` };
    }
    return { ok: false, error: `${baseName}: ${e.message}` };
  }
  if (st.isSymbolicLink()) {
    return { ok: false, error: `${baseName}: Refusing symlink file.` };
  }
  if (!st.isFile() || st.size > MAX_EPUB_BYTES) {
    return { ok: false, error: `${baseName}: Not a file.` };
  }
  if (!resolved.toLowerCase().endsWith('.epub')) {
    return { ok: false, error: `${baseName}: Only .epub files are supported.` };
  }

  const titleHint = path.basename(resolved, path.extname(resolved));
  const outDir = path.join(rawTempRoot, `${Date.now()}-${hash16(resolved)}-${crypto.randomBytes(4).toString('hex')}`);
  const rawDir = path.join(outDir, '.epub_raw');

  // --- Extract EPUB (ZIP) into staging directory ---
  try {
    await ensureSafeDirAsync(rawDir, 'Refusing symlinked or invalid staging directory.');
    await extractCbzWithEncoding(resolved, rawDir);
  } catch (e) {
    try { await fs.promises.rm(outDir, { recursive: true, force: true }); } catch { /* */ }
    return { ok: false, error: `${baseName}: ${e.message || 'Failed to extract EPUB.'}` };
  }

  // --- Find and parse OPF ---
  const opfPath = findOpfFile(rawDir);
  if (!opfPath) {
    try { await fs.promises.rm(outDir, { recursive: true, force: true }); } catch { /* */ }
    return { ok: false, error: `${baseName}: No OPF file found in EPUB.` };
  }

  const parsed = parseOpfSpine(opfPath, rawDir);
  if (!parsed.ok) {
    try { await fs.promises.rm(outDir, { recursive: true, force: true }); } catch { /* */ }
    return { ok: false, error: `${baseName}: ${parsed.error}` };
  }

  const { images } = parsed;

  if (!images || images.length === 0) {
    try { await fs.promises.rm(outDir, { recursive: true, force: true }); } catch { /* */ }
    return { ok: false, error: `${baseName}: No images found in EPUB.` };
  }

  // --- Copy images into flat _epub_pages/ subfolder ---
  const pagesDir = path.join(outDir, EPUB_PAGES_FOLDER);
  try {
    await ensureSafeDirAsync(pagesDir, 'Refusing symlinked or invalid pages directory.');
  } catch (e) {
    try { await fs.promises.rm(outDir, { recursive: true, force: true }); } catch { /* */ }
    return { ok: false, error: `${baseName}: Failed to create pages folder: ${e.message}` };
  }

  for (let i = 0; i < images.length; i++) {
    const srcImg = images[i];
    const rawExt = path.extname(srcImg).toLowerCase();
    const ext = IMAGE_EXTS.has(rawExt) ? rawExt : '.jpg';
    const destName = `${pad3(i + 1)}${ext}`;
    const destPath = path.join(pagesDir, destName);
    try {
      if (hasUnsafeParentDir(srcImg) || hasUnsafeParentDir(destPath)) {
        throw new Error('Refusing symlinked ancestor directory');
      }
      const srcStat = await fs.promises.lstat(srcImg);
      if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
        throw new Error('Refusing symlinked source image');
      }
      if (isSymlinkSync(destPath)) {
        throw new Error('Refusing symlinked destination image');
      }
      await fs.promises.copyFile(srcImg, destPath, fs.constants.COPYFILE_EXCL);
    } catch (e) {
      try { await fs.promises.rm(outDir, { recursive: true, force: true }); } catch { /* */ }
      return { ok: false, error: `${baseName}: Failed to copy image ${path.basename(srcImg)}: ${e.message}` };
    }
  }

  // Remove raw EPUB folders (e.g., OEBPS) before scanning so only _epub_pages is exposed as a chapter
  try { await fs.promises.rm(rawDir, { recursive: true, force: true }); } catch { /* */ }

  // --- Load manga structure ---
  const loaded = loadOfflineMangaAtResolvedDir(outDir, titleHint);

  if (!loaded.ok || !loaded.chapters?.length) {
    try { await fs.promises.rm(outDir, { recursive: true, force: true }); } catch { /* */ }
    return {
      ok: false,
      error: loaded?.error
        ? `${baseName}: ${loaded.error}`
        : `${baseName}: No images found in EPUB.`,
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
  loadEpubFromFilePath,
  EPUB_PAGES_FOLDER,
  MAX_XML_BYTES,
  MAX_EPUB_IMAGES,
  MAX_OPF_WALK_DEPTH,
};
