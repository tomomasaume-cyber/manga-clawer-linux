'use strict';

/**
 * Pure helpers that turn a flat map of Drive items into manga series.
 * No I/O here — everything is unit-testable.
 *
 * item shape: { name, mimeType, parentId, size, md5, modifiedTime, createdTime, ownedByMe, sharedWithMe }
 */

const FOLDER_MIME = 'application/vnd.google-apps.folder';
const SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';
const GOOGLE_APPS_PREFIX = 'application/vnd.google-apps.';
const FORMAT_ORDER = ['cbz', 'mobi', 'pdf', 'epub', 'cbr', 'zip'];
const CBZ_RE = /\.cbz$/i;
const VOLUME_EXT_RE = /\.(cbz|mobi|pdf|epub|zip|cbr)$/i;
const IMAGE_RE = /\.(jpe?g|png|webp)$/i;
const CBZ_CONTAINER_RE = /^(.*?)\s*[([]\s*(?:[^)\]]*\s+)?(?:cbz|mobi|pdf|epub|cbr|zip)\s*[)\]]\s*$/i;
const FORMAT_TAG_RE = /^(.*?)\s*[([]\s*(?:[^)\]]*\s+)?(?:cbz|mobi|epub|pdf|azw3?|kfx|cbr|zip|rar|jpg|png)\s*[)\]]\s*$/i;
const BARE_CBZ_RE = /^(?:cbz|mobi|pdf|epub|cbr|zip)$/i;
const COVER_HINT_RE = /cover|folder|poster/i;
const DRIVE_ID_RE = /^[A-Za-z0-9_-]{10,256}$/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CONTROL_CHAR_GLOBAL_RE = /[\x00-\x1f\x7f]/g;
const TRUSTED_DRIVE_HOSTS = new Set(['drive.google.com', 'docs.google.com']);
const MAX_KEY_LENGTH = 512;
const MAX_FOLDER_INPUT_LENGTH = 2048;
const MAX_CLIMB_DEPTH = 64;

function isSafeKey(key) {
  return (
    typeof key === 'string'
    && key.length > 0
    && key.length <= MAX_KEY_LENGTH
    && !CONTROL_CHAR_RE.test(key)
    && !UNSAFE_KEYS.has(key)
    && !Object.prototype.hasOwnProperty.call(Object.prototype, key)
  );
}

function ownItem(items, id) {
  return items && isSafeKey(id) && Object.prototype.hasOwnProperty.call(items, id) ? items[id] : null;
}

function matchCbzContainer(name) {
  const raw = String(name || '');
  const m = CBZ_CONTAINER_RE.exec(raw);
  if (m) return { prefix: m[1].trim() };
  if (BARE_CBZ_RE.test(raw.trim())) return { prefix: '' };
  return null;
}

function getVolumeFormat(name) {
  const m = VOLUME_EXT_RE.exec(String(name || ''));
  return m ? m[1].toLowerCase() : null;
}

function naturalCompare(a, b) {
  return String(a || '').localeCompare(String(b || ''), undefined, { numeric: true, sensitivity: 'base' });
}

function parseFolderId(input) {
  if (typeof input !== 'string' || CONTROL_CHAR_RE.test(input) || input.length > MAX_FOLDER_INPUT_LENGTH) {
    return null;
  }
  const raw = input.trim();
  if (!raw) return null;
  if (raw.includes('://')) {
    let u;
    try {
      u = new URL(raw);
    } catch {
      return null;
    }
    const host = u.hostname.toLowerCase();
    if (
      (u.protocol !== 'https:' && u.protocol !== 'http:')
      || !TRUSTED_DRIVE_HOSTS.has(host)
      || u.username
      || u.password
    ) {
      return null;
    }
    const folderMatch = u.pathname.match(/\/folders\/([A-Za-z0-9_-]{10,256})/);
    if (folderMatch) return folderMatch[1];
    const idParam = u.searchParams.get('id');
    return idParam && DRIVE_ID_RE.test(idParam) ? idParam : null;
  }
  return DRIVE_ID_RE.test(raw) ? raw : null;
}

