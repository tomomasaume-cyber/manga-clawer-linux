'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');

const { loadEpubFromFilePath } = require('./loadEpubForOfflineRead');

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_MOBI_BYTES = 2 * 1024 * 1024 * 1024;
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

function extractAsarAssetToTemp(srcPath, tempFileName) {
  const tempPath = path.join(os.tmpdir(), tempFileName);
  if (hasUnsafeParentDir(tempPath)) {
    throw new Error(`Refusing unsafe temp asset directory: ${tempFileName}`);
  }
  const statAsar = fs.statSync(srcPath);
  try {
    const st = fs.lstatSync(tempPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Refusing unsafe temp asset path: ${tempFileName}`);
    }
    if (st.size === statAsar.size && st.size > 0) {
      return tempPath;
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  const partPath = `${tempPath}.part-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.copyFileSync(srcPath, partPath, fs.constants.COPYFILE_EXCL);
    try {
      const targetStat = fs.lstatSync(tempPath);
      if (targetStat.isSymbolicLink() || targetStat.isDirectory()) {
        throw new Error(`Refusing symlink or directory at temp asset path: ${tempFileName}`);
      }
    } catch (e) {
      if (!e || e.code !== 'ENOENT') throw e;
    }
    if (hasUnsafeParentDir(tempPath)) {
      throw new Error(`Refusing unsafe temp asset directory: ${tempFileName}`);
    }
    fs.renameSync(partPath, tempPath);
    return tempPath;
  } catch (err) {
    try {
      if (!isSymlinkSync(partPath)) fs.rmSync(partPath, { force: true });
    } catch {}
    throw err;
  }
}

function execFilePromise(file, args, options) {
  return new Promise((resolve, reject) => {
    childProcess.execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        return reject(error);
      }
      resolve({ stdout, stderr });
    });
  });
}

function hash16(input) {
  return crypto.createHash('sha1').update(String(input)).digest('hex').slice(0, 16);
}

function findEpubInDir(dir, depth = 0) {
  if (depth > 10) return null;
  let entries;
  try { entries = fs.readdirSync(dir); } catch { return null; }
  for (const name of entries) {
    if (name.toLowerCase().endsWith('.epub')) {
      const full = path.join(dir, name);
      try {
        const st = fs.lstatSync(full);
        if (!st.isSymbolicLink() && st.isFile()) return full;
      } catch { /* */ }
    }
  }
  for (const name of entries) {
    const full = path.join(dir, name);
    try {
      const st = fs.lstatSync(full);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        const found = findEpubInDir(full, depth + 1);
        if (found) return found;
      }
    } catch { /* */ }
  }
  return null;
}

async function findPython() {
  for (const cmd of ['python3', 'python', 'py']) {
    try {
      await execFilePromise(cmd, ['--version'], { windowsHide: true, timeout: 5000 });
      return cmd;
    } catch { /* */ }
  }
  return null;
}

/**
 * Tìm đường dẫn thực thi của kindleunpack.exe (Windows).
 * Đảm bảo file nằm trên filesystem thật (ngoài virtual app.asar)
 * để Windows CreateProcessW có thể khởi chạy trực tiếp mà không qua cmd.exe.
 */
function resolveKindleUnpackExe() {
  const asarPath = path.resolve(__dirname, '../../../../node_modules/kindleunpack/dist/kindleunpack.exe');
  const unpackedPath = asarPath.replace(/[\\/]app\.asar([\\/])/, '$1app.asar.unpacked$1');

  // 1. Nếu file đã được electron-builder giải nén ra app.asar.unpacked
  if (unpackedPath !== asarPath && fs.existsSync(unpackedPath)) {
    return unpackedPath;
  }

  // 2. Nếu đang chạy dev mode (chưa đóng gói asar)
  if (!asarPath.includes('app.asar') && fs.existsSync(asarPath)) {
    return asarPath;
  }

  // 3. Cơ chế tự phục hồi (Self-healing fallback):
  // Nếu binary bị đóng gói bên trong virtual app.asar (ở các bản build cũ chưa có asarUnpack),
  // Electron fs vẫn đọc được Buffer từ trong asar. Ta trích xuất ra thư mục temp để CreateProcessW chạy được.
  if (fs.existsSync(asarPath)) {
    try {
      return extractAsarAssetToTemp(asarPath, 'kindleunpack_mc.exe');
    } catch (err) {
      console.warn('[loadMobiForOfflineRead] Failed to extract kindleunpack.exe from asar:', err?.message || err);
    }
  }

  return unpackedPath;
}

