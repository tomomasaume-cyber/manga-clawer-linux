/**
 * Tải ảnh remote trong main process (Referer + cookie Comix / GTT) → data URL cho <img> renderer.
 * CDN static.comix.to trả 403 nếu chỉ có Referer; cần cookie session từ comixService.
 * GocTruyenTranh (db.goctruyentranh / gtt-bk): cookie session sau fetch trang (gocTruyenTranhService).
 * Đường dẫn file cục bộ (tuyệt đối hoặc file://) cũng đọc tại đây (bìa offline).
 */
const fs = require('fs');
const path = require('path');
const { fileURLToPath } = require('url');
const { getImageRefererForUrl, isMangadexCdnHost } = require('../../download/connector/connectorReferer');
const { USER_AGENT } = require('../../download/connector/htmlConnectorUtils');

const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;
const MAX_URL_LENGTH = 8192;

const EXT_TO_MIME = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
};

function isBlockedPrivateIpv4Octets(a, b, c, d) {
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isBlockedPrivateHost(hostname) {
  const host = String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .split('%')[0]
    .replace(/\.+$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }

  // Integer / hex / octal IPv4 encodings (e.g. 2130706433, 0x7f000001, 017700000001)
  if (/^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(host)) {
    return true;
  }

  // Dotted numeric IPv4 (handles shorthand, octal, hex, and standard dotted quads)
  if (host.includes('.') && !host.includes(':')) {
    const parts = host.split('.');
    if (parts.length >= 2 && parts.length <= 4 && parts.every((p) => /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(p))) {
      if (parts.length !== 4 || parts.some((p) => /^0[x0-7]/i.test(p) && p.length > 1)) {
        return true;
      }
      return isBlockedPrivateIpv4Octets(
        Number(parts[0]),
        Number(parts[1]),
        Number(parts[2]),
        Number(parts[3])
      );
    }
  }

  // IPv6 loopback, unspecified, ULA (fc00::/7), link-local (fe80::/10), multicast (ff00::/8), NAT64, IPv4-mapped
  if (host.includes(':')) {
    if (host === '::' || host === '::1') return true;
    if (/^(?:0{1,4}:){7}0{1,4}$/.test(host) || /^(?:0{1,4}:){7}0{0,3}1$/.test(host)) return true;
    if (/^f[cd][0-9a-f]{0,2}:/i.test(host) || /^fe[89ab][0-9a-f]{0,2}:/i.test(host) || /^ff[0-9a-f]{2}:/i.test(host)) {
      return true;
    }
    if (/^64:ff9b:/i.test(host)) return true;
    const mappedMatch = host.match(/^(?:::(?:ffff:)?|(?:0{1,4}:){5}ffff:)(.+)$/i);
    if (mappedMatch) {
      const tail = mappedMatch[1];
      if (isBlockedPrivateHost(tail)) return true;
      const hexPair = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
      if (hexPair) {
        const hi = parseInt(hexPair[1], 16);
        const lo = parseInt(hexPair[2], 16);
        return isBlockedPrivateIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
      }
      return true;
    }
  }

  return false;
}

function matchesDomain(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}

function isGttHost(host) {
  return /(?:^|\.)(?:goctruyentranh[a-z0-9-]*|gtt-?bk[a-z0-9-]*)\.[a-z]{2,10}$/i.test(host);
}

function getResponseHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') {
    return headers.get(name) ?? headers.get(name.toLowerCase()) ?? null;
  }
  return headers[name] ?? headers[name.toLowerCase()] ?? null;
}

function sanitizeImageContentType(rawHeader) {
  const mime = String(rawHeader || '').split(';')[0].trim().toLowerCase();
  if (!mime || mime === 'application/octet-stream' || mime === 'binary/octet-stream') {
    return 'image/jpeg';
  }
  if (mime === 'image/svg+xml') return null;
  if (/^image\/[a-z0-9.+-]+$/.test(mime)) return mime;
  return null;
}

async function readBoundedResponseBuffer(res, maxBytes) {
  const lenHeader = getResponseHeader(res.headers, 'content-length');
  if (lenHeader != null) {
    const contentLength = Number(lenHeader);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      if (res.body && typeof res.body.cancel === 'function') {
        try {
          await res.body.cancel();
        } catch {
          /* ignore */
        }
      }
      return null;
    }
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength || value.length || 0;
          if (total > maxBytes) {
            try {
              await reader.cancel();
            } catch {
              /* ignore */
            }
            return null;
          }
          chunks.push(Buffer.from(value));
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        /* ignore */
      }
    }
    return total > 0 ? Buffer.concat(chunks, total) : null;
  }

  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length || buf.length > maxBytes) return null;
  return buf;
}

function resolveLocalImagePathForDataUrl(u) {
  if (typeof u !== 'string') return null;
  if (/[\u0000-\u001f\u007f]/.test(u)) return null;
  const s = u.trim();
  if (!s) return null;
  if (/^file:\/\//i.test(s)) {
    try {
      const p = fileURLToPath(s);
      return /[\u0000-\u001f\u007f]/.test(p) ? null : p;
    } catch {
      return null;
    }
  }
  if (path.isAbsolute(s)) {
    const resolved = path.resolve(s);
    return /[\u0000-\u001f\u007f]/.test(resolved) ? null : resolved;
  }
  return null;
}

