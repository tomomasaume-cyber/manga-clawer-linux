const MAX_LENGTH_FOLDER_NAME = 255;

/** Control characters & Unicode bidi override chars (Trojan Source / spoofing guard). */
const CONTROL_AND_BIDI_CHARS = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g;
/** Windows reserved device names. */
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
/** ASCII colon plus fullwidth / small / ratio colons that some volumes reject (EACCES/EINVAL). */
const COLON_LIKE_CHARS = /[:：﹕∶]/g;
/** Windows-illegal chars plus fullwidth lookalikes (／＼＊？＂＜＞｜). */
const WINDOWS_UNSAFE_CHARS = /[<>:"|?*\\/／＼＊？＂＜＞｜]/g;

/** Hệ thống tính NAME_MAX theo byte (UTF-8); cắt an toàn, không tách giữa byte ký tự. */
function truncateUtf8ToMaxBytes(str, maxBytes) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return '';
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) return str;
  let i = maxBytes - 1;
  while (i > 0 && (buf[i] & 0xc0) === 0x80) i -= 1;
  if ((buf[i] & 0xc0) === 0x80) return '';
  const lead = buf[i];
  const charLen =
    (lead & 0x80) === 0
      ? 1
      : (lead & 0xe0) === 0xc0
        ? 2
        : (lead & 0xf0) === 0xe0
          ? 3
          : (lead & 0xf8) === 0xf0
            ? 4
            : 1;
  const end = i + charLen <= maxBytes ? i + charLen : i;
  return buf.subarray(0, end).toString('utf8');
}

function neutralizeWindowsReservedName(name, maxBytes) {
  if (!name || !WINDOWS_RESERVED_NAME_RE.test(name)) return name;
  const candidate = `${name}_`;
  if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) return candidate;
  const trimmed = truncateUtf8ToMaxBytes(name, Math.max(0, maxBytes - 1));
  return trimmed ? `${trimmed}_` : '';
}

function stripUnsafePathChars(originalString) {
  let folderName = String(originalString).replace(CONTROL_AND_BIDI_CHARS, '');
  folderName = folderName.replace(COLON_LIKE_CHARS, ' ').replace(/\s+/g, ' ');
  folderName = folderName.replace(WINDOWS_UNSAFE_CHARS, '');
  folderName = folderName.trim();
  // Windows không cho phép tên thư mục kết thúc bằng dấu chấm hoặc khoảng trắng
  return folderName.replace(/[\s.]+$/g, '');
}

function formatFolderName(originalString, maxLength = MAX_LENGTH_FOLDER_NAME) {
  if (originalString == null || originalString === '') return '';
  const safeMax = Number.isFinite(maxLength) && maxLength > 0
    ? Math.min(Math.floor(maxLength), MAX_LENGTH_FOLDER_NAME)
    : MAX_LENGTH_FOLDER_NAME;
  let folderName = stripUnsafePathChars(originalString);
  folderName = folderName.substring(0, Math.min(folderName.length, safeMax));
  const result = truncateUtf8ToMaxBytes(folderName, safeMax).replace(/[\s.]+$/g, '');
  return neutralizeWindowsReservedName(result, safeMax);
}

function formatChapterTitle(title) {
  if (title == null) return '';
  let s = stripUnsafePathChars(String(title));
  s = s.substring(0, Math.min(s.length, MAX_LENGTH_FOLDER_NAME));
  const result = truncateUtf8ToMaxBytes(s, MAX_LENGTH_FOLDER_NAME).replace(/[\s.]+$/g, '');
  return neutralizeWindowsReservedName(result, MAX_LENGTH_FOLDER_NAME);
}

/**
 * Detect if a title, link text, or Cheerio element is a reader navigation shortcut
 * (e.g. "Đọc từ đầu", "Đọc mới nhất", "Đọc tiếp", "Read First", "Start Reading")
 * rather than an actual manga chapter.
 * @param {string|object} textOrEl - String title, Cheerio element, or chapter object
 * @returns {boolean}
 */
