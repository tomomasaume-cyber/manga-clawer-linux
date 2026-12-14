'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const REDACTED = '[REDACTED]';
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_DAYS = 7;
const MAX_READ_BYTES = 10 * 1024 * 1024;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const DARWIN_SYSTEM_SYMLINK_PARENTS = new Set(['/var', '/tmp', '/etc']);

function hasUnsafeParentDir(targetPath) {
  let cur = path.dirname(path.resolve(targetPath));
  while (true) {
    if (!((process.platform === 'darwin' || os.type() === 'Darwin') && DARWIN_SYSTEM_SYMLINK_PARENTS.has(cur))) {
      try {
        const st = fs.lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) return true;
      } catch (err) {
        if (!err || err.code !== 'ENOENT') return true;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

function isSymlinkSync(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function isSafeRegularDirSync(dirPath) {
  try {
    const st = fs.lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory() && !hasUnsafeParentDir(dirPath);
  } catch {
    return false;
  }
}

const SENSITIVE_OBJECT_KEYS = new Set([
  'cookie',
  'cookies',
  'authorization',
  'token',
  'accesstoken',
  'refreshtoken',
  'password',
  'passwd',
  'apikey',
  'secret',
  'servicerolekey',
  'clientsecret',
]);

/**
 * Redact known secret patterns from free-form log text without corrupting normal URLs or paths.
 * @param {string} input
 * @returns {string}
 */
function redactSensitiveText(input) {
  let out = String(input ?? '');
  if (!out) return out;

  // <private>...</private> spans
  out = out.replace(/<private>[\s\S]*?<\/private>/gi, REDACTED);

  // Authorization: Bearer <token> or standalone Bearer <token>
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi, `$1${REDACTED}`);

  // Cookie / Set-Cookie header lines
  out = out.replace(/\b(Set-Cookie|Cookie)\s*:\s*[^\r\n]*/gi, `$1: ${REDACTED}`);

  // Named cookies like cf_clearance=...
  out = out.replace(/\b(cf_clearance|__cf_bm|session_id|PHPSESSID)=([^\s;&]+)/gi, `$1=${REDACTED}`);

  // Query string or key=value pairs for secrets
  out = out.replace(
    /([?&]|\b)(api_?key|access_?token|refresh_?token|token|password|passwd|secret|client_secret|authorization)=([^\s&\r\n"']+)/gi,
    `$1$2=${REDACTED}`
  );

  // JWT tokens (header.payload.signature)
  out = out.replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}\b/g, REDACTED);

  // Common provider API key prefixes (OpenAI, Google API, Google OAuth, GitHub, AWS)
  out = out.replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, REDACTED);
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, REDACTED);
  out = out.replace(/\bya29\.[0-9A-Za-z\-_]{10,}\b/g, REDACTED);
  out = out.replace(/\bgh[pousr]_[0-9A-Za-z_]{16,}\b/g, REDACTED);
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, REDACTED);

  return out;
}

function isSensitiveKey(key) {
  const normalized = String(key || '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .toLowerCase();
  return SENSITIVE_OBJECT_KEYS.has(normalized);
}

/**
 * Deeply clone and redact sensitive fields from arbitrary objects/errors safely.
 * @param {any} value
 * @param {WeakSet<object>} [seen]
 * @returns {any}
 */
function redactSensitiveObject(value, seen = new WeakSet(), depth = 0) {
  if (depth > 20) return '[MaxDepth]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactSensitiveText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value !== 'object') return redactSensitiveText(String(value));

  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (value instanceof Error) {
    return {
      name: value.name || 'Error',
      message: redactSensitiveText(value.message || ''),
      stack: redactSensitiveText(value.stack || ''),
    };
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveObject(item, seen, depth + 1));
  }

  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (isSensitiveKey(k)) {
      out[k] = REDACTED;
    } else {
      out[k] = redactSensitiveObject(v, seen, depth + 1);
    }
  }
  return out;
}

function formatDateStamp(date) {
  const iso = date.toISOString();
  return iso.slice(0, 10);
}

function formatExtraData(data) {
  if (data === undefined) return '';
  if (typeof data === 'string') {
    const clean = redactSensitiveText(data);
    return clean ? ` ${clean}` : '';
  }
  try {
    const clean = redactSensitiveObject(data);
    return ` ${JSON.stringify(clean)}`;
  } catch {
    return ` ${redactSensitiveText(String(data))}`;
  }
}

