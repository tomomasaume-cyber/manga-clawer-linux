'use strict';

const crypto = require('crypto');
const {
  FOLDER_MIME,
  normalizeDriveFile,
  parseFolderId,
  detectSeries,
  ancestors,
  assignSources,
  diffSeries,
  applyChanges,
} = require('./gdriveIndexer');
const { bfsScan, fetchRootItems, listSharedWithMeRoots, flatScanMyDrive, deltaScan } = require('./gdriveScanner');
const { buildCatalogPayload, validateCatalog } = require('./gdriveCatalogPack');
const { INDEXER_VERSION } = require('./gdriveIndexStore');

const MAX_UPDATES = 2000;
const ACCESS_TTL_MS = 24 * 3600 * 1000;
const DELTA_OVERLAP_MS = 10 * 60 * 1000;
const PROGRESS_THROTTLE_MS = 1500;
const PARTIAL_SAVE_MS = 10_000;
const CHECKPOINT_SAVE_MS = 5000;
const CHECKPOINT_TTL_MS = 7 * 24 * 3600 * 1000;
const SAVE_DEBOUNCE_MS = 1500;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CONTROL_CHAR_GLOBAL_RE = /[\x00-\x1f\x7f]/g;
const MAX_KEY_LENGTH = 512;
const MAX_SOURCE_LABEL_LENGTH = 200;
const MAX_SOURCES = 200;
const VALID_ACCESS_STATES = new Set(['ok', 'denied', 'unknown']);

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

