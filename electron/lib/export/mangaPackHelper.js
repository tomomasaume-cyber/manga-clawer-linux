'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { extractImagesFromBook } = require('./converter/extractors');
const { collectChapterImages } = require('./exportCbz');
const { formatFolderName } = require('../shared/mangaUtils');

const COMIC_EXTS = new Set(['.cbz', '.zip', '.pdf', '.epub', '.mobi', '.cbr', '.rar', '.7z']);
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.avif', '.gif', '.bmp']);
const MAX_CHAPTERS = 5_000;
const MAX_PACK_IMAGES = 20_000;
const MAX_SINGLE_IMAGE_BYTES = 100 * 1024 * 1024;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const DARWIN_SYSTEM_SYMLINK_PARENTS = new Set(['/var', '/tmp', '/etc']);

function isSymlinkSync(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function hasUnsafeParentDir(targetPath) {
  let cur = path.dirname(path.resolve(targetPath));
  while (true) {
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    if (process.platform === 'darwin' && DARWIN_SYSTEM_SYMLINK_PARENTS.has(cur)) {
      cur = parent;
      continue;
    }
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return true;
    } catch (err) {
      if (err && err.code !== 'ENOENT') return true;
    }
    cur = parent;
  }
}

function ensureSafeDirSync(dirPath, errMsg = 'Thư mục tạm không được là symlink.') {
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
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error(errMsg);
  }
}

