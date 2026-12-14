'use strict';

/**
 * SendToKindleService — orchestrates: ensure login → prepare files →
 * upload each part to Amazon → report progress. One prepared part = one Kindle
 * document (all of the user's devices sync it from the library).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { KindleAuthSession, SessionExpiredError } = require('./KindleAuthSession');
const { createUploadClient } = require('./KindleUploadClient');
const { prepareKindleFiles: defaultPrepare } = require('./prepareKindleFiles');
const { MAX_UPLOAD_BYTES, extensionOf } = require('./kindleContentTypes');

/** Ready files allowed on the hub tab (no convert). */
const READY_FILE_EXTS = new Set(['pdf', 'epub']);
const MAX_SEND_PARTS = 100;
const MAX_TITLE_LENGTH = 256;
const MAX_AUTHOR_LENGTH = 128;

/** Amazon Personal Documents console (newest first). */
const AMAZON_PDOCS_URL =
  'https://www.amazon.com/hz/mycd/digital-console/contentlist/pdocs/dateDsc/';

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

function isSafePathString(p) {
  return typeof p === 'string' && !CONTROL_CHAR_RE.test(p) && p.trim().length > 0;
}

function sanitizeMetaText(value, maxLen) {
  if (value === undefined || value === null) return '';
  return String(value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function makeTempDir(root) {
  if (root !== undefined && (!isSafePathString(root) || isSymlinkSync(root.trim()) || hasUnsafeParentDir(root.trim()))) {
    throw new Error('Invalid tempRoot: symlink');
  }
  const base = root ? root.trim() : path.join(os.tmpdir(), 'send-to-kindle');
  if (isSymlinkSync(base) || hasUnsafeParentDir(base)) {
    throw new Error('Invalid tempRoot: symlink');
  }
  const dir = path.join(base, `job-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function fileSizeBytes(filePath) {
  try {
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

function cleanupDir(dir) {
  try {
    if (dir && !isSymlinkSync(dir) && !hasUnsafeParentDir(dir) && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    /* ignore */
  }
}

/**
 * @param {object} [deps]
 * @param {import('./KindleAuthSession').KindleAuthSession} [deps.auth]
 * @param {{ uploadFile: Function }} [deps.uploadClient]
 * @param {Function} [deps.prepareKindleFiles]
 * @param {object} [deps.electron]
 */
function createSendToKindleService(deps = {}) {
  const safeDeps = deps && typeof deps === 'object' ? deps : {};
  const auth = safeDeps.auth || new KindleAuthSession(safeDeps.electron);
  const uploadClient = safeDeps.uploadClient || createUploadClient({ auth, electron: safeDeps.electron });
  const prepare = safeDeps.prepareKindleFiles || defaultPrepare;

  function isLoggedIn() {
    return auth.isLoggedIn();
  }
  function login() {
    return auth.login();
  }
  function logout() {
    return auth.logout();
  }
  function getAccountLabel() {
    return auth.getAccountLabel();
  }

  /**
   * @param {object} params
   * @param {string} params.absoluteMangaDir
   * @param {string} params.mangaTitle
   * @param {Array} params.chapters
   * @param {string} [params.title]
   * @param {string} [params.author]
   * @param {'epub'|'pdf'} [params.format]
   * @param {object} params.chapterFolderFormat
   * @param {boolean} [params.rotateDoublePage]
   * @param {boolean} [params.pdfSeamless]
   * @param {boolean} [params.deleteLocalAfterUpload=true]
   * @param {(p: object) => void} [params.onProgress]
   * @returns {Promise<object>}
   */
  async function send(params) {
    if (!params || typeof params !== 'object') {
      return { ok: false, error: 'Tham số không hợp lệ.', amazonLibraryUrl: AMAZON_PDOCS_URL };
    }
    const onProgress = typeof params.onProgress === 'function' ? params.onProgress : () => {};
    const deleteLocalAfterUpload = params.deleteLocalAfterUpload !== false;

    if (!(await auth.isLoggedIn())) {
      return { ok: false, needLogin: true };
    }

    let tempDir;
    try {
      tempDir = makeTempDir(safeDeps.tempRoot);
    } catch (e) {
      return {
        ok: false,
        error: String(e?.message || e),
        amazonLibraryUrl: AMAZON_PDOCS_URL,
      };
    }
    /** When true, leave prepared files on disk for the user. */
    let keepLocal = false;

    try {
      const prep = await prepare(
        {
          absoluteMangaDir: params.absoluteMangaDir,
          mangaTitle: params.mangaTitle,
          chapters: params.chapters,
          chapterFolderFormat: params.chapterFolderFormat,
          rotateDoublePage: params.rotateDoublePage,
          pdfSeamless: params.pdfSeamless,
          format: params.format,
          author: params.author,
          outputDir: tempDir,
          onProgress: (p) => {
            const total = p && p.total ? p.total : 0;
            const done = p && p.done ? p.done : 0;
            onProgress({
              phase: 'prepare',
              pct: total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0,
              label: (p && p.label) || '',
            });
          },
        },
        {
          exportChaptersToPdf: safeDeps.exportChaptersToPdf,
          exportChaptersToEpub: safeDeps.exportChaptersToEpub,
        }
      );

      if (!prep || !prep.ok) {
        return { ok: false, error: prep?.error || 'Chuẩn bị file thất bại.', amazonLibraryUrl: AMAZON_PDOCS_URL };
      }

      const files = Array.isArray(prep.files) ? prep.files : [];
      if (files.length > MAX_SEND_PARTS) {
        return {
          ok: false,
          error: `Vượt quá giới hạn tối đa ${MAX_SEND_PARTS} phần mỗi lần gửi Kindle.`,
          amazonLibraryUrl: AMAZON_PDOCS_URL,
        };
      }
      const totalParts = files.length;
      const results = [];
      const baseTitle = sanitizeMetaText(params.title || params.mangaTitle, MAX_TITLE_LENGTH);
      const safeAuthor = sanitizeMetaText(params.author, MAX_AUTHOR_LENGTH) || undefined;

      for (let i = 0; i < files.length; i += 1) {
        const filePath = files[i];
        if (!isSafePathString(filePath) || isSymlinkSync(filePath.trim()) || hasUnsafeParentDir(filePath.trim())) {
          results.push({
            name: typeof filePath === 'string' && !CONTROL_CHAR_RE.test(filePath) ? path.basename(filePath.trim()) : '',
            localPath: String(filePath || ''),
            sizeBytes: 0,
            ok: false,
            error: 'Đường dẫn file không hợp lệ.',
          });
          continue;
        }
        const safeFilePath = filePath.trim();
        const name = path.basename(safeFilePath);
        const sizeBytes = fileSizeBytes(safeFilePath);
        const partIndex = i + 1;
        const emitUpload = (pct) =>
          onProgress({
            phase: 'upload',
            partIndex,
            totalParts,
            pct,
            label: name,
            sizeBytes,
          });
        emitUpload(0);

        const partTitle =
          totalParts > 1
            ? sanitizeMetaText(`${baseTitle} (${partIndex}/${totalParts})`, MAX_TITLE_LENGTH)
            : baseTitle;

        const runUpload = () =>
          uploadClient.uploadFile({
            filePath: safeFilePath,
            title: partTitle,
            author: safeAuthor,
            onProgress: emitUpload,
          });

        try {
          let res;
          try {
            res = await runUpload();
          } catch (e) {
            if (e instanceof SessionExpiredError || e?.code === 'SESSION_EXPIRED') {
              const relogged = await auth.login();
              if (!relogged) {
                keepLocal = !deleteLocalAfterUpload;
                return {
                  ok: false,
                  needLogin: true,
                  results,
                  amazonLibraryUrl: AMAZON_PDOCS_URL,
                  outputDir: keepLocal ? tempDir : undefined,
                  deletedLocal: !keepLocal,
                };
              }
              res = await runUpload();
            } else {
              throw e;
            }
          }
          results.push({
            name,
            localPath: filePath,
            sizeBytes,
            ok: Boolean(res?.ok),
            error: res?.ok ? undefined : res?.error,
          });
        } catch (e) {
          results.push({
            name,
            localPath: filePath,
            sizeBytes,
            ok: false,
            error: String(e?.message || e),
          });
        }
      }

      keepLocal = !deleteLocalAfterUpload;
      const allOk = results.every((r) => r.ok);
      return {
        ok: allOk,
        results,
        amazonLibraryUrl: AMAZON_PDOCS_URL,
        outputDir: keepLocal ? tempDir : undefined,
        deletedLocal: !keepLocal,
      };
    } catch (e) {
      return {
        ok: false,
        error: String(e?.message || e),
        amazonLibraryUrl: AMAZON_PDOCS_URL,
      };
    } finally {
      if (!keepLocal) cleanupDir(tempDir);
    }
  }

  /**
   * Upload one already-prepared EPUB/PDF (hub tab / ready files).
   * @param {object} params
   * @param {string} params.filePath
   * @param {string} [params.title]
   * @param {string} [params.author]
   * @param {(p: object) => void} [params.onProgress]
   */
  async function sendFile(params) {
    if (!params || typeof params !== 'object') {
      return { ok: false, error: 'Tham số không hợp lệ.', amazonLibraryUrl: AMAZON_PDOCS_URL };
    }
    const onProgress = typeof params.onProgress === 'function' ? params.onProgress : () => {};
    if (!isSafePathString(params.filePath)) {
      return {
        ok: false,
        error: typeof params.filePath === 'string' && params.filePath.includes('\0')
          ? 'Đường dẫn file không hợp lệ.'
          : 'Thiếu đường dẫn file.',
        amazonLibraryUrl: AMAZON_PDOCS_URL,
      };
    }
    const filePath = params.filePath.trim();
    if (hasUnsafeParentDir(filePath)) {
      return {
        ok: false,
        error: 'Đường dẫn file không hợp lệ (symlink).',
        amazonLibraryUrl: AMAZON_PDOCS_URL,
      };
    }

    if (!(await auth.isLoggedIn())) {
      return { ok: false, needLogin: true };
    }
    let st;
    try {
      st = fs.lstatSync(filePath);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return {
          ok: false,
          error: `Không tìm thấy file: ${path.basename(filePath)}`,
          amazonLibraryUrl: AMAZON_PDOCS_URL,
        };
      }
      return {
        ok: false,
        error: `Không đọc được file: ${path.basename(filePath)}`,
        amazonLibraryUrl: AMAZON_PDOCS_URL,
      };
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      return {
        ok: false,
        error: 'Đường dẫn không phải là tệp tin hợp lệ.',
        amazonLibraryUrl: AMAZON_PDOCS_URL,
      };
    }
    if (st.size <= 0) {
      return {
        ok: false,
        error: 'File rỗng, không thể gửi lên Kindle.',
        amazonLibraryUrl: AMAZON_PDOCS_URL,
      };
    }

    const ext = extensionOf(filePath);
    if (!READY_FILE_EXTS.has(ext)) {
      return {
        ok: false,
        error: 'Chỉ hỗ trợ file EPUB hoặc PDF.',
        amazonLibraryUrl: AMAZON_PDOCS_URL,
      };
    }

    const sizeBytes = fileSizeBytes(filePath);
    if (sizeBytes > MAX_UPLOAD_BYTES) {
      return {
        ok: false,
        error: `File vượt quá giới hạn 200MB của Kindle: ${path.basename(filePath)}`,
        amazonLibraryUrl: AMAZON_PDOCS_URL,
      };
    }

    const name = path.basename(filePath);
    const title =
      sanitizeMetaText(params.title, MAX_TITLE_LENGTH) ||
      sanitizeMetaText(name.replace(/\.[^.]+$/, ''), MAX_TITLE_LENGTH) ||
      sanitizeMetaText(name, MAX_TITLE_LENGTH);
    const author = sanitizeMetaText(params.author, MAX_AUTHOR_LENGTH) || undefined;

    const emitUpload = (pct) =>
      onProgress({
        phase: 'upload',
        partIndex: 1,
        totalParts: 1,
        pct,
        label: name,
        sizeBytes,
      });
    emitUpload(0);

    const runUpload = () =>
      uploadClient.uploadFile({
        filePath,
        title,
        author,
        onProgress: emitUpload,
      });

    try {
      let res;
      try {
        res = await runUpload();
      } catch (e) {
        if (e instanceof SessionExpiredError || e?.code === 'SESSION_EXPIRED') {
          const relogged = await auth.login();
          if (!relogged) {
            return {
              ok: false,
              needLogin: true,
              results: [],
              amazonLibraryUrl: AMAZON_PDOCS_URL,
            };
          }
          res = await runUpload();
        } else {
          throw e;
        }
      }
      const ok = Boolean(res?.ok);
      return {
        ok,
        results: [
          {
            name,
            localPath: filePath,
            sizeBytes,
            ok,
            error: ok ? undefined : res?.error,
          },
        ],
        amazonLibraryUrl: AMAZON_PDOCS_URL,
        deletedLocal: false,
      };
    } catch (e) {
      return {
        ok: false,
        results: [
          {
            name,
            localPath: filePath,
            sizeBytes,
            ok: false,
            error: String(e?.message || e),
          },
        ],
        error: String(e?.message || e),
        amazonLibraryUrl: AMAZON_PDOCS_URL,
      };
    }
  }

  return { isLoggedIn, login, logout, getAccountLabel, send, sendFile, _auth: auth };
}

module.exports = {
  createSendToKindleService,
  makeTempDir,
  cleanupDir,
  AMAZON_PDOCS_URL,
  MAX_SEND_PARTS,
  READY_FILE_EXTS,
};
