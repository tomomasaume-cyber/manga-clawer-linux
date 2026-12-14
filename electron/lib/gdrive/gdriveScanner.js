'use strict';

const {
  FOLDER_MIME,
  SHORTCUT_MIME,
  RELEVANT_CLAUSE,
  normalizeDriveFile,
  isRelevantFile,
  buildParentsQuery,
  buildSingleParentQuery,
} = require('./gdriveIndexer');

function abortError() {
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_KEY_LENGTH = 256;
const MAX_SCAN_ITEMS = 250_000;
const MAX_CHECKPOINT_IDS = 200_000;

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

function clampMaxItems(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.min(MAX_SCAN_ITEMS, Math.floor(n)) : MAX_SCAN_ITEMS;
}

function chunk(list, size) {
  const step = Math.max(1, Math.floor(Number(size) || 1));
  const out = [];
  for (let i = 0; i < list.length; i += step) out.push(list.slice(i, i + step));
  return out;
}

async function runPool(list, concurrency, worker, signal) {
  if (!list.length) return;
  const limit = Math.max(1, Math.min(concurrency || 1, list.length));
  let idx = 0;
  async function nextTask() {
    while (true) {
      if (signal && signal.aborted) throw abortError();
      const i = idx;
      idx += 1;
      if (i >= list.length) return;
      await worker(list[i], i);
    }
  }
  await Promise.all(Array.from({ length: limit }, () => nextTask()));
}

function toItem(f, preferredParents) {
  const item = normalizeDriveFile(f);
  if (preferredParents && Array.isArray(f.parents) && f.parents.length > 1) {
    const p = f.parents.find((x) => preferredParents.has(x));
    if (p) item.parentId = p;
  }
  return item;
}

function ingestDriveFile(f, preferredParents, items, { visited, next, maxItems = MAX_SCAN_ITEMS, itemCount } = {}) {
  if (!f || typeof f !== 'object' || !items || typeof items !== 'object' || Array.isArray(items)) return false;
  if (!isRelevantFile(f)) return false;
  if (f.mimeType === SHORTCUT_MIME) {
    const det = f.shortcutDetails;
    if (!det || !det.targetId) return false;
    const targetId = det.targetId;
    if (!isSafeKey(targetId)) return false;
    const existing = Object.prototype.hasOwnProperty.call(items, targetId) ? items[targetId] : null;
    if (!existing) {
      if (itemCount && itemCount.current >= maxItems) return false;
      const base = toItem(f, preferredParents);
      items[targetId] = {
        ...base,
        mimeType: det.targetMimeType === FOLDER_MIME ? FOLDER_MIME : (det.targetMimeType || base.mimeType),
      };
      if (itemCount) itemCount.current += 1;
    }
    if (det.targetMimeType === FOLDER_MIME && visited && next && !visited.has(targetId)) {
      if (!itemCount || itemCount.current < maxItems) {
        visited.add(targetId);
        next.push(targetId);
      }
    }
    return !existing;
  }
  if (!isSafeKey(f.id)) return false;
  const isNew = !Object.prototype.hasOwnProperty.call(items, f.id);
  if (isNew && itemCount && itemCount.current >= maxItems) return false;
  items[f.id] = toItem(f, preferredParents);
  if (isNew && itemCount) itemCount.current += 1;
  if (f.mimeType === FOLDER_MIME && visited && next && !visited.has(f.id)) {
    if (!itemCount || itemCount.current < maxItems) {
      visited.add(f.id);
      next.push(f.id);
    }
  }
  return isNew;
}

/**
 * Level-order scan below `rootIds`, querying up to `batchSize` parents per request
 * and automatically falling back to concurrent single-parent queries for public
 * (`anyoneWithLink`) trees where compound `OR` parent queries return incomplete hits.
 * @returns {Promise<Record<string, object>>} items (mutates/returns opts.items when given)
 */
async function bfsScan(api, rootIds, opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const {
    signal,
    onProgress,
    onCheckpoint,
    checkpoint = null,
    batchSize: rawBatchSize = 40,
    concurrency: rawConcurrency = 6,
    maxItems: rawMaxItems = MAX_SCAN_ITEMS,
    since = null,
    items = {},
  } = safeOpts;
  const batchSize = Number.isFinite(Number(rawBatchSize)) && Number(rawBatchSize) > 0
    ? Math.min(100, Math.floor(Number(rawBatchSize)))
    : 1;
  const concurrency = Number.isFinite(Number(rawConcurrency))
    ? Math.min(20, Math.max(1, Math.floor(Number(rawConcurrency))))
    : 6;
  const maxItems = clampMaxItems(rawMaxItems);
  const itemCount = { current: Object.keys(items).length };
  const MAX_BFS_DEPTH = 64;
  const cp = checkpoint && Array.isArray(checkpoint.frontier) ? checkpoint : null;
  const uniqueRoots = [...new Set(rootIds || [])].filter((id) => isSafeKey(id));
  const safeFilterIds = (arr) => (Array.isArray(arr) ? arr.filter((id) => isSafeKey(id)).slice(0, MAX_CHECKPOINT_IDS) : []);
  const visited = new Set(cp && Array.isArray(cp.visited) ? safeFilterIds(cp.visited) : uniqueRoots);
  let frontier = cp ? safeFilterIds(cp.frontier) : uniqueRoots;
  let pendingNext = cp && Array.isArray(cp.next) ? safeFilterIds(cp.next) : [];
  let scannedFolders = cp ? Math.max(0, Math.floor(Number(cp.scannedFolders) || 0)) : 0;
  let itemsFound = cp ? Math.max(0, Math.floor(Number(cp.itemsFound) || 0)) : 0;
  let singleParentMode = cp ? Boolean(cp.singleParentMode) : (batchSize <= 1);
  let probedFallback = cp ? Boolean(cp.probedFallback) : singleParentMode;
  const cpLevel = cp ? Math.floor(Number(cp.level) || 0) : 0;
  let level = Math.min(MAX_BFS_DEPTH, Math.max(0, cpLevel));

  const reportProgress = () => {
    if (onProgress) onProgress({ scannedFolders, itemsFound });
  };

  let activePendingSet = new Set(frontier);
  let activeNext = pendingNext;

  const emitCheckpoint = () => {
    if (!onCheckpoint) return;
    onCheckpoint({
      frontier: [...activePendingSet],
      next: [...activeNext],
      visited: [...visited],
      level,
      singleParentMode,
      probedFallback,
      scannedFolders,
      itemsFound,
    });
  };

  async function scanSingleFolder(folderId, next, { countScanned = true, markDone = true } = {}) {
    if (itemCount.current >= maxItems) {
      if (markDone) activePendingSet.delete(folderId);
      return [];
    }
    const files = await api.listAll(buildSingleParentQuery(folderId, { since }), { signal });
    const pref = new Set([folderId]);
    for (const f of files) {
      if (ingestDriveFile(f, pref, items, { visited, next, maxItems, itemCount })) itemsFound += 1;
    }
    if (markDone) activePendingSet.delete(folderId);
    if (countScanned) {
      scannedFolders += 1;
      if (scannedFolders % 10 === 0 || level === 0) {
        reportProgress();
        emitCheckpoint();
      }
    }
    return files;
  }

  try {
    while ((frontier.length || pendingNext.length) && level < MAX_BFS_DEPTH && itemCount.current < maxItems) {
      if (!frontier.length) {
        frontier = pendingNext;
        pendingNext = [];
        level += 1;
        activePendingSet = new Set(frontier);
        activeNext = pendingNext;
        continue;
      }
      const next = pendingNext;
      pendingNext = [];
      activePendingSet = new Set(frontier);
      activeNext = next;

      // Level 0 scans each root with a single-parent query so public anyoneWithLink roots
      // return complete children rather than user-index search hits.
      if (level === 0 || singleParentMode) {
        await runPool(frontier, concurrency, (fid) => scanSingleFolder(fid, next), signal);
        reportProgress();
      } else {
        const batches = chunk(frontier, batchSize);
        for (let bIdx = 0; bIdx < batches.length; bIdx += 1) {
          if (signal && signal.aborted) throw abortError();
          if (itemCount.current >= maxItems) break;
          if (singleParentMode) {
            const remaining = batches.slice(bIdx).flat();
            await runPool(remaining, concurrency, (fid) => scanSingleFolder(fid, next), signal);
            reportProgress();
            break;
          }
          const batch = batches[bIdx];
          if (batch.length === 1) {
            await scanSingleFolder(batch[0], next);
            reportProgress();
            continue;
          }
          const batchSet = new Set(batch);
          const files = await api.listAll(buildParentsQuery(batch, { since }), { signal });
          const matchedParents = new Set();
          for (const f of files) {
            for (const pid of Array.isArray(f.parents) ? f.parents : []) {
              if (batchSet.has(pid)) matchedParents.add(pid);
            }
            if (ingestDriveFile(f, batchSet, items, { visited, next, maxItems, itemCount })) itemsFound += 1;
          }
          for (const pid of matchedParents) activePendingSet.delete(pid);
          const missed = batch.filter((id) => !matchedParents.has(id));
          const needsProbe = !probedFallback && missed.length > 0;
          if (!needsProbe) {
            for (const mid of missed) activePendingSet.delete(mid);
          }
          scannedFolders += batch.length;
          reportProgress();

          if (needsProbe) {
            const probeCount = Math.min(3, missed.length);
            const probedIds = missed.slice(0, probeCount);
            let fallbackTriggered = false;
            for (const probeId of probedIds) {
              const probeFiles = await scanSingleFolder(probeId, next, { countScanned: false, markDone: true });
              if (probeFiles.length > 0) {
                fallbackTriggered = true;
                singleParentMode = true;
              }
            }
            probedFallback = true;
            if (fallbackTriggered) {
              const unprobedMissed = missed.slice(probeCount);
              if (unprobedMissed.length) {
                await runPool(
                  unprobedMissed,
                  concurrency,
                  (fid) => scanSingleFolder(fid, next, { countScanned: false, markDone: true }),
                  signal,
                );
              }
              reportProgress();
            } else {
              for (const mid of missed) activePendingSet.delete(mid);
            }
          }
          emitCheckpoint();
        }
      }
      frontier = next;
      level += 1;
      activePendingSet = new Set(frontier);
      activeNext = pendingNext;
      emitCheckpoint();
    }
  } catch (e) {
    emitCheckpoint();
    throw e;
  }
  return items;
}

async function fetchRootItems(api, rootIds, opts = {}) {
  const { signal, onDenied } = opts && typeof opts === 'object' ? opts : {};
  const items = {};
  for (const id of rootIds || []) {
    if (!isSafeKey(id)) continue;
    if (signal && signal.aborted) throw abortError();
    try {
      const f = await api.getFile(id, { signal });
      if (!f || f.trashed || f.mimeType !== FOLDER_MIME) {
        if (onDenied) onDenied({ id, reason: (!f || f.trashed) ? 'denied' : 'not_folder' });
        continue;
      }
      items[id] = normalizeDriveFile(f);
    } catch (e) {
      if (e && (e.name === 'AbortError' || e.code === 'GDRIVE_INSUFFICIENT_SCOPE' || e.code === 'GDRIVE_AUTH_FAILED')) throw e;
      if (onDenied) onDenied({ id, reason: 'denied', error: e });
      /* denied / missing root — skip */
    }
  }
  return items;
}

async function listSharedWithMeRoots(api, opts = {}) {
  const { signal, maxItems: rawMaxItems = MAX_SCAN_ITEMS } = opts && typeof opts === 'object' ? opts : {};
  const maxItems = clampMaxItems(rawMaxItems);
  const files = await api.listAll(`sharedWithMe = true and trashed = false and mimeType = '${FOLDER_MIME}'`, { signal });
  const items = {};
  let count = 0;
  for (const f of files) {
    if (count >= maxItems) break;
    if (f && isSafeKey(f.id) && !Object.prototype.hasOwnProperty.call(items, f.id)) {
      items[f.id] = normalizeDriveFile(f);
      count += 1;
    }
  }
  return items;
}

async function flatScanMyDrive(api, opts = {}) {
  const { signal, onProgress, maxItems: rawMaxItems = MAX_SCAN_ITEMS } = opts && typeof opts === 'object' ? opts : {};
  const maxItems = clampMaxItems(rawMaxItems);
  const items = {};
  const itemCount = { current: 0 };
  let itemsFound = 0;
  await api.listAll(`'me' in owners and trashed = false and ${RELEVANT_CLAUSE}`, {
    signal,
    onPage: (files) => {
      for (const f of files) {
        if (itemCount.current >= maxItems) break;
        if (ingestDriveFile(f, null, items, { maxItems, itemCount })) itemsFound += 1;
      }
      if (onProgress) onProgress({ itemsFound });
    },
  });
  return items;
}

/**
 * Finds files created/modified after `since` directly inside known folders,
 * then fully scans any newly discovered folders.
 */
async function deltaScan(api, knownFolderIds, since, opts = {}) {
  const { signal, onProgress, batchSize: rawBatchSize = 40, maxItems: rawMaxItems = MAX_SCAN_ITEMS } = opts && typeof opts === 'object' ? opts : {};
  const batchSize = Number.isFinite(Number(rawBatchSize)) && Number(rawBatchSize) > 0
    ? Math.min(100, Math.floor(Number(rawBatchSize)))
    : 40;
  const maxItems = clampMaxItems(rawMaxItems);
  const items = {};
  const itemCount = { current: 0 };
  const known = new Set([...(knownFolderIds || [])].filter((id) => isSafeKey(id)));
  const newFolders = [];
  for (const batch of chunk([...known], batchSize)) {
    if (signal && signal.aborted) throw abortError();
    if (itemCount.current >= maxItems) break;
    const batchSet = new Set(batch);
    const files = await api.listAll(buildParentsQuery(batch, { since }), { signal });
    for (const f of files) {
      if (itemCount.current >= maxItems) break;
      ingestDriveFile(f, batchSet, items, { visited: known, next: newFolders, maxItems, itemCount });
    }
  }
  if (newFolders.length && itemCount.current < maxItems) {
    await bfsScan(api, newFolders, { signal, onProgress, batchSize, maxItems, items });
  }
  return items;
}

module.exports = { bfsScan, fetchRootItems, listSharedWithMeRoots, flatScanMyDrive, deltaScan, abortError, MAX_SCAN_ITEMS };
