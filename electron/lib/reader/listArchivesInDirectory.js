'use strict';

const fs = require('fs');
const path = require('path');
const fg = require('fast-glob');
const yauzl = require('yauzl');
const { SUPPORTED_EXTENSIONS } = require('./formatDetector');
const { IMAGE_EXT } = require('../library/listChapterImageFiles');

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const MAX_ARCHIVE_SCAN_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_SCAN_ENTRIES = 10_000;
const MAX_ARCHIVE_RESULTS = 10_000;

function isSafeRegularArchiveFile(filePath) {
  if (typeof filePath !== 'string' || CONTROL_CHAR_RE.test(filePath)) return false;
  const trimmed = filePath.trim();
  if (!trimmed) return false;
  try {
    const st = fs.lstatSync(trimmed);
    return !st.isSymbolicLink() && st.isFile() && st.size > 0 && st.size <= MAX_ARCHIVE_SCAN_BYTES;
  } catch {
    return false;
  }
}

/** @type {Record<string, 'CBZ'|'ZIP'|'CBR'|'PDF'|'EPUB'|'MOBI'>} */
const EXT_TO_BADGE = {
  '.cbz': 'CBZ',
  '.zip': 'ZIP',
  '.cbr': 'CBR',
  '.rar': 'CBR',
  '.pdf': 'PDF',
  '.epub': 'EPUB',
  '.mobi': 'MOBI',
  '.azw':  'MOBI',
  '.azw3': 'MOBI',
};

const EXTENDED_IMAGE_EXT = new Set([...IMAGE_EXT, '.bmp']);

function pathHasJunkSegment(segments) {
  for (const s of segments) {
    if (s === '__MACOSX') return true;
    if (s.startsWith('._')) return true;
    if (s === '.DS_Store') return true;
    if (s === 'Thumbs.db') return true;
  }
  return false;
}

/**
 * Kiểm tra nhanh xem file .zip có chứa ít nhất 1 file ảnh hợp lệ không
 * bằng cách duyệt central directory qua yauzl (không giải nén, chỉ ~1-2ms).
 * @param {string} zipPath
 * @param {number} [timeoutMs=3000]
 * @returns {Promise<boolean>}
 */
function isZipComicArchive(zipPath, timeoutMs = 3000) {
  if (!isSafeRegularArchiveFile(zipPath)) {
    return Promise.resolve(false);
  }
  const safePath = zipPath.trim();
  const rawTimeout = Number(timeoutMs);
  const clampedTimeout = Number.isFinite(rawTimeout) ? Math.min(30_000, Math.max(200, rawTimeout)) : 3000;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (val, zipfile) => {
      if (settled) return;
      settled = true;
      if (zipfile) {
        try {
          zipfile.close();
        } catch {
          /* ignore */
        }
      }
      resolve(val);
    };

    const timer = setTimeout(() => finish(false), clampedTimeout);
    timer.unref?.();

    yauzl.open(safePath, { lazyEntries: true, autoClose: true }, (err, zipfile) => {
      if (err || !zipfile) {
        clearTimeout(timer);
        return finish(false);
      }
      let scannedEntries = 0;
      zipfile.on('entry', (entry) => {
        scannedEntries += 1;
        if (scannedEntries > MAX_SCAN_ENTRIES) {
          clearTimeout(timer);
          return finish(false, zipfile);
        }
        const rawName = String(entry.fileName || '');
        if (!rawName.endsWith('/')) {
          const segments = rawName.split(/[/\\]/).filter(Boolean);
          if (segments.length > 0 && !pathHasJunkSegment(segments)) {
            const basename = segments[segments.length - 1];
            const ext = path.extname(basename).toLowerCase();
            if (EXTENDED_IMAGE_EXT.has(ext)) {
              clearTimeout(timer);
              return finish(true, zipfile);
            }
          }
        }
        zipfile.readEntry();
      });
      zipfile.on('end', () => {
        clearTimeout(timer);
        finish(false, zipfile);
      });
      zipfile.on('error', () => {
        clearTimeout(timer);
        finish(false, zipfile);
      });
      zipfile.readEntry();
    });
  });
}

/**
 * Kiểm tra nhanh file .rar có chứa ít nhất 1 file ảnh hợp lệ không bằng node-unrar-js.
 * @param {string} rarPath
 * @returns {Promise<boolean>}
 */
