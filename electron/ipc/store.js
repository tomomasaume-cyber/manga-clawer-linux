'use strict';

const { app, ipcMain } = require('electron');
const path = require('path');
const { createPersistentStore } = require('../lib/shared/persistentStore');

const {
  removeHandlerSafe: guardRemoveHandlerSafe,
  removeListenersSafe: guardRemoveListenersSafe,
} = require('./ipcGuards');

const removeHandlerSafe = (channel) => guardRemoveHandlerSafe(ipcMain, channel);
const removeListenersSafe = (channel) => guardRemoveListenersSafe(ipcMain, channel);

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_KEY_LENGTH = 256;
const MAX_ENTRIES = 500;
const MAX_VALUE_BYTES = 5 * 1024 * 1024;
const MAX_BATCH_BYTES = 10 * 1024 * 1024;

function isValidStoreKey(key) {
  if (typeof key !== 'string' || CONTROL_CHAR_RE.test(key)) return false;
  const trimmed = key.trim();
  if (!trimmed || key.length > MAX_KEY_LENGTH) return false;
  return !FORBIDDEN_KEYS.has(trimmed);
}

function sanitizeValue(val, depth = 0) {
  if (depth > 16 || val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) {
    return val.map((item) => sanitizeValue(item, depth + 1));
  }
  const clean = {};
  for (const key of Object.keys(val)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    clean[key] = sanitizeValue(val[key], depth + 1);
  }
  return clean;
}

function estimateJsonBytes(val) {
  try {
    const serialized = JSON.stringify(val === undefined ? null : val);
    return Buffer.byteLength(serialized || 'null', 'utf8');
  } catch {
    return Infinity;
  }
}

function validateAndSanitizeEntries(entries) {
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
    return { ok: false, error: 'Entries phải là object.' };
  }
  const keys = Object.keys(entries);
  if (keys.length > MAX_ENTRIES) {
    return { ok: false, error: 'Số lượng keys vượt quá giới hạn.' };
  }
  const clean = {};
  for (const key of keys) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (!isValidStoreKey(key)) {
      return { ok: false, error: 'Key lưu trữ không hợp lệ.' };
    }
    clean[key] = sanitizeValue(entries[key]);
  }
  if (estimateJsonBytes(clean) > MAX_BATCH_BYTES) {
    return { ok: false, error: 'Dung lượng dữ liệu lưu vượt quá giới hạn.' };
  }
  return { ok: true, entries: clean };
}

function registerStoreIpc(ipc_context) {
  const store = createPersistentStore(() => path.join(app.getPath('userData'), 'store'));

  removeHandlerSafe('store:getAll');
  ipcMain.handle('store:getAll', () => {
    try {
      return { ok: true, data: store.getAll() };
    } catch (err) {
      return { ok: false, data: {}, error: String(err?.message || err) };
    }
  });

  removeHandlerSafe('store:get');
  ipcMain.handle('store:get', (_event, key) => {
    if (!isValidStoreKey(key)) {
      return { ok: false, value: null, error: 'Key không hợp lệ.' };
    }
    try {
      return { ok: true, value: store.get(key) };
    } catch (err) {
      return { ok: false, value: null, error: String(err?.message || err) };
    }
  });

  removeHandlerSafe('store:set');
  ipcMain.handle('store:set', (_event, payload = {}) => {
    try {
      const { key, value } = payload && typeof payload === 'object' ? payload : {};
      if (!isValidStoreKey(key)) {
        return { ok: false, error: 'Key không hợp lệ.' };
      }
      const cleanVal = sanitizeValue(value);
      if (estimateJsonBytes(cleanVal) > MAX_VALUE_BYTES) {
        return { ok: false, error: 'Giá trị vượt quá giới hạn kích thước.' };
      }
      return store.set(key, cleanVal);
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  });

  removeHandlerSafe('store:remove');
  ipcMain.handle('store:remove', (_event, key) => {
    if (!isValidStoreKey(key)) {
      return { ok: false, error: 'Key không hợp lệ.' };
    }
    try {
      return store.remove(key);
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  });

  removeHandlerSafe('store:setMany');
  ipcMain.handle('store:setMany', (_event, entries) => {
    const validated = validateAndSanitizeEntries(entries);
    if (!validated.ok) {
      return { ok: false, error: validated.error };
    }
    try {
      return store.setMany(validated.entries);
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  });

  removeListenersSafe('store:flushSync');
  ipcMain.on('store:flushSync', (event, entries) => {
    const validated = validateAndSanitizeEntries(entries);
    if (!validated.ok) {
      event.returnValue = { ok: false, error: validated.error };
      return;
    }
    try {
      event.returnValue = store.setMany(validated.entries);
    } catch (err) {
      event.returnValue = { ok: false, error: String(err?.message || err) };
    }
  });
}

module.exports = { registerStoreIpc };
