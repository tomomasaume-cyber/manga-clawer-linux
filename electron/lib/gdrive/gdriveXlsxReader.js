'use strict';

/**
 * Lightweight in-memory XLSX parser (yauzl + cheerio XML mode) to read all
 * worksheet tabs, preserved `=IMAGE(...)` / `=HYPERLINK(...)` formulas, and
 * `<hyperlinks>` relationships exported from Google Sheets via Drive API.
 */

const path = require('path');
const yauzl = require('yauzl');
const cheerio = require('cheerio');

const MAX_XML_BYTES = 25 * 1024 * 1024;
const MAX_TOTAL_XML_BYTES = 50 * 1024 * 1024;
const MAX_XML_ENTRIES = 500;
const MAX_ZIP_ENTRIES = 10_000;
const MAX_XLSX_BUFFER_BYTES = 100 * 1024 * 1024;
const MAX_SHARED_STRINGS = 200_000;
const MAX_ROWS_PER_SHEET = 50_000;
const MAX_CELLS_PER_SHEET = 500_000;
const MAX_SHEETS = 100;
const MAX_COL_INDEX = 16383; // Excel max column XFD
const PREFERRED_SHEET_RE = /danh\s*s[aá]ch|catalog|manga|truy[eệ]n/i;

function colLettersToIndex(ref) {
  const m = /^([A-Za-z]+)\d+$/.exec(String(ref || '').trim());
  if (!m) return -1;
  const letters = m[1].toUpperCase();
  if (letters.length > 3) return -1;
  let idx = 0;
  for (let i = 0; i < letters.length; i += 1) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  const zeroBased = idx - 1;
  return zeroBased >= 0 && zeroBased <= MAX_COL_INDEX ? zeroBased : -1;
}

function readZipEntry(zipfile, entry, maxBytes = MAX_XML_BYTES) {
  return new Promise((resolve, reject) => {
    if (entry.uncompressedSize > maxBytes) {
      reject(new Error(`XLSX entry too large: ${entry.fileName}`));
      return;
    }
    zipfile.openReadStream(entry, (err, stream) => {
      if (err) {
        reject(err);
        return;
      }
      const chunks = [];
      let total = 0;
      let settled = false;
      const fail = (e) => {
        if (settled) return;
        settled = true;
        reject(e);
      };
      stream.on('data', (c) => {
        if (settled) return;
        total += c.length;
        if (total > maxBytes) {
          const sizeErr = new Error(`XLSX entry too large: ${entry.fileName}`);
          fail(sizeErr);
          stream.destroy(sizeErr);
          return;
        }
        chunks.push(c);
      });
      stream.on('end', () => {
        if (settled) return;
        settled = true;
        resolve(Buffer.concat(chunks).toString('utf8'));
      });
      stream.on('error', fail);
    });
  });
}

function readAllXlsxXmlEntries(buffer) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true, autoClose: true }, (err, zipfile) => {
      if (err) {
        reject(err);
        return;
      }
      const files = new Map();
      let xmlEntryCount = 0;
      let zipEntryCount = 0;
      let totalXmlBytes = 0;
      let settled = false;
      const fail = (e) => {
        if (settled) return;
        settled = true;
        try {
          zipfile.close();
        } catch {
          /* ignore */
        }
        reject(e);
      };
      zipfile.on('entry', async (entry) => {
        if (settled) return;
        try {
          zipEntryCount += 1;
          if (zipEntryCount > MAX_ZIP_ENTRIES) {
            throw new Error('XLSX archive has too many ZIP entries');
          }
          const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
          if (mode === 0o120000) {
            zipfile.readEntry();
            return;
          }
          const rawName = String(entry.fileName || '').replace(/\\/g, '/').replace(/^\/+/, '');
          if (!rawName || rawName.includes('\0') || rawName.split('/').includes('..')) {
            zipfile.readEntry();
            return;
          }
          const name = path.posix.normalize(rawName);
          if (name.endsWith('.xml') || name.endsWith('.rels')) {
            xmlEntryCount += 1;
            if (xmlEntryCount > MAX_XML_ENTRIES) {
              throw new Error('XLSX archive has too many XML entries');
            }
            const remaining = MAX_TOTAL_XML_BYTES - totalXmlBytes;
            if (remaining <= 0) {
              throw new Error('XLSX archive exceeds total XML size limit');
            }
            const text = await readZipEntry(zipfile, entry, Math.min(MAX_XML_BYTES, remaining));
            totalXmlBytes += Buffer.byteLength(text, 'utf8');
            files.set(name, text);
          }
          if (!settled) zipfile.readEntry();
        } catch (e) {
          fail(e);
        }
      });
      zipfile.on('end', () => {
        if (settled) return;
        settled = true;
        resolve(files);
      });
      zipfile.on('error', fail);
      zipfile.readEntry();
    });
  });
}

