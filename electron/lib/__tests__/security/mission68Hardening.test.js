'use strict';

const sharp = require('sharp');
const DetectionStep = require('../../translate/pipeline/DetectionStep');
const InpaintingStep = require('../../translate/pipeline/InpaintingStep');
const OCRStep = require('../../translate/pipeline/OCRStep');
const TypesettingStep = require('../../translate/pipeline/TypesettingStep');
const TranslationStep = require('../../translate/pipeline/TranslationStep');

async function makePng(width = 120, height = 160) {
  return sharp({
    create: { width, height, channels: 3, background: { r: 245, g: 245, b: 245 } },
  })
    .png()
    .toBuffer();
}

describe('Mission 68: DetectionStep hardening', () => {
  test('exposes static caps and validates image buffer / modelPath / session lifecycle', async () => {
    expect(DetectionStep.MAX_IMAGE_PIXELS).toBe(67_108_864);
    expect(DetectionStep.MAX_RAW_DETECTIONS).toBe(10_000);
    expect(DetectionStep.MAX_FINAL_DETECTIONS).toBe(500);

    const step = new DetectionStep(null, 'bad\0model.onnx');
    await expect(step.detect(null, null)).rejects.toThrow(/image/i);
    await expect(step._ensureSession()).rejects.toThrow();

    const failingRelease = new DetectionStep({}, 'm.onnx');
    failingRelease._session = { release: jest.fn().mockRejectedValue(new Error('rel fail')) };
    await expect(failingRelease.dispose()).rejects.toThrow('rel fail');
    expect(failingRelease._session).toBeNull();
  });

  test('filters malformed detections, handles malformed YOLO output, and caps _matchBubblesAndTexts', () => {
    const step = new DetectionStep(null, null);
    expect(step._postprocessYOLO(null, 100, 100, 0.3)).toEqual([]);
    expect(step._postprocessYOLO({ out: null }, 100, 100, 0.3)).toEqual([]);

    const spam = [
      null,
      { bbox: [10, 10, NaN, 20], isText: true },
      ...Array.from({ length: 600 }, (_, i) => ({
        bbox: [i * 2, i * 2, 20, 20],
        confidence: 0.9,
        label: 'text_free',
        isBubble: false,
        isText: true,
      })),
    ];
    const matched = step._matchBubblesAndTexts(spam, 5000, 5000);
    expect(matched.length).toBeLessThanOrEqual(DetectionStep.MAX_FINAL_DETECTIONS);
  });
});

describe('Mission 68: InpaintingStep hardening', () => {
  test('exposes caps, rejects null buffers, tolerates non-array detections and malformed float boxes', async () => {
    expect(InpaintingStep.MAX_INPAINT_PIXELS).toBe(67_108_864);
    expect(InpaintingStep.MAX_INPAINT_DETECTIONS).toBe(500);
    expect(InpaintingStep.MAX_INPAINT_CLUSTERS).toBe(100);

    const step = new InpaintingStep(null, null);
    await expect(step.inpaint(null, [{ bbox: [0, 0, 10, 10] }])).rejects.toThrow(/image/i);

    const img = await makePng(80, 80);
    expect(await step.inpaint(img, 'not-array')).toBe(img);

    const badDets = [
      null,
      {},
      { bbox: [10.4, 10.6, NaN, 20] },
      ...Array.from({ length: 120 }, (_, i) => ({
        bbox: [i * 200.5, 5.2, 20.3, 20.7],
        hasBubble: true,
      })),
    ];
    const clusters = step._buildClusters(badDets, 30000, 100);
    expect(clusters.length).toBeLessThanOrEqual(InpaintingStep.MAX_INPAINT_CLUSTERS);
    expect(clusters.every((c) => Number.isInteger(c.cropX) && Number.isInteger(c.cropW) && c.cropW >= 1)).toBe(true);

    const mask = await step._createSmartMask(img, 80, 80, [
      null,
      { bbox: [-5.4, 10.2, 30.8, 30.4], hasBubble: false },
    ]);
    expect(mask).toHaveLength(80 * 80);
  });
});

