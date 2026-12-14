'use strict';

const { parseXlsxBuffer } = require('../gdriveXlsxReader');
const {
  codedError,
  isHtmlResponse,
  withRequestSignal,
  extractHttpErrorDetail,
} = require('./normalize');
const {
  DEFAULT_SHEET_URL,
  parseGoogleSheetUrl,
  parseSheetGrid,
  parseSheetRows,
} = require('./sheetParser');

const MAX_SHEET_CSV_BYTES = 20 * 1024 * 1024;
const MAX_SHEET_XLSX_BYTES = 25 * 1024 * 1024;

function resolveMaxBytes(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

async function tryFetchCsv(url, { headers = {}, fetchImpl = fetch, signal, maxBytes = MAX_SHEET_CSV_BYTES }) {
  const limit = resolveMaxBytes(maxBytes, MAX_SHEET_CSV_BYTES);
  const res = await fetchImpl(url, { headers, signal: withRequestSignal(signal) });
  const contentType = res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-type') : '';
  const contentLength = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : 0);
  if (!res.ok) {
    return { ok: false, status: res.status, authBlocked: res.status === 401 || res.status === 403, detail: `HTTP ${res.status}` };
  }
  if (Number.isFinite(contentLength) && contentLength > limit) {
    return { ok: false, status: res.status, authBlocked: false, detail: 'Sheet payload exceeds size limit' };
  }
  const text = typeof res.text === 'function' ? await res.text() : '';
  if (Buffer.byteLength(text, 'utf8') > limit) {
    return { ok: false, status: res.status, authBlocked: false, detail: 'Sheet payload exceeds size limit' };
  }
  if (isHtmlResponse(text, contentType)) {
    return { ok: false, status: res.status, authBlocked: true, detail: 'HTML login page' };
  }
  return { ok: true, csvText: text };
}

async function fetchGoogleSheetCsv(rawOpts) {
  if (rawOpts !== undefined && (rawOpts === null || typeof rawOpts !== 'object')) {
    throw codedError('SHEET_INVALID_URL', 'Invalid Google Sheet URL');
  }
  const opts = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  const { sheetUrl = DEFAULT_SHEET_URL, auth = null, fetchImpl = fetch, signal, maxBytes = MAX_SHEET_CSV_BYTES } = opts;
  const parsed = parseGoogleSheetUrl(sheetUrl);
  if (!parsed) {
    throw codedError('SHEET_INVALID_URL', 'Invalid Google Sheet URL');
  }
  const { spreadsheetId, gid } = parsed;
  const exportUrl = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(spreadsheetId)}/export?format=csv${
    gid ? `&gid=${encodeURIComponent(gid)}` : ''
  }`;
  const driveExportUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
    spreadsheetId
  )}/export?mimeType=text/csv&supportsAllDrives=true`;

  let sawAuthBlock = false;
  const connected = Boolean(auth && typeof auth.status === 'function' && auth.status().connected);

  if (connected && typeof auth.getValidToken === 'function') {
    try {
      const token = await auth.getValidToken();
      if (token) {
        const authHeader = { Authorization: `Bearer ${token}` };
        const direct = await tryFetchCsv(exportUrl, { headers: authHeader, fetchImpl, signal, maxBytes });
        if (direct.ok) return direct.csvText;
        if (direct.authBlocked) sawAuthBlock = true;

        const driveRes = await tryFetchCsv(driveExportUrl, { headers: authHeader, fetchImpl, signal, maxBytes });
        if (driveRes.ok) return driveRes.csvText;
        if (driveRes.authBlocked) sawAuthBlock = true;
      }
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      if (e && (e.code === 'GDRIVE_AUTH_FAILED' || e.code === 'GDRIVE_INSUFFICIENT_SCOPE')) sawAuthBlock = true;
    }
  }

  try {
    const anon = await tryFetchCsv(exportUrl, { fetchImpl, signal, maxBytes });
    if (anon.ok) return anon.csvText;
    if (anon.authBlocked) sawAuthBlock = true;
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    throw codedError('SHEET_FETCH_FAILED', String((e && e.message) || e));
  }

  if (sawAuthBlock) {
    throw codedError('SHEET_AUTH_REQUIRED', 'Google Sheet requires authentication or permission');
  }
  throw codedError('SHEET_FETCH_FAILED', 'Failed to fetch Google Sheet CSV');
}

