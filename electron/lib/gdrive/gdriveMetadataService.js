'use strict';

/**
 * Orchestrates batch & single-series metadata enrichment for Google Drive libraries,
 * plus manual editing & deletion with `manual: true` protection.
 */

const {
  DEFAULT_SHEET_URL,
  parseGoogleSheetUrl,
  fetchGoogleSheetRows,
  matchSheetRow,
  mergeMetadataSources,
  sanitizeMetadataEntry,
  searchAniList,
  searchMangaDex,
  cleanTitleForMatch,
} = require('./gdriveMetadataProviders');

const ONLINE_DELAY_MS = 350;
const SAVE_EVERY_N_MATCHES = 10;
const DISALLOWED_SERIES_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_SERIES_ID_LENGTH = 512;
const MAX_SHEET_URL_LENGTH = 2048;
const MAX_BATCH_IDS = 10_000;
const BARE_SHEET_ID_RE = /^[A-Za-z0-9_-]{10,128}$/;

function isValidSeriesId(seriesId) {
  if (typeof seriesId !== 'string' || CONTROL_CHAR_RE.test(seriesId)) return false;
  const trimmed = seriesId.trim();
  if (!trimmed || trimmed.length > MAX_SERIES_ID_LENGTH || DISALLOWED_SERIES_IDS.has(trimmed)) return false;
  if (Object.prototype.hasOwnProperty.call(Object.prototype, trimmed)) return false;
  return true;
}

function normalizeSafeSheetUrl(rawUrl, { strict = true } = {}) {
  if (rawUrl === undefined || rawUrl === null || rawUrl === '') return DEFAULT_SHEET_URL;
  if (typeof rawUrl !== 'string' || CONTROL_CHAR_RE.test(rawUrl) || rawUrl.length > MAX_SHEET_URL_LENGTH) {
    if (strict) throw new Error('Invalid Google Sheet URL');
    return DEFAULT_SHEET_URL;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) return DEFAULT_SHEET_URL;
  if (BARE_SHEET_ID_RE.test(trimmed)) return trimmed;
  try {
    const u = new URL(trimmed);
    if (
      u.protocol === 'https:'
      && u.hostname.toLowerCase() === 'docs.google.com'
      && u.pathname.startsWith('/spreadsheets/d/')
      && !u.username
      && !u.password
      && Boolean(parseGoogleSheetUrl(trimmed))
    ) {
      return trimmed;
    }
  } catch {
    /* invalid URL */
  }
  if (strict) throw new Error('Invalid Google Sheet URL');
  return DEFAULT_SHEET_URL;
}

function stripUnsafeKeys(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    if (DISALLOWED_SERIES_IDS.has(k)) continue;
    out[k] = v;
  }
  return out;
}