function normalizeDriveFile(f) {
  const src = f && typeof f === 'object' ? f : {};
  const rawSize = Number(src.size);
  const size = Number.isFinite(rawSize) && rawSize > 0 ? Math.floor(rawSize) : 0;
  const rawParent = Array.isArray(src.parents) && src.parents.length ? src.parents[0] : null;
  const parentId = typeof rawParent === 'string' && isSafeKey(rawParent) ? rawParent : null;
  const cleanMd5 = typeof src.md5Checksum === 'string'
    ? (src.md5Checksum.replace(CONTROL_CHAR_GLOBAL_RE, '').trim() || null)
    : null;
  return {
    name: String(src.name || ''),
    mimeType: String(src.mimeType || '').replace(CONTROL_CHAR_GLOBAL_RE, ''),
    parentId,
    size,
    md5: cleanMd5,
    modifiedTime: src.modifiedTime || null,
    createdTime: src.createdTime || null,
    ownedByMe: Boolean(src.ownedByMe),
    sharedWithMe: Boolean(src.sharedWithMeTime),
  };
}

function isFolder(item) {
  return Boolean(item) && item.mimeType === FOLDER_MIME;
}

function isCbz(item) {
  return Boolean(item) && !isFolder(item) && CBZ_RE.test(item.name || '');
}

function isVolumeFile(item) {
  return Boolean(item) && !isFolder(item) && VOLUME_EXT_RE.test(item.name || '');
}

function isImage(item) {
  if (!item || isFolder(item)) return false;
  return IMAGE_RE.test(item.name || '') || String(item.mimeType || '').startsWith('image/');
}

function isRelevantFile(f) {
  if (!f || f.trashed) return false;
  if (f.mimeType === FOLDER_MIME) return true;
  if (f.mimeType === SHORTCUT_MIME) {
    const det = f.shortcutDetails;
    if (!det || !det.targetId) return false;
    if (det.targetMimeType === FOLDER_MIME) return true;
    if (String(det.targetMimeType || '').startsWith(GOOGLE_APPS_PREFIX)) return false;
    return (
      VOLUME_EXT_RE.test(f.name || '') ||
      IMAGE_RE.test(f.name || '') ||
      /^image\/|^application\/(?:pdf|zip|x-cbz|x-cbr|epub\+zip|x-mobipocket|octet-stream)/i.test(String(det.targetMimeType || ''))
    );
  }
  if (String(f.mimeType || '').startsWith(GOOGLE_APPS_PREFIX)) return false;
  return VOLUME_EXT_RE.test(f.name || '') || IMAGE_RE.test(f.name || '') || String(f.mimeType || '').startsWith('image/');
}

function maxTime(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

function pickCover(imageIds, items) {
  if (!imageIds || !imageIds.length) return null;
  const sorted = [...imageIds].sort((x, y) => naturalCompare(items[x].name, items[y].name));
  return sorted.find((id) => COVER_HINT_RE.test(items[id].name)) || sorted[0];
}

function normalizeTitleKey(name) {
  return String(name || '').normalize('NFC').trim().toLowerCase();
}

function normalizeComparableName(name) {
  return String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/\s*[([]\s*[^)\]]*\s*[)\]]\s*/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .toLowerCase();
}

function namesRelated(childPrefix, parentName) {
  const c = normalizeComparableName(childPrefix);
  const p = normalizeComparableName(parentName);
  if (!c) return true;
  if (!p) return false;
  if (c === p) return true;
  const shorter = c.length <= p.length ? c : p;
  const longer = c.length <= p.length ? p : c;
  if (shorter.length >= 3 && longer.includes(shorter)) return true;
  const cw = c.split(' ');
  const pw = p.split(' ');
  if (cw[0] && pw[0] && cw[0] === pw[0] && (cw[0].length >= 4 || (cw[1] && pw[1] && cw[1] === pw[1]))) {
    return true;
  }
  return false;
}