async function tryFetchXlsx(url, { headers = {}, fetchImpl = fetch, signal, gid = null, maxBytes = MAX_SHEET_XLSX_BYTES }) {
  const limit = resolveMaxBytes(maxBytes, MAX_SHEET_XLSX_BYTES);
  const res = await fetchImpl(url, { headers, signal: withRequestSignal(signal) });
  const contentType = res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-type') : '';
  const contentLength = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : 0);
  if (!res.ok) {
    const apiMsg = await extractHttpErrorDetail(res);
    return {
      ok: false,
      status: res.status,
      authBlocked: res.status === 401 || res.status === 403,
      detail: apiMsg ? `HTTP ${res.status}: ${apiMsg}` : `HTTP ${res.status}`,
    };
  }
  if (Number.isFinite(contentLength) && contentLength > limit) {
    return { ok: false, status: res.status, authBlocked: false, detail: 'Sheet payload exceeds size limit' };
  }
  if (String(contentType || '').toLowerCase().includes('text/html')) {
    return { ok: false, status: res.status, authBlocked: true, detail: 'HTML login page' };
  }
  if (typeof res.arrayBuffer !== 'function') {
    return { ok: false, status: res.status, authBlocked: false, detail: 'binary unsupported' };
  }
  const ab = await res.arrayBuffer();
  const buf = Buffer.from(ab);
  if (buf.length > limit) {
    return { ok: false, status: res.status, authBlocked: false, detail: 'Sheet payload exceeds size limit' };
  }
  if (!buf.length || buf[0] !== 0x50 || buf[1] !== 0x4b) {
    const head = buf.slice(0, 40).toString('utf8');
    return { ok: false, status: res.status, authBlocked: isHtmlResponse(head, contentType), detail: 'Invalid XLSX payload' };
  }
  const parsed = await parseXlsxBuffer(buf, { gid });
  return { ok: true, parsed };
}

function rowsFromParsedXlsx(parsed) {
  const sheets = Array.isArray(parsed && parsed.sheets) ? parsed.sheets : [];
  for (const sheet of sheets) {
    const rows = parseSheetGrid(sheet.rows);
    if (rows.length > 0) return rows;
  }
  return [];
}

