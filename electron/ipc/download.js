'use strict';

const fs = require('fs');
const path = require('path');
const { app, ipcMain } = require('electron');
const connectors = require('../lib/platform/connectors');
const cookieManager = require('../lib/platform/cookies/cookieManager');
const { globalBandwidthLimiter } = require('../lib/download/bandwidthLimiter');

const {
  removeHandlerSafe: guardRemoveHandlerSafe,
  removeListenersSafe: guardRemoveListenersSafe,
  sendToSenderSafe,
  ensureSafeDirSync,
} = require('./ipcGuards');

const removeHandlerSafe = (channel) => guardRemoveHandlerSafe(ipcMain, channel);
const removeListenersSafe = (channel) => guardRemoveListenersSafe(ipcMain, channel);

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SITE_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const HOSTNAME_RE = /^[a-zA-Z0-9.-]{1,253}$/;
const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const MAX_PATH_LENGTH = 4096;
const MAX_URL_LENGTH = 4096;
const MAX_COVERS = 500;
const MAX_LATEST_SITES = 100;
const MAX_CONCURRENT_CONTROLLERS = 32;
const ALLOWED_COVER_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'bmp']);

function hasControlChars(raw) {
  return typeof raw === 'string' && CONTROL_CHAR_RE.test(raw);
}

function isSafeAbsPath(raw) {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_PATH_LENGTH) return false;
  return path.isAbsolute(trimmed);
}

function isSymlinkOnDisk(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function isValidSiteId(raw) {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed || FORBIDDEN_KEYS.has(trimmed)) return false;
  return SITE_ID_RE.test(trimmed);
}

function sanitizeDeepPlainObject(val, depth = 0) {
  if (depth > 12 || val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) {
    return val.map((item) => sanitizeDeepPlainObject(item, depth + 1));
  }
  const clean = {};
  for (const key of Object.keys(val)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    clean[key] = sanitizeDeepPlainObject(val[key], depth + 1);
  }
  return clean;
}

function parseIpv4Octets(hostname) {
  const parts = hostname.split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    octets.push(n);
  }
  return octets;
}

function isBlockedIpv4Octets(octets) {
  if (!octets) return false;
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

function isBlockedHost(hostname) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === 'metadata.google.internal' || host === 'metadata.goog') return true;

  const v4 = parseIpv4Octets(host);
  if (v4) return isBlockedIpv4Octets(v4);

  if (host === '::1' || host === '::' || host === '0:0:0:0:0:0:0:1' || host === '0:0:0:0:0:0:0:0') {
    return true;
  }
  if (/^f[cd][0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)) {
    return true;
  }
  if (host.startsWith('::ffff:')) {
    const tail = host.slice('::ffff:'.length);
    const mappedV4 = parseIpv4Octets(tail);
    if (mappedV4) return isBlockedIpv4Octets(mappedV4);
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(tail);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      return isBlockedIpv4Octets([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
    }
    return true;
  }
  return false;
}

function isSafePublicHttpUrl(raw) {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  if (isBlockedHost(parsed.hostname)) return false;
  return true;
}

function isSafeDomainOrUrl(raw) {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) return false;
  if (SCHEME_PREFIX_RE.test(trimmed)) {
    return isSafePublicHttpUrl(trimmed);
  }
  const hostOnly = trimmed.split('/')[0].split(':')[0];
  if (!HOSTNAME_RE.test(hostOnly)) return false;
  return !isBlockedHost(hostOnly);
}

function sanitizeFilenameSegment(raw, fallback = 'item', maxLen = 64) {
  const cleaned = String(raw || '')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/^_+|_+$/g, '');
  return (cleaned || fallback).slice(0, maxLen);
}