function hasFormatSibling(parentId, childId, childPrefix, childFoldersByParent, items) {
  const targetNorm = normalizeComparableName(childPrefix);
  for (const sibId of childFoldersByParent.get(parentId) || []) {
    if (sibId === childId) continue;
    const sib = items[sibId];
    if (!sib) continue;
    const sibName = String(sib.name || '');
    const m = FORMAT_TAG_RE.exec(sibName);
    const sibPrefix = m ? m[1] : (BARE_CBZ_RE.test(sibName.trim()) ? '' : null);
    if (sibPrefix === null) continue;
    const sibNorm = normalizeComparableName(sibPrefix);
    if (!sibNorm || !targetNorm || sibNorm === targetNorm) return true;
  }
  return false;
}

const SUB_CONTAINER_KEYWORDS_RE = /^(?:(?:tron\s+bo|full|complete|ban|pdf|cbz|mobi|epub|cbr|zip|raws?|scan|upscale|hd|full\s+hd|color(?:ed)?|tieng\s+viet|viet\s*sub|vietsub|english|eng|jp|extra|omake|bonus|special|one\s*shot|oneshot|side\s+story|gaiden|ova|artbook|databook|ngoai\s+truyen|phu\s+luc)\s*)+$/i;
const LOOSE_MARKER_RE = /\s*(?:[-–—_.:]+\s*|\s+)(?:(?:vol(?:ume)?|tập|tap|chap(?:ter)?|chương|chuong|part|phần|phan|season|ss|book|quyển|quyen|cuốn|cuon|bộ|bo|t|v|c|p|ch)\.?\s*#?\d+(?:\.\d+)?(?:\s*[-–~]\s*\d+(?:\.\d+)?)?(?:\s*(?:end|full|final))?|(?:full|trọn\s*bộ|tron\s*bo)\b.*|#?\d{1,4}(?:\.\d+)?(?:\s*[-–~]\s*\d{1,4})?(?:\s*(?:end|full|final))?)\s*$/i;
const TRAILING_TAG_RE = /\s*(?:[([]\s*[^)\]]*[)\]])\s*$/;

function normalizeRawContainerName(name) {
  return String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .toLowerCase();
}

function isGenericSubContainer(name) {
  const raw = String(name || '').trim();
  if (!raw) return false;
  if (/^\d+(?:\s*[-–~]\s*\d+)?$/.test(raw)) return true;
  const mc = matchCbzContainer(raw);
  if (mc && !mc.prefix) return true;
  const norm = normalizeRawContainerName(raw);
  if (!norm) return false;
  if (/^(?:tron\s+bo|tong\s+hop)\b/.test(norm)) return true;
  if (/^(?:season|ss)\s*\d+\b/.test(norm)) return true;
  if (/^s\s*\d+(?:\b|$)/.test(norm)) return true;
  if (/^(?:phan|part|pt)\s*\d+\b/.test(norm)) return true;
  if (/^p\s*\d+(?:\b|$)/.test(norm)) return true;
  if (/^(?:tap|vol(?:ume)?s?|ch(?:ap(?:ter)?)?s?|chuong|box|arc|act|book|quyen|cuon|bo)\s*\d+\b/.test(norm)) return true;
  if (/^[tvc]\s*\d+(?:\s+\d+)?$/.test(norm)) return true;
  if (/^ban\s+(?:dong\s+gop|pdf|cbz|mobi|epub|cbr|zip|mau|dep|dich|scan|upscale|goc|full|chinh|chuan|raw|hd|kim\s+dong|tre|nxb|kanzenban|tankobon|wideban|bunkoban|tieng\s+viet|english|199x|20\d\d)\b/.test(norm)) return true;
  if (/^ban\b/.test(norm) && /(?:\d+\s*(?:tap|vol|chuong|chap)|\b(?:pdf|cbz|mobi|epub|cbr|zip|199x|dong\s+gop|trang\s+mau)\b)/.test(norm)) return true;
  return SUB_CONTAINER_KEYWORDS_RE.test(norm);
}

