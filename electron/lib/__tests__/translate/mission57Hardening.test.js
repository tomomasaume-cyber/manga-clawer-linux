'use strict';

const sharp = require('sharp');

const { runTranslateImage } = require('../../translate/pipeline/singleImageOrchestrator');
const {
  resolveOcrCloudProvider,
  runStandaloneDetection,
  runStandaloneOCR,
  runStandaloneTranslation,
  runStandaloneInpainting,
  runTranslateTextSegments,
} = require('../../translate/pipeline/studioStepRunners');
const { detectFormat, SUPPORTED_EXTENSIONS } = require('../../reader/formatDetector');
const { clampZoomFactor, DEFAULT_ZOOM_FACTOR, ZOOM_STEPS } = require('../../windowZoomUtils');
const {
  computeDHash,
  hammingDistance,
  clusterSimilarImages,
  MAX_CLUSTER_ITEMS,
} = require('../../export/image/detectors/fuzzyHashMatcher');

async function makePngBuf() {
  return sharp({
    create: { width: 32, height: 48, channels: 3, background: { r: 220, g: 220, b: 220 } },
  })
    .png()
    .toBuffer();
}

describe('Mission 57 Hardening Suite', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('singleImageOrchestrator hardening', () => {
    test('rejects null pipeline/imageBuffer and handles missing _cache, invalid onProgress, and null step outputs', async () => {
      await expect(runTranslateImage(null, Buffer.alloc(1))).rejects.toThrow('INVALID_PIPELINE');
      await expect(runTranslateImage({}, null)).rejects.toThrow('INVALID_IMAGE_BUFFER');

      const buf = await makePngBuf();
      const mockPipeline = {
        _modelManager: { ensureModel: jest.fn(async () => {}) },
        _getDetectionStep: jest.fn(async () => ({ detect: async () => null })),
        _getOCRStep: jest.fn(async () => ({ recognize: async () => null })),
        _getTranslationStep: jest.fn(async () => ({ translate: async () => null })),
        _getInpaintingStep: jest.fn(async () => ({ inpaint: async (b) => b })),
      };

      const res = await runTranslateImage(mockPipeline, buf, null, 'not-a-fn');
      expect(res.width).toBe(32);
      expect(res.height).toBe(48);
      expect(res.detectedCount).toBe(0);
      expect(res.ocrCount).toBe(0);
    });
  });

  describe('studioStepRunners hardening', () => {
    test('guards null settings, null pipeline/imageBuffer, malformed arrays, and non-array step results', async () => {
      expect(() => resolveOcrCloudProvider(null)).not.toThrow();

      await expect(runStandaloneDetection(null, Buffer.alloc(1))).rejects.toThrow('INVALID_PIPELINE');
      await expect(runStandaloneDetection({}, null)).rejects.toThrow('INVALID_IMAGE_BUFFER');
      await expect(runStandaloneOCR(null, Buffer.alloc(1))).rejects.toThrow('INVALID_PIPELINE');
      await expect(runStandaloneOCR({}, null)).rejects.toThrow('INVALID_IMAGE_BUFFER');
      await expect(runStandaloneTranslation(null, [])).rejects.toThrow('INVALID_PIPELINE');
      await expect(runStandaloneInpainting(null, Buffer.alloc(1))).rejects.toThrow('INVALID_PIPELINE');
      await expect(runStandaloneInpainting({}, null)).rejects.toThrow('INVALID_IMAGE_BUFFER');
      await expect(runTranslateTextSegments(null, [])).rejects.toThrow('INVALID_PIPELINE');

      const buf = await makePngBuf();
      const mockPipeline = {
        _modelManager: { ensureModel: jest.fn(async () => {}) },
        _getDetectionStep: jest.fn(async () => ({ detect: async () => null })),
        _getOCRStep: jest.fn(async () => ({ recognize: async () => null })),
        _getTranslationStep: jest.fn(() => ({ translate: async () => null })),
        _getInpaintingStep: jest.fn(async () => ({ inpaint: async (b) => b })),
      };

      expect(await runStandaloneDetection(mockPipeline, buf, null, 'bad-fn')).toEqual([]);
      expect(await runStandaloneOCR(mockPipeline, buf, [null, { bbox: [0, 0, 10, 10] }], null, 'bad-fn')).toEqual([]);
      expect(await runStandaloneTranslation(mockPipeline, [null, { text: 'hi' }], null, 'bad-fn')).toEqual([]);
      const inp = await runStandaloneInpainting(mockPipeline, buf, [null], null, 'bad-fn');
      expect(Buffer.isBuffer(inp.cleanImage)).toBe(true);
      expect(await runTranslateTextSegments(mockPipeline, [null], null)).toEqual([]);
    });
  });

  describe('formatDetector hardening', () => {
    test('freezes SUPPORTED_EXTENSIONS, rejects NUL bytes and prototype keys, and trims whitespace', () => {
      expect(Object.isFrozen(SUPPORTED_EXTENSIONS)).toBe(true);
      expect(detectFormat('book.cbz\0')).toBeNull();
      expect(detectFormat('book\0.cbz')).toBeNull();
      expect(detectFormat('  book.cbz  ')).toBe('cbz');
      expect(detectFormat('file.toString')).toBeNull();
      expect(detectFormat('file.constructor')).toBeNull();
    });
  });

  describe('windowZoomUtils hardening', () => {
    test('freezes ZOOM_STEPS and ignores boolean/object/array inputs in clampZoomFactor', () => {
      expect(Object.isFrozen(ZOOM_STEPS)).toBe(true);
      expect(clampZoomFactor(true)).toBe(DEFAULT_ZOOM_FACTOR);
      expect(clampZoomFactor(false)).toBe(DEFAULT_ZOOM_FACTOR);
      expect(clampZoomFactor({})).toBe(DEFAULT_ZOOM_FACTOR);
      expect(clampZoomFactor([2])).toBe(DEFAULT_ZOOM_FACTOR);
      expect(clampZoomFactor(Symbol('z'))).toBe(DEFAULT_ZOOM_FACTOR);
    });
  });

  describe('fuzzyHashMatcher hardening', () => {
    test('exports MAX_CLUSTER_ITEMS, validates computeDHash input, bounds oversized hashes, and ignores invalid cluster items', async () => {
      expect(typeof MAX_CLUSTER_ITEMS).toBe('number');
      await expect(computeDHash(null)).rejects.toThrow('INVALID_IMAGE_BUFFER');
      expect(hammingDistance('a'.repeat(500), 'a'.repeat(500))).toBe(64);

      const clusters = clusterSimilarImages(
        [null, { fullPath: '/bad.jpg', hash: 12345 }, { fullPath: '/obj.jpg', hash: {} }],
        null
      );
      expect(clusters).toEqual([]);

      const validClusters = clusterSimilarImages(
        [
          { fullPath: '/1.jpg', hash: '0'.repeat(64) },
          { fullPath: '/2.jpg', hash: '0'.repeat(62) + '11' },
        ],
        { maxDistance: NaN, maxRatioDiff: -1 }
      );
      expect(validClusters).toHaveLength(1);
    });
  });
});
