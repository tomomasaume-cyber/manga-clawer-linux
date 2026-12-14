'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const archiver = require('archiver');
const { extractImagesFromBook } = require('./extractors');
const { buildEpubFromImages } = require('../epub/exportEpubCore');
const { buildMobiFromImages } = require('../mobi/exportMobiCore');
const { generatePdf } = require('../pdfGenerator');
const { formatFolderName } = require('../../shared/mangaUtils');

const MAX_BATCH_ITEMS = 1_000;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_IMAGE_FILE_BYTES = 100 * 1024 * 1024;
const SAFE_EXT_RE = /^\.[a-z0-9]{1,8}$/i;
const DARWIN_SYSTEM_SYMLINK_PARENTS = new Set(['/var', '/tmp', '/etc']);

function isSafePathString(p) {
  return typeof p === 'string' && !CONTROL_CHAR_RE.test(p) && p.trim().length > 0;
}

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

function assertSafeImageFileSync(filePath) {
  if (!isSafePathString(filePath)) {
    throw new Error('Đường dẫn ảnh không hợp lệ');
  }
  if (hasUnsafeParentDir(filePath)) {
    throw new Error('Từ chối đọc ảnh qua thư mục symlink');
  }
  const st = fs.lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('Từ chối đọc ảnh symlink hoặc không phải tệp');
  }
  if (st.size > MAX_IMAGE_FILE_BYTES) {
    throw new Error('Ảnh vượt quá giới hạn dung lượng');
  }
}

function sanitizeImageExt(rawNameOrPath) {
  const ext = path.extname(String(rawNameOrPath || '')).toLowerCase();
  return SAFE_EXT_RE.test(ext) ? ext : '.jpg';
}

