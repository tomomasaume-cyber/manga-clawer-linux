'use strict';

const Jimp = require('jimp');

const cropAction = require('../../export/image/pipeline/actions/crop');
const desaturateAction = require('../../export/image/pipeline/actions/desaturate');
const splitAction = require('../../export/image/pipeline/actions/splitPage');
const deskewAction = require('../../export/image/pipeline/actions/deskew');

function makeRawFrame(width = 40, height = 40, channels = 3, fill = 128) {
  return {
    data: Buffer.alloc(width * height * channels, fill),
    info: { width, height, channels },
    suffix: '',
  };
}

describe('Mission 69: crop action hardening', () => {
  test('validate and apply tolerate null params, null frames, and invalid scale/hex gracefully', async () => {
    expect(() => cropAction.validate(null)).not.toThrow();
    expect(() =>
      cropAction.validate({ cropMode: 'box', box: null, edges: null, margins: null })
    ).not.toThrow();

    expect(await cropAction.apply(null, null)).toEqual({ frames: [], info: [] });

    const frame = { ...makeRawFrame(40, 40, 3), scale: -2 };
    const validated = cropAction.validate({
      sampleMode: 'specific',
      specificColorType: 'custom',
      customColorHex: 'bad',
    });
    const res = await cropAction.apply([frame], validated);
    expect(res.frames).toHaveLength(1);
    expect(res.info[0].box.width).toBeGreaterThanOrEqual(1);
  });
});

describe('Mission 69: desaturate action hardening', () => {
  test('validate and apply tolerate null inputs cleanly', async () => {
    expect(desaturateAction.validate(null)).toEqual(desaturateAction.defaults);
    expect(await desaturateAction.apply(null, null)).toEqual({ frames: [], info: [] });
  });

  test('lightness mode handles channels < 3 (channels=0 or grayscale) without infinite loop or OOB', async () => {
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '../../export/image/pipeline/actions/desaturate.js'),
      'utf8'
    );
    expect(src).toMatch(/channels\s*<\s*3/);

    const grayFrame = makeRawFrame(8, 8, 1, 100);
    const zeroChanFrame = { data: Buffer.alloc(16, 100), info: { width: 4, height: 4, channels: 0 } };

    const res = await desaturateAction.apply(
      [grayFrame, zeroChanFrame],
      { method: 'lightness', intensity: 100 }
    );
    expect(res.frames).toHaveLength(2);
    expect(res.info[0].applied).toBe(false);
    expect(res.info[1].applied).toBe(false);
  });
});

describe('Mission 69: splitPage action hardening', () => {
  test('validate and apply handle null inputs, tiny width=1 frame, and negative scale cleanly', async () => {
    expect(splitAction.validate(null)).toMatchObject({
      minWidth: splitAction.defaults.minWidth,
      ratioThreshold: splitAction.defaults.ratioThreshold,
    });
    expect(await splitAction.apply(null, null)).toEqual({ frames: [], info: [] });

    const tiny = { ...makeRawFrame(1, 20, 3), scale: -1 };
    const res = await splitAction.apply([tiny], { ...splitAction.defaults, force: 'split' });
    expect(res.frames).toHaveLength(1);
    expect(res.info[0].willSplit).toBe(false);
  });
});

describe('Mission 69: deskew action hardening', () => {
  test('validate and apply handle null inputs, extreme angles, and autoCrop clamping cleanly', async () => {
    expect(deskewAction.validate(null)).toEqual(deskewAction.defaults);
    expect(await deskewAction.apply(null, null)).toEqual({ frames: [], info: [] });

    const frame = makeRawFrame(80, 100, 3, 255);
    const res = await deskewAction.apply([frame], {
      cropMode: 'autoCrop',
      minAngle: 0.1,
      angle: 500,
    });
    expect(res.frames).toHaveLength(1);
    expect(res.info[0].applied).toBe(true);
    expect(res.frames[0].info.width).toBeGreaterThanOrEqual(1);
    expect(res.frames[0].info.height).toBeGreaterThanOrEqual(1);
  });
});

describe('Mission 69: drmHeavyWorker hardening', () => {
  test('can be imported outside worker_threads, exports bounds, and rejects invalid handleTask payloads', async () => {
    const worker = require('../../reader/workers/drmHeavyWorker');
    expect(worker.MAX_IMAGE_BYTES).toBe(50 * 1024 * 1024);
    expect(worker.MAX_IMAGE_DIM).toBe(16384);
    expect(worker.MAX_IMAGE_PIXELS).toBe(67_108_864);
    expect(worker.MAX_STRIP_SEGMENTS).toBe(1000);

    const replies = [];
    const mockPort = { postMessage: (msg) => replies.push(msg) };

    await expect(worker.handleTask(null, mockPort)).resolves.toBeUndefined();
    await worker.handleTask({ id: 1, kind: 'strip', image: null, drmPlain: '' }, mockPort);
    expect(replies[0]).toMatchObject({ id: 1, ok: false });
  });

  test('stripDescrambleToJpeg and comicDaysGridToJpeg handle malformed segments and tiny <32x32 images cleanly', async () => {
    const worker = require('../../reader/workers/drmHeavyWorker');
    const tinyPng = await new Promise((resolve, reject) => {
      new Jimp(16, 16, 0xffffffff, (err, img) => {
        if (err) reject(err);
        else img.getBuffer(Jimp.MIME_PNG, (bErr, buf) => (bErr ? reject(bErr) : resolve(buf)));
      });
    });

    await expect(worker.stripDescrambleToJpeg(tinyPng, null)).rejects.toThrow(/drmPlain/i);

    const outStrip = await worker.stripDescrambleToJpeg(
      tinyPng,
      '#v4|-50-10|bad-seg|0--5|0-8'
    );
    expect(Buffer.isBuffer(outStrip)).toBe(true);
    expect(outStrip.length).toBeGreaterThan(0);

    const outGrid = await worker.comicDaysGridToJpeg(tinyPng);
    expect(Buffer.isBuffer(outGrid)).toBe(true);
    expect(outGrid.length).toBeGreaterThan(0);
  });
});
