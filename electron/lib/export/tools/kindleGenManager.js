'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync, spawn } = require('child_process');
const { app } = require('electron');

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

function parseIpv4Part(str) {
  if (/^0x[0-9a-f]+$/i.test(str)) return parseInt(str.slice(2), 16);
  if (/^0[0-7]+$/.test(str)) return parseInt(str, 8);
  if (/^(?:0|[1-9]\d*)$/.test(str)) return Number(str);
  return NaN;
}

function parseSingleIpv4Number(str) {
  const num = parseIpv4Part(str);
  if (!Number.isInteger(num) || num < 0 || num > 0xffffffff) return null;
  return [(num >>> 24) & 0xff, (num >>> 16) & 0xff, (num >>> 8) & 0xff, num & 0xff];
}

function parseIpv4OctetsFlexible(host) {
  const parts = host.split('.');
  if (parts.length === 1) return parseSingleIpv4Number(host);
  if (parts.length < 2 || parts.length > 4) return null;
  const values = [];
  for (const part of parts) {
    if (!part) return null;
    const val = parseIpv4Part(part);
    if (!Number.isInteger(val) || val < 0) return null;
    values.push(val);
  }
  const last = values[values.length - 1];
  const prefix = values.slice(0, -1);
  if (prefix.some((v) => v > 255)) return null;
  const maxLast = 256 ** (4 - prefix.length) - 1;
  if (last > maxLast) return null;
  if (prefix.length === 1) {
    return [prefix[0], (last >>> 16) & 0xff, (last >>> 8) & 0xff, last & 0xff];
  }
  if (prefix.length === 2) {
    return [prefix[0], prefix[1], (last >>> 8) & 0xff, last & 0xff];
  }
  return [prefix[0], prefix[1], prefix[2], last];
}