function readLocalImageFileAsDataUrl(absPath) {
  try {
    const ext = path.extname(absPath).toLowerCase();
    const ct = EXT_TO_MIME[ext];
    if (!ct) return null;
    const lst = fs.lstatSync(absPath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0 || lst.size > MAX_IMAGE_BYTES) return null;
    const st = fs.statSync(absPath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_IMAGE_BYTES) return null;
    const buf = fs.readFileSync(absPath);
    if (!buf.length || buf.length > MAX_IMAGE_BYTES) return null;
    return `data:${ct};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

async function fetchRemoteImageAsDataUrl(urlString) {
  if (typeof urlString !== 'string') return null;
  const u = urlString.trim();
  if (!u || u.length > MAX_URL_LENGTH || /[\u0000-\u001f\u007f]/.test(u)) return null;
  const localPath = resolveLocalImagePathForDataUrl(u);
  if (localPath) {
    return readLocalImageFileAsDataUrl(localPath);
  }
  if (!/^https?:\/\//i.test(u)) return null;

  let parsedUrl;
  try {
    parsedUrl = new URL(u);
  } catch {
    return null;
  }
  if ((parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') || parsedUrl.username || parsedUrl.password) {
    return null;
  }
  const host = parsedUrl.hostname.toLowerCase();
  if (isBlockedPrivateHost(host)) {
    return null;
  }

  const ref = getImageRefererForUrl(u);
  const headers = {
    'User-Agent': USER_AGENT,
    Accept: 'image/avif,image/webp,image/*,*/*;q=0.8',
  };
  if (ref) headers.Referer = ref;

  if (isMangadexCdnHost(host)) {
    // MangaDex CDN (uploads.mangadex.org) cấm Browser User-Agent (trả về 403 Bot Challenge).
    // Gửi app User-Agent riêng và đảm bảo Referer mangadex.org.
    delete headers['User-Agent'];
    delete headers['user-agent'];
    headers['User-Agent'] = 'MangaCrawler/3.0';
    if (!headers.Referer) {
      headers.Referer = 'https://mangadex.org/';
    }
  }
  if (matchesDomain(host, 'comix.to')) {
    try {
      const comix = require('../../platform/connectors/services/comixService');
      if (typeof comix.getComixImageFetchHeaders === 'function') {
        const extra = comix.getComixImageFetchHeaders();
        if (extra) Object.assign(headers, extra);
      }
    } catch {
      /* */
    }
  }

  if (matchesDomain(host, 'dtv-ebook.com.vn')) {
    try {
      const dtvebook = require('../../platform/connectors/services/dtveBookService');
      if (typeof dtvebook.getDtvEbookImageFetchHeaders === 'function') {
        const extra = dtvebook.getDtvEbookImageFetchHeaders();
        if (extra) Object.assign(headers, extra);
      }
    } catch {
      /* */
    }
  }

  if (isGttHost(host)) {
    try {
      const gtt = require('../../platform/connectors/services/gocTruyenTranhService');
      if (typeof gtt.getImageFetchHeadersForRemoteUi === 'function') {
        const extra = gtt.getImageFetchHeadersForRemoteUi();
        if (extra) Object.assign(headers, extra);
      }
    } catch {
      /* */
    }
  }

  try {
    const signal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(FETCH_TIMEOUT_MS)
        : undefined;
    let currentUrl = u;
    let res = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const fetchOpts = signal
        ? { headers, redirect: 'manual', signal }
        : { headers, redirect: 'manual' };
      res = await fetch(currentUrl, fetchOpts);
      if (!res) return null;
      const isRedirect = res.status >= 300 && res.status < 400;
      if (!isRedirect) break;
      const loc = getResponseHeader(res.headers, 'location');
      if (res.body && typeof res.body.cancel === 'function') {
        try {
          await res.body.cancel();
        } catch {
          /* ignore */
        }
      }
      if (!loc || /[\u0000-\u001f\u007f]/.test(String(loc)) || hop === MAX_REDIRECTS) return null;
      const nextUrl = new URL(loc, currentUrl);
      if ((nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') || nextUrl.username || nextUrl.password) {
        return null;
      }
      const nextHost = nextUrl.hostname.toLowerCase();
      if (isBlockedPrivateHost(nextHost)) return null;
      // Do not forward connector cookies/headers across origins after redirect
      if (nextUrl.origin !== parsedUrl.origin) {
        delete headers.Cookie;
        delete headers.cookie;
        delete headers.Authorization;
        delete headers.authorization;
      }
      currentUrl = nextUrl.toString();
    }
    if (!res || !res.ok) return null;
    const ct = sanitizeImageContentType(getResponseHeader(res.headers, 'content-type'));
    if (!ct) return null;
    const buf = await readBoundedResponseBuffer(res, MAX_IMAGE_BYTES);
    if (!buf) return null;
    return `data:${ct};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

module.exports = {
  fetchRemoteImageAsDataUrl,
  isBlockedPrivateHost,
  sanitizeImageContentType,
  MAX_IMAGE_BYTES,
  MAX_REDIRECTS,
  FETCH_TIMEOUT_MS,
};
