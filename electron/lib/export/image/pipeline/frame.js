'use strict';

const { getSharp } = require('../../../shared/checkSharp');

const MAX_FRAME_DIM = 16384;
const MAX_FRAME_PIXELS = 100_000_000;

function requireSharp() {
  const sharp = getSharp();
  if (!sharp) throw new Error('SHARP_UNAVAILABLE');
  return sharp;
}

function isValidFrame(frame) {
  return Boolean(
    frame &&
      typeof frame === 'object' &&
      frame.data &&
      frame.info &&
      Number.isFinite(frame.info.width) &&
      frame.info.width > 0 &&
      Number.isFinite(frame.info.height) &&
      frame.info.height > 0 &&
      Number.isFinite(frame.info.channels) &&
      frame.info.channels > 0
  );
}

function clampInt(value, min, max) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

function childSuffix(parent, letter) {
  return parent ? `${parent}-${letter}` : letter;
}

async function frameFromInput(input, options = {}) {
  const isValidInput =
    Buffer.isBuffer(input) ||
    input instanceof Uint8Array ||
    (typeof input === 'string' && input.trim().length > 0);
  if (!isValidInput) {
    throw new Error('INVALID_IMAGE_INPUT');
  }
  const opts = options && typeof options === 'object' ? options : {};
  const rawMax = Number(opts.maxSize);
  const maxSize = Number.isFinite(rawMax) && rawMax > 0 ? Math.min(MAX_FRAME_DIM, Math.round(rawMax)) : 0;

  const sharp = requireSharp();
  const meta = await sharp(input).metadata();
  if (maxSize === 0 && meta.width && meta.height && meta.width * meta.height > MAX_FRAME_PIXELS) {
    throw new Error('IMAGE_TOO_LARGE');
  }
  const isGrayscale = meta.channels === 1 || meta.space === 'b-w' || meta.space === 'grey' || meta.space === 'grey16';
  let pipeline = sharp(input).toColourspace('srgb').removeAlpha();
  if (maxSize > 0) {
    pipeline = pipeline.resize({ width: maxSize, height: maxSize, fit: 'inside', withoutEnlargement: true });
  }
  const { data, info } = await pipeline.raw().toBuffer({ resolveWithObject: true });
  return {
    data,
    info: { width: info.width, height: info.height, channels: info.channels },
    suffix: '',
    scale: meta.width ? info.width / meta.width : 1,
    isGrayscale,
  };
}

function toSharp(frame) {
  if (!isValidFrame(frame)) {
    throw new Error('INVALID_FRAME');
  }
  return requireSharp()(frame.data, { raw: { width: frame.info.width, height: frame.info.height, channels: frame.info.channels } });
}

async function fromSharp(pipeline, meta = {}) {
  const safeMeta = meta && typeof meta === 'object' ? meta : {};
  const { data, info } = await pipeline.raw().toBuffer({ resolveWithObject: true });
  const isGrayscale = Boolean(safeMeta.isGrayscale ?? safeMeta.info?.isGrayscale);
  return {
    data,
    info: { width: info.width, height: info.height, channels: info.channels },
    suffix: safeMeta.suffix ?? '',
    scale: safeMeta.scale ?? 1,
    isGrayscale,
  };
}

async function extractFrame(frame, box, suffix) {
  if (!isValidFrame(frame)) {
    throw new Error('INVALID_FRAME');
  }
  const outSuffix = suffix !== undefined ? suffix : (frame.suffix ?? '');
  const W = frame.info.width;
  const H = frame.info.height;
  const safeBox = box && typeof box === 'object' ? box : { left: 0, top: 0, width: W, height: H };
  const left = clampInt(safeBox.left, 0, W - 1);
  const top = clampInt(safeBox.top, 0, H - 1);
  const width = clampInt(safeBox.width, 1, W - left);
  const height = clampInt(safeBox.height, 1, H - top);
  if (left === 0 && top === 0 && width === W && height === H) {
    return { ...frame, suffix: outSuffix };
  }
  return fromSharp(toSharp(frame).extract({ left, top, width, height }), { ...frame, suffix: outSuffix, scale: frame.scale });
}

module.exports = {
  requireSharp,
  clampInt,
  childSuffix,
  frameFromInput,
  toSharp,
  fromSharp,
  extractFrame,
  MAX_FRAME_DIM,
  MAX_FRAME_PIXELS,
};
