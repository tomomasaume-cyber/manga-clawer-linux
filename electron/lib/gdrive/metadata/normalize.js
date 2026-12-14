'use strict';

const METADATA_STATUSES = ['ongoing', 'completed', 'hiatus', 'cancelled'];
const BARE_ID_RE = /^[A-Za-z0-9_-]{10,128}$/;
const HTTP_URL_RE = /^https?:\/\//i;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_URL_LENGTH = 4096;
const MAX_DESCRIPTION_LENGTH = 50_000;
const MAX_TITLE_MATCH_LENGTH = 1000;
const MAX_TITLE_LENGTH = 500;
const MAX_AUTHOR_LENGTH = 256;
const MAX_HTTP_ERROR_PARSE_CHARS = 100_000;

const TAG_WORD =
  '(?:cbz|cbr|pdf|epub|mobi|zip|rar|full|done|completed|end|raw|vn|vi|vietsub|eng|en|jp|scans?|hq|lq|uncen|18\\+|color|digital|rip)';
const BRACKET_TAG_RE = new RegExp(`[\\[(]\\s*${TAG_WORD}(?:[\\s\\-\\/|]+${TAG_WORD})*\\s*[\\])]`, 'gi');
const VOL_RANGE_RE = /\b(?:vol(?:ume)?s?|tap|t|ch(?:apters?)?|ep|s)\s*\.?\s*\d+(?:\s*[-–~]\s*\d+)?\b/gi;
const LEADING_INDEX_RE = /^\s*\d{1,3}\s*[.)\-–:]\s+/;

function codedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function stripAccents(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd');
}

function cleanTitleForMatch(raw) {
  const original = String(raw || '').slice(0, MAX_TITLE_MATCH_LENGTH).trim();
  if (!original) return '';

  let s = stripAccents(original);
  s = s.replace(LEADING_INDEX_RE, '');
  s = s.replace(BRACKET_TAG_RE, ' ');
  s = s.replace(VOL_RANGE_RE, ' ');
  s = s
    .replace(/[_\-\/|·•.,:;!?'"`~()[\]{}]+/g, ' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

  if (!s) {
    s = stripAccents(original)
      .replace(/[_\-\/|·•.,:;!?'"`~()[\]{}]+/g, ' ')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();
  }
  return s;
}

function bigrams(str) {
  if (str.length < 2) return new Set(str ? [str] : []);
  const set = new Set();
  for (let i = 0; i < str.length - 1; i += 1) {
    set.add(str.slice(i, i + 2));
  }
  return set;
}

function diceBigrams(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const setA = bigrams(a);
  const setB = bigrams(b);
  if (!setA.size || !setB.size) return 0;
  let inter = 0;
  for (const bg of setA) {
    if (setB.has(bg)) inter += 1;
  }
  return (2 * inter) / (setA.size + setB.size);
}

function tokenJaccard(a, b) {
  const tokA = new Set(a.split(' ').filter(Boolean));
  const tokB = new Set(b.split(' ').filter(Boolean));
  if (!tokA.size || !tokB.size) return 0;
  let inter = 0;
  for (const t of tokA) {
    if (tokB.has(t)) inter += 1;
  }
  const union = tokA.size + tokB.size - inter;
  return union ? inter / union : 0;
}

function titleSimilarity(a, b) {
  const ca = cleanTitleForMatch(a);
  const cb = cleanTitleForMatch(b);
  if (!ca || !cb) return 0;
  if (ca === cb) return 1.0;

  const compactA = ca.replace(/\s+/g, '');
  const compactB = cb.replace(/\s+/g, '');
  const dice = diceBigrams(compactA, compactB);
  const jacc = tokenJaccard(ca, cb);
  return Math.max(dice * 0.55 + jacc * 0.45, dice * 0.85);
}

function normalizeStatus(raw) {
  const s = stripAccents(String(raw || '')).toLowerCase().trim();
  if (!s) return '';
  if (METADATA_STATUSES.includes(s)) return s;
  if (/\b(hiatus|paused?|on hold|tam ngung|tam dung|tam hoan)\b/.test(s)) {
    return 'hiatus';
  }
  if (/\b(ongoing|releasing|publishing|active|dang ra|dang tien hanh|dang cap nhat|chua hoan|chua full|chua du|tiep tuc|con tiep)\b/.test(s)) {
    return 'ongoing';
  }
  if (/\b(completed?|complete|finished|done|full|end|da hoan thanh|hoan thanh|ket thuc|tron bo|du bo|da du|da xong|xong)\b/.test(s)) {
    return 'completed';
  }
  if (/\b(cancelled?|canceled|dropped?|discontinued|da huy|huy|ngung dich|ngung ra|bo do|drop)\b/.test(s)) {
    return 'cancelled';
  }
  return '';
}

function parseRating(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return null;
    let val = raw;
    if (val > 10 && val <= 100) val /= 10;
    val = Math.min(10, val);
    return Math.round(val * 10) / 10;
  }
  const str = String(raw).trim().replace(',', '.');
  if (!str) return null;

  const slashMatch = /^(-?\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/.exec(str);
  if (slashMatch) {
    const num = Number(slashMatch[1]);
    const den = Number(slashMatch[2]);
    if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0 || num < 0) return null;
    const scaled = Math.min(10, (num / den) * 10);
    return Math.round(scaled * 10) / 10;
  }

  const pctMatch = /^(\d+(?:\.\d+)?)\s*%$/.exec(str);
  if (pctMatch) {
    const pct = Number(pctMatch[1]);
    if (!Number.isFinite(pct) || pct < 0) return null;
    const scaled = Math.min(10, pct / 10);
    return Math.round(scaled * 10) / 10;
  }

  const numMatch = /^\s*(-?\d+(?:\.\d+)?)/.exec(str) || /(\d+(?:\.\d+)?)/.exec(str);
  if (!numMatch) return null;
  let val = Number(numMatch[1]);
  if (!Number.isFinite(val) || val < 0) return null;
  if (val > 10 && val <= 100) val /= 10;
  val = Math.min(10, val);
  return Math.round(val * 10) / 10;
}

function parseGenres(raw, maxItems = 15) {
  const arr = Array.isArray(raw)
    ? raw
    : String(raw || '').split(/[,;|•\n]+/);
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const cleaned = String(item || '').trim().replace(/\s+/g, ' ');
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= maxItems) break;
  }
  return out;
}

function parseYear(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const m = /\b(19\d{2}|20\d{2})\b/.exec(String(raw));
  if (!m) return null;
  const y = Number(m[1]);
  return Number.isInteger(y) && y >= 1900 && y <= 2100 ? y : null;
}

function normalizeVolumeCount(raw) {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!s || /^(?:-|–|—|--+|n\/a|none)$/i.test(s)) return '';
  return s.slice(0, 120);
}

