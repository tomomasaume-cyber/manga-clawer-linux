'use strict';

const {
  BARE_ID_RE,
  HTTP_URL_RE,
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
} = require('./normalize');

const DEFAULT_SHEET_URL =
  'https://docs.google.com/spreadsheets/d/1tD42IQu_DUp2BMWJ6-S-uHIVBpFSbmM4xS0cV2sJ0SM/edit?gid=1195986209#gid=1195986209';

const MAX_CSV_CHARS = 25 * 1024 * 1024;
const MAX_CSV_ROWS = 50_000;
const MAX_CSV_COLS = 512;
const MAX_FOLDER_IDS_PER_ROW = 50;

const SHEET_ID_RE = /\/spreadsheets\/d\/([A-Za-z0-9_-]{10,128})/;
const GID_RE = /[?&#]gid=(\d+)/;

const HEADER_ALIASES = {
  title: [
    'ten noi dung', 'ten mo ta', 'ten truyen noi dung', 'ten truyen mo ta', 'ten truyen va mo ta',
    'ten truyen', 'ten', 'tieu de', 'title', 'name', 'manga', 'series', 'bo truyen', 'truyen',
    'original title', 'main title',
  ],
  altTitles: [
    'ten truyen khac', 'ten khac', 'ten phu', 'ten tieng anh', 'alt title', 'alt titles',
    'alternative title', 'alternative titles', 'other name', 'other names', 'alias', 'aliases',
    'synonym', 'synonyms', 'english title', 'romaji',
  ],
  author: [
    'tac gia', 'tacgia', 'author', 'authors', 'writer', 'mangaka', 'artist', 'creator', 'hoa si',
  ],
  rating: [
    'danh gia', 'diem', 'rate', 'rating', 'score', 'rank', 'star', 'stars', 'vote',
  ],
  status: [
    'trang thai', 'tinh trang', 'status', 'state', 'progress',
  ],
  genres: [
    'the loai', 'theloai', 'genre', 'genres', 'tag', 'tags', 'category', 'categories', 'phan loai',
  ],
  description: [
    'mo ta', 'tom tat', 'noi dung', 'gioi thieu', 'summary', 'synopsis', 'description', 'desc', 'plot', 'review', 'ghi chu', 'note',
  ],
  year: [
    'nam', 'nam phat hanh', 'year', 'release year', 'published', 'nam xuat ban',
  ],
  volumeCount: [
    'so luong tap', 'so tap', 'so luong', 'tong so tap', 'tong tap', 'so quyen', 'so chuong',
    'volume count', 'volumes', 'chapters', 'qty', 'quantity', 'tap', 'sl', 'vol', 'chuong',
  ],
  externalUrl: [
    'link', 'url', 'source link', 'mangadex', 'anilist', 'mal', 'info link', 'web', 'trang chu', 'nguon', 'link goc',
  ],
  coverUrl: [
    'anh bia', 'cover', 'cover url', 'image', 'poster', 'thumbnail', 'thumb', 'anh',
  ],
};

function parseGoogleSheetUrl(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  const sheetMatch = SHEET_ID_RE.exec(raw);
  if (sheetMatch) {
    const gidMatch = GID_RE.exec(raw);
    return { spreadsheetId: sheetMatch[1], gid: gidMatch ? gidMatch[1] : null };
  }
  if (BARE_ID_RE.test(raw)) {
    return { spreadsheetId: raw, gid: null };
  }
  return null;
}

/**
 * RFC-4180 CSV parser supporting UTF-8 BOM, quoted fields, escaped `""`,
 * embedded newlines inside quotes, and CRLF / LF line endings.
 */
function parseCsv(text) {
  if (typeof text !== 'string') return [];
  if (text.length > MAX_CSV_CHARS) {
    throw new Error('CSV input exceeds maximum allowed size');
  }
  let src = text;
  if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);
  if (!src) return [];

  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  const pushCell = (val) => {
    if (row.length < MAX_CSV_COLS) {
      row.push(val);
    }
  };
  const pushRow = () => {
    if (rows.length < MAX_CSV_ROWS) {
      rows.push(row);
    }
  };

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      pushCell(field);
      field = '';
    } else if (ch === '\r') {
      if (src[i + 1] === '\n') i += 1;
      pushCell(field);
      pushRow();
      row = [];
      field = '';
      if (rows.length >= MAX_CSV_ROWS) break;
    } else if (ch === '\n') {
      pushCell(field);
      pushRow();
      row = [];
      field = '';
      if (rows.length >= MAX_CSV_ROWS) break;
    } else {
      field += ch;
    }
  }

  if (rows.length < MAX_CSV_ROWS && (field.length > 0 || row.length > 0)) {
    pushCell(field);
    pushRow();
  }

  while (rows.length && rows[rows.length - 1].every((c) => c === '')) {
    rows.pop();
  }
  return rows;
}

