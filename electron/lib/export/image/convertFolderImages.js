'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const fg = require('fast-glob');

const DARWIN_SYSTEM_SYMLINK_PARENTS = new Set(['/var', '/tmp', '/etc']);

function isContainedRel(rel) {
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.avif']);
const TARGET_EXT = { jpg: '.jpg', png: '.png', webp: '.webp', original: 'original' };
const IMAGE_GLOB = '*.{jpg,jpeg,png,webp,gif,bmp,avif}';
const IMAGE_GLOB_REC = '**/*.{jpg,jpeg,png,webp,gif,bmp,avif}';
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_IMAGE_FILE_BYTES = 100 * 1024 * 1024;

function hasControlChars(val) {
  return typeof val === 'string' && CONTROL_CHAR_RE.test(val);
}

function isSymlinkPath(filePath) {
  try {
    return fs.lstatSync(filePath).isSymbolicLink();
  } catch {
    return false;
  }
}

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

function isSafeRegularImageFile(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim() || hasControlChars(filePath)) {
    return false;
  }
  const clean = filePath.trim();
  if (hasUnsafeParentDir(clean)) {
    return false;
  }
  try {
    const st = fs.lstatSync(clean);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    return st.size <= MAX_IMAGE_FILE_BYTES;
  } catch {
    return false;
  }
}

function normalizeExt(ext) {
  const e = String(ext || '').toLowerCase();
  return e.startsWith('.') ? e : `.${e}`;
}

function isImageExt(ext) {
  return IMAGE_EXTS.has(normalizeExt(ext));
}

function matchesTargetFormat(ext, targetFormat) {
  const t = String(targetFormat || '').toLowerCase();
  if (t === 'original') return false;
  const e = normalizeExt(ext);
  if (t === 'jpg') return e === '.jpg' || e === '.jpeg';
  if (t === 'png') return e === '.png';
  if (t === 'webp') return e === '.webp';
  return false;
}

function buildOutputPath({ sourceDir, absolutePath, sameAsSource, outputDir, targetFormat }) {
  if (typeof absolutePath !== 'string' || !absolutePath.trim() || hasControlChars(absolutePath)) {
    throw new Error('Invalid path parameter');
  }
  if (sourceDir !== undefined && sourceDir !== null && (typeof sourceDir !== 'string' || hasControlChars(sourceDir))) {
    throw new Error('Invalid path parameter');
  }
  if (outputDir !== undefined && outputDir !== null && (typeof outputDir !== 'string' || hasControlChars(outputDir))) {
    throw new Error('Invalid path parameter');
  }
  const t = String(targetFormat || '').toLowerCase();
  const parsed = path.parse(absolutePath);
  const ext = t === 'original' ? parsed.ext : TARGET_EXT[t];
  if (!ext) throw new Error(`Unsupported target format: ${targetFormat}`);
  const newBase = parsed.name + ext;
  if (sameAsSource) {
    return path.join(parsed.dir, newBase);
  }
  if (!outputDir || !outputDir.trim()) {
    throw new Error('Missing output directory');
  }
  let outPath;
  if (!sourceDir) {
    outPath = path.join(outputDir, newBase);
  } else {
    const relCheck = path.relative(path.resolve(sourceDir), path.resolve(absolutePath));
    if (!isContainedRel(relCheck)) {
      throw new Error('Input path escapes source directory');
    }
    const rel = path.relative(sourceDir, absolutePath);
    const relDir = path.dirname(rel);
    const outDir = relDir === '.' ? outputDir : path.join(outputDir, relDir);
    outPath = path.join(outDir, newBase);
  }
  const outRel = path.relative(path.resolve(outputDir), path.resolve(outPath));
  if (!isContainedRel(outRel)) {
    throw new Error('Output path escapes output directory');
  }
  return outPath;
}

function isSamePath(a, b) {
  const pa = path.resolve(a);
  const pb = path.resolve(b);
  if (process.platform === 'win32' || process.platform === 'darwin') {
    return pa.toLowerCase() === pb.toLowerCase();
  }
  return pa === pb;
}

