'use strict';

/**
 * Google Drive manga library IPC.
 * Secrets (client secret, OAuth tokens) never leave the main process.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { ipcMain, app, dialog, shell, safeStorage } = require('electron');

const { createCredentialStore } = require('../lib/gdrive/gdriveCredentialStore');
const { GDriveAuth } = require('../lib/gdrive/gdriveAuth');
const { createDriveApi } = require('../lib/gdrive/gdriveApi');
const { createIndexStore } = require('../lib/gdrive/gdriveIndexStore');
const { createSyncService } = require('../lib/gdrive/gdriveSyncService');
const { createReadCache, isPathInsideDir } = require('../lib/gdrive/gdriveReadCache');
const { createDownloadQueue, safeFileName } = require('../lib/gdrive/gdriveDownloadQueue');
const { exportPack, importPack, ID_RE } = require('../lib/gdrive/gdriveCatalogPack');
const { coverFilePathToUrl } = require('../lib/gdrive/gdriveCoverProtocol');
const { createMetadataService } = require('../lib/gdrive/gdriveMetadataService');
const { ensureSafeDirSync } = require('./ipcGuards');

const COVER_MAX_WIDTH = 320;
const COVER_CONCURRENCY = 4;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_PATH_LENGTH = 4096;
const MAX_CREDENTIAL_LENGTH = 2048;
const MAX_URL_LENGTH = 4096;
const MAX_ADD_SOURCES = 200;
const MAX_SOURCE_IDS = 1000;
const MAX_DOWNLOAD_FILE_IDS = 10000;
const MAX_IMPORT_COVERS = 5000;
const MAX_COVER_BYTES = 10 * 1024 * 1024;
const DARWIN_SYSTEM_SYMLINK_PARENTS = new Set(['/var', '/tmp', '/etc']);

function hasControlChars(raw) {
  return typeof raw === 'string' && CONTROL_CHAR_RE.test(raw);
}

function isChildPathInside(parentDir, targetPath) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(targetPath));
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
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

function hasUnsafeParentDir(targetPath) {
  let cur = path.dirname(path.resolve(targetPath));
  while (true) {
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    if (process.platform === 'darwin' && DARWIN_SYSTEM_SYMLINK_PARENTS.has(cur)) {
      cur = parent;
      continue;
    }
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return true;
    } catch (err) {
      if (err && err.code !== 'ENOENT') return true;
    }
    cur = parent;
  }
}

function isSafeRegularOrMissingTarget(targetPath) {
  return !isSymlinkOnDisk(targetPath) && !hasUnsafeParentDir(targetPath);
}

function writeBufferAtomicSync(targetPath, buffer) {
  if (!isSafeRegularOrMissingTarget(targetPath)) {
    throw new Error('invalid_catalog_path');
  }
  ensureSafeDirSync(path.dirname(targetPath), 'invalid_catalog_path');
  const tmpPath = `${targetPath}.part-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, buffer, { flag: 'wx', mode: 0o600 });
    if (!isSafeRegularOrMissingTarget(targetPath)) {
      throw new Error('invalid_catalog_path');
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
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

function isSafeExternalAuthUrl(raw) {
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
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === '169.254.169.254' || host === 'metadata.google.internal') return false;
  return true;
}

const {
  resolveLiveWindow,
  sendToWindowSafe,
  showOpenDialogSafe: guardShowOpenDialogSafe,
  showSaveDialogSafe: guardShowSaveDialogSafe,
} = require('./ipcGuards');

const showOpenDialogSafe = (win, opts) => guardShowOpenDialogSafe(dialog, win, opts);
const showSaveDialogSafe = (win, opts) => guardShowSaveDialogSafe(dialog, win, opts);

function registerGDriveIpc(ipc_context) {
  let svc = null;
  let lastImportPath = null;
  let exportController = null;
  let exportInProgress = false;

  const send = (channel, payload) => {
    sendToWindowSafe(ipc_context.getMainWindow, channel, payload);
  };

  function services() {
    if (svc) return svc;
    const baseDir = path.join(app.getPath('userData'), 'gdrive');
    const credentials = createCredentialStore({ filePath: path.join(baseDir, 'credentials.bin'), safeStorage });
    const auth = new GDriveAuth({
      store: credentials,
      openExternal: (url) => {
        if (!isSafeExternalAuthUrl(url)) {
          throw new Error('Unsafe external auth URL');
        }
        return shell.openExternal(url.trim());
      },
    });
    const api = createDriveApi({ auth });
    const sync = createSyncService({ api, store: createIndexStore({ dir: baseDir }), emit: send });
    const metadata = createMetadataService({ sync, auth, emit: send });
    const download = (fileId, dest, opts) => api.downloadToFile(fileId, dest, opts);
    const readCache = createReadCache({ dir: path.join(baseDir, 'read-cache'), download });
    const queue = createDownloadQueue({
      download,
      concurrency: 2,
      emit: send,
      onDenied: (seriesId) => sync.setAccess(seriesId, 'denied'),
    });
    app.on('before-quit', () => {
      try {
        sync.flush();
      } catch {
        /* ignore */
      }
    });
    svc = {
      baseDir,
      coversDir: path.join(baseDir, 'covers'),
      auth,
      api,
      sync,
      metadata,
      readCache,
      queue,
      coverInflight: new Map(),
      coverFailed: new Set(),
      coverActive: 0,
      coverWaiters: [],
    };
    return svc;
  }

  const isConnected = () => services().auth.status().connected;
  const toCoverUrl = (p) => (p ? coverFilePathToUrl(services().coversDir, p) : null);
  const markSeen = (seriesId) => {
    if (services().sync.markSeriesSeen(seriesId)) send('gdrive:viewChanged', {});
  };
  const errorResult = (e) => ({ ok: false, error: String((e && e.message) || e), code: (e && e.code) || null });

  // ---------- covers ----------
  function catalogCoverPath(catalogId, seriesId) {
    return path.join(services().coversDir, `catalog-${catalogId}`, `${seriesId}.jpg`);
  }
  function driveCoverPath(coverFileId) {
    return path.join(services().coversDir, 'drive', `${coverFileId}.jpg`);
  }

  function existingCoverPath(series) {
    if (series.coverFileId && ID_RE.test(series.coverFileId)) {
      const p = driveCoverPath(series.coverFileId);
      if (isSafeRegularOrMissingTarget(p) && fs.existsSync(p)) return p;
    }
    if (series.catalogId && ID_RE.test(series.catalogId) && series.id && ID_RE.test(series.id)) {
      const p = catalogCoverPath(series.catalogId, series.id);
      if (isSafeRegularOrMissingTarget(p) && fs.existsSync(p)) return p;
    }
    return null;
  }

  async function withCoverSlot(fn) {
    const s = services();
    if (s.coverActive >= COVER_CONCURRENCY) await new Promise((r) => s.coverWaiters.push(r));
    s.coverActive += 1;
    try {
      return await fn();
    } finally {
      s.coverActive -= 1;
      const next = s.coverWaiters.shift();
      if (next) next();
    }
  }

  function makeAbortError() {
    const err = new Error('The operation was aborted');
    err.name = 'AbortError';
    return err;
  }

  async function fetchDriveCover(coverFileId, { signal } = {}) {
    if (signal && signal.aborted) throw makeAbortError();
    const s = services();
    const dest = driveCoverPath(coverFileId);
    if (!isSafeRegularOrMissingTarget(dest)) throw new Error('Unsafe cover path');
    if (fs.existsSync(dest)) return dest;
    const runOrJoin = () => {
      if (s.coverInflight.has(coverFileId)) return s.coverInflight.get(coverFileId);
      const job = withCoverSlot(async () => {
        ensureSafeDirSync(path.dirname(dest), 'Unsafe cover dir');
        const rand = crypto.randomBytes(6).toString('hex');
        const tmp = path.join(s.coversDir, 'drive', `${coverFileId}.${rand}.download`);
        const tmpOut = `${dest}.tmp-${process.pid}-${Date.now()}-${rand}`;
        await s.api.downloadToFile(coverFileId, tmp, { signal });
        try {
          const sharp = require('sharp');
          await sharp(tmp).resize({ width: COVER_MAX_WIDTH, withoutEnlargement: true }).jpeg({ quality: 82 }).toFile(tmpOut);
          if (!isSafeRegularOrMissingTarget(dest)) {
            throw new Error('Unsafe cover path');
          }
          fs.renameSync(tmpOut, dest);
        } finally {
          fs.rmSync(tmp, { force: true });
          fs.rmSync(tmpOut, { force: true });
        }
        return dest;
      }).finally(() => s.coverInflight.delete(coverFileId));
      s.coverInflight.set(coverFileId, job);
      return job;
    };
    if (!signal) return runOrJoin();
    let onAbort;
    const abortPromise = new Promise((_, reject) => {
      onAbort = () => reject(makeAbortError());
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    return Promise.race([runOrJoin(), abortPromise]).finally(() => {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    });
  }

  function enrichView(view) {
    const status = services().auth.status();
    return {
      ...view,
      series: view.series.map((s) => ({ ...s, coverPath: toCoverUrl(existingCoverPath(s)) })),
      account: { connected: status.connected, hasCredentials: status.hasCredentials, email: status.email },
    };
  }

  function findVolume(fileId) {
    for (const s of services().sync.allSeries()) {
      const v = s.volumes.find((x) => x.fileId === fileId);
      if (v) return { series: s, volume: v };
    }
    return null;
  }

  // ---------- handlers ----------
  const handle = (channel, fn) => {
    try {
      ipcMain.removeHandler(channel);
    } catch {
      /* ignore */
    }
    ipcMain.handle(channel, async (_event, payload = {}) => {
      try {
        const safePayload = payload && typeof payload === 'object' ? payload : {};
        return await fn(safePayload);
      } catch (e) {
        return errorResult(e);
      }
    });
  };

  handle('gdrive:getStatus', () => {
    const s = services();
    const st = s.auth.status();
    return {
      ok: true,
      hasCredentials: st.hasCredentials,
      connected: st.connected,
      email: st.email,
      clientId: st.clientId,
      syncRunning: s.sync.isRunning(),
      readCache: s.readCache.usage(),
      readCacheDir: s.readCache.dir,
    };
  });

  handle('gdrive:saveCredentials', ({ clientId, clientSecret }) => {
    if (hasControlChars(clientId) || hasControlChars(clientSecret)) {
      return { ok: false, error: 'invalid_credentials' };
    }
    const id = String(clientId || '').trim();
    const secret = String(clientSecret || '').trim();
    if (!id || !secret) return { ok: false, error: 'missing' };
    if (id.length > MAX_CREDENTIAL_LENGTH || secret.length > MAX_CREDENTIAL_LENGTH) {
      return { ok: false, error: 'credentials_too_long' };
    }
    services().auth.saveCredentials(id, secret);
    return { ok: true };
  });

  handle('gdrive:connect', async () => {
    const res = await services().auth.authorize();
    send('gdrive:viewChanged', {});
    return res;
  });

  handle('gdrive:cancelConnect', () => {
    services().auth.cancelAuthorization();
    return { ok: true };
  });

  handle('gdrive:disconnect', ({ forgetCredentials = false }) => {
    services().auth.disconnect({ keepCredentials: !forgetCredentials });
    send('gdrive:viewChanged', {});
    return { ok: true };
  });

  handle('gdrive:getView', () => ({ ok: true, ...enrichView(services().sync.buildView()) }));

  handle('gdrive:addSource', async ({ type, input, label }) => {
    const svc = services().sync;
    const res = svc.addSource({ type, input, label });
    if (!res.ok) return res;
    if (res.source.type === 'root' && isConnected()) {
      let check = null;
      try {
        check = await svc.verifyRootSource(res.source.id);
      } catch (e) {
        if (e && (e.code === 'GDRIVE_INSUFFICIENT_SCOPE' || e.code === 'GDRIVE_AUTH_FAILED')) {
          send('gdrive:viewChanged', {});
          return { ok: true, source: res.source, authErrorCode: e.code };
        }
        throw e;
      }
      send('gdrive:viewChanged', {});
      if (check && !check.ok) {
        return {
          ok: true,
          source: check.source || res.source,
          accessDenied: true,
          accessReason: check.reason || 'denied',
        };
      }
      svc.sync({ rerunIfRunning: true });
      return { ok: true, source: (check && check.source) || res.source };
    }
    send('gdrive:viewChanged', {});
    if (isConnected()) svc.sync({ rerunIfRunning: true });
    return res;
  });

  handle('gdrive:addSources', ({ items = [] }) => {
    if (!Array.isArray(items)) return { ok: false, error: 'invalid_items' };
    if (items.length > MAX_ADD_SOURCES) return { ok: false, error: 'too_many_sources' };
    const res = services().sync.addSources(items);
    if (res.ok && res.added.length > 0) {
      send('gdrive:viewChanged', {});
      if (isConnected()) services().sync.sync({ rerunIfRunning: true });
    }
    return res;
  });

  handle('gdrive:listFolders', async ({ folderId = 'sharedWithMe' }) => {
    if (hasControlChars(folderId)) {
      return { ok: false, error: 'invalid_folder_id' };
    }
    const cleanFolderId = String(folderId || 'sharedWithMe').trim();
    if (cleanFolderId !== 'sharedWithMe' && !ID_RE.test(cleanFolderId)) {
      return { ok: false, error: 'invalid_folder_id' };
    }
    if (!isConnected()) return { ok: false, code: 'GDRIVE_NOT_CONNECTED', error: 'not connected' };
    try {
      const folders = await services().api.listFolders(cleanFolderId);
      return { ok: true, folders };
    } catch (e) {
      if (e && e.code === 'GDRIVE_INSUFFICIENT_SCOPE') send('gdrive:viewChanged', {});
      return errorResult(e);
    }
  });

  handle('gdrive:removeSource', ({ id, purge = false }) => {
    const cleanId = String(id || '');
    const doPurge = Boolean(purge);
    const res = services().sync.removeSource(cleanId, { purge: doPurge });
    if (res.removedCatalogId && ID_RE.test(res.removedCatalogId)) {
      fs.rmSync(path.join(services().coversDir, `catalog-${res.removedCatalogId}`), { recursive: true, force: true });
    }
    if (doPurge && Array.isArray(res.orphanedCoverFileIds)) {
      for (const coverId of res.orphanedCoverFileIds) {
        if (coverId && ID_RE.test(coverId)) {
          fs.rmSync(driveCoverPath(coverId), { force: true });
        }
      }
    }
    send('gdrive:viewChanged', {});
    return { ok: true, purged: Boolean(res.purged), purgedSeriesCount: res.purgedSeriesCount || 0 };
  });

  handle('gdrive:sync', ({ full = false }) => {
    if (!isConnected()) return { ok: false, code: 'GDRIVE_NOT_CONNECTED', error: 'not connected' };
    return services().sync.sync({ full: Boolean(full) });
  });

  handle('gdrive:cancelSync', () => {
    services().sync.cancel();
    return { ok: true };
  });

  handle('gdrive:checkAccess', async ({ seriesId }) => {
    if (!isConnected()) return { ok: true, access: 'unknown' };
    try {
      const access = await services().sync.checkAccess(String(seriesId || ''));
      return { ok: true, access };
    } catch (e) {
      if (e && e.code === 'GDRIVE_INSUFFICIENT_SCOPE') send('gdrive:viewChanged', {});
      return errorResult(e);
    }
  });

  handle('gdrive:openVolume', async ({ fileId }) => {
    if (!isConnected()) return { ok: false, code: 'GDRIVE_NOT_CONNECTED' };
    const found = findVolume(String(fileId || ''));
    if (!found) return { ok: false, error: 'not found' };
    const { series, volume } = found;
    try {
      const localPath = await services().readCache.ensure(volume, {
        onProgress: (p) => send('gdrive:readProgress', { fileId: volume.fileId, progress: p }),
      });
      markSeen(series.id);
      send('gdrive:readProgress', { fileId: volume.fileId, progress: 1, done: true });
      return { ok: true, path: localPath };
    } catch (e) {
      send('gdrive:readProgress', { fileId: volume.fileId, done: true, error: String(e.message || e) });
      if (e && e.code === 'GDRIVE_DENIED') services().sync.setAccess(series.id, 'denied');
      else if (e && e.code === 'GDRIVE_INSUFFICIENT_SCOPE') send('gdrive:viewChanged', {});
      return errorResult(e);
    }
  });

  handle('gdrive:download', ({ seriesId, fileIds, saveDir }) => {
    if (!isConnected()) return { ok: false, code: 'GDRIVE_NOT_CONNECTED' };
    if (!isSafeAbsPath(saveDir) || isSymlinkOnDisk(saveDir.trim())) {
      return { ok: false, code: 'NO_SAVE_DIR', error: 'invalid save dir' };
    }
    const dir = saveDir.trim();
    if (hasControlChars(seriesId)) return { ok: false, error: 'invalid_series_id' };
    if (Array.isArray(fileIds) && fileIds.length > MAX_DOWNLOAD_FILE_IDS) {
      return { ok: false, error: 'too_many_files' };
    }
    const series = services().sync.findSeries(String(seriesId || ''));
    if (!series) return { ok: false, error: 'not found' };
    const wanted = Array.isArray(fileIds) && fileIds.length ? new Set(fileIds) : null;
    const seriesDir = path.resolve(dir, safeFileName(series.title));
    if (!isPathInsideDir(path.resolve(dir), seriesDir)) {
      return { ok: false, error: 'invalid_series_dir' };
    }
    // Same file name in two containers must not collide on disk.
    const used = new Map();
    const destFor = (v) => {
      const base = safeFileName(v.name);
      const key = base.toLowerCase();
      const n = (used.get(key) || 0) + 1;
      used.set(key, n);
      if (n === 1) return path.join(seriesDir, base);
      const ext = path.extname(base);
      return path.join(seriesDir, `${base.slice(0, base.length - ext.length)} (${n})${ext}`);
    };
    const jobs = series.volumes
      .map((v) => ({ ...v, seriesId: series.id, destPath: destFor(v) }))
      .filter((v) => !wanted || wanted.has(v.fileId));
    const added = services().queue.enqueue(jobs);
    markSeen(series.id);
    return { ok: true, jobs: added, seriesDir };
  });

  handle('gdrive:listDownloads', () => ({ ok: true, jobs: services().queue.list() }));

  handle('gdrive:cancelDownload', ({ jobId = 'all' }) => {
    services().queue.cancel(jobId);
    return { ok: true };
  });

  handle('gdrive:markUpdatesSeen', ({ ids = 'all' }) => {
    services().sync.markUpdatesSeen(ids);
    send('gdrive:viewChanged', {});
    return { ok: true };
  });

  handle('gdrive:markSeriesSeen', ({ seriesId }) => {
    markSeen(String(seriesId || ''));
    return { ok: true };
  });

  handle('gdrive:getCover', async ({ seriesId }) => {
    const series = services().sync.findSeries(String(seriesId || ''));
    if (!series) return { ok: false };
    const existing = existingCoverPath(series);
    if (existing) return { ok: true, path: toCoverUrl(existing) };
    if (!series.coverFileId || !ID_RE.test(series.coverFileId) || !isConnected()) return { ok: false };
    if (services().coverFailed.has(series.coverFileId)) return { ok: false };
    try {
      return { ok: true, path: toCoverUrl(await fetchDriveCover(series.coverFileId)) };
    } catch (e) {
      if (e && e.code === 'GDRIVE_INSUFFICIENT_SCOPE') {
        send('gdrive:viewChanged', {});
      } else if (!e || e.code !== 'GDRIVE_AUTH_FAILED') {
        services().coverFailed.add(series.coverFileId);
      }
      return errorResult(e);
    }
  });

  handle('gdrive:cancelExport', () => {
    if (exportController) exportController.abort();
    return { ok: true };
  });

  handle('gdrive:exportCatalog', async ({ sourceIds = [], name, exportedBy, includeCovers = true, includeMetadata = true }) => {
    if (Array.isArray(sourceIds) && sourceIds.length > MAX_SOURCE_IDS) {
      return { ok: false, error: 'too_many_sources' };
    }
    if (exportInProgress || exportController) return { ok: false, error: 'export_running' };
    exportInProgress = true;
    try {
      const s = services();
      const win = resolveLiveWindow(ipc_context.getMainWindow);
      const defaultName = `${safeFileName(String(name || 'manga-drive').trim())}.mangadrive`;
      const { canceled, filePath } = await showSaveDialogSafe(win, {
        defaultPath: path.join(app.getPath('documents'), defaultName),
        filters: [{ name: 'Manga Drive Catalog', extensions: ['mangadrive'] }],
      });
      if (canceled || !filePath) return { ok: false, cancelled: true, dialogCancelled: true };
      if (!isSafeAbsPath(filePath) || !isSafeRegularOrMissingTarget(filePath.trim())) {
        return { ok: false, error: 'invalid_export_path' };
      }
      const cleanExportPath = filePath.trim();
      const { payload, coverSeriesIds } = s.sync.buildExportPayload({ sourceIds, name, exportedBy, includeMetadata });
      const coverFiles = {};
      exportController = new AbortController();
      const { signal } = exportController;
      try {
        if (includeCovers) {
          const total = coverSeriesIds.length;
          send('gdrive:exportProgress', { running: true, phase: 'covers', done: 0, total });
          for (let i = 0; i < total; i += 1) {
            if (signal.aborted) return { ok: false, cancelled: true, aborted: true };
            const { seriesId, coverFileId, catalogId } = coverSeriesIds[i];
            let p = null;
            if (catalogId && ID_RE.test(catalogId) && seriesId && ID_RE.test(seriesId)) {
              const catCover = catalogCoverPath(catalogId, seriesId);
              if (!isSymlinkOnDisk(catCover) && fs.existsSync(catCover)) p = catCover;
            }
            if (!p && coverFileId && ID_RE.test(coverFileId)) {
              const drvCover = driveCoverPath(coverFileId);
              if (!isSymlinkOnDisk(drvCover) && fs.existsSync(drvCover)) p = drvCover;
              else if (isConnected()) {
                try {
                  p = await fetchDriveCover(coverFileId, { signal });
                } catch (e) {
                  if ((e && e.name === 'AbortError') || signal.aborted) {
                    return { ok: false, cancelled: true, aborted: true };
                  }
                  p = null;
                }
              }
            }
            if (p) coverFiles[seriesId] = p;
            if ((i + 1) % 3 === 0 || i + 1 === total) {
              send('gdrive:exportProgress', { running: true, phase: 'covers', done: i + 1, total });
            }
          }
        }
        if (signal.aborted) return { ok: false, cancelled: true, aborted: true };
        send('gdrive:exportProgress', {
          running: true,
          phase: 'packing',
          done: coverSeriesIds.length,
          total: coverSeriesIds.length,
        });
        await exportPack(cleanExportPath, payload, coverFiles, { signal });
        return { ok: true, filePath: cleanExportPath, manifest: payload.manifest };
      } catch (e) {
        if ((e && e.name === 'AbortError') || signal.aborted) {
          return { ok: false, cancelled: true, aborted: true };
        }
        throw e;
      } finally {
        exportController = null;
        send('gdrive:exportProgress', { running: false, phase: 'idle', done: 0, total: 0 });
      }
    } finally {
      exportInProgress = false;
    }
  });

  handle('gdrive:importCatalog', async ({ force = false }) => {
    let filePath = force ? lastImportPath : null;
    if (force && !filePath) return { ok: false, error: 'no pending import' };
    if (!filePath) {
      const win = resolveLiveWindow(ipc_context.getMainWindow);
      const res = await showOpenDialogSafe(win, {
        properties: ['openFile'],
        filters: [{ name: 'Manga Drive Catalog', extensions: ['mangadrive', 'zip'] }],
      });
      if (res.canceled || !res.filePaths || !res.filePaths.length) return { ok: false, cancelled: true };
      filePath = res.filePaths[0];
    }
    if (!isSafeAbsPath(filePath) || !isSafeRegularOrMissingTarget(filePath.trim())) {
      return { ok: false, error: 'invalid_import_path' };
    }
    const cleanImportPath = filePath.trim();
    const pack = await importPack(cleanImportPath);
    const catalogId = pack?.manifest?.catalogId;
    if (!catalogId || !ID_RE.test(catalogId)) {
      return { ok: false, error: 'invalid_catalog_id' };
    }
    const result = services().sync.importCatalog(
      { manifest: pack.manifest, index: pack.index, metadata: pack.metadata },
      { force: Boolean(force) },
    );
    if (result.needsConfirm) {
      lastImportPath = cleanImportPath;
      return { ...result, manifest: pack.manifest };
    }
    lastImportPath = null;
    const resolvedCoversRoot = path.resolve(services().coversDir);
    const resolvedCoverDir = path.resolve(catalogCoverPath(catalogId, 'x'), '..');
    if (
      !isChildPathInside(resolvedCoversRoot, resolvedCoverDir)
      || !isSafeRegularOrMissingTarget(resolvedCoverDir)
    ) {
      return { ok: false, error: 'invalid_catalog_path' };
    }
    try {
      ensureSafeDirSync(resolvedCoverDir, 'invalid_catalog_path');
    } catch {
      return { ok: false, error: 'invalid_catalog_path' };
    }
    let coverCount = 0;
    for (const [seriesId, buf] of Object.entries(pack.covers || {})) {
      if (coverCount >= MAX_IMPORT_COVERS) break;
      if (!ID_RE.test(seriesId)) continue;
      if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > MAX_COVER_BYTES) continue;
      const targetPath = path.resolve(resolvedCoverDir, `${seriesId}.jpg`);
      if (
        !isChildPathInside(resolvedCoverDir, targetPath)
        || !isSafeRegularOrMissingTarget(targetPath)
      ) continue;
      writeBufferAtomicSync(targetPath, buf);
      coverCount += 1;
    }
    send('gdrive:viewChanged', {});
    return { ...result, manifest: pack.manifest };
  });

  function closeReaderSessionsForTarget(targetPath, matchDir = false) {
    const matches = (p) => {
      if (!p) return false;
      if (matchDir) return isPathInsideDir(p, targetPath);
      const norm = (v) => {
        const r = path.resolve(String(v || '').trim());
        return process.platform === 'win32' ? r.toLowerCase() : r;
      };
      return norm(p) === norm(targetPath);
    };

    try {
      const cbzSid = ipc_context.getCbzSessionId?.();
      if (cbzSid) {
        const cbzSession = require('../lib/reader/cbzSessionService');
        const session = cbzSession.getSession(cbzSid);
        if (matches(session?.zipPath)) {
          cbzSession.closeSession(cbzSid);
          ipc_context.setCbzSessionId?.(null);
        }
      }
    } catch {
      /* ignore session close error */
    }

    try {
      const pdfSid = ipc_context.getPdfSessionId?.();
      if (pdfSid) {
        const pdfSession = require('../lib/reader/pdfSessionService');
        const session = pdfSession.getSession(pdfSid);
        if (matches(session?.pdfPath)) {
          pdfSession.closeSession(pdfSid);
          ipc_context.setPdfSessionId?.(null);
        }
      }
    } catch {
      /* ignore session close error */
    }
  }

  handle('gdrive:clearReadCache', () => {
    const s = services();
    const cacheDir = s.readCache.dir;
    closeReaderSessionsForTarget(cacheDir, true);

    const cleared = s.readCache.clear();
    const readCache = s.readCache.usage();
    const removedPaths = Array.isArray(cleared?.removedPaths) ? cleared.removedPaths : [];
    send('gdrive:readCacheCleared', { cacheDir, removedPaths, readCache });
    return { ok: true, readCache, cacheDir, removedPaths };
  });

  handle('gdrive:listReadCache', () => {
    const s = services();
    const items = s.readCache.listEntries().map((entry) => {
      const found = entry.fileId ? findVolume(entry.fileId) : null;
      return {
        ...entry,
        seriesId: found?.series?.id || null,
        seriesTitle: found?.series?.title || '',
        volumeName: found?.volume?.name || entry.fileName,
        coverPath: found?.series ? toCoverUrl(existingCoverPath(found.series)) : null,
      };
    });
    return {
      ok: true,
      items,
      readCache: s.readCache.usage(),
      maxBytes: s.readCache.maxBytes(),
      cacheDir: s.readCache.dir,
    };
  });

  handle('gdrive:deleteReadCacheFile', ({ filePath }) => {
    const s = services();
    if (!isSafeAbsPath(filePath) || !isSafeRegularOrMissingTarget(filePath.trim())) {
      return { ok: false, error: 'invalid_path' };
    }
    const target = filePath.trim();
    closeReaderSessionsForTarget(target, false);
    const res = s.readCache.removeFile(target);
    if (!res.ok) return res;
    const readCache = s.readCache.usage();
    send('gdrive:readCacheCleared', { cacheDir: '', removedPaths: [res.removedPath], readCache });
    return { ok: true, readCache, removedPath: res.removedPath };
  });

  // ---------- metadata ----------
  handle('gdrive:getMetadataStatus', () => ({
    ok: true,
    status: services().metadata.getStatus(),
    settings: services().metadata.getSettings(),
  }));

  handle('gdrive:saveMetadataSettings', (payload) => ({
    ok: true,
    settings: services().metadata.saveSettings(sanitizeDeepPlainObject(payload || {})),
  }));

  handle('gdrive:fetchMetadata', (payload) =>
    services().metadata.fetchBatch(sanitizeDeepPlainObject(payload || {})),
  );

  handle('gdrive:fetchSeriesMetadata', ({ seriesId, ...opts }) =>
    services().metadata.fetchSingle(String(seriesId || ''), sanitizeDeepPlainObject(opts)),
  );

  handle('gdrive:cancelMetadataFetch', () => {
    services().metadata.cancel();
    return { ok: true };
  });

  handle('gdrive:saveSeriesMetadata', ({ seriesId, metadata: patch }) =>
    services().metadata.setManualMetadata(String(seriesId || ''), sanitizeDeepPlainObject(patch || {})),
  );

  handle('gdrive:deleteSeriesMetadata', ({ seriesId }) =>
    services().metadata.deleteMetadata(String(seriesId || '')),
  );
}

module.exports = { registerGDriveIpc };
