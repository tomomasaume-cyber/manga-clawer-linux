// electron/lib/export/image/pipeline/actions/deskew.js
'use strict';

const { requireSharp, toSharp, fromSharp, extractFrame, clampInt } = require('../frame');
const { detectSkewAngleFromBuffer, computeInscribedCrop } = require('../../deskewImage');

const CROP_MODES = ['autoCrop', 'fillWhite', 'fillBlack', 'none'];
const DEFAULTS = { cropMode: 'autoCrop', minAngle: 0.1 };

function validate(params = {}) {
  const safeParams = params && typeof params === 'object' ? params : {};
  const minAngle = Number(safeParams.minAngle);
  const out = {
    cropMode: CROP_MODES.includes(safeParams.cropMode) ? safeParams.cropMode : DEFAULTS.cropMode,
    minAngle: Number.isFinite(minAngle) ? Math.max(0, Math.min(5, minAngle)) : DEFAULTS.minAngle,
  };
  if (typeof safeParams.angle === 'number' && Number.isFinite(safeParams.angle)) {
    out.angle = Math.max(-45, Math.min(45, safeParams.angle));
  }
  return out;
}

async function deskewFrame(frame, params) {
  const safeParams = validate(params);
  const detected = typeof safeParams.angle === 'number'
    ? { angle: safeParams.angle, confidence: 1, manual: true }
    : { ...(await detectSkewAngleFromBuffer(frame.data, { raw: frame.info })), manual: false };
  const angle = Number.isFinite(detected.angle) ? Math.max(-45, Math.min(45, detected.angle)) : 0;
  detected.angle = angle;
  if (Math.abs(angle) < Math.max(safeParams.minAngle, 0.05)) {
    return { frame, info: { ...detected, applied: false } };
  }

  const sharp = requireSharp();
  const background = safeParams.cropMode === 'fillBlack'
    ? { r: 0, g: 0, b: 0, alpha: 1 }
    : { r: 255, g: 255, b: 255, alpha: 1 };
  let rotated = await fromSharp(
    toSharp(frame).rotate(angle, { background, interpolator: sharp.interpolators?.nohalo || 'bicubic' }),
    frame
  );

  if (safeParams.cropMode === 'autoCrop' && Math.abs(angle) >= 0.1) {
    const rw = rotated.info.width;
    const rh = rotated.info.height;
    const rawCrop = computeInscribedCrop(frame.info.width, frame.info.height, angle);
    const left = clampInt(rawCrop.left, 0, Math.max(0, rw - 1));
    const top = clampInt(rawCrop.top, 0, Math.max(0, rh - 1));
    const width = clampInt(rawCrop.width, 1, Math.max(1, rw - left));
    const height = clampInt(rawCrop.height, 1, Math.max(1, rh - top));
    rotated = await extractFrame(rotated, { left, top, width, height });
  }
  return { frame: rotated, info: { ...detected, applied: true } };
}

async function apply(frames, params) {
  if (!Array.isArray(frames) || frames.length === 0) {
    return { frames: [], info: [] };
  }
  const safeParams = validate(params);
  const out = [];
  const info = [];
  for (const frame of frames) {
    if (!frame || !frame.info || frame.info.width <= 0 || frame.info.height <= 0) continue;
    const res = await deskewFrame(frame, safeParams);
    out.push(res.frame);
    info.push(res.info);
  }
  return { frames: out, info };
}

module.exports = { type: 'deskew', defaults: DEFAULTS, validate, apply };
