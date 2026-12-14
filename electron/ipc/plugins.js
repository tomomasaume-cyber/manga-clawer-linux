'use strict';

const fs = require('fs');
const path = require('path');
const { ipcMain } = require('electron');
const connectors = require('../lib/platform/connectors');

const {
  removeHandlerSafe: guardRemoveHandlerSafe,
  sendToSenderSafe,
} = require('./ipcGuards');

const removeHandlerSafe = (channel) => guardRemoveHandlerSafe(ipcMain, channel);

const SAFE_PLUGIN_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const MAX_PLUGIN_SOURCE_BYTES = 1024 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function isSafePluginId(id) {
  return typeof id === 'string' && SAFE_PLUGIN_ID_RE.test(id) && id !== '.' && id !== '..';
}

function isSafeAbsPath(targetPath) {
  if (typeof targetPath !== 'string' || CONTROL_CHAR_RE.test(targetPath)) return false;
  const trimmed = targetPath.trim();
  return trimmed.length > 0 && path.isAbsolute(trimmed);
}

function hasUnsafeParentDir(resolvedPath) {
  let cur = path.dirname(resolvedPath);
  while (cur) {
    try {
      const st = fs.lstatSync(cur);
      return st.isSymbolicLink() || !st.isDirectory();
    } catch (err) {
      if (!err || err.code !== 'ENOENT') return true;
      const parent = path.dirname(cur);
      if (parent === cur) return false;
      cur = parent;
    }
  }
  return false;
}

function isBlockedIpv4(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (octets.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isBlockedHost(hostname) {
  const clean = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!clean) return true;
  if (clean === 'localhost' || clean.endsWith('.localhost') || clean.endsWith('.local')) return true;
  if (isBlockedIpv4(clean)) return true;
  if (clean === '::' || clean === '::1') return true;
  if (/^(?:fc|fd)[0-9a-f]{2}:/i.test(clean) || /^fe[89ab][0-9a-f]:/i.test(clean)) return true;
  if (clean.startsWith('::ffff:')) {
    const mapped = clean.slice('::ffff:'.length);
    if (isBlockedIpv4(mapped)) return true;
    const hexMatch = mapped.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      if (isBlockedIpv4(ipv4)) return true;
    }
  }
  return false;
}

function isSafePublicHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || CONTROL_CHAR_RE.test(rawUrl)) return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (isBlockedHost(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

function registerPluginsIpc(ipc_context) {
  // ── JS Plugin Management ───────────────────────────────────────────
  const JsPluginManager = require('../lib/plugins/JsPluginManager');

  removeHandlerSafe('plugin:list');
  ipcMain.handle('plugin:list', () => {
    return JsPluginManager.getInstalledPlugins();
  });

  removeHandlerSafe('plugin:importFromFile');
  ipcMain.handle('plugin:importFromFile', async () => {
    return JsPluginManager.importFromFile();
  });

  removeHandlerSafe('plugin:importFromUrl');
  ipcMain.handle('plugin:importFromUrl', async (_event, payload) => {
    const { url } = payload && typeof payload === 'object' ? payload : {};
    const targetUrl = typeof url === 'string' ? url.trim() : '';
    if (!targetUrl) {
      return { ok: false, error: 'URL trống.' };
    }
    if (!isSafePublicHttpUrl(targetUrl)) {
      return { ok: false, error: 'URL plugin không hợp lệ hoặc bị chặn.' };
    }
    try {
      return await JsPluginManager.importFromUrl(targetUrl);
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('plugin:confirmReplacement');
  ipcMain.handle('plugin:confirmReplacement', async (_event, payload) => {
    const { pluginId } = payload && typeof payload === 'object' ? payload : {};
    const id = typeof pluginId === 'string' ? pluginId.trim() : '';
    if (!isSafePluginId(id)) {
      return { ok: false, error: 'pluginId không hợp lệ.' };
    }
    try {
      return await JsPluginManager.confirmPendingReplacement(id);
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('plugin:enable');
  ipcMain.handle('plugin:enable', async (_event, payload) => {
    const { pluginId } = payload && typeof payload === 'object' ? payload : {};
    const id = typeof pluginId === 'string' ? pluginId.trim() : '';
    if (!isSafePluginId(id)) {
      return { ok: false, error: 'pluginId không hợp lệ.' };
    }
    try {
      await JsPluginManager.enablePlugin(id);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('plugin:disable');
  ipcMain.handle('plugin:disable', async (_event, payload) => {
    const { pluginId } = payload && typeof payload === 'object' ? payload : {};
    const id = typeof pluginId === 'string' ? pluginId.trim() : '';
    if (!isSafePluginId(id)) {
      return { ok: false, error: 'pluginId không hợp lệ.' };
    }
    try {
      await JsPluginManager.disablePlugin(id);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('plugin:delete');
  ipcMain.handle('plugin:delete', async (_event, payload) => {
    const { pluginId } = payload && typeof payload === 'object' ? payload : {};
    const id = typeof pluginId === 'string' ? pluginId.trim() : '';
    if (!isSafePluginId(id)) {
      return { ok: false, error: 'pluginId không hợp lệ.' };
    }
    try {
      await JsPluginManager.deletePlugin(id);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('plugin:update');
  ipcMain.handle('plugin:update', async (_event, payload) => {
    const { pluginId, source, sourceUrl } = payload && typeof payload === 'object' ? payload : {};
    const id = typeof pluginId === 'string' ? pluginId.trim() : '';
    if (!isSafePluginId(id)) {
      return { ok: false, error: 'pluginId không hợp lệ.' };
    }
    if (sourceUrl !== undefined && sourceUrl !== null && String(sourceUrl).trim() !== '' && !isSafePublicHttpUrl(sourceUrl)) {
      return { ok: false, error: 'URL cập nhật plugin không hợp lệ.' };
    }
    if (typeof source === 'string' && Buffer.byteLength(source, 'utf8') > MAX_PLUGIN_SOURCE_BYTES) {
      return { ok: false, error: 'Mã nguồn plugin quá lớn.' };
    }
    try {
      return await JsPluginManager.updatePlugin(id, source, sourceUrl);
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('plugin:exportAll');
  ipcMain.handle('plugin:exportAll', async () => {
    try {
      const zipPath = await JsPluginManager.exportAllPlugins();
      return { ok: true, zipPath };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('plugin:restoreFromBackup');
  ipcMain.handle('plugin:restoreFromBackup', async (_event, payload) => {
    const { zipPath } = payload && typeof payload === 'object' ? payload : {};
    const targetZip = typeof zipPath === 'string' ? zipPath.trim() : '';
    if (!isSafeAbsPath(targetZip) || !/\.zip$/i.test(targetZip) || hasUnsafeParentDir(path.resolve(targetZip))) {
      return { ok: false, error: 'Đường dẫn tệp sao lưu không hợp lệ.' };
    }
    try {
      const st = fs.lstatSync(targetZip);
      if (st.isSymbolicLink() || !st.isFile()) {
        return { ok: false, error: 'Không chấp nhận symlink hoặc thư mục.' };
      }
    } catch (statErr) {
      if (statErr && statErr.code !== 'ENOENT') {
        return { ok: false, error: 'Không thể truy cập tệp sao lưu.' };
      }
    }
    try {
      const errors = await JsPluginManager.restoreFromBackup(targetZip);
      return { ok: true, errors };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  // ── Plugin Auto-Generator ──────────────────────────────────────────
  const PluginAutoGenerator = require('../lib/plugins/PluginAutoGenerator');
  const PluginCodeGenerator = require('../lib/plugins/PluginCodeGenerator');

  removeHandlerSafe('plugin:analyzeMangaPage');
  ipcMain.handle('plugin:analyzeMangaPage', async (event, payload = {}) => {
    const safePayload = payload && typeof payload === 'object' ? payload : {};
    if (!isSafePublicHttpUrl(safePayload.url)) {
      return { ok: false, error: 'URL không hợp lệ hoặc bị chặn.' };
    }
    const runId = typeof safePayload.runId === 'string' ? safePayload.runId : null;
    return PluginAutoGenerator.analyzeMangaPage(safePayload.url.trim(), {
      cookie: safePayload.cookie,
      skipLatestProbe: Boolean(safePayload.skipLatestProbe),
      onProgress: (ev) => {
        sendToSenderSafe(event?.sender, 'plugin:analyzeProgress', { runId, ...ev });
      },
    });
  });

  removeHandlerSafe('plugin:analyzeChapterPage');
  ipcMain.handle('plugin:analyzeChapterPage', async (event, payload = {}) => {
    const safePayload = payload && typeof payload === 'object' ? payload : {};
    if (!isSafePublicHttpUrl(safePayload.chapterUrl)) {
      return { ok: false, error: 'URL chương không hợp lệ hoặc bị chặn.' };
    }
    if (safePayload.baseUrl && !isSafePublicHttpUrl(safePayload.baseUrl)) {
      return { ok: false, error: 'Base URL không hợp lệ hoặc bị chặn.' };
    }
    const cleanBaseUrl = typeof safePayload.baseUrl === 'string' && safePayload.baseUrl.trim()
      ? safePayload.baseUrl.trim()
      : safePayload.baseUrl;
    const runId = typeof safePayload.runId === 'string' ? safePayload.runId : null;
    return PluginAutoGenerator.analyzeChapterPage(safePayload.chapterUrl.trim(), cleanBaseUrl, {
      cookie: safePayload.cookie,
      onProgress: (ev) => {
        sendToSenderSafe(event?.sender, 'plugin:analyzeProgress', { runId, ...ev });
      },
    });
  });

  removeHandlerSafe('plugin:getSource');
  ipcMain.handle('plugin:getSource', async (_event, payload) => {
    const { pluginId } = payload && typeof payload === 'object' ? payload : {};
    const id = typeof pluginId === 'string' ? pluginId.trim() : '';
    if (!isSafePluginId(id)) {
      return { ok: false, error: 'pluginId không hợp lệ.' };
    }
    try {
      const source = await JsPluginManager.getPluginSource(id);
      return { ok: true, source };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('plugin:generateSource');
  ipcMain.handle('plugin:generateSource', async (_event, payload = {}) => {
    const safePayload = payload && typeof payload === 'object' ? payload : {};
    try {
      const source = PluginCodeGenerator.generate({
        siteInfo: safePayload.siteInfo,
        detected: safePayload.detected,
        includeLatestUpdates: safePayload.includeLatestUpdates !== false,
      });
      return { ok: true, source };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('plugin:testGeneratedSource');
  ipcMain.handle('plugin:testGeneratedSource', async (_event, payload = {}) => {
    const safePayload = payload && typeof payload === 'object' ? payload : {};
    if (
      typeof safePayload.source === 'string' &&
      Buffer.byteLength(safePayload.source, 'utf8') > MAX_PLUGIN_SOURCE_BYTES
    ) {
      return { ok: false, error: 'Mã nguồn plugin quá lớn.' };
    }
    if (safePayload.mangaUrl && !isSafePublicHttpUrl(safePayload.mangaUrl)) {
      return { ok: false, error: 'mangaUrl không hợp lệ hoặc bị chặn.' };
    }
    if (safePayload.chapterUrl && !isSafePublicHttpUrl(safePayload.chapterUrl)) {
      return { ok: false, error: 'chapterUrl không hợp lệ hoặc bị chặn.' };
    }
    try {
      return await PluginAutoGenerator.testGeneratedPlugin({
        source: safePayload.source,
        mangaUrl: typeof safePayload.mangaUrl === 'string' ? safePayload.mangaUrl.trim() : safePayload.mangaUrl,
        chapterUrl: typeof safePayload.chapterUrl === 'string' ? safePayload.chapterUrl.trim() : safePayload.chapterUrl,
        testLatest: safePayload.testLatest !== false,
      });
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  removeHandlerSafe('plugin:generateAndInstall');
  ipcMain.handle('plugin:generateAndInstall', async (_event, payload = {}) => {
    const safePayload = payload && typeof payload === 'object' ? payload : {};
    if (
      typeof safePayload.customSource === 'string' &&
      Buffer.byteLength(safePayload.customSource, 'utf8') > MAX_PLUGIN_SOURCE_BYTES
    ) {
      return { ok: false, error: 'Mã nguồn plugin quá lớn.' };
    }
    try {
      const source =
        safePayload.customSource ||
        PluginCodeGenerator.generate({
          siteInfo: safePayload.siteInfo,
          detected: safePayload.detected,
          includeLatestUpdates: safePayload.includeLatestUpdates !== false,
        });

      // Validate generated code
      const PluginValidator = require('../lib/plugins/PluginValidator');
      const validator = new PluginValidator();
      const validation = validator.validate(source);

      if (!validation.isValid) {
        return { ok: false, error: `Validation failed: ${validation.errorMessage}` };
      }

      // Import the generated plugin
      const result = await JsPluginManager._importSource(source);
      if (result.success) {
        return { ok: true, metadata: result.metadata, source };
      } else if (result.requiresConfirmation) {
        if (safePayload.confirmOverwrite === false) {
          return {
            ok: false,
            requiresConfirmation: true,
            existingMetadata: result.metadata,
            source,
          };
        }
        // Plugin with same ID exists — confirmed replacement
        const confirmResult = await JsPluginManager.confirmPendingReplacement(result.metadata.id);
        return { ok: confirmResult.success, metadata: result.metadata, source, wasReplacement: true };
      } else {
        return { ok: false, error: result.errorMessage };
      }
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  });

  // Initialize plugin manager with connector registry
  JsPluginManager.initialize(connectors).catch(err => {
    console.error('[Main] Failed to initialize plugin manager:', err);
  });
}

module.exports = { registerPluginsIpc };
