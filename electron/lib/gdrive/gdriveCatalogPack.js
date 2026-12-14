'use strict';

/**
 * `.mangadrive` catalog packs — shareable snapshot of a scanned library.
 * Contains only Drive file metadata needed to rebuild series + optional covers.
 * Never contains credentials, tokens or account e-mail.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const archiver = require('archiver');
const yauzl = require('yauzl');
const { sanitizeMetadataEntry } = require('./gdriveMetadataProviders');

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const DARWIN_SYSTEM_SYMLINK_PARENTS = new Set(['/var', '/tmp', '/etc']);

function isSymlinkSync(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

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

function assertSafeExportDestination(destPath) {
  if (hasUnsafeParentDir(destPath)) {
    throw new Error('Refusing to write pack inside symlinked or non-directory parent');
  }
  const parentDir = path.dirname(destPath);
  try {
    const parentStat = fs.lstatSync(parentDir);
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      throw new Error('Refusing to write pack inside symlinked or non-directory parent');
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  let st;
  try {
    st = fs.lstatSync(destPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  if (st && (st.isSymbolicLink() || st.isDirectory())) {
    throw new Error('Refusing to overwrite symlink or directory pack destination');
  }
}

const FORMAT = 1;
const MAX_ITEMS = 200_000;
const MAX_ENTRIES = 20_000;
const MAX_JSON_BYTES = 50 * 1024 * 1024;
const MAX_COVER_BYTES = 2 * 1024 * 1024;
const MAX_COVERS = 10_000;
const MAX_TOTAL_COVER_BYTES = 300 * 1024 * 1024;
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const COVER_ENTRY_RE = /^covers\/([A-Za-z0-9_-]{1,128})\.jpg$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSafeId(id) {
  return typeof id === 'string' && ID_RE.test(id) && !FORBIDDEN_KEYS.has(id);
}

function pickItem(it, { detach = false } = {}) {
  return {
    name: String(it.name || ''),
    mimeType: String(it.mimeType || ''),
    parentId: detach ? null : it.parentId || null,
    size: Number(it.size) || 0,
    md5: it.md5 || null,
    modifiedTime: it.modifiedTime || null,
    createdTime: it.createdTime || null,
  };
}

function buildCatalogPayload({ series, items, metadata = null, name, exportedBy, catalogId, version, now = Date.now() }) {
  const out = {};
  const seriesFolders = new Set();
  const metaOut = {};
  let fileCount = 0;
  for (const s of series) {
    seriesFolders.add(s.folderId);
    if (metadata && metadata[s.id] && ID_RE.test(s.id)) {
      metaOut[s.id] = sanitizeMetadataEntry(metadata[s.id], { now: () => now });
    }
    for (const v of s.volumes) {
      const it = items[v.fileId];
      if (!it) continue;
      out[v.fileId] = pickItem(it);
      fileCount += 1;
      let curPid = it.parentId;
      const seen = new Set();
      while (curPid && items[curPid] && !seen.has(curPid) && !seriesFolders.has(curPid)) {
        seen.add(curPid);
        out[curPid] = pickItem(items[curPid]);
        curPid = items[curPid].parentId;
      }
    }
    if (s.coverFileId && items[s.coverFileId]) out[s.coverFileId] = pickItem(items[s.coverFileId]);
  }
  for (const id of seriesFolders) {
    if (items[id]) out[id] = pickItem(items[id], { detach: true });
  }
  const metadataCount = Object.keys(metaOut).length;
  const manifest = {
    format: FORMAT,
    catalogId,
    name: String(name || '').trim() || 'Google Drive Manga',
    exportedBy: String(exportedBy || '').trim(),
    exportedAt: now,
    version: Number(version) || 1,
    seriesCount: series.length,
    fileCount,
  };
  if (metadataCount > 0) manifest.metadataCount = metadataCount;
  const payload = { manifest, index: { items: out } };
  if (metadataCount > 0) payload.metadata = metaOut;
  return payload;
}

function validateCatalog(payload) {
  if (!payload || typeof payload !== 'object') throw new Error('Invalid catalog');
  const { manifest, index, metadata } = payload;
  if (!manifest || manifest.format !== FORMAT) throw new Error('Unsupported catalog format');
  if (!isSafeId(manifest.catalogId)) throw new Error('Invalid catalogId');
  if (typeof manifest.name !== 'string') throw new Error('Invalid catalog name');
  if (!Number.isFinite(Number(manifest.version))) throw new Error('Invalid catalog version');
  if (!index || !index.items || typeof index.items !== 'object' || Array.isArray(index.items)) throw new Error('Invalid catalog items');
  const entries = Object.entries(index.items);
  if (entries.length > MAX_ITEMS) throw new Error('Catalog has too many items');
  for (const [id, it] of entries) {
    if (!isSafeId(id) || !it || typeof it !== 'object' || typeof it.name !== 'string' || typeof it.mimeType !== 'string') {
      throw new Error(`Invalid catalog item ${String(id).slice(0, 40)}`);
    }
    if (it.parentId !== null && it.parentId !== undefined && typeof it.parentId !== 'string') {
      throw new Error(`Invalid catalog item ${id}`);
    }
  }
  if (metadata !== undefined && metadata !== null) {
    if (typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('Invalid catalog metadata');
    for (const [seriesId, entry] of Object.entries(metadata)) {
      if (!isSafeId(seriesId) || !entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error(`Invalid catalog metadata ${String(seriesId).slice(0, 40)}`);
      }
    }
  }
  return true;
}

function abortError() {
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

function exportPack(destPath, payload, coverFiles = {}, opts = {}) {
  if (typeof destPath !== 'string' || CONTROL_CHAR_RE.test(destPath) || !destPath.trim()) {
    return Promise.reject(new Error('Invalid destPath'));
  }
  const cleanDestPath = path.resolve(destPath.trim());
  const { signal } = opts && typeof opts === 'object' ? opts : {};
  validateCatalog(payload);
  try {
    assertSafeExportDestination(cleanDestPath);
  } catch (err) {
    return Promise.reject(err);
  }
  if (signal && signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const tmp = `${cleanDestPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const out = fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 });
    const zip = archiver('zip', { zlib: { level: 9 } });
    let settled = false;

    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        out.destroy();
      } catch {
        /* ignore */
      }
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
      reject(err);
    };

    function onAbort() {
      try {
        zip.abort();
      } catch {
        /* ignore */
      }
      fail(abortError());
    }

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    out.on('close', () => {
      if (settled) return;
      try {
        assertSafeExportDestination(cleanDestPath);
        fs.renameSync(tmp, cleanDestPath);
        settled = true;
        cleanup();
        resolve(cleanDestPath);
      } catch (e) {
        fail(e);
      }
    });
    zip.on('error', fail);
    out.on('error', fail);
    zip.pipe(out);
    zip.append(JSON.stringify(payload.manifest, null, 2), { name: 'manifest.json' });
    zip.append(JSON.stringify(payload.index), { name: 'index.json' });
    if (payload.metadata && Object.keys(payload.metadata).length > 0) {
      zip.append(JSON.stringify(payload.metadata), { name: 'metadata.json' });
    }
    const safeCoverFiles = coverFiles && typeof coverFiles === 'object' ? coverFiles : {};
    for (const [seriesId, filePath] of Object.entries(safeCoverFiles)) {
      if (signal && signal.aborted) {
        onAbort();
        return;
      }
      if (!isSafeId(seriesId) || typeof filePath !== 'string' || CONTROL_CHAR_RE.test(filePath) || !filePath.trim()) continue;
      const cleanCoverPath = filePath.trim();
      try {
        const st = fs.lstatSync(cleanCoverPath);
        if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_COVER_BYTES) continue;
      } catch {
        continue;
      }
      zip.file(cleanCoverPath, { name: `covers/${seriesId}.jpg` });
    }
    zip.finalize();
  });
}

