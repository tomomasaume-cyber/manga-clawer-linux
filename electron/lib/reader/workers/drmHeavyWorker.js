/**
 * Heavy DRM transforms (strip descramble, ComicDays grid) off the Electron main-thread
 * event loop via worker_threads — keeps UI responsive during downloads.
 */

'use strict';

const { parentPort } = require('worker_threads');
const Jimp = require('jimp');

const COMIC_GRID = 4;
const COMIC_MULTIPLE = 8;
const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
const MAX_IMAGE_DIM = 16384;
const MAX_IMAGE_PIXELS = 67_108_864;
const MAX_STRIP_SEGMENTS = 1000;

function validateImageInput(buf) {
  if (!Buffer.isBuffer(buf) && !(buf instanceof Uint8Array)) {
    throw new Error('Invalid DRM image buffer');
  }
  if (buf.byteLength <= 0 || buf.byteLength > MAX_IMAGE_BYTES) {
    throw new Error('Invalid or oversized DRM image buffer');
  }
}

function validateDecodedDims(width, height) {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    width > MAX_IMAGE_DIM ||
    height > MAX_IMAGE_DIM ||
    width * height > MAX_IMAGE_PIXELS
  ) {
    throw new Error('Invalid or oversized decoded DRM image dimensions');
  }
}

/**
 * XOR-strip descrambling (Cuu Truyện / Minotruyen).
 * @param {Buffer} scrambledBuffer
 * @param {string} drmPlain decrypted DRM plaintext
 */
async function stripDescrambleToJpeg(scrambledBuffer, drmPlain) {
  validateImageInput(scrambledBuffer);
  if (typeof drmPlain !== 'string' || drmPlain.length > 100_000) {
    throw new Error('Invalid drmPlain payload');
  }
  const scrambled = await Jimp.read(scrambledBuffer);
  const width = scrambled.getWidth();
  const height = scrambled.getHeight();
  validateDecodedDims(width, height);
  const output = await new Promise((resolve, reject) => {
    new Jimp(width, height, 0xffffffff, (err, img) => (err ? reject(err) : resolve(img)));
  });
  const normalized = drmPlain.replace(/~/g, '|');
  const segments = normalized.split('|');
  const maxSegIdx = Math.min(segments.length, MAX_STRIP_SEGMENTS + 1);
  let sy = 0;
  for (let i = 1; i < maxSegIdx; i++) {
    if (sy >= height) break;
    const parts = segments[i].split('-', 2);
    if (parts.length !== 2) continue;
    const dy = parseInt(parts[0], 10);
    let stripHeight = parseInt(parts[1], 10);
    if (!Number.isInteger(dy) || dy < 0 || dy >= height || !Number.isInteger(stripHeight) || stripHeight <= 0) {
      continue;
    }
    if (sy + stripHeight > height) stripHeight = height - sy;
    if (dy + stripHeight > height) stripHeight = height - dy;
    if (stripHeight <= 0) continue;
    output.blit(scrambled, 0, dy, 0, sy, width, stripHeight);
    sy += stripHeight;
  }
  return output.getBufferAsync(Jimp.MIME_JPEG);
}

/**
 * Grid descrambling (ComicDays / Kodansha).
 * @param {Buffer} scrambledBuf
 */
async function comicDaysGridToJpeg(scrambledBuf) {
  validateImageInput(scrambledBuf);
  const scrambled = await Jimp.read(scrambledBuf);
  const width = scrambled.bitmap.width;
  const height = scrambled.bitmap.height;
  validateDecodedDims(width, height);
  const cellW =
    Math.floor(width / (COMIC_GRID * COMIC_MULTIPLE)) * COMIC_MULTIPLE;
  const cellH =
    Math.floor(height / (COMIC_GRID * COMIC_MULTIPLE)) * COMIC_MULTIPLE;

  if (cellW <= 0 || cellH <= 0) {
    return scrambled.getBufferAsync(Jimp.MIME_JPEG);
  }

  const tiles = [];
  for (let col = 0; col < COMIC_GRID; col++) {
    tiles[col] = [];
    for (let row = 0; row < COMIC_GRID; row++) {
      tiles[col][row] = scrambled
        .clone()
        .crop(col * cellW, row * cellH, cellW, cellH);
    }
  }

  const dest = new Jimp(width, height);
  dest.composite(scrambled, 0, 0);
  for (let col = 0; col < COMIC_GRID; col++) {
    for (let row = 0; row < COMIC_GRID; row++) {
      dest.composite(tiles[col][row], row * cellW, col * cellH);
    }
  }
  return dest.getBufferAsync(Jimp.MIME_JPEG);
}

/** One task finishing before the next keeps Jimp-safe use per worker isolate. */
let chain = Promise.resolve();

async function handleTask(task, port = parentPort) {
  if (!task || typeof task !== 'object' || !port) return;
  const id = task.id;
  try {
    let jpeg;
    let buf;
    if (Buffer.isBuffer(task.image) || task.image instanceof Uint8Array) {
      buf = Buffer.isBuffer(task.image) ? task.image : Buffer.from(task.image);
    } else if (task.image instanceof ArrayBuffer) {
      if (task.image.byteLength > MAX_IMAGE_BYTES) {
        throw new Error('Invalid or oversized DRM image buffer');
      }
      buf = Buffer.from(task.image);
    } else {
      throw new Error('Invalid DRM image buffer');
    }
    if (task.kind === 'strip') {
      jpeg = await stripDescrambleToJpeg(buf, task.drmPlain);
    } else if (task.kind === 'comicDaysGrid') {
      jpeg = await comicDaysGridToJpeg(buf);
    } else {
      throw new Error(`Unknown DRM kind: ${task.kind}`);
    }
    try {
      if (jpeg && jpeg.buffer && jpeg.byteOffset === 0 && jpeg.byteLength === jpeg.buffer.byteLength) {
        port.postMessage({ id, ok: true, jpeg }, [jpeg.buffer]);
      } else {
        port.postMessage({ id, ok: true, jpeg });
      }
    } catch {
      port.postMessage({ id, ok: true, jpeg });
    }
  } catch (err) {
    port.postMessage({
      id: task.id,
      ok: false,
      error: err && err.message ? err.message : String(err),
    });
  }
}

if (parentPort) {
  parentPort.on('message', (task) => {
    chain = chain.then(() => handleTask(task, parentPort)).catch(() => {});
  });
}

module.exports = {
  stripDescrambleToJpeg,
  comicDaysGridToJpeg,
  handleTask,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_DIM,
  MAX_IMAGE_PIXELS,
  MAX_STRIP_SEGMENTS,
};
