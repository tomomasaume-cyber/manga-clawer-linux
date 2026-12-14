const { detectBanner } = require('../../export/image/detectors/bannerDetector');
const blankPageDetector = require('../../export/image/detectors/blankPageDetector');
const edgeRepetitionDetector = require('../../export/image/detectors/edgeRepetitionDetector');
const qrDetector = require('../../export/image/detectors/qrDetector');
const generator = require('../../plugins/PluginCodeGenerator');
const PluginValidator = require('../../plugins/PluginValidator');

describe('Mission 58 Hardening', () => {
  describe('bannerDetector', () => {
    test('rejects non-finite and overflow dimensions safely', () => {
      expect(detectBanner({ width: Infinity, height: 100 })).toEqual({ isBanner: false, aspectRatio: 0 });
      expect(detectBanner({ width: 1000, height: Infinity })).toEqual({ isBanner: false, aspectRatio: 0 });
      expect(detectBanner({ width: NaN, height: 500 })).toEqual({ isBanner: false, aspectRatio: 0 });
      expect(detectBanner({ width: Number.MAX_VALUE, height: 1e-308 })).toEqual({ isBanner: false, aspectRatio: 0 });
    });

    test('coerces numeric strings consistently when valid', () => {
      expect(detectBanner({ width: '1000', height: '100' })).toEqual({
        isBanner: true,
        aspectRatio: 10,
        reasonCode: 'aspect_ratio',
      });
    });
  });

  describe('blankPageDetector', () => {
    test('exports MAX_RAW_PIXELS constant and rejects invalid raw buffers', () => {
      expect(blankPageDetector.MAX_RAW_PIXELS).toBe(1_000_000);

      // Plain object / string data must be rejected
      expect(
        blankPageDetector.classifyBlankFromRaw('aaaa', { width: 1, height: 1, channels: 4 })
      ).toEqual({ isBlank: false, confidence: 0, avgMean: 128 });

      // Invalid channels / non-integer dimensions must be rejected
      const buf = Buffer.alloc(16, 255);
      expect(
        blankPageDetector.classifyBlankFromRaw(buf, { width: 1.5, height: 2, channels: 4 })
      ).toEqual({ isBlank: false, confidence: 0, avgMean: 128 });
      expect(
        blankPageDetector.classifyBlankFromRaw(buf, { width: 2, height: 2, channels: 5 })
      ).toEqual({ isBlank: false, confidence: 0, avgMean: 128 });

      // Exceeding MAX_RAW_PIXELS must be rejected immediately
      expect(
        blankPageDetector.classifyBlankFromRaw(buf, { width: 2000, height: 1000, channels: 1 })
      ).toEqual({ isBlank: false, confidence: 0, avgMean: 128 });
    });
  });

  describe('edgeRepetitionDetector', () => {
    test('exports MAX_EDGE_IMAGES and rejects negative / out-of-range / non-integer indices', () => {
      expect(edgeRepetitionDetector.MAX_EDGE_IMAGES).toBe(10_000);
      expect(edgeRepetitionDetector.isEdgePage(-1, 10)).toBe(false);
      expect(edgeRepetitionDetector.isEdgePage(10, 10)).toBe(false);
      expect(edgeRepetitionDetector.isEdgePage(1.5, 10)).toBe(false);
      expect(edgeRepetitionDetector.isEdgePage(-1, 0)).toBe(false);
      expect(edgeRepetitionDetector.isEdgePage(0, 10)).toBe(true);
    });

    test('skips malformed buckets and images without throwing', () => {
      const buckets = [
        null,
        { id: 'c1', images: [null, { index: 0, totalPages: 5, hash: 'h1', fullPath: '/a.jpg' }] },
        { id: 'c2', images: [undefined, { index: 0, totalPages: 5, hash: 'h1', fullPath: '/b.jpg' }] },
      ];
      const res = edgeRepetitionDetector.detectEdgeCreditPages(buckets);
      expect(res).toEqual(new Set(['/a.jpg', '/b.jpg']));
    });

    test('caps edgeImages processing at MAX_EDGE_IMAGES', () => {
      const imgsA = [];
      const imgsB = [];
      for (let i = 0; i < 6000; i++) {
        imgsA.push({ index: 0, totalPages: 5, hash: `h_${i}`, fullPath: `/a_${i}.jpg` });
        imgsB.push({ index: 0, totalPages: 5, hash: `h_${i}`, fullPath: `/b_${i}.jpg` });
      }
      const res = edgeRepetitionDetector.detectEdgeCreditPages([
        { id: 'c1', images: imgsA },
        { id: 'c2', images: imgsB },
      ]);
      // Second bucket's items beyond MAX_EDGE_IMAGES cap are not paired beyond cap
      expect(res.has('/b_5999.jpg')).toBe(false);
    });
  });

  describe('qrDetector', () => {
    test('freezes DONATE_OR_GROUP_PATTERNS and exports MAX_QR_TEXT_LENGTH', () => {
      expect(Object.isFrozen(qrDetector.DONATE_OR_GROUP_PATTERNS)).toBe(true);
      expect(qrDetector.MAX_QR_TEXT_LENGTH).toBe(2048);
    });

    test('clamps oversized or invalid resize options safely', async () => {
      // Minimal valid 1x1 white PNG
      const whitePng = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
        'base64'
      );
      const res = await qrDetector.detectQrCode(whitePng, {
        maxWidth: 999999,
        maxHeight: -50,
        avgMean: NaN,
      });
      expect(res).toEqual({ hasQr: false });
    });
  });

  describe('PluginCodeGenerator', () => {
    const validator = new PluginValidator();

    test('handles missing/null arguments gracefully and produces valid plugin source', () => {
      const code = generator.generate();
      const result = validator.validate(code);
      expect(result.isValid).toBe(true);
    });

    test('sanitizes dangerous baseUrl schemes and invalid domains/selectors', () => {
      const code = generator.generate({
        siteInfo: {
          id: 'safe-site',
          name: 'Safe Site\0',
          baseUrl: 'javascript:alert(1)',
          hostname: 'safe.example.com',
          domains: ['', null, 123, '  safe.example.com  '],
        },
        detected: {
          titleSelector: 123,
          descriptionSelector: 456,
          coverSelector: null,
        },
      });
      expect(code).not.toContain('javascript:alert(1)');
      expect(code).toContain("baseUrl: 'https://safe.example.com'");
      expect(code).toContain("'safe.example.com'");
      expect(code).not.toContain("'123'");
      expect(validator.validate(code).isValid).toBe(true);
    });

    test('escapes null bytes in strings and strips them in comments', () => {
      expect(generator._escapeString('hello\0world')).toBe('hello\\0world');
      expect(generator._escapeComment('hello\0world*/test')).toBe('helloworld* /test');
    });
  });
});