async function isRarComicArchive(rarPath) {
  if (!isSafeRegularArchiveFile(rarPath)) {
    return false;
  }
  const safePath = rarPath.trim();
  try {
    const { createExtractorFromFile } = require('node-unrar-js');
    const os = require('os');
    const extractor = await createExtractorFromFile({
      filepath: safePath,
      targetPath: os.tmpdir(),
    });
    const list = extractor.getFileList();
    let scannedEntries = 0;
    for (const fh of list.fileHeaders) {
      scannedEntries += 1;
      if (scannedEntries > MAX_SCAN_ENTRIES) break;
      if (fh.flags && fh.flags.directory) continue;
      const rawName = String(fh.name || '');
      const segments = rawName.split(/[/\\]/).filter(Boolean);
      if (segments.length === 0 || pathHasJunkSegment(segments)) continue;
      const basename = segments[segments.length - 1];
      const ext = path.extname(basename).toLowerCase();
      if (EXTENDED_IMAGE_EXT.has(ext)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Liệt kê mọi file archive được hỗ trợ trong thư mục (đệ quy).
 * Với các định dạng nén chung (.zip, .rar), tự động xác minh nội dung thông minh
 * để loại trừ các file phần mềm, mã nguồn, tài liệu không phải truyện tranh.
 * @param {string} dir
 * @returns {Promise<{ ok: boolean, error?: string, files: Array<{ absolutePath: string, name: string, format: 'CBZ'|'ZIP'|'CBR'|'PDF'|'EPUB'|'MOBI' }> }>}
 */
async function listArchivesInDirectory(dir) {
  if (typeof dir !== 'string' || CONTROL_CHAR_RE.test(dir)) {
    return { ok: false, error: 'Đường dẫn thư mục không hợp lệ.', files: [] };
  }
  const trimmed = dir.trim();
  if (!trimmed) {
    return { ok: false, error: 'Thiếu đường dẫn thư mục.', files: [] };
  }
  const root = path.resolve(trimmed);
  let st;
  try {
    st = fs.lstatSync(root);
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      return { ok: false, error: 'Không tìm thấy thư mục.', files: [] };
    }
    return { ok: false, error: String(e?.message || e), files: [] };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return { ok: false, error: 'Không phải thư mục.', files: [] };
  }

  // Build glob pattern for all supported extensions
  const extList = SUPPORTED_EXTENSIONS.map((e) => e.slice(1)).join(',');
  const pattern = `**/*.{${extList}}`;

  const entries = await fg(pattern, {
    cwd: root,
    absolute: true,
    onlyFiles: true,
    caseSensitiveMatch: false,
    followSymbolicLinks: false,
    deep: 12,
  });

  const resolvedRoot = path.resolve(root);
  const hasUnsafeParentWithinRoot = (targetPath) => {
    let cur = path.dirname(path.resolve(targetPath));
    while (cur !== resolvedRoot) {
      try {
        const pst = fs.lstatSync(cur);
        if (pst.isSymbolicLink() || !pst.isDirectory()) return true;
      } catch {
        return true;
      }
      const parent = path.dirname(cur);
      if (parent === cur) return true;
      cur = parent;
    }
    return false;
  };
  const seen = new Set();
  const candidates = [];
  for (const raw of entries) {
    if (candidates.length >= MAX_ARCHIVE_RESULTS) break;
    const absolutePath = path.resolve(raw);
    const ext = path.extname(absolutePath).toLowerCase();
    const badge = EXT_TO_BADGE[ext];
    if (!badge) continue;
    if (seen.has(absolutePath)) continue;
    if (hasUnsafeParentWithinRoot(absolutePath)) continue;
    try {
      const est = fs.lstatSync(absolutePath);
      if (est.isSymbolicLink() || !est.isFile()) continue;
    } catch {
      continue;
    }
    seen.add(absolutePath);
    candidates.push({ absolutePath, ext, badge });
  }

  // Xác minh nội dung cho file ZIP và RAR (giới hạn concurrency)
  const VERIFY_CONCURRENCY = 6;
  const verified = new Array(candidates.length).fill(null);
  let cursor = 0;
  async function verifyWorker() {
    while (cursor < candidates.length) {
      const idx = cursor;
      cursor += 1;
      const item = candidates[idx];
      if (item.ext === '.zip') {
        const isComic = await isZipComicArchive(item.absolutePath);
        if (!isComic) continue;
      } else if (item.ext === '.rar') {
        const isComic = await isRarComicArchive(item.absolutePath);
        if (!isComic) continue;
      }
      verified[idx] = {
        absolutePath: item.absolutePath,
        name: path.basename(item.absolutePath),
        format: item.badge,
      };
    }
  }
  const workerCount = Math.min(VERIFY_CONCURRENCY, candidates.length);
  if (workerCount > 0) {
    await Promise.all(Array.from({ length: workerCount }, () => verifyWorker()));
  }

  const files = verified.filter(Boolean);

  files.sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
  );

  return { ok: true, files };
}

module.exports = {
  listArchivesInDirectory,
  isZipComicArchive,
  isRarComicArchive,
  MAX_ARCHIVE_SCAN_BYTES,
  MAX_SCAN_ENTRIES,
  MAX_ARCHIVE_RESULTS,
};

