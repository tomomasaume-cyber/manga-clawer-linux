'use strict';

const fs = require('fs');
const path = require('path');
const { ipcMain, dialog, shell } = require('electron');
const { defaultExtrasManager } = require('../lib/extras/ExtrasManager');

let _activeAbortController = null;

const {
  removeHandlerSafe: guardRemoveHandlerSafe,
  resolveLiveWindow,
  showOpenDialogSafe: guardShowOpenDialogSafe,
  sendToSenderSafe,
  ensureSafeDirSync,
} = require('./ipcGuards');

const removeHandlerSafe = (channel) => guardRemoveHandlerSafe(ipcMain, channel);
const showOpenDialogSafe = (win, opts) => guardShowOpenDialogSafe(dialog, win, opts);

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_PATH_LENGTH = 4096;
const MAX_URL_LENGTH = 4096;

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

function registerExtrasIpc(ipc_context) {
  removeHandlerSafe('extras:getStatus');
  ipcMain.handle('extras:getStatus', async () => {
    return defaultExtrasManager.getStatus();
  });

  removeHandlerSafe('extras:openFolder');
  ipcMain.handle('extras:openFolder', async () => {
    try {
      const dir = defaultExtrasManager.getExtrasDir();
      if (!isSafeAbsPath(dir) || isSymlinkOnDisk(dir.trim())) {
        return { ok: false, error: 'Đường dẫn thư mục không hợp lệ' };
      }
      const cleanDir = dir.trim();
      ensureSafeDirSync(cleanDir, 'Đường dẫn thư mục không hợp lệ');
      const err = await shell.openPath(cleanDir);
      return err ? { ok: false, error: err } : { ok: true, path: cleanDir };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  });

  removeHandlerSafe('extras:selectZipFile');
  ipcMain.handle('extras:selectZipFile', async () => {
    const win = resolveLiveWindow(ipc_context?.getMainWindow);
    const { canceled, filePaths } = await showOpenDialogSafe(win, {
      title: 'Chọn file Manga Crawler Extras (.zip)',
      filters: [{ name: 'ZIP Files', extensions: ['zip'] }],
      properties: ['openFile'],
    });
    if (canceled || !filePaths?.length) return { ok: false, canceled: true };
    return { ok: true, filePath: filePaths[0] };
  });

  removeHandlerSafe('extras:installFromZip');
  ipcMain.handle('extras:installFromZip', async (event, payload) => {
    const rawPath = payload?.filePath;
    if (!isSafeAbsPath(rawPath)) {
      return { ok: false, error: 'Đường dẫn file không hợp lệ' };
    }
    const filePath = rawPath.trim();
    if (path.extname(filePath).toLowerCase() !== '.zip') {
      return { ok: false, error: 'Chỉ hỗ trợ file .zip' };
    }
    try {
      const st = fs.lstatSync(filePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return { ok: false, error: 'File không hợp lệ' };
      }
    } catch {
      return { ok: false, error: 'File không tồn tại' };
    }
    try {
      const status = await defaultExtrasManager.installFromZip(filePath, (prog) => {
        sendToSenderSafe(event?.sender, 'extras:progress', prog);
      });
      return { ok: true, status };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  });

  removeHandlerSafe('extras:startDownload');
  ipcMain.handle('extras:startDownload', async (event, payload) => {
    const overrideUrl = payload?.overrideUrl;
    let cleanOverrideUrl;
    if (overrideUrl !== undefined && overrideUrl !== null && overrideUrl !== '') {
      if (!isSafePublicHttpUrl(overrideUrl)) {
        return { ok: false, error: 'URL tải xuống không hợp lệ' };
      }
      cleanOverrideUrl = overrideUrl.trim();
    }
    if (_activeAbortController) {
      try {
        _activeAbortController.abort();
      } catch {
        /* ignore */
      }
    }
    const controller = new AbortController();
    _activeAbortController = controller;

    try {
      const status = await defaultExtrasManager.downloadAndInstall(
        cleanOverrideUrl,
        (prog) => {
          sendToSenderSafe(event?.sender, 'extras:progress', prog);
        },
        controller.signal
      );
      return { ok: true, status };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    } finally {
      if (_activeAbortController === controller) {
        _activeAbortController = null;
      }
    }
  });

  removeHandlerSafe('extras:cancel');
  ipcMain.handle('extras:cancel', async () => {
    if (_activeAbortController) {
      _activeAbortController.abort();
      _activeAbortController = null;
    }
    return { ok: true };
  });

  removeHandlerSafe('extras:delete');
  ipcMain.handle('extras:delete', async () => {
    try {
      const status = defaultExtrasManager.deleteExtras();
      return { ok: true, status };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  });
}

module.exports = { registerExtrasIpc };