async function scanImageFolder(opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const {
    sourceDir,
    sourceFiles,
    includeSubfolders = false,
    targetFormat = 'png',
  } = safeOpts;
  if (sourceDir !== undefined && sourceDir !== null && (typeof sourceDir !== 'string' || hasControlChars(sourceDir))) {
    return { ok: false, error: 'Invalid source directory', images: [], skipped: [] };
  }
  const validSourceFiles = Array.isArray(sourceFiles)
    ? sourceFiles.filter((filePath) => typeof filePath === 'string' && !hasControlChars(filePath) && filePath.trim())
    : [];
  const isFilesMode = validSourceFiles.length > 0;
  const source_value = String(sourceDir || '').trim();

  if (!isFilesMode && !source_value) {
    return { ok: false, error: 'Invalid source directory', images: [], skipped: [] };
  }

  let found = [];
  let root = '';

  if (isFilesMode) {
    found = validSourceFiles.filter((filePath) => isSafeRegularImageFile(filePath));
    root = source_value ? path.resolve(source_value) : '';
    if (root && hasUnsafeParentDir(root)) {
      return { ok: false, error: 'Invalid source directory', images: [], skipped: [] };
    }
  } else {
    root = path.resolve(source_value);
    if (hasUnsafeParentDir(root)) {
      return { ok: false, error: 'Invalid source directory', images: [], skipped: [] };
    }
    let rootStat = null;
    try {
      rootStat = fs.lstatSync(root);
    } catch {
      rootStat = null;
    }
    if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return { ok: false, error: 'Invalid source directory', images: [], skipped: [] };
    }
    const pattern = includeSubfolders ? IMAGE_GLOB_REC : IMAGE_GLOB;
    found = await fg.glob(pattern, {
      cwd: root,
      onlyFiles: true,
      followSymbolicLinks: false,
      caseSensitiveMatch: false,
      absolute: true,
      dot: false,
      deep: includeSubfolders ? 5 : 1,
    });
  }

  const images = [];
  const skipped = [];
  for (const absolutePath of found.sort()) {
    if (!isSafeRegularImageFile(absolutePath)) continue;
    const ext = path.extname(absolutePath);
    if (!isImageExt(ext)) continue;
    const relativePath = isFilesMode
      ? (root ? path.relative(root, absolutePath) : path.basename(absolutePath))
      : path.relative(root, absolutePath);
    const entry = { absolutePath, relativePath, ext: normalizeExt(ext) };
    if (matchesTargetFormat(ext, targetFormat)) skipped.push(entry);
    else images.push(entry);
  }
  return { ok: true, images, skipped, sourceDir: root };
}

let _sharpCache;

function getSharpDefault() {
  if (_sharpCache === undefined) {
    try {
      _sharpCache = require('sharp');
    } catch {
      _sharpCache = null;
    }
  }
  return _sharpCache;
}

function getJimpDefault() {
  try {
    return require('jimp');
  } catch {
    return null;
  }
}

function __resetSharpCacheForTests() {
  _sharpCache = undefined;
}

