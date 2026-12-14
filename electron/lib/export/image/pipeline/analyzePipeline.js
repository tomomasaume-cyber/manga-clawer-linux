'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { frameFromInput } = require('./frame');
const { normalizeActions } = require('./actionRegistry');
const { executeChain } = require('./executeChain');
const { resolvePageNumber } = require('./pageNumber');

const MAX_ANALYZE_FILE_BYTES = 100 * 1024 * 1024;
const MAX_CONCURRENCY = 32;
const MIN_ANALYZE_SIZE = 64;
const MAX_ANALYZE_SIZE = 4096;
const DEFAULT_ANALYZE_SIZE = 800;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DARWIN_SYSTEM_SYMLINK_PARENTS = new Set(['/var', '/tmp', '/etc']);

async function hasUnsafeParentDir(targetPath) {
  let cur = path.dirname(path.resolve(targetPath));
  while (true) {
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    if (process.platform === 'darwin' && DARWIN_SYSTEM_SYMLINK_PARENTS.has(cur)) {
      cur = parent;
      continue;
    }
    try {
      const st = await fs.promises.lstat(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return true;
    } catch (err) {
      if (err && err.code !== 'ENOENT') return true;
    }
    cur = parent;
  }
}

function clampMaxSize(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_ANALYZE_SIZE;
  return Math.max(MIN_ANALYZE_SIZE, Math.min(MAX_ANALYZE_SIZE, Math.round(n)));
}

function summarizeSteps(actions, stepInfos) {
  const badges = { skewAngle: null, hasBorder: false, isDoublePage: false };
  if (!Array.isArray(actions) || !Array.isArray(stepInfos)) return badges;
  actions.forEach((action, i) => {
    const info = stepInfos[i];
    if (!info || info.skipped || !Array.isArray(info.frames)) return;
    for (const f of info.frames) {
      if (action && action.type === 'deskew' && badges.skewAngle === null && f.applied) badges.skewAngle = f.angle;
      if (action && action.type === 'crop' && f.trimmed) badges.hasBorder = true;
      if (action && action.type === 'splitPage' && f.willSplit) badges.isDoublePage = true;
    }
  });
  return badges;
}

async function analyzePipeline(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const files = Array.isArray(opts.files)
    ? opts.files.filter((f) => f && typeof f === 'object' && typeof f.absolutePath === 'string' && f.absolutePath.trim())
    : [];
  const overrides = opts.overrides && typeof opts.overrides === 'object' ? opts.overrides : {};
  const safeMaxSize = clampMaxSize(opts.maxSize);
  const progressFn = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const cancelledFn = typeof opts.isCancelled === 'function' ? opts.isCancelled : () => false;

  const normalized = normalizeActions(opts.actions);
  if (normalized.length === 0) {
    return {
      ok: true,
      results: files.map((file) => ({
        absolutePath: file.absolutePath,
        ok: true,
        badges: { skewAngle: null, hasBorder: false, isDoublePage: false },
        outputCount: 1,
        outputWidth: file.width || null,
        outputHeight: file.height || null,
      })),
      cancelled: Boolean(cancelledFn()),
    };
  }
  const results = new Array(files.length);
  const total = files.length;
  let completed = 0;
  let next = 0;

  async function worker() {
    while (!cancelledFn()) {
      const index = next++;
      if (index >= total) return;
      const file = files[index];
      try {
        if (CONTROL_CHAR_RE.test(file.absolutePath) || (await hasUnsafeParentDir(file.absolutePath))) {
          throw new Error('UNSUPPORTED_FILE');
        }
        const st = await fs.promises.lstat(file.absolutePath);
        if (!st || st.isSymbolicLink() || !st.isFile()) {
          throw new Error('UNSUPPORTED_FILE');
        }
        if (st.size > MAX_ANALYZE_FILE_BYTES) {
          throw new Error('FILE_TOO_LARGE');
        }
        const baseFrame = await frameFromInput(await fs.promises.readFile(file.absolutePath), { maxSize: safeMaxSize });
        const pageNumber = resolvePageNumber(file.absolutePath, index);
        const fileOverrides = Object.prototype.hasOwnProperty.call(overrides, file.absolutePath)
          ? overrides[file.absolutePath]
          : {};
        const { frames, stepInfos } = await executeChain({
          baseFrame,
          actions: normalized,
          fileOverrides,
          isCancelled: cancelledFn,
          context: { pageNumber, filePath: file.absolutePath, fileIndex: index },
        });
        const firstFrame = Array.isArray(frames) && frames[0] ? frames[0] : baseFrame;
        const safeScale = Number.isFinite(baseFrame.scale) && baseFrame.scale > 0 ? baseFrame.scale : 1;
        results[index] = {
          absolutePath: file.absolutePath,
          ok: true,
          badges: summarizeSteps(normalized, stepInfos),
          outputCount: Array.isArray(frames) ? frames.length : 1,
          outputWidth: Math.round(firstFrame.info.width / safeScale),
          outputHeight: Math.round(firstFrame.info.height / safeScale),
        };
      } catch (err) {
        if (String(err?.message) === 'CANCELLED') return;
        results[index] = { absolutePath: file.absolutePath, ok: false, error: String(err?.message || err) };
      }
      completed += 1;
      progressFn({
        phase: 'analyze',
        current: completed,
        total,
        file: file.relativePath || path.basename(file.absolutePath),
        status: results[index].ok ? 'done' : 'failed',
      });
    }
  }

  const defaultConcurrency = Math.max(4, Math.min(16, os.cpus().length || 4));
  const rawConc = Number(opts.concurrency);
  const targetConc = Number.isFinite(rawConc) && rawConc > 0
    ? Math.min(MAX_CONCURRENCY, Math.round(rawConc))
    : defaultConcurrency;
  const workers = Math.max(1, Math.min(targetConc, total || 1));
  await Promise.all(Array.from({ length: workers }, worker));
  return { ok: true, results: results.filter(Boolean), cancelled: Boolean(cancelledFn()) };
}

module.exports = { analyzePipeline, summarizeSteps, MAX_ANALYZE_FILE_BYTES };
