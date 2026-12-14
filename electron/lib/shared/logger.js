'use strict';

/**
 * Simple logger utility for production-safe logging
 * Automatically disables debug logs in production builds
 */

const isDev = process.env.NODE_ENV !== 'production' && !process.env.ELECTRON_IS_PACKAGED;

const LogLevel = Object.freeze({
  ERROR: 'error',
  WARN: 'warn',
  INFO: 'info',
  DEBUG: 'debug',
});

const MAX_LOG_STRING_LENGTH = 8192;
const MAX_NAMESPACE_LENGTH = 128;
const MAX_DATA_DEPTH = 6;
const MAX_DATA_ITEMS = 64;

const ANSI_ESCAPE_RE = /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><~]|[\u001b\u009b]\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const PRIVATE_TAG_RE = /<private>[\s\S]*?<\/private>/gi;
const BEARER_OR_BASIC_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const HEADER_SECRET_RE = /\b(Authorization|Proxy-Authorization|Cookie|Set-Cookie|X-Api-Key)\s*:\s*([^\s,;]+)/gi;
const QUERY_SECRET_RE = /([?&](?:api_?key|token|access_token|refresh_token|password|passwd|secret|service_role_key|private_key)=)([^&#\s]+)/gi;
const CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const SENSITIVE_KEY_RE = /^(?:authorization|proxy-?authorization|cookie|set-?cookie|password|passwd|secret|api_?key|access_?token|refresh_?token|service_?role_?key|private_?key|token|credential)$/i;
const FORBIDDEN_OBJ_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

let logSink = null;
let forwardingToSink = false;

function sanitizeLogString(value, maxLen = MAX_LOG_STRING_LENGTH) {
  let text = value === undefined || value === null ? '' : String(value);
  text = text
    .replace(PRIVATE_TAG_RE, '[REDACTED]')
    .replace(ANSI_ESCAPE_RE, '')
    .replace(BEARER_OR_BASIC_RE, '$1 [REDACTED]')
    .replace(HEADER_SECRET_RE, '$1: [REDACTED]')
    .replace(QUERY_SECRET_RE, '$1[REDACTED]')
    .replace(/\r\n|\r|\n/g, ' ')
    .replace(CONTROL_CHAR_RE, '');
  if (text.length > maxLen) {
    return `${text.slice(0, maxLen)}...[truncated]`;
  }
  return text;
}

function sanitizeNamespace(namespace) {
  const clean = sanitizeLogString(namespace, MAX_NAMESPACE_LENGTH)
    .replace(/[\[\]]/g, '')
    .replace(/\s+/g, '_')
    .trim();
  return clean || 'app';
}

function sanitizeLogData(value, seen = new WeakSet(), depth = 0) {
  if (value === undefined) return undefined;
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return value;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (typeof value === 'string') {
    return sanitizeLogString(value);
  }
  if (typeof value === 'symbol' || typeof value === 'function') {
    return `[${typeof value}]`;
  }
  if (Buffer.isBuffer(value)) {
    return `[Buffer(${value.length})]`;
  }
  if (ArrayBuffer.isView(value)) {
    return `[${value.constructor ? value.constructor.name : 'TypedArray'}(${value.byteLength})]`;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? '[Invalid Date]' : value.toISOString();
  }
  if (depth >= MAX_DATA_DEPTH) {
    return '[MaxDepth]';
  }
  if (typeof value === 'object') {
    if (seen.has(value)) {
      return '[Circular]';
    }
    seen.add(value);

    if (value instanceof Error) {
      const outErr = {
        name: sanitizeLogString(value.name || 'Error', 128),
        message: sanitizeLogString(value.message || ''),
      };
      if (value.code !== undefined) {
        outErr.code = sanitizeLogString(value.code, 64);
      }
      return outErr;
    }

    if (Array.isArray(value)) {
      const limit = Math.min(value.length, MAX_DATA_ITEMS);
      const outArr = [];
      for (let i = 0; i < limit; i++) {
        outArr.push(sanitizeLogData(value[i], seen, depth + 1));
      }
      if (value.length > limit) {
        outArr.push(`[+${value.length - limit} more]`);
      }
      return outArr;
    }

    const keys = Object.keys(value);
    const outObj = {};
    const limit = Math.min(keys.length, MAX_DATA_ITEMS);
    for (let i = 0; i < limit; i++) {
      const k = keys[i];
      if (FORBIDDEN_OBJ_KEYS.has(k)) continue;
      const safeKey = sanitizeLogString(k, 128);
      if (SENSITIVE_KEY_RE.test(k)) {
        outObj[safeKey] = '[REDACTED]';
      } else {
        outObj[safeKey] = sanitizeLogData(value[k], seen, depth + 1);
      }
    }
    return outObj;
  }
  return String(value);
}

function attachLogSink(fn) {
  logSink = typeof fn === 'function' ? fn : null;
}

function detachLogSink() {
  logSink = null;
}

function forwardToSink(level, message, data) {
  if (typeof logSink !== 'function' || forwardingToSink) return;
  forwardingToSink = true;
  try {
    logSink(level, message, data);
  } catch {
    /* ignore sink errors */
  } finally {
    forwardingToSink = false;
  }
}

/**
 * Log an error message (always shown)
 * @param {string} message
 * @param {any} data
 */
function error(message, data) {
  const safeMessage = sanitizeLogString(message);
  const safeData = sanitizeLogData(data);
  console.error(`[ERROR] ${safeMessage}`, safeData !== undefined ? safeData : '');
  forwardToSink(LogLevel.ERROR, safeMessage, safeData);
}

/**
 * Log a warning message (always shown)
 * @param {string} message
 * @param {any} data
 */
function warn(message, data) {
  const safeMessage = sanitizeLogString(message);
  const safeData = sanitizeLogData(data);
  console.warn(`[WARN] ${safeMessage}`, safeData !== undefined ? safeData : '');
  forwardToSink(LogLevel.WARN, safeMessage, safeData);
}

/**
 * Log an info message (always shown)
 * @param {string} message
 * @param {any} data
 */
function info(message, data) {
  const safeMessage = sanitizeLogString(message);
  const safeData = sanitizeLogData(data);
  console.info(`[INFO] ${safeMessage}`, safeData !== undefined ? safeData : '');
  forwardToSink(LogLevel.INFO, safeMessage, safeData);
}

/**
 * Log a debug message (only in development)
 * @param {string} message
 * @param {any} data
 */
function debug(message, data) {
  if (isDev) {
    const safeMessage = sanitizeLogString(message);
    const safeData = sanitizeLogData(data);
    console.log(`[DEBUG] ${safeMessage}`, safeData !== undefined ? safeData : '');
    forwardToSink(LogLevel.DEBUG, safeMessage, safeData);
  }
}

/**
 * Create a namespaced logger
 * @param {string} namespace
 * @returns {object} Logger instance with namespace
 */
function createLogger(namespace) {
  const safeNamespace = sanitizeNamespace(namespace);
  return {
    error: (msg, data) => error(`[${safeNamespace}] ${msg}`, data),
    warn: (msg, data) => warn(`[${safeNamespace}] ${msg}`, data),
    info: (msg, data) => info(`[${safeNamespace}] ${msg}`, data),
    debug: (msg, data) => debug(`[${safeNamespace}] ${msg}`, data),
  };
}

module.exports = {
  error,
  warn,
  info,
  debug,
  createLogger,
  attachLogSink,
  detachLogSink,
  LogLevel,
  isDev,
  sanitizeLogString,
  sanitizeLogData,
};