const WHOLE_VOLUME_TOKEN_RE = /^(?:vol(?:ume)?|tập|tap|chap(?:ter)?|chương|chuong|part|phần|phan|season|ss|book|quyển|quyen|cuốn|cuon|bộ|bo|t|v|c|p|ch)?\.?\s*#?\d+(?:\.\d+)?(?:\s*[-–~]\s*\d+(?:\.\d+)?)?$/i;

function extractLooseSeriesTitle(filename) {
  let base = String(filename || '').replace(VOLUME_EXT_RE, '').trim();
  if (!base) return '';
  for (let i = 0; i < 6; i += 1) {
    const prev = base;
    base = base.replace(TRAILING_TAG_RE, '').trim();
    if (!base || WHOLE_VOLUME_TOKEN_RE.test(base)) return '';
    base = base.replace(LOOSE_MARKER_RE, '').trim();
    base = base.replace(/[-–—_.:|\s]+$/u, '').trim();
    if (!base || WHOLE_VOLUME_TOKEN_RE.test(base)) return '';
    if (base === prev) break;
  }
  return base;
}

/**
 * @param {Record<string, object>} items
 * @returns {Array<{id,title,folderId,coverFileId,formats,volumes,updatedAt}>}
 */
function detectSeries(items) {
  const imagesByParent = new Map();
  const volumesByParent = new Map();
  const childFoldersByParent = new Map();
  for (const [id, item] of Object.entries(items || {})) {
    if (!isSafeKey(id) || !item || typeof item !== 'object' || !isSafeKey(item.parentId)) continue;
    if (isFolder(item)) {
      if (!childFoldersByParent.has(item.parentId)) childFoldersByParent.set(item.parentId, []);
      childFoldersByParent.get(item.parentId).push(id);
    } else if (isVolumeFile(item)) {
      if (!volumesByParent.has(item.parentId)) volumesByParent.set(item.parentId, []);
      volumesByParent.get(item.parentId).push(id);
    } else if (isImage(item)) {
      if (!imagesByParent.has(item.parentId)) imagesByParent.set(item.parentId, []);
      imagesByParent.get(item.parentId).push(id);
    }
  }

  const collectionCache = new Map();
  function isCollectionFolder(folderId) {
    if (collectionCache.has(folderId)) return collectionCache.get(folderId);
    const folder = ownItem(items, folderId);
    if (!isFolder(folder)) {
      collectionCache.set(folderId, false);
      return false;
    }
    const subs = childFoldersByParent.get(folderId) || [];
    const unrelatedGroupKeys = new Set();
    for (const sid of subs) {
      const sub = ownItem(items, sid);
      if (!sub || isGenericSubContainer(sub.name)) continue;
      const related = namesRelated(sub.name, folder.name);
      if (!related && (volumesByParent.has(sid) || (childFoldersByParent.get(sid) || []).length > 0)) {
        unrelatedGroupKeys.add(normalizeComparableName(sub.name) || sid);
      }
    }
    const isColl = unrelatedGroupKeys.size >= 2;
    collectionCache.set(folderId, isColl);
    return isColl;
  }

  /** seriesFolderId → { title, containers: [], wrappers: Set<string> } */
  const seriesMap = new Map();
  for (const containerId of volumesByParent.keys()) {
    const container = ownItem(items, containerId);
    if (!isFolder(container)) continue;
    let curId = containerId;
    let cur = container;
    const seen = new Set([curId]);
    const climbed = [];
    while (climbed.length < MAX_CLIMB_DEPTH) {
      const parentId = cur.parentId;
      const parent = parentId ? ownItem(items, parentId) : null;
      if (!isFolder(parent) || seen.has(parentId) || isCollectionFolder(parentId)) break;
      const curComp = normalizeComparableName(cur.name);
      const parentComp = normalizeComparableName(parent.name);
      const duplicateSelf = Boolean(curComp && curComp === parentComp);
      const genericChild = isGenericSubContainer(cur.name);
      const match = matchCbzContainer(cur.name);
      const parentIsFormatWrapper = Boolean(matchCbzContainer(parent.name)) || isGenericSubContainer(parent.name);
      if (genericChild || duplicateSelf) {
        // Always climb through generic sub-containers & duplicate same-name wrappers into non-collection parent
      } else if (match) {
        const related = namesRelated(match.prefix, parent.name);
        const formatSib = !related && !parentIsFormatWrapper && hasFormatSibling(parentId, curId, match.prefix, childFoldersByParent, items);
        if (!related && !parentIsFormatWrapper && !formatSib) break;
      } else {
        const relatedToWrapper = namesRelated(cur.name, parent.name) || (childFoldersByParent.get(parentId) || []).length === 1;
        if (!parentIsFormatWrapper || !relatedToWrapper) break;
      }
      climbed.push(curId);
      seen.add(parentId);
      curId = parentId;
      cur = parent;
    }
    const finalMatch = matchCbzContainer(cur.name);
    const title = (finalMatch && finalMatch.prefix) ? finalMatch.prefix : cur.name;
    if (!seriesMap.has(curId)) seriesMap.set(curId, { title, containers: [], wrappers: new Set() });
    const entry = seriesMap.get(curId);
    entry.containers.push(containerId);
    for (const w of climbed) {
      if (w !== curId) entry.wrappers.add(w);
    }
  }

  function buildVolumeRecord(fileId) {
    const f = ownItem(items, fileId);
    const format = getVolumeFormat(f.name) || 'cbz';
    return {
      fileId,
      name: f.name,
      format,
      size: f.size || 0,
      md5: f.md5 || null,
      modifiedTime: f.modifiedTime || null,
      createdTime: f.createdTime || null,
    };
  }

  function matchImageInParentByTitle(parentId, targetTitle) {
    const parentImgs = imagesByParent.get(parentId) || [];
    if (!parentImgs.length) return null;
    const key = normalizeComparableName(targetTitle) || normalizeTitleKey(targetTitle);
    if (!key) return null;
    return parentImgs.find((imgId) => {
      const img = ownItem(items, imgId);
      const stem = String((img && img.name) || '').replace(/\.[^.]+$/, '');
      const stemNorm = normalizeComparableName(stem) || normalizeTitleKey(stem);
      return stemNorm === key || normalizeTitleKey(stem) === normalizeTitleKey(targetTitle);
    }) || null;
  }

  const result = [];
  for (const [seriesId, { title, containers, wrappers }] of seriesMap) {
    const folderItem = ownItem(items, seriesId);
    const isCol = isCollectionFolder(seriesId);
    const directIds = (containers.length === 1 && containers[0] === seriesId) ? (volumesByParent.get(seriesId) || []) : [];

    // Split direct loose files if folder is a collection folder OR a pure flat multi-series dump
    let shouldSplitLoose = isCol && directIds.length > 0;
    let parsedDirect = null;
    if (!shouldSplitLoose && directIds.length >= 2 && (childFoldersByParent.get(seriesId) || []).length === 0) {
      parsedDirect = directIds.map((fileId) => {
        const stemTitle = extractLooseSeriesTitle(ownItem(items, fileId).name);
        const key = normalizeComparableName(stemTitle);
        return { fileId, stemTitle, key };
      });
      const validStems = parsedDirect.filter((p) => p.key.length >= 2);
      const uniqueKeys = new Set(validStems.map((p) => p.key));
      const anyMatchesFolder = folderItem && validStems.some((p) => namesRelated(p.stemTitle, folderItem.name));
      if (uniqueKeys.size >= 2 && !anyMatchesFolder && validStems.length >= Math.ceil(directIds.length * 0.8)) {
        shouldSplitLoose = true;
      }
    }

    if (shouldSplitLoose) {
      const entries = parsedDirect || directIds.map((fileId) => {
        const stemTitle = extractLooseSeriesTitle(ownItem(items, fileId).name);
        const key = normalizeComparableName(stemTitle);
        return { fileId, stemTitle, key };
      });
      const groups = new Map();
      for (const p of entries) {
        const gKey = p.key || `file_${p.fileId}`;
        const gTitle = p.stemTitle || String(ownItem(items, p.fileId).name || '').replace(VOLUME_EXT_RE, '').trim();
        if (!groups.has(gKey)) groups.set(gKey, { title: gTitle, fileIds: [] });
        groups.get(gKey).fileIds.push(p.fileId);
      }
      for (const [gKey, grp] of groups) {
        const vols = [];
        const fmtSet = new Set();
        let upd = null;
        for (const fid of grp.fileIds) {
          const rec = buildVolumeRecord(fid);
          fmtSet.add(rec.format);
          vols.push(rec);
          upd = maxTime(upd, maxTime(rec.modifiedTime, rec.createdTime));
        }
        vols.sort((a, b) => naturalCompare(a.name, b.name));
        const fmts = FORMAT_ORDER.filter((fmt) => fmtSet.has(fmt));
        const coverFileId = matchImageInParentByTitle(seriesId, grp.title);
        result.push({
          id: `${seriesId}::${gKey}`,
          title: grp.title,
          folderId: seriesId,
          coverFileId: coverFileId || null,
          formats: fmts,
          volumes: vols,
          updatedAt: upd,
        });
      }
      continue;
    }

    const volumes = [];
    const formatSet = new Set();
    let updatedAt = null;
    for (const containerId of containers) {
      for (const fileId of volumesByParent.get(containerId)) {
        const rec = buildVolumeRecord(fileId);
        formatSet.add(rec.format);
        volumes.push(rec);
        updatedAt = maxTime(updatedAt, maxTime(rec.modifiedTime, rec.createdTime));
      }
    }
    volumes.sort((a, b) => naturalCompare(a.name, b.name));
    const formats = FORMAT_ORDER.filter((fmt) => formatSet.has(fmt));
    let coverFileId = pickCover(imagesByParent.get(seriesId), items);
    if (!coverFileId) {
      const inner = [...wrappers].flatMap((w) => imagesByParent.get(w) || []);
      coverFileId = pickCover(inner, items);
    }
    if (!coverFileId) {
      const parentId = folderItem && folderItem.parentId;
      const parent = parentId ? ownItem(items, parentId) : null;
      if (isFolder(parent) && !isCollectionFolder(parentId)) {
        const parentKey = normalizeTitleKey(parent.name);
        const parentImgs = imagesByParent.get(parentId) || [];
        const matched = parentImgs.find((imgId) => {
          const img = ownItem(items, imgId);
          const stem = String((img && img.name) || '').replace(/\.[^.]+$/, '');
          return normalizeTitleKey(stem) === parentKey;
        });
        if (matched) coverFileId = matched;
      }
    }
    result.push({ id: seriesId, title, folderId: seriesId, coverFileId: coverFileId || null, formats, volumes, updatedAt });
  }
  result.sort((a, b) => naturalCompare(a.title, b.title));
  return result;
}