/**
 * Tìm đường dẫn wrapper script và package directory của kindleunpack (macOS/Linux hoặc fallback).
 */
function resolveKindleUnpackPy() {
  const asarWrapper = path.resolve(__dirname, 'kindleunpack_wrapper.py');
  const unpackedWrapper = asarWrapper.replace(/[\\/]app\.asar([\\/])/, '$1app.asar.unpacked$1');
  const asarPkg = path.resolve(__dirname, '../../../../node_modules/kindleunpack');
  const unpackedPkg = asarPkg.replace(/[\\/]app\.asar([\\/])/, '$1app.asar.unpacked$1');

  let scriptPath = fs.existsSync(unpackedWrapper) ? unpackedWrapper : asarWrapper;
  let pkgDir = fs.existsSync(unpackedPkg) ? unpackedPkg : asarPkg;

  // Nếu scriptPath nằm trong virtual asar, Python OS ngoài không đọc được
  if (scriptPath.includes('app.asar') && fs.existsSync(scriptPath)) {
    try {
      scriptPath = extractAsarAssetToTemp(scriptPath, 'kindleunpack_wrapper_mc.py');
    } catch (_) {}
  }

  return { scriptPath, pkgDir };
}

/**
 * Unpack MOBI/AZW/AZW3 → EPUB, rồi:
 *   - Nếu EPUB text → trả { ok: true, textEbookPath } để mở EbookReader
 *   - Nếu EPUB ảnh → trả { ok: true, manga, chapters } để mở MangaReader
 *
 * @param {string} mobiPath
 * @param {{ tempRoot: string, onProgress?: (extracted: number, total: number) => void }} opts
 */