function isBlockedIpv4Octets(octets) {
  if (!octets) return false;
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

function isBlockedPrivateHost(hostname) {
  const rawHost = String(hostname || '').replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  if (!rawHost) return true;
  if (rawHost === 'localhost' || rawHost.endsWith('.localhost')) return true;
  if (rawHost === 'metadata.google.internal' || rawHost === 'metadata.goog') return true;
  const v4 = parseIpv4OctetsFlexible(rawHost);
  if (v4) return isBlockedIpv4Octets(v4);
  if (/^(?:0+:){2,7}0*[01]$/.test(rawHost) || rawHost === '::' || rawHost === '::1') {
    return true;
  }
  if (/^f[cd][0-9a-f]{2}:/i.test(rawHost) || /^fe[89ab][0-9a-f]:/i.test(rawHost)) {
    return true;
  }
  const v4MappedMatch =
    /^(?:0+:){0,5}(?:0*:)?ffff:([0-9a-fx.:]+)$/i.exec(rawHost) ||
    /^::ffff:([0-9a-fx.:]+)$/i.exec(rawHost);
  if (v4MappedMatch) {
    const tail = v4MappedMatch[1];
    const mappedV4 = parseIpv4OctetsFlexible(tail);
    if (mappedV4) return isBlockedIpv4Octets(mappedV4);
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(tail);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      return isBlockedIpv4Octets([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
    }
    return true;
  }
  if (/^64:ff9b::/i.test(rawHost)) return true;
  return false;
}

function isSafePathString(p) {
  return typeof p === 'string' && !CONTROL_CHAR_RE.test(p) && p.trim().length > 0;
}

function getToolsDirectory() {
  if (app && typeof app.getPath === 'function') {
    try {
      return path.join(app.getPath('userData'), 'tools');
    } catch {
      // fallback
    }
  }
  const home = os.homedir();
  if (process.platform === 'darwin') {
    return path.join(home, 'Library/Application Support/manga-crawler/tools');
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(home, 'AppData/Roaming'), 'manga-crawler/tools');
  }
  return path.join(home, '.config/manga-crawler/tools');
}

function isZipFile(filePath) {
  let fd = null;
  try {
    if (!isSafePathString(filePath) || hasUnsafeParentDir(filePath)) return false;
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size < 4) return false;
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(4);
    fs.readSync(fd, buf, 0, 4, 0);
    return buf[0] === 0x50 && buf[1] === 0x4b;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function isExecutable(filePath) {
  try {
    if (!isSafePathString(filePath) || hasUnsafeParentDir(filePath)) return false;
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    if (stat.size === 0) return false;
    if (isZipFile(filePath)) return false;

    if (process.platform === 'darwin') {
      try {
        fs.accessSync(filePath, fs.constants.X_OK);
      } catch {
        return false;
      }

      // Kiểm tra kiến trúc Mach-O trên macOS
      // macOS 10.15+ (Catalina) và Apple Silicon (M1/M2/M3/M4...) hoàn toàn không hỗ trợ ứng dụng 32-bit (i386).
      // Nếu là binary 32-bit (magic 0xfeedface hoặc 0xcefaedfe), lệnh spawn sẽ ném lỗi EBADARCH (-86: Bad CPU type in executable).
      let fd = null;
      try {
        fd = fs.openSync(filePath, 'r');
        const buf = Buffer.alloc(4);
        fs.readSync(fd, buf, 0, 4, 0);
        const is32BitMachO =
          (buf[0] === 0xce && buf[1] === 0xfa && buf[2] === 0xed && buf[3] === 0xfe) ||
          (buf[0] === 0xfe && buf[1] === 0xed && buf[2] === 0xfa && buf[3] === 0xce);
        if (is32BitMachO) {
          return false;
        }
      } catch {
        return false;
      } finally {
        if (fd !== null) {
          try {
            fs.closeSync(fd);
          } catch {
            /* ignore */
          }
        }
      }
      return true;
    }

    if (process.platform !== 'win32') {
      try {
        fs.accessSync(filePath, fs.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    }
    const ext = path.extname(filePath).toLowerCase();
    if (ext && ext !== '.exe') return false;
    return true;
  } catch {
    return false;
  }
}

const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_WALK_DEPTH = 10;

function ensureSafeDirSync(dirPath, errMsg = 'Thư mục công cụ không hợp lệ.') {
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

function atomicCopyExecutable(srcPath, targetDestPath) {
  if (!isSafePathString(srcPath) || !isSafePathString(targetDestPath)) {
    throw new Error('Invalid executable path');
  }
  const cleanSrc = srcPath.trim();
  const cleanDest = targetDestPath.trim();
  const destDir = path.dirname(cleanDest);
  if (
    isSymlinkSync(cleanSrc) ||
    isSymlinkSync(cleanDest) ||
    hasUnsafeParentDir(cleanSrc) ||
    hasUnsafeParentDir(cleanDest)
  ) {
    throw new Error('Refusing to copy executable through symbolic link');
  }
  ensureSafeDirSync(destDir, 'Refusing to copy executable into symlink destination directory');
  const tmpDest = `${cleanDest}.part-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    const tmpFd = fs.openSync(tmpDest, 'wx', 0o700);
    fs.closeSync(tmpFd);
    fs.copyFileSync(cleanSrc, tmpDest);
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(tmpDest, 0o755);
      } catch {
        /* ignore */
      }
    }
    if (isSymlinkSync(cleanDest)) {
      throw new Error('Refusing to overwrite symlink destination target');
    }
    fs.renameSync(tmpDest, cleanDest);
  } catch (err) {
    try {
      if (fs.existsSync(tmpDest)) fs.unlinkSync(tmpDest);
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/**
 * Giải nén file thực thi từ archive ZIP vào đường dẫn chỉ định.
 */
async function extractExecutableFromZip(zipFilePath, targetDestPath) {
  if (!isSafePathString(zipFilePath) || !isSafePathString(targetDestPath)) {
    return { ok: false, error: 'Đường dẫn file không hợp lệ.' };
  }
  const cleanZip = zipFilePath.trim();
  const cleanDest = targetDestPath.trim();
  if (hasUnsafeParentDir(cleanZip) || hasUnsafeParentDir(cleanDest)) {
    return { ok: false, error: 'Đường dẫn file zip không hợp lệ hoặc là symlink.' };
  }
  let zipStat = null;
  try {
    zipStat = fs.lstatSync(cleanZip);
  } catch {
    zipStat = null;
  }
  if (!zipStat || zipStat.isSymbolicLink() || !zipStat.isFile()) {
    return { ok: false, error: 'Đường dẫn file zip không hợp lệ hoặc là symlink.' };
  }
  const { safeExtractZip } = require('../../extras/safeExtractZip');
  const tempExtractDir = path.join(os.tmpdir(), `kg-unzip-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`);
  ensureSafeDirSync(tempExtractDir, 'Thư mục tạm giải nén không hợp lệ.');
  try {
    try {
      await safeExtractZip(cleanZip, { dir: tempExtractDir });
    } catch (zipErr) {
      return { ok: false, error: `Lỗi giải nén zip: ${String(zipErr?.message || zipErr)}` };
    }

    const targetBase = path.basename(cleanDest).toLowerCase();
    let foundPath = null;

    const walk = (dir, depth = 0) => {
      if (depth > MAX_WALK_DEPTH) return;
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (foundPath) return;
        if (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        let fullStat;
        try {
          fullStat = fs.lstatSync(full);
        } catch {
          continue;
        }
        if (fullStat.isSymbolicLink()) continue;
        if (fullStat.isDirectory()) {
          walk(full, depth + 1);
        } else if (fullStat.isFile()) {
          const name = entry.name.toLowerCase();
          if (name === targetBase) {
            foundPath = full;
            return;
          }
          if (name === 'kindlegen.exe' || name === 'kindlegen') {
            foundPath = full;
            return;
          }
          if (name === 'ebook-convert.exe' || name === 'ebook-convert') {
            foundPath = full;
            return;
          }
        }
      }
    };
    walk(tempExtractDir, 0);

    if (!foundPath) {
      return { ok: false, error: 'Không tìm thấy file thực thi hợp lệ bên trong tệp nén zip.' };
    }

    try {
      atomicCopyExecutable(foundPath, cleanDest);
    } catch (copyErr) {
      return { ok: false, error: copyErr.message || 'Không thể sao chép file thực thi.' };
    }
    return { ok: true, path: cleanDest };
  } finally {
    try { fs.rmSync(tempExtractDir, { recursive: true, force: true }); } catch {}
  }
}

/**
 * Giải nén file thực thi từ archive .tar.gz (dùng `tar` có sẵn trên Linux/macOS).
 */
function extractExecutableFromTarGz(tarFilePath, targetDestPath) {
  const { execFileSync } = require('child_process');
  const tempExtractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kg-untar-'));
  try {
    execFileSync('tar', ['-xzf', tarFilePath, '-C', tempExtractDir], { stdio: 'ignore' });

    let foundPath = null;
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (foundPath) return;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          const name = entry.name.toLowerCase();
          if (name === 'kindlegen' || name === 'ebook-convert') {
            foundPath = full;
          }
        }
      }
    };
    walk(tempExtractDir);

    if (!foundPath) {
      return { ok: false, error: 'Không tìm thấy file thực thi hợp lệ bên trong tệp nén tar.gz.' };
    }

    fs.mkdirSync(path.dirname(targetDestPath), { recursive: true });
    fs.copyFileSync(foundPath, targetDestPath);
    try { fs.chmodSync(targetDestPath, 0o755); } catch {}
    return { ok: true, path: targetDestPath };
  } catch (err) {
    return { ok: false, error: `Giải nén tar.gz thất bại: ${err.message}` };
  } finally {
    try { fs.rmSync(tempExtractDir, { recursive: true, force: true }); } catch {}
  }
}

/**
 * Thử chạy binary để xác nhận hệ thống có thể thực thi (vd. thiếu loader i386 → ENOENT).
 */
function canRunBinary(filePath) {
  const { spawnSync } = require('child_process');
  try {
    const res = spawnSync(filePath, [], { stdio: 'ignore', timeout: 10000 });
    return !res.error;
  } catch {
    return false;
  }
}

/**
 * Tự động sửa lỗi nếu kindlegen trong tools thực chất là file ZIP bị đổi tên.
 */
async function repairKindleCompilerIfZip(toolsDir = getToolsDirectory()) {
  try {
    if (!isSafePathString(toolsDir)) return false;
    const cleanToolsDir = toolsDir.trim();
    if (isSymlinkSync(cleanToolsDir) || !fs.existsSync(cleanToolsDir)) return false;
    const isWin = process.platform === 'win32';
    const binaryName = isWin ? 'kindlegen.exe' : 'kindlegen';
    const fullPath = path.join(cleanToolsDir, binaryName);

    if (!isSymlinkSync(fullPath) && fs.existsSync(fullPath) && isZipFile(fullPath)) {
      const backupZip = path.join(os.tmpdir(), `repair_kg_${Date.now()}_${crypto.randomBytes(6).toString('hex')}.zip`);
      fs.renameSync(fullPath, backupZip);
      const res = await extractExecutableFromZip(backupZip, fullPath);
      try { fs.unlinkSync(backupZip); } catch {}
      if (res.ok) {
        return true;
      }
    }
  } catch {
    // ignore
  }
  return false;
}

/**
 * Phát hiện KindleGen hoặc Calibre ebook-convert trên hệ thống.
 * @param {{ customDir?: string, skipSystemPath?: boolean }} [opts]
 */
function detectKindleCompiler(opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const isWin = process.platform === 'win32';
  const hasCustomDir = safeOpts.customDir !== undefined && safeOpts.customDir !== null;
  if (hasCustomDir && !isSafePathString(safeOpts.customDir)) {
    return { available: false, type: null, path: null, source: null };
  }
  const toolsDir = hasCustomDir ? safeOpts.customDir.trim() : getToolsDirectory();
  const skipSystemPath = Boolean(safeOpts.skipSystemPath);
  const toolsDirSafe = !isSymlinkSync(toolsDir);

  // 0. Trên macOS, tự động dọn dẹp file 32-bit kindlegen không tương thích nếu có trong toolsDir
  if (toolsDirSafe && process.platform === 'darwin') {
    try {
      const kgPath = path.join(toolsDir, 'kindlegen');
      const st = fs.lstatSync(kgPath);
      if (!st.isSymbolicLink() && st.isFile() && !isExecutable(kgPath)) {
        try { fs.unlinkSync(kgPath); } catch {}
      }
    } catch {}
  }

  // 1. Kiểm tra trong tools directory
  if (toolsDirSafe) {
    const kindlegenNames = isWin
      ? ['kindlegen.exe', path.join('kindlegen', 'kindlegen.exe')]
      : ['kindlegen', path.join('kindlegen', 'kindlegen')];
    for (const name of kindlegenNames) {
      const fullPath = path.join(toolsDir, name);
      if (!isSymlinkSync(fullPath) && isExecutable(fullPath)) {
        return {
          available: true,
          type: 'kindlegen',
          path: fullPath,
          source: 'tools',
        };
      }
    }

    const ebookConvertNames = isWin
      ? ['ebook-convert.exe', path.join('calibre', 'ebook-convert.exe')]
      : ['ebook-convert', path.join('calibre', 'ebook-convert')];
    for (const name of ebookConvertNames) {
      const fullPath = path.join(toolsDir, name);
      if (!isSymlinkSync(fullPath) && isExecutable(fullPath)) {
        return {
          available: true,
          type: 'calibre',
          path: fullPath,
          source: 'tools',
        };
      }
    }
  }

  // 2. Kiểm tra Calibre mặc định trên macOS
  if (!skipSystemPath && process.platform === 'darwin') {
    const macCalibre = '/Applications/calibre.app/Contents/MacOS/ebook-convert';
    if (isExecutable(macCalibre)) {
      return {
        available: true,
        type: 'calibre',
        path: macCalibre,
        source: 'calibre_app',
      };
    }
  }

  // 3. Kiểm tra Calibre mặc định trên Windows (C:\Program Files\Calibre2)
  if (!skipSystemPath && isWin) {
    const winCalibrePaths = [
      'C:\\Program Files\\Calibre2\\ebook-convert.exe',
      'C:\\Program Files (x86)\\Calibre2\\ebook-convert.exe',
    ];
    for (const p of winCalibrePaths) {
      if (isExecutable(p)) {
        return {
          available: true,
          type: 'calibre',
          path: p,
          source: 'calibre_app',
        };
      }
    }
  }

  // 3b. Kiểm tra Calibre mặc định trên Linux (bản cài từ calibre-ebook.com nằm ở /opt/calibre)
  if (!opts.skipSystemPath && process.platform === 'linux') {
    const linuxCalibrePaths = [
      '/opt/calibre/ebook-convert',
      '/usr/bin/ebook-convert',
      '/usr/local/bin/ebook-convert',
    ];
    for (const p of linuxCalibrePaths) {
      if (isExecutable(p)) {
        return {
          available: true,
          type: 'calibre',
          path: p,
          source: 'calibre_app',
        };
      }
    }
  }

  // 4. Kiểm tra trong PATH hệ thống
  if (!skipSystemPath) {
    const checkCmd = isWin ? 'where' : 'which';
    for (const tool of ['kindlegen', 'ebook-convert']) {
      try {
        const out = execFileSync(checkCmd, [tool], {
          stdio: ['ignore', 'pipe', 'ignore'],
          encoding: 'utf8',
          timeout: 5000,
        }).trim();
        const firstLine = out.split(/\r?\n/)[0];
        if (firstLine && isExecutable(firstLine)) {
          return {
            available: true,
            type: tool === 'kindlegen' ? 'kindlegen' : 'calibre',
            path: firstLine,
            source: 'system',
          };
        }
      } catch {
        // not found in PATH
      }
    }
  }

  return {
    available: false,
    type: null,
    path: null,
    source: null,
  };
}

/**
 * Trả về trạng thái compiler kèm thông tin hiển thị UI.
 */
function getKindleCompilerStatus(opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const detected = detectKindleCompiler(safeOpts);
  return {
    ...detected,
    platform: process.platform,
    toolsDirectory: isSafePathString(safeOpts.customDir) ? safeOpts.customDir : getToolsDirectory(),
  };
}

/**
 * Import file compiler từ bên ngoài vào tools directory.
 */
async function importKindleCompiler(sourceFilePath, opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  if (!isSafePathString(sourceFilePath)) {
    return { ok: false, error: 'File nguồn không tồn tại.' };
  }
  const cleanSource = sourceFilePath.trim();
  if (hasUnsafeParentDir(cleanSource) || !fs.existsSync(cleanSource)) {
    return { ok: false, error: 'File nguồn không tồn tại.' };
  }

  let stat;
  try {
    stat = fs.lstatSync(cleanSource);
  } catch {
    return { ok: false, error: 'Không thể đọc thông tin tệp nguồn.' };
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0 || stat.size > MAX_DOWNLOAD_BYTES) {
    return { ok: false, error: 'Đường dẫn đã chọn không phải là tệp tin hợp lệ.' };
  }

  if (safeOpts.customToolsDir !== undefined && safeOpts.customToolsDir !== null && !isSafePathString(safeOpts.customToolsDir)) {
    return { ok: false, error: 'Thư mục công cụ không hợp lệ.' };
  }
  const toolsDir = safeOpts.customToolsDir ? safeOpts.customToolsDir.trim() : getToolsDirectory();
  try {
    ensureSafeDirSync(toolsDir, 'Thư mục công cụ không hợp lệ.');
  } catch (dirErr) {
    return { ok: false, error: dirErr.message };
  }

  const isWin = process.platform === 'win32';
  const baseName = path.basename(cleanSource).toLowerCase();
  const isCalibre = baseName.includes('ebook-convert');
  const targetName = isCalibre
    ? (isWin ? 'ebook-convert.exe' : 'ebook-convert')
    : (isWin ? 'kindlegen.exe' : 'kindlegen');

  const destPath = path.join(toolsDir, targetName);

  // Nếu người dùng chọn file zip: giải nén tự động tìm binary
  if (baseName.endsWith('.zip') || isZipFile(cleanSource)) {
    const extractRes = await extractExecutableFromZip(cleanSource, destPath);
    if (!extractRes.ok) {
      return extractRes;
    }
    if (!isExecutable(destPath)) {
      if (!isSymlinkSync(destPath)) {
        try { fs.unlinkSync(destPath); } catch {}
      }
      return {
        ok: false,
        error: process.platform === 'darwin'
          ? 'File thực thi không tương thích với CPU của máy (macOS hiện đại không hỗ trợ KindleGen 32-bit). Vui lòng chọn file ebook-convert từ Calibre 64-bit.'
          : 'File thực thi không hợp lệ hoặc thiếu quyền thực thi.'
      };
    }
    return {
      ok: true,
      path: destPath,
      type: isCalibre ? 'calibre' : 'kindlegen',
    };
  }

  // File binary trực tiếp (ghi nguyên tử qua file tạm)
  try {
    atomicCopyExecutable(cleanSource, destPath);
  } catch (copyErr) {
    return { ok: false, error: copyErr.message || 'Không thể sao chép file thực thi.' };
  }

  if (!isExecutable(destPath)) {
    if (!isSymlinkSync(destPath)) {
      try { fs.unlinkSync(destPath); } catch {}
    }
    return {
      ok: false,
      error: process.platform === 'darwin'
        ? 'File thực thi không tương thích với CPU của máy (macOS hiện đại không hỗ trợ KindleGen 32-bit). Vui lòng chọn file ebook-convert từ Calibre 64-bit.'
        : 'File thực thi không hợp lệ hoặc thiếu quyền thực thi.'
    };
  }

  return {
    ok: true,
    path: destPath,
    type: isCalibre ? 'calibre' : 'kindlegen',
  };
}

/**
 * Tải KindleGen tự động từ kho lưu trữ mirror chính thức.
 */
async function downloadKindleCompiler(rawOnProgress = () => {}, opts = {}) {
  const onProgress = typeof rawOnProgress === 'function' ? rawOnProgress : () => {};
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  if (safeOpts.customToolsDir !== undefined && safeOpts.customToolsDir !== null && !isSafePathString(safeOpts.customToolsDir)) {
    return { ok: false, error: 'Thư mục công cụ không hợp lệ.' };
  }
  const toolsDir = safeOpts.customToolsDir ? safeOpts.customToolsDir.trim() : getToolsDirectory();
  try {
    ensureSafeDirSync(toolsDir, 'Thư mục công cụ không hợp lệ.');
  } catch (dirErr) {
    return { ok: false, error: dirErr.message };
  }

  const isWin = process.platform === 'win32';
  const isMac = process.platform === 'darwin';

  if (isMac) {
    // Trên macOS 10.15+ và chip Apple Silicon, Amazon KindleGen 32-bit cũ không thể chạy (lỗi -86: Bad CPU type).
    // Tự động kiểm tra xem Calibre đã được cài đặt trên máy chưa:
    const detected = detectKindleCompiler({ skipSystemPath: false });
    if (detected.available && detected.type === 'calibre') {
      onProgress({ percent: 100, message: 'Đã tìm thấy Calibre ebook-convert trên máy!' });
      return {
        ok: true,
        path: detected.path,
        toolsDir,
        type: 'calibre',
      };
    }
    return {
      ok: false,
      error:
        'Trên macOS (từ macOS 10.15 Catalina và chip Apple Silicon M1/M2/M3/M4), Amazon KindleGen 32-bit cũ không thể chạy (lỗi Bad CPU type -86). Vui lòng cài đặt Calibre (miễn phí tại https://calibre-ebook.com) để biên dịch MOBI.',
    };
  }

  if (process.platform === 'linux') {
    // Ưu tiên Calibre (64-bit) nếu đã cài, vì KindleGen Linux chỉ có bản i386 (cần thư viện 32-bit).
    const detected = detectKindleCompiler({ skipSystemPath: false });
    if (detected.available && detected.type === 'calibre') {
      onProgress({ percent: 100, message: 'Đã tìm thấy Calibre ebook-convert trên máy!' });
      return {
        ok: true,
        path: detected.path,
        toolsDir,
        type: 'calibre',
      };
    }
  }

  let url;
  let targetBinaryName;
  if (isWin) {
    url = 'https://archive.org/download/kindlegen2.9/kindlegen_win32_v2_9.zip';
    targetBinaryName = 'kindlegen.exe';
  } else {
    url = 'https://archive.org/download/kindlegen2.9/kindlegen_linux_2.6_i386_v2_9.tar.gz';
    targetBinaryName = 'kindlegen';
  }

  onProgress({ percent: 10, message: 'Đang kết nối tải KindleGen...' });
  const isTarGz = /\.tar\.gz$/i.test(url);
  const tempZip = path.join(os.tmpdir(), `kindlegen_${Date.now()}_${crypto.randomBytes(6).toString('hex')}${isTarGz ? '.tar.gz' : '.zip'}`);
  const destPath = path.join(toolsDir, targetBinaryName);

  let fileStream = null;
  try {
    const signal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
        : undefined;
    const response = await fetch(url, signal ? { redirect: 'follow', signal } : { redirect: 'follow' });
    if (response && response.url) {
      let parsedFinalUrl;
      try {
        parsedFinalUrl = new URL(response.url);
      } catch {
        throw new Error('URL chuyển hướng không hợp lệ.');
      }
      if (
        parsedFinalUrl.protocol !== 'https:' ||
        parsedFinalUrl.username ||
        parsedFinalUrl.password ||
        isBlockedPrivateHost(parsedFinalUrl.hostname)
      ) {
        throw new Error('Chuyển hướng tải về không an toàn (yêu cầu HTTPS công khai).');
      }
    }
    if (!response || !response.ok) {
      throw new Error(`Tải thất bại với mã trạng thái ${response ? response.status : 'unknown'}`);
    }
    if (!response.body || typeof response.body.getReader !== 'function') {
      throw new Error('Phản hồi tải xuống không hợp lệ.');
    }

    const totalBytes = Number(response.headers.get('content-length')) || 0;
    if (totalBytes > MAX_DOWNLOAD_BYTES) {
      if (response.body && typeof response.body.cancel === 'function') {
        try { await response.body.cancel(); } catch {}
      }
      throw new Error('Dung lượng tải vượt quá giới hạn cho phép.');
    }
    let receivedBytes = 0;

    fileStream = fs.createWriteStream(tempZip);
    let writeErr = null;
    fileStream.on('error', (err) => {
      writeErr = err;
    });
    const reader = response.body.getReader();

    while (true) {
      if (writeErr) throw writeErr;
      const { done, value } = await reader.read();
      if (done) break;
      receivedBytes += value.length;
      if (receivedBytes > MAX_DOWNLOAD_BYTES) {
        try { await reader.cancel(); } catch {}
        throw new Error('Dung lượng tải vượt quá giới hạn cho phép.');
      }
      fileStream.write(Buffer.from(value));
      if (totalBytes > 0) {
        const pct = Math.min(85, Math.round(10 + (receivedBytes / totalBytes) * 75));
        const mb = (receivedBytes / (1024 * 1024)).toFixed(1);
        const totalMb = (totalBytes / (1024 * 1024)).toFixed(1);
        onProgress({ percent: pct, message: `Đang tải KindleGen (${mb}/${totalMb} MB)...` });
      }
    }

    await new Promise((resolve, reject) => {
      if (writeErr) return reject(writeErr);
      fileStream.on('error', reject);
      fileStream.end((err) => (err ? reject(err) : resolve()));
    });

    onProgress({ percent: 90, message: 'Đang giải nén công cụ KindleGen...' });
    const extractRes = isTarGz
      ? extractExecutableFromTarGz(tempZip, destPath)
      : await extractExecutableFromZip(tempZip, destPath);
    if (!extractRes.ok) {
      throw new Error(extractRes.error || 'Giải nén thất bại');
    }

    if (process.platform === 'linux' && !canRunBinary(destPath)) {
      return {
        ok: false,
        error:
          'Đã tải KindleGen nhưng không chạy được (KindleGen Linux là bản 32-bit, cần thư viện i386). ' +
          'Khuyến nghị cài Calibre: `sudo apt install calibre` hoặc tại https://calibre-ebook.com/download_linux',
      };
    }

    onProgress({ percent: 100, message: 'Cài đặt KindleGen hoàn tất!' });
    return {
      ok: true,
      path: destPath,
      toolsDir,
    };
  } catch (err) {
    if (fileStream) {
      try { fileStream.destroy(); } catch {}
    }
    return {
      ok: false,
      error: `Không thể tải KindleGen: ${String(err?.message || err)}`,
    };
  } finally {
    try {
      if (fs.existsSync(tempZip)) fs.unlinkSync(tempZip);
    } catch {}
  }
}

module.exports = {
  getToolsDirectory,
  isExecutable,
  isZipFile,
  extractExecutableFromZip,
  extractExecutableFromTarGz,
  repairKindleCompilerIfZip,
  detectKindleCompiler,
  getKindleCompilerStatus,
  importKindleCompiler,
  downloadKindleCompiler,
  isBlockedPrivateHost,
  MAX_DOWNLOAD_BYTES,
  DOWNLOAD_TIMEOUT_MS,
  MAX_WALK_DEPTH,
};