/**
 * Create a rolling, daily-partitioned file logger inside `resolveLogsDir()`.
 *
 * @param {string | (() => string)} resolveLogsDir
 * @param {{ now?: () => Date, maxFileBytes?: number, maxDays?: number }} [opts]
 */
function createDiagnosticLogger(resolveLogsDir, opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const nowFn = typeof safeOpts.now === 'function' ? safeOpts.now : () => new Date();
  const maxFileBytes =
    Number.isFinite(Number(safeOpts.maxFileBytes)) && Number(safeOpts.maxFileBytes) > 0
      ? Math.floor(Number(safeOpts.maxFileBytes))
      : DEFAULT_MAX_FILE_BYTES;
  const maxDays =
    Number.isFinite(Number(safeOpts.maxDays)) && Number(safeOpts.maxDays) > 0
      ? Math.floor(Number(safeOpts.maxDays))
      : DEFAULT_MAX_DAYS;

  function getLogsDir() {
    try {
      const raw = typeof resolveLogsDir === 'function' ? resolveLogsDir() : resolveLogsDir;
      if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return '';
      const trimmed = raw.trim();
      return trimmed ? path.resolve(trimmed) : '';
    } catch {
      return '';
    }
  }

  function ensureLogsDir() {
    const dir = getLogsDir();
    if (!dir || hasUnsafeParentDir(dir)) return '';
    try {
      const st = fs.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) return '';
    } catch (err) {
      if (!err || err.code !== 'ENOENT') return '';
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch {
        return '';
      }
    }
    if (!isSafeRegularDirSync(dir)) return '';
    return dir;
  }

  function canAppendLogFile(filePath) {
    try {
      const st = fs.lstatSync(filePath);
      return !st.isSymbolicLink() && st.isFile() && st.size < maxFileBytes;
    } catch (err) {
      return Boolean(err && err.code === 'ENOENT');
    }
  }

  function resolveWritableLogPath(dir, dateStamp) {
    const baseName = `app-${dateStamp}.log`;
    const basePath = path.join(dir, baseName);
    if (canAppendLogFile(basePath)) {
      return basePath;
    }

    for (let idx = 1; idx < 1000; idx += 1) {
      const partPath = path.join(dir, `app-${dateStamp}.${idx}.log`);
      if (canAppendLogFile(partPath)) {
        return partPath;
      }
    }
    const fallbackPath = path.join(dir, `app-${dateStamp}.999.log`);
    try {
      const st = fs.lstatSync(fallbackPath);
      if (st.isSymbolicLink() || !st.isFile()) return '';
    } catch (err) {
      if (!err || err.code !== 'ENOENT') return '';
    }
    return fallbackPath;
  }

  function write(level = 'info', message = '', data = undefined) {
    try {
      const dir = ensureLogsDir();
      if (!dir) return false;
      const now = nowFn();
      const dateStamp = formatDateStamp(now);
      const targetPath = resolveWritableLogPath(dir, dateStamp);
      if (!targetPath || hasUnsafeParentDir(targetPath) || !isSafeRegularDirSync(dir) || isSymlinkSync(targetPath)) return false;
      try {
        const st = fs.lstatSync(targetPath);
        if (st.isSymbolicLink() || !st.isFile()) return false;
      } catch (err) {
        if (!err || err.code !== 'ENOENT') return false;
      }
      const cleanLevel =
        String(level || 'info')
          .toUpperCase()
          .replace(/[^A-Z0-9_-]/g, '')
          .slice(0, 24) || 'INFO';
      const cleanMessage = redactSensitiveText(String(message ?? '')).replace(/[\r\n]+/g, ' ');
      const extra = formatExtraData(data).replace(/[\r\n]+/g, ' ');
      const line = `${now.toISOString()} [${cleanLevel}] ${cleanMessage}${extra}\n`;
      fs.appendFileSync(targetPath, line, { encoding: 'utf8', mode: 0o600 });
      return true;
    } catch {
      return false;
    }
  }

  function listLogFiles() {
    const dir = getLogsDir();
    if (!dir || !isSafeRegularDirSync(dir)) return [];
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      const files = [];
      for (const entry of entries) {
        if (!entry.isFile() || entry.isSymbolicLink()) continue;
        if (!/^app-\d{4}-\d{2}-\d{2}(?:\.\d+)?\.log$/.test(entry.name)) continue;
        const fullPath = path.join(dir, entry.name);
        try {
          const st = fs.lstatSync(fullPath);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          files.push({
            name: entry.name,
            path: fullPath,
            sizeBytes: st.size,
            mtimeMs: st.mtimeMs,
          });
        } catch {
          /* ignore stat race */
        }
      }
      files.sort((a, b) => a.name.localeCompare(b.name));
      return files;
    } catch {
      return [];
    }
  }

  function pruneOldLogs(overrideMaxDays = maxDays) {
    const dir = getLogsDir();
    if (!dir || !isSafeRegularDirSync(dir)) return [];
    const retentionMs = Math.max(1, Number(overrideMaxDays) || maxDays) * 24 * 60 * 60 * 1000;
    const cutoffMs = nowFn().getTime() - retentionMs;
    const removed = [];
    for (const file of listLogFiles()) {
      if (file.mtimeMs < cutoffMs) {
        try {
          const st = fs.lstatSync(file.path);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          fs.unlinkSync(file.path);
          removed.push(file.name);
        } catch {
          /* ignore */
        }
      }
    }
    return removed;
  }

  function readRecentLogs(readOpts = {}) {
    const { maxBytes = 256 * 1024 } = readOpts && typeof readOpts === 'object' ? readOpts : {};
    const limit = Math.min(MAX_READ_BYTES, Math.max(1024, Number(maxBytes) || 256 * 1024));
    const files = listLogFiles();
    if (files.length === 0) return '';

    const chunks = [];
    let remaining = limit;
    for (let i = files.length - 1; i >= 0 && remaining > 0; i -= 1) {
      let fd = null;
      try {
        const st = fs.lstatSync(files[i].path);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        const fileSize = Number(st.size) || 0;
        if (fileSize <= 0) continue;
        const toRead = Math.min(fileSize, remaining);
        const startPos = fileSize - toRead;
        const buf = Buffer.alloc(toRead);
        fd = fs.openSync(files[i].path, 'r');
        const bytesRead = fs.readSync(fd, buf, 0, toRead, startPos);
        const content = buf.slice(0, bytesRead).toString('utf8');
        if (!content) continue;
        chunks.unshift(content);
        remaining -= bytesRead;
      } catch {
        /* ignore unreadable file */
      } finally {
        if (fd !== null) {
          try {
            fs.closeSync(fd);
          } catch {}
        }
      }
    }
    return redactSensitiveText(chunks.join('\n'));
  }

  function getInfo() {
    const files = listLogFiles();
    const totalBytes = files.reduce((acc, f) => acc + (Number(f.sizeBytes) || 0), 0);
    return {
      logsDir: getLogsDir(),
      files,
      totalBytes,
    };
  }

  function buildDiagnosticBundle(bundleOpts = {}) {
    const { appInfo = {}, settingsSummary = {}, maxLogBytes = 256 * 1024 } =
      bundleOpts && typeof bundleOpts === 'object' ? bundleOpts : {};
    const safeAppInfo = appInfo && typeof appInfo === 'object' ? appInfo : {};
    const info = getInfo();
    return {
      schemaVersion: 1,
      generatedAt: nowFn().toISOString(),
      app: redactSensitiveObject({
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        osRelease: os.release(),
        ...safeAppInfo,
      }),
      settings: redactSensitiveObject(settingsSummary),
      logs: {
        logsDir: info.logsDir,
        files: info.files.map(({ name, sizeBytes, mtimeMs }) => ({
          name,
          sizeBytes,
          updatedAt: new Date(mtimeMs).toISOString(),
        })),
        totalBytes: info.totalBytes,
        recent: readRecentLogs({ maxBytes: maxLogBytes }),
      },
    };
  }

  return {
    getLogsDir,
    ensureLogsDir,
    write,
    listLogFiles,
    pruneOldLogs,
    readRecentLogs,
    getInfo,
    buildDiagnosticBundle,
  };
}

module.exports = {
  REDACTED,
  MAX_READ_BYTES,
  redactSensitiveText,
  redactSensitiveObject,
  createDiagnosticLogger,
};