function safeHttpUrl(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length > MAX_URL_LENGTH || /[\u0000-\u001f\u007f]/.test(s) || !HTTP_URL_RE.test(s)) {
    return '';
  }
  try {
    const parsed = new URL(s);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
      return '';
    }
    return s;
  } catch {
    return '';
  }
}

function stripHtmlTags(raw) {
  let s = String(raw || '').slice(0, MAX_DESCRIPTION_LENGTH);
  s = s
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n');

  for (let pass = 0; pass < 3 && /<[^>]+>/.test(s); pass += 1) {
    s = s.replace(/<[^>]+>/g, '');
  }

  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function sanitizeMetadataEntry(raw = {}, opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const now = typeof safeOpts.now === 'function' ? safeOpts.now : Date.now;
  const src = raw && typeof raw === 'object' ? raw : {};
  const sourceVal = String(src.source || '').trim();
  const allowedSource = ['sheet', 'mangadex', 'anilist', 'sheet+mangadex', 'sheet+anilist', 'manual'].includes(sourceVal)
    ? sourceVal
    : 'manual';
  const altTitles = parseGenres(src.altTitles, 10);
  const genres = parseGenres(src.genres, 15);
  const rating = parseRating(src.rating);
  const year = parseYear(src.year);
  const status = normalizeStatus(src.status);
  const updatedAt = Number(src.updatedAt);

  return {
    title: String(src.title || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_TITLE_LENGTH),
    altTitles,
    author: String(src.author || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_AUTHOR_LENGTH),
    rating,
    status,
    year,
    volumeCount: normalizeVolumeCount(src.volumeCount),
    genres,
    description: stripHtmlTags(src.description || ''),
    coverUrl: safeHttpUrl(src.coverUrl),
    externalUrl: safeHttpUrl(src.externalUrl),
    source: allowedSource,
    manual: Boolean(src.manual),
    updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : now(),
  };
}

function mergeMetadataSources(sheetEntry, onlineEntry, opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const now = typeof safeOpts.now === 'function' ? safeOpts.now : Date.now;
  const safeSheet = sheetEntry && typeof sheetEntry === 'object' ? sheetEntry : null;
  const safeOnline = onlineEntry && typeof onlineEntry === 'object' ? onlineEntry : null;
  if (!safeSheet && !safeOnline) return null;
  if (!safeOnline) {
    return sanitizeMetadataEntry({ ...safeSheet, source: 'sheet', manual: false, updatedAt: now() }, { now });
  }
  if (!safeSheet) {
    return sanitizeMetadataEntry({ ...safeOnline, manual: false, updatedAt: now() }, { now });
  }

  const hybridSource = safeOnline.source === 'anilist' ? 'sheet+anilist' : 'sheet+mangadex';
  const merged = {
    title: safeOnline.title || safeSheet.title,
    altTitles: Array.isArray(safeOnline.altTitles) && safeOnline.altTitles.length
      ? safeOnline.altTitles
      : safeSheet.altTitles,
    author: safeOnline.author || safeSheet.author,
    rating: safeOnline.rating ?? safeSheet.rating ?? null,
    status: safeSheet.status || safeOnline.status,
    year: safeOnline.year ?? safeSheet.year ?? null,
    volumeCount: normalizeVolumeCount(safeSheet.volumeCount) || normalizeVolumeCount(safeOnline.volumeCount),
    genres: Array.isArray(safeOnline.genres) && safeOnline.genres.length
      ? safeOnline.genres
      : safeSheet.genres,
    // Prefer Sheet description (often curated Vietnamese info), fall back to online synopsis
    description: safeSheet.description || safeOnline.description,
    coverUrl: safeOnline.coverUrl || safeSheet.coverUrl,
    externalUrl: safeOnline.externalUrl || safeSheet.externalUrl,
    source: hybridSource,
    manual: false,
    updatedAt: now(),
  };
  return sanitizeMetadataEntry(merged, { now });
}

function isHtmlResponse(text, contentType) {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('text/html')) return true;
  const trimmed = String(text || '').trimStart().slice(0, 40).toLowerCase();
  return trimmed.startsWith('<!doctype') || trimmed.startsWith('<html');
}

