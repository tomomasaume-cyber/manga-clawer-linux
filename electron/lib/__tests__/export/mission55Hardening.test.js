'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const cheerio = require('cheerio');

const { resolveOutputExt, encodeFrame } = require('../../export/image/pipeline/encodeOutput');
const { executeChain } = require('../../export/image/pipeline/executeChain');
const {
  normalizeActions,
  resolveStepParams,
  MAX_PIPELINE_ACTIONS,
} = require('../../export/image/pipeline/actionRegistry');
const {
  pdfToPng,
  MAX_PDF_BYTES,
  MAX_VIEWPORT_SCALE,
  MAX_CANVAS_PIXELS,
} = require('../../shared/pdfToPng');
const {
  extractEmbeddedStateJson,
  findChapterArrayInJson,
  findImageArrayInJson,
  detectHtmlChapterPagination,
  MAX_HTML_CHARS,
  MAX_WALK_NODES,
} = require('../../plugins/spaJsonAnalyzer');

async function makeRawFrame() {
  const { data, info } = await sharp({
    create: { width: 40, height: 60, channels: 3, background: { r: 200, g: 200, b: 200 } },
  })
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, info: { width: info.width, height: info.height, channels: info.channels }, scale: 1 };
}

describe('Mission 55 Hardening Suite', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mission55-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  describe('encodeOutput hardening', () => {
    test('resolveOutputExt rejects prototype keys and path traversal extensions', () => {
      expect(resolveOutputExt('.jpg', 'constructor')).toBe('.jpg');
      expect(resolveOutputExt('.jpg', 'toString')).toBe('.jpg');
      expect(resolveOutputExt('../../evil', 'original')).toBe('.jpg');
      expect(resolveOutputExt('   ', 'original')).toBe('.jpg');
      expect(resolveOutputExt('.JPG', 'original')).toBe('.JPG');
    });

    test('encodeFrame rejects invalid frame, handles null options, and ignores invalid chromaSubsampling', async () => {
      await expect(encodeFrame(null)).rejects.toThrow('INVALID_FRAME');

      const frame = await makeRawFrame();
      const resNull = await encodeFrame(frame, null, '.jpg');
      expect(Buffer.isBuffer(resNull.buffer)).toBe(true);

      const resChroma = await encodeFrame(frame, { format: 'jpg', chromaSubsampling: '9:9:9' }, '.jpg');
      expect(Buffer.isBuffer(resChroma.buffer)).toBe(true);
    });
  });

  describe('executeChain hardening', () => {
    test('handles null options/actions/callbacks, NaN stopBefore, and unknown actions cleanly', async () => {
      const baseFrame = await makeRawFrame();

      const resNull = await executeChain({
        baseFrame,
        actions: null,
        fileOverrides: null,
        isCancelled: null,
        context: null,
        stopBefore: NaN,
      });
      expect(resNull.frames).toEqual([baseFrame]);
      expect(resNull.stepInfos).toEqual([]);

      const resSkipUnknown = await executeChain({
        baseFrame,
        actions: [null, { id: 'bad', type: 'unknown' }, { id: 'c', type: 'crop', enabled: false }],
        stopBefore: NaN,
      });
      expect(resSkipUnknown.frames).toEqual([baseFrame]);
      expect(resSkipUnknown.stepInfos).toEqual([{ skipped: true }]);
    });
  });

  describe('actionRegistry hardening', () => {
    test('exports MAX_PIPELINE_ACTIONS, guards resolveStepParams, and strips prototype keys', () => {
      expect(typeof MAX_PIPELINE_ACTIONS).toBe('number');
      expect(MAX_PIPELINE_ACTIONS).toBeGreaterThan(0);

      expect(resolveStepParams(null)).toEqual({ enabled: false, params: {} });
      expect(resolveStepParams({ type: 'unknown_action' })).toEqual({ enabled: false, params: {} });

      const pollutedParams = JSON.parse('{"__proto__":{"polluted":true},"tolerance":15}');
      const normalized = normalizeActions(
        Array.from({ length: MAX_PIPELINE_ACTIONS + 10 }, (_, idx) => ({
          id: `c_${idx}`,
          type: 'crop',
          params: pollutedParams,
        }))
      );
      expect(normalized).toHaveLength(MAX_PIPELINE_ACTIONS);
      expect(Object.prototype.hasOwnProperty.call(normalized[0].params, '__proto__')).toBe(false);
    });
  });

  describe('pdfToPng hardening', () => {
    test('exports PDF bounds and rejects invalid, symlinked, or oversized PDF inputs', async () => {
      expect(typeof MAX_PDF_BYTES).toBe('number');
      expect(typeof MAX_VIEWPORT_SCALE).toBe('number');
      expect(typeof MAX_CANVAS_PIXELS).toBe('number');

      await expect(pdfToPng(null)).rejects.toThrow('INVALID_PDF_INPUT');
      await expect(pdfToPng('   ')).rejects.toThrow('INVALID_PDF_INPUT');

      const realPdf = path.join(tmpRoot, 'real.pdf');
      fs.writeFileSync(realPdf, '%PDF-1.4\n', 'utf8');
      const symPdf = path.join(tmpRoot, 'sym.pdf');
      fs.symlinkSync(realPdf, symPdf);

      await expect(pdfToPng(symPdf)).rejects.toThrow('UNSUPPORTED_PDF_FILE');

      const origLstat = fs.promises.lstat;
      jest.spyOn(fs.promises, 'lstat').mockImplementation(async (p, ...args) => {
        if (p === realPdf) {
          return {
            isSymbolicLink: () => false,
            isFile: () => true,
            size: MAX_PDF_BYTES + 1,
          };
        }
        return origLstat.call(fs.promises, p, ...args);
      });
      await expect(pdfToPng(realPdf)).rejects.toThrow('PDF_FILE_TOO_LARGE');

      await expect(pdfToPng(Buffer.from('%PDF-1.4\n'), { outputFileMaskFunc: 'not-a-fn' })).rejects.toThrow(
        /outputFileMaskFunc/i
      );
    });
  });

  describe('spaJsonAnalyzer hardening', () => {
    test('exports size/walk caps, blocks oversized HTML, and filters non-HTTP(S) chapter/image URLs', () => {
      expect(typeof MAX_HTML_CHARS).toBe('number');
      expect(typeof MAX_WALK_NODES).toBe('number');

      expect(extractEmbeddedStateJson('x'.repeat(MAX_HTML_CHARS + 10))).toEqual([]);

      const chapterJson = {
        chapters: [
          { title: 'Chap Bad', url: 'javascript:alert(1)' },
          { title: 'Chap File', url: 'file:///etc/passwd' },
          { title: 'Chap Good', url: 'https://example.com/c1' },
        ],
      };
      const chMatch = findChapterArrayInJson(chapterJson, 'https://example.com/manga/1');
      expect(chMatch).not.toBeNull();
      expect(chMatch.chapters.map((c) => c.url)).toEqual(['https://example.com/c1']);

      const imgJson = {
        pages: [
          'javascript:alert(1)',
          'file:///etc/passwd',
          'https://cdn.example.com/1.jpg',
          'https://cdn.example.com/2.jpg',
        ],
      };
      const imgMatch = findImageArrayInJson(imgJson, 'https://example.com/c1');
      expect(imgMatch).not.toBeNull();
      expect(imgMatch.images).toEqual([
        'https://cdn.example.com/1.jpg',
        'https://cdn.example.com/2.jpg',
      ]);

      const $ = cheerio.load('<div class="pagination"><a href="?page=2">2</a></div>');
      expect(detectHtmlChapterPagination(null, 'https://example.com/m')).toEqual({ detected: false });
      expect(detectHtmlChapterPagination($, 'javascript:alert(1)')).toEqual({ detected: false });
    });
  });
});
