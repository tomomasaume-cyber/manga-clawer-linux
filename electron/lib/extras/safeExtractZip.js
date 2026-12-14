'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const stream = require('stream');
const { promisify } = require('util');
const yauzl = require('yauzl');

const openZip = promisify(yauzl.open);
const pipeline = promisify(stream.pipeline);

const MAX_ENTRIES = 50_000;
const MAX_FILE_BYTES = 512 * 1024 * 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_SYMLINK_BYTES = 4096;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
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

function isWithinTargetDir(targetDir, candidatePath) {
  const rel = path.relative(targetDir, candidatePath);
  return Boolean(
    rel === ''
      || (rel !== '..'
        && !rel.startsWith(`..${path.sep}`)
        && !rel.startsWith('../')
        && !rel.startsWith('..\\')
        && !path.isAbsolute(rel))
  );
}

function assertSafeSymlinkTarget(targetDir, dest, rawLink) {
  const cleanLink = String(rawLink || '').replace(/\0+$/, '').trim();
  if (
    !cleanLink
    || cleanLink.includes('\0')
    || path.isAbsolute(cleanLink)
    || /^[a-zA-Z]:[\\/]/.test(cleanLink)
  ) {
    throw new Error(`Out of bound symlink target "${cleanLink}" for "${dest}"`);
  }
  const resolvedTarget = path.resolve(path.dirname(dest), cleanLink);
  if (!isWithinTargetDir(targetDir, resolvedTarget)) {
    throw new Error(`Out of bound symlink target "${cleanLink}" for "${dest}"`);
  }
  return { cleanLink, targetPath: resolvedTarget };
}

/**
 * Trích xuất an toàn file .zip sang thư mục đích,
 * tự động xử lý fallback cho symbolic link khi chạy trên Windows không có quyền Admin/Developer Mode.
 *
 * @param {string} zipPath - Đường dẫn file zip
 * @param {object} opts
 * @param {string} opts.dir - Thư mục đích tuyệt đối
 * @param {(entry: object) => void} [opts.onEntry]
 * @param {(progress: {percent: number, current: number, total: number, fileName: string}) => void} [opts.onProgress]
 * @returns {Promise<void>}
 */
