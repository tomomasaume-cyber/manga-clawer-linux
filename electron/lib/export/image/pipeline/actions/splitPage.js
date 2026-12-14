// electron/lib/export/image/pipeline/actions/splitPage.js
'use strict';

const { shouldSplit, findOptimalSplitColumn } = require('../../splitDoublePage');
const { toSharp, fromSharp, extractFrame, childSuffix, clampInt } = require('../frame');

const DEFAULTS = { minWidth: 1200, ratioThreshold: 1.15, readingDirection: 'ltr' };

function num(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

function validate(params = {}) {
  const safeParams = params && typeof params === 'object' ? params : {};
  const out = {
    minWidth: num(safeParams.minWidth, 100, 20000, DEFAULTS.minWidth),
    ratioThreshold: num(safeParams.ratioThreshold, 1, 4, DEFAULTS.ratioThreshold),
    readingDirection: safeParams.readingDirection === 'rtl' ? 'rtl' : 'ltr',
  };
  if (safeParams.force === 'split' || safeParams.force === 'keep') out.force = safeParams.force;
  if (safeParams.customSplit && typeof safeParams.customSplit === 'object') {
    const topRatio = num(safeParams.customSplit.topRatio, 0.05, 0.95, 0.5);
    out.customSplit = { topRatio, bottomRatio: num(safeParams.customSplit.bottomRatio, 0.05, 0.95, topRatio) };
  }
  return out;
}

function seamMask(width, height, points) {
  const w = Math.max(1, Math.floor(Number(width) || 1));
  const h = Math.max(1, Math.floor(Number(height) || 1));
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><polygon points="${points}" fill="#ffffff"/></svg>`
  );
}

async function splitFrame(frame, params) {
  const safeParams = validate(params);
  const W = frame?.info?.width || 0;
  const H = frame?.info?.height || 0;
  if (W < 2 || H < 1) return { frames: [frame], info: { willSplit: false, auto: false } };
  const scale = Number.isFinite(frame.scale) && frame.scale > 0 ? frame.scale : 1;
  const auto = shouldSplit(W / scale, H / scale, safeParams.minWidth, safeParams.ratioThreshold);
  const willSplit = safeParams.force === 'split' ? true : safeParams.force === 'keep' ? false : auto;
  if (!willSplit) return { frames: [frame], info: { willSplit: false, auto } };

  let topX;
  let bottomX;
  if (safeParams.customSplit) {
    topX = clampInt(W * safeParams.customSplit.topRatio, 1, W - 1);
    bottomX = clampInt(W * safeParams.customSplit.bottomRatio, 1, W - 1);
  } else {
    const grey = await toSharp(frame).removeAlpha().toColourspace('b-w').raw().toBuffer();
    topX = clampInt(findOptimalSplitColumn(grey, W, H), 1, W - 1);
    bottomX = topX;
  }

  let left;
  let right;
  if (topX === bottomX) {
    left = await extractFrame(frame, { left: 0, top: 0, width: topX, height: H });
    right = await extractFrame(frame, { left: topX, top: 0, width: W - topX, height: H });
  } else {
    const leftWidth = Math.max(topX, bottomX);
    const minX = Math.min(topX, bottomX);
    const rightWidth = W - minX;
    const leftBase = await extractFrame(frame, { left: 0, top: 0, width: leftWidth, height: H });
    const rightBase = await extractFrame(frame, { left: minX, top: 0, width: rightWidth, height: H });
    left = await fromSharp(
      toSharp(leftBase).composite([{ input: seamMask(leftWidth, H, `${topX},0 ${leftWidth},0 ${leftWidth},${H} ${bottomX},${H}`), top: 0, left: 0 }]),
      leftBase
    );
    right = await fromSharp(
      toSharp(rightBase).composite([{ input: seamMask(rightWidth, H, `0,0 ${topX - minX},0 ${bottomX - minX},${H} 0,${H}`), top: 0, left: 0 }]),
      rightBase
    );
  }

  const [first, second] = safeParams.readingDirection === 'rtl' ? [right, left] : [left, right];
  return {
    frames: [
      { ...first, suffix: childSuffix(frame.suffix, 'a') },
      { ...second, suffix: childSuffix(frame.suffix, 'b') },
    ],
    info: { willSplit: true, auto, topRatio: topX / W, bottomRatio: bottomX / W },
  };
}

async function apply(frames, params) {
  if (!Array.isArray(frames) || frames.length === 0) {
    return { frames: [], info: [] };
  }
  const safeParams = validate(params);
  const out = [];
  const info = [];
  for (const frame of frames) {
    if (!frame || !frame.info) continue;
    const res = await splitFrame(frame, safeParams);
    out.push(...res.frames);
    info.push(res.info);
  }
  return { frames: out, info };
}

module.exports = { type: 'splitPage', defaults: DEFAULTS, validate, apply };
