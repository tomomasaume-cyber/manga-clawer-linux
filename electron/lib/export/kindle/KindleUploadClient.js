'use strict';

/**
 * KindleUploadClient — performs Amazon's Send to Kindle web-upload flow for a
 * single already-prepared file. Four steps (verified against the public web
 * uploader):
 *   1. GET  /sendtokindle/empty  → csrfToken (via KindleAuthSession)
 *   2. POST /sendtokindle/init   → { uploadUrl, stkToken }
 *   3. PUT  uploadUrl            → the file bytes (S3 presigned URL)
 *   4. POST /sendtokindle/send-v2 → Amazon processes; file lands in the library
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');

const { SENDTOKINDLE_ORIGIN, SessionExpiredError, DESKTOP_UA } = require('./KindleAuthSession');
const {
  contentTypeForFile,
  extensionOf,
  MAX_UPLOAD_BYTES,
} = require('./kindleContentTypes');

const INIT_URL = `${SENDTOKINDLE_ORIGIN}/sendtokindle/init`;
const SEND_URL = `${SENDTOKINDLE_ORIGIN}/sendtokindle/send-v2`;
const PUT_MAX_ATTEMPTS = 3;
const MAX_ERROR_BODY_BYTES = 64 * 1024;
const MAX_TITLE_LENGTH = 256;
const MAX_AUTHOR_LENGTH = 128;
/** Allow large Kindle uploads on slow links (30 minutes). */
const PUT_TIMEOUT_MS = 30 * 60 * 1000;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function isSymlinkSync(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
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

/** Diagnostic log with a stable prefix (safe to grep in the terminal). */
function klog(...args) {
  console.log('[SendToKindle][upload]', ...args);
}

/** Summarize a URL without leaking the full presigned query string. */
function describeUrl(u) {
  try {
    const parsed = new URL(u);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname} (len=${u.length}, query=${parsed.search.length}b)`;
  } catch (e) {
    return `<invalid url: ${String(e?.message || e)}> raw="${String(u).slice(0, 80)}"`;
  }
}

class UnsupportedFileError extends Error {
  constructor(filePath) {
    super(`Định dạng không được Kindle hỗ trợ: ${path.basename(String(filePath || ''))}`);
    this.name = 'UnsupportedFileError';
    this.code = 'UNSUPPORTED_FORMAT';
  }
}

class FileTooLargeError extends Error {
  constructor(filePath, size) {
    super(`File vượt quá giới hạn 200MB của Kindle: ${path.basename(String(filePath || ''))}`);
    this.name = 'FileTooLargeError';
    this.code = 'FILE_TOO_LARGE';
    this.size = size;
  }
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Stream PUT via Node http(s) — not Electron `net.request`.
 *
 * Why: Electron net buffers the whole body when Content-Length cannot be set
 * (protected header), so ~200MB uploads look "100%" after a local read then
 * stall for minutes while Chromium uploads the buffer. Node https accepts
 * Content-Length and streams with backpressure; progress tracks bytes leaving
 * the process. S3/presigned Kindle URLs do not need the Amazon session cookies.
 *
 * @param {object} [_electron] unused (kept for call-site compatibility)
 * @param {object} [_auth] unused
 * @returns {(uploadUrl: string, opts: object) => Promise<{ status: number }>}
 */
function makeDefaultPutFile(_electron, _auth) {
  return (uploadUrl, opts) =>
    new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, arg) => {
        if (settled) return;
        settled = true;
        fn(arg);
      };

      const { filePath, contentType, size, onProgress } = opts && typeof opts === 'object' ? opts : {};

      if (typeof uploadUrl !== 'string' || !uploadUrl.trim() || /[\u0000-\u001f\u007f]/.test(uploadUrl)) {
        finish(reject, new Error('Invalid uploadUrl'));
        return;
      }

      let parsed;
      try {
        parsed = new URL(uploadUrl);
      } catch (e) {
        klog('PUT invalid uploadUrl:', String(e?.message || e));
        finish(reject, e);
        return;
      }

      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        finish(reject, new Error(`Unsupported upload protocol: ${parsed.protocol}`));
        return;
      }
      if (parsed.username || parsed.password) {
        finish(reject, new Error('Invalid uploadUrl: embedded credentials not allowed'));
        return;
      }

      if (typeof filePath !== 'string' || !filePath.trim() || CONTROL_CHAR_RE.test(filePath) || isSymlinkSync(filePath.trim())) {
        finish(reject, new Error('Invalid filePath'));
        return;
      }
      if (typeof contentType !== 'string' || !contentType.trim() || CONTROL_CHAR_RE.test(contentType)) {
        finish(reject, new Error('Invalid contentType'));
        return;
      }
      if (!Number.isFinite(size) || size < 0) {
        finish(reject, new Error('Invalid file size'));
        return;
      }
      const reportProgress = typeof onProgress === 'function' ? onProgress : null;

      const isHttps = parsed.protocol === 'https:';
      const lib = isHttps ? https : http;

      klog('PUT begin (node stream)', {
        url: describeUrl(uploadUrl),
        contentType,
        size,
        file: path.basename(filePath),
      });

      const stream = fs.createReadStream(filePath);
      const req = lib.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || (isHttps ? 443 : 80),
          path: `${parsed.pathname}${parsed.search}`,
          method: 'PUT',
          headers: {
            'Content-Type': contentType,
            'Content-Length': String(size),
            'User-Agent': DESKTOP_UA,
          },
          timeout: PUT_TIMEOUT_MS,
        },
        (response) => {
          const status = response.statusCode;
          klog('PUT response status', status);
          const chunks = [];
          let errBytes = 0;
          response.on('data', (d) => {
            if ((status < 200 || status >= 300) && errBytes < MAX_ERROR_BODY_BYTES) {
              chunks.push(d);
              errBytes += d.length;
            }
          });
          response.on('error', (e) => {
            try { stream.destroy(); } catch {}
            finish(reject, e);
          });
          response.on('end', () => {
            if (status >= 200 && status < 300) {
              finish(resolve, { status });
            } else {
              const bodySnippet = Buffer.concat(chunks).toString('utf8').slice(0, 300);
              klog('PUT non-2xx body snippet:', bodySnippet);
              finish(reject, new Error(`Upload PUT thất bại: HTTP ${status}`));
            }
          });
        }
      );

      req.on('timeout', () => {
        klog('PUT request timeout');
        try { stream.destroy(); } catch {}
        req.destroy();
        finish(reject, new Error('Upload PUT hết thời gian chờ'));
      });
      req.on('error', (e) => {
        klog('PUT request error:', e?.code || '', String(e?.message || e));
        try { stream.destroy(); } catch {}
        finish(reject, e);
      });

      let sent = 0;
      let lastPct = -1;
      stream.on('data', (chunk) => {
        sent += chunk.length;
        if (reportProgress && size > 0) {
          const pct = Math.min(100, Math.round((sent / size) * 100));
          if (pct !== lastPct) {
            lastPct = pct;
            reportProgress(pct);
          }
        }
      });
      stream.on('error', (e) => {
        klog('PUT file stream error:', e?.code || '', String(e?.message || e));
        try {
          req.destroy();
        } catch {
          /* ignore */
        }
        finish(reject, e);
      });

      stream.pipe(req);
    });
}

/**
 * Create an upload client.
 * @param {object} opts
 * @param {import('./KindleAuthSession').KindleAuthSession} opts.auth
 * @param {object} [opts.electron]
 * @param {Function} [opts.putFile] — override for tests
 */
function createUploadClient(opts) {
  const { auth, electron, putFile } = opts && typeof opts === 'object' ? opts : {};
  if (!auth) throw new Error('createUploadClient requires an auth session');
  const putFileImpl = putFile || makeDefaultPutFile(electron, auth);

  async function jsonPost(url, csrf, body) {
    return auth.fetch(url, {
      method: 'POST',
      headers: {
        'anti-csrftoken-a2z': csrf,
        'content-type': 'application/json',
        'user-agent': DESKTOP_UA,
      },
      body: JSON.stringify(body),
    });
  }

  /**
   * @param {object} params
   * @param {string} params.filePath
   * @param {string} [params.title]
   * @param {string} [params.author]
   * @param {(pct: number) => void} [params.onProgress]
   * @returns {Promise<{ ok: boolean, sku?: string, error?: string, code?: string }>}
   */
  async function uploadFile(params) {
    const { filePath, title, author, onProgress } = params && typeof params === 'object' ? params : {};
    if (typeof filePath !== 'string' || CONTROL_CHAR_RE.test(filePath) || !filePath.trim()) {
      throw new UnsupportedFileError(filePath);
    }
    const cleanFilePath = filePath.trim();
    const contentType = contentTypeForFile(cleanFilePath);
    if (!contentType) throw new UnsupportedFileError(cleanFilePath);

    const ext = extensionOf(cleanFilePath);
    let st;
    try {
      st = fs.lstatSync(cleanFilePath);
    } catch {
      throw new UnsupportedFileError(cleanFilePath);
    }
    if (st.isSymbolicLink() || !st.isFile()) throw new UnsupportedFileError(cleanFilePath);
    const size = st.size;
    if (size > MAX_UPLOAD_BYTES) throw new FileTooLargeError(cleanFilePath, size);

    const fileName = path.basename(cleanFilePath);
    const docTitle =
      String(title || fileName.replace(/\.[^.]+$/, ''))
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .trim()
        .slice(0, MAX_TITLE_LENGTH) || fileName.slice(0, MAX_TITLE_LENGTH);
    const docAuthor = String(author || 'Manga Crawler')
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim()
      .slice(0, MAX_AUTHOR_LENGTH);
    const reportProgress = typeof onProgress === 'function' ? onProgress : undefined;

    klog('uploadFile start', { fileName, ext, contentType, size });

    // Step 1 — csrfToken (throws SessionExpiredError when signed out).
    const csrf = await auth.getCsrfToken();
    if (typeof csrf !== 'string' || !csrf.trim() || CONTROL_CHAR_RE.test(csrf)) {
      throw new SessionExpiredError('CSRF token không hợp lệ.');
    }

    // Step 2 — init → uploadUrl + stkToken.
    const initRes = await jsonPost(INIT_URL, csrf, {
      fileSize: size,
      contentType,
      appVersion: '1.0',
      appName: 'drag_drop_web',
      fileExtension: ext,
    });
    if (initRes.status === 401 || initRes.status === 403) {
      throw new SessionExpiredError();
    }
    let initJson;
    try {
      initJson = await initRes.json();
    } catch {
      throw new SessionExpiredError('Không đọc được phản hồi init từ Amazon.');
    }
    klog('init status', initRes.status, 'uploadUrl?', Boolean(initJson && initJson.uploadUrl), 'stkToken?', Boolean(initJson && initJson.stkToken));
    const uploadUrl = initJson && initJson.uploadUrl;
    const stkToken = initJson && initJson.stkToken;
    if (typeof uploadUrl !== 'string' || !uploadUrl.trim() || CONTROL_CHAR_RE.test(uploadUrl) || typeof stkToken !== 'string' || !stkToken) {
      throw new SessionExpiredError('Amazon không trả về uploadUrl/stkToken.');
    }
    let parsedUpload;
    try {
      parsedUpload = new URL(uploadUrl);
    } catch {
      throw new SessionExpiredError('Amazon trả về uploadUrl không hợp lệ.');
    }
    if (
      parsedUpload.protocol !== 'https:' ||
      parsedUpload.username ||
      parsedUpload.password ||
      isBlockedPrivateHost(parsedUpload.hostname)
    ) {
      throw new SessionExpiredError('Amazon trả về uploadUrl không hợp lệ (yêu cầu HTTPS công khai).');
    }

    // Step 3 — PUT the bytes (retry transient network/S3 failures).
    let lastErr;
    let putOk = false;
    for (let attempt = 1; attempt <= PUT_MAX_ATTEMPTS; attempt += 1) {
      try {
        klog(`PUT attempt ${attempt}/${PUT_MAX_ATTEMPTS}`);
        await putFileImpl(uploadUrl, { filePath: cleanFilePath, contentType, size, onProgress: reportProgress });
        putOk = true;
        break;
      } catch (e) {
        lastErr = e;
        klog(`PUT attempt ${attempt} failed:`, e?.code || '', String(e?.message || e));
        if (attempt < PUT_MAX_ATTEMPTS) await delay(500 * attempt);
      }
    }
    if (!putOk) {
      klog('PUT gave up after all attempts:', lastErr?.code || '', String(lastErr?.message || lastErr));
      return { ok: false, error: String(lastErr?.message || lastErr), code: 'UPLOAD_FAILED' };
    }

    // Step 4 — inform Send to Kindle to process the upload.
    const sendRes = await jsonPost(SEND_URL, csrf, {
      extName: 'drag_drop_web',
      inputFormat: ext,
      extVersion: '1.0',
      stkToken,
      title: docTitle,
      dataType: contentType,
      stkGuid: '',
      author: docAuthor,
      archive: true,
      fileSize: size,
      inputFileName: fileName,
      batchId: crypto.randomUUID(),
    });
    if (sendRes.status === 401 || sendRes.status === 403) {
      throw new SessionExpiredError();
    }
    let sendJson;
    try {
      sendJson = await sendRes.json();
    } catch {
      return { ok: false, error: 'Không đọc được phản hồi send-v2 từ Amazon.', code: 'SEND_FAILED' };
    }
    if (!sendJson || !sendJson.status) {
      return { ok: false, error: 'Amazon từ chối gửi tài liệu.', code: 'SEND_FAILED' };
    }
    return { ok: true, sku: sendJson.sku };
  }

  return { uploadFile };
}

module.exports = {
  createUploadClient,
  makeDefaultPutFile,
  isBlockedPrivateHost,
  UnsupportedFileError,
  FileTooLargeError,
  INIT_URL,
  SEND_URL,
  MAX_TITLE_LENGTH,
  MAX_AUTHOR_LENGTH,
};