function normalizeHeaderCell(cell) {
  return stripAccents(String(cell || ''))
    .toLowerCase()
    .replace(/[_\-\/|:.()[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const SORTED_SUBSTRING_ALIASES = Object.entries(HEADER_ALIASES)
  .flatMap(([field, aliases]) => aliases.filter((a) => a.length >= 4).map((alias) => ({ field, alias })))
  .sort((a, b) => b.alias.length - a.alias.length);

function matchHeaderField(cellText) {
  const norm = normalizeHeaderCell(cellText);
  if (!norm) return null;
  for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
    for (const alias of aliases) {
      if (norm === alias) return field;
    }
  }
  for (const { field, alias } of SORTED_SUBSTRING_ALIASES) {
    if (norm.includes(alias)) return field;
  }
  return null;
}

function parseTitleBlock(block) {
  const lines = String(block || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return {
    title: lines[0] || '',
    description: lines.slice(1).join('\n'),
  };
}

function normalizeGoogleDriveImageUrl(urlString) {
  const rawUrl = String(urlString || '').trim();
  if (!rawUrl || !HTTP_URL_RE.test(rawUrl)) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'drive.google.com' && host !== 'docs.google.com') return rawUrl;
    let fileId = parsed.searchParams.get('id');
    if (!fileId) {
      const m = /\/file\/d\/([A-Za-z0-9_-]+)/.exec(parsed.pathname);
      if (m) fileId = m[1];
    }
    if (!fileId || !BARE_ID_RE.test(fileId)) return rawUrl;
    return `https://drive.google.com/thumbnail?id=${encodeURIComponent(fileId)}&sz=w800`;
  } catch {
    return rawUrl;
  }
}

function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractFormulaUrl(cellText, fnNames) {
  if (!Array.isArray(fnNames) || fnNames.length === 0) return '';
  const normalized = String(cellText || '').trim().replace(/^\++/, '=').replace(/^'=/, '=');
  for (const fn of fnNames) {
    const safeFn = escapeRegex(fn);
    if (!safeFn) continue;
    const dq = new RegExp(`${safeFn}\\s*\\(\\s*"([^"]+)"`, 'i').exec(normalized);
    if (dq && dq[1] && HTTP_URL_RE.test(dq[1].trim())) return dq[1].trim();
    const sq = new RegExp(`${safeFn}\\s*\\(\\s*'([^']+)'`, 'i').exec(normalized);
    if (sq && sq[1] && HTTP_URL_RE.test(sq[1].trim())) return sq[1].trim();
  }
  return '';
}

function coverUrlFromCell(rawValue) {
  const cell = String(rawValue ?? '').trim();
  if (!cell) return '';
  if (HTTP_URL_RE.test(cell)) return normalizeGoogleDriveImageUrl(cell);
  const inner = extractFormulaUrl(cell, ['IMAGE', 'HYPERLINK']);
  return inner ? normalizeGoogleDriveImageUrl(inner) : '';
}

function httpUrlFromCell(rawValue) {
  const cell = String(rawValue ?? '').trim();
  if (!cell) return '';
  if (HTTP_URL_RE.test(cell)) return cell;
  return extractFormulaUrl(cell, ['HYPERLINK']);
}

function extractFolderIds(cells) {
  if (!Array.isArray(cells)) return [];
  const ids = new Set();
  const folderRe = /\/folders\/([A-Za-z0-9_-]{10,128})/g;
  for (const rawCell of cells) {
    if (ids.size >= MAX_FOLDER_IDS_PER_ROW) break;
    const candidates = [String(rawCell || '').trim(), httpUrlFromCell(rawCell)].filter(Boolean);
    for (const s of candidates) {
      folderRe.lastIndex = 0;
      let m;
      while ((m = folderRe.exec(s)) !== null) {
        ids.add(m[1]);
        if (ids.size >= MAX_FOLDER_IDS_PER_ROW) break;
      }
      if (ids.size >= MAX_FOLDER_IDS_PER_ROW) break;
      const idParam = /[?&]id=([A-Za-z0-9_-]{10,128})/.exec(s);
      if (idParam) {
        ids.add(idParam[1]);
        if (ids.size >= MAX_FOLDER_IDS_PER_ROW) break;
      }
    }
  }
  return [...ids];
}

function buildMappedRow({
  rawTitle,
  altRaw,
  author,
  ratingRaw,
  statusRaw,
  genresRaw,
  descRaw,
  yearRaw,
  volumeCountRaw,
  externalRaw,
  coverRaw,
  allCells,
}) {
  const folderIds = extractFolderIds(allCells);
  const titleBlock = parseTitleBlock(rawTitle);
  const title = titleBlock.title;
  const altTitles = parseGenres(altRaw, 10);
  if (!title && !folderIds.length) return null;

  const mergedDesc = String(descRaw || '').trim() || titleBlock.description;
  const externalUrl = safeHttpUrl(httpUrlFromCell(externalRaw) || externalRaw);
  const coverUrl = safeHttpUrl(coverUrlFromCell(coverRaw) || coverRaw);

  return {
    title,
    altTitles,
    folderIds,
    author: String(author || '').trim(),
    rating: parseRating(ratingRaw),
    status: normalizeStatus(statusRaw),
    genres: parseGenres(genresRaw, 15),
    description: stripHtmlTags(mergedDesc),
    year: parseYear(yearRaw),
    volumeCount: normalizeVolumeCount(volumeCountRaw),
    externalUrl,
    coverUrl,
  };
}

function isCatalogHeaderRow(row) {
  if (!Array.isArray(row)) return false;
  const c0 = stripAccents(String(row[0] || '')).trim().toLowerCase();
  const c2 = stripAccents(String(row[2] || '')).trim().toLowerCase();
  if (/^(stt|#|no|col\s*\d+)$/.test(c0)) return true;
  if (/^(ten|title|name|col\s*\d+)$/.test(c2)) return true;
  return false;
}

function parsePositionalCatalogGrid(grid) {
  if (!Array.isArray(grid) || !grid.length) return [];
  const out = [];
  const limit = Math.min(grid.length, MAX_CSV_ROWS);
  for (let i = 0; i < limit; i += 1) {
    const row = grid[i];
    if (!Array.isArray(row) || row.every((c) => !String(c || '').trim())) continue;
    if (i === 0 && isCatalogHeaderRow(row)) continue;
    if (row.length < 9) continue;

    const mapped = buildMappedRow({
      rawTitle: row[2],
      altRaw: '',
      author: row[9],
      ratingRaw: row[8],
      statusRaw: row[6],
      genresRaw: row[10],
      descRaw: '',
      yearRaw: '',
      volumeCountRaw: row[4],
      externalRaw: row[5],
      coverRaw: row[1],
      allCells: row,
    });
    if (
      mapped &&
      mapped.title &&
      (mapped.author || mapped.genres.length > 0 || mapped.rating !== null || mapped.volumeCount || mapped.coverUrl || mapped.externalUrl)
    ) {
      out.push(mapped);
    }
  }
  return out;
}

function parseSheetGrid(grid) {
  if (!Array.isArray(grid) || !grid.length) return [];

  let headerIdx = -1;
  let colMap = Object.create(null);
  let bestHits = -1;
  const scanLimit = Math.min(5, grid.length);
  for (let i = 0; i < scanLimit; i += 1) {
    const row = grid[i];
    if (!Array.isArray(row) || row.every((c) => !String(c || '').trim())) continue;
    const candidate = Object.create(null);
    let hits = 0;
    row.forEach((cell, colIdx) => {
      const field = matchHeaderField(cell);
      if (field && candidate[field] === undefined) {
        candidate[field] = colIdx;
        hits += 1;
      }
    });
    const qualifies = hits >= 2 || candidate.title !== undefined;
    if (!qualifies) continue;
    const better =
      hits > bestHits ||
      (hits === bestHits && candidate.title !== undefined && colMap.title === undefined);
    if (better) {
      bestHits = hits;
      headerIdx = i;
      colMap = candidate;
    }
  }

  if (headerIdx !== -1 && colMap.title !== undefined) {
    const isCatalogAMLayout =
      colMap.title === 2 &&
      (colMap.author === 9 ||
        colMap.genres === 10 ||
        colMap.rating === 8 ||
        colMap.status === 6 ||
        colMap.externalUrl === 5);

    if (isCatalogAMLayout) {
      for (const [field, idx] of Object.entries(colMap)) {
        if (field !== 'volumeCount' && idx === 4) {
          delete colMap[field];
        }
      }
    } else if (colMap.volumeCount === undefined && colMap.title === 2 && !Object.values(colMap).includes(4)) {
      colMap.volumeCount = 4;
    }

    const getCell = (row, field) => {
      const idx = colMap[field];
      return idx !== undefined && idx < row.length ? String(row[idx] || '').trim() : '';
    };
    const out = [];
    const maxRowIdx = Math.min(grid.length, headerIdx + 1 + MAX_CSV_ROWS);
    for (let i = headerIdx + 1; i < maxRowIdx; i += 1) {
      const row = grid[i];
      if (!Array.isArray(row) || row.every((c) => !String(c || '').trim())) continue;
      const volRaw = isCatalogAMLayout
        ? normalizeVolumeCount(row[4]) || getCell(row, 'volumeCount')
        : getCell(row, 'volumeCount');
      const statusRaw = isCatalogAMLayout
        ? getCell(row, 'status') || String(row[6] || '').trim()
        : getCell(row, 'status');
      const mapped = buildMappedRow({
        rawTitle: getCell(row, 'title'),
        altRaw: getCell(row, 'altTitles'),
        author: getCell(row, 'author'),
        ratingRaw: getCell(row, 'rating'),
        statusRaw,
        genresRaw: getCell(row, 'genres'),
        descRaw: getCell(row, 'description'),
        yearRaw: getCell(row, 'year'),
        volumeCountRaw: volRaw,
        externalRaw: getCell(row, 'externalUrl'),
        coverRaw: getCell(row, 'coverUrl'),
        allCells: row,
      });
      if (mapped) out.push(mapped);
    }
    if (out.length > 0) return out;
  }

  return parsePositionalCatalogGrid(grid);
}

function parseSheetRows(csvText) {
  return parseSheetGrid(parseCsv(csvText));
}

function leadingTitleSegment(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const parts = s.split(/\s+(?:[-–—:|])\s+/);
  if (parts.length < 2) return '';
  const head = String(parts[0] || '').trim();
  return cleanTitleForMatch(head).length >= 4 ? head : '';
}

function matchSheetRow(series, sheetRows, extraTitles = []) {
  if (!series || !Array.isArray(sheetRows) || !sheetRows.length) return null;
  const folderId = String(series.folderId || series.id || '').trim();

  if (folderId) {
    const byFolder = sheetRows.find(
      (r) => r && typeof r === 'object' && Array.isArray(r.folderIds) && r.folderIds.includes(folderId)
    );
    if (byFolder) {
      return sanitizeMetadataEntry({ ...byFolder, source: 'sheet', manual: false });
    }
  }

  const rawQueries = [series.title, ...(Array.isArray(extraTitles) ? extraTitles : [])]
    .map((q) => String(q || '').trim())
    .filter(Boolean);
  const querySeen = new Set();
  const queryList = [];
  for (const q of rawQueries) {
    const lead = leadingTitleSegment(q);
    for (const variant of lead ? [q, lead] : [q]) {
      const clean = cleanTitleForMatch(variant);
      if (clean && !querySeen.has(clean)) {
        querySeen.add(clean);
        queryList.push({ raw: variant, clean });
      }
    }
  }

  if (!queryList.length) return null;

  for (const q of queryList) {
    for (const r of sheetRows) {
      if (!r || typeof r !== 'object') continue;
      const rowTitles = [r.title, leadingTitleSegment(r.title), ...(Array.isArray(r.altTitles) ? r.altTitles : [])].filter(Boolean);
      for (const rt of rowTitles) {
        if (cleanTitleForMatch(rt) === q.clean) {
          return sanitizeMetadataEntry({ ...r, source: 'sheet', manual: false });
        }
      }
    }
  }

  let bestRow = null;
  let bestScore = 0;
  for (const r of sheetRows) {
    if (!r || typeof r !== 'object') continue;
    const candidates = [r.title, leadingTitleSegment(r.title), ...(Array.isArray(r.altTitles) ? r.altTitles : [])].filter(Boolean);
    for (const q of queryList) {
      for (const cand of candidates) {
        const score = titleSimilarity(q.raw, cand);
        if (score > bestScore) {
          bestScore = score;
          bestRow = r;
        }
      }
    }
  }

  if (bestRow && bestScore >= 0.78) {
    return sanitizeMetadataEntry({ ...bestRow, source: 'sheet', manual: false });
  }
  return null;
}

module.exports = {
  DEFAULT_SHEET_URL,
  parseGoogleSheetUrl,
  parseCsv,
  parseTitleBlock,
  normalizeGoogleDriveImageUrl,
  extractFormulaUrl,
  coverUrlFromCell,
  httpUrlFromCell,
  extractFolderIds,
  parsePositionalCatalogGrid,
  parseSheetGrid,
  parseSheetRows,
  matchSheetRow,
  MAX_CSV_CHARS,
  MAX_CSV_ROWS,
  MAX_CSV_COLS,
};
