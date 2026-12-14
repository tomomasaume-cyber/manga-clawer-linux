'use strict';

const { toSharp } = require('./frame');

const FORMAT_EXT = Object.freeze(Object.assign(Object.create(null), {
  jpg: '.jpg',
  png: '.png',
  webp: '.webp',
}));
const VALID_CHROMA = new Set(['4:4:4', '4:2:0']);

function resolveOutputExt(srcExt, format) {
  if (typeof format === 'string' && Object.prototype.hasOwnProperty.call(FORMAT_EXT, format)) {
    return FORMAT_EXT[format];
  }
  if (typeof srcExt !== 'string') return '.jpg';
  const trimmed = srcExt.trim();
  if (!trimmed) return '.jpg';
  const candidate = trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
  return /^\.[a-zA-Z0-9]{1,10}$/.test(candidate) ? candidate : '.jpg';
}

async function encodeFrame(
  frame,
  options = {},
  srcExt = '.jpg',
  originalSize = null
) {
  if (
    !frame ||
    typeof frame !== 'object' ||
    !frame.data ||
    !frame.info ||
    !Number.isFinite(frame.info.width) ||
    frame.info.width <= 0 ||
    !Number.isFinite(frame.info.height) ||
    frame.info.height <= 0
  ) {
    throw new Error('INVALID_FRAME');
  }

  const opts = options && typeof options === 'object' ? options : {};
  const format = opts.format ?? 'original';
  const quality = opts.quality ?? 90;
  const resizePercent = opts.resizePercent ?? null;
  const capToOriginalSize = opts.capToOriginalSize ?? true;
  const safeChroma =
    typeof opts.chromaSubsampling === 'string' && VALID_CHROMA.has(opts.chromaSubsampling)
      ? opts.chromaSubsampling
      : undefined;

  const ext = resolveOutputExt(srcExt, format);
  const lower = ext.toLowerCase();
  const baseQ = Math.max(1, Math.min(100, Math.round(Number(quality) || 90)));
  const pct = Number(resizePercent);
  const isGrayscale = Boolean(frame.isGrayscale ?? frame.info?.isGrayscale);

  function buildPipeline(q) {
    let pipeline = toSharp(frame);
    if (Number.isFinite(pct) && pct > 0 && pct < 100) {
      pipeline = pipeline.resize({
        width: Math.max(1, Math.round((frame.info.width * pct) / 100)),
        kernel: 'lanczos3',
        withoutEnlargement: true,
      });
    }

    if (isGrayscale && lower !== '.png') {
      pipeline = pipeline.toColourspace('b-w');
    }

    if (lower === '.png') {
      pipeline = pipeline.png({ compressionLevel: 9, adaptiveFiltering: true });
    } else if (lower === '.webp') {
      pipeline = pipeline.webp({ quality: q, effort: 4 });
    } else if (lower === '.avif') {
      pipeline = pipeline.avif({ quality: q });
    } else if (lower === '.gif') {
      pipeline = pipeline.gif();
    } else {
      if (frame.info.channels === 4) pipeline = pipeline.flatten({ background: { r: 255, g: 255, b: 255 } });
      const jpegOpts = { quality: q, mozjpeg: true };
      if (!isGrayscale) {
        jpegOpts.chromaSubsampling = safeChroma || (q >= 85 ? '4:4:4' : '4:2:0');
      }
      pipeline = pipeline.jpeg(jpegOpts);
    }
    return pipeline;
  }

  let buffer = await buildPipeline(baseQ).toBuffer();

  // Khống chế dung lượng trần thông minh (Smart Size Capping - học từ ImageMagick & KCC):
  // Nếu là định dạng lossy (JPG, WebP) và có originalSize, tự động hạ nhẹ Quality nếu file mới nặng hơn file gốc
  const isLossy = lower === '.jpg' || lower === '.jpeg' || lower === '.webp';
  const shouldCap = capToOriginalSize !== false && isLossy && Number.isFinite(originalSize) && originalSize > 0 && buffer.length > originalSize;

  if (shouldCap) {
    const testQualities = [baseQ - 8, baseQ - 15, baseQ - 22, 68].filter((val) => val < baseQ && val >= 65);
    for (const nextQ of testQualities) {
      const nextBuf = await buildPipeline(nextQ).toBuffer();
      buffer = nextBuf;
      if (buffer.length <= originalSize) break;
    }
  }

  const originalBytes = Number.isFinite(originalSize) && originalSize > 0 ? originalSize : buffer.length;
  const optimizedBytes = buffer.length;
  const savedBytes = Math.max(0, originalBytes - optimizedBytes);
  const savedPercent = originalBytes > 0 ? Math.round((savedBytes / originalBytes) * 100) : 0;

  return { buffer, ext, originalBytes, optimizedBytes, savedBytes, savedPercent };
}

module.exports = { resolveOutputExt, encodeFrame };
