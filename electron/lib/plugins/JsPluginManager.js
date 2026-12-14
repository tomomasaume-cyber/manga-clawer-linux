/**
 * JsPluginManager - Manages JavaScript-based manga plugins
 * 
 * Handles plugin lifecycle: import, validation, storage, enable/disable, and registry integration.
 * 
 * Features:
 * - Import plugins from file or URL
 * - Validate plugin structure and metadata
 * - Enable/disable plugins (multiple can be enabled; same-URL overlap uses first matching plugin)
 * - Auto-disable after consecutive errors
 * - Export/import plugin backups
 * - Track usage statistics
 */

'use strict';

const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { app, dialog } = require('electron');
const https = require('https');
const AdmZip = require('adm-zip');
const logger = require('../shared/logger');
const PluginValidator = require('./PluginValidator');
const JsPluginConnector = require('./JsPluginConnector');

const SAFE_PLUGIN_ID_RE = /^[a-z0-9_-]{1,128}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_PATH_LENGTH = 4096;
const MAX_URL_LENGTH = 4096;
const MAX_PLUGIN_BYTES = 2 * 1024 * 1024;
const MAX_BACKUP_ZIP_BYTES = 50 * 1024 * 1024;
const MAX_BACKUP_ENTRIES = 200;
const DOWNLOAD_TIMEOUT_MS = 15000;

function isSafeAbsPath(raw) {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_PATH_LENGTH) return false;
  return path.isAbsolute(trimmed);
}

async function isSymlinkOnDisk(targetPath) {
  try {
    const st = await fs.lstat(targetPath);
    return st.isSymbolicLink();
  } catch {
    return false;
  }
}