function readEntry(zipfile, entry, limit) {
  return new Promise((resolve, reject) => {
    if (entry.uncompressedSize > limit) {
      reject(new Error(`Entry too large: ${entry.fileName}`));
      return;
    }
    zipfile.openReadStream(entry, (err, stream) => {
      if (err) {
        reject(err);
        return;
      }
      const chunks = [];
      let total = 0;
      stream.on('data', (c) => {
        total += c.length;
        if (total > limit) {
          stream.destroy(new Error(`Entry too large: ${entry.fileName}`));
          return;
        }
        chunks.push(c);
      });
      stream.on('end', () => resolve(Buffer.concat(chunks)));
      stream.on('error', reject);
    });
  });
}

function importPack(srcPath, opts = {}) {
  if (typeof srcPath !== 'string' || CONTROL_CHAR_RE.test(srcPath) || !srcPath.trim()) {
    return Promise.reject(new Error('Invalid srcPath'));
  }
  const cleanSrcPath = srcPath.trim();
  if (hasUnsafeParentDir(cleanSrcPath)) {
    return Promise.reject(new Error('Refusing symlinked pack source path'));
  }
  try {
    const srcStat = fs.lstatSync(cleanSrcPath);
    if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
      return Promise.reject(new Error('Invalid srcPath'));
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      return Promise.reject(new Error('Invalid srcPath'));
    }
  }
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const maxCovers = Number.isInteger(safeOpts.maxCovers) && safeOpts.maxCovers >= 0 ? safeOpts.maxCovers : MAX_COVERS;
  const maxTotalCoverBytes =
    Number.isInteger(safeOpts.maxTotalCoverBytes) && safeOpts.maxTotalCoverBytes >= 0
      ? safeOpts.maxTotalCoverBytes
      : MAX_TOTAL_COVER_BYTES;
  const maxEntries = Number.isInteger(safeOpts.maxEntries) && safeOpts.maxEntries > 0 ? safeOpts.maxEntries : MAX_ENTRIES;

  return new Promise((resolve, reject) => {
    yauzl.open(cleanSrcPath, { lazyEntries: true, autoClose: true }, (err, zipfile) => {
      if (err) {
        reject(err);
        return;
      }
      if ((zipfile.entryCount || 0) > maxEntries) {
        try { zipfile.close(); } catch { /* ignore */ }
        reject(new Error(`Archive exceeds maximum allowed entry count (${maxEntries})`));
        return;
      }
      let manifest = null;
      let index = null;
      let metadata = undefined;
      const covers = {};
      let coverCount = 0;
      let coverBytes = 0;
      let seenEntries = 0;
      let settled = false;
      const fail = (e) => {
        if (settled) return;
        settled = true;
        try { zipfile.close(); } catch { /* ignore */ }
        reject(e);
      };
      zipfile.on('entry', async (entry) => {
        if (settled) return;
        try {
          seenEntries += 1;
          if (seenEntries > maxEntries) {
            throw new Error(`Archive exceeds maximum allowed entry count (${maxEntries})`);
          }
          const unixMode = (entry.externalFileAttributes >>> 16) & 0o170000;
          if (unixMode === 0o120000) {
            throw new Error(`Unsupported symlink entry: ${entry.fileName}`);
          }
          const name = String(entry.fileName || '');
          if (CONTROL_CHAR_RE.test(name) || name.split(/[\\/]/).includes('..') || name.startsWith('/') || name.startsWith('\\')) {
            throw new Error(`Out of bound catalog entry path: ${name}`);
          }
          if (name === 'manifest.json') {
            manifest = JSON.parse((await readEntry(zipfile, entry, 1024 * 1024)).toString('utf8'));
          } else if (name === 'index.json') {
            index = JSON.parse((await readEntry(zipfile, entry, MAX_JSON_BYTES)).toString('utf8'));
          } else if (name === 'metadata.json') {
            metadata = JSON.parse((await readEntry(zipfile, entry, MAX_JSON_BYTES)).toString('utf8'));
          } else {
            const m = COVER_ENTRY_RE.exec(name);
            if (m && FORBIDDEN_KEYS.has(m[1])) {
              throw new Error(`Invalid cover entry: ${name}`);
            }
            const remaining = maxTotalCoverBytes - coverBytes;
            if (m && coverCount < maxCovers && remaining > 0 && entry.uncompressedSize <= remaining) {
              const buf = await readEntry(zipfile, entry, Math.min(MAX_COVER_BYTES, remaining));
              covers[m[1]] = buf;
              coverCount += 1;
              coverBytes += buf.length;
            }
          }
          if (!settled) zipfile.readEntry();
        } catch (e) {
          fail(e);
        }
      });
      zipfile.on('end', () => {
        if (settled) return;
        settled = true;
        try {
          if (!manifest) throw new Error('Catalog is missing manifest.json');
          if (!index) throw new Error('Catalog is missing index.json');
          validateCatalog({ manifest, index, metadata });
          resolve({ manifest, index, covers, metadata });
        } catch (e) {
          reject(e);
        }
      });
      zipfile.on('error', fail);
      zipfile.readEntry();
    });
  });
}

module.exports = {
  FORMAT,
  buildCatalogPayload,
  validateCatalog,
  exportPack,
  importPack,
  ID_RE,
  MAX_ENTRIES,
  MAX_COVER_BYTES,
  MAX_JSON_BYTES,
};