async function fetchGoogleSheetRows(rawOpts) {
  if (rawOpts !== undefined && (rawOpts === null || typeof rawOpts !== 'object')) {
    throw codedError('SHEET_INVALID_URL', 'Invalid Google Sheet URL');
  }
  const opts = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  const { sheetUrl = DEFAULT_SHEET_URL, auth = null, fetchImpl = fetch, signal, maxBytes } = opts;
  const parsedUrl = parseGoogleSheetUrl(sheetUrl);
  if (!parsedUrl) {
    throw codedError('SHEET_INVALID_URL', 'Invalid Google Sheet URL');
  }
  const { spreadsheetId, gid } = parsedUrl;
  const csvExportUrl = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(spreadsheetId)}/export?format=csv${
    gid ? `&gid=${encodeURIComponent(gid)}` : ''
  }`;
  const gvizCsvUrl = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(spreadsheetId)}/gviz/tq?tqx=out:csv${
    gid ? `&gid=${encodeURIComponent(gid)}` : ''
  }`;
  const driveXlsxUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
    spreadsheetId
  )}/export?mimeType=application/vnd.openxmlformats-officedocument.spreadsheetml.sheet&supportsAllDrives=true`;
  const driveCsvUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
    spreadsheetId
  )}/export?mimeType=text/csv&supportsAllDrives=true`;

  let sawAuthBlock = false;
  let parsedAnyEmpty = false;
  let lastDetail = '';
  const connected = Boolean(auth && typeof auth.status === 'function' && auth.status().connected);

  if (connected && typeof auth.getValidToken === 'function') {
    try {
      const token = await auth.getValidToken();
      if (token) {
        const authHeader = { Authorization: `Bearer ${token}` };

        // 1. Primary: Drive API XLSX export (supports all worksheet tabs, formulas & hyperlinks)
        const xlsxRes = await tryFetchXlsx(driveXlsxUrl, {
          headers: authHeader,
          fetchImpl,
          signal,
          gid,
          maxBytes: resolveMaxBytes(maxBytes, MAX_SHEET_XLSX_BYTES),
        });
        if (xlsxRes.ok) {
          const rows = rowsFromParsedXlsx(xlsxRes.parsed);
          if (rows.length > 0) return rows;
          parsedAnyEmpty = true;
        } else {
          if (xlsxRes.detail) lastDetail = xlsxRes.detail;
          if (xlsxRes.authBlocked) sawAuthBlock = true;
        }

        // 2. Fallback: direct CSV with gid, then Drive CSV export
        const directCsv = await tryFetchCsv(csvExportUrl, {
          headers: authHeader,
          fetchImpl,
          signal,
          maxBytes: resolveMaxBytes(maxBytes, MAX_SHEET_CSV_BYTES),
        });
        if (directCsv.ok) {
          const rows = parseSheetRows(directCsv.csvText);
          if (rows.length > 0) return rows;
          parsedAnyEmpty = true;
        } else if (directCsv.authBlocked) {
          sawAuthBlock = true;
        }

        const driveCsv = await tryFetchCsv(driveCsvUrl, {
          headers: authHeader,
          fetchImpl,
          signal,
          maxBytes: resolveMaxBytes(maxBytes, MAX_SHEET_CSV_BYTES),
        });
        if (driveCsv.ok) {
          const rows = parseSheetRows(driveCsv.csvText);
          if (rows.length > 0) return rows;
          parsedAnyEmpty = true;
        } else {
          if (driveCsv.detail && !lastDetail) lastDetail = driveCsv.detail;
          if (driveCsv.authBlocked) sawAuthBlock = true;
        }
      }
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      if (e && (e.code === 'GDRIVE_AUTH_FAILED' || e.code === 'GDRIVE_INSUFFICIENT_SCOPE')) sawAuthBlock = true;
      if (e && e.message) lastDetail = e.message;
    }
  }

  for (const publicUrl of [csvExportUrl, gvizCsvUrl]) {
    try {
      const anon = await tryFetchCsv(publicUrl, {
        fetchImpl,
        signal,
        maxBytes: resolveMaxBytes(maxBytes, MAX_SHEET_CSV_BYTES),
      });
      if (anon.ok) {
        const rows = parseSheetRows(anon.csvText);
        if (rows.length > 0) return rows;
        parsedAnyEmpty = true;
      } else if (anon.detail && !lastDetail) {
        lastDetail = anon.detail;
      } else if (anon.authBlocked) {
        sawAuthBlock = true;
      }
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
    }
  }

  if (parsedAnyEmpty) return [];
  if (sawAuthBlock) {
    throw codedError(
      'SHEET_AUTH_REQUIRED',
      lastDetail ? `Google Sheet requires authentication or permission (${lastDetail})` : 'Google Sheet requires authentication or permission',
    );
  }
  throw codedError('SHEET_FETCH_FAILED', lastDetail ? `Failed to fetch Google Sheet (${lastDetail})` : 'Failed to fetch Google Sheet');
}

module.exports = {
  MAX_SHEET_CSV_BYTES,
  MAX_SHEET_XLSX_BYTES,
  fetchGoogleSheetCsv,
  fetchGoogleSheetRows,
};