/** Ancestor chain (self first), cycle-safe. */
function ancestors(id, items) {
  const map = items && typeof items === 'object' ? items : {};
  const chain = [];
  const seen = new Set();
  let cur = id;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    chain.push(cur);
    cur = isSafeKey(cur) && Object.prototype.hasOwnProperty.call(map, cur) && map[cur]
      ? map[cur].parentId
      : null;
  }
  return chain;
}

function seriesMatchesSource(series, items, source) {
  const chain = ancestors(series.folderId, items);
  if (source.type === 'root') return Boolean(source.rootFolderId) && chain.includes(source.rootFolderId);
  if (source.type === 'sharedWithMe') return chain.some((id) => { const it = ownItem(items, id); return Boolean(it && it.sharedWithMe); });
  if (source.type === 'myDrive') { const it = ownItem(items, series.folderId); return Boolean(it && it.ownedByMe); }
  return false;
}

function assignSources(seriesList, items, sources) {
  const out = [];
  for (const s of seriesList || []) {
    const sourceIds = (sources || []).filter((src) => seriesMatchesSource(s, items, src)).map((src) => src.id);
    if (sourceIds.length) out.push({ ...s, sourceIds });
  }
  return out;
}

function diffSeries(oldSeries, newSeries, now = Date.now()) {
  const oldById = new Map((oldSeries || []).map((s) => [s.id, s]));
  const updates = [];
  for (const s of newSeries || []) {
    const prev = oldById.get(s.id);
    const prevVols = new Map(((prev && prev.volumes) || []).map((v) => [v.fileId, v]));
    for (const v of s.volumes || []) {
      const old = prevVols.get(v.fileId);
      let kind = null;
      if (!old) kind = 'added';
      else if (old.md5 && v.md5) {
        if (old.md5 !== v.md5) kind = 'replaced';
      } else if ((old.modifiedTime || null) !== (v.modifiedTime || null)) kind = 'replaced';
      if (!kind) continue;
      updates.push({
        id: `${v.fileId}:${v.modifiedTime || ''}`,
        seriesId: s.id,
        seriesTitle: s.title,
        fileId: v.fileId,
        name: v.name,
        kind,
        detectedAt: now,
        seen: false,
      });
    }
  }
  return updates;
}

