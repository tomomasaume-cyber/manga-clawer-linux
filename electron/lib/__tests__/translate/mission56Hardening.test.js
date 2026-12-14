'use strict';

const sharp = require('sharp');

const {
  frameFromInput,
  toSharp,
  fromSharp,
  extractFrame,
  MAX_FRAME_DIM,
  MAX_FRAME_PIXELS,
} = require('../../export/image/pipeline/frame');
const {
  resolvePageNumber,
  MAX_PAGE_NUMBER,
} = require('../../export/image/pipeline/pageNumber');
const {
  setPluginConsoleSender,
  emitPluginConsole,
  formatPluginConsoleArgs,
  MAX_CONSOLE_ARGS,
  MAX_CONSOLE_LINE_LENGTH,
} = require('../../plugins/pluginConsoleBridge');
const { runTranslateChapter } = require('../../translate/pipeline/chapterOrchestrator');
const {
  isJapaneseToVietnamese,
  resolveSfxOrSanitize,
  findResidualTranslations,
  markResidualFlags,
  applyVerificationGateFallback,
  buildFontStackString,
} = require('../../translate/pipeline/verificationGate');

async function makePngBuf() {
  return sharp({
    create: { width: 32, height: 48, channels: 3, background: { r: 220, g: 220, b: 220 } },
  })
    .png()
    .toBuffer();
}

describe('Mission 56 Hardening Suite', () => {
  afterEach(() => {
    setPluginConsoleSender(null);
    jest.restoreAllMocks();
  });

  describe('frame hardening', () => {
    test('exports dimension/pixel bounds and guards null inputs, frames, meta, and box', async () => {
      expect(typeof MAX_FRAME_DIM).toBe('number');
      expect(typeof MAX_FRAME_PIXELS).toBe('number');

      await expect(frameFromInput(null)).rejects.toThrow('INVALID_IMAGE_INPUT');
      expect(() => toSharp(null)).toThrow('INVALID_FRAME');
      await expect(extractFrame(null, null)).rejects.toThrow('INVALID_FRAME');

      const buf = await makePngBuf();
      const frame = await frameFromInput(buf, null);
      expect(frame.info.width).toBe(32);

      const extracted = await extractFrame(frame, null);
      expect(extracted.data).toBe(frame.data);

      const rebuilt = await fromSharp(toSharp(frame), null);
      expect(rebuilt.info.width).toBe(32);
    });
  });

  describe('pageNumber hardening', () => {
    test('exports MAX_PAGE_NUMBER and handles negative index, huge numbers, and NUL filenames safely', () => {
      expect(typeof MAX_PAGE_NUMBER).toBe('number');
      expect(resolvePageNumber('cover.jpg', -5)).toBe(1);
      expect(resolvePageNumber('999999999999999999999.jpg', 2)).toBe(3);
      expect(resolvePageNumber('005\0.jpg', 0)).toBe(1);
    });
  });

  describe('pluginConsoleBridge hardening', () => {
    test('exports limits, truncates huge lines/args, survives unserializable objects, and strips control chars in pluginId', () => {
      expect(typeof MAX_CONSOLE_ARGS).toBe('number');
      expect(typeof MAX_CONSOLE_LINE_LENGTH).toBe('number');

      const hostile = {
        toJSON() {
          throw new Error('json fail');
        },
        toString() {
          throw new Error('string fail');
        },
      };
      const cyclicNull = Object.create(null);
      cyclicNull.self = cyclicNull;

      expect(() => formatPluginConsoleArgs([hostile, cyclicNull])).not.toThrow();

      const bigArgs = Array.from({ length: MAX_CONSOLE_ARGS + 10 }, () => 'A'.repeat(1000));
      const formatted = formatPluginConsoleArgs(bigArgs);
      expect(formatted.length).toBeLessThanOrEqual(MAX_CONSOLE_LINE_LENGTH + 20);

      const captured = [];
      setPluginConsoleSender((p) => captured.push(p));
      emitPluginConsole('bad\nplugin\0id', 'info', ['ok']);
      expect(captured).toHaveLength(1);
      expect(captured[0].pluginId).toBe('badpluginid');
    });
  });

  describe('chapterOrchestrator hardening', () => {
    test('rejects null pipeline, short-circuits empty/null images without model loading, and guards null callbacks/steps', async () => {
      await expect(runTranslateChapter(null, [])).rejects.toThrow('INVALID_PIPELINE');

      const ensureModel = jest.fn();
      const emptyRes = await runTranslateChapter(
        { _modelManager: { ensureModel } },
        null,
        null,
        'not-a-fn'
      );
      expect(Array.isArray(emptyRes)).toBe(true);
      expect(emptyRes).toHaveLength(0);
      expect(ensureModel).not.toHaveBeenCalled();

      const buf = await makePngBuf();
      const mockPipeline = {
        _modelManager: { ensureModel: jest.fn(async () => {}) },
        _getDetectionStep: jest.fn(async () => ({ detect: async () => null })),
        _getOCRStep: jest.fn(async () => ({ recognize: async () => null })),
        _getTranslationStep: jest.fn(async () => ({ translate: async () => null })),
        _getInpaintingStep: jest.fn(async () => ({ inpaint: async (b) => b })),
        _cache: {
          getDetections: () => ({ hit: false }),
          setDetections: () => {},
          getOcr: () => ({ hit: false }),
          setOcr: () => {},
        },
      };

      const res = await runTranslateChapter(
        mockPipeline,
        [{ path: 'p1.png', buffer: buf }, null],
        null,
        null
      );
      expect(res).toHaveLength(2);
      expect(res.totalOcr).toBe(0);
    });
  });

  describe('verificationGate hardening', () => {
    test('handles null/non-object inputs, avoids prototype key collisions, and strips CSS injection from font stacks', () => {
      expect(isJapaneseToVietnamese(null)).toBe(true);
      expect(typeof resolveSfxOrSanitize('toString', 'toString')).toBe('string');
      expect(typeof resolveSfxOrSanitize('constructor', 'constructor')).toBe('string');
      expect(() => resolveSfxOrSanitize(null, 123)).not.toThrow();

      expect(findResidualTranslations(null)).toEqual([]);
      expect(markResidualFlags(null)).toEqual({ flagged: [], finalResidualCount: 0 });
      expect(applyVerificationGateFallback(null)).toEqual([]);
      expect(() => applyVerificationGateFallback([null, { text: 'abc', isTranslated: false }], null)).not.toThrow();

      const stack = buildFontStackString([null, 123, 'Arial; color: red', 'Noto Sans']);
      expect(stack).not.toContain(';');
      expect(stack).toContain('"Noto Sans"');
    });
  });
});