function abortableSleep(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      reject(err);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      reject(err);
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function emptyStatus() {
  return {
    running: false,
    total: 0,
    processed: 0,
    matchedSheet: 0,
    matchedOnline: 0,
    skipped: 0,
    failed: 0,
    currentTitle: '',
    sheetError: null,
    error: null,
  };
}

function createMetadataService({
  sync,
  auth = null,
  fetchImpl = (...a) => fetch(...a),
  sleep = abortableSleep,
  now = Date.now,
  emit = () => {},
} = {}) {
  let running = null;
  let controller = null;
  let status = emptyStatus();

  function ensureStateMaps() {
    const state = sync.getState();
    if (!state.metadata || typeof state.metadata !== 'object') state.metadata = {};
    if (!state.metadataSettings || typeof state.metadataSettings !== 'object') {
      state.metadataSettings = { sheetUrl: DEFAULT_SHEET_URL, useSheet: true, useOnline: true };
    }
    return state;
  }

  function getSettings() {
    const state = ensureStateMaps();
    return {
      sheetUrl: normalizeSafeSheetUrl(state.metadataSettings.sheetUrl, { strict: false }),
      useSheet: state.metadataSettings.useSheet !== undefined ? Boolean(state.metadataSettings.useSheet) : true,
      useOnline: state.metadataSettings.useOnline !== undefined ? Boolean(state.metadataSettings.useOnline) : true,
    };
  }

  function saveSettings(patch = {}) {
    const p = patch && typeof patch === 'object' ? patch : {};
    const state = ensureStateMaps();
    const current = getSettings();
    const next = {
      sheetUrl: p.sheetUrl !== undefined
        ? normalizeSafeSheetUrl(p.sheetUrl, { strict: true })
        : current.sheetUrl,
      useSheet: p.useSheet !== undefined ? Boolean(p.useSheet) : current.useSheet,
      useOnline: p.useOnline !== undefined ? Boolean(p.useOnline) : current.useOnline,
    };
    state.metadataSettings = next;
    sync.save();
    return next;
  }

  function setStatus(patch) {
    status = { ...status, ...patch };
    emit('gdrive:metadataProgress', { ...status });
  }

  function getStatus() {
    return { ...status };
  }

  function setManualMetadata(seriesId, patch = {}) {
    if (!isValidSeriesId(seriesId)) return { ok: false, error: 'invalid seriesId' };
    const id = seriesId.trim();
    const safePatch = stripUnsafeKeys(patch);
    const state = ensureStateMaps();
    const existing = Object.prototype.hasOwnProperty.call(state.metadata, id) ? state.metadata[id] : {};
    const entry = sanitizeMetadataEntry(
      {
        ...existing,
        ...safePatch,
        source: 'manual',
        manual: true,
        updatedAt: now(),
      },
      { now },
    );
    state.metadata[id] = entry;
    sync.save();
    emit('gdrive:viewChanged', {});
    return { ok: true, metadata: entry };
  }

  function deleteMetadata(seriesId) {
    if (!isValidSeriesId(seriesId)) return { ok: false, error: 'invalid seriesId' };
    const id = seriesId.trim();
    const state = ensureStateMaps();
    if (Object.prototype.hasOwnProperty.call(state.metadata, id)) {
      delete state.metadata[id];
      sync.save();
      emit('gdrive:viewChanged', {});
    }
    return { ok: true };
  }

  async function lookupOnline(title, signal) {
    try {
      const md = await searchMangaDex(title, { fetchImpl, signal });
      if (md) return md;
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
    }
    try {
      const al = await searchAniList(title, { fetchImpl, signal });
      if (al) return al;
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
    }
    return null;
  }

  async function lookupOnlineForSeries(series, sheetEntry, signal) {
    let online = await lookupOnline(series.title, signal);
    if (!online && sheetEntry?.title && cleanTitleForMatch(sheetEntry.title) !== cleanTitleForMatch(series.title)) {
      online = await lookupOnline(sheetEntry.title, signal);
    }
    return online;
  }

  async function fetchSingle(seriesId, opts = {}) {
    if (!isValidSeriesId(seriesId)) return { ok: false, error: 'invalid seriesId' };
    const id = seriesId.trim();
    const series = sync.findSeries(id);
    if (!series) return { ok: false, error: 'not found' };

    const settings = saveSettings(opts && typeof opts === 'object' ? opts : {});
    let sheetRows = [];
    let sheetError = null;
    if (settings.useSheet && settings.sheetUrl) {
      try {
        sheetRows = await fetchGoogleSheetRows({ sheetUrl: settings.sheetUrl, auth, fetchImpl });
      } catch (e) {
        sheetError = { code: (e && e.code) || 'SHEET_FETCH_FAILED', message: String((e && e.message) || e) };
      }
    }

    let sheetEntry = sheetRows.length ? matchSheetRow(series, sheetRows) : null;
    const onlineEntry = settings.useOnline ? await lookupOnlineForSeries(series, sheetEntry) : null;
    if (!sheetEntry && sheetRows.length && onlineEntry) {
      sheetEntry = matchSheetRow(series, sheetRows, [onlineEntry.title, ...(onlineEntry.altTitles || [])]);
    }
    const entry = mergeMetadataSources(sheetEntry, onlineEntry, { now });

    if (!entry) {
      return { ok: false, found: false, sheetError };
    }

    const sanitized = sanitizeMetadataEntry({ ...entry, manual: false, updatedAt: now() }, { now });
    const state = ensureStateMaps();
    state.metadata[id] = sanitized;
    sync.save();
    emit('gdrive:viewChanged', {});
    return { ok: true, found: true, metadata: sanitized, sheetError };
  }

  function fetchBatch(rawOpts = {}) {
    const safeOpts = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
    const {
      seriesIds = null,
      sheetUrl,
      useSheet,
      useOnline,
      overwriteExisting = false,
    } = safeOpts;
    if (running) return running;

    const settings = saveSettings({ sheetUrl, useSheet, useOnline });
    const state = ensureStateMaps();
    const idSet = Array.isArray(seriesIds) && seriesIds.length
      ? new Set(
          seriesIds
            .slice(0, MAX_BATCH_IDS)
            .filter((id) => isValidSeriesId(id))
            .map((id) => id.trim()),
        )
      : null;
    const all = sync.allSeries();
    const targets = (idSet ? all.filter((s) => s && isValidSeriesId(s.id) && idSet.has(s.id)) : all)
      .filter((s) => s && isValidSeriesId(s.id));

    controller = new AbortController();
    const { signal } = controller;

    setStatus({
      ...emptyStatus(),
      running: true,
      total: targets.length,
    });

    running = (async () => {
      let dirtyCount = 0;
      let usedOnlineBefore = false;
      try {
        let sheetRows = [];
        let sheetError = null;
        if (settings.useSheet && settings.sheetUrl) {
          try {
            sheetRows = await fetchGoogleSheetRows({ sheetUrl: settings.sheetUrl, auth, fetchImpl, signal });
          } catch (e) {
            if (e && e.name === 'AbortError') throw e;
            sheetError = { code: (e && e.code) || 'SHEET_FETCH_FAILED', message: String((e && e.message) || e) };
            setStatus({ sheetError });
          }
        }

        for (let i = 0; i < targets.length; i += 1) {
          if (signal.aborted) {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            throw err;
          }

          const s = targets[i];
          const existing = Object.prototype.hasOwnProperty.call(state.metadata, s.id)
            ? state.metadata[s.id]
            : null;

          // Manual edits are always preserved; existing entries skipped unless overwriteExisting
          if (existing && (existing.manual || !overwriteExisting)) {
            setStatus({
              processed: status.processed + 1,
              skipped: status.skipped + 1,
              currentTitle: s.title,
            });
            continue;
          }

          setStatus({ currentTitle: s.title });

          let sheetEntry = sheetRows.length ? matchSheetRow(s, sheetRows) : null;
          let onlineEntry = null;
          if (settings.useOnline) {
            if (usedOnlineBefore) {
              await sleep(ONLINE_DELAY_MS, signal);
            }
            usedOnlineBefore = true;
            onlineEntry = await lookupOnlineForSeries(s, sheetEntry, signal);
          }
          if (!sheetEntry && sheetRows.length && onlineEntry) {
            sheetEntry = matchSheetRow(s, sheetRows, [onlineEntry.title, ...(onlineEntry.altTitles || [])]);
          }

          const matched = mergeMetadataSources(sheetEntry, onlineEntry, { now });

          if (matched) {
            state.metadata[s.id] = sanitizeMetadataEntry({ ...matched, manual: false, updatedAt: now() }, { now });
            dirtyCount += 1;
            if (matched.source === 'sheet') {
              setStatus({
                processed: status.processed + 1,
                matchedSheet: status.matchedSheet + 1,
              });
            } else {
              setStatus({
                processed: status.processed + 1,
                matchedOnline: status.matchedOnline + 1,
              });
            }
            if (dirtyCount % SAVE_EVERY_N_MATCHES === 0) {
              sync.save();
              emit('gdrive:viewChanged', {});
            }
          } else {
            setStatus({
              processed: status.processed + 1,
              failed: status.failed + 1,
            });
          }
        }

        if (dirtyCount > 0) sync.save();
        const finalSummary = {
          ...status,
          running: false,
          currentTitle: '',
        };
        setStatus(finalSummary);
        emit('gdrive:viewChanged', {});
        return { ok: true, ...finalSummary };
      } catch (e) {
        if (dirtyCount > 0) sync.save();
        const cancelled = (e && e.name === 'AbortError') || signal.aborted;
        const finalSummary = {
          ...status,
          running: false,
          currentTitle: '',
          error: cancelled ? null : String((e && e.message) || e),
        };
        setStatus(finalSummary);
        emit('gdrive:viewChanged', {});
        return cancelled
          ? { ok: false, cancelled: true, ...finalSummary }
          : { ok: false, ...finalSummary };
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

  return {
    getSettings,
    saveSettings,
    getStatus,
    setManualMetadata,
    deleteMetadata,
    fetchSingle,
    fetchBatch,
    cancel,
    isRunning: () => Boolean(running),
  };
}

module.exports = { createMetadataService, ONLINE_DELAY_MS, SAVE_EVERY_N_MATCHES };
