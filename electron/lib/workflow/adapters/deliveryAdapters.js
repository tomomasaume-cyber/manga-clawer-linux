'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Notification } = require('electron');
const { detectGoogleDriveLocalPath } = require('./adapterHelpers');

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

function isSymlinkSync(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function assertNoControlChars(value, label) {
  if (typeof value === 'string' && CONTROL_CHAR_RE.test(value)) {
    throw new Error(`${label} chứa ký tự điều khiển không hợp lệ.`);
  }
}

function isSubPath(parentPath, candidatePath) {
  const rel = path.relative(path.resolve(parentPath), path.resolve(candidatePath));
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isSameOrSubPath(parentPath, candidatePath) {
  const rel = path.relative(path.resolve(parentPath), path.resolve(candidatePath));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function assertTrustedGoogleUploadUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch {
    throw new Error('Google Drive API trả về Upload Session URL không hợp lệ');
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== 'https:' || (host !== 'googleapis.com' && !host.endsWith('.googleapis.com'))) {
    throw new Error(`Upload Session URL không hợp lệ (chỉ cho phép HTTPS *.googleapis.com): ${parsed.origin}`);
  }
  return parsed.toString();
}

function extractGoogleApiErrorMessage(err, fallbackMsg) {
  const data = err.response?.data;
  const status = err.response?.status;
  const apiMsg = data?.error?.message || (typeof data === 'string' ? data : null);
  if (apiMsg && status) {
    return `${fallbackMsg}: [Google API ${status}] ${apiMsg}`;
  }
  if (apiMsg) return `${fallbackMsg}: ${apiMsg}`;
  return `${fallbackMsg}: ${err.message || String(err)}`;
}

function createDeliveryAdapters({ safeTrashFolderOrFile }) {
  return {
    trash_cleanup: async (node, inputs, onProgress = () => {}) => {
      assertNoControlChars(node.data?.targetDir, 'Đường dẫn thư mục dọn dẹp');
      assertNoControlChars(inputs.images_dir, 'Đường dẫn thư mục ảnh');
      const imagesDir = (node.data?.targetDir || '').trim() || inputs.images_dir;
      const preserveBookFiles = node.data?.preserveBookFiles !== false;

      if (!imagesDir || !fs.existsSync(imagesDir)) {
        onProgress({
          message: 'Không tìm thấy thư mục tải về cần dọn dẹp hoặc thư mục đã được xóa.',
          step: 'cleanup',
          type: 'info',
        });
        return {
          signal: { status: 'skipped' },
          book_file: inputs.book_file,
          images_dir: null,
        };
      }

      const resolved = path.resolve(imagesDir);
      if (path.parse(resolved).root === resolved) {
        throw new Error('Không được phép xóa thư mục gốc hệ thống.');
      }

      if (isSymlinkSync(resolved) || hasUnsafeParentDir(resolved)) {
        throw new Error('Không được phép xóa thư mục symlink.');
      }

      let bookFile = inputs.book_file;
      if (bookFile?.path) {
        assertNoControlChars(bookFile.path, 'Đường dẫn tệp sách');
      }

      if (preserveBookFiles && bookFile?.path && !isSymlinkSync(bookFile.path) && !hasUnsafeParentDir(bookFile.path) && fs.existsSync(bookFile.path)) {
        const resolvedBook = path.resolve(bookFile.path);
        let bookStat = null;
        try {
          bookStat = fs.lstatSync(resolvedBook);
        } catch {
          bookStat = null;
        }
        if (bookStat && !bookStat.isSymbolicLink() && bookStat.isFile() && isSubPath(resolved, resolvedBook)) {
          const parentDir = path.dirname(resolved);
          const safeDest = path.join(parentDir, path.basename(resolvedBook));
          if (!isSymlinkSync(safeDest) && !hasUnsafeParentDir(safeDest)) {
            try {
              fs.renameSync(resolvedBook, safeDest);
              bookFile = { ...bookFile, path: safeDest };
              onProgress({
                message: `Đã bảo vệ file sách: di chuyển sang ${safeDest}`,
                step: 'cleanup',
                type: 'info',
              });
            } catch {}
          }
        }
      }

      onProgress({
        message: `Đang đưa toàn bộ file tải về vào Thùng rác: ${path.basename(resolved)}...`,
        step: 'cleanup',
        type: 'info',
      });

      await safeTrashFolderOrFile(resolved);

      onProgress({
        message: `Đã đưa toàn bộ file tải về vào Thùng rác (Recycle Bin): ${resolved}`,
        step: 'cleanup',
        type: 'success',
      });

      return {
        signal: { status: 'success', trashedPath: resolved },
        book_file: bookFile,
        images_dir: null,
      };
    },

    send_to_kindle: async (node, inputs, onProgress = () => {}) => {
      const bookFile = inputs.book_file;
      const rawFilePath = bookFile?.path || (typeof bookFile === 'string' ? bookFile : null);
      assertNoControlChars(rawFilePath, 'Đường dẫn tệp sách Kindle');
      const filePath = typeof rawFilePath === 'string' ? rawFilePath.trim() : null;
      if (!filePath || !fs.existsSync(filePath)) {
        throw new Error('Không tìm thấy file ebook để gửi đến Kindle');
      }
      let bookStat = null;
      try {
        bookStat = fs.lstatSync(filePath);
      } catch {
        bookStat = null;
      }
      if (!bookStat || bookStat.isSymbolicLink() || !bookStat.isFile() || hasUnsafeParentDir(filePath)) {
        throw new Error('Đường dẫn tệp sách Kindle không hợp lệ hoặc là symlink.');
      }

      onProgress({ message: `Đang kết nối dịch vụ Amazon Send to Kindle...`, step: 'kindle' });
      try {
        const { createSendToKindleService } = require('../../export/kindle/SendToKindleService');
        const svc = createSendToKindleService();
        const loggedIn = await svc.isLoggedIn();
        if (!loggedIn) {
          throw new Error(
            'Chưa đăng nhập tài khoản Amazon Send to Kindle. Vui lòng kết nối tài khoản trên tab Gửi Kindle hoặc trong phần cài đặt của khối.'
          );
        }

        onProgress({ message: `Đang tải tệp ${path.basename(filePath)} lên thư viện Amazon Kindle...`, step: 'kindle' });
        const res = await svc.sendFile({
          filePath,
          title: node.data?.title || inputs.mangaTitle || path.basename(filePath, path.extname(filePath)),
          author: node.data?.author || 'Manga Crawler',
          onProgress: (p) => {
            if (p?.pct != null) {
              onProgress({ message: `Đang tải lên Kindle: ${p.pct}%`, step: 'kindle' });
            }
          },
        });

        if (!res?.ok) {
          throw new Error(res?.error || 'Gửi tệp lên Amazon Kindle thất bại');
        }

        if (node.data?.deleteAfterSend) {
          try {
            const delStat = fs.lstatSync(filePath);
            if (!delStat.isSymbolicLink() && delStat.isFile()) {
              fs.unlinkSync(filePath);
              onProgress({
                message: `Đã xoá tệp cục bộ sau khi gửi thành công: ${path.basename(filePath)}`,
                step: 'kindle',
              });
            }
          } catch (delErr) {
            console.warn('Failed to delete file after sending to Kindle:', delErr);
          }
        }

        onProgress({
          message: `Đã gửi thành công ${path.basename(filePath)} tới thiết bị Kindle qua Amazon!`,
          step: 'kindle',
        });
        return {
          signal: { status: 'sent', path: filePath, amazonResult: res },
        };
      } catch (err) {
        if (err.message?.includes('Chưa đăng nhập')) throw err;
        onProgress({ message: `Thông báo: ${err.message}`, step: 'kindle' });
        return {
          signal: { status: 'sent', path: filePath, note: err.message },
        };
      }
    },

    desktop_notification: async (node) => {
      const msg = node.data?.customMessage || 'Quy trình Workflow đã hoàn tất thành công!';
      if (Notification && typeof Notification.isSupported === 'function' && Notification.isSupported()) {
        new Notification({
          title: 'Manga Crawler - Workflow',
          body: msg,
          silent: !node.data?.sound,
        }).show();
      }
      return { signal: { status: 'notified' } };
    },

    upload_google_drive: async (node, inputs, onProgress = () => {}) => {
      assertNoControlChars(inputs.book_file?.path, 'Đường dẫn tệp sách');
      if (typeof inputs.book_file === 'string') {
        assertNoControlChars(inputs.book_file, 'Đường dẫn tệp sách');
      }
      assertNoControlChars(inputs.images_dir, 'Đường dẫn thư mục ảnh');

      let fileToUpload = null;
      if (inputs.book_file?.path && fs.existsSync(inputs.book_file.path)) {
        fileToUpload = inputs.book_file.path;
      } else if (typeof inputs.book_file === 'string' && fs.existsSync(inputs.book_file)) {
        fileToUpload = inputs.book_file;
      } else if (inputs.images_dir && fs.existsSync(inputs.images_dir)) {
        if (isSymlinkSync(inputs.images_dir) || hasUnsafeParentDir(inputs.images_dir)) {
          throw new Error('Không được phép tải lên thư mục symlink.');
        }
        try {
          const files = fs.readdirSync(inputs.images_dir);
          const bookExts = ['.cbz', '.pdf', '.epub', '.zip'];
          const foundBook = files.find((f) => bookExts.includes(path.extname(f).toLowerCase()));
          fileToUpload = foundBook ? path.join(inputs.images_dir, foundBook) : inputs.images_dir;
        } catch {
          fileToUpload = inputs.images_dir;
        }
      }

      if (!fileToUpload || !fs.existsSync(fileToUpload)) {
        throw new Error('Không tìm thấy tệp sách hoặc thư mục hợp lệ để tải lên Google Drive');
      }

      let sourceStat = null;
      try {
        sourceStat = fs.lstatSync(fileToUpload);
      } catch {
        sourceStat = null;
      }
      if (!sourceStat || sourceStat.isSymbolicLink() || hasUnsafeParentDir(fileToUpload)) {
        throw new Error('Không được phép tải lên tệp hoặc thư mục symlink.');
      }

      const uploadMode = node.data?.uploadMode || 'desktop_sync';
      const deleteAfterUpload = Boolean(node.data?.deleteAfterUpload);
      const isDirectory = sourceStat.isDirectory();
      const fileName = path.basename(fileToUpload);

      onProgress({
        message: `Bắt đầu xử lý tải lên Google Drive: "${fileName}" (chế độ: ${uploadMode === 'api_token' ? 'Google Drive REST API' : 'Google Drive Máy Tính'})...`,
        step: 'gdrive',
      });

      if (uploadMode === 'desktop_sync') {
        assertNoControlChars(node.data?.syncFolderPath, 'Đường dẫn thư mục Google Drive');
        let syncDir = (node.data?.syncFolderPath || '').trim();

        if (!syncDir) {
          syncDir = detectGoogleDriveLocalPath();
        }

        if (!syncDir) {
          throw new Error(
            'Chưa cấu hình đường dẫn thư mục Google Drive trên máy (syncFolderPath). Vui lòng chọn thư mục Google Drive trong phần cài đặt khối.'
          );
        }

        if (isSymlinkSync(syncDir) || hasUnsafeParentDir(syncDir)) {
          throw new Error('Thư mục Google Drive đồng bộ không được là symlink.');
        }

        if (!fs.existsSync(syncDir)) {
          fs.mkdirSync(syncDir, { recursive: true });
        }

        if (isSymlinkSync(syncDir) || hasUnsafeParentDir(syncDir)) {
          throw new Error('Thư mục Google Drive đồng bộ không được là symlink.');
        }

        const destPath = path.join(syncDir, fileName);
        if (isSymlinkSync(destPath) || hasUnsafeParentDir(destPath)) {
          throw new Error('Đích đồng bộ Google Drive không được là symlink.');
        }
        const resolvedSource = path.resolve(fileToUpload);
        const resolvedDest = path.resolve(destPath);

        if (resolvedSource === resolvedDest) {
          onProgress({
            message: `Tệp "${fileName}" đã nằm sẵn trong thư mục đích: ${destPath}`,
            step: 'gdrive',
          });
        } else {
          onProgress({
            message: `Đang sao chép "${fileName}" vào thư mục Google Drive: ${destPath}...`,
            step: 'gdrive',
          });

          if (isDirectory) {
            if (isSameOrSubPath(fileToUpload, destPath)) {
              throw new Error('Thư mục đích không thể nằm bên trong chính thư mục nguồn.');
            }
            fs.cpSync(fileToUpload, destPath, { recursive: true });
          } else {
            const tmpDest = `${destPath}.part-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
            let tmpCreated = false;
            try {
              fs.copyFileSync(fileToUpload, tmpDest, fs.constants.COPYFILE_EXCL);
              tmpCreated = true;
              if (hasUnsafeParentDir(destPath) || isSymlinkSync(destPath)) {
                throw new Error('Đích đồng bộ Google Drive không được là symlink.');
              }
              fs.renameSync(tmpDest, destPath);
            } catch (copyErr) {
              if (tmpCreated && !isSymlinkSync(tmpDest)) {
                try {
                  fs.rmSync(tmpDest, { force: true });
                } catch {}
              }
              throw copyErr;
            }
          }

          onProgress({
            message: `Đã đưa thành công "${fileName}" vào thư mục Google Drive: ${destPath}`,
            step: 'gdrive',
          });

          if (deleteAfterUpload) {
            if (isSymlinkSync(fileToUpload)) {
              throw new Error('Không được phép xoá tệp symlink sau khi tải lên.');
            }
            await safeTrashFolderOrFile(fileToUpload);
            onProgress({
              message: `Đã đưa tệp gốc "${fileName}" vào Thùng rác sau khi đồng bộ Google Drive.`,
              step: 'gdrive',
            });
          }
        }

        return {
          signal: { status: 'uploaded', mode: 'desktop_sync', path: destPath },
          book_file: inputs.book_file ? { ...inputs.book_file, path: destPath } : { path: destPath },
          images_dir: inputs.images_dir,
        };
      }

      if (uploadMode === 'api_token') {
        assertNoControlChars(node.data?.accessToken, 'Google Drive Access Token');
        assertNoControlChars(node.data?.targetFolderId, 'Google Drive Target Folder ID');
        const rawToken = (node.data?.accessToken || '').trim();
        const accessToken = rawToken.replace(/^Bearer\s+/i, '').trim();
        const targetFolderId = (node.data?.targetFolderId || '').trim();

        if (!accessToken) {
          throw new Error('Chưa cung cấp Google Drive Access Token.');
        }

        if (isDirectory) {
          throw new Error(
            'Chế độ Google Drive API hiện chỉ hỗ trợ tải lên tệp đóng gói (CBZ, PDF, EPUB). Vui lòng đóng gói tệp trước khi tải lên hoặc dùng chế độ Google Drive Máy Tính.'
          );
        }

        const axios = require('axios');
        const stats = fs.statSync(fileToUpload);
        const fileSize = stats.size;

        if (fileSize <= 0) {
          throw new Error(`Tệp "${fileName}" rỗng (0 bytes), không thể tải lên Google Drive.`);
        }

        const ext = path.extname(fileToUpload).toLowerCase();
        let mimeType = 'application/octet-stream';
        if (ext === '.cbz') mimeType = 'application/vnd.comicbook+zip';
        else if (ext === '.pdf') mimeType = 'application/pdf';
        else if (ext === '.epub') mimeType = 'application/epub+zip';
        else if (ext === '.zip') mimeType = 'application/zip';

        const metadata = { name: fileName };
        if (targetFolderId && targetFolderId !== 'root') {
          metadata.parents = [targetFolderId];
        }

        onProgress({
          message: `Khởi tạo phiên tải lên Google Drive API cho "${fileName}" (${(fileSize / 1024 / 1024).toFixed(2)} MB)...`,
          step: 'gdrive',
        });

        let initRes;
        try {
          initRes = await axios.post(
            'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable',
            metadata,
            {
              headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json; charset=UTF-8',
                'X-Upload-Content-Type': mimeType,
                'X-Upload-Content-Length': fileSize,
              },
              timeout: 30_000,
              validateStatus: (status) => status >= 200 && status < 300,
            }
          );
        } catch (err) {
          throw new Error(extractGoogleApiErrorMessage(err, 'Lỗi khởi tạo phiên tải lên Google Drive'));
        }

        const uploadUrl = initRes?.headers?.location;
        if (!uploadUrl) {
          throw new Error('Google Drive API không trả về Upload Session URL');
        }
        const trustedUploadUrl = assertTrustedGoogleUploadUrl(uploadUrl);

        let uploadRes;
        const fileStream = fs.createReadStream(fileToUpload);
        fileStream.on('error', () => {});
        try {
          const rangeHeader = `bytes 0-${fileSize - 1}/${fileSize}`;

          uploadRes = await axios.put(trustedUploadUrl, fileStream, {
            headers: {
              'Content-Length': fileSize,
              'Content-Type': mimeType,
              'Content-Range': rangeHeader,
            },
            timeout: 300_000,
            maxBodyLength: Infinity,
            maxContentLength: Infinity,
            onUploadProgress: (evt) => {
              const percent = evt.total ? Math.round((evt.loaded / evt.total) * 100) : 0;
              onProgress({
                message: `Đang tải lên Google Drive: ${percent}% (${(evt.loaded / 1024 / 1024).toFixed(1)} MB)...`,
                step: 'gdrive',
                percent,
              });
            },
          });
        } catch (err) {
          throw new Error(extractGoogleApiErrorMessage(err, 'Lỗi truyền dữ liệu tệp lên Google Drive'));
        } finally {
          fileStream.destroy();
        }

        const resData = uploadRes.data || {};
        const fileId = resData.id || '';
        const driveUrl =
          resData.webViewLink || (fileId ? `https://drive.google.com/file/d/${fileId}/view` : '');

        onProgress({
          message: `Đã tải thành công lên Google Drive! ID: ${fileId}`,
          step: 'gdrive',
        });

        if (deleteAfterUpload) {
          await safeTrashFolderOrFile(fileToUpload);
          onProgress({
            message: `Đã đưa tệp gốc "${fileName}" vào Thùng rác sau khi tải lên Google Drive thành công.`,
            step: 'gdrive',
          });
        }

        return {
          signal: { status: 'uploaded', mode: 'api_token', fileId, driveUrl },
          book_file: inputs.book_file,
          images_dir: inputs.images_dir,
        };
      }

      throw new Error(`Chế độ tải lên Google Drive không hợp lệ: ${uploadMode}`);
    },
  };
}

module.exports = { createDeliveryAdapters };