function isPathWithinDir(parentDir, candidatePath) {
  if (typeof parentDir !== 'string' || typeof candidatePath !== 'string') return false;
  if (!parentDir || !candidatePath || CONTROL_CHAR_RE.test(parentDir) || CONTROL_CHAR_RE.test(candidatePath)) return false;
  const isWin = process.platform === 'win32';
  const parentResolved = path.resolve(parentDir);
  const candidateResolved = path.resolve(candidatePath);
  const a = isWin ? parentResolved.toLowerCase() : parentResolved;
  const b = isWin ? candidateResolved.toLowerCase() : candidateResolved;
  const rel = path.relative(a, b);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isSameFilesystemPath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function copyFlatImagesToDir(imageFiles, srcDir, destDir) {
  ensureSafeDirSync(destDir);
  for (let i = 0; i < imageFiles.length; i += 1) {
    const relName = imageFiles[i];
    if (typeof relName !== 'string' || relName.includes('..')) continue;
    const srcPath = path.join(srcDir, relName);
    if (hasUnsafeParentDir(srcPath)) continue;
    let st;
    try {
      st = fs.lstatSync(srcPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_SINGLE_IMAGE_BYTES) continue;
    const ext = path.extname(relName).toLowerCase() || '.jpg';
    const destName = `${String(i + 1).padStart(4, '0')}${ext}`;
    fs.copyFileSync(srcPath, path.join(destDir, destName));
  }
}

/**
 * Prepares chapters for packaging into CBZ, PDF, EPUB, or MOBI.
 * Unpacks any archive chapters (.cbz, .zip, .epub, etc.) into real image files.
 *
 * @param {object} params
 * @param {Array<{ title: string, folderBasename?: string, path?: string, isSingleFile?: boolean }>} params.chapters
 * @param {string} [params.sourceDir]
 * @param {function} [params.onProgress]
 * @returns {Promise<{
 *   preparedChapters: Array<{ title: string, folderBasename: string, resolvedDir: string, isExtracted: boolean }>,
 *   allImages: Array<{ path: string, title: string, chapterIndex: number }>,
 *   tempRoot: string | null,
 *   effectiveMangaDir: string | null
 * }>}
 */
async function prepareChaptersForPackaging(params) {
  if (!params || typeof params !== 'object') {
    return { preparedChapters: [], allImages: [], tempRoot: null, effectiveMangaDir: null };
  }
  const rawChapters = Array.isArray(params.chapters) ? params.chapters : [];
  const chapters = rawChapters.slice(0, MAX_CHAPTERS);
  const rawSourceDir = params.sourceDir;
  let sourceDir = '';
  if (typeof rawSourceDir === 'string' && !CONTROL_CHAR_RE.test(rawSourceDir) && rawSourceDir.trim()) {
    const candidateSource = path.resolve(rawSourceDir.trim());
    if (!isSymlinkSync(candidateSource) && !hasUnsafeParentDir(candidateSource)) {
      sourceDir = candidateSource;
    } else {
      return { preparedChapters: [], allImages: [], tempRoot: null, effectiveMangaDir: null };
    }
  }
  const onProgress = typeof params.onProgress === 'function' ? params.onProgress : () => {};

  if (chapters.length === 0) {
    return { preparedChapters: [], allImages: [], tempRoot: null, effectiveMangaDir: sourceDir || null };
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'manga-pack-work-'));
  const tempChaptersDir = path.join(tempRoot, 'chapters');

  const preparedChapters = [];
  const allImages = [];
  let hasExtractedChapters = false;

  try {
    for (let ci = 0; ci < chapters.length; ci++) {
      if (allImages.length >= MAX_PACK_IMAGES) break;
      const ch = chapters[ci];
      if (!ch || typeof ch !== 'object') continue;
      const ct = String(ch.title || `Chapter ${ci + 1}`).replace(CONTROL_CHAR_RE, ' ').trim();

      if (ch.path !== undefined && ch.path !== null && (typeof ch.path !== 'string' || CONTROL_CHAR_RE.test(ch.path))) {
        continue;
      }
      if (ch.folderBasename !== undefined && ch.folderBasename !== null && (typeof ch.folderBasename !== 'string' || CONTROL_CHAR_RE.test(ch.folderBasename))) {
        continue;
      }

      let chPath = typeof ch.path === 'string' && ch.path.trim() ? ch.path.trim() : '';
      let derivedFromSource = false;
      if (!chPath && typeof ch.folderBasename === 'string' && ch.folderBasename && sourceDir) {
        chPath = path.join(sourceDir, ch.folderBasename);
        derivedFromSource = true;
      }
      if (!chPath && sourceDir) {
        chPath = path.join(sourceDir, ct);
        derivedFromSource = true;
      }

      if (!chPath || CONTROL_CHAR_RE.test(chPath)) continue;
      const resolvedChPath = path.resolve(chPath);
      if (derivedFromSource && sourceDir && !isPathWithinDir(sourceDir, resolvedChPath)) {
        continue;
      }
      if (hasUnsafeParentDir(resolvedChPath)) {
        continue;
      }

      let stat;
      try {
        stat = fs.lstatSync(resolvedChPath);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) {
        continue;
      }

      if (stat.isDirectory()) {
        const files = collectChapterImages(resolvedChPath, false);
        const isSelfSourceDir = Boolean(sourceDir) && isSameFilesystemPath(resolvedChPath, sourceDir);
        const isInsideSourceDir = Boolean(sourceDir) && isPathWithinDir(sourceDir, resolvedChPath);
        let safeDirName;
        if (isSelfSourceDir) {
          safeDirName = '.';
        } else if (isInsideSourceDir) {
          safeDirName = path.relative(sourceDir, resolvedChPath);
        } else {
          // Directory lives outside sourceDir; stage into tempChaptersDir so exporter containment holds
          hasExtractedChapters = true;
          const rawDirName = typeof ch.folderBasename === 'string' && !CONTROL_CHAR_RE.test(ch.folderBasename)
            ? path.basename(ch.folderBasename)
            : path.basename(resolvedChPath);
          safeDirName = rawDirName && rawDirName !== '.' && rawDirName !== '..' ? rawDirName : `ch_${ci + 1}`;
        }
        preparedChapters.push({
          title: ct,
          folderBasename: safeDirName,
          resolvedDir: resolvedChPath,
          imageFiles: files,
          isExtracted: false,
        });
        for (const f of files) {
          if (allImages.length >= MAX_PACK_IMAGES) break;
          allImages.push({
            path: path.join(resolvedChPath, f),
            title: ct,
            chapterIndex: ci,
          });
        }
      } else if (stat.isFile()) {
        const ext = path.extname(resolvedChPath).toLowerCase();

        if (COMIC_EXTS.has(ext)) {
          hasExtractedChapters = true;
          ensureSafeDirSync(tempChaptersDir);
          const safeName = `${String(ci + 1).padStart(3, '0')}_${formatFolderName(ct, 100) || `ch_${ci + 1}`}`;
          const chTargetDir = path.join(tempChaptersDir, safeName);
          ensureSafeDirSync(chTargetDir);

          onProgress({ message: `Đang trích xuất nội dung: ${path.basename(resolvedChPath)}...` });
          const extRes = await extractImagesFromBook(resolvedChPath, chTargetDir, { onProgress });
          if (extRes.ok && Array.isArray(extRes.images) && extRes.images.length > 0) {
            // Flatten images directly into chTargetDir root so standard chapter image collectors
            // (collectChapterImages / listChapterImageFiles) locate them without failure
            const flatDir = `${chTargetDir}_flat_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
            ensureSafeDirSync(flatDir);
            const flattenedImages = [];

            for (let i = 0; i < extRes.images.length; i++) {
              const img = extRes.images[i];
              if (!img || typeof img.path !== 'string' || CONTROL_CHAR_RE.test(img.path)) continue;
              const cleanImgPath = img.path.trim();
              if (!cleanImgPath || hasUnsafeParentDir(cleanImgPath)) continue;
              let imgSt;
              try {
                imgSt = fs.lstatSync(cleanImgPath);
              } catch {
                continue;
              }
              if (imgSt.isSymbolicLink() || !imgSt.isFile() || imgSt.size > MAX_SINGLE_IMAGE_BYTES) continue;
              const rawExt = (path.extname(cleanImgPath || img.name || '.jpg') || '.jpg').toLowerCase();
              const extName = IMAGE_EXTS.has(rawExt) ? rawExt : '.jpg';
              const flatName = `${String(flattenedImages.length + 1).padStart(4, '0')}${extName}`;
              const flatPath = path.join(flatDir, flatName);
              try {
                fs.copyFileSync(cleanImgPath, flatPath);
                flattenedImages.push({
                  name: flatName,
                });
              } catch {
                // fallback if copy fails
              }
            }

            try {
              if (!isSymlinkSync(chTargetDir)) {
                fs.rmSync(chTargetDir, { recursive: true, force: true });
                fs.renameSync(flatDir, chTargetDir);
              }
            } catch {
              // If rename fails, fallback to copying back
            }

            preparedChapters.push({
              title: ct,
              folderBasename: safeName,
              resolvedDir: chTargetDir,
              isExtracted: true,
            });
            for (const flatImg of flattenedImages) {
              if (allImages.length >= MAX_PACK_IMAGES) break;
              allImages.push({
                path: path.join(chTargetDir, flatImg.name),
                title: ct,
                chapterIndex: ci,
              });
            }
          }
        } else if (IMAGE_EXTS.has(ext) && stat.size > 0 && stat.size <= MAX_SINGLE_IMAGE_BYTES) {
          hasExtractedChapters = true;
          ensureSafeDirSync(tempChaptersDir);
          const safeName = `${String(ci + 1).padStart(3, '0')}_${formatFolderName(ct, 100) || `ch_${ci + 1}`}`;
          const chTargetDir = path.join(tempChaptersDir, safeName);
          ensureSafeDirSync(chTargetDir);

          const destImg = path.join(chTargetDir, `0001${ext}`);
          fs.copyFileSync(resolvedChPath, destImg);

          preparedChapters.push({
            title: ct,
            folderBasename: safeName,
            resolvedDir: chTargetDir,
            isExtracted: true,
          });
          allImages.push({
            path: destImg,
            title: ct,
            chapterIndex: ci,
          });
        }
      }
    }

    // If we had extracted chapters and also have non-extracted directory chapters,
    // stage directory chapters cleanly inside tempChaptersDir without symlinks
    // so symlink-ancestor security guards in exportCbz/exportPdf allow reading them.
    if (hasExtractedChapters && preparedChapters.length > 0) {
      const usedStagedNames = new Set(
        preparedChapters.filter((c) => c.isExtracted).map((c) => c.folderBasename)
      );
      for (let i = 0; i < preparedChapters.length; i += 1) {
        const ch = preparedChapters[i];
        if (!ch.isExtracted) {
          if (isSymlinkSync(ch.resolvedDir)) continue;
          let targetName =
            ch.folderBasename && ch.folderBasename !== '.' && ch.folderBasename !== '..'
              ? ch.folderBasename
              : `staged_${String(i + 1).padStart(3, '0')}`;
          if (usedStagedNames.has(targetName)) {
            targetName = `staged_${String(i + 1).padStart(3, '0')}_${formatFolderName(ch.title, 40) || 'ch'}`;
          }
          const destDir = path.join(tempChaptersDir, targetName);
          if (!isPathWithinDir(tempChaptersDir, destDir)) continue;
          copyFlatImagesToDir(ch.imageFiles || collectChapterImages(ch.resolvedDir, false), ch.resolvedDir, destDir);
          ch.folderBasename = targetName;
          usedStagedNames.add(targetName);
        }
      }
    }

    return {
      preparedChapters,
      allImages,
      tempRoot,
      effectiveMangaDir: hasExtractedChapters ? tempChaptersDir : (sourceDir || null),
    };
  } catch (err) {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    throw err;
  }
}

module.exports = {
  prepareChaptersForPackaging,
  COMIC_EXTS,
  IMAGE_EXTS,
  MAX_CHAPTERS,
  MAX_PACK_IMAGES,
  MAX_SINGLE_IMAGE_BYTES,
  isPathWithinDir,
};