function withRequestSignal(signal) {
  if (typeof AbortSignal === 'undefined' || typeof AbortSignal.timeout !== 'function') return signal;
  const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  if (!signal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timeoutSignal]);
  return signal;
}

async function extractHttpErrorDetail(res) {
  try {
    if (res && typeof res.text === 'function') {
      const txt = await res.text();
      if (!txt) return '';
      if (txt.length <= MAX_HTTP_ERROR_PARSE_CHARS) {
        try {
          const parsed = JSON.parse(txt);
          const msg = parsed && parsed.error && parsed.error.message;
          const reason =
            parsed &&
            parsed.error &&
            Array.isArray(parsed.error.errors) &&
            parsed.error.errors[0] &&
            parsed.error.errors[0].reason;
          if (msg && reason) return `${msg} [${reason}]`;
          if (msg) return String(msg);
        } catch {
          /* ignore json parse error */
        }
      }
      return isHtmlResponse(txt, '') ? '' : txt.slice(0, 140).trim();
    }
  } catch {
    /* ignore */
  }
  return '';
}

module.exports = {
  METADATA_STATUSES,
  BARE_ID_RE,
  HTTP_URL_RE,
  MAX_URL_LENGTH,
  MAX_DESCRIPTION_LENGTH,
  MAX_TITLE_MATCH_LENGTH,
  codedError,
  stripAccents,
  cleanTitleForMatch,
  titleSimilarity,
  normalizeStatus,
  parseRating,
  parseGenres,
  parseYear,
  normalizeVolumeCount,
  safeHttpUrl,
  stripHtmlTags,
  sanitizeMetadataEntry,
  mergeMetadataSources,
  isHtmlResponse,
  withRequestSignal,
  extractHttpErrorDetail,
};
