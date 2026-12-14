'use strict';

/**
 * Comix.to API request signing + response decryption.
 * Uses current live ak HMAC-SHA256 token generator and key material decryption.
 */

const ak = require('./comixCryptoCore');

const MAX_API_PATH_LENGTH = 8192;
const MAX_ENC_PAYLOAD_LENGTH = 16 * 1024 * 1024;
const MAX_QUERY_DEPTH = 10;
const MAX_QUERY_ENTRIES = 512;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const PATH_TRAVERSAL_RE = /(?:^|\/)\.\.(?:\/|$)/;
const SAFE_EXT_RE = /^[a-z0-9]{1,8}$/;

function resolveAkHelper() {
  return (
    (typeof __comixAk !== 'undefined' && __comixAk) ||
    (typeof globalThis !== 'undefined' && globalThis.__comixAk) ||
    (typeof window !== 'undefined' && window.__comixAk) ||
    (typeof ak !== 'undefined' ? ak : null)
  );
}

function isSafeHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

function validateApiOrigin(origin) {
  const rawOrigin = origin == null || origin === '' ? COMIX_API_ORIGIN : String(origin).trim();
  if (!rawOrigin || CONTROL_CHAR_RE.test(rawOrigin)) {
    throw new Error('Invalid Comix API origin');
  }
  let parsed;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    throw new Error('Invalid Comix API origin');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Invalid Comix API origin');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Invalid Comix API origin');
  }
  return parsed.origin;
}

/**
 * Sign an API path for the `_` query token (GET /api/v1/...).
 * @param {string} apiPath e.g. "/chapters/10805545"
 * @returns {string}
 */
function signComixApiPath(apiPath) {
  const rawPath = String(apiPath || '');
  if (rawPath.length > MAX_API_PATH_LENGTH || CONTROL_CHAR_RE.test(rawPath)) {
    throw new Error('Invalid Comix API path');
  }
  let cleanPath = rawPath
    .replace(/^https?:\/\/[^/]+/i, '')
    .replace(/^\/api\/v1/i, '');
  if (!cleanPath.startsWith('/')) cleanPath = '/' + cleanPath;
  const akHelper = resolveAkHelper();
  const signFn = akHelper
    ? (typeof akHelper.ho === 'function' ? akHelper.ho : (typeof akHelper.lG === 'function' ? akHelper.lG : null))
    : null;
  if (!signFn) {
    throw new Error('Comix crypto signing helper is not available');
  }
  return signFn(cleanPath);
}

/**
 * Decrypt an x-enc:1 response payload (`{ e: "..." }`).
 * @param {string} encPayload
 * @returns {string} plaintext JSON string
 */
function decryptComixEncPayload(encPayload) {
  if (!encPayload || typeof encPayload !== 'string') return '';
  if (encPayload.length > MAX_ENC_PAYLOAD_LENGTH) {
    throw new Error('Encrypted payload exceeds maximum allowed size');
  }
  const akHelper = resolveAkHelper();
  const decFn = akHelper
    ? (typeof akHelper.vQ === 'function' ? akHelper.vQ : (typeof akHelper.eB === 'function' ? akHelper.eB : null))
    : null;
  if (!decFn) {
    throw new Error('Comix crypto decryption helper is not available');
  }
  return decFn(encPayload);
}