function registerDownloadIpc(ipc_context) {
  removeListenersSafe('manga:abortDownload');
  ipcMain.on('manga:abortDownload', () => {
    ipc_context.setAbortRequested(true);
  });

  removeHandlerSafe('download:getBandwidthLimit');
  ipcMain.handle('download:getBandwidthLimit', () => {
    return { ok: true, limitKBps: globalBandwidthLimiter.getLimitKBps() };
  });

  removeHandlerSafe('download:setBandwidthLimit');
  ipcMain.handle('download:setBandwidthLimit', (_event, payload = {}) => {
    const safePayload = payload && typeof payload === 'object' ? payload : {};
    const applied = globalBandwidthLimiter.setLimitKBps(safePayload.limitKBps);
    try {
      if (typeof ipc_context.readSettings === 'function' && typeof ipc_context.writeSettings === 'function') {
        const current = ipc_context.readSettings() || {};
        ipc_context.writeSettings({ ...current, downloadSpeedLimitKBps: applied });
      }
    } catch {
      /* ignore settings write errors */
    }
    return { ok: true, limitKBps: applied };
  });

  const activeConnectorTestControllers = new Map();

  removeHandlerSafe('app:listConnectors');
  ipcMain.handle('app:listConnectors', () => connectors.listConnectors());

  removeHandlerSafe('app:testConnector');
  ipcMain.handle('app:testConnector', async (event, payload = {}) => {
    const safePayload = payload && typeof payload === 'object' ? payload : {};
    const { siteId: rawSiteId, activeDomain } = safePayload;
    if (!isValidSiteId(rawSiteId)) return { ok: false, error: 'siteId invalid', steps: {} };
    if (activeDomain !== undefined && activeDomain !== null && activeDomain !== '' && !isSafeDomainOrUrl(activeDomain)) {
      return { ok: false, error: 'activeDomain invalid', steps: {} };
    }
    const siteId = rawSiteId.trim();
    const cleanDomain = typeof activeDomain === 'string' && activeDomain.trim() ? activeDomain.trim() : activeDomain;

    const prevController = activeConnectorTestControllers.get(siteId);
    if (prevController) {
      try {
        prevController.abort();
      } catch {
        /* ignore */
      }
      activeConnectorTestControllers.delete(siteId);
    } else if (activeConnectorTestControllers.size >= MAX_CONCURRENT_CONTROLLERS) {
      return { ok: false, error: 'too many concurrent connector tests', steps: {} };
    }
    const controller = new AbortController();
    activeConnectorTestControllers.set(siteId, controller);
    try {
      return await connectors.testConnector(
        siteId,
        cleanDomain,
        (step, status, durationMs) => {
          if (!controller.signal.aborted) {
            sendToSenderSafe(event?.sender, 'app:testConnectorProgress', { siteId, step, status, durationMs });
          }
        },
        controller.signal,
      );
    } finally {
      if (activeConnectorTestControllers.get(siteId) === controller) {
        activeConnectorTestControllers.delete(siteId);
      }
    }
  });

  removeHandlerSafe('app:cancelTestConnector');
  ipcMain.handle('app:cancelTestConnector', async (_event, payload) => {
    const rawTarget = payload && payload.siteId;
    if (rawTarget !== undefined && rawTarget !== null && rawTarget !== '') {
      if (!isValidSiteId(rawTarget)) {
        return { ok: false, error: 'Invalid siteId' };
      }
      const targetSiteId = rawTarget.trim();
      const controller = activeConnectorTestControllers.get(targetSiteId);
      if (controller) {
        try {
          controller.abort();
        } catch {
          /* ignore */
        }
        activeConnectorTestControllers.delete(targetSiteId);
      }
    } else {
      for (const [, controller] of activeConnectorTestControllers) {
        try {
          controller.abort();
        } catch {
          /* ignore */
        }
      }
      activeConnectorTestControllers.clear();
    }
    return { ok: true };
  });

  removeHandlerSafe('app:detectSiteFromUrl');
  ipcMain.handle('app:detectSiteFromUrl', (_event, url) => {
    if (hasControlChars(url)) return null;
    return connectors.detectSiteIdFromUrl(String(url || '').trim());
  });

  removeHandlerSafe('manga:load');
  ipcMain.handle('manga:load', async (_event, payload) => {
    const { site, url, mangadexLanguage, comickLanguage, mangaballLanguage } =
      payload && typeof payload === 'object' ? payload : {};
    if (site !== undefined && site !== null && site !== '' && !isValidSiteId(site)) {
      return { ok: false, error: 'Site không hợp lệ.' };
    }
    if (!isSafePublicHttpUrl(url)) {
      return { ok: false, error: 'URL không hợp lệ.' };
    }
    const trimmed = url.trim();
    const cleanSite = typeof site === 'string' && site.trim() ? site.trim() : undefined;

    // Get cookie for the site if it requires cookie
    const siteId = cleanSite || connectors.detectSiteIdFromUrl(trimmed);
    let cookie = '';
    if (siteId) {
      const connector = connectors.get(siteId);
      if (connector?.requiresCookie) {
        cookie = cookieManager.getEffectiveCookie(siteId);
      }
    }

    return connectors.load(cleanSite, trimmed, {
      mangadexLanguage,
      comickLanguage,
      mangaballLanguage,
      cookie,
      sendLog: ipc_context.sendLog,
    });
  });

  let activeLatestUpdatesController = null;

  removeHandlerSafe('manga:fetchLatestUpdates');
  ipcMain.handle('manga:fetchLatestUpdates', async (_event, payload) => {
    const rawIds = payload && payload.siteIds;
    const siteIds = Array.isArray(rawIds)
      ? rawIds.filter((x) => isValidSiteId(x)).map((x) => x.trim()).slice(0, MAX_LATEST_SITES)
      : [];
    const page = connectors.clampLatestUpdatesListingPage(
      payload && payload.page,
    );
    const rawSearch = typeof payload?.latestUpdatesSearch === 'string' ? payload.latestUpdatesSearch : '';
    const latestUpdatesSearch = rawSearch.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 256);

    if (activeLatestUpdatesController) {
      try {
        activeLatestUpdatesController.abort();
      } catch {
        /* ignore */
      }
      activeLatestUpdatesController = null;
    }
    const controller = new AbortController();
    activeLatestUpdatesController = controller;
    let onAbort;
    const abortPromise = new Promise((resolve) => {
      onAbort = () => resolve({ ok: false, aborted: true, results: [] });
      controller.signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const fetchPromise = connectors.fetchLatestUpdates(siteIds, {
        page,
        latestUpdatesSearch,
        searchLimit: payload?.searchLimit,
        mangadexLanguage: payload?.mangadexLanguage,
        minotruyenListingCategory: payload?.minotruyenListingCategory,
        comickLanguage: payload?.comickLanguage,
        mangaballLanguage: payload?.mangaballLanguage,
        signal: controller.signal,
        getCookieForSite: (sid) => cookieManager.getEffectiveCookie(sid),
      });
      fetchPromise.catch(() => {});
      return await Promise.race([fetchPromise, abortPromise]);
    } catch (e) {
      if (controller.signal.aborted || e?.name === 'AbortError') {
        return { ok: false, aborted: true, results: [] };
      }
      throw e;
    } finally {
      controller.signal.removeEventListener('abort', onAbort);
      if (activeLatestUpdatesController === controller) {
        activeLatestUpdatesController = null;
      }
    }
  });

  removeHandlerSafe('manga:cancelLatestUpdates');
  ipcMain.handle('manga:cancelLatestUpdates', async () => {
    if (activeLatestUpdatesController) {
      try {
        activeLatestUpdatesController.abort();
      } catch {
        /* ignore */
      }
      activeLatestUpdatesController = null;
    }
    return { ok: true };
  });

  removeHandlerSafe('manga:fetchComicvnMoiNhat');
  ipcMain.handle('manga:fetchComicvnMoiNhat', async (event, payload) => {
    const comicvn = require('../lib/platform/connectors/comicvn');
    const maxPages = payload && payload.maxPages;
    try {
      return await comicvn.fetchMoiNhatListing({
        maxPages,
        onProgress: (p) => {
          sendToSenderSafe(event?.sender, 'manga:comicvnMoiNhatProgress', p);
        },
      });
    } catch (e) {
      return {
        ok: false,
        siteId: 'comicvn',
        pagesFetched: 0,
        totalPagesDetected: 1,
        items: [],
        error: String(e?.message || e),
      };
    }
  });

  const bulkScanSessionStore = require('../lib/download/bulkScanSessionStore');

  removeHandlerSafe('bulkScan:getSessions');
  ipcMain.handle('bulkScan:getSessions', () => {
    try {
      return { ok: true, sessions: bulkScanSessionStore.readAll(app.getPath('userData')) };
    } catch (e) {
      return { ok: false, sessions: {}, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('bulkScan:saveSession');
  ipcMain.handle('bulkScan:saveSession', (_event, payload) => {
    try {
      const safePayload = payload && typeof payload === 'object' ? payload : {};
      if (!isValidSiteId(safePayload.siteId)) {
        return { ok: false, error: 'Invalid siteId' };
      }
      const cleanSession =
        safePayload.session && typeof safePayload.session === 'object' && !Array.isArray(safePayload.session)
          ? sanitizeDeepPlainObject(safePayload.session)
          : {};
      return bulkScanSessionStore.saveSession(
        app.getPath('userData'),
        safePayload.siteId.trim(),
        cleanSession,
      );
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  const activeBulkScanControllers = new Map();

  removeHandlerSafe('manga:fetchBulkScan');
  ipcMain.handle('manga:fetchBulkScan', async (event, payload) => {
    const safePayload = payload && typeof payload === 'object' ? payload : {};
    if (!isValidSiteId(safePayload.siteId)) {
      return {
        ok: false,
        siteId: '',
        pagesFetched: 0,
        totalPagesDetected: 1,
        items: [],
        error: 'siteId invalid',
      };
    }
    const siteId = safePayload.siteId.trim();
    const maxPages = safePayload.maxPages;
    const prevController = activeBulkScanControllers.get(siteId);
    if (prevController) {
      try {
        prevController.abort();
      } catch {
        /* ignore */
      }
      activeBulkScanControllers.delete(siteId);
    } else if (activeBulkScanControllers.size >= MAX_CONCURRENT_CONTROLLERS) {
      return {
        ok: false,
        siteId,
        pagesFetched: 0,
        totalPagesDetected: 1,
        items: [],
        error: 'Too many active bulk scans',
      };
    }
    const controller = new AbortController();
    activeBulkScanControllers.set(siteId, controller);
    let latestPartial = {
      pagesFetched: 0,
      totalPagesDetected: 1,
      items: [],
    };
    const buildAbortedSnapshot = () => ({
      ok: false,
      aborted: true,
      siteId,
      pagesFetched: latestPartial.pagesFetched || 0,
      totalPagesDetected: latestPartial.totalPagesDetected || 1,
      items: Array.isArray(latestPartial.items) ? latestPartial.items : [],
    });
    let onAbort;
    let abortGraceTimer = null;
    const abortPromise = new Promise((resolve) => {
      onAbort = () => {
        // Allow active connector loop a brief moment to return cleanly; fall back to last completed page snapshot.
        abortGraceTimer = setTimeout(() => {
          resolve(buildAbortedSnapshot());
        }, 350);
        if (typeof abortGraceTimer.unref === 'function') abortGraceTimer.unref();
      };
      controller.signal.addEventListener('abort', onAbort, { once: true });
    });
    const connector = connectors.get(siteId);
    const cookie = connector?.requiresCookie ? cookieManager.getEffectiveCookie(siteId) : undefined;
    try {
      const scanPromise = connectors.fetchBulkScan(siteId, {
        maxPages,
        ...(cookie !== undefined ? { cookie } : {}),
        ...(safePayload.mangadexLanguage ? { mangadexLanguage: safePayload.mangadexLanguage } : {}),
        ...(safePayload.comickLanguage ? { comickLanguage: safePayload.comickLanguage } : {}),
        ...(safePayload.mangaballLanguage ? { mangaballLanguage: safePayload.mangaballLanguage } : {}),
        ...(safePayload.minotruyenListingCategory
          ? { minotruyenListingCategory: safePayload.minotruyenListingCategory }
          : {}),
        signal: controller.signal,
        onPartialUpdate: (snapshot) => {
          if (snapshot && Array.isArray(snapshot.items)) {
            latestPartial = {
              pagesFetched: Number(snapshot.pagesFetched) || 0,
              totalPagesDetected: Number(snapshot.totalPagesDetected) || 1,
              items: snapshot.items,
            };
          }
        },
        onProgress: (p) => {
          if (controller.signal.aborted) return;
          sendToSenderSafe(event?.sender, 'manga:bulkScanProgress', { siteId, ...p });
        },
      });
      scanPromise.catch(() => {});
      return await Promise.race([scanPromise, abortPromise]);
    } catch (e) {
      if (controller.signal.aborted || e?.name === 'AbortError') {
        return buildAbortedSnapshot();
      }
      return {
        ok: false,
        siteId,
        pagesFetched: 0,
        totalPagesDetected: 1,
        items: [],
        error: String(e?.message || e),
      };
    } finally {
      if (abortGraceTimer) clearTimeout(abortGraceTimer);
      controller.signal.removeEventListener('abort', onAbort);
      if (activeBulkScanControllers.get(siteId) === controller) {
        activeBulkScanControllers.delete(siteId);
      }
    }
  });

  removeHandlerSafe('manga:cancelBulkScan');
  ipcMain.handle('manga:cancelBulkScan', async (_event, payload) => {
    const rawTarget = payload?.siteId;
    if (rawTarget !== undefined && rawTarget !== null && String(rawTarget).trim() !== '') {
      if (!isValidSiteId(rawTarget)) {
        return { ok: false, error: 'Invalid siteId' };
      }
      const targetSiteId = rawTarget.trim();
      const controller = activeBulkScanControllers.get(targetSiteId);
      if (controller) {
        try {
          controller.abort();
        } catch {
          /* ignore */
        }
        activeBulkScanControllers.delete(targetSiteId);
      }
    } else {
      for (const [, controller] of activeBulkScanControllers) {
        try {
          controller.abort();
        } catch {
          /* ignore */
        }
      }
      activeBulkScanControllers.clear();
    }
    return { ok: true };
  });

  removeHandlerSafe('manga:fetchMangadexCovers');
  ipcMain.handle('manga:fetchMangadexCovers', async (_event, payload) => {
    const { fetchCovers } = require('../lib/platform/connectors/services/mangadexService');
    const { urlOrId } = payload && typeof payload === 'object' ? payload : {};
    if (hasControlChars(urlOrId)) {
      return { ok: false, error: 'URL hoặc ID truyện không hợp lệ.' };
    }
    const input = String(urlOrId || '').trim();
    if (!input) {
      return { ok: false, error: 'URL hoặc ID truyện trống.' };
    }
    if (SCHEME_PREFIX_RE.test(input) && !isSafePublicHttpUrl(input)) {
      return { ok: false, error: 'URL không hợp lệ.' };
    }
    try {
      return await fetchCovers(input);
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('manga:downloadMangadexCovers');
  ipcMain.handle('manga:downloadMangadexCovers', async (_event, payload) => {
    const { downloadImageWithRetry } = require('../lib/download/connector/connectorDownloadUtils');
    const { resolveMangaDir } = require('../lib/download/connector/connectorPathUtils');

    const { covers, directory, mangaTitle } = payload && typeof payload === 'object' ? payload : {};

    if (!Array.isArray(covers) || covers.length === 0) {
      return { ok: false, error: 'No covers to download' };
    }
    if (covers.length > MAX_COVERS) {
      return { ok: false, error: 'Too many covers requested' };
    }
    if (!isSafeAbsPath(directory)) {
      return { ok: false, error: 'Invalid directory' };
    }
    const cleanDir = directory.trim();
    try {
      const dirStat = fs.lstatSync(cleanDir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        return { ok: false, error: 'Invalid directory' };
      }
    } catch {
      return { ok: false, error: 'Invalid directory' };
    }
    if (hasControlChars(mangaTitle)) {
      return { ok: false, error: 'Invalid manga title' };
    }

    // Create manga directory and _covers subfolder
    const mangaDir = resolveMangaDir(cleanDir, mangaTitle);
    const coversDir = path.join(mangaDir, '_covers');
    const resolvedCoversDir = path.resolve(coversDir);
    if (isSymlinkOnDisk(mangaDir) || isSymlinkOnDisk(resolvedCoversDir)) {
      return { ok: false, error: 'Cover output path cannot be a symlink' };
    }

    try {
      ensureSafeDirSync(mangaDir, 'Cover output path cannot be a symlink or file');
      ensureSafeDirSync(resolvedCoversDir, 'Cover output path cannot be a symlink or file');
    } catch (err) {
      return { ok: false, error: `Failed to create folders: ${String(err?.message || err)}` };
    }

    const results = [];
    const sanitizedTitle = String(mangaTitle || 'manga')
      .replace(/[<>:"/\\|?*]/g, '_')
      .replace(/^[.\s]+|[.\s]+$/g, '') || 'manga';

    for (const cover of covers) {
      try {
        if (!cover || typeof cover !== 'object' || !isSafePublicHttpUrl(cover.urlOriginal)) {
          throw new Error('Invalid cover payload');
        }
        const safeId = sanitizeFilenameSegment(cover.id, 'unknown', 8);
        const volumeStr = cover.volume
          ? `vol_${sanitizeFilenameSegment(String(cover.volume).padStart(3, '0'), '000', 24)}`
          : `cover_${safeId}`;

        const rawExt = path.extname(String(cover.fileName || '')).replace(/^\./, '').toLowerCase();
        const ext = ALLOWED_COVER_EXTS.has(rawExt) ? rawExt : 'jpg';
        const filename = `${sanitizedTitle}_${volumeStr}.${ext}`;
        const filePath = path.resolve(resolvedCoversDir, filename);
        const coverRel = path.relative(resolvedCoversDir, filePath);
        if (!coverRel || coverRel === '..' || coverRel.startsWith(`..${path.sep}`) || path.isAbsolute(coverRel) || isSymlinkOnDisk(filePath)) {
          throw new Error('Invalid cover output path');
        }

        // Use the same download utility as chapter images
        const headers = {
          'Referer': 'https://mangadex.org/',
        };

        const result = await downloadImageWithRetry(cover.urlOriginal.trim(), filePath, headers, 3);

        if (!result.ok) {
          throw new Error(result.error || 'Download failed');
        }

        results.push({ id: cover.id, ok: true, filePath });
      } catch (err) {
        results.push({ id: cover?.id, ok: false, error: String(err?.message || err) });
      }
    }

    const successCount = results.filter(r => r.ok).length;
    const errorCount = results.filter(r => !r.ok).length;

    return {
      ok: true,
      successCount,
      errorCount,
      results,
      coversFolder: coversDir,
    };
  });

  removeHandlerSafe('manga:downloadChapter');
  ipcMain.handle(
    'manga:downloadChapter',
    async (_event, payload) => {
      if (!payload || typeof payload !== 'object') {
        return { ok: false, error: 'Invalid download payload.' };
      }
      const {
        site,
        mangaTitle,
        mangaUrl,
        chapterUrl,
        chapterTitle,
        baseSaveDir,
        numberOfThreads,
        coverUrl,
        streamRequestId,
        mangadexLanguage,
        comickLanguage,
        mangaballLanguage,
        prefetchChapterUrls,
        volume,
        mangadexVolumeFolderGrouping,
      } = payload;
      if (site !== undefined && site !== null && site !== '' && !isValidSiteId(site)) {
        return { ok: false, error: 'Invalid site identifier.' };
      }
      if (!isSafePublicHttpUrl(chapterUrl)) {
        return { ok: false, error: 'Invalid chapterUrl.' };
      }
      if (mangaUrl !== undefined && mangaUrl !== null && mangaUrl !== '' && !isSafePublicHttpUrl(mangaUrl)) {
        return { ok: false, error: 'Invalid mangaUrl.' };
      }
      if (coverUrl !== undefined && coverUrl !== null && coverUrl !== '' && !isSafePublicHttpUrl(coverUrl)) {
        return { ok: false, error: 'Invalid coverUrl.' };
      }
      if (baseSaveDir !== undefined && baseSaveDir !== null && baseSaveDir !== '') {
        if (!isSafeAbsPath(baseSaveDir) || isSymlinkOnDisk(baseSaveDir.trim())) {
          return { ok: false, error: 'Invalid baseSaveDir.' };
        }
      }
      if (hasControlChars(streamRequestId)) {
        return { ok: false, error: 'Invalid streamRequestId.' };
      }

      ipc_context.setAbortRequested(false);
      const onLog = (msg, level) => ipc_context.sendLog(msg, level);
      const onProgress = (prog) =>
        ipc_context.sendDownloadProgress({
          ...prog,
          speedBytesPerSec: globalBandwidthLimiter.getSpeedBytesPerSec(),
          speedLimitKBps: globalBandwidthLimiter.getLimitKBps(),
        });
      const n = Number(numberOfThreads);
      const threadsClamped = Math.max(1, Math.min(Number.isFinite(n) && n > 0 ? Math.floor(n) : 5, 5));
      const stream_id = typeof streamRequestId === 'string' && streamRequestId.trim() ? streamRequestId.trim() : '';
      const sender = _event?.sender;
      const onChapterTotal =
        stream_id && sender && typeof sender.send === 'function'
          ? (total) =>
            sendToSenderSafe(sender, 'manga:streamingChapterEvent', {
              streamRequestId: stream_id,
              type: 'total',
              total,
            })
          : undefined;
      const onPageDownloaded =
        stream_id && sender && typeof sender.send === 'function'
          ? (fileName, pageIndex, total) =>
            sendToSenderSafe(sender, 'manga:streamingChapterEvent', {
              streamRequestId: stream_id,
              type: 'page',
              fileName,
              pageIndex,
              total,
            })
          : undefined;
      return connectors.downloadChapter(typeof site === 'string' ? site.trim() : site, {
        mangaTitle,
        mangaUrl: typeof mangaUrl === 'string' ? mangaUrl.trim() : mangaUrl,
        chapterUrl: chapterUrl.trim(),
        chapterTitle,
        baseSaveDir: typeof baseSaveDir === 'string' ? baseSaveDir.trim() : baseSaveDir,
        numberOfThreads: threadsClamped,
        coverUrl: typeof coverUrl === 'string' ? coverUrl.trim() : coverUrl,
        chapterFolderFormat: ipc_context.getChapterFolderSettings(),
        mangadexLanguage,
        comickLanguage,
        mangaballLanguage,
        volume,
        mangadexVolumeFolderGrouping,
        onLog,
        onProgress,
        shouldAbort: () => ipc_context.isAbortRequested(),
        prefetchChapterUrls: Array.isArray(prefetchChapterUrls)
          ? prefetchChapterUrls.filter((u) => isSafePublicHttpUrl(u)).map((u) => u.trim()).slice(0, 8)
          : [],
        ...(onChapterTotal ? { onChapterTotal } : {}),
        ...(onPageDownloaded ? { onPageDownloaded } : {}),
      });
    }
  );
}

module.exports = { registerDownloadIpc };