function parseRelationships(relsXml) {
  const map = new Map();
  if (!relsXml) return map;
  const $ = cheerio.load(relsXml, { xmlMode: true });
  $('Relationship').each((_i, el) => {
    const id = $(el).attr('Id');
    const target = $(el).attr('Target');
    if (id && target) {
      map.set(id, {
        target,
        targetMode: String($(el).attr('TargetMode') || ''),
      });
    }
  });
  return map;
}

function parseSharedStrings(sstXml) {
  if (!sstXml) return [];
  const $ = cheerio.load(sstXml, { xmlMode: true });
  const strings = [];
  $('si').each((_i, si) => {
    if (strings.length >= MAX_SHARED_STRINGS) return false;
    const parts = [];
    $(si)
      .find('t')
      .each((_j, tNode) => {
        parts.push($(tNode).text());
      });
    strings.push(parts.length ? parts.join('') : $(si).text());
  });
  return strings;
}

function normalizeTargetPath(baseDir, target) {
  const raw = String(target || '');
  if (raw.includes('\0')) return '';
  const clean = raw.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean) return '';
  const normalized = clean.startsWith('xl/')
    ? path.posix.normalize(clean)
    : path.posix.normalize(path.posix.join(baseDir, clean));
  if (!normalized || normalized === '.' || normalized.startsWith('..') || !normalized.startsWith('xl/')) {
    return '';
  }
  return normalized;
}