const TITLE_SLUG_RE = /\/title\/([^/?#]+)/;
const COMIX_API_ORIGIN = 'https://comix.to';

function extractComixTitleSlug(url) {
  const text = String(url || '');
  if (CONTROL_CHAR_RE.test(text)) return null;
  const match = text.match(TITLE_SLUG_RE);
  if (!match) return null;
  const slug = match[1].trim();
  if (!slug || slug === '.' || slug === '..') return null;
  return slug;
}

function extractComixMangaIdFromSlug(titleSlug) {
  if (!titleSlug) return null;
  const untrimmed = String(titleSlug);
  if (CONTROL_CHAR_RE.test(untrimmed)) return null;
  const raw = untrimmed.trim();
  if (!raw || raw === '.' || raw === '..') return null;
  const dash = raw.indexOf('-');
  return dash > 0 ? raw.substring(0, dash) : raw;
}

/**
 * Extract chapter numeric id from a comix chapter URL.
 * Title URLs are `/title/{slug}`; chapter URLs are `/title/{slug}/{id}-chapter-{n}`.
 * Numeric title slugs (e.g. 9058-frozen-wolf-fire-dragon) are not chapter ids.
 * @param {string} chapterUrl
 * @returns {string}
 */
function extractComixChapterId(chapterUrl) {
  const untrimmed = String(chapterUrl || '');
  if (!untrimmed || CONTROL_CHAR_RE.test(untrimmed)) return '';
  const raw = untrimmed.trim();
  if (!raw) return '';
  const text = raw.split(/[?#]/)[0].replace(/\/+$/, '');
  const parts = text.split('/').filter(Boolean);
  const title_idx = parts.findIndex((part) => part === 'title');
  if (title_idx < 0) return '';
  const chapter_seg = parts[title_idx + 2];
  if (!chapter_seg) return '';
  const match = String(chapter_seg).match(/^(\d+)(?:-|$)/);
  return match ? match[1] : '';
}

function serializeComixQuery(params) {
  const parts = [];
  const seen = new WeakSet();
  let count = 0;
  function pushParam(prefix, val, depth) {
    if (val == null || depth > MAX_QUERY_DEPTH || count >= MAX_QUERY_ENTRIES) return;
    if (Array.isArray(val)) {
      if (seen.has(val)) return;
      seen.add(val);
      val.forEach((item, idx) => pushParam(`${prefix}[${idx}]`, item, depth + 1));
    } else if (typeof val === 'object') {
      if (seen.has(val)) return;
      seen.add(val);
      const keys = Object.keys(val).filter((k) => !DANGEROUS_KEYS.has(k)).sort();
      for (const k of keys) {
        pushParam(prefix ? `${prefix}[${k}]` : k, val[k], depth + 1);
      }
    } else {
      count += 1;
      parts.push(`${prefix}=${val}`);
    }
  }
  if (!params || typeof params !== 'object') return '';
  seen.add(params);
  const topKeys = Object.keys(params)
    .filter((k) => k !== '_' && !DANGEROUS_KEYS.has(k))
    .sort();
  for (const k of topKeys) {
    pushParam(k, params[k], 0);
  }
  return parts.join('&');
}

/**
 * Build GET /api/v1/... URL with `_` token. Query is signed and
 * sorted alphabetically (matches live comix.to client).
 * @param {string} apiPath e.g. "/manga/9058/chapters"
 * @param {Record<string, any>} [query]
 * @param {string} [origin]
 * @returns {string}
 */
function buildComixSignedApiUrl(apiPath, query = {}, origin = 'https://comix.to') {
  const rawPath = String(apiPath || '');
  if (rawPath.length > MAX_API_PATH_LENGTH || CONTROL_CHAR_RE.test(rawPath)) {
    throw new Error('Invalid Comix API path');
  }
  let path_only = rawPath
    .replace(/^https?:\/\/[^/]+/i, '')
    .replace(/^\/api\/v1/i, '');
  if (!path_only.startsWith('/')) path_only = '/' + path_only;

  let base_path = path_only;
  const combined_query = Object.create(null);
  if (query && typeof query === 'object' && !Array.isArray(query)) {
    for (const k of Object.keys(query)) {
      if (k === '_' || DANGEROUS_KEYS.has(k)) continue;
      combined_query[k] = query[k];
    }
  }
  const qIdx = path_only.indexOf('?');
  if (qIdx >= 0) {
    base_path = path_only.slice(0, qIdx);
    const qs = path_only.slice(qIdx + 1);
    const search_params = new URLSearchParams(qs);
    for (const [k, v] of search_params.entries()) {
      if (k === '_' || DANGEROUS_KEYS.has(k)) continue;
      if (!Object.prototype.hasOwnProperty.call(combined_query, k)) {
        combined_query[k] = v;
      }
    }
  }

  if (PATH_TRAVERSAL_RE.test(base_path)) {
    throw new Error('Invalid Comix API path');
  }

  const base_origin = validateApiOrigin(origin);
  const sign_qs = serializeComixQuery(combined_query);
  const sign_path = sign_qs ? `${base_path}?${sign_qs}` : base_path;
  const token = signComixApiPath(sign_path);

  const request_parts = [];
  const seen = new WeakSet();
  let count = 0;
  function pushRequest(prefix, val, depth) {
    if (val == null || depth > MAX_QUERY_DEPTH || count >= MAX_QUERY_ENTRIES) return;
    if (Array.isArray(val)) {
      if (seen.has(val)) return;
      seen.add(val);
      val.forEach((item, idx) => pushRequest(`${prefix}[${idx}]`, item, depth + 1));
    } else if (typeof val === 'object') {
      if (seen.has(val)) return;
      seen.add(val);
      const keys = Object.keys(val).filter((k) => !DANGEROUS_KEYS.has(k)).sort();
      for (const k of keys) {
        pushRequest(prefix ? `${prefix}[${k}]` : k, val[k], depth + 1);
      }
    } else {
      count += 1;
      request_parts.push(`${encodeURIComponent(prefix)}=${encodeURIComponent(val)}`);
    }
  }
  const topKeys = Object.keys(combined_query)
    .filter((k) => k !== '_' && !DANGEROUS_KEYS.has(k))
    .sort();
  for (const k of topKeys) {
    pushRequest(k, combined_query[k], 0);
  }
  request_parts.push(`_=${encodeURIComponent(token)}`);

  return `${base_origin}/api/v1${base_path}?${request_parts.join('&')}`;
}

function isSafeChapterHref(href) {
  if (typeof href !== 'string') return false;
  const trimmed = href.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return false;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return true;
  return isSafeHttpUrl(trimmed);
}

function normalizePositiveInt(val, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

/**
 * Map decrypted GET /manga/{id}/chapters JSON into DOM-scrape compatible rows.
 * @param {object|null} root
 * @returns {{items: Array<{href: string, num: string, group: string}>, total: number, page: number, lastPage: number}}
 */
function parseComixChapterApiItems(root) {
  const empty = { items: [], total: 0, page: 1, lastPage: 1 };
  const result = root && root.result && typeof root.result === 'object' ? root.result : root;
  if (!result || typeof result !== 'object') return empty;
  const raw_items = Array.isArray(result.items)
    ? result.items
    : Array.isArray(result.data)
      ? result.data
      : Array.isArray(result.chapters)
        ? result.chapters
        : [];
  const items = [];
  for (const item of raw_items) {
    if (!item || typeof item !== 'object') continue;
    const href = String(item.url || item.href || '').trim();
    if (!isSafeChapterHref(href)) continue;
    const num = item.number != null ? String(item.number) : '';
    const group =
      item.group && item.group.name ? String(item.group.name).trim() : '';
    items.push({ href, num, group });
  }
  return {
    items,
    total: normalizePositiveInt(result.total, items.length),
    page: normalizePositiveInt(result.page, 1),
    lastPage: normalizePositiveInt(result.lastPage || result.last_page, 1),
  };
}

function getFileExtFromUrl(src) {
  const noQuery = String(src || '').split(/[?#]/)[0];
  const seg = noQuery.split('/').pop() || '';
  const dot = seg.lastIndexOf('.');
  if (dot > 0) {
    const ext = seg.slice(dot + 1).toLowerCase();
    if (SAFE_EXT_RE.test(ext)) return ext;
  }
  return 'webp';
}

function httpUrlFromPageRecord(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return '';
  const http_values = Object.values(item).filter(
    (field) => isSafeHttpUrl(field),
  );
  if (!http_values.length) return '';
  http_values.sort((left_url, right_url) => right_url.length - left_url.length);
  return http_values[0].trim();
}

function isObfuscatedImageRecordList(value) {
  if (!Array.isArray(value) || value.length === 0) return false;
  return value.every((item) => httpUrlFromPageRecord(item) !== '');
}

function buildComixChapterImageUrls(chapterResult) {
  if (!chapterResult || typeof chapterResult !== 'object') return [];
  const pages = chapterResult.pages;

  if (Array.isArray(pages)) {
    return pages
      .map((item) => {
        const imageUrl = String((item && item.url) || '').trim();
        if (!isSafeHttpUrl(imageUrl)) return null;
        return {
          imageUrl,
          ext: getFileExtFromUrl(imageUrl),
          scramble: !!(item && (item.scramble || item.s === 1)),
        };
      })
      .filter(Boolean);
  }

  if (pages && typeof pages === 'object') {
    const baseUrl = String(pages.baseUrl || '').trim();
    const items = Array.isArray(pages.items) ? pages.items : [];
    if (items.length) {
      return items
        .map((item) => {
          const relative = String((item && item.url) || '').trim();
          if (!relative || CONTROL_CHAR_RE.test(relative)) return null;
          const imageUrl = /^https?:\/\//i.test(relative) ? relative : `${baseUrl}${relative}`;
          if (!isSafeHttpUrl(imageUrl)) return null;
          return {
            imageUrl,
            ext: getFileExtFromUrl(imageUrl),
            scramble: !!(item && item.s === 1),
          };
        })
        .filter(Boolean);
    }
  }

  for (const value of Object.values(chapterResult)) {
    if (!isObfuscatedImageRecordList(value)) continue;
    return value
      .map((item) => {
        const imageUrl = httpUrlFromPageRecord(item);
        if (!isSafeHttpUrl(imageUrl)) return null;
        return {
          imageUrl,
          ext: getFileExtFromUrl(imageUrl),
          scramble: !!(item && (item.scramble || item.s === 1)),
        };
      })
      .filter(Boolean);
  }

  return [];
}

module.exports = {
  signComixApiPath,
  decryptComixEncPayload,
  extractComixTitleSlug,
  extractComixMangaIdFromSlug,
  extractComixChapterId,
  serializeComixQuery,
  buildComixSignedApiUrl,
  parseComixChapterApiItems,
  buildComixChapterImageUrls,
};