function applyChanges(items, changes) {
  const next = {};
  if (items && typeof items === 'object' && !Array.isArray(items)) {
    for (const [k, v] of Object.entries(items)) {
      if (isSafeKey(k)) next[k] = v;
    }
  }
  for (const c of Array.isArray(changes) ? changes : []) {
    if (!c || typeof c !== 'object') continue;
    const id = c.fileId || (c.file && c.file.id);
    if (!isSafeKey(id)) continue;
    if (c.removed || !c.file || !isRelevantFile(c.file)) {
      delete next[id];
      continue;
    }
    next[id] = normalizeDriveFile(c.file);
  }
  return next;
}

function escapeQueryValue(v) {
  return String(v).replace(CONTROL_CHAR_GLOBAL_RE, '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function toValidIso(since) {
  if (!since) return null;
  const d = new Date(since);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

// Drive's `name contains` is word-prefix matching, so `'.cbz'` is unreliable; fetch every
// binary (non Google-Docs) file plus folders and let isRelevantFile() filter client-side.
const RELEVANT_CLAUSE = `(mimeType = '${FOLDER_MIME}' or mimeType = '${SHORTCUT_MIME}' or not mimeType contains '${GOOGLE_APPS_PREFIX}')`;

function buildParentsQuery(parentIds, opts = {}) {
  const { since } = opts && typeof opts === 'object' ? opts : {};
  const validParents = (Array.isArray(parentIds) ? parentIds : [])
    .filter((id) => typeof id === 'string' && id.replace(CONTROL_CHAR_GLOBAL_RE, '').trim().length > 0);
  if (!validParents.length) {
    throw new Error('At least one parentId is required');
  }
  const parents = validParents.map((id) => `'${escapeQueryValue(id)}' in parents`).join(' or ');
  let q = `(${parents}) and trashed = false and ${RELEVANT_CLAUSE}`;
  const iso = toValidIso(since);
  if (iso) {
    q += ` and (modifiedTime > '${iso}' or createdTime > '${iso}')`;
  }
  return q;
}

function buildSingleParentQuery(parentId, opts = {}) {
  const { since } = opts && typeof opts === 'object' ? opts : {};
  if (typeof parentId !== 'string' || !parentId.replace(CONTROL_CHAR_GLOBAL_RE, '').trim()) {
    throw new Error('parentId is required');
  }
  let q = `'${escapeQueryValue(parentId)}' in parents and trashed = false`;
  const iso = toValidIso(since);
  if (iso) {
    q += ` and (modifiedTime > '${iso}' or createdTime > '${iso}')`;
  }
  return q;
}

module.exports = {
  FOLDER_MIME,
  SHORTCUT_MIME,
  RELEVANT_CLAUSE,
  FORMAT_ORDER,
  VOLUME_EXT_RE,
  naturalCompare,
  parseFolderId,
  normalizeDriveFile,
  getVolumeFormat,
  isFolder,
  isCbz,
  isVolumeFile,
  isImage,
  isRelevantFile,
  isGenericSubContainer,
  extractLooseSeriesTitle,
  detectSeries,
  ancestors,
  assignSources,
  diffSeries,
  applyChanges,
  escapeQueryValue,
  buildParentsQuery,
  buildSingleParentQuery,
};
