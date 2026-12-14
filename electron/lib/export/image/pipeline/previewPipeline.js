'use strict';

const fs = require('fs');
const path = require('path');
const { frameFromInput, requireSharp, toSharp } = require('./frame');
const { normalizeActions } = require('./actionRegistry');
const { executeChain } = require('./executeChain');
const { encodeFrame } = require('./encodeOutput');
const { createStepCache } = require('./stepCache');
const { resolvePageNumber } = require('./pageNumber');

const MAX_PREVIEW_FILE_BYTES = 100 * 1024 * 1024;
const MIN_PREVIEW_SIZE = 64;
const MAX_PREVIEW_SIZE = 4096;
const DEFAULT_PREVIEW_SIZE = 1200;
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

const defaultCache = createStepCache();

function clampMaxSize(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_PREVIEW_SIZE;
  return Math.max(MIN_PREVIEW_SIZE, Math.min(MAX_PREVIEW_SIZE, Math.round(n)));
}

async function loadBaseFrame(filePath, maxSize, cache) {
  if (typeof filePath !== 'string' || CONTROL_CHAR_RE.test(filePath) || !filePath.trim()) {
    throw new Error('INVALID_FILE_PATH');
  }
  const cleanPath = filePath.trim();
  if (await hasUnsafeParentDir(cleanPath)) {
    throw new Error('UNSUPPORTED_FILE');
  }
  const stat = await fs.promises.lstat(cleanPath);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('UNSUPPORTED_FILE');
  }
  if (stat.size > MAX_PREVIEW_FILE_BYTES) {
    throw new Error('FILE_TOO_LARGE');
  }
  const cacheBase = `${cleanPath}|${stat.mtimeMs}|${stat.size}|${maxSize}`;
  const baseKey = `base|${cacheBase}`;
  let hit = cache.get(baseKey);
  if (!hit) {
    const frame = await frameFromInput(await fs.promises.readFile(cleanPath), { maxSize });
    hit = { frames: [frame], info: null };
    cache.set(baseKey, hit);
  }
  return { baseFrame: hit.frames[0], cacheBase, originalSize: stat.size };
}

async function composeFrames(frames, gap = 8) {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error('NO_FRAMES');
  }
  if (frames.length === 1) {
    let single = toSharp(frames[0]);
    if (frames[0].info.channels === 4) single = single.flatten({ background: { r: 255, g: 255, b: 255 } });
    return single.jpeg({ quality: 85 }).toBuffer();
  }
  const sharp = requireSharp();
  const width = frames.reduce((sum, f) => sum + f.info.width, 0) + gap * (frames.length - 1);
  const height = Math.max(...frames.map((f) => f.info.height));
  const layers = [];
  let left = 0;
  for (const f of frames) {
    layers.push({ input: f.data, raw: f.info, left, top: 0 });
    left += f.info.width + gap;
  }
  return sharp({ create: { width, height, channels: 3, background: { r: 32, g: 32, b: 32 } } })
    .composite(layers)
    .jpeg({ quality: 85 })
    .toBuffer();
}

async function previewPipeline(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const rawFilePath = opts.filePath;
  if (typeof rawFilePath !== 'string' || CONTROL_CHAR_RE.test(rawFilePath) || !rawFilePath.trim()) {
    throw new Error('INVALID_FILE_PATH');
  }
  const filePath = rawFilePath.trim();

  const actions = opts.actions;
  const safeOverrides = opts.fileOverrides && typeof opts.fileOverrides === 'object' ? opts.fileOverrides : {};
  const upToStep = opts.upToStep ?? null;
  const mode = opts.mode || 'final';
  const frameIndex = opts.frameIndex ?? null;
  const fileIndex = opts.fileIndex ?? null;
  const explicitPageNumber = opts.pageNumber ?? null;
  const safeOutput = opts.output && typeof opts.output === 'object' ? opts.output : {};
  const safeMaxSize = clampMaxSize(opts.maxSize);
  const safeCache =
    opts.cache && typeof opts.cache.get === 'function' && typeof opts.cache.set === 'function'
      ? opts.cache
      : defaultCache;

  const normalized = normalizeActions(actions);
  const pageNumber = Number.isInteger(explicitPageNumber)
    ? explicitPageNumber
    : resolvePageNumber(filePath, fileIndex);
  const context = { pageNumber, filePath, fileIndex };
  const { baseFrame, cacheBase: rawCacheBase, originalSize } = await loadBaseFrame(filePath, safeMaxSize, safeCache);
  const cacheBase = `${rawCacheBase}|p${pageNumber}`;
  const hasStep = Number.isInteger(upToStep) && upToStep >= 0 && upToStep < normalized.length;
  const isStepInput = mode === 'stepInput' && hasStep;
  const isStepOutput = mode === 'stepOutput' && hasStep;

  const through = await executeChain({
    baseFrame,
    actions: normalized,
    fileOverrides: safeOverrides,
    stopBefore: hasStep && (isStepInput || isStepOutput) ? upToStep + 1 : normalized.length,
    cache: safeCache,
    cacheBase,
    context,
  });
  let frames = through.frames;
  if (isStepInput) {
    frames = (await executeChain({
      baseFrame,
      actions: normalized,
      fileOverrides: safeOverrides,
      stopBefore: upToStep,
      cache: safeCache,
      cacheBase,
      context,
    })).frames;
  }
  if (Number.isInteger(frameIndex) && frames[frameIndex]) frames = [frames[frameIndex]];

  const safeScale = Number.isFinite(baseFrame.scale) && baseFrame.scale > 0 ? baseFrame.scale : 1;
  const image = await composeFrames(frames);
  const result = {
    ok: true,
    dataUrl: `data:image/jpeg;base64,${image.toString('base64')}`,
    frames: frames.map((f) => ({ suffix: f.suffix, width: f.info.width, height: f.info.height })),
    scale: baseFrame.scale,
    sourceWidth: Math.round(baseFrame.info.width / safeScale),
    sourceHeight: Math.round(baseFrame.info.height / safeScale),
    stepInfo: isStepInput || isStepOutput ? through.stepInfos[upToStep] || null : null,
    stepInfos: through.stepInfos,
  };

  if (!isStepInput && !isStepOutput) {
    let bytes = 0;
    const scaledBudget = originalSize ? originalSize * (safeScale * safeScale) : null;
    for (const f of frames) bytes += (await encodeFrame(f, safeOutput, path.extname(filePath), scaledBudget)).buffer.length;
    result.estimatedBytes = Math.round(bytes / (safeScale * safeScale));
  }
  return result;
}

module.exports = { previewPipeline, composeFrames, defaultCache, MAX_PREVIEW_FILE_BYTES };
