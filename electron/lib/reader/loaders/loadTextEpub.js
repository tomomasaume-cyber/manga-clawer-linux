'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { extractCbzWithEncoding } = require('../extractCbzWithEncoding');

const ALLOWED_COVER_MIME_RE = /^image\/(?:png|jpeg|jpg|webp|gif|avif|bmp)$/i;
const MAX_SPINE_ITEM_BYTES = 20 * 1024 * 1024;
const MAX_TEXT_EPUB_BYTES = 500 * 1024 * 1024;
const MAX_COVER_BYTES = 10 * 1024 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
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

function sanitizeCoverMime(mime) {
  const normalized = String(mime || '').trim().toLowerCase();
  return ALLOWED_COVER_MIME_RE.test(normalized) ? normalized : 'image/jpeg';
}

function hash16(input) {
  return crypto.createHash('sha1').update(String(input)).digest('hex').slice(0, 16);
}

/**
 * Load EPUB metadata and spine chapter list.
 *
 * @param {string} absolutePath
 * @param {{ tempRoot: string }} opts
 * @returns {Promise<{ ok: boolean, title?: string, chapters?: Array<{id: string, title: string, href: string}>, coverDataUrl?: string|null, extractDir?: string, error?: string }>}
 */
async function loadTextEpubFromFilePath(absolutePath, opts = {}) {
  if (typeof absolutePath !== 'string' || hasControlChars(absolutePath) || !absolutePath.trim()) {
    return { ok: false, error: 'EPUB path is empty.' };
  }
  const rawPath = absolutePath.trim();
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  if (typeof safeOpts.tempRoot !== 'string' || hasControlChars(safeOpts.tempRoot) || !safeOpts.tempRoot.trim()) {
    return { ok: false, error: 'Missing tempRoot.' };
  }
  const tempRoot = path.resolve(safeOpts.tempRoot.trim());
  if (hasUnsafeParentDir(tempRoot) || isUnsafeExistingDirSync(tempRoot)) {
    return { ok: false, error: 'Invalid tempRoot.' };
  }
  const resolved = path.resolve(rawPath);
  const baseName = path.basename(resolved);
  if (hasUnsafeParentDir(resolved)) {
    return { ok: false, error: `${baseName}: Refusing EPUB inside symlinked directory.` };
  }

  // Validate file exists and is a regular file
  let st;
  try {
    st = fs.lstatSync(resolved);
  } catch {
    return { ok: false, error: `${baseName}: File not found.` };
  }

  if (st.isSymbolicLink()) {
    return { ok: false, error: `${baseName}: Refusing symlink file.` };
  }
  if (!st.isFile() || st.size > MAX_TEXT_EPUB_BYTES) {
    return { ok: false, error: `${baseName}: Not a file.` };
  }

  const outDir = path.join(tempRoot, `${Date.now()}-${hash16(resolved)}-${crypto.randomBytes(4).toString('hex')}`);

  // Extract EPUB (ZIP) to temp dir using hardened extractor (blocks ZipSlip & symlink escape)
  try {
    if (hasUnsafeParentDir(outDir)) {
      throw new Error('Invalid tempRoot.');
    }
    await fs.promises.mkdir(outDir, { recursive: true });
    const outStat = fs.lstatSync(outDir);
    if (hasUnsafeParentDir(outDir) || outStat.isSymbolicLink() || !outStat.isDirectory()) {
      throw new Error('Invalid tempRoot.');
    }
    await extractCbzWithEncoding(resolved, outDir);
  } catch (e) {
    try {
      if (!hasUnsafeParentDir(outDir) && !isSymlinkSync(outDir)) {
        await fs.promises.rm(outDir, { recursive: true, force: true });
      }
    } catch { /* */ }
    return { ok: false, error: `${baseName}: ${e.message || 'Failed to extract EPUB.'}` };
  }

  // Parse EPUB with epub2 (reads from ZIP in-memory for metadata/spine)
  let epub;
  try {
    const { EPub } = require('epub2');
    epub = await EPub.createAsync(resolved);
  } catch (e) {
    try { await fs.promises.rm(outDir, { recursive: true, force: true }); } catch { /* */ }
    const msg = String(e?.message || e);
    if (
      msg.toLowerCase().includes('no opf') ||
      msg.toLowerCase().includes('no rootfile') ||
      msg.toLowerCase().includes('no container') ||
      msg.toLowerCase().includes('rootfile not found') ||
      msg.toLowerCase().includes('empty rootfile')
    ) {
      return { ok: false, error: `${baseName}: No OPF file found in EPUB.` };
    }
    return { ok: false, error: `${baseName}: Cannot parse OPF: ${msg}` };
  }

  // Verify spine exists
  if (!epub.spine || !epub.spine.contents) {
    try { await fs.promises.rm(outDir, { recursive: true, force: true }); } catch { /* */ }
    return { ok: false, error: `${baseName}: No OPF file found in EPUB.` };
  }

  // Build chapters from spine (XHTML/HTML items only)
  const manifest = epub.manifest || {};
  const spineContents = epub.spine.contents;
  const chapters = [];

  for (let i = 0; i < spineContents.length; i++) {
    const spineItem = spineContents[i];
    const id = spineItem.id || '';
    const manifestItem = manifest[id] || spineItem;

    const mediaType = (manifestItem['media-type'] || manifestItem.mediaType || '').toLowerCase().trim();
    // Skip non-text spine items (images, etc.)
    if (
      mediaType !== '' &&
      mediaType !== 'application/xhtml+xml' &&
      mediaType !== 'text/html'
    ) {
      continue;
    }

    const href = manifestItem.href || spineItem.href || '';
    if (!id || !href) continue;

    // Try to get title from TOC
    let title = spineItem.title || manifestItem.title || '';
    if (!title || title.trim() === '') {
      title = `Chapter ${chapters.length + 1}`;
    }

    chapters.push({ id, title: title.trim(), href });
  }

  // Get cover data URL
  let coverDataUrl = null;
  try {
    const coverId = epub.metadata && epub.metadata.cover;
    if (coverId) {
      const result = await epub.getImageAsync(coverId);
      // getImageAsync returns [buffer, mimeType] (multiArgs: true)
      const coverBuffer = result[0];
      const mimeType = result[1];
      if (coverBuffer && coverBuffer.length > 0 && coverBuffer.length <= MAX_COVER_BYTES) {
        const mime = sanitizeCoverMime(mimeType);
        coverDataUrl = `data:${mime};base64,${coverBuffer.toString('base64')}`;
      }
    }
  } catch {
    // Cover is optional — silently ignore errors
    coverDataUrl = null;
  }

  const title =
    (epub.metadata && epub.metadata.title) ||
    path.basename(resolved, path.extname(resolved));

  return {
    ok: true,
    title,
    chapters,
    coverDataUrl,
    extractDir: outDir,
  };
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

/**
 * Read a single spine item's XHTML content from the extracted temp dir.
 *
 * @param {string} extractDir  — temp dir from loadTextEpubFromFilePath
 * @param {string} spineItemHref  — href as stored in chapters[].href (relative to OPF dir, already resolved by epub2)
 * @returns {Promise<{ ok: boolean, html?: string, error?: string }>}
 */
async function readSpineItem(extractDir, spineItemHref, opts = {}) {
  if (!extractDir || typeof extractDir !== 'string' || !spineItemHref || typeof spineItemHref !== 'string') {
    return { ok: false, error: `Spine item not found: ${spineItemHref}` };
  }
  if (hasControlChars(extractDir) || hasControlChars(spineItemHref) || isSymlinkSync(extractDir) || hasUnsafeParentDir(extractDir)) {
    return { ok: false, error: `Spine item not found: ${spineItemHref}` };
  }
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const rawMax = Number(safeOpts.maxBytes);
  const maxBytes = Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : MAX_SPINE_ITEM_BYTES;

  const normalizedHref = spineItemHref.trim().replace(/\\/g, '/');
  if (
    !normalizedHref
    || normalizedHref.startsWith('/')
    || /^[a-zA-Z]:\//.test(normalizedHref)
    || normalizedHref.split('/').some((seg) => seg === '..')
  ) {
    return { ok: false, error: `Spine item not found: ${spineItemHref}` };
  }

  let rootRealDir;
  try {
    rootRealDir = fs.realpathSync(extractDir);
  } catch {
    return { ok: false, error: `Spine item not found: ${spineItemHref}` };
  }

  // epub2 stores hrefs relative to the OPF file's directory, already joined with the path prefix.
  // The extracted ZIP preserves the same directory structure.
  // Try the href directly under rootRealDir first, then search by basename.
  const candidates = [
    path.resolve(rootRealDir, normalizedHref),
  ];

  // Also search recursively by basename as a fallback
  const basename = path.posix.basename(normalizedHref);
  const found = findFileInDir(rootRealDir, basename);
  for (const f of found) {
    if (!candidates.includes(f)) candidates.push(f);
  }

  let filePath = null;
  for (const candidate of candidates) {
    try {
      if (!isPathStrictlyInside(rootRealDir, candidate) || hasUnsafeParentDir(candidate)) continue;
      const s = fs.lstatSync(candidate);
      if (!s.isSymbolicLink() && s.isFile()) {
        if (s.size > maxBytes) {
          return { ok: false, error: 'Spine item exceeds max allowed size' };
        }
        filePath = candidate;
        break;
      }
    } catch {
      // not found at this path
    }
  }

  if (!filePath) {
    return { ok: false, error: `Spine item not found: ${spineItemHref}` };
  }

  try {
    const html = await fs.promises.readFile(filePath, 'utf8');
    return { ok: true, html };
  } catch {
    return { ok: false, error: `Spine item not found: ${spineItemHref}` };
  }
}

/**
 * Recursively find all files with a given basename under a directory.
 * @param {string} dir
 * @param {string} basename
 * @returns {string[]}
 */
function findFileInDir(dir, basename, depth = 0) {
  if (depth > 15) return [];
  if (
    !basename
    || basename === '.'
    || basename === '..'
    || basename.includes('/')
    || basename.includes('\\')
    || CONTROL_CHAR_RE.test(basename)
  ) {
    return [];
  }
  const results = [];
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return results;
  }
  for (const name of entries) {
    if (name.startsWith('.')) continue;
    const full = path.join(dir, name);
    let st;
    try { st = fs.lstatSync(full); } catch { continue; }
    if (st.isSymbolicLink()) continue;
    if (st.isFile() && name === basename) {
      results.push(full);
    } else if (st.isDirectory()) {
      results.push(...findFileInDir(full, basename, depth + 1));
    }
  }
  return results;
}

module.exports = {
  loadTextEpubFromFilePath,
  readSpineItem,
  sanitizeCoverMime,
  MAX_SPINE_ITEM_BYTES,
};
