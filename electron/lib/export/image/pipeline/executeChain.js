'use strict';

const { getAction, resolveStepParams } = require('./actionRegistry');
const { hashParts } = require('./stepCache');

async function executeChain(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const baseFrame = opts.baseFrame;
  const actions = Array.isArray(opts.actions) ? opts.actions : [];
  const fileOverrides = opts.fileOverrides && typeof opts.fileOverrides === 'object' ? opts.fileOverrides : {};
  const cache =
    opts.cache && typeof opts.cache.get === 'function' && typeof opts.cache.set === 'function'
      ? opts.cache
      : null;
  const cacheBase = typeof opts.cacheBase === 'string' ? opts.cacheBase : String(opts.cacheBase ?? '');
  const isCancelled = typeof opts.isCancelled === 'function' ? opts.isCancelled : () => false;
  const context = opts.context && typeof opts.context === 'object' ? opts.context : {};

  let frames = [baseFrame];
  const stepInfos = [];
  const parts = [cacheBase];
  const rawStop =
    opts.stopBefore === undefined || opts.stopBefore === null ? actions.length : Number(opts.stopBefore);
  const end = Number.isFinite(rawStop)
    ? Math.max(0, Math.min(Math.trunc(rawStop), actions.length))
    : actions.length;

  for (let i = 0; i < end; i++) {
    if (isCancelled()) throw new Error('CANCELLED');
    const action = actions[i];
    const def = action && typeof action === 'object' ? getAction(action.type) : null;
    if (!def) continue;

    const { enabled, params } = resolveStepParams(action, fileOverrides[action.id]);
    parts.push(JSON.stringify([action.type, enabled, params, context.pageNumber]));
    if (!enabled) {
      stepInfos.push({ skipped: true });
      continue;
    }
    const key = cache ? hashParts(parts) : null;
    const hit = key ? cache.get(key) : undefined;
    if (hit) {
      frames = hit.frames;
      stepInfos.push(hit.info);
      continue;
    }
    const res = await def.apply(frames, params, context);
    frames = res.frames;
    const info = { frames: res.info };
    if (key) cache.set(key, { frames, info });
    stepInfos.push(info);
  }
  return { frames, stepInfos };
}

module.exports = { executeChain };
