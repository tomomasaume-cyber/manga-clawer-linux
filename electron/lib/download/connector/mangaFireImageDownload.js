'use strict';

/**
 * MangaFire CDN hosts (mfcdn2 / mfcdn3) differ by TLS fingerprint.
 * Node/undici is reset on mfcdn2 (curl: Recv failure: Connection reset by peer).
 * Chromium session.fetch uses the same stack as the reader <img> tags.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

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

const MANGAFIRE_ORIGIN_REFERER = 'https://mangafire.to/';
const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const STRIPPED_HEADERS = new Set([
  'origin',
  'cookie',
  'authorization',
  'proxy-authorization',
  'host',
  'referer',
]);
const BLOCKED_CONTENT_TYPE_RE = /(?:text\/html|application\/xhtml\+xml|image\/svg\+xml|(?:application|text)\/javascript)/i;

function isBlockedIpv4(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (octets.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isPrivateOrBlockedHost(hostname) {
  const clean = String(hostname || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (!clean) return true;
  if (clean === 'localhost' || clean.endsWith('.localhost') || clean.endsWith('.local')) {
    return true;
  }
  if (isBlockedIpv4(clean)) return true;
  if (clean === '::' || clean === '::1') return true;
  if (/^(?:fc|fd)[0-9a-f]{2}:/i.test(clean) || /^fe[89ab][0-9a-f]:/i.test(clean)) {
    return true;
  }
  if (clean.startsWith('::ffff:')) {
    const mapped = clean.slice('::ffff:'.length);
    if (isBlockedIpv4(mapped)) return true;
    const hexMatch = mapped.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      if (isBlockedIpv4(ipv4)) return true;
    }
  }
  return false;
}

function validateImageUrl(image_url) {
  if (typeof image_url !== 'string' || !image_url.trim() || CONTROL_CHAR_RE.test(image_url)) {
    return null;
  }
  let parsed;
  try {
    parsed = new URL(image_url.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  if (isPrivateOrBlockedHost(parsed.hostname)) {
    return null;
  }
  return parsed.toString();
}

/**
 * Prefer session.defaultSession.fetch (Chromium TLS). Fall back to net.fetch.
 * Do not reconstruct Cookie headers.
 * @returns {typeof fetch | null}
 */
function getMangaFireImageFetch() {
  try {
    const electron = require('electron');
    const session_fetch = electron?.session?.defaultSession?.fetch;
    if (typeof session_fetch === 'function') {
      return session_fetch.bind(electron.session.defaultSession);
    }
    if (electron?.net?.fetch) return electron.net.fetch.bind(electron.net);
  } catch {
    /* not in Electron */
  }
  return null;
}

/**
 * Chromium cancels session.fetch to mfcdn* when Referer has a path
 * ("invalid referrer"). Always send origin-only Referer.
 * @param {object} headers
 * @returns {object}
 */
function buildMangaFireImageHeaders(headers) {
  const request_headers = {};
  if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
    for (const [key, val] of Object.entries(headers)) {
      if (DANGEROUS_KEYS.has(key) || !HEADER_NAME_RE.test(key)) continue;
      if (STRIPPED_HEADERS.has(key.toLowerCase())) continue;
      if (val === undefined || val === null) continue;
      const strVal = String(val);
      if (CONTROL_CHAR_RE.test(strVal)) continue;
      request_headers[key] = strVal;
    }
  }
  // Origin switches Electron session.fetch into CORS mode; in-page fetch to
  // mfcdn2 already failed CORS while <img> (no CORS) loaded the same URL.
  request_headers.Referer = MANGAFIRE_ORIGIN_REFERER;
  return request_headers;
}