async function isSafeRegularDirAsync(dirPath) {
  try {
    const st = await fs.lstat(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

async function ensureSafeDirAsync(dirPath, errorMessage) {
  try {
    const st = await fs.lstat(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(errorMessage);
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
    await fs.mkdir(dirPath, { recursive: true });
  }
  if (!(await isSafeRegularDirAsync(dirPath))) {
    throw new Error(errorMessage);
  }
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

function isSafePublicHttpsUrl(raw) {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  if (isBlockedHost(parsed.hostname)) return false;
  return true;
}

class JsPluginManager {
  constructor() {
    this._plugins = new Map(); // pluginId -> JsPluginInfo
    this._connectors = new Map(); // pluginId -> JsPluginConnector
    this._pendingReplacements = new Map(); // pluginId -> { source, sourceUrl }
    this._registry = null;
    this._initialized = false;
    this._autoDisableThreshold = 5;
    this._pluginsDirName = 'js_plugins';
    this._pluginMetaSuffix = '.plugin-meta.json';
    /** Persisted denylist — prevents bundled / orphan plugins from reappearing after delete. */
    this._deletedRegistryFileName = 'deleted_plugins.json';
    this._deletedPluginIds = new Set();
  }

  async _loadDeletedPluginRegistry(pluginsDir) {
    try {
      const registryPath = path.join(pluginsDir, this._deletedRegistryFileName);
      const st = await fs.lstat(registryPath);
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_PLUGIN_BYTES) {
        this._deletedPluginIds = new Set();
        return;
      }
      const raw = await fs.readFile(registryPath, 'utf8');
      const parsed = JSON.parse(raw);
      const ids = Array.isArray(parsed?.ids) ? parsed.ids : [];
      this._deletedPluginIds = new Set(ids.map((id) => String(id || '').trim()).filter(Boolean));
    } catch {
      this._deletedPluginIds = new Set();
    }
  }

  async _persistDeletedPluginRegistry(pluginsDir) {
    try {
      const payload = {
        updatedAt: new Date().toISOString(),
        ids: [...this._deletedPluginIds].sort(),
      };
      await this._writeFileAtomic(
        path.join(pluginsDir, this._deletedRegistryFileName),
        JSON.stringify(payload, null, 2),
      );
    } catch (e) {
      logger.warn('[JsPluginManager] Failed to persist deleted plugin registry:', e);
    }
  }

  _isSafePluginId(pluginId) {
    if (typeof pluginId !== 'string' || CONTROL_CHAR_RE.test(pluginId)) return false;
    const trimmed = pluginId.trim();
    if (!trimmed || FORBIDDEN_KEYS.has(trimmed)) return false;
    return SAFE_PLUGIN_ID_RE.test(trimmed);
  }

  _assertSafePluginId(pluginId) {
    if (!this._isSafePluginId(pluginId)) {
      throw new Error('Invalid pluginId');
    }
    return pluginId.trim();
  }

  _resolveSafePluginPath(pluginsDir, fileName) {
    const rootAbs = path.resolve(pluginsDir);
    const targetAbs = path.resolve(rootAbs, fileName);
    const rel = path.relative(rootAbs, targetAbs);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || path.isAbsolute(rel)) {
      throw new Error('Invalid plugin path');
    }
    return targetAbs;
  }

  async _safeUnlinkRegularFile(targetPath) {
    const st = await fs.lstat(targetPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error('Refusing to unlink non-regular or symlinked plugin file');
    }
    await fs.unlink(targetPath);
  }

  async _writeFileAtomic(targetPath, content) {
    const targetDir = path.dirname(targetPath);
    await ensureSafeDirAsync(targetDir, 'Refusing to write plugin file via symlink or non-directory');
    if (await isSymlinkOnDisk(targetPath)) {
      throw new Error('Refusing to write plugin file via symlink');
    }
    const suffix = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    const tmpPath = `${targetPath}.tmp-${suffix}`;
    try {
      await fs.writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      if (await isSymlinkOnDisk(targetPath) || !(await isSafeRegularDirAsync(targetDir))) {
        throw new Error('Refusing to write plugin file via symlink or non-directory');
      }
      await fs.rename(tmpPath, targetPath);
    } catch (err) {
      try {
        await fs.unlink(tmpPath);
      } catch {
        /* ignore cleanup error */
      }
      throw err;
    }
  }

  _isPluginDeleted(pluginId) {
    const id = String(pluginId || '').trim();
    return id ? this._deletedPluginIds.has(id) : false;
  }

  async _markPluginDeleted(pluginId) {
    const id = String(pluginId || '').trim();
    if (!id) return;
    this._deletedPluginIds.add(id);
    const pluginsDir = await this._getPluginsDirectory();
    await this._persistDeletedPluginRegistry(pluginsDir);
  }

  async _unmarkPluginDeleted(pluginId) {
    const id = String(pluginId || '').trim();
    if (!id || !this._deletedPluginIds.has(id)) return;
    this._deletedPluginIds.delete(id);
    const pluginsDir = await this._getPluginsDirectory();
    await this._persistDeletedPluginRegistry(pluginsDir);
  }

  /** Sidecar JSON next to each `.js` — persists sourceUrl, flags, stats (parity with mobile prefs). */
  _pluginSidecarPath(pluginsDir, pluginId) {
    const id = this._assertSafePluginId(pluginId);
    return this._resolveSafePluginPath(pluginsDir, `${id}${this._pluginMetaSuffix}`);
  }

  _pluginFilePath(pluginsDir, pluginId) {
    const id = this._assertSafePluginId(pluginId);
    return this._resolveSafePluginPath(pluginsDir, `${id}.js`);
  }

  _defaultStats() {
    return { loadCount: 0, errorCount: 0, averageExecutionMs: 0 };
  }

  _mergeStatsFromPersisted(raw) {
    const base = this._defaultStats();
    if (!raw || typeof raw !== 'object') return base;
    return {
      loadCount: Math.max(0, Math.floor(Number(raw.loadCount) || 0)),
      errorCount: Math.max(0, Math.floor(Number(raw.errorCount) || 0)),
      averageExecutionMs: Math.max(0, Number(raw.averageExecutionMs) || 0),
      ...(raw.lastErrorAt ? { lastErrorAt: raw.lastErrorAt } : {}),
      ...(raw.lastErrorMessage ? { lastErrorMessage: raw.lastErrorMessage } : {}),
    };
  }

  /**
   * Initialize the manager: scan plugins directory and register enabled plugins
   * @param {Object} registry - MobileConnectorRegistry instance
   */
  async initialize(registry) {
    if (this._initialized) return;
    
    this._registry = registry;
    this._initialized = true;
    
    await this._reloadPluginsFromDisk();
  }

  /**
   * Reload all plugins from disk
   */
  async reloadAllPlugins() {
    if (!this._registry) return;
    
    // Clear existing plugins and connectors
    this._plugins.clear();
    for (const connector of this._connectors.values()) {
      try {
        await connector.dispose();
      } catch (e) {
        logger.error('[JsPluginManager] Error disposing connector:', e);
      }
    }
    this._connectors.clear();
    
    await this._reloadPluginsFromDisk();
  }

  /**
   * Internal: scan plugins directory and load all plugins
   */
  async _reloadPluginsFromDisk() {
    const pluginsDir = await this._getPluginsDirectory();
    
    try {
      await ensureSafeDirAsync(pluginsDir, 'Refusing to use symlinked or non-directory plugins directory');
    } catch (e) {
      logger.error('[JsPluginManager] Failed to create plugins directory:', e);
      return;
    }

    await this._loadDeletedPluginRegistry(pluginsDir);

    let files;
    try {
      files = await fs.readdir(pluginsDir);
    } catch (e) {
      logger.error('[JsPluginManager] Failed to read plugins directory:', e);
      return;
    }

    for (const file of files) {
      if (!file.endsWith('.js')) continue;
      
      const filePath = path.join(pluginsDir, file);
      try {
        await this._loadPluginFromFile(filePath);
      } catch (e) {
        logger.error(`[JsPluginManager] Failed to load ${filePath}:`, e);
      }
    }
  }

  /**
   * Import plugin from file picker
   * @returns {Promise<Object>} Import result
   */
  async importFromFile() {
    const result = await dialog.showOpenDialog({
      title: 'Import Plugin',
      filters: [
        { name: 'JavaScript Plugin', extensions: ['js'] }
      ],
      properties: ['openFile']
    });

    if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
      return { success: false, errorMessage: 'No file selected.' };
    }

    const rawPath = result.filePaths[0];
    if (!isSafeAbsPath(rawPath) || path.extname(rawPath.trim()).toLowerCase() !== '.js') {
      return { success: false, errorMessage: 'Đường dẫn file plugin không hợp lệ.' };
    }
    const filePath = rawPath.trim();
    const st = await fs.lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_PLUGIN_BYTES) {
      return { success: false, errorMessage: 'File plugin không hợp lệ hoặc vượt quá giới hạn kích thước.' };
    }
    const source = await fs.readFile(filePath, 'utf8');
    return this._importSource(source);
  }

  /**
   * Import plugin from URL (HTTPS only)
   * @param {string} url - Plugin URL
   * @returns {Promise<Object>} Import result
   */
  async importFromUrl(url) {
    if (typeof url !== 'string' || CONTROL_CHAR_RE.test(url) || !url.trim()) {
      return {
        success: false,
        errorMessage: 'URL không hợp lệ.',
      };
    }

    const trimmedUrl = this._resolveRawUrl(url.trim());

    if (!isSafePublicHttpsUrl(trimmedUrl)) {
      return {
        success: false,
        errorMessage: 'Chỉ hỗ trợ URL HTTPS công khai hợp lệ. Ví dụ: https://gist.githubusercontent.com/.../raw'
      };
    }

    try {
      const source = await this._downloadFile(trimmedUrl);
      
      // Check if it's HTML instead of JS
      if (source.trim().startsWith('<')) {
        return {
          success: false,
          errorMessage: 'URL trả về trang HTML thay vì file JS.\nDùng URL raw, ví dụ:\n• Gist: gist.githubusercontent.com/.../raw\n• GitHub: raw.githubusercontent.com/...'
        };
      }

      // Quick sanity check
      if (!source.includes('plugin')) {
        return {
          success: false,
          errorMessage: 'Nội dung tải về không phải file JS plugin hợp lệ.\nFile phải chứa object "plugin" ở cấp cao nhất.'
        };
      }

      return this._importSource(source, trimmedUrl);
    } catch (e) {
      return {
        success: false,
        errorMessage: `Lỗi khi tải plugin: ${e.message}`
      };
    }
  }

  /**
   * Download file from HTTPS URL
   */
  _downloadFile(url) {
    if (!isSafePublicHttpsUrl(url)) {
      return Promise.reject(new Error('URL plugin không hợp lệ hoặc thuộc địa chỉ nội bộ.'));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        reject(err instanceof Error ? err : new Error(String(err || 'Download failed')));
      };
      const succeed = (text) => {
        if (settled) return;
        settled = true;
        resolve(text);
      };

      const req = https.get(url, {
        headers: {
          'Accept': 'application/javascript, text/javascript, text/plain, */*',
          'User-Agent': 'MangaCrawlerApp/1.0'
        }
      }, (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume?.();
          fail(new Error(`HTTP ${res.statusCode}: Không tải được file plugin.`));
          return;
        }

        const contentType = (res.headers['content-type'] || '').toLowerCase();
        if (contentType.includes('text/html') || contentType.includes('application/xhtml')) {
          res.resume?.();
          fail(new Error('URL trả về trang HTML thay vì file JS.'));
          return;
        }

        const contentLength = Number(res.headers['content-length']);
        if (Number.isFinite(contentLength) && contentLength > MAX_PLUGIN_BYTES) {
          res.resume?.();
          req.destroy?.();
          fail(new Error(`Plugin vượt quá giới hạn kích thước (${MAX_PLUGIN_BYTES} bytes).`));
          return;
        }

        const chunks = [];
        let totalBytes = 0;
        res.on('data', (chunk) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > MAX_PLUGIN_BYTES) {
            req.destroy?.();
            fail(new Error(`Plugin vượt quá giới hạn kích thước (${MAX_PLUGIN_BYTES} bytes).`));
            return;
          }
          chunks.push(buf);
        });
        res.on('error', fail);
        res.on('end', () => succeed(Buffer.concat(chunks).toString('utf8')));
      });

      req.on('error', fail);
      req.setTimeout?.(DOWNLOAD_TIMEOUT_MS, () => {
        const timeoutErr = new Error('Hết thời gian chờ tải plugin.');
        req.destroy?.(timeoutErr);
        fail(timeoutErr);
      });
    });
  }

  /**
   * Convert common hosting URLs to raw equivalents
   */
  _resolveRawUrl(url) {
    const trimmed = typeof url === 'string' ? url.trim() : '';
    if (!trimmed) return '';
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return trimmed;
    }
    if (parsed.protocol !== 'https:') {
      return trimmed;
    }

    // GitHub Gist page → raw
    if (parsed.hostname === 'gist.github.com') {
      parsed.hostname = 'gist.githubusercontent.com';
      if (!parsed.pathname.endsWith('/raw') && !parsed.pathname.includes('/raw/')) {
        parsed.pathname = parsed.pathname.endsWith('/')
          ? `${parsed.pathname}raw`
          : `${parsed.pathname}/raw`;
      }
      return parsed.toString();
    }

    // GitHub repo blob → raw
    if (parsed.hostname === 'github.com' && parsed.pathname.includes('/blob/')) {
      parsed.hostname = 'raw.githubusercontent.com';
      parsed.pathname = parsed.pathname.replace('/blob/', '/');
      return parsed.toString();
    }

    return trimmed;
  }

  /**
   * Validate and import plugin source
   */
  async _importSource(source, sourceUrl = null) {
    const validator = new PluginValidator();
    const validation = validator.validate(source);
    
    if (!validation.isValid) {
      return {
        success: false,
        errorMessage: validation.errorMessage || 'Validation failed.'
      };
    }

    const metadata = validation.metadata;

    // Check for duplicate ID
    if (this._plugins.has(metadata.id)) {
      this._pendingReplacements.set(metadata.id, { source, sourceUrl });
      return {
        success: false,
        requiresConfirmation: true,
        metadata
      };
    }

    // Store and register
    await this._storeAndRegister(source, metadata, sourceUrl, false);
    return {
      success: true,
      metadata
    };
  }

  /**
   * Confirm pending replacement
   */
  async confirmPendingReplacement(pluginId) {
    const pending = this._pendingReplacements.get(pluginId);
    if (!pending) {
      return {
        success: false,
        errorMessage: 'Không tìm thấy plugin chờ thay thế. Vui lòng import lại file.'
      };
    }

    const result = await this.updatePlugin(pluginId, pending.source, pending.sourceUrl);
    this._pendingReplacements.delete(pluginId);
    return result;
  }

  /**
   * Enable plugin (other plugins stay as-is — multiple plugins may be enabled together)
   */
  async enablePlugin(pluginId) {
    const info = this._plugins.get(pluginId);
    if (!info) return;

    const updated = {
      ...info,
      isEnabled: true,
      autoDisabled: false,
      errorCount: 0
    };
    this._plugins.set(pluginId, updated);
    await this._persistInfo(updated);

    // Create connector and register
    await this._createAndRegisterConnector(pluginId, updated);
    
    logger.info(`[JsPluginManager] Enabled plugin: ${pluginId}`);
  }

  /**
   * Disable plugin
   */
  async disablePlugin(pluginId, autoDisabled = false) {
    const info = this._plugins.get(pluginId);
    if (!info) return;

    const updated = {
      ...info,
      isEnabled: false,
      autoDisabled
    };
    this._plugins.set(pluginId, updated);
    await this._persistInfo(updated);

    // Unregister and dispose (registry may omit hooks in older builds)
    if (this._registry && typeof this._registry.unregisterJsPlugin === 'function') {
      this._registry.unregisterJsPlugin(pluginId);
    }
    
    const connector = this._connectors.get(pluginId);
    if (connector) {
      try {
        await connector.dispose();
        this._connectors.delete(pluginId);
        logger.info(`[JsPluginManager] Successfully disposed plugin: ${pluginId}`);
        
        // Add delay to ensure cleanup completes
        await new Promise(resolve => setTimeout(resolve, 100));
      } catch (e) {
        logger.error(`[JsPluginManager] Error disposing plugin ${pluginId}:`, e);
      }
    }
  }

  /**
   * Delete plugin
   */
  async deletePlugin(pluginId) {
    if (typeof pluginId !== 'string' || !pluginId.trim()) return;
    const id = this._assertSafePluginId(pluginId);

    this._pendingReplacements.delete(id);
    await this.disablePlugin(id);

    const info = this._plugins.get(id);
    const pluginsDir = await this._getPluginsDirectory();

    // Persist denylist first so reload/restart cannot restore bundled/orphan files.
    await this._markPluginDeleted(id);

    if (info) {
      try {
        await this._safeUnlinkRegularFile(info.filePath);
      } catch (e) {
        logger.warn(`[JsPluginManager] Failed to delete plugin file ${info.filePath}:`, e);
      }

      try {
        await this._safeUnlinkRegularFile(this._pluginSidecarPath(pluginsDir, id));
      } catch (_) {
        /* sidecar may be missing */
      }

      this._plugins.delete(id);
    } else {
      // Orphan on disk (e.g. partial delete) — remove by convention if present.
      try {
        await this._safeUnlinkRegularFile(this._pluginFilePath(pluginsDir, id));
      } catch (_) {
        /* ignore */
      }
      try {
        await this._safeUnlinkRegularFile(this._pluginSidecarPath(pluginsDir, id));
      } catch (_) {
        /* ignore */
      }
    }

    this._connectors.delete(id);
    logger.info(`[JsPluginManager] Deleted plugin: ${id}`);
  }

  /**
   * Update plugin with new source
   */
  async updatePlugin(pluginId, newSource, sourceUrl = null) {
    const validator = new PluginValidator();
    const validation = validator.validate(newSource);
    
    if (!validation.isValid) {
      return {
        success: false,
        errorMessage: validation.errorMessage || 'Validation failed.'
      };
    }

    const metadata = validation.metadata;
    
    // Preserve sourceUrl from old plugin if not provided
    const oldInfo = this._plugins.get(pluginId);
    const finalSourceUrl = sourceUrl || (oldInfo ? oldInfo.sourceUrl : null);

    // Disable old connector
    await this.disablePlugin(pluginId);

    // Store and register new version
    await this._storeAndRegister(newSource, metadata, finalSourceUrl, true);
    return {
      success: true,
      metadata,
      wasReplacement: true
    };
  }

  /**
   * Record successful plugin execution
   */
  async recordSuccess(pluginId, executionMs) {
    const info = this._plugins.get(pluginId);
    if (!info) return;

    const oldStats = info.stats || { loadCount: 0, errorCount: 0, averageExecutionMs: 0 };
    const newLoadCount = oldStats.loadCount + 1;
    const newAvg = newLoadCount === 1
      ? executionMs
      : (oldStats.averageExecutionMs * (newLoadCount - 1) + executionMs) / newLoadCount;

    const updated = {
      ...info,
      errorCount: 0,
      lastUsedAt: new Date().toISOString(),
      stats: {
        ...oldStats,
        loadCount: newLoadCount,
        averageExecutionMs: newAvg
      }
    };
    this._plugins.set(pluginId, updated);
    await this._persistInfo(updated);
  }

  /**
   * Record failed plugin execution (auto-disable after threshold)
   */
  async recordFailure(pluginId, errorMessage) {
    const info = this._plugins.get(pluginId);
    if (!info) return;

    const newErrorCount = (info.errorCount || 0) + 1;
    const oldStats = info.stats || { loadCount: 0, errorCount: 0, averageExecutionMs: 0 };
    
    const updated = {
      ...info,
      errorCount: newErrorCount,
      stats: {
        ...oldStats,
        errorCount: oldStats.errorCount + 1,
        lastErrorAt: new Date().toISOString(),
        lastErrorMessage: errorMessage
      }
    };
    this._plugins.set(pluginId, updated);
    await this._persistInfo(updated);

    if (newErrorCount >= this._autoDisableThreshold) {
      await this.disablePlugin(pluginId, true);
      logger.warn(`[JsPluginManager] Plugin "${info.metadata.name}" was disabled after ${newErrorCount} consecutive errors: ${errorMessage}`);
    }
  }

  /**
   * Get JS source code of an installed plugin (to view/copy/edit)
   */
  async getPluginSource(pluginId) {
    const info = this._plugins.get(pluginId);
    if (!info || !info.filePath) {
      throw new Error(`Plugin not found: ${pluginId}`);
    }
    const st = await fs.lstat(info.filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_PLUGIN_BYTES) {
      throw new Error('Refusing to read unsafe or oversized plugin file');
    }
    return fs.readFile(info.filePath, 'utf8');
  }

  /**
   * Export all plugins to ZIP
   */
  async exportAllPlugins() {
    const zip = new AdmZip();

    // Add each .js file
    for (const info of this._plugins.values()) {
      try {
        const st = await fs.lstat(info.filePath);
        if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_PLUGIN_BYTES) continue;
        const source = await fs.readFile(info.filePath, 'utf8');
        zip.addFile(path.basename(info.filePath), Buffer.from(source, 'utf8'));
      } catch (e) {
        logger.warn(`[JsPluginManager] Failed to add ${info.filePath} to backup:`, e);
      }
    }

    // Add manifest
    const manifest = {
      exportedAt: new Date().toISOString(),
      plugins: Array.from(this._plugins.values())
    };
    zip.addFile('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));

    // Save to temp directory
    const tempDir = app.getPath('temp');
    const zipPath = path.join(tempDir, 'js_plugins_backup.zip');
    if (await isSymlinkOnDisk(zipPath) || await isSymlinkOnDisk(tempDir)) {
      throw new Error('Không được phép xuất backup ra symlink.');
    }
    zip.writeZip(zipPath);

    return zipPath;
  }

  /**
   * Restore plugins from ZIP backup
   */
  async restoreFromBackup(zipPath) {
    if (!isSafeAbsPath(zipPath) || path.extname(zipPath.trim()).toLowerCase() !== '.zip') {
      throw new Error('Đường dẫn tệp sao lưu không hợp lệ.');
    }
    const cleanZipPath = zipPath.trim();
    const st = await fs.lstat(cleanZipPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_BACKUP_ZIP_BYTES) {
      throw new Error('Tệp sao lưu không hợp lệ hoặc vượt quá giới hạn.');
    }
    const errors = [];
    const zip = new AdmZip(cleanZipPath);
    const entries = zip.getEntries();
    if (entries.length > MAX_BACKUP_ENTRIES) {
      throw new Error('Tệp sao lưu chứa quá nhiều thành phần.');
    }

    for (const entry of entries) {
      if (entry.isDirectory) continue;
      const entryName = String(entry.entryName || '');
      if (
        CONTROL_CHAR_RE.test(entryName)
        || entryName.startsWith('/')
        || entryName.startsWith('\\')
        || entryName.split(/[\\/]/).includes('..')
      ) {
        errors.push(`${entryName}: Đường dẫn entry không hợp lệ (path traversal).`);
        continue;
      }
      if (
        entryName.startsWith('__MACOSX/')
        || entryName.includes('/__MACOSX/')
        || path.basename(entryName).startsWith('._')
      ) {
        continue;
      }
      if (!entryName.endsWith('.js')) continue;

      if (entry.header?.size > MAX_PLUGIN_BYTES) {
        errors.push(`${entryName}: File plugin vượt quá giới hạn kích thước.`);
        continue;
      }

      try {
        const buf = entry.getData();
        if (buf.length > MAX_PLUGIN_BYTES) {
          errors.push(`${entryName}: File plugin vượt quá giới hạn kích thước.`);
          continue;
        }
        const source = buf.toString('utf8');
        const result = await this._importSource(source);

        if (!result.success && !result.requiresConfirmation) {
          errors.push(`${entryName}: ${result.errorMessage}`);
        }
      } catch (e) {
        errors.push(`${entryName}: ${e.message}`);
      }
    }

    return errors;
  }

  /**
   * Get all installed plugins
   */
  getInstalledPlugins() {
    return Array.from(this._plugins.values());
  }

  /**
   * Get plugin by ID
   */
  getPlugin(pluginId) {
    return this._plugins.get(pluginId);
  }

  /**
   * Check if plugin is enabled
   */
  isEnabled(pluginId) {
    const info = this._plugins.get(pluginId);
    return info ? info.isEnabled : false;
  }

  /**
   * Internal: load plugin from file
   */
  async _loadPluginFromFile(filePath) {
    let st;
    try {
      st = await fs.lstat(filePath);
    } catch {
      return;
    }
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_PLUGIN_BYTES) {
      logger.warn(`[JsPluginManager] Skipping unsafe or oversized plugin ${filePath}`);
      return;
    }
    const source = await fs.readFile(filePath, 'utf8');

    const validator = new PluginValidator();
    const validation = validator.validate(source);

    if (!validation.isValid) {
      logger.warn(`[JsPluginManager] Skipping invalid plugin ${filePath}: ${validation.errorMessage}`);
      return;
    }

    const id = validation.metadata.id;
    const pluginsDir = await this._getPluginsDirectory();
    if (this._isPluginDeleted(id)) {
      try {
        await this._safeUnlinkRegularFile(filePath);
      } catch (_) {
        /* ignore */
      }
      try {
        await this._safeUnlinkRegularFile(this._pluginSidecarPath(pluginsDir, id));
      } catch (_) {
        /* ignore */
      }
      logger.info(`[JsPluginManager] Skipping deleted plugin on disk: ${id}`);
      return;
    }

    const sidecarPath = this._pluginSidecarPath(pluginsDir, id);

    let persisted = null;
    try {
      const sidecarStat = await fs.lstat(sidecarPath);
      if (!sidecarStat.isSymbolicLink() && sidecarStat.isFile() && sidecarStat.size <= MAX_PLUGIN_BYTES) {
        const rawMeta = await fs.readFile(sidecarPath, 'utf8');
        persisted = JSON.parse(rawMeta);
        if (!persisted || typeof persisted !== 'object' || Array.isArray(persisted)) {
          persisted = null;
        }
      }
    } catch (_) {
      /* no sidecar or invalid JSON */
    }

    if (
      persisted &&
      persisted.metadata &&
      String(persisted.metadata.id || '') !== String(id)
    ) {
      persisted = null;
    }

    const info = {
      metadata: validation.metadata,
      filePath,
      isEnabled:
        persisted && typeof persisted.isEnabled === 'boolean' ? persisted.isEnabled : true,
      installedAt:
        typeof persisted?.installedAt === 'string' && persisted.installedAt.trim()
          ? persisted.installedAt
          : new Date().toISOString(),
      sourceUrl:
        persisted && typeof persisted.sourceUrl === 'string' && persisted.sourceUrl.trim()
          ? persisted.sourceUrl.trim()
          : null,
      errorCount:
        persisted && Number.isFinite(Number(persisted.errorCount))
          ? Math.max(0, Math.floor(Number(persisted.errorCount)))
          : 0,
      autoDisabled: Boolean(persisted?.autoDisabled),
      stats: this._mergeStatsFromPersisted(persisted?.stats),
      ...(typeof persisted?.lastUsedAt === 'string' && persisted.lastUsedAt.trim()
        ? { lastUsedAt: persisted.lastUsedAt.trim() }
        : {}),
    };

    this._plugins.set(id, info);
    await this._persistInfo(info);

    if (info.isEnabled && !info.autoDisabled) {
      await this._createAndRegisterConnector(id, info);
    }
  }

  /**
   * Internal: store and register plugin
   */
  async _storeAndRegister(source, metadata, sourceUrl, wasReplacement) {
    const pluginsDir = await this._getPluginsDirectory();
    const filePath = this._pluginFilePath(pluginsDir, metadata.id);
    await this._writeFileAtomic(filePath, source);

    const previous = wasReplacement ? this._plugins.get(metadata.id) : null;

    const info = {
      metadata,
      filePath,
      isEnabled: true,
      installedAt: wasReplacement && previous?.installedAt ? previous.installedAt : new Date().toISOString(),
      sourceUrl,
      errorCount: 0,
      autoDisabled: false,
      stats: { loadCount: 0, errorCount: 0, averageExecutionMs: 0 },
    };

    this._plugins.set(metadata.id, info);
    await this._unmarkPluginDeleted(metadata.id);
    await this._persistInfo(info);

    await this._createAndRegisterConnector(metadata.id, info);
  }

  /**
   * Internal: create and register connector
   */
  async _createAndRegisterConnector(pluginId, info) {
    if (!this._registry) return;

    try {
      const st = await fs.lstat(info.filePath);
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_PLUGIN_BYTES) {
        throw new Error('Refusing to read unsafe or oversized plugin file');
      }
      const source = await fs.readFile(info.filePath, 'utf8');
      
      const connector = new JsPluginConnector({
        metadata: info.metadata,
        source,
        pluginId
      });

      this._connectors.set(pluginId, connector);
      if (typeof this._registry.registerJsPlugin === 'function') {
        await this._registry.registerJsPlugin(connector);
      }

      logger.info(`[JsPluginManager] Registered plugin: ${pluginId}`);
    } catch (e) {
      logger.error(`[JsPluginManager] Failed to create connector for ${pluginId}:`, e);
    }
  }

  /**
   * Persist plugin sidecar JSON (sourceUrl, enabled, stats) — mirrors mobile SharedPreferences persistence.
   */
  async _persistInfo(info) {
    try {
      const pluginsDir = await this._getPluginsDirectory();
      const pluginId = info.metadata.id;
      const sidecarPath = this._pluginSidecarPath(pluginsDir, pluginId);
      const payload = {
        metadata: info.metadata,
        filePath: info.filePath,
        isEnabled: Boolean(info.isEnabled),
        installedAt: info.installedAt || new Date().toISOString(),
        sourceUrl: info.sourceUrl && String(info.sourceUrl).trim() ? String(info.sourceUrl).trim() : null,
        errorCount: Math.max(0, Math.floor(Number(info.errorCount) || 0)),
        autoDisabled: Boolean(info.autoDisabled),
        stats: info.stats && typeof info.stats === 'object' ? info.stats : this._defaultStats(),
        ...(info.lastUsedAt ? { lastUsedAt: info.lastUsedAt } : {}),
      };
      await this._writeFileAtomic(sidecarPath, JSON.stringify(payload, null, 2));
    } catch (e) {
      logger.warn('[JsPluginManager] Failed to persist plugin meta:', e);
    }
  }

  /**
   * Internal: get plugins directory
   */
  async _getPluginsDirectory() {
    const userDataPath = app.getPath('userData');
    return path.join(userDataPath, this._pluginsDirName);
  }
}

// Singleton instance
const instance = new JsPluginManager();

module.exports = instance;