async function encodeImageToFormat(inputPath, outputPath, targetFormat, deps = {}) {
  if (
    typeof inputPath !== 'string' || !inputPath.trim() || hasControlChars(inputPath)
    || typeof outputPath !== 'string' || !outputPath.trim() || hasControlChars(outputPath)
  ) {
    throw new Error('Invalid path parameter');
  }
  if (isSymlinkPath(outputPath) || hasUnsafeParentDir(outputPath)) {
    throw new Error('Refusing to overwrite symlink output path');
  }
  if (hasUnsafeParentDir(inputPath)) {
    throw new Error('Refusing to read symlink or non-regular input file');
  }

  const t = String(targetFormat || '').toLowerCase();
  const safeDeps = deps && typeof deps === 'object' ? deps : {};
  const useAtomicTemp = !safeDeps.getSharp && !safeDeps.getJimp;

  let inStat = null;
  try {
    inStat = fs.lstatSync(inputPath);
  } catch (err) {
    if (!err || err.code !== 'ENOENT' || t === 'original' || useAtomicTemp) {
      throw err || new Error('Input file not found');
    }
  }
  if (inStat) {
    if (inStat.isSymbolicLink() || !inStat.isFile()) {
      throw new Error('Refusing to read symlink or non-regular input file');
    }
    if (inStat.size > MAX_IMAGE_FILE_BYTES) {
      throw new Error('Input image exceeds maximum allowed size');
    }
  }

  const outParentDir = path.dirname(outputPath);
  if (isSymlinkPath(outParentDir) || hasUnsafeParentDir(outputPath)) {
    throw new Error('Refusing symlink output directory');
  }
  fs.mkdirSync(outParentDir, { recursive: true });
  if (isSymlinkPath(outParentDir) || hasUnsafeParentDir(outputPath)) {
    throw new Error('Refusing symlink output directory');
  }

  const makeTmpPath = (extHint = '') => {
    const ext = extHint || path.extname(outputPath) || '.img';
    return `${outputPath}.part-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;
  };

  if (t === 'original') {
    if (!isSamePath(inputPath, outputPath)) {
      const tmp = makeTmpPath();
      try {
        fs.copyFileSync(inputPath, tmp);
        if (isSymlinkPath(outParentDir) || isSymlinkPath(outputPath) || hasUnsafeParentDir(outputPath)) {
          throw new Error('Refusing to overwrite symlink output path');
        }
        fs.renameSync(tmp, outputPath);
      } catch (err) {
        try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
        throw err;
      }
    }
    return;
  }

  const getSharp = safeDeps.getSharp ?? getSharpDefault;
  const getJimp = safeDeps.getJimp ?? getJimpDefault;

  const sharpFn = getSharp();
  if (sharpFn) {
    // Read to buffer first to prevent sharp from memory-mapping the file on Windows,
    // which locks the file and prevents it from being moved to the trash afterwards.
    let inputArg = inputPath;
    try {
      inputArg = await (safeDeps.readFile ?? fs.promises.readFile)(inputPath);
    } catch {
      inputArg = inputPath;
    }
    const instance = sharpFn(inputArg);
    const dest = useAtomicTemp ? makeTmpPath(TARGET_EXT[t] || '') : outputPath;
    try {
      if (t === 'png') {
        await instance.png().toFile(dest);
      } else if (t === 'jpg') {
        await instance.jpeg({ quality: 100 }).toFile(dest);
      } else if (t === 'webp') {
        await instance.webp({ lossless: true }).toFile(dest);
      } else {
        throw new Error(`Unsupported target format: ${targetFormat}`);
      }
      if (useAtomicTemp) {
        if (isSymlinkPath(outputPath) || hasUnsafeParentDir(outputPath)) {
          throw new Error('Refusing to overwrite symlink output path');
        }
        fs.renameSync(dest, outputPath);
      }
      return { engine: 'sharp' };
    } catch (err) {
      if (useAtomicTemp) {
        try { if (fs.existsSync(dest)) fs.unlinkSync(dest); } catch {}
      }
      throw err;
    }
  }

  if (t === 'webp') {
    throw new Error(
      'Converting to WebP requires the sharp module, which failed to load. Please reinstall the app to restore sharp support.'
    );
  }

  const Jimp = getJimp();
  if (!Jimp) {
    throw new Error('No image encoder available (sharp or jimp)');
  }

  const jimpImg = await Jimp.read(inputPath);
  const dest = useAtomicTemp ? makeTmpPath(TARGET_EXT[t] || '') : outputPath;
  try {
    if (t === 'jpg') {
      await jimpImg.quality(100).writeAsync(dest);
    } else if (t === 'png') {
      await jimpImg.writeAsync(dest);
    } else {
      throw new Error(`Unsupported target format: ${targetFormat}`);
    }
    if (useAtomicTemp) {
      if (isSymlinkPath(outputPath) || hasUnsafeParentDir(outputPath)) {
        throw new Error('Refusing to overwrite symlink output path');
      }
      fs.renameSync(dest, outputPath);
    }
    return { engine: 'jimp' };
  } catch (err) {
    if (useAtomicTemp) {
      try { if (fs.existsSync(dest)) fs.unlinkSync(dest); } catch {}
    }
    throw err;
  }
}

let convertCancelled = false;

function requestCancelConvertFolderImages() {
  convertCancelled = true;
}

function resetConvertFolderImagesCancel() {
  convertCancelled = false;
}

async function convertFolderImages(opts = {}) {
  resetConvertFolderImagesCancel();
  if (!opts || typeof opts !== 'object') {
    return {
      ok: false,
      error: 'Invalid parameters',
      converted: 0,
      skipped: 0,
      failed: 0,
      cancelled: false,
      errors: [],
      warnings: [],
    };
  }
  if (
    (opts.sourceDir !== undefined && opts.sourceDir !== null && (typeof opts.sourceDir !== 'string' || hasControlChars(opts.sourceDir)))
    || (opts.outputDir !== undefined && opts.outputDir !== null && (typeof opts.outputDir !== 'string' || hasControlChars(opts.outputDir)))
  ) {
    return {
      ok: false,
      error: 'Invalid path parameter',
      converted: 0,
      skipped: 0,
      failed: 0,
      cancelled: false,
      errors: [],
      warnings: [],
    };
  }
  const sourceFiles = Array.isArray(opts.sourceFiles) ? opts.sourceFiles : [];
  const validSourceFiles = sourceFiles.filter((f) => typeof f === 'string' && !hasControlChars(f) && f.trim());
  const isFilesMode = validSourceFiles.length > 0;
  const source_value = String(opts.sourceDir || '').trim();
  const output_value = String(opts.outputDir || '').trim();
  const sourceDir = source_value ? path.resolve(source_value) : '';
  const targetFormat = String(opts.targetFormat || 'png').toLowerCase();
  const sameAsSource = Boolean(opts.sameAsSource);
  const firstValidFile = validSourceFiles[0] || '';
  const outputDir = sameAsSource
    ? (sourceDir || (firstValidFile ? path.dirname(path.resolve(firstValidFile)) : ''))
    : output_value ? path.resolve(output_value) : '';
  const includeSubfolders = Boolean(opts.includeSubfolders);
  const moveOriginalsToTrash = Boolean(opts.moveOriginalsToTrash);
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const trashItem = opts.trashItem;
  const encode = opts.encodeImageToFormat || encodeImageToFormat;

  if (!sameAsSource && !outputDir) {
    return {
      ok: false,
      error: 'Missing output directory',
      converted: 0,
      skipped: 0,
      failed: 0,
      cancelled: false,
      errors: [],
      warnings: [],
    };
  }
  if (!sameAsSource && outputDir && (isSymlinkPath(outputDir) || hasUnsafeParentDir(outputDir))) {
    return {
      ok: false,
      error: 'Refusing symlink output directory',
      converted: 0,
      skipped: 0,
      failed: 0,
      cancelled: false,
      errors: [],
      warnings: [],
    };
  }

  const scan = await scanImageFolder({ sourceDir, sourceFiles, includeSubfolders, targetFormat });
  if (!scan.ok) {
    return {
      ok: false,
      error: scan.error,
      converted: 0,
      skipped: 0,
      failed: 0,
      cancelled: false,
      errors: [],
      warnings: [],
    };
  }

  const queue = scan.images;
  const total = queue.length;
  let converted = 0;
  let failed = 0;
  const errors = [];
  const warnings = [];
  let cancelled = false;

  for (let i = 0; i < queue.length; i++) {
    if (convertCancelled) {
      cancelled = true;
      break;
    }
    const item = queue[i];
    onProgress({ done: i, total, currentRelativePath: item.relativePath, errors: [...errors] });
    try {
      const outPath = buildOutputPath({
        sourceDir,
        absolutePath: item.absolutePath,
        sameAsSource,
        outputDir,
        targetFormat,
      });
      if (isSamePath(outPath, item.absolutePath)) {
        continue;
      }
      await encode(item.absolutePath, outPath, targetFormat);
      converted += 1;
      if (moveOriginalsToTrash && typeof trashItem === 'function') {
        try {
          await trashItem(item.absolutePath);
        } catch (e) {
          warnings.push({ relativePath: item.relativePath, error: String(e?.message || e) });
        }
      }
    } catch (e) {
      failed += 1;
      errors.push({ relativePath: item.relativePath, error: String(e?.message || e) });
    }
  }

  onProgress({
    done: cancelled ? converted + failed : total,
    total,
    currentRelativePath: '',
    errors: [...errors],
  });

  return {
    ok: failed === 0 && !cancelled,
    converted,
    skipped: scan.skipped.length,
    failed,
    cancelled,
    errors,
    warnings,
  };
}

module.exports = {
  IMAGE_EXTS,
  TARGET_EXT,
  IMAGE_GLOB,
  IMAGE_GLOB_REC,
  isImageExt,
  matchesTargetFormat,
  buildOutputPath,
  normalizeExt,
  scanImageFolder,
  encodeImageToFormat,
  __resetSharpCacheForTests,
  convertFolderImages,
  requestCancelConvertFolderImages,
  resetConvertFolderImagesCancel,
};
