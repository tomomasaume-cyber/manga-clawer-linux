'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { buildEpubFromImages, exportEpubCore } = require('../epub/exportEpubCore');
const { detectKindleCompiler } = require('../tools/kindleGenManager');

const MAX_COMPILER_LOG_CHARS = 32_768;
const COMPILER_TIMEOUT_MS = 10 * 60 * 1000;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_EPUB_INPUT_BYTES = 2 * 1024 * 1024 * 1024;
const DARWIN_SYSTEM_SYMLINK_PARENTS = new Set(['/var', '/tmp', '/etc']);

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

function hasUnsafeParentDir(targetPath) {
  let cur = path.dirname(path.resolve(targetPath));
  while (true) {
    if (!(process.platform === 'darwin' && DARWIN_SYSTEM_SYMLINK_PARENTS.has(cur))) {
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

function appendBounded(buf, chunk) {
  const next = buf + String(chunk || '');
  return next.length > MAX_COMPILER_LOG_CHARS ? next.slice(-MAX_COMPILER_LOG_CHARS) : next;
}

function makeTempMobiPath(mobiPath) {
  const dir = path.dirname(mobiPath);
  const stem = path.basename(mobiPath, '.mobi') || 'book';
  return path.join(dir, `.${stem}.part-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.mobi`);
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

/**
 * Compile file EPUB sang MOBI thông qua KindleGen hoặc Calibre ebook-convert.
 */
function runCompiler(compilerInfo, epubPath, mobiPath, opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const onProgress = typeof safeOpts.onProgress === 'function' ? safeOpts.onProgress : () => {};
  const { signal } = safeOpts;
  const timeoutMs = Number.isFinite(safeOpts.timeoutMs) && safeOpts.timeoutMs > 0
    ? safeOpts.timeoutMs
    : COMPILER_TIMEOUT_MS;

  if (!compilerInfo || typeof compilerInfo.path !== 'string' || hasControlChars(compilerInfo.path) || !compilerInfo.path.trim()) {
    return Promise.reject(new Error('Invalid compilerInfo'));
  }
  if (
    typeof epubPath !== 'string' ||
    hasControlChars(epubPath) ||
    !epubPath.trim() ||
    typeof mobiPath !== 'string' ||
    hasControlChars(mobiPath) ||
    !mobiPath.trim()
  ) {
    return Promise.reject(new Error('Invalid epubPath or mobiPath'));
  }
  const cleanCompilerPath = compilerInfo.path.trim();
  const cleanEpubPath = epubPath.trim();
  const cleanMobiPath = mobiPath.trim();
  let epubStat = null;
  try {
    epubStat = fs.lstatSync(cleanEpubPath);
  } catch {
    epubStat = null;
  }
  if (
    !epubStat ||
    epubStat.isSymbolicLink() ||
    !epubStat.isFile() ||
    epubStat.size > MAX_EPUB_INPUT_BYTES ||
    hasUnsafeParentDir(cleanEpubPath)
  ) {
    return Promise.reject(new Error('Invalid epubPath'));
  }
  if (isSymlinkSync(cleanMobiPath) || hasUnsafeParentDir(cleanMobiPath)) {
    return Promise.reject(new Error('Từ chối ghi đè tệp đích symlink'));
  }

  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Đã hủy tiến trình'));

    const isKindlegen = compilerInfo.type === 'kindlegen';
    const mobiDir = path.dirname(cleanMobiPath);
    try {
      ensureSafeDirSync(mobiDir, 'Thư mục đầu ra không được là symlink');
    } catch (dirErr) {
      return reject(new Error(
        dirErr.code ? `Không thể tạo thư mục đầu ra: ${dirErr.message}` : dirErr.message
      ));
    }

    const tmpMobiPath = makeTempMobiPath(cleanMobiPath);
    let child = null;
    let compileDir = null;
    let settled = false;
    let watchdogTimer = null;

    const cleanupTmpMobi = () => {
      try {
        if (fs.existsSync(tmpMobiPath)) fs.unlinkSync(tmpMobiPath);
      } catch {
        /* ignore */
      }
    };

    const cleanupCompileDir = () => {
      try {
        if (compileDir && compileDir !== os.tmpdir()) {
          fs.rmSync(compileDir, { recursive: true, force: true });
        }
      } catch {
        /* ignore */
      }
    };

    const clearWatchdog = () => {
      if (watchdogTimer) {
        clearTimeout(watchdogTimer);
        watchdogTimer = null;
      }
    };

    const onAbort = () => {
      if (child) {
        try { child.kill(); } catch { /* ignore */ }
      }
      fail(new Error('Đã hủy tiến trình biên dịch MOBI'));
    };

    const cleanupAbort = () => {
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearWatchdog();
      cleanupAbort();
      cleanupTmpMobi();
      cleanupCompileDir();
      reject(err);
    };

    const succeed = () => {
      if (settled) return;
      settled = true;
      clearWatchdog();
      cleanupAbort();
      cleanupCompileDir();
      resolve({ ok: true, outputPath: cleanMobiPath });
    };

    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    watchdogTimer = setTimeout(() => {
      if (child) {
        try { child.kill(); } catch { /* ignore */ }
      }
      fail(new Error('Biên dịch MOBI hết thời gian chờ'));
    }, timeoutMs);
    watchdogTimer.unref?.();

    if (isKindlegen) {
      // Để phòng ngừa lỗi Unicode path, khoảng trắng, và spawn UNKNOWN trên ổ đĩa ngoài Windows,
      // sao chép file EPUB vào một thư mục tạm thời chuẩn ASCII và chạy KindleGen tại đó.
      try {
        compileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kg-build-'));
      } catch {
        compileDir = os.tmpdir();
      }

      const safeEpubName = 'book.epub';
      const safeMobiName = 'book.mobi';
      const safeEpubPath = path.join(compileDir, safeEpubName);
      const safeMobiPath = path.join(compileDir, safeMobiName);

      try {
        fs.copyFileSync(cleanEpubPath, safeEpubPath);
      } catch (err) {
        return fail(new Error(`Không thể chuẩn bị file EPUB tạm: ${err.message}`));
      }

      child = spawn(cleanCompilerPath, [safeEpubName, '-o', safeMobiName], {
        cwd: compileDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      let stdout = '';
      let stderr = '';

      child.stdout.on('data', (d) => {
        const text = d.toString();
        stdout = appendBounded(stdout, text);
        onProgress({ message: text.trim().slice(-100) });
      });

      child.stderr.on('data', (d) => {
        stderr = appendBounded(stderr, d.toString());
      });

      child.on('close', (code) => {
        if (settled) return;
        // KindleGen: 0 = OK, 1 = OK with warnings, 2 = Error
        if (code === 0 || code === 1) {
          let producedMobi = safeMobiPath;
          if (!fs.existsSync(producedMobi)) {
            const entries = fs.readdirSync(compileDir);
            const found = entries.find((e) => e.toLowerCase().endsWith('.mobi'));
            if (found) producedMobi = path.join(compileDir, found);
          }

          if (fs.existsSync(producedMobi)) {
            try {
              fs.copyFileSync(producedMobi, tmpMobiPath);
              if (isSymlinkSync(cleanMobiPath)) {
                return fail(new Error('Từ chối ghi đè tệp đích symlink'));
              }
              fs.renameSync(tmpMobiPath, cleanMobiPath);
              return succeed();
            } catch (promoErr) {
              return fail(promoErr);
            }
          }
        }
        return fail(new Error(`KindleGen thất bại (mã thoát ${code}): ${stderr || stdout.slice(-300)}`));
      });

      child.on('error', (err) => {
        const msg = err.message || String(err);
        if (err.code === 'EBADARCH' || msg.includes('-86')) {
          return fail(
            new Error(
              `Không thể khởi chạy KindleGen (lỗi EBADARCH / -86: Kiến trúc CPU không tương thích). Trên macOS 10.15+ và chip Apple Silicon, Amazon KindleGen 32-bit cũ không thể hoạt động. Vui lòng cài đặt Calibre (ebook-convert 64-bit) để biên dịch MOBI.`
            )
          );
        }
        if (err.code === 'UNKNOWN' || msg.includes('UNKNOWN')) {
          return fail(
            new Error(
              `Không thể khởi chạy công cụ KindleGen (${msg}). File thực thi có thể bị hỏng, thiếu quyền hoặc bị chương trình diệt virus chặn. Vui lòng kiểm tra lại file biên dịch.`
            )
          );
        }
        fail(err);
      });
    } else {
      // ebook-convert input.epub tmp.mobi --no-inline-toc --prefer-metadata-cover --mobi-file-type both
      child = spawn(
        cleanCompilerPath,
        [cleanEpubPath, tmpMobiPath, '--no-inline-toc', '--prefer-metadata-cover', '--mobi-file-type', 'both'],
        {
          cwd: mobiDir,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        }
      );

      let stdout = '';
      let stderr = '';

      child.stdout.on('data', (d) => {
        const text = d.toString();
        stdout = appendBounded(stdout, text);
        onProgress({ message: text.trim().slice(-100) });
      });

      child.stderr.on('data', (d) => {
        stderr = appendBounded(stderr, d.toString());
      });

      child.on('close', (code) => {
        if (settled) return;
        if (code === 0 && fs.existsSync(tmpMobiPath)) {
          try {
            if (isSymlinkSync(cleanMobiPath)) {
              return fail(new Error('Từ chối ghi đè tệp đích symlink'));
            }
            fs.renameSync(tmpMobiPath, cleanMobiPath);
            return succeed();
          } catch (renameErr) {
            return fail(renameErr);
          }
        }
        return fail(new Error(`Calibre ebook-convert thất bại (mã thoát ${code}): ${stderr || stdout.slice(-300)}`));
      });

      child.on('error', (err) => {
        const msg = err.message || String(err);
        if (err.code === 'UNKNOWN' || msg.includes('UNKNOWN')) {
          return fail(new Error(`Không thể khởi chạy Calibre (${msg}). Vui lòng kiểm tra lại quyền thực thi.`));
        }
        fail(err);
      });
    }
  });
}

/**
 * Đóng gói danh sách ảnh thành 1 file MOBI.
 */
async function buildMobiFromImages(params) {
  if (!params || typeof params !== 'object') {
    return { ok: false, error: 'Tham số xuất MOBI không hợp lệ.' };
  }
  const {
    images,
    outputPath: rawOutputPath,
    metadata = {},
    compilerOpts = {},
    onProgress,
    signal,
  } = params;
  const reportProgress = typeof onProgress === 'function' ? onProgress : () => {};
  if (typeof rawOutputPath !== 'string' || hasControlChars(rawOutputPath) || !rawOutputPath.trim()) {
    return { ok: false, error: 'Thiếu đường dẫn file đầu ra.' };
  }
  const outputPath = rawOutputPath.trim();
  if (!Array.isArray(images) || images.length === 0) {
    return { ok: false, error: 'Không có ảnh để đóng gói MOBI.' };
  }
  const outDir = path.dirname(outputPath);
  if (isSymlinkSync(outputPath) || hasUnsafeParentDir(outputPath)) {
    return { ok: false, error: 'Đường dẫn file đầu ra không được là symlink.' };
  }
  if (isSymlinkSync(outDir)) {
    return { ok: false, error: 'Thư mục đầu ra không được là symlink.' };
  }
  const { repairKindleCompilerIfZip } = require('../tools/kindleGenManager');
  await repairKindleCompilerIfZip();

  const compiler = detectKindleCompiler(compilerOpts);
  if (!compiler.available) {
    return {
      ok: false,
      error: 'Không tìm thấy công cụ KindleGen hoặc Calibre để xuất định dạng MOBI. Vui lòng tải KindleGen trong phần cài đặt.',
    };
  }

  try {
    ensureSafeDirSync(outDir, 'Thư mục đầu ra không được là symlink.');
  } catch (dirErr) {
    return { ok: false, error: dirErr.message };
  }

  const safeStem = path.basename(outputPath, '.mobi').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || 'book';
  const tempEpub = path.join(
    os.tmpdir(),
    `temp_${Date.now()}_${crypto.randomBytes(6).toString('hex')}_${safeStem}.epub`
  );

  try {
    reportProgress({ message: 'Đang tạo cấu trúc sách điện tử...', percent: 20 });
    await buildEpubFromImages({
      images,
      outputPath: tempEpub,
      metadata,
      onProgress: (p) => reportProgress({ ...p, percent: Math.round(p.percent * 0.5) }),
      signal,
    });

    reportProgress({ message: 'Đang biên dịch sang định dạng MOBI...', percent: 60 });
    await runCompiler(compiler, tempEpub, outputPath, { onProgress: reportProgress, signal });

    reportProgress({ message: `Hoàn tất tạo file MOBI: ${path.basename(outputPath)}`, percent: 100 });
    return { ok: true, outputPath };
  } finally {
    try {
      if (fs.existsSync(tempEpub)) fs.unlinkSync(tempEpub);
    } catch {
      // ignore
    }
  }
}

/**
 * Xuất danh sách ảnh hoặc chapter sang MOBI.
 */
async function exportMobiCore(params) {
  if (!params || typeof params !== 'object') {
    return { ok: false, error: 'Tham số xuất MOBI không hợp lệ.' };
  }
  const {
    images = [],
    mangaTitle = 'Manga',
    outputDir: rawOutputDir,
    packMode = 'singleVolume',
    maxMbPerFile = 200,
    metadata = {},
    compilerOpts = {},
    onProgress,
    signal,
  } = params;
  const reportProgress = typeof onProgress === 'function' ? onProgress : () => {};
  if (typeof rawOutputDir !== 'string' || hasControlChars(rawOutputDir) || !rawOutputDir.trim()) {
    return { ok: false, error: 'Chưa chỉ định thư mục xuất file MOBI.' };
  }
  const outputDir = rawOutputDir.trim();
  try {
    ensureSafeDirSync(outputDir, 'Thư mục xuất file MOBI không được là symlink.');
  } catch (dirErr) {
    return { ok: false, error: dirErr.message };
  }

  const { repairKindleCompilerIfZip } = require('../tools/kindleGenManager');
  await repairKindleCompilerIfZip();

  const compiler = detectKindleCompiler(compilerOpts);
  if (!compiler.available) {
    return {
      ok: false,
      error: 'Không tìm thấy công cụ KindleGen hoặc Calibre để xuất định dạng MOBI.',
    };
  }

  // Tận dụng exportEpubCore để chia volume/sizeSplit thành các file epub trung gian
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mobi-batch-'));
  try {
    const epubResult = await exportEpubCore({
      images,
      mangaTitle,
      outputDir: tempDir,
      packMode,
      maxMbPerFile,
      metadata,
      onProgress: (p) => reportProgress({ ...p, message: 'Đang tạo cấu trúc truyện...' }),
      signal,
    });

    if (!epubResult.ok) return epubResult;

    const outputFiles = [];
    const total = epubResult.outputFiles.length;

    for (let i = 0; i < total; i += 1) {
      if (signal?.aborted) throw new Error('Đã hủy xuất MOBI');
      const epubFile = epubResult.outputFiles[i];
      const mobiName = path.basename(epubFile, '.epub') + '.mobi';
      const destMobi = path.join(outputDir, mobiName);

      reportProgress({ message: `Đang biên dịch MOBI (${i + 1}/${total}): ${mobiName}` });
      await runCompiler(compiler, epubFile, destMobi, { onProgress: reportProgress, signal });
      outputFiles.push(destMobi);
    }

    return { ok: true, outputFiles };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

module.exports = {
  buildMobiFromImages,
  exportMobiCore,
  runCompiler,
  MAX_COMPILER_LOG_CHARS,
  COMPILER_TIMEOUT_MS,
};
