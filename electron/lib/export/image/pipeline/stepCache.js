'use strict';

const crypto = require('crypto');

const DEFAULT_MAX_ENTRIES = 30;
const DEFAULT_MAX_BYTES = 192 * 1024 * 1024;

function hashParts(parts) {
  const list = Array.isArray(parts) ? parts : [parts];
  const encoded = list
    .map((part) => {
      const str = String(part ?? '');
      return `${str.length}:${str}`;
    })
    .join('\u0001');
  return crypto.createHash('sha1').update(encoded).digest('hex');
}

function sizeOf(value) {
  if (!value || !Array.isArray(value.frames)) return 0;
  return value.frames.reduce((sum, f) => {
    const rawLen = f?.data?.length ?? f?.data?.byteLength;
    const n = Number(rawLen);
    return Number.isFinite(n) && n > 0 ? sum + n : sum;
  }, 0);
}

function normalizeLimit(val, fallback) {
  if (val === undefined) return fallback;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

function createStepCache(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const limitEntries = normalizeLimit(opts.maxEntries, DEFAULT_MAX_ENTRIES);
  const limitBytes = normalizeLimit(opts.maxBytes, DEFAULT_MAX_BYTES);
  const map = new Map();
  let bytes = 0;

  return {
    get(key) {
      if (!map.has(key)) return undefined;
      const record = map.get(key);
      map.delete(key);
      map.set(key, record);
      return record.value;
    },
    set(key, value) {
      if (map.has(key)) {
        const existing = map.get(key);
        bytes = Math.max(0, bytes - (existing?.entryBytes || 0));
        map.delete(key);
      }
      if (limitEntries === 0 || limitBytes === 0) return;

      const entryBytes = sizeOf(value);
      if (entryBytes > limitBytes) return;

      map.set(key, { value, entryBytes });
      bytes += entryBytes;
      while ((map.size > limitEntries || bytes > limitBytes) && map.size > 0) {
        const oldestKey = map.keys().next().value;
        const oldestRecord = map.get(oldestKey);
        bytes = Math.max(0, bytes - (oldestRecord?.entryBytes || 0));
        map.delete(oldestKey);
      }
    },
    clear() {
      map.clear();
      bytes = 0;
    },
    get size() {
      return map.size;
    },
    get bytes() {
      return bytes;
    },
  };
}

module.exports = { hashParts, createStepCache };
