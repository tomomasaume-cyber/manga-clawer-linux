'use strict';

const { ipcMain } = require('electron');
const cookieManager = require('../lib/platform/cookies/cookieManager');
const { openLoginPopupAndGetCookies } = require('../lib/platform/cookies/cookieExtractor');

const { removeHandlerSafe: guardRemoveHandlerSafe } = require('./ipcGuards');

const removeHandlerSafe = (channel) => guardRemoveHandlerSafe(ipcMain, channel);

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SITE_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const MAX_COOKIE_VALUE_LENGTH = 65536;
const MAX_URL_LENGTH = 4096;

function isValidSiteId(raw) {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed || FORBIDDEN_KEYS.has(trimmed)) return false;
  return SITE_ID_RE.test(trimmed);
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

function registerCookiesIpc(ipc_context) {
  removeHandlerSafe('cookie:set');
  ipcMain.handle('cookie:set', (_event, payload) => {
    const siteId = payload?.siteId;
    const cookieValue = payload?.cookieValue;
    if (!isValidSiteId(siteId)) {
      return { ok: false, error: 'siteId không hợp lệ.' };
    }
    if (typeof cookieValue !== 'string' || CONTROL_CHAR_RE.test(cookieValue) || cookieValue.length > MAX_COOKIE_VALUE_LENGTH) {
      return { ok: false, error: 'cookieValue không hợp lệ.' };
    }
    return cookieManager.set(siteId.trim(), cookieValue);
  });

  removeHandlerSafe('cookie:delete');
  ipcMain.handle('cookie:delete', (_event, payload) => {
    const siteId = payload?.siteId;
    if (!isValidSiteId(siteId)) {
      return { ok: false, error: 'siteId không hợp lệ.' };
    }
    return cookieManager.delete(siteId.trim());
  });

  removeHandlerSafe('cookie:getStatus');
  ipcMain.handle('cookie:getStatus', () => {
    return cookieManager.getStatus();
  });

  removeHandlerSafe('cookie:setSendEnabled');
  ipcMain.handle('cookie:setSendEnabled', (_event, payload) => {
    const siteId = payload?.siteId;
    const enabled = payload?.enabled;
    if (!isValidSiteId(siteId)) {
      return { ok: false, error: 'siteId không hợp lệ.' };
    }
    if (typeof enabled !== 'boolean') {
      return { ok: false, error: 'enabled phải là boolean.' };
    }
    return cookieManager.setCookieSendEnabled(siteId.trim(), enabled);
  });

  removeHandlerSafe('cookie:extractCloudflare');
  ipcMain.handle('cookie:extractCloudflare', async (_event, payload) => {
    if (!isSafePublicHttpUrl(payload?.targetUrl)) {
      return { ok: false, error: 'Invalid URL' };
    }
    const rawUrl = payload.targetUrl.trim();
    try {
      const result = await openLoginPopupAndGetCookies(rawUrl);
      const cookies = Array.isArray(result) ? result : result?.cookies || [];
      const loginDetected = Array.isArray(result) ? undefined : Boolean(result?.loginDetected);
      return { ok: true, cookies, loginDetected };
    } catch (error) {
      return { ok: false, error: String(error?.message || error) };
    }
  });
}

module.exports = { registerCookiesIpc };