describe('Mission 68: OCRStep hardening', () => {
  test('exposes limits, tolerates null options/detections, NUL model paths, and bad cloud ocrBatch', async () => {
    expect(OCRStep.MAX_OCR_REGIONS).toBe(500);
    expect(OCRStep.MAX_VOCAB_BYTES).toBe(10 * 1024 * 1024);
    expect(OCRStep.MAX_VOCAB_SIZE).toBe(200_000);

    const cloud = {
      supportsOCR: true,
      ocrBatch: jest.fn().mockResolvedValue('unexpected-string'),
      ocr: jest.fn().mockResolvedValue('ok text'),
    };
    const step = new OCRStep({ InferenceSession: { create: jest.fn() } }, {
      'encoder.onnx': '/tmp/enc\0.onnx',
      'vocab.txt': '/tmp/vocab\0.txt',
    }, cloud);

    await expect(step._ensureLocalSessions()).resolves.toBeUndefined();
    expect(await step.recognize(Buffer.from('x'), null, null)).toEqual([]);

    const img = await makePng(100, 100);
    const res = await step.recognize(
      img,
      [null, { bbox: [-5.5, 5.2, 50.8, 40.3], confidence: 0.9 }],
      { mode: 'cloud', language: 'ja' }
    );
    expect(res).toHaveLength(1);
    expect(res[0].text).toBe('ok text');

    await expect(step._cropRegion(img, [0, 0, NaN, 20])).rejects.toThrow(/bbox/i);
  });
});

describe('Mission 68: TypesettingStep hardening', () => {
  test('exposes limits, escapes XML/SVG injection in backgroundColor, strips control chars, and guards null inputs', async () => {
    expect(TypesettingStep.MAX_LAYERS).toBe(500);
    expect(TypesettingStep.MAX_LAYER_TEXT_LENGTH).toBe(2000);
    expect(TypesettingStep.MAX_LINES_PER_LAYER).toBe(100);
    expect(TypesettingStep.MAX_IMAGE_PIXELS).toBe(67_108_864);

    const step = new TypesettingStep();
    expect(step._escapeXml('Hi\x00\x07<tag>"q"')).toBe('Hi&lt;tag&gt;&quot;q&quot;');

    await expect(step.typeset(null, [{ text: 'Hello' }])).rejects.toThrow(/image/i);

    const img = await makePng(200, 200);
    const injectedColor = '" /><image href="file:///etc/passwd" /><rect fill="';
    const out = await step.typeset(
      img,
      [
        null,
        {
          text: 'Hello',
          bbox: [20, 20, 120, 80],
          fillBackground: true,
          backgroundColor: injectedColor,
        },
      ],
      null
    );
    expect(Buffer.isBuffer(out)).toBe(true);
    const meta = await sharp(out).metadata();
    expect(meta.width).toBe(200);
    expect(meta.height).toBe(200);
  });
});

describe('Mission 68: TranslationStep hardening', () => {
  test('exposes caps, guards non-array/null inputs, non-array provider responses, and primitive errors', async () => {
    expect(TranslationStep.MAX_TRANSLATE_REGIONS).toBe(500);
    expect(TranslationStep.MAX_REGION_TEXT_LENGTH).toBe(5000);
    expect(TranslationStep.MAX_CUSTOM_PROMPT_LENGTH).toBe(8000);

    const provider = {
      translate: jest.fn().mockResolvedValue([null, { index: 0, translatedText: 'Xin chào' }]),
    };
    const step = new TranslationStep(provider);

    expect(await step.translate('not-array', 'ja', 'vi')).toEqual([]);

    const res = await step.translate(
      [null, { bbox: [0, 0, 10, 10], text: 'こんにちは', index: 0 }],
      'ja',
      'vi',
      'P'.repeat(9000)
    );
    expect(res).toHaveLength(1);
    expect(res[0].translatedText).toBe('Xin chào');
    expect(provider.translate.mock.calls[0][3].length).toBeLessThanOrEqual(
      TranslationStep.MAX_CUSTOM_PROMPT_LENGTH
    );

    const badErrStep = new TranslationStep({
      translate: jest.fn().mockRejectedValue(null),
    });
    const fallback = await badErrStep.translate(
      [{ bbox: [0, 0, 10, 10], text: 'テスト', index: 0 }],
      'ja',
      'vi'
    );
    expect(fallback).toHaveLength(1);
    expect(fallback[0].isTranslated).toBe(false);
  });
});