function sanitizeItemsMap(rawItems) {
  const out = {};
  if (!rawItems || typeof rawItems !== 'object' || Array.isArray(rawItems)) return out;
  for (const [k, v] of Object.entries(rawItems)) {
    if (!isSafeKey(k) || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    const item = {};
    for (const [fk, fv] of Object.entries(v)) {
      if (!UNSAFE_KEYS.has(fk)) item[fk] = fv;
    }
    out[k] = item;
  }
  return out;
}

function folderIds(items) {
  const out = new Set();
  for (const [id, it] of Object.entries(items)) if (it.mimeType === FOLDER_MIME) out.add(id);
  return out;
}

function createSyncService({ api, store, now = Date.now, emit = () => {}, maxSources = MAX_SOURCES }) {
  const state = store.load();
  const parsedMaxSources = Number(maxSources);
  const sourceLimit = Number.isFinite(parsedMaxSources) && parsedMaxSources > 0
    ? Math.min(MAX_SOURCES, Math.floor(parsedMaxSources))
    : MAX_SOURCES;
  let running = null;
  let queued = null;
  let controller = null;
  let status = { running: false, phase: 'idle', scannedFolders: 0, itemsFound: 0, error: null, errorCode: null };
  let partialItems = null;
  let version = 0;
  let seriesCache = { version: -1, list: [], byId: new Map() };
  let saveTimer = null;

  // ---------- persistence ----------
  function save() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    store.save(state);
  }

  function scheduleSave() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      store.save(state);
    }, SAVE_DEBOUNCE_MS);
    if (saveTimer.unref) saveTimer.unref();
  }

  const flush = () => {
    if (saveTimer) save();
  };

  const bump = () => {
    version += 1;
  };

  function setStatus(patch) {
    status = { ...status, ...patch };
    emit('gdrive:progress', { ...status });
  }

  // ---------- sources ----------
  function buildSource(rawInput = {}) {
    const { type, input, label } = rawInput && typeof rawInput === 'object' ? rawInput : {};
    if (type === 'root') {
      const folderId = parseFolderId(input);
      if (!folderId) return null;
      const cleanLabel = String(label || '').replace(CONTROL_CHAR_GLOBAL_RE, '').trim().slice(0, MAX_SOURCE_LABEL_LENGTH);
      return { id: `root:${folderId}`, type, rootFolderId: folderId, label: cleanLabel || folderId, scannedAt: 0 };
    }
    if (type === 'sharedWithMe' || type === 'myDrive') {
      return { id: type, type, label: type, scannedAt: 0 };
    }
    return null;
  }

  function addSource(rawInput = {}) {
    if (state.sources.length >= sourceLimit) return { ok: false, error: 'limit_reached' };
    const { type, input, label } = rawInput && typeof rawInput === 'object' ? rawInput : {};
    const source = buildSource({ type, input, label });
    if (!source) return { ok: false, error: 'invalid' };
    if (state.sources.some((s) => s.id === source.id)) return { ok: false, error: 'duplicate' };
    state.sources.push(source);
    bump();
    save();
    return { ok: true, source };
  }

  function addSources(entries = []) {
    const added = [];
    let skipped = 0;
    const existingIds = new Set(state.sources.map((s) => s.id));
    for (const item of Array.isArray(entries) ? entries : []) {
      const source = buildSource(item);
      if (!source || existingIds.has(source.id) || state.sources.length >= sourceLimit) {
        skipped += 1;
        continue;
      }
      existingIds.add(source.id);
      state.sources.push(source);
      added.push(source);
    }
    if (added.length > 0) {
      bump();
      save();
    }
    return { ok: true, added, skipped };
  }

  function itemMatchesAnySource(itemId, items, sources) {
    const chain = ancestors(itemId, items);
    for (const src of sources) {
      if (src.type === 'root' && src.rootFolderId && chain.includes(src.rootFolderId)) return true;
      if (src.type === 'sharedWithMe' && chain.some((aid) => items[aid] && items[aid].sharedWithMe)) return true;
      if (src.type === 'myDrive' && items[itemId] && items[itemId].ownedByMe) return true;
    }
    return false;
  }

  function removeSource(id, opts = {}) {
    const { purge = false } = opts && typeof opts === 'object' ? opts : {};
    const key = String(id);
    const beforeSeries = purge ? allSeries() : [];
    let removedCatalogId = null;
    if (key.startsWith('catalog:')) {
      removedCatalogId = key.slice('catalog:'.length);
      if (isSafeKey(removedCatalogId) && Object.prototype.hasOwnProperty.call(state.catalogs, removedCatalogId)) {
        delete state.catalogs[removedCatalogId];
      }
    } else {
      state.sources = state.sources.filter((s) => s.id !== key);
      if (key.startsWith('root:') && state.drive && state.drive.scanCheckpoints) {
        const rootKey = key.slice('root:'.length);
        if (isSafeKey(rootKey) && Object.prototype.hasOwnProperty.call(state.drive.scanCheckpoints, rootKey)) {
          delete state.drive.scanCheckpoints[rootKey];
        }
      }
    }
    bump();

    let purgedSeriesCount = 0;
    const orphanedCoverFileIds = [];

    if (purge) {
      const afterSeries = allSeries();
      const survivingSeriesIds = new Set(afterSeries.map((s) => s.id));
      const survivingCoverIds = new Set(afterSeries.map((s) => s.coverFileId).filter(Boolean));
      const orphanedSeries = beforeSeries.filter((s) => !survivingSeriesIds.has(s.id));
      const orphanedIds = new Set(orphanedSeries.map((s) => s.id));
      purgedSeriesCount = orphanedSeries.length;

      const coverSeen = new Set();
      for (const s of orphanedSeries) {
        if (s.coverFileId && !survivingCoverIds.has(s.coverFileId) && !coverSeen.has(s.coverFileId)) {
          coverSeen.add(s.coverFileId);
          orphanedCoverFileIds.push(s.coverFileId);
        }
      }

      if (state.metadata && typeof state.metadata === 'object') {
        for (const sid of orphanedIds) {
          if (isSafeKey(sid) && Object.prototype.hasOwnProperty.call(state.metadata, sid)) {
            delete state.metadata[sid];
          }
        }
      }
      if (state.access && typeof state.access === 'object') {
        for (const sid of orphanedIds) {
          if (isSafeKey(sid) && Object.prototype.hasOwnProperty.call(state.access, sid)) {
            delete state.access[sid];
          }
        }
      }
      if (Array.isArray(state.updates)) {
        state.updates = state.updates.filter((u) => !orphanedIds.has(u.seriesId));
      }

      if (!removedCatalogId) {
        if (state.sources.length === 0) {
          state.drive.items = {};
          state.drive.changesPageToken = null;
          state.drive.lastFullScanAt = 0;
          state.drive.lastSyncAt = 0;
        } else {
          const oldItems = state.drive.items || {};
          const keepIds = new Set();
          const markChain = (itemId) => {
            for (const aid of ancestors(itemId, oldItems)) keepIds.add(aid);
          };
          for (const s of driveSeries(oldItems)) {
            markChain(s.folderId);
            if (s.coverFileId) markChain(s.coverFileId);
            for (const v of s.volumes || []) markChain(v.fileId);
          }
          for (const itemId of Object.keys(oldItems)) {
            if (!keepIds.has(itemId) && itemMatchesAnySource(itemId, oldItems, state.sources)) {
              markChain(itemId);
            }
          }
          const prunedItems = {};
          for (const kid of keepIds) {
            if (isSafeKey(kid) && Object.prototype.hasOwnProperty.call(oldItems, kid) && oldItems[kid]) {
              prunedItems[kid] = oldItems[kid];
            }
          }
          state.drive.items = prunedItems;
        }
      }
      bump();
    }

    save();
    return {
      ok: true,
      removedCatalogId,
      purged: Boolean(purge),
      purgedSeriesCount,
      orphanedCoverFileIds,
    };
  }

  // ---------- series (memoized) ----------
  function driveSeries(items = state.drive.items) {
    return assignSources(detectSeries(items), items, state.sources);
  }

  function computeAllSeries() {
    const items = partialItems ? { ...state.drive.items, ...partialItems } : state.drive.items;
    const byId = new Map();
    for (const s of driveSeries(items)) byId.set(s.id, s);
    for (const [catalogId, cat] of Object.entries(state.catalogs)) {
      for (const s of detectSeries(cat.items || {})) {
        const existing = byId.get(s.id);
        if (existing) {
          existing.sourceIds = [...new Set([...existing.sourceIds, `catalog:${catalogId}`])];
          if (!existing.catalogId) existing.catalogId = catalogId;
        } else {
          byId.set(s.id, { ...s, sourceIds: [`catalog:${catalogId}`], catalogId });
        }
      }
    }
    return { list: [...byId.values()], byId };
  }

  function seriesIndex() {
    if (seriesCache.version !== version) {
      const { list, byId } = computeAllSeries();
      seriesCache = { version, list, byId };
    }
    return seriesCache;
  }

  const allSeries = () => seriesIndex().list;
  const findSeries = (seriesId) => seriesIndex().byId.get(seriesId) || null;

  // ---------- updates ----------
  function addUpdates(list) {
    if (!Array.isArray(list) || !list.length) return;
    const existing = new Set(state.updates.map((u) => u.id));
    const fresh = list.filter(
      (u) => u && typeof u === 'object' && typeof u.id === 'string' && u.id.length > 0 && !existing.has(u.id),
    );
    if (!fresh.length) return;
    state.updates = [...fresh, ...state.updates].slice(0, MAX_UPDATES);
  }

  function markUpdatesSeen(ids) {
    const set = ids === 'all' ? null : new Set(ids || []);
    for (const u of state.updates) if (!set || set.has(u.id)) u.seen = true;
    scheduleSave();
  }

  function markSeriesSeen(seriesId) {
    let changed = false;
    for (const u of state.updates) {
      if (u.seriesId === seriesId && !u.seen) {
        u.seen = true;
        changed = true;
      }
    }
    if (changed) scheduleSave();
    return changed;
  }

  // ---------- access ----------
  function accessFor(seriesId) {
    if (!isSafeKey(seriesId) || !Object.prototype.hasOwnProperty.call(state.access, seriesId)) {
      return 'unknown';
    }
    const a = state.access[seriesId];
    if (!a) return 'unknown';
    if (now() - (a.checkedAt || 0) > ACCESS_TTL_MS) return 'unknown';
    return a.state;
  }

  function setAccess(seriesId, accessState) {
    if (!isSafeKey(seriesId) || !VALID_ACCESS_STATES.has(accessState)) return;
    state.access[seriesId] = { state: accessState, checkedAt: now() };
    scheduleSave();
  }

  async function checkAccess(seriesId) {
    const s = findSeries(seriesId);
    const targetId = (s && (s.folderId || (s.volumes[0] && s.volumes[0].fileId))) || seriesId;
    const result = await api.getFileAccess(targetId);
    setAccess(seriesId, result);
    return result;
  }

  // ---------- scanning ----------
  function progressReporter({ persistPartial = false } = {}) {
    let lastEmit = 0;
    let lastSave = now();
    return (p, items) => {
      const t = now();
      if (items) {
        partialItems = items;
        bump();
      }
      if (t - lastEmit >= PROGRESS_THROTTLE_MS) {
        lastEmit = t;
        setStatus({ ...p });
        emit('gdrive:viewChanged', {});
      }
      // Only the very first scan persists partial progress: on re-scans it would
      // poison the "old" baseline and hide genuinely new volumes from Updates.
      if (persistPartial && items && t - lastSave >= PARTIAL_SAVE_MS) {
        lastSave = t;
        state.drive.items = { ...state.drive.items, ...items };
        save();
      }
    };
  }

  /** Verifies a single root folder source is readable and actually a folder. Updates accessError & label. */
  async function verifyRootSource(sourceId, { signal } = {}) {
    const src = state.sources.find((s) => s.id === sourceId && s.type === 'root');
    if (!src) return { ok: false, reason: 'not_found' };
    try {
      const f = await api.getFile(src.rootFolderId, { signal });
      if (f && f.name && src.label === src.rootFolderId) src.label = f.name;
      if (!f || f.trashed || f.mimeType !== FOLDER_MIME) {
        const reason = (!f || f.trashed) ? 'denied' : 'not_folder';
        src.accessError = reason;
        save();
        return { ok: false, reason, source: { ...src } };
      }
      state.drive.items[src.rootFolderId] = normalizeDriveFile(f);
      delete src.accessError;
      save();
      return { ok: true, source: { ...src } };
    } catch (e) {
      if (e && (e.name === 'AbortError' || e.code === 'GDRIVE_INSUFFICIENT_SCOPE' || e.code === 'GDRIVE_AUTH_FAILED')) {
        throw e;
      }
      src.accessError = 'denied';
      save();
      return { ok: false, reason: 'denied', source: { ...src }, error: String((e && e.message) || e) };
    }
  }

  function ensureCheckpoints() {
    if (!state.drive.scanCheckpoints || typeof state.drive.scanCheckpoints !== 'object' || Array.isArray(state.drive.scanCheckpoints)) {
      state.drive.scanCheckpoints = {};
    }
    return state.drive.scanCheckpoints;
  }

  function activeCheckpointFor(cpKey) {
    if (!isSafeKey(cpKey)) return null;
    const cps = ensureCheckpoints();
    if (!Object.prototype.hasOwnProperty.call(cps, cpKey)) return null;
    const cp = cps[cpKey];
    if (!cp || typeof cp !== 'object') return null;
    if (now() - (Number(cp.savedAt) || 0) > CHECKPOINT_TTL_MS) {
      delete cps[cpKey];
      return null;
    }
    return cp;
  }

  function hasActiveCheckpoints() {
    const cps = ensureCheckpoints();
    for (const cpKey of Object.keys(cps)) {
      const cp = activeCheckpointFor(cpKey);
      if (cp && !cp.done) return true;
    }
    return false;
  }

  /** Scans the given sources, merging into `items` (mutated). Returns denied/invalid root sources. */
  async function scanSources(sources, items, signal, report) {
    const rootSources = sources.filter((s) => s.type === 'root');
    const deniedById = new Map();
    const rootItems = await fetchRootItems(api, rootSources.map((s) => s.rootFolderId), {
      signal,
      onDenied: ({ id, reason }) => deniedById.set(id, reason),
    });
    Object.assign(items, rootItems);
    const bfsRoots = [];
    const deniedSources = [];
    for (const src of rootSources) {
      const it = rootItems[src.rootFolderId];
      if (it) {
        if (it.name && src.label === src.rootFolderId) src.label = it.name;
        delete src.accessError;
        bfsRoots.push(src.rootFolderId);
      } else {
        const reason = deniedById.get(src.rootFolderId) || 'denied';
        src.accessError = reason;
        deniedSources.push({ id: src.id, label: src.label, rootFolderId: src.rootFolderId, reason });
      }
    }

    const cps = ensureCheckpoints();
    const touchedKeys = [];
    let lastSavedAt = now();
    const savePartialState = () => {
      partialItems = items;
      state.drive.items = { ...state.drive.items, ...items };
      bump();
      save();
      lastSavedAt = now();
    };

    let baseScanned = 0;
    let baseFound = 0;
    const runBfs = async (roots, cpKey) => {
      if (!roots.length) return;
      const existing = cpKey ? activeCheckpointFor(cpKey) : null;
      if (existing && existing.done) {
        touchedKeys.push(cpKey);
        return;
      }
      if (cpKey) touchedKeys.push(cpKey);
      let lastScanned = 0;
      let lastFound = 0;
      let latestSnap = null;
      try {
        await bfsScan(api, roots, {
          signal,
          items,
          checkpoint: existing && !existing.done ? existing : null,
          onProgress: (p) => {
            lastScanned = p.scannedFolders || 0;
            lastFound = p.itemsFound || 0;
            report({ phase: 'scan', scannedFolders: baseScanned + lastScanned, itemsFound: baseFound + lastFound }, items);
          },
          onCheckpoint: (snap) => {
            latestSnap = { ...snap, savedAt: now() };
            if (cpKey) cps[cpKey] = latestSnap;
            if (now() - lastSavedAt >= CHECKPOINT_SAVE_MS) {
              savePartialState();
            }
          },
        });
        if (cpKey) cps[cpKey] = { done: true, savedAt: now() };
        savePartialState();
      } catch (e) {
        if (cpKey && latestSnap) cps[cpKey] = { ...latestSnap, savedAt: now() };
        savePartialState();
        throw e;
      }
      baseScanned += lastScanned;
      baseFound += lastFound;
    };

    const rootFolderIds = [...new Set(bfsRoots)];
    for (const rId of rootFolderIds) {
      await runBfs([rId], rId);
    }
    if (sources.some((s) => s.type === 'sharedWithMe')) {
      const swm = await listSharedWithMeRoots(api, { signal });
      Object.assign(items, swm);
      const seenRootSet = new Set(rootFolderIds);
      const swmRoots = Object.keys(swm).filter((id) => !seenRootSet.has(id));
      await runBfs(swmRoots, '__swm__');
    }
    if (sources.some((s) => s.type === 'myDrive')) {
      Object.assign(items, await flatScanMyDrive(api, { signal, onProgress: (p) => report({ phase: 'scan', ...p }) }));
    }
    for (const k of touchedKeys) delete cps[k];
    return deniedSources;
  }

  function commit(items, oldSeries, { recordUpdates, watermark }) {
    partialItems = null;
    state.drive.items = items;
    state.drive.lastSyncAt = watermark;
    bump();
    let newUpdates = 0;
    if (recordUpdates) {
      const updates = diffSeries(oldSeries, driveSeries(items), now());
      newUpdates = updates.length;
      addUpdates(updates);
    }
    save();
    return newUpdates;
  }

  const needsIndexerUpgrade = () => Boolean(state.drive.lastFullScanAt)
    && (Number(state.drive.indexerVersion) || 0) < INDEXER_VERSION;

  async function fullScan(signal, { suppressUpdates = false } = {}) {
    const t0 = now();
    setStatus({ running: true, phase: 'scan', scannedFolders: 0, itemsFound: 0, error: null, errorCode: null });
    let startToken = null;
    try {
      startToken = await api.getStartPageToken();
    } catch (e) {
      if (e && (e.name === 'AbortError' || e.code === 'GDRIVE_INSUFFICIENT_SCOPE' || e.code === 'GDRIVE_AUTH_FAILED')) throw e;
      startToken = null;
    }
    const oldSeries = driveSeries();
    const isFirst = !state.drive.lastFullScanAt;
    const resuming = hasActiveCheckpoints();
    const items = (isFirst || suppressUpdates || resuming) ? { ...state.drive.items } : {};
    const deniedSources = await scanSources(state.sources, items, signal, progressReporter({ persistPartial: isFirst }));
    for (const s of state.sources) s.scannedAt = t0;
    state.drive.scanCheckpoints = {};
    state.drive.changesPageToken = startToken;
    state.drive.lastFullScanAt = t0;
    state.drive.indexerVersion = INDEXER_VERSION;
    const newUpdates = commit(items, oldSeries, { recordUpdates: !isFirst && !suppressUpdates, watermark: t0 });
    return { newUpdates, deniedSources };
  }

  async function incremental(signal) {
    if (!state.drive.lastFullScanAt) return fullScan(signal);
    if (needsIndexerUpgrade()) return fullScan(signal, { suppressUpdates: true });
    const t0 = now();
    setStatus({ running: true, phase: 'sync', scannedFolders: 0, itemsFound: 0, error: null, errorCode: null });
    const report = progressReporter();
    const items = { ...state.drive.items };

    // 1) Sources added since the last scan: scan them first and treat them as baseline,
    //    so their whole content is not reported as "new".
    const scannedRoots = state.sources.filter((s) => s.type === 'root' && s.scannedAt);
    const unscanned = state.sources.filter((s) => !s.scannedAt);
    let unscannedDenied = [];
    if (unscanned.length) {
      unscannedDenied = await scanSources(unscanned, items, signal, report);
      for (const s of unscanned) s.scannedAt = t0;
    }
    const scannedDenied = [];
    if (scannedRoots.length) {
      const prevDeniedById = new Map();
      const checkedRoots = await fetchRootItems(api, scannedRoots.map((s) => s.rootFolderId), {
        signal,
        onDenied: ({ id, reason }) => prevDeniedById.set(id, reason),
      });
      const restoredIds = [];
      for (const src of scannedRoots) {
        const it = checkedRoots[src.rootFolderId];
        if (it) {
          const wasDenied = Boolean(src.accessError) || !items[src.rootFolderId];
          delete src.accessError;
          if (it.name && src.label === src.rootFolderId) src.label = it.name;
          items[src.rootFolderId] = it;
          if (wasDenied) restoredIds.push(src.rootFolderId);
        } else {
          const reason = prevDeniedById.get(src.rootFolderId) || src.accessError || 'denied';
          src.accessError = reason;
          scannedDenied.push({ id: src.id, label: src.label, rootFolderId: src.rootFolderId, reason });
        }
      }
      if (restoredIds.length) {
        await bfsScan(api, restoredIds, { signal, items, onProgress: (p) => report({ phase: 'sync', ...p }) });
      }
    }
    const oldSeries = driveSeries(items);
    const knownBefore = folderIds(items);

    // 2) Changes API: deletions, moves, renames, new files under known folders.
    let next = items;
    if (state.drive.changesPageToken) {
      try {
        const { changes, newStartPageToken } = await api.listChanges(state.drive.changesPageToken, { signal });
        const hasMyDrive = state.sources.some((s) => s.type === 'myDrive');
        const relevant = changes.filter((c) => {
          if (c.removed || next[c.fileId]) return true;
          const parents = (c.file && c.file.parents) || [];
          return hasMyDrive || parents.some((p) => next[p]);
        });
        next = applyChanges(next, relevant);
        state.drive.changesPageToken = newStartPageToken;
      } catch (e) {
        if (e && e.code === 'GDRIVE_INVALID_TOKEN') return fullScan(signal);
        throw e;
      }
    }

    // 3) Folders that appeared via Changes (moved in / created) — their children keep old
    //    timestamps, so scan them fully.
    const appeared = [...folderIds(next)].filter((id) => !knownBefore.has(id));
    if (appeared.length) await bfsScan(api, appeared, { signal, items: next, onProgress: (p) => report({ phase: 'sync', ...p }) });

    // 4) Newly shared roots.
    if (state.sources.some((s) => s.type === 'sharedWithMe')) {
      const swm = await listSharedWithMeRoots(api, { signal });
      const fresh = Object.keys(swm).filter((id) => !next[id]);
      Object.assign(next, swm);
      if (fresh.length) await bfsScan(api, fresh, { signal, items: next, onProgress: (p) => report({ phase: 'sync', ...p }) });
    }

    // 5) Delta query on folders known before this sync.
    if (knownBefore.size) {
      const since = Math.max(0, (state.drive.lastSyncAt || 0) - DELTA_OVERLAP_MS);
      Object.assign(next, await deltaScan(api, [...knownBefore], since, { signal, onProgress: (p) => report({ phase: 'sync', ...p }) }));
    }
    const newUpdates = commit(next, oldSeries, { recordUpdates: true, watermark: t0 });
    return { newUpdates, deniedSources: [...unscannedDenied, ...scannedDenied] };
  }

  function sync(opts = {}) {
    const { full = false, rerunIfRunning = false } = opts && typeof opts === 'object' ? opts : {};
    if (running) {
      if (!rerunIfRunning) return running;
      if (!queued) {
        queued = running.then(() => {
          queued = null;
          return sync({ full });
        });
      }
      return queued;
    }
    const hasCatalogs = Object.keys(state.catalogs).length > 0;
    if (!state.sources.length && !hasCatalogs) return Promise.resolve({ ok: true, skipped: true });
    controller = new AbortController();
    const { signal } = controller;
    running = (async () => {
      try {
        let driveResult = { newUpdates: 0, deniedSources: [] };
        if (state.sources.length) driveResult = await (full ? fullScan(signal) : incremental(signal));
        if (hasCatalogs) {
          setStatus({ running: true, phase: 'sync' });
          await syncCatalogs(signal);
        }
        const seriesCount = allSeries().length;
        const summary = {
          completedAt: now(),
          seriesCount,
          newUpdates: (driveResult && driveResult.newUpdates) || 0,
          deniedSources: (driveResult && driveResult.deniedSources) || [],
        };
        setStatus({ running: false, phase: 'idle', error: null, errorCode: null });
        emit('gdrive:progress', { running: false, phase: 'done', ...summary });
        emit('gdrive:viewChanged', {});
        return { ok: true, ...summary };
      } catch (e) {
        partialItems = null;
        bump();
        const cancelled = (e && e.name === 'AbortError') || signal.aborted;
        const savedPartial = hasActiveCheckpoints();
        const seriesCount = allSeries().length;
        setStatus({
          running: false,
          phase: 'idle',
          error: cancelled ? null : String((e && e.message) || e),
          errorCode: cancelled ? null : ((e && e.code) || null),
        });
        if (cancelled) {
          emit('gdrive:progress', { running: false, phase: 'cancelled', savedPartial, seriesCount, completedAt: now() });
        }
        emit('gdrive:viewChanged', {});
        return cancelled
          ? { ok: false, cancelled: true, savedPartial, seriesCount }
          : { ok: false, error: String((e && e.message) || e), code: e && e.code };
      } finally {
        running = null;
        controller = null;
      }
    })();
    return running;
  }

  function cancel() {
    if (controller) controller.abort();
  }

  // ---------- catalogs ----------
  function mergedItems() {
    const out = {};
    for (const cat of Object.values(state.catalogs)) Object.assign(out, cat.items || {});
    Object.assign(out, state.drive.items);
    return out;
  }

  function buildExportPayload(opts = {}) {
    const { sourceIds = [], name, exportedBy, includeMetadata = true } =
      opts && typeof opts === 'object' ? opts : {};
    const wanted = new Set(sourceIds);
    const series = allSeries().filter((s) => s.sourceIds.some((id) => wanted.has(id)));
    let catalogId;
    let nextVersion;
    const rawCatKey = sourceIds.length === 1 && String(sourceIds[0]).startsWith('catalog:')
      ? String(sourceIds[0]).slice('catalog:'.length)
      : '';
    const onlyCatalog = rawCatKey && isSafeKey(rawCatKey) && Object.prototype.hasOwnProperty.call(state.catalogs, rawCatKey)
      ? state.catalogs[rawCatKey]
      : null;
    if (onlyCatalog) {
      catalogId = onlyCatalog.manifest.catalogId;
      nextVersion = (Number(onlyCatalog.manifest.version) || 0) + 1;
      onlyCatalog.manifest = { ...onlyCatalog.manifest, version: nextVersion };
    } else {
      if (!state.myCatalog) state.myCatalog = { catalogId: `cat_${crypto.randomBytes(8).toString('hex')}`, version: 0 };
      state.myCatalog.version += 1;
      catalogId = state.myCatalog.catalogId;
      nextVersion = state.myCatalog.version;
    }
    save();
    const payload = buildCatalogPayload({
      series,
      items: mergedItems(),
      metadata: includeMetadata ? state.metadata : null,
      name,
      exportedBy,
      catalogId,
      version: nextVersion,
      now: now(),
    });
    const coverSeriesIds = series
      .filter((s) => s.coverFileId)
      .map((s) => ({ seriesId: s.id, coverFileId: s.coverFileId, catalogId: s.catalogId || null }));
    return { payload, coverSeriesIds };
  }

  function importCatalog(payload, opts = {}) {
    const { force = false } = opts && typeof opts === 'object' ? opts : {};
    validateCatalog(payload);
    const { manifest, index, metadata: incomingMeta } = payload;
    if (!isSafeKey(manifest.catalogId)) {
      throw new Error('Invalid catalogId');
    }
    const existing = Object.prototype.hasOwnProperty.call(state.catalogs, manifest.catalogId)
      ? state.catalogs[manifest.catalogId]
      : null;
    if (existing && !force && Number(manifest.version) <= Number(existing.manifest.version)) {
      return { ok: false, needsConfirm: true, currentVersion: existing.manifest.version, incomingVersion: manifest.version };
    }
    const oldSeries = existing ? detectSeries(existing.items || {}) : [];
    const items = sanitizeItemsMap(index && index.items);
    const exportedAt = Math.min(Number(manifest.exportedAt) || 0, now());
    state.catalogs[manifest.catalogId] = {
      manifest,
      items,
      importedAt: now(),
      lastSyncAt: Math.max(exportedAt, existing ? Math.min(existing.lastSyncAt || 0, now()) : 0),
    };
    if (incomingMeta && typeof incomingMeta === 'object') {
      if (!state.metadata || typeof state.metadata !== 'object') state.metadata = {};
      const { sanitizeMetadataEntry } = require('./gdriveMetadataProviders');
      for (const [seriesId, entry] of Object.entries(incomingMeta)) {
        if (!isSafeKey(seriesId)) continue;
        const cur = Object.prototype.hasOwnProperty.call(state.metadata, seriesId) ? state.metadata[seriesId] : null;
        if (cur && cur.manual) continue;
        const incomingTs = Number(entry && entry.updatedAt) || 0;
        const curTs = Number(cur && cur.updatedAt) || 0;
        if (!cur || force || incomingTs >= curTs) {
          state.metadata[seriesId] = sanitizeMetadataEntry(entry, { now });
        }
      }
    }
    bump();
    const newSeries = detectSeries(items);
    let updatesAdded = 0;
    if (existing) {
      const ups = diffSeries(oldSeries, newSeries, now());
      addUpdates(ups);
      updatesAdded = ups.length;
    }
    save();
    emit('gdrive:viewChanged', {});
    return { ok: true, catalogId: manifest.catalogId, seriesCount: newSeries.length, updatesAdded };
  }

  async function syncCatalogs(signal) {
    for (const cat of Object.values(state.catalogs)) {
      const folders = [...folderIds(cat.items || {})];
      if (!folders.length) continue;
      const t0 = now();
      const since = Math.max(0, (cat.lastSyncAt || 0) - DELTA_OVERLAP_MS);
      let delta;
      try {
        delta = await deltaScan(api, folders, since, { signal });
      } catch (e) {
        if (e && (e.name === 'AbortError' || e.code === 'GDRIVE_INSUFFICIENT_SCOPE' || e.code === 'GDRIVE_AUTH_FAILED')) throw e;
        continue; // no access / transient error — catalog stays as imported
      }
      const oldSeries = detectSeries(cat.items);
      cat.items = { ...cat.items, ...delta };
      cat.lastSyncAt = t0;
      bump();
      addUpdates(diffSeries(oldSeries, detectSeries(cat.items), now()));
    }
    save();
  }

  // ---------- view ----------
  function buildView() {
    const unseenBySeries = new Map();
    for (const u of state.updates) {
      if (!u.seen) unseenBySeries.set(u.seriesId, (unseenBySeries.get(u.seriesId) || 0) + 1);
    }
    const metaMap = state.metadata && typeof state.metadata === 'object' ? state.metadata : {};
    const series = allSeries().map((s) => ({
      ...s,
      access: accessFor(s.id),
      newCount: unseenBySeries.get(s.id) || 0,
      metadata: Object.prototype.hasOwnProperty.call(metaMap, s.id) ? metaMap[s.id] : null,
    }));
    const catalogSources = Object.entries(state.catalogs).map(([catalogId, cat]) => ({
      id: `catalog:${catalogId}`,
      type: 'catalog',
      label: (cat.manifest && cat.manifest.name) || catalogId,
      catalog: cat.manifest || null,
    }));
    return {
      series,
      sources: [...state.sources, ...catalogSources],
      updates: state.updates,
      metadataSettings: state.metadataSettings || null,
      status: {
        ...status,
        lastSyncAt: state.drive.lastSyncAt,
        lastFullScanAt: state.drive.lastFullScanAt,
        needsRescan: needsIndexerUpgrade(),
        hasResumeCheckpoint: hasActiveCheckpoints(),
      },
    };
  }

  return {
    getState: () => state,
    save,
    flush,
    addSource,
    addSources,
    verifyRootSource,
    removeSource,
    allSeries,
    findSeries,
    driveSeries,
    addUpdates,
    markUpdatesSeen,
    markSeriesSeen,
    setAccess,
    checkAccess,
    sync,
    cancel,
    isRunning: () => Boolean(running),
    buildView,
    buildExportPayload,
    importCatalog,
  };
}

module.exports = { createSyncService, ACCESS_TTL_MS, MAX_SOURCES };
