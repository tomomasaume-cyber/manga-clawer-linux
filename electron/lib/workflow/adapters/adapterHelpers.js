'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

let mangaUtils = null;
try {
  mangaUtils = require('../../shared/mangaUtils');
} catch {
  // Graceful fallback for isolated test environments
}

const formatFolderName =
  mangaUtils?.formatFolderName || ((name) => String(name || '').replace(/[\\/:*?"<>|]/g, '_'));
const extractChapterNumberString =
  mangaUtils?.extractChapterNumberString ||
  ((title) => {
    const m =
      String(title || '').match(/(?:chap(?:ter)?|chương|c|#)\s*([0-9]+(?:\.[0-9]+)?)/i) ||
      String(title || '').match(/([0-9]+(?:\.[0-9]+)?)/);
    return m ? m[1] : null;
  });
const sortChaptersForExport =
  mangaUtils?.sortChaptersForExport || ((chapters) => [...chapters]);

function parseRangeValues(rangeStr) {
  if (!rangeStr || !String(rangeStr).trim()) return [];
  const parts = String(rangeStr).split(/[,;\s]+/).filter(Boolean);
  const result = [];
  for (const part of parts) {
    if (part.includes('-')) {
      const [startStr, endStr] = part.split('-');
      const start = parseFloat(startStr);
      const end = parseFloat(endStr);
      if (!isNaN(start) && !isNaN(end)) {
        result.push({ type: 'range', min: Math.min(start, end), max: Math.max(start, end) });
      }
    } else {
      const val = parseFloat(part);
      if (!isNaN(val)) {
        result.push({ type: 'single', val });
      }
    }
  }
  return result;
}

function matchesRange(num, ranges) {
  if (!ranges || ranges.length === 0) return true;
  return ranges.some((r) => {
    if (r.type === 'range') return num >= r.min && num <= r.max;
    if (r.type === 'single') return num === r.val;
    return false;
  });
}

const SENSITIVE_SYSTEM_DIRS = new Set([
  '/system',
  '/usr',
  '/bin',
  '/sbin',
  '/etc',
  '/private/etc',
  '/var',
  '/private/var',
  '/applications',
  '/users',
  '/library',
  'c:\\windows',
  'c:\\program files',
  'c:\\program files (x86)',
  'c:\\users',
]);

function isSubPath(parentPath, candidatePath) {
  if (!parentPath || !candidatePath) return false;
  const rel = path.relative(path.resolve(parentPath), path.resolve(candidatePath));
  return Boolean(rel && rel !== '.' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function createSafeTrash(ipc_context) {
  return async function safeTrashFolderOrFile(targetPath) {
    if (typeof targetPath !== 'string') return false;
    if (CONTROL_CHAR_RE.test(targetPath)) {
      throw new Error('Đường dẫn xóa không hợp lệ (chứa ký tự điều khiển).');
    }
    const cleanTarget = targetPath.trim();
    if (!cleanTarget) return false;
    const resolved = path.resolve(cleanTarget);
    const home = path.resolve(os.homedir());
    const lowerResolved = resolved.replace(/[\\/]+$/, '').toLowerCase();
    let realLower = lowerResolved;
    try {
      realLower = fs.realpathSync(resolved).replace(/[\\/]+$/, '').toLowerCase();
    } catch {}
    if (
      path.parse(resolved).root === resolved ||
      resolved === home ||
      resolved === '/' ||
      resolved.length <= 3 ||
      SENSITIVE_SYSTEM_DIRS.has(lowerResolved) ||
      SENSITIVE_SYSTEM_DIRS.has(realLower)
    ) {
      throw new Error(`Từ chối xóa thư mục nhạy cảm của hệ thống: ${resolved}`);
    }

    let st;
    try {
      st = fs.lstatSync(resolved);
    } catch {
      return false;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Từ chối xóa liên kết tượng trưng (symlink): ${resolved}`);
    }

    let trashed = false;
    try {
      const electron = require('electron');
      const shell = electron?.shell || ipc_context?.shell;
      if (shell?.trashItem) {
        await shell.trashItem(resolved);
        trashed = true;
      }
    } catch {}

    if (!trashed && ipc_context?.trashItem) {
      try {
        await ipc_context.trashItem(resolved);
        trashed = true;
      } catch {}
    }

    if (!trashed) {
      fs.rmSync(resolved, { recursive: true, force: true });
      trashed = true;
    }
    return trashed;
  };
}

function resolveDefaultSaveDir(ipc_context) {
  let defaultDir = null;
  try {
    const s = ipc_context?.readSettings?.();
    if (s?.lastSaveDir && s.lastSaveDir.trim()) {
      defaultDir = s.lastSaveDir.trim();
    }
  } catch {}

  if (!defaultDir && ipc_context?.getDefaultMangaSaveDir) {
    try {
      defaultDir = ipc_context.getDefaultMangaSaveDir();
    } catch {}
  }

  if (!defaultDir) {
    try {
      defaultDir = path.join(os.homedir(), 'Downloads', 'Manga');
    } catch {
      defaultDir = path.join(process.cwd(), 'downloads');
    }
  }

  return defaultDir;
}

function resolveDownloadConcurrency(node, ipc_context) {
  let appThreads = 3;
  try {
    const s = ipc_context?.readSettings?.();
    if (s?.mangaDownloadThreads) {
      appThreads = Math.max(1, Math.min(Number(s.mangaDownloadThreads) || 3, 5));
    }
  } catch {}

  const rawConcurrency =
    node?.data?.concurrency !== undefined ? Number(node.data.concurrency) : appThreads;
  return Math.max(1, Math.min(Number.isFinite(rawConcurrency) ? rawConcurrency : 3, 5));
}

async function trashSourceImagesDir(imagesDir, generatedFiles, safeTrashFolderOrFile) {
  if (typeof imagesDir !== 'string' || CONTROL_CHAR_RE.test(imagesDir) || !imagesDir.trim()) {
    throw new Error('Thiếu hoặc sai đường dẫn thư mục ảnh cần dọn dẹp.');
  }
  const resolvedImages = path.resolve(imagesDir.trim());
  if (path.parse(resolvedImages).root === resolvedImages) {
    throw new Error(`Từ chối xóa thư mục gốc hệ thống: ${resolvedImages}`);
  }
  try {
    if (fs.lstatSync(resolvedImages).isSymbolicLink()) {
      throw new Error(`Từ chối xóa thư mục symlink: ${resolvedImages}`);
    }
  } catch (err) {
    if (err && /symlink/i.test(err.message || '')) throw err;
  }
  const newGeneratedFiles = [];
  for (const f of Array.isArray(generatedFiles) ? generatedFiles : []) {
    if (!f) continue;
    const resolvedF = path.resolve(f);
    if (isSubPath(resolvedImages, resolvedF)) {
      const parentDir = path.dirname(resolvedImages);
      const movedF = path.join(parentDir, path.basename(resolvedF));
      try {
        if (
          fs.lstatSync(resolvedF).isSymbolicLink() ||
          (fs.existsSync(movedF) && fs.lstatSync(movedF).isSymbolicLink())
        ) {
          newGeneratedFiles.push(f);
        } else {
          fs.renameSync(resolvedF, movedF);
          newGeneratedFiles.push(movedF);
        }
      } catch {
        newGeneratedFiles.push(f);
      }
    } else {
      newGeneratedFiles.push(f);
    }
  }
  await safeTrashFolderOrFile(resolvedImages);
  return {
    resolvedImages,
    generatedFiles: newGeneratedFiles,
    primaryPath: newGeneratedFiles[0] || null,
  };
}

function detectGoogleDriveLocalPath() {
  const home = os.homedir();
  if (process.platform === 'darwin') {
    const cloudStorage = path.join(home, 'Library', 'CloudStorage');
    if (fs.existsSync(cloudStorage)) {
      try {
        const entries = fs.readdirSync(cloudStorage);
        const gdriveEntry = entries.find((e) => e.toLowerCase().startsWith('googledrive-'));
        if (gdriveEntry) {
          const myDrive = path.join(cloudStorage, gdriveEntry, 'My Drive');
          if (fs.existsSync(myDrive)) return myDrive;
          const drivesCuaToi = path.join(cloudStorage, gdriveEntry, 'Drives của tôi');
          if (fs.existsSync(drivesCuaToi)) return drivesCuaToi;
          return path.join(cloudStorage, gdriveEntry);
        }
      } catch {}
    }
    const legacy = path.join(home, 'Google Drive');
    if (fs.existsSync(legacy)) return legacy;
  } else if (process.platform === 'win32') {
    const winDrives = [
      'G:\\My Drive',
      'G:\\Drives của tôi',
      'G:\\',
      'H:\\My Drive',
      'D:\\Google Drive',
      path.join(home, 'Google Drive'),
    ];
    for (const d of winDrives) {
      if (fs.existsSync(d)) return d;
    }
  } else {
    const linuxPath = path.join(home, 'Google Drive');
    if (fs.existsSync(linuxPath)) return linuxPath;
  }
  return null;
}

module.exports = {
  formatFolderName,
  extractChapterNumberString,
  sortChaptersForExport,
  parseRangeValues,
  matchesRange,
  isSubPath,
  createSafeTrash,
  resolveDefaultSaveDir,
  resolveDownloadConcurrency,
  trashSourceImagesDir,
  detectGoogleDriveLocalPath,
};