function writeBufferAtomically(file_path, buffer) {
  const targetPath = path.resolve(file_path);
  if (hasUnsafeParentDir(targetPath)) {
    return { ok: false, error: 'Unsafe destination directory' };
  }
  try {
    const targetStat = fs.lstatSync(targetPath);
    if (targetStat.isSymbolicLink() || targetStat.isDirectory()) {
      return { ok: false, error: 'Unsafe destination path' };
    }
  } catch {
    // Target does not exist yet
  }

  const parentDir = path.dirname(targetPath);
  try {
    const preParentStat = fs.lstatSync(parentDir);
    if (preParentStat.isSymbolicLink() || !preParentStat.isDirectory()) {
      return { ok: false, error: 'Unsafe destination directory' };
    }
  } catch {
    // Parent directory does not exist yet
  }
  fs.mkdirSync(parentDir, { recursive: true });
  const parentStat = fs.lstatSync(parentDir);
  if (hasUnsafeParentDir(targetPath) || parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    return { ok: false, error: 'Unsafe destination directory' };
  }

  const tmpName = `.${path.basename(targetPath)}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(parentDir, tmpName);
  let tmpCreated = false;
  try {
    fs.writeFileSync(tmpPath, buffer, { flag: 'wx', mode: 0o600 });
    tmpCreated = true;
    const postParentStat = fs.lstatSync(parentDir);
    if (hasUnsafeParentDir(targetPath) || postParentStat.isSymbolicLink() || !postParentStat.isDirectory()) {
      throw new Error('Unsafe destination directory');
    }
    try {
      const preRenameTarget = fs.lstatSync(targetPath);
      if (preRenameTarget.isSymbolicLink() || preRenameTarget.isDirectory()) {
        throw new Error('Unsafe destination path');
      }
    } catch (statErr) {
      if (statErr && statErr.code !== 'ENOENT') throw statErr;
    }
    fs.renameSync(tmpPath, targetPath);
    tmpCreated = false;
    return { ok: true };
  } catch (err) {
    if (tmpCreated && !isSymlinkSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        /* ignore cleanup errors */
      }
    }
    return { ok: false, error: err?.message || String(err) };
  }
}

/**
 * Download one MangaFire CDN image via Chromium network stack.
 * Do not reconstruct Cookie headers.
 * @param {string} image_url
 * @param {string} file_path
 * @param {object} headers
 * @param {AbortSignal} [signal]
 * @param {typeof fetch} [fetch_impl]
 * @returns {Promise<{ok: boolean, status?: number, error?: string}>}
 */
async function downloadMangaFireImageToFile(image_url, file_path, headers, signal, fetch_impl) {
  const safeUrl = validateImageUrl(image_url);
  if (!safeUrl) {
    return { ok: false, error: 'Invalid or blocked image URL' };
  }

  if (typeof file_path !== 'string' || CONTROL_CHAR_RE.test(file_path) || !file_path.trim()) {
    return { ok: false, error: 'Invalid output file path' };
  }
  const cleanFilePath = file_path.trim();

  if (fetch_impl !== undefined && typeof fetch_impl !== 'function') {
    return { ok: false, error: 'Invalid fetch implementation' };
  }

  const fetch_fn = fetch_impl || getMangaFireImageFetch();
  if (!fetch_fn) {
    return { ok: false, error: 'Electron session.fetch unavailable' };
  }

  try {
    const response = await fetch_fn(safeUrl, {
      headers: buildMangaFireImageHeaders(headers),
      redirect: 'follow',
      referrerPolicy: 'origin',
      ...(signal ? { signal } : {}),
    });

    if (!response || !response.ok) {
      return { ok: false, status: response?.status };
    }

    const contentType = response.headers?.get?.('content-type');
    if (typeof contentType === 'string' && BLOCKED_CONTENT_TYPE_RE.test(contentType)) {
      return { ok: false, status: response.status || 403, error: 'Blocked non-image content type' };
    }

    const contentLengthHeader = response.headers?.get?.('content-length');
    if (contentLengthHeader != null) {
      const contentLength = Number(contentLengthHeader);
      if (Number.isFinite(contentLength) && contentLength > MAX_IMAGE_BYTES) {
        return { ok: false, error: 'Image exceeds maximum allowed size' };
      }
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    if (!buffer.length) {
      return { ok: false, error: 'Empty image body' };
    }
    if (buffer.length > MAX_IMAGE_BYTES) {
      return { ok: false, error: 'Image exceeds maximum allowed size' };
    }

    const head_text = buffer.subarray(0, 256).toString('utf8').trimStart().toLowerCase();
    if (
      head_text.startsWith('<!doctype') ||
      head_text.startsWith('<html') ||
      head_text.startsWith('<svg') ||
      head_text.startsWith('<?xml') ||
      head_text.includes('<!doctype') ||
      head_text.includes('<html')
    ) {
      return { ok: false, status: response.status || 403, error: 'Cloudflare HTML instead of image' };
    }

    return writeBufferAtomically(cleanFilePath, buffer);
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

module.exports = {
  downloadMangaFireImageToFile,
  buildMangaFireImageHeaders,
};