function ensureSafeDirSync(dirPath, errMsg = 'Thư mục đầu ra không được là symlink') {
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

function buildCbzArchive(images, outputPath, opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const onProgress = typeof safeOpts.onProgress === 'function' ? safeOpts.onProgress : () => {};
  const signal = safeOpts.signal;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Đã hủy đóng gói CBZ'));
    if (!Array.isArray(images)) return reject(new Error('Danh sách ảnh không hợp lệ'));
    if (!isSafePathString(outputPath)) return reject(new Error('Đường dẫn đầu ra không hợp lệ'));

    const cleanOutputPath = outputPath.trim();
    if (isSymlinkSync(cleanOutputPath) || hasUnsafeParentDir(cleanOutputPath)) {
      return reject(new Error('Từ chối ghi đè tệp đích symlink'));
    }
    const outDir = path.dirname(cleanOutputPath);
    try {
      ensureSafeDirSync(outDir, 'Thư mục đầu ra không được là symlink');
    } catch (dirErr) {
      return reject(dirErr);
    }

    const tmpOutPath = `${cleanOutputPath}.part-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    const output = fs.createWriteStream(tmpOutPath, { flags: 'wx', mode: 0o600 });
    const archive = archiver('zip', { zlib: { level: 6 } });
    let settled = false;

    const cleanupTmp = () => {
      try {
        if (fs.existsSync(tmpOutPath)) fs.unlinkSync(tmpOutPath);
      } catch {
        /* ignore temp cleanup errors */
      }
    };

    const onAbort = () => fail(new Error('Đã hủy đóng gói CBZ'));
    const cleanupAbort = () => {
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      try {
        archive.abort();
      } catch {
        /* ignore */
      }
      output.destroy();
      cleanupTmp();
      reject(err);
    };

    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    output.on('error', fail);
    archive.on('error', fail);
    output.on('close', () => {
      if (settled) return;
      if (signal?.aborted) {
        return fail(new Error('Đã hủy đóng gói CBZ'));
      }
      try {
        if (isSymlinkSync(cleanOutputPath) || hasUnsafeParentDir(cleanOutputPath)) {
          return fail(new Error('Từ chối ghi đè tệp đích symlink'));
        }
        fs.renameSync(tmpOutPath, cleanOutputPath);
        settled = true;
        cleanupAbort();
        resolve({ ok: true, outputPath: cleanOutputPath });
      } catch (renameErr) {
        fail(renameErr);
      }
    });

    archive.on('progress', (prog) => {
      if (settled) return;
      const { entries } = prog;
      onProgress({
        message: `Đang nén CBZ (${entries.processed}/${entries.total})`,
        processed: entries.processed,
        total: entries.total,
      });
    });

    try {
      archive.pipe(output);

      for (let idx = 0; idx < images.length; idx += 1) {
        if (settled || signal?.aborted) {
          fail(new Error('Đã hủy đóng gói CBZ'));
          return;
        }
        const img = images[idx];
        if (!img || !isSafePathString(img.path)) continue;
        const cleanImgPath = img.path.trim();
        assertSafeImageFileSync(cleanImgPath);
        const ext = sanitizeImageExt(img.name || cleanImgPath);
        const entryName = `${String(idx + 1).padStart(4, '0')}${ext}`;
        archive.file(cleanImgPath, { name: entryName });
      }

      archive.finalize();
    } catch (syncErr) {
      fail(syncErr);
    }
  });
}

/**
 * Trích xuất ảnh ra một thư mục đích.
 */
async function copyImagesToFolder(images, outputDir, opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const onProgress = typeof safeOpts.onProgress === 'function' ? safeOpts.onProgress : () => {};
  const signal = safeOpts.signal;
  if (!Array.isArray(images)) {
    throw new Error('Danh sách ảnh không hợp lệ');
  }
  if (!isSafePathString(outputDir)) {
    throw new Error('Thư mục đầu ra không hợp lệ');
  }
  const cleanOutputDir = outputDir.trim();
  ensureSafeDirSync(cleanOutputDir, 'Thư mục đầu ra không được là symlink');

  const total = images.length;
  for (let i = 0; i < total; i += 1) {
    if (signal?.aborted) throw new Error('Đã hủy trích xuất ảnh');
    const img = images[i];
    if (!img || !isSafePathString(img.path)) continue;
    const cleanImgPath = img.path.trim();
    assertSafeImageFileSync(cleanImgPath);
    const ext = sanitizeImageExt(img.name || cleanImgPath);
    const destName = `${String(i + 1).padStart(4, '0')}${ext}`;
    const destFile = path.join(cleanOutputDir, destName);
    if (isSymlinkSync(destFile) || hasUnsafeParentDir(destFile)) {
      throw new Error('Từ chối ghi đè tệp đích symlink');
    }

    fs.copyFileSync(cleanImgPath, destFile);
    onProgress({
      message: `Đang lưu ảnh (${i + 1}/${total})`,
      done: i + 1,
      total,
    });
  }

  return { ok: true, outputPath: cleanOutputDir };
}

function computeExpectedOutputPath(resolvedInput, format, outputDir) {
  const title = path.basename(resolvedInput, path.extname(resolvedInput));
  const safeTitle = formatFolderName(title || 'book', 150) || 'book';
  if (format === 'folder' || format === 'images') {
    return path.join(outputDir, safeTitle);
  }
  return path.join(outputDir, `${safeTitle}.${format}`);
}

function isSameFilesystemPath(a, b) {
  const pa = path.resolve(a);
  const pb = path.resolve(b);
  if (process.platform === 'win32' || process.platform === 'darwin') {
    return pa.toLowerCase() === pb.toLowerCase();
  }
  return pa === pb;
}

async function writeFileWithAtomicSamePathGuard(outPath, resolvedInput, writeFn) {
  if (!isSafePathString(outPath)) {
    throw new Error('Đường dẫn đầu ra không hợp lệ');
  }
  const cleanOutPath = outPath.trim();
  if (isSymlinkSync(cleanOutPath) || hasUnsafeParentDir(cleanOutPath)) {
    throw new Error('Từ chối ghi đè tệp đích symlink');
  }
  if (!isSameFilesystemPath(cleanOutPath, resolvedInput)) {
    return await writeFn(cleanOutPath);
  }

  const ext = path.extname(cleanOutPath);
  const stem = ext ? cleanOutPath.slice(0, -ext.length) : cleanOutPath;
  const tmpOutPath = `${stem}.converting-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;

  try {
    const res = await writeFn(tmpOutPath);
    if (res && res.ok !== false && fs.existsSync(tmpOutPath)) {
      if (isSymlinkSync(cleanOutPath) || hasUnsafeParentDir(cleanOutPath)) {
        throw new Error('Từ chối ghi đè tệp đích symlink');
      }
      try {
        fs.renameSync(tmpOutPath, cleanOutPath);
      } catch {
        if (isSymlinkSync(cleanOutPath) || hasUnsafeParentDir(cleanOutPath)) {
          throw new Error('Từ chối ghi đè tệp đích symlink');
        }
        fs.copyFileSync(tmpOutPath, cleanOutPath);
        fs.rmSync(tmpOutPath, { force: true });
      }
      return { ...res, outputPath: cleanOutPath };
    }
    return res;
  } finally {
    try {
      if (fs.existsSync(tmpOutPath)) {
        fs.rmSync(tmpOutPath, { force: true });
      }
    } catch {
      // ignore cleanup failure
    }
  }
}

function resolveItemOutputDir(inputPath, outputDir, inPlace, targetFormat) {
  if (!inPlace || !isSafePathString(inputPath)) {
    return isSafePathString(outputDir) ? outputDir.trim() : (typeof outputDir === 'string' ? outputDir : '');
  }
  const resolved = path.resolve(inputPath.trim());
  try {
    const st = fs.lstatSync(resolved);
    if (!st.isSymbolicLink() && st.isDirectory()) {
      const fmt = String(targetFormat || '').toLowerCase();
      if (fmt === 'folder' || fmt === 'images') {
        return path.dirname(resolved);
      }
      return resolved;
    }
  } catch {
    // ignore stat errors
  }
  return path.dirname(resolved);
}

/**
 * Chuyển đổi một tệp sách sang định dạng mong muốn.
 * @param {object} params
 * @param {string} params.inputPath
 * @param {'cbz'|'pdf'|'epub'|'mobi'|'folder'} params.targetFormat
 * @param {string} params.outputDir
 * @param {object} [params.options]
 * @param {function} [params.onProgress]
 * @param {AbortSignal} [params.signal]
 */
async function convertSingleBook(params) {
  if (!params || typeof params !== 'object') {
    return { ok: false, error: 'Tham số chuyển đổi không hợp lệ.' };
  }
  const {
    inputPath,
    targetFormat,
    outputDir: rawOutputDir,
    options: rawOptions = {},
    onProgress: rawOnProgress = () => {},
    signal,
  } = params;
  const options = rawOptions && typeof rawOptions === 'object' ? rawOptions : {};
  const onProgress = typeof rawOnProgress === 'function' ? rawOnProgress : () => {};
  let outputDir = rawOutputDir;
  if (!isSafePathString(inputPath)) {
    return { ok: false, error: 'Tệp nguồn không tồn tại.' };
  }
  const resolvedInput = path.resolve(inputPath.trim());
  let inputStat = null;
  try {
    inputStat = fs.lstatSync(resolvedInput);
  } catch {
    inputStat = null;
  }
  if (!inputStat) {
    return { ok: false, error: 'Tệp nguồn không tồn tại.' };
  }
  if (hasUnsafeParentDir(resolvedInput) || inputStat.isSymbolicLink() || (!inputStat.isFile() && !inputStat.isDirectory())) {
    return { ok: false, error: 'Tệp nguồn không hợp lệ (symlink).' };
  }
  if (!isSafePathString(rawOutputDir)) {
    return { ok: false, error: 'Thư mục đầu ra không hợp lệ.' };
  }
  const cleanOutputDir = rawOutputDir.trim();
  if (isSymlinkSync(cleanOutputDir) || hasUnsafeParentDir(cleanOutputDir)) {
    return { ok: false, error: 'Thư mục đầu ra không được là symlink.' };
  }

  const format = String(targetFormat || '').toLowerCase();
  const validFormats = ['cbz', 'zip', 'pdf', 'epub', 'mobi', 'folder', 'images'];
  if (!validFormats.includes(format)) {
    return { ok: false, error: `Định dạng đầu ra không hợp lệ: ${targetFormat}` };
  }

  if (options.skipExisting) {
    const expectedOut = computeExpectedOutputPath(resolvedInput, format, cleanOutputDir);
    let alreadyExists = false;
    try {
      const st = fs.lstatSync(expectedOut);
      alreadyExists = !st.isSymbolicLink() && (
        format === 'folder' || format === 'images'
          ? st.isDirectory() && fs.readdirSync(expectedOut).length > 0
          : st.isFile()
      );
    } catch {
      alreadyExists = false;
    }
    if (alreadyExists) {
      onProgress({ message: 'Bỏ qua (tệp đích đã tồn tại)', percent: 100 });
      return { ok: true, skipped: true, outputPath: expectedOut };
    }
  }

  try {
    ensureSafeDirSync(cleanOutputDir, 'Thư mục đầu ra không được là symlink.');
  } catch (dirErr) {
    return { ok: false, error: dirErr.message };
  }

  outputDir = cleanOutputDir;

  const tempExtractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'convert-extract-'));
  let rotateTempDir = null;

  try {
    onProgress({ message: `Đang đọc nội dung sách: ${path.basename(resolvedInput)}`, percent: 10 });
    const extractResult = await extractImagesFromBook(resolvedInput, tempExtractDir, {
      onProgress,
      signal,
    });

    if (!extractResult.ok) return extractResult;

    const { images, title } = extractResult;
    const safeTitle = formatFolderName(title || 'book', 150) || 'book';

    let imagesToUse = images;

    if (options.rotateDoublePage) {
      const { processRotateDoublePage } = require('../image/rotateDoublePage');
      const rotRes = await processRotateDoublePage(
        images.map((img) => ({ path: img.path, full: img.path, name: img.name })),
        true,
        1.2,
        (p) => onProgress({ message: `Đang xoay trang đôi (${p.done}/${p.total})...` })
      );
      if (rotRes.tempDir) {
        rotateTempDir = rotRes.tempDir;
        imagesToUse = rotRes.processedItems.map((item) => ({ ...item, path: item.path || item.full }));
      }
    }

    if (signal?.aborted) throw new Error('Đã hủy chuyển đổi');

    // 1. Chuyển sang CBZ / ZIP
    if (format === 'cbz' || format === 'zip') {
      const outPath = path.join(outputDir, `${safeTitle}.${format}`);
      onProgress({ message: `Đang đóng gói file ${format.toUpperCase()}...`, percent: 60 });
      return await writeFileWithAtomicSamePathGuard(outPath, resolvedInput, (targetPath) =>
        buildCbzArchive(imagesToUse, targetPath, { onProgress, signal })
      );
    }

    // 2. Chuyển sang EPUB
    if (format === 'epub') {
      const outPath = path.join(outputDir, `${safeTitle}.epub`);
      onProgress({ message: 'Đang tạo file EPUB...', percent: 60 });
      return await writeFileWithAtomicSamePathGuard(outPath, resolvedInput, (targetPath) =>
        buildEpubFromImages({
          images: imagesToUse,
          outputPath: targetPath,
          metadata: { title },
          onProgress,
          signal,
        })
      );
    }

    // 3. Chuyển sang MOBI
    if (format === 'mobi') {
      const outPath = path.join(outputDir, `${safeTitle}.mobi`);
      onProgress({ message: 'Đang tạo file MOBI...', percent: 60 });
      return await writeFileWithAtomicSamePathGuard(outPath, resolvedInput, (targetPath) =>
        buildMobiFromImages({
          images: imagesToUse,
          outputPath: targetPath,
          metadata: { title },
          compilerOpts: options.compilerOpts || {},
          onProgress,
          signal,
        })
      );
    }

    // 4. Chuyển sang PDF
    if (format === 'pdf') {
      const outPath = path.join(outputDir, `${safeTitle}.pdf`);
      onProgress({ message: 'Đang tạo file PDF...', percent: 0 });
      return await writeFileWithAtomicSamePathGuard(outPath, resolvedInput, async (targetPath) => {
        await generatePdf({
          images: imagesToUse.map((img) => ({ path: img.path, title: img.name || title })),
          outputPath: targetPath,
          metadata: { title },
          onProgress: (p) => {
            const done = p.done || 0;
            const tot = p.total || imagesToUse.length;
            const label = p.label ? `: ${p.label}` : '';
            const percent = tot > 0 ? Math.round((done / tot) * 100) : 0;
            onProgress({
              message: `Đang tạo trang PDF (${done}/${tot})${label}`,
              done,
              total: tot,
              index: done,
              percent,
            });
          },
        });
        return { ok: true, outputPath: targetPath };
      });
    }

    // 5. Trích xuất ra Thư mục ảnh
    if (format === 'folder' || format === 'images') {
      const targetFolder = path.join(outputDir, safeTitle);
      if (isSameFilesystemPath(targetFolder, resolvedInput)) {
        return { ok: false, error: 'Thư mục đầu ra trùng với thư mục nguồn.' };
      }
      if (isSymlinkSync(targetFolder)) {
        return { ok: false, error: 'Thư mục đầu ra không được là symlink.' };
      }
      onProgress({ message: 'Đang xuất các file ảnh...', percent: 60 });
      return await copyImagesToFolder(imagesToUse, targetFolder, { onProgress, signal });
    }

    return { ok: false, error: 'Định dạng không được hỗ trợ.' };
  } finally {
    if (rotateTempDir) {
      try {
        fs.rmSync(rotateTempDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    try {
      fs.rmSync(tempExtractDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

/**
 * Chuyển đổi hàng loạt file sang định dạng mong muốn.
 */
async function batchConvertBooks(params) {
  if (!params || typeof params !== 'object') {
    return [];
  }
  const {
    inputPaths: rawInputPaths = [],
    targetFormat,
    outputDir,
    inPlace = false,
    options = {},
    onItemProgress: rawOnItemProgress = () => {},
    signal,
  } = params;
  const onItemProgress = typeof rawOnItemProgress === 'function' ? rawOnItemProgress : () => {};
  const inputPaths = Array.isArray(rawInputPaths) ? rawInputPaths : [];
  if (inputPaths.length > MAX_BATCH_ITEMS) {
    return [
      {
        input: null,
        ok: false,
        error: `Vượt quá giới hạn tối đa ${MAX_BATCH_ITEMS} mục mỗi lần chuyển đổi hàng loạt`,
      },
    ];
  }
  const results = [];
  const total = inputPaths.length;

  for (let i = 0; i < total; i += 1) {
    if (signal?.aborted) {
      results.push({
        input: inputPaths[i],
        ok: false,
        error: 'Đã hủy chuyển đổi hàng loạt',
      });
      continue;
    }

    const inputPath = inputPaths[i];
    const displayName = typeof inputPath === 'string' ? path.basename(inputPath) : String(inputPath || '');
    onItemProgress({
      index: i + 1,
      total,
      item: inputPath,
      message: `Đang xử lý (${i + 1}/${total}): ${displayName}`,
    });

    try {
      const itemOutputDir = resolveItemOutputDir(inputPath, outputDir, Boolean(inPlace), targetFormat);
      const res = await convertSingleBook({
        inputPath,
        targetFormat,
        outputDir: itemOutputDir,
        options,
        onProgress: (p) => {
          if (total === 1 && (p.done !== undefined || p.processed !== undefined) && p.total) {
            const currentDone = p.done !== undefined ? p.done : p.processed;
            const percent = p.percent != null ? p.percent : Math.round((currentDone / p.total) * 100);
            onItemProgress({
              ...p,
              index: currentDone,
              total: p.total,
              item: inputPath,
              message: p.message || `Đang xử lý (${currentDone}/${p.total})`,
              percent,
            });
          } else if (total === 1) {
            onItemProgress({
              ...p,
              index: 1,
              total: 1,
              item: inputPath,
              message: p.message || `Đang xử lý: ${displayName}`,
            });
          } else {
            const subMsg = p.message ? ` - ${p.message}` : '';
            onItemProgress({
              ...p,
              index: i + 1,
              total,
              item: inputPath,
              message: `Đang xử lý (${i + 1}/${total}): ${displayName}${subMsg}`,
              batchIndex: i + 1,
              batchTotal: total,
            });
          }
        },
        signal,
      });
      results.push({ input: inputPath, ...res });
    } catch (err) {
      results.push({
        input: inputPath,
        ok: false,
        error: String(err?.message || err),
      });
    }
  }

  return results;
}

module.exports = {
  convertSingleBook,
  batchConvertBooks,
  MAX_BATCH_ITEMS,
};
