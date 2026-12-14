'use strict';

/**
 * UI feedback after cookie popup extraction (Sidebar / SiteChecker).
 * CJS copy for Jest/main — keep in sync with src/utils/cookieExtractFeedback.js (ESM).
 */

const MAX_ERROR_LENGTH = 500;
const ANSI_ESCAPE_RE = /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><~]|[\u001b\u009b]\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const PRIVATE_TAG_RE = /<private>[\s\S]*?<\/private>/gi;
const BEARER_OR_BASIC_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const HEADER_SECRET_RE = /\b(Authorization|Cookie|Set-Cookie)\s*:\s*([^\s,;]+)/gi;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CTRL_GLOBAL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

function sanitizeErrorText(rawError) {
  if (rawError == null) return '';
  const cleaned = String(rawError)
    .replace(PRIVATE_TAG_RE, '[REDACTED]')
    .replace(ANSI_ESCAPE_RE, '')
    .replace(BEARER_OR_BASIC_RE, '$1 [REDACTED]')
    .replace(HEADER_SECRET_RE, '$1: [REDACTED]')
    .replace(/\r\n|\r|\n/g, ' ')
    .replace(CTRL_GLOBAL_RE, '')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length > MAX_ERROR_LENGTH) {
    return `${cleaned.slice(0, MAX_ERROR_LENGTH)}...`;
  }
  return cleaned;
}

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
  return false;
}

function isBlockedHost(hostname) {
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

function validateHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (parsed.username || parsed.password) return '';
    if (isBlockedHost(parsed.hostname)) return '';
    return trimmed;
  } catch {
    return '';
  }
}

function buildCookieExtractFeedback(input, t) {
  const translate = typeof t === 'function' ? t : (k) => k;
  const error = input?.error != null ? sanitizeErrorText(input.error) : '';
  if (error) {
    return {
      title: translate('sidebar.cookie.extractErrorTitle'),
      message: error,
      type: 'error',
    };
  }

  const rawCount = Number(input?.cookieCount);
  const cookieCount = Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0;
  if (cookieCount < 1) {
    return {
      title: translate('sidebar.cookie.extractEmptyTitle'),
      message: translate('sidebar.cookie.extractEmptyMessage'),
      type: 'error',
    };
  }

  if (input?.loginDetected === false) {
    return {
      title: translate('sidebar.cookie.extractGuestTitle'),
      message: translate('sidebar.cookie.extractGuestMessage', { n: cookieCount }),
      type: 'warning',
    };
  }

  return {
    title: translate('sidebar.cookie.extractSuccessTitle'),
    message: translate('sidebar.cookie.extractSuccessMessage', { n: cookieCount }),
    type: 'success',
  };
}

function resolveCookieExtractTargetUrl(sourceUrl, homepageUrl, hostIncludes) {
  const home = validateHttpUrl(homepageUrl);
  const raw = validateHttpUrl(sourceUrl);
  if (!raw) return home;
  try {
    const host = new URL(raw).hostname.toLowerCase();
    const needles = Array.isArray(hostIncludes) ? hostIncludes : [];
    const matches =
      needles.length === 0
        ? false
        : needles.some((n) => {
            if (typeof n !== 'string' || CONTROL_CHAR_RE.test(n)) return false;
            const needle = n.trim().toLowerCase();
            return needle && (host === needle || host.includes(needle));
          });
    return matches ? raw : home;
  } catch {
    return home;
  }
}

module.exports = {
  buildCookieExtractFeedback,
  resolveCookieExtractTargetUrl,
};