async function loadMobiFromFilePath(mobiPath, opts = {}) {
  if (typeof mobiPath !== 'string' || hasControlChars(mobiPath) || !mobiPath.trim()) {
    return { ok: false, error: 'Đường dẫn MOBI trống.' };
  }
  const rawMobi = mobiPath.trim();
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  if (typeof safeOpts.tempRoot !== 'string' || hasControlChars(safeOpts.tempRoot) || !safeOpts.tempRoot.trim()) {
    return { ok: false, error: 'Thiếu thư mục tạm (tempRoot).' };
  }
  const tempRoot = path.resolve(safeOpts.tempRoot.trim());
  if (hasUnsafeParentDir(tempRoot) || isUnsafeExistingDirSync(tempRoot)) {
    return { ok: false, error: 'Thư mục tạm (tempRoot) không được là symlink hoặc non-directory.' };
  }
  const onProgress = typeof safeOpts.onProgress === 'function' ? safeOpts.onProgress : undefined;

  const resolved = path.resolve(rawMobi);
  const baseName = path.basename(resolved);
  if (hasUnsafeParentDir(resolved)) {
    return { ok: false, error: `${baseName}: Refusing MOBI inside symlinked directory.` };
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
  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_MOBI_BYTES) {
    return { ok: false, error: `${baseName}: Not a valid file.` };
  }

  // outDir: thư mục kindleunpack dump output vào
  const outDir = path.join(tempRoot, `mobi-${Date.now()}-${hash16(resolved)}-${crypto.randomBytes(4).toString('hex')}`);

  try {
    if (hasUnsafeParentDir(outDir)) {
      throw new Error('Refusing symlinked or invalid temp directory');
    }
    await fs.promises.mkdir(outDir, { recursive: true });
    const outStat = await fs.promises.lstat(outDir);
    if (hasUnsafeParentDir(outDir) || outStat.isSymbolicLink() || !outStat.isDirectory()) {
      throw new Error('Refusing symlinked or invalid temp directory');
    }

    onProgress?.(0, 1);

    let unpacked = false;
    let lastError = null;

    // 1. Thử kindleunpack.exe trước trên Windows
    if (process.platform === 'win32') {
      const exe = resolveKindleUnpackExe();
      if (fs.existsSync(exe) && !isSymlinkSync(exe)) {
        try {
          // Bắt buộc dùng execFile để gọi CreateProcessW trực tiếp,
          // triệt tiêu toàn bộ lỗi "The system cannot find the path specified" của cmd.exe
          // khi đường dẫn chứa ký tự tiếng Việt Unicode hoặc dấu ngoặc đơn ()
          await execFilePromise(exe, ['-i', '--epub_version=3', resolved, outDir], {
            timeout: 60000,
            windowsHide: true,
            maxBuffer: 10 * 1024 * 1024,
          });
          unpacked = true;
        } catch (exeErr) {
          lastError = exeErr;
        }
      }
    }

    // 2. Nếu trên macOS/Linux HOẶC trên Windows nhưng kindleunpack.exe không có/lỗi, thử Python
    if (!unpacked) {
      const python = await findPython();
      if (python) {
        const { scriptPath, pkgDir } = resolveKindleUnpackPy();
        if (isSymlinkSync(scriptPath)) {
          throw new Error('Refusing to execute symlinked helper script');
        }
        try {
          await execFilePromise(python, [scriptPath, resolved, outDir], {
            timeout: 60000,
            env: { ...process.env, KINDLEUNPACK_DIR: pkgDir },
            windowsHide: true,
            maxBuffer: 10 * 1024 * 1024,
          });
          unpacked = true;
        } catch (pyErr) {
          lastError = pyErr;
        }
      }
    }

    if (!unpacked) {
      const msg = String(lastError?.stderr || lastError?.message || 'Không tìm thấy công cụ giải nén MOBI (kindleunpack.exe hoặc Python).');
      try { await fs.promises.rm(outDir, { recursive: true, force: true }); } catch { /* */ }
      return { ok: false, error: `${baseName}: Không unpack được — ${msg.slice(0, 200)}` };
    }

    onProgress?.(1, 1);

    const epubPath = findEpubInDir(outDir);
    if (!epubPath) {
      try { await fs.promises.rm(outDir, { recursive: true, force: true }); } catch { /* */ }
      return { ok: false, error: `${baseName}: Không tìm thấy EPUB sau khi unpack.` };
    }

    // Thử image loader trước — EPUB từ MOBI ảnh có spine XHTML bọc ảnh,
    // detectEbookContentType hay nhầm là 'text' nên không dùng detect ở đây.
    const imageResult = await loadEpubFromFilePath(epubPath, { tempRoot });

    if (imageResult.ok && imageResult.chapters?.length) {
      // Image ebook thành công — dọn outDir của kindleunpack
      try { await fs.promises.rm(outDir, { recursive: true, force: true }); } catch { /* */ }
      return imageResult;
    }

    // Không có ảnh → thử text reader (giữ outDir vì epubPath nằm trong đó)
    return { ok: true, textEbookPath: epubPath, sourceFile: resolved, cbzTempExtractDir: outDir };
  } catch (e) {
    try {
      if (!hasUnsafeParentDir(outDir) && !isSymlinkSync(outDir)) {
        await fs.promises.rm(outDir, { recursive: true, force: true });
      }
    } catch { /* */ }
    return { ok: false, error: `${baseName}: ${String(e?.message || e)}` };
  }
}

module.exports = {
  loadMobiFromFilePath,
  resolveKindleUnpackExe,
  resolveKindleUnpackPy,
  findEpubInDir,
};