function parseWorksheetXml(sheetXml, relsXml, sharedStrings) {
  const $ = cheerio.load(sheetXml, { xmlMode: true });
  const rels = parseRelationships(relsXml);

  const hyperlinksByRef = new Map();
  $('hyperlinks > hyperlink').each((_i, el) => {
    const ref = $(el).attr('ref');
    const rId = $(el).attr('r:id') || $(el).attr('id');
    const rel = rId ? rels.get(rId) : null;
    if (ref && rel && rel.target) {
      hyperlinksByRef.set(ref.toUpperCase(), rel.target);
    }
  });

  const rows = [];
  let allocatedCells = 0;
  let cellLimitHit = false;
  $('sheetData > row').each((_i, rowEl) => {
    if (rows.length >= MAX_ROWS_PER_SHEET || cellLimitHit) return false;
    const rowArr = [];
    let nextCol = 0;

    $(rowEl)
      .children('c')
      .each((_j, cEl) => {
        const ref = String($(cEl).attr('r') || '').trim();
        let colIdx = ref ? colLettersToIndex(ref) : nextCol;
        if (ref && colIdx < 0) return;
        if (colIdx > MAX_COL_INDEX) return;
        nextCol = colIdx + 1;

        if (colIdx >= rowArr.length) {
          const added = colIdx + 1 - rowArr.length;
          if (allocatedCells + added > MAX_CELLS_PER_SHEET) {
            cellLimitHit = true;
            return false;
          }
          allocatedCells += added;
          while (rowArr.length <= colIdx) rowArr.push('');
        }

        const cellType = $(cEl).attr('t') || '';
        const formula = $(cEl).children('f').first().text().trim();
        let val = '';

        if (formula && /\b(?:IMAGE|HYPERLINK)\s*\(/i.test(formula)) {
          val = `=${formula}`;
        } else if (cellType === 's') {
          const sIdx = Number($(cEl).children('v').first().text());
          val = Number.isInteger(sIdx) && sIdx >= 0 && sIdx < sharedStrings.length ? sharedStrings[sIdx] : '';
        } else if (cellType === 'inlineStr') {
          const tParts = [];
          $(cEl)
            .find('is t')
            .each((_k, tNode) => tParts.push($(tNode).text()));
          val = tParts.length ? tParts.join('') : $(cEl).children('is').text();
        } else {
          val = $(cEl).children('v').first().text();
        }

        const linkTarget = ref ? hyperlinksByRef.get(ref.toUpperCase()) : null;
        if (linkTarget && !String(val).includes(linkTarget)) {
          const safeUrl = String(linkTarget).replace(/"/g, '%22');
          const safeLabel = String(val || 'link').replace(/"/g, "'");
          val = `=HYPERLINK("${safeUrl}","${safeLabel}")`;
        }

        rowArr[colIdx] = String(val || '');
      });

    if (!cellLimitHit && rowArr.some((c) => c.trim() !== '')) {
      rows.push(rowArr);
    }
  });

  return rows;
}

async function parseXlsxBuffer(buffer, opts = {}) {
  const { gid = null } = opts && typeof opts === 'object' ? opts : {};
  if (
    !buffer ||
    (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array) && !(buffer instanceof ArrayBuffer))
  ) {
    throw new Error('Invalid XLSX buffer');
  }
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length > MAX_XLSX_BUFFER_BYTES) {
    throw new Error('XLSX buffer exceeds maximum allowed size');
  }
  const files = await readAllXlsxXmlEntries(buf);

  const wbXml = files.get('xl/workbook.xml');
  if (!wbXml) {
    throw new Error('Invalid XLSX: missing xl/workbook.xml');
  }

  const sharedStrings = parseSharedStrings(files.get('xl/sharedStrings.xml'));
  const wbRels = parseRelationships(files.get('xl/_rels/workbook.xml.rels'));

  const $wb = cheerio.load(wbXml, { xmlMode: true });
  const sheetMeta = [];
  $wb('sheets > sheet').each((_i, el) => {
    if (sheetMeta.length >= MAX_SHEETS) return false;
    const name = String($wb(el).attr('name') || '');
    const sheetId = String($wb(el).attr('sheetId') || '');
    const rId = String($wb(el).attr('r:id') || $wb(el).attr('id') || '');
    const rel = rId ? wbRels.get(rId) : null;
    if (rel && rel.target) {
      const sheetPath = normalizeTargetPath('xl', rel.target);
      if (!sheetPath) return;
      const dir = path.posix.dirname(sheetPath);
      const base = path.posix.basename(sheetPath);
      const relsPath = `${dir}/_rels/${base}.rels`;
      sheetMeta.push({ name, sheetId, rId, sheetPath, relsPath });
    }
  });

  const sheets = [];
  for (const meta of sheetMeta) {
    const sheetXml = files.get(meta.sheetPath);
    if (!sheetXml) continue;
    const relsXml = files.get(meta.relsPath) || '';
    const rows = parseWorksheetXml(sheetXml, relsXml, sharedStrings);
    sheets.push({
      name: meta.name,
      sheetId: meta.sheetId,
      rows,
    });
  }

  const gidStr = gid !== null && gid !== undefined && String(gid).trim() !== '' ? String(gid).trim() : null;
  let matchedByGid = false;

  if (gidStr && sheets.length) {
    const idx = sheets.findIndex((s) => s.sheetId === gidStr);
    if (idx >= 0) {
      matchedByGid = true;
      if (idx > 0) {
        const [hit] = sheets.splice(idx, 1);
        sheets.unshift(hit);
      }
    }
  }

  if (!matchedByGid && sheets.length > 1) {
    sheets.sort((a, b) => {
      const pa = PREFERRED_SHEET_RE.test(a.name) ? 0 : 1;
      const pb = PREFERRED_SHEET_RE.test(b.name) ? 0 : 1;
      return pa - pb;
    });
  }

  return { sheets, matchedByGid };
}

module.exports = {
  parseXlsxBuffer,
  colLettersToIndex,
  MAX_XML_BYTES,
  MAX_TOTAL_XML_BYTES,
  MAX_XML_ENTRIES,
  MAX_ZIP_ENTRIES,
  MAX_XLSX_BUFFER_BYTES,
  MAX_SHARED_STRINGS,
  MAX_ROWS_PER_SHEET,
  MAX_CELLS_PER_SHEET,
  MAX_SHEETS,
};