function isNavShortcutChapter(textOrEl) {
  if (!textOrEl) return false;
  let text = '';
  if (typeof textOrEl === 'string') {
    text = textOrEl;
  } else if (typeof textOrEl.text === 'function') {
    const $el = textOrEl;
    text = `${$el.text() || ''} ${$el.attr('title') || ''} ${$el.attr('aria-label') || ''}`;
  } else if (typeof textOrEl === 'object' && textOrEl.title) {
    text = String(textOrEl.title);
  }
  const clean = String(text).replace(/\s+/g, ' ').trim();
  if (!clean) return false;

  const isShortcut =
    /^(đọc\s*(từ\s*đầu|mới\s*nhất|tiếp)|doc\s*(tu\s*dau|moi\s*nhat|tiep)|read\s*(first|latest|now)(\s*chapter)?|start\s*reading)\b/i.test(clean) ||
    /đọc\s*từ\s*đầu/i.test(clean) ||
    /đọc\s*mới\s*nhất/i.test(clean) ||
    /đọc\s*tiếp/i.test(clean);

  if (!isShortcut) return false;

  // Guard: if it explicitly starts with Chapter/Chương/Chap number, it's a real chapter
  if (/^(chapter|chap|chương)\s*\d+/i.test(clean)) {
    return false;
  }

  return true;
}

const DEFAULT_CHAPTER_FOLDER_FORMAT = {
  mode: 'numbered',
  prefix: 'Chap',
  padDigits: 3,
  layout: 'subfolder',
};

/**
 * Chuẩn hoá cài đặt thư mục chương (settings.json / IPC).
 * @param {object} [input]
 * @returns {{ mode: 'numbered'|'original', prefix: string, padDigits: number, layout: 'subfolder'|'flat' }}
 */
function normalizeChapterFolderFormat(input) {
  const m = input && typeof input === 'object' ? input : {};
  const mode = m.mode === 'original' ? 'original' : 'numbered';
  let prefix = typeof m.prefix === 'string' ? m.prefix.trim() : DEFAULT_CHAPTER_FOLDER_FORMAT.prefix;
  if (mode === 'numbered' && prefix === '') {
    prefix = DEFAULT_CHAPTER_FOLDER_FORMAT.prefix;
  }
  let pad = Number(m.padDigits);
  if (!Number.isFinite(pad)) pad = DEFAULT_CHAPTER_FOLDER_FORMAT.padDigits;
  const padDigits = Math.max(1, Math.min(Math.floor(pad), 5));
  const layout = m.layout === 'flat' ? 'flat' : 'subfolder';
  const disambiguateGroup = Boolean(m.disambiguateGroup || m.includeGroupName);
  return { mode, prefix, padDigits, layout, disambiguateGroup };
}

function isFlatChapterLayout(formatOptions) {
  return normalizeChapterFolderFormat(formatOptions).layout === 'flat';
}

/**
 * Trích chuỗi số chương (gồm thập phân nếu có), ưu tiên sau từ khoá chapter/chap/chương/...
 * Chinese titles like "[第2部] 第13话" must use 13 (话), not 2 (部 = volume/part).
 * @param {string|null|undefined} title
 * @returns {string|null}
 */
function extractChapterNumberString(title) {
  if (title == null || title === '') return null;
  const s = String(title).slice(0, 500);
  const afterKw =
    /(?:chapter|chapters|chương|chap(?:ter)?|hồi|hoi|ch\.|c\.)\s*[-#:]?\s*(\d+(?:\.\d+)?)/i;
  const m1 = s.match(afterKw);
  if (m1) return m1[1];
  // Prefer 第N话/話/章/回 over earlier 第N部 (volume) numbers
  const chineseChapter = /第\s*(\d+(?:\.\d+)?)\s*[话話章回]/;
  const mChinese = s.match(chineseChapter);
  if (mChinese) return mChinese[1];
  const hash = /#\s*(\d+(?:\.\d+)?)/;
  const m2 = s.match(hash);
  if (m2) return m2[1];
  const tail = /(?:^|[\s/\-–—])(\d+(?:\.\d+)?)\s*$/;
  const m3 = s.match(tail);
  if (m3) return m3[1];
  const first = s.match(/(\d+(?:\.\d+)?)/);
  if (first) return first[1];
  return null;
}

function padNumericChapterString(numStr, padDigits) {
  const t = String(numStr).trim();
  const m = /^(\d+)(\.\d+)?$/.exec(t);
  if (!m) return t;
  const intPart = m[1];
  const dec = m[2] || '';
  const padded = intPart.padStart(padDigits, '0');
  return padded + dec;
}

/**
 * Tên thư mục một chương trên đĩa (khác với khóa DB = formatChapterTitle).
 * @param {string|null|undefined} title
 * @param {object} [formatOptions]
 */
function formatChapterFolderName(title, formatOptions) {
  const opts = normalizeChapterFolderFormat(formatOptions);
  if (opts.mode === 'original') {
    return formatChapterTitle(title);
  }
  const raw = extractChapterNumberString(title);
  if (raw == null) {
    return formatChapterTitle(title);
  }
  const padded = padNumericChapterString(raw, opts.padDigits);
  let label = opts.prefix ? `${opts.prefix} ${padded}` : padded;

  if (opts.disambiguateGroup) {
    const groupMatch =
      String(title || '').match(/\s*\{([^}]+)\}\s*$/) ||
      String(title || '').match(/\s*\[([^\]]+)\]\s*$/);
    if (groupMatch && groupMatch[1]?.trim()) {
      label += ` [${groupMatch[1].trim()}]`;
    }
  }

  return formatFolderName(label, MAX_LENGTH_FOLDER_NAME);
}

