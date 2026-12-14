'use strict';

const { resolveCropBox } = require('../../cropImage');
const { clampInt, extractFrame } = require('../frame');

const CORNERS = ['topLeft', 'topRight', 'bottomLeft', 'bottomRight'];
const DEFAULTS = {
  cropMode: 'autoTrim',
  pageScope: 'all',
  sampleMode: 'corner',
  sampleCorner: 'topLeft',
  specificColorType: 'black',
  customColorHex: '#000000',
  tolerance: 10,
  edges: { top: true, bottom: true, left: true, right: true },
  margins: { top: 0, bottom: 40, left: 0, right: 0 },
  marginUnit: 'px',
  dpi: 300,
  box: { left: 0, top: 0, width: 800, height: 1200 },
};

function num(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

function normalizeBoxRatio(b) {
  const safe = b && typeof b === 'object' ? b : {};
  const left = num(safe.left, 0, 0.99, 0);
  const top = num(safe.top, 0, 0.99, 0);
  return {
    left,
    top,
    width: num(safe.width, 0.01, 1 - left, 1 - left),
    height: num(safe.height, 0.01, 1 - top, 1 - top),
  };
}

function normalizeBoxPx(box = {}) {
  const safe = box && typeof box === 'object' ? box : {};
  return {
    left: num(safe.left, 0, 100000, 0),
    top: num(safe.top, 0, 100000, 0),
    width: num(safe.width, 1, 100000, 800),
    height: num(safe.height, 1, 100000, 1200),
  };
}

function validate(params = {}) {
  const safeParams = params && typeof params === 'object' ? params : {};
  const edges = safeParams.edges && typeof safeParams.edges === 'object' ? safeParams.edges : {};
  const margins = safeParams.margins && typeof safeParams.margins === 'object' ? safeParams.margins : {};
  const cropMode = safeParams.cropMode === 'margin' || safeParams.cropMode === 'box' ? safeParams.cropMode : 'autoTrim';
  const pageScope = ['all', 'odd', 'even'].includes(safeParams.pageScope) ? safeParams.pageScope : 'all';
  const hex = typeof safeParams.customColorHex === 'string' && /^#[0-9a-f]{6}$/i.test(safeParams.customColorHex)
    ? safeParams.customColorHex
    : '#000000';
  const out = {
    cropMode,
    pageScope,
    sampleMode: safeParams.sampleMode === 'specific' ? 'specific' : 'corner',
    sampleCorner: CORNERS.includes(safeParams.sampleCorner) ? safeParams.sampleCorner : 'topLeft',
    specificColorType: ['black', 'white', 'custom'].includes(safeParams.specificColorType) ? safeParams.specificColorType : 'black',
    customColorHex: hex,
    tolerance: num(safeParams.tolerance, 0, 100, 10),
    edges: { top: edges.top !== false, bottom: edges.bottom !== false, left: edges.left !== false, right: edges.right !== false },
    margins: {
      top: num(margins.top, 0, 100000, 0),
      bottom: num(margins.bottom, 0, 100000, 40),
      left: num(margins.left, 0, 100000, 0),
      right: num(margins.right, 0, 100000, 0),
    },
  };
  if (cropMode === 'box') out.box = normalizeBoxPx(safeParams.box);
  if (safeParams.boxRatio && typeof safeParams.boxRatio === 'object') out.boxRatio = normalizeBoxRatio(safeParams.boxRatio);
  return out;
}

function resolveSampleColor(params, frame) {
  if (params.sampleMode === 'specific') {
    if (params.specificColorType === 'white') return { r: 255, g: 255, b: 255 };
    if (params.specificColorType === 'custom') {
      const safeHex = typeof params.customColorHex === 'string' && /^#[0-9a-f]{6}$/i.test(params.customColorHex)
        ? params.customColorHex
        : '#000000';
      const hex = safeHex.slice(1);
      return { r: parseInt(hex.slice(0, 2), 16), g: parseInt(hex.slice(2, 4), 16), b: parseInt(hex.slice(4, 6), 16) };
    }
    return { r: 0, g: 0, b: 0 };
  }
  const { width: W, height: H, channels } = frame.info;
  if (W <= 0 || H <= 0 || channels < 3 || !frame.data) {
    return { r: 0, g: 0, b: 0 };
  }
  let x = 0;
  let y = 0;
  if (params.sampleCorner === 'topRight') x = W - 1;
  else if (params.sampleCorner === 'bottomLeft') y = H - 1;
  else if (params.sampleCorner === 'bottomRight') { x = W - 1; y = H - 1; }
  const idx = (y * W + x) * channels;
  if (idx < 0 || idx + 2 >= frame.data.length) {
    return { r: 0, g: 0, b: 0 };
  }
  return { r: frame.data[idx], g: frame.data[idx + 1], b: frame.data[idx + 2] };
}

function computeBox(frame, params) {
  const { width: W, height: H, channels } = frame.info;
  if (params.boxRatio) {
    const b = params.boxRatio;
    return {
      box: { left: Math.round(b.left * W), top: Math.round(b.top * H), width: Math.round(b.width * W), height: Math.round(b.height * H) },
      manual: true,
    };
  }
  const scale = Number.isFinite(frame.scale) && frame.scale > 0 ? frame.scale : 1;
  if (params.cropMode === 'box') {
    const b = params.box || DEFAULTS.box;
    const box = resolveCropBox({
      width: W,
      height: H,
      cropMode: 'box',
      options: {
        box: {
          left: (Number(b.left) || 0) * scale,
          top: (Number(b.top) || 0) * scale,
          width: (Number(b.width) || 1) * scale,
          height: (Number(b.height) || 1) * scale,
        },
      },
    });
    return { box, manual: true };
  }
  const m = params.margins && typeof params.margins === 'object' ? params.margins : DEFAULTS.margins;
  const box = resolveCropBox({
    width: W,
    height: H,
    cropMode: params.cropMode,
    rawPixels: frame.data,
    channels,
    options: {
      margins: { top: m.top * scale, bottom: m.bottom * scale, left: m.left * scale, right: m.right * scale },
      sampleColor: resolveSampleColor(params, frame),
      tolerance: params.tolerance,
      edges: params.edges,
    },
  });
  return { box, manual: false };
}

function clampBox(box, W, H) {
  const left = clampInt(box.left, 0, W - 1);
  const top = clampInt(box.top, 0, H - 1);
  const width = clampInt(box.width, 1, W - left);
  const height = clampInt(box.height, 1, H - top);
  return { left, top, width, height };
}

async function apply(frames, params, context = {}) {
  if (!Array.isArray(frames) || frames.length === 0) {
    return { frames: [], info: [] };
  }
  const safeParams = validate(params);
  const safeContext = context && typeof context === 'object' ? context : {};
  const pageScope = safeParams.pageScope || 'all';
  const pageNumber = Number.isInteger(safeContext.pageNumber) ? safeContext.pageNumber : 1;
  const isSkippedByPageScope =
    (pageScope === 'odd' && pageNumber % 2 === 0) ||
    (pageScope === 'even' && pageNumber % 2 !== 0);

  if (isSkippedByPageScope) {
    const info = frames
      .filter((frame) => frame && frame.info && frame.info.width > 0 && frame.info.height > 0)
      .map((frame) => ({
        box: { left: 0, top: 0, width: frame.info.width, height: frame.info.height },
        boxRatio: { left: 0, top: 0, width: 1, height: 1 },
        manual: false,
        trimmed: false,
        skipped: true,
        pageScope,
        pageNumber,
      }));
    return { frames, info };
  }
  const out = [];
  const info = [];
  for (const frame of frames) {
    if (!frame || !frame.info || frame.info.width <= 0 || frame.info.height <= 0) continue;
    const { width: W, height: H } = frame.info;
    const { box: rawBox, manual } = computeBox(frame, safeParams);
    const box = clampBox(rawBox, W, H);
    info.push({
      box,
      boxRatio: { left: box.left / W, top: box.top / H, width: box.width / W, height: box.height / H },
      manual,
      trimmed: box.width < W || box.height < H,
    });
    out.push(await extractFrame(frame, box));
  }
  return { frames: out, info };
}

module.exports = { type: 'crop', defaults: DEFAULTS, validate, apply };
