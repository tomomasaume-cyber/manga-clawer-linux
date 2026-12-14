'use strict';

const fs = require('fs');
const path = require('path');
const { ID_RE } = require('./gdriveCatalogPack');

const GDRIVE_COVER_SCHEME = 'gdrive-cover';
const JPG_EXT = '.jpg';
const MAX_COVER_BYTES = 20 * 1024 * 1024;
const MAX_COVER_URL_LENGTH = 2048;

function hasControlChars(str) {
  return /[\u0000-\u001f\u007f]/.test(str);
}

function isValidCoverFileName(name) {
  if (typeof name !== 'string' || !name.endsWith(JPG_EXT)) return false;
  return ID_RE.test(name.slice(0, -JPG_EXT.length));
}

function isContainedInside(rootDir, targetPath) {
  const isWin = process.platform === 'win32';
  const root = path.resolve(rootDir);
  const abs = path.resolve(targetPath);
  const a = isWin ? root.toLowerCase() : root;
  const b = isWin ? abs.toLowerCase() : abs;
  const rel = path.relative(a, b);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function coverFilePathToUrl(coversDir, filePath) {
  if (typeof coversDir !== 'string' || typeof filePath !== 'string') return null;
  const cleanCoversDir = coversDir.trim();
  const cleanFilePath = filePath.trim();
  if (!cleanCoversDir || !cleanFilePath || hasControlChars(coversDir) || hasControlChars(filePath)) return null;
  if (!isContainedInside(cleanCoversDir, cleanFilePath)) return null;
  const root = path.resolve(cleanCoversDir);
  const abs = path.resolve(cleanFilePath);
  const rel = path.relative(root, abs);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;

  const parts = rel.split(path.sep);
  if (parts.length !== 2) return null;

  if (parts[0] === 'drive' && isValidCoverFileName(parts[1])) {
    return `${GDRIVE_COVER_SCHEME}://drive/${encodeURIComponent(parts[1])}`;
  }
  if (parts[0].startsWith('catalog-')) {
    const catalogId = parts[0].slice('catalog-'.length);
    if (ID_RE.test(catalogId) && isValidCoverFileName(parts[1])) {
      return `${GDRIVE_COVER_SCHEME}://catalog/${encodeURIComponent(catalogId)}/${encodeURIComponent(parts[1])}`;
    }
  }
  return null;
}

function resolveCoverProtocolPath(coversDir, requestUrl) {
  if (typeof coversDir !== 'string' || typeof requestUrl !== 'string') return null;
  const cleanCoversDir = coversDir.trim();
  if (!cleanCoversDir || !requestUrl || hasControlChars(coversDir)) return null;
  const raw = requestUrl;
  if (raw.length > MAX_COVER_URL_LENGTH || hasControlChars(raw)) return null;
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)|%2e%2e|%00/i.test(raw)) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (
    url.protocol !== `${GDRIVE_COVER_SCHEME}:` ||
    url.username ||
    url.password ||
    url.port
  ) {
    return null;
  }

  const rawParts = url.pathname.replace(/^\/+/, '').split('/').filter(Boolean);
  const parts = [];
  for (const seg of rawParts) {
    let decoded;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return null;
    }
    if (
      !decoded ||
      hasControlChars(decoded) ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\')
    ) {
      return null;
    }
    parts.push(decoded);
  }

  let candidate = null;
  if (url.hostname === 'drive' && parts.length === 1 && isValidCoverFileName(parts[0])) {
    candidate = path.resolve(cleanCoversDir, 'drive', parts[0]);
  } else if (url.hostname === 'catalog' && parts.length === 2 && ID_RE.test(parts[0]) && isValidCoverFileName(parts[1])) {
    candidate = path.resolve(cleanCoversDir, `catalog-${parts[0]}`, parts[1]);
  }
  if (!candidate || !isContainedInside(cleanCoversDir, candidate)) return null;
  return candidate;
}

function registerGDriveCoverProtocol(opts) {
  const { protocol, coversDir, fsImpl = fs } = opts && typeof opts === 'object' ? opts : {};
  if (!protocol || typeof protocol.handle !== 'function') return;
  const cleanCoversDir = typeof coversDir === 'string' && !hasControlChars(coversDir) ? coversDir.trim() : '';
  protocol.handle(GDRIVE_COVER_SCHEME, async (request) => {
    const resolved = resolveCoverProtocolPath(cleanCoversDir, request && request.url);
    if (!resolved) {
      return new Response('Forbidden', { status: 403 });
    }
    try {
      if (fsImpl.promises && typeof fsImpl.promises.lstat === 'function') {
        const rootStat = await fsImpl.promises.lstat(cleanCoversDir);
        if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
          return new Response('Forbidden', { status: 403 });
        }
        const subDirStat = await fsImpl.promises.lstat(path.dirname(resolved));
        if (!subDirStat || subDirStat.isSymbolicLink() || !subDirStat.isDirectory()) {
          return new Response('Forbidden', { status: 403 });
        }
        const targetStat = await fsImpl.promises.lstat(resolved);
        if (!targetStat || targetStat.isSymbolicLink() || !targetStat.isFile()) {
          return new Response('Forbidden', { status: 403 });
        }
      }
      let targetToRead = resolved;
      if (fsImpl.promises && typeof fsImpl.promises.realpath === 'function') {
        const realRoot = await fsImpl.promises.realpath(cleanCoversDir);
        const realTarget = await fsImpl.promises.realpath(resolved);
        if (!isContainedInside(realRoot, realTarget)) {
          return new Response('Forbidden', { status: 403 });
        }
        targetToRead = realTarget;
      }
      if (fsImpl.promises && typeof fsImpl.promises.stat === 'function') {
        const st = await fsImpl.promises.stat(targetToRead);
        if (!st || typeof st.isFile !== 'function' || !st.isFile()) {
          return new Response('Forbidden', { status: 403 });
        }
        if (Number.isFinite(st.size) && st.size > MAX_COVER_BYTES) {
          return new Response('Payload Too Large', { status: 413 });
        }
      }
      const data = await fsImpl.promises.readFile(targetToRead);
      return new Response(data, {
        status: 200,
        headers: {
          'Content-Type': 'image/jpeg',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'public, max-age=31536000, immutable',
        },
      });
    } catch (e) {
      return new Response('Not Found', { status: e && e.code === 'ENOENT' ? 404 : 500 });
    }
  });
}

module.exports = {
  GDRIVE_COVER_SCHEME,
  MAX_COVER_BYTES,
  coverFilePathToUrl,
  resolveCoverProtocolPath,
  registerGDriveCoverProtocol,
};