async function safeExtractZip(zipPath, opts) {
  if (typeof zipPath !== 'string' || CONTROL_CHAR_RE.test(zipPath) || !zipPath.trim()) {
    throw new Error('zipPath must be a valid path');
  }
  if (!opts || typeof opts.dir !== 'string' || CONTROL_CHAR_RE.test(opts.dir) || !opts.dir.trim()) {
    throw new Error('opts.dir must be specified');
  }
  const cleanZipPath = zipPath.trim();
  const cleanDir = opts.dir.trim();
  if (!path.isAbsolute(cleanDir)) {
    throw new Error('Target directory is expected to be absolute');
  }

  if (hasUnsafeParentDir(cleanZipPath)) {
    throw new Error('zipPath cannot have a symlinked ancestor directory');
  }
  const zipStat = await fs.promises.lstat(cleanZipPath);
  if (zipStat.isSymbolicLink() || !zipStat.isFile()) {
    throw new Error('zipPath must be a regular non-symlink file');
  }
  if (hasUnsafeParentDir(cleanDir)) {
    throw new Error('Target directory cannot have a symlinked ancestor directory');
  }

  try {
    const preDirStat = await fs.promises.lstat(cleanDir);
    if (preDirStat.isSymbolicLink() || !preDirStat.isDirectory()) {
      throw new Error('Target directory cannot be a symlink or non-directory');
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }

  const maxEntries = Number.isInteger(opts.maxEntries) && opts.maxEntries > 0 ? opts.maxEntries : MAX_ENTRIES;
  const maxFileBytes = Number.isInteger(opts.maxFileBytes) && opts.maxFileBytes > 0 ? opts.maxFileBytes : MAX_FILE_BYTES;
  const maxTotalBytes = Number.isInteger(opts.maxTotalBytes) && opts.maxTotalBytes > 0 ? opts.maxTotalBytes : MAX_TOTAL_BYTES;

  await fs.promises.mkdir(cleanDir, { recursive: true });
  const postDirStat = await fs.promises.lstat(cleanDir);
  if (postDirStat.isSymbolicLink() || !postDirStat.isDirectory()) {
    throw new Error('Target directory cannot be a symlink or non-directory');
  }
  const targetDir = await fs.promises.realpath(cleanDir);

  const zipfile = await openZip(cleanZipPath, { lazyEntries: true });
  const totalEntries = zipfile.entryCount || 0;
  if (totalEntries > maxEntries) {
    zipfile.close();
    throw new Error(`Archive exceeds maximum allowed entry count (${maxEntries})`);
  }
  let processedEntries = 0;
  let seenEntries = 0;
  let totalExtractedBytes = 0;

  const deferredSymlinks = [];
  let canceled = false;

  const failAndClose = (reject, err) => {
    if (canceled) return;
    canceled = true;
    try {
      zipfile.close();
    } catch (_) {}
    reject(err);
  };

  return new Promise((resolve, reject) => {
    zipfile.on('error', (err) => {
      canceled = true;
      reject(err);
    });

    zipfile.on('close', async () => {
      if (canceled) return;
      try {
        // Xử lý các symlink bị hoãn do lỗi EPERM trên Windows hoặc fallback sao chép file
        for (const item of deferredSymlinks) {
          const { dest, link, isCliBin } = item;
          const { cleanLink, targetPath } = assertSafeSymlinkTarget(targetDir, dest, link);

          try {
            // Xóa file/symlink đích cũ nếu đã tồn tại để tránh EEXIST / EPERM khi copy đè
            try {
              fs.rmSync(dest, { recursive: true, force: true });
            } catch (_) {}

            if (fs.existsSync(targetPath)) {
              const realTarget = fs.realpathSync(targetPath);
              if (!isWithinTargetDir(targetDir, realTarget)) {
                throw new Error(`Out of bound symlink target "${cleanLink}" for "${dest}"`);
              }
              const stat = fs.statSync(targetPath);
              if (stat.isDirectory()) {
                try {
                  fs.symlinkSync(targetPath, dest, 'junction');
                } catch {
                  fs.cpSync(targetPath, dest, { recursive: true });
                }
              } else {
                fs.copyFileSync(targetPath, dest);
              }
            } else {
              // Đối với các symlink CLI wrapper trong .bin, nếu target không tồn tại thì an tâm bỏ qua
              if (!isCliBin) {
                console.warn(`[safeExtractZip] Target file does not exist, skipping non-fatal link: ${cleanLink} -> ${dest}`);
              }
            }
          } catch (copyErr) {
            if (copyErr && /Out of bound/i.test(copyErr.message || '')) {
              throw copyErr;
            }
            console.warn(`[safeExtractZip] Warning: fallback copy for symlink failed (${copyErr.message}): ${cleanLink} -> ${dest}`);
          }
        }
        resolve();
      } catch (err) {
        reject(err);
      }
    });

    zipfile.on('entry', async (entry) => {
      if (canceled) return;

      // Bỏ qua metadata __MACOSX
      if (entry.fileName.startsWith('__MACOSX/')) {
        processedEntries++;
        return zipfile.readEntry();
      }

      try {
        seenEntries++;
        if (seenEntries > maxEntries) {
          throw new Error(`Archive exceeds maximum allowed entry count (${maxEntries})`);
        }

        const rawName = String(entry.fileName || '');
        if (
          CONTROL_CHAR_RE.test(rawName) ||
          rawName.startsWith('/') ||
          rawName.startsWith('\\') ||
          /^[a-zA-Z]:[\\/]/.test(rawName) ||
          rawName.split(/[\\/]/).includes('..')
        ) {
          throw new Error(`Out of bound path "${entry.fileName}" found while processing archive`);
        }

        const dest = path.resolve(targetDir, rawName);
        if (!isWithinTargetDir(targetDir, dest)) {
          throw new Error(`Out of bound path "${dest}" found while processing file ${entry.fileName}`);
        }

        const mode = (entry.externalFileAttributes >> 16) & 0xFFFF;
        const IFMT = 61440;
        const IFDIR = 16384;
        const IFLNK = 40960;
        const isSymlink = (mode & IFMT) === IFLNK;
        let isDir = (mode & IFMT) === IFDIR;

        if (!isDir && entry.fileName.endsWith('/')) {
          isDir = true;
        }
        const madeBy = entry.versionMadeBy >> 8;
        if (!isDir) {
          isDir = (madeBy === 0 && entry.externalFileAttributes === 16);
        }

        const destDir = isDir ? dest : path.dirname(dest);
        await fs.promises.mkdir(destDir, { recursive: true });

        // Bảo vệ chống tấn công ZipSlip (Path Traversal qua symlink directory)
        const canonicalDestDir = await fs.promises.realpath(destDir);
        if (!isWithinTargetDir(targetDir, canonicalDestDir)) {
          throw new Error(`Out of bound path "${canonicalDestDir}" found while processing file ${entry.fileName}`);
        }

        if (opts.onEntry) {
          opts.onEntry(entry);
        }

        if (isDir) {
          processedEntries++;
          if (opts.onProgress && totalEntries > 0) {
            opts.onProgress({
              percent: Math.round((processedEntries / totalEntries) * 100),
              current: processedEntries,
              total: totalEntries,
              fileName: entry.fileName,
            });
          }
          return zipfile.readEntry();
        }

        if (!isSymlink) {
          if (entry.uncompressedSize > maxFileBytes) {
            throw new Error(`Archive file "${entry.fileName}" exceeds maxFileBytes (${maxFileBytes})`);
          }
          if (totalExtractedBytes + entry.uncompressedSize > maxTotalBytes) {
            throw new Error(`Archive exceeds maxTotalBytes (${maxTotalBytes})`);
          }
        }

        zipfile.openReadStream(entry, async (streamErr, readStream) => {
          if (streamErr) {
            return failAndClose(reject, streamErr);
          }

          if (isSymlink) {
            const chunks = [];
            let symlinkBytes = 0;
            readStream.on('data', (chunk) => {
              if (canceled) return;
              symlinkBytes += chunk.length;
              if (symlinkBytes > MAX_SYMLINK_BYTES) {
                failAndClose(reject, new Error(`Symlink target exceeds maximum allowed length (${MAX_SYMLINK_BYTES})`));
                readStream.destroy();
                return;
              }
              chunks.push(chunk);
            });
            readStream.on('end', async () => {
              if (canceled) return;
              try {
                const rawLink = Buffer.concat(chunks).toString('utf8');
                const { cleanLink } = assertSafeSymlinkTarget(targetDir, dest, rawLink);

                const isCliBin = entry.fileName.includes('/.bin/') ||
                                 entry.fileName.includes('\\.bin\\') ||
                                 entry.fileName.endsWith('/.bin') ||
                                 entry.fileName.endsWith('\\.bin') ||
                                 dest.includes(path.sep + '.bin' + path.sep);

                if (process.platform === 'win32') {
                  // Trên Windows, người dùng thông thường không có Developer Mode / quyền SeCreateSymbolicLinkPrivilege.
                  // Việc gọi fs.promises.symlink chắc chắn sẽ văng EPERM và có nguy cơ để lại handle khoá file rỗng.
                  // Chúng tôi đưa thẳng vào deferredSymlinks để sao chép file/junction sau khi trích xuất xong toàn bộ archive.
                  deferredSymlinks.push({ dest, link: cleanLink, isCliBin });
                } else {
                  try {
                    // Thử tạo native symlink trước trên POSIX (macOS / Linux)
                    await fs.promises.symlink(cleanLink, dest);
                  } catch (symlinkErr) {
                    deferredSymlinks.push({ dest, link: cleanLink, isCliBin });
                  }
                }

                processedEntries++;
                if (opts.onProgress && totalEntries > 0) {
                  opts.onProgress({
                    percent: Math.round((processedEntries / totalEntries) * 100),
                    current: processedEntries,
                    total: totalEntries,
                    fileName: entry.fileName,
                  });
                }
                zipfile.readEntry();
              } catch (symlinkProcErr) {
                failAndClose(reject, symlinkProcErr);
              }
            });

            readStream.on('error', (err) => {
              failAndClose(reject, err);
            });
          } else {
            try {
              const st = await fs.promises.lstat(dest).catch(() => null);
              if (st && st.isDirectory()) {
                throw new Error(`Refusing to overwrite directory with file: ${entry.fileName}`);
              }
              if (st && (st.isSymbolicLink() || st.isFile())) {
                await fs.promises.unlink(dest);
              }

              const procMode = getExtractedMode(mode, false);
              const writeStream = fs.createWriteStream(dest, { flags: 'wx', mode: procMode });
              let fileBytes = 0;
              const limiter = new stream.Transform({
                transform(chunk, _enc, cb) {
                  fileBytes += chunk.length;
                  totalExtractedBytes += chunk.length;
                  if (fileBytes > maxFileBytes) {
                    return cb(new Error(`Archive file "${entry.fileName}" exceeds maxFileBytes (${maxFileBytes})`));
                  }
                  if (totalExtractedBytes > maxTotalBytes) {
                    return cb(new Error(`Archive exceeds maxTotalBytes (${maxTotalBytes})`));
                  }
                  cb(null, chunk);
                },
              });

              await pipeline(readStream, limiter, writeStream);
              processedEntries++;
              if (opts.onProgress && totalEntries > 0) {
                opts.onProgress({
                  percent: Math.round((processedEntries / totalEntries) * 100),
                  current: processedEntries,
                  total: totalEntries,
                  fileName: entry.fileName,
                });
              }
              zipfile.readEntry();
            } catch (err) {
              readStream.destroy();
              await fs.promises.unlink(dest).catch(() => {});
              failAndClose(reject, err);
            }
          }
        });
      } catch (err) {
        failAndClose(reject, err);
      }
    });

    zipfile.readEntry();
  });
}

function getExtractedMode(entryMode, isDir) {
  let mode = entryMode;
  if (mode === 0) {
    return isDir ? 0o755 : 0o644;
  }
  return mode & 0o777;
}

module.exports = {
  safeExtractZip,
  MAX_ENTRIES,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  MAX_SYMLINK_BYTES,
};