/**
 * Tiền tố tên file ảnh khi layout flat (vd. "Chap 001_").
 * @param {string|null|undefined} chapterTitle
 * @param {object} [formatOptions]
 */
function getFlatChapterImageNamePrefix(chapterTitle, formatOptions) {
  const label = formatChapterFolderName(chapterTitle, formatOptions);
  return label ? `${label}_` : '';
}

/**
 * Tên file ảnh một trang — subfolder: 001.jpg; flat: Chap 001_000.jpg
 * @param {string|null|undefined} chapterTitle
 * @param {number} pageIndex — 1-based
 * @param {string} ext — không gồm dấu chấm
 * @param {object} [formatOptions]
 */
function formatChapterPageFileName(chapterTitle, pageIndex, ext, formatOptions) {
  const safeExt =
    String(ext || 'jpg')
      .replace(/^\./, '')
      .replace(/[^a-zA-Z0-9]/g, '')
      .slice(0, 10)
      .toLowerCase() || 'jpg';
  const idx = Math.max(1, Math.floor(Number(pageIndex) || 1));
  if (isFlatChapterLayout(formatOptions)) {
    const label = formatChapterFolderName(chapterTitle, formatOptions);
    const pagePart = String(idx - 1).padStart(3, '0');
    const base = formatFolderName(`${label}_${pagePart}`, MAX_LENGTH_FOLDER_NAME);
    return `${base}.${safeExt}`;
  }
  return `${String(idx).padStart(3, '0')}.${safeExt}`;
}

/**
 * So sánh tiêu đề chương khi xuất file (PDF/CBZ) — số chương tăng dần.
 * @param {string|null|undefined} titleA
 * @param {string|null|undefined} titleB
 * @returns {number}
 */
function compareChapterTitlesForExport(titleA, titleB) {
  const na = extractChapterNumberString(titleA);
  const nb = extractChapterNumberString(titleB);
  if (na != null && nb != null) {
    const fa = parseFloat(na);
    const fb = parseFloat(nb);
    if (!Number.isNaN(fa) && !Number.isNaN(fb) && fa !== fb) return fa - fb;
    const c = na.localeCompare(nb, undefined, { numeric: true, sensitivity: 'base' });
    if (c !== 0) return c;
  }
  if (na != null && nb == null) return -1;
  if (na == null && nb != null) return 1;
  return String(titleA || '').localeCompare(String(titleB || ''), undefined, {
    numeric: true,
    sensitivity: 'base',
  });
}

/**
 * @param {Array<{ title?: string }>} chapters
 * @returns {Array<{ title?: string }>}
 */
function sortChaptersForExport(chapters) {
  if (!Array.isArray(chapters)) return [];
  return [...chapters].sort((a, b) => compareChapterTitlesForExport(a?.title, b?.title));
}

/**
 * Tên thư mục chương trong CBZ — prefix số thứ tự xuất để máy đọc sort đúng (strcmp).
 * @param {string|null|undefined} title
 * @param {number} chapterIndex1Based
 * @param {number} totalChapters
 * @param {object} [formatOptions]
 */
function formatExportZipChapterFolderName(title, chapterIndex1Based, totalChapters, formatOptions) {
  const total = Math.max(1, Math.floor(Number(totalChapters) || 1));
  const idx = Math.max(1, Math.floor(Number(chapterIndex1Based) || 1));
  const seqWidth = Math.max(3, String(total).length);
  const seq = String(idx).padStart(seqWidth, '0');
  const label =
    formatChapterFolderName(title, formatOptions) || formatChapterTitle(title) || 'chapter';
  return formatFolderName(`${seq} - ${label}`, MAX_LENGTH_FOLDER_NAME) || seq;
}

module.exports = {
  MAX_LENGTH_FOLDER_NAME,
  DEFAULT_CHAPTER_FOLDER_FORMAT,
  formatFolderName,
  formatChapterTitle,
  isNavShortcutChapter,
  normalizeChapterFolderFormat,
  formatChapterFolderName,
  extractChapterNumberString,
  isFlatChapterLayout,
  getFlatChapterImageNamePrefix,
  formatChapterPageFileName,
  compareChapterTitlesForExport,
  sortChaptersForExport,
  formatExportZipChapterFolderName,
};
