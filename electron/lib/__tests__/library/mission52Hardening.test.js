'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const {
  LibraryScanCache,
  MAX_CACHE_BYTES,
  MAX_ENTRIES,
} = require('../../library/libraryScanCache');
const {
  listChapterImageFiles,
  CHAPTER_PDF_RASTER_SUBDIR,
} = require('../../library/listChapterImageFiles');
const {
  buildEpubFromImages,
  exportEpubCore,
} = require('../../export/epub/exportEpubCore');
const { createDownloadAdapters } = require('../../workflow/adapters/downloadAdapters');
const {
  planFindReplace,
  planSequenceNumbers,
  planInsertRemove,
  planChangeCase,
  planRegexReplace,
  planTruncate,
  planExtension,
  planDeleteDsStore,
} = require('../../export/rename/categories');

// Valid 1x1 transparent PNG
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

describe('Mission 52 Hardening Suite', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mission52-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  describe('LibraryScanCache hardening', () => {
    test('exports MAX_CACHE_BYTES and MAX_ENTRIES and handles null constructor options', () => {
      expect(typeof MAX_CACHE_BYTES).toBe('number');
      expect(MAX_CACHE_BYTES).toBeGreaterThan(0);
      expect(typeof MAX_ENTRIES).toBe('number');
      expect(MAX_ENTRIES).toBeGreaterThan(0);
      expect(() => new LibraryScanCache(null)).not.toThrow();
    });

    test('empty, whitespace, and null keys do not resolve to process.cwd()', () => {
      const cacheFile = path.join(tmpRoot, 'scan-cache.json');
      const cache = new LibraryScanCache({ filePath: cacheFile });
      const cwdItem = { mangaTitle: 'Real CWD Entry' };

      cache.set(process.cwd(), 111, 222, cwdItem);
      expect(cache.get('', 111, 222)).toBeNull();
      expect(cache.get('   ', 111, 222)).toBeNull();
      expect(cache.get(null, 111, 222)).toBeNull();

      // Calling set or invalidate with empty key must not clobber process.cwd()
      cache.set('', 111, 222, { mangaTitle: 'Clobbered' });
      expect(cache.get(process.cwd(), 111, 222)).toEqual(cwdItem);
      cache.invalidate('   ');
      expect(cache.get(process.cwd(), 111, 222)).toEqual(cwdItem);
    });

    test('loadFromDisk skips prototype-polluting keys, rejects symlinks, and enforces MAX_CACHE_BYTES', () => {
      const cacheFile = path.join(tmpRoot, 'poison.json');
      const rawJson =
        '{"__proto__":{"dirMtimeMs":1,"dbMtimeMs":1,"item":{"polluted":true}},' +
        '"constructor":{"dirMtimeMs":1,"dbMtimeMs":1,"item":{"bad":true}},' +
        '"prototype":{"dirMtimeMs":1,"dbMtimeMs":1,"item":{"bad":true}},' +
        '"/valid/path":{"dirMtimeMs":10,"dbMtimeMs":20,"item":{"mangaTitle":"Safe"}}}';
      fs.writeFileSync(cacheFile, rawJson, 'utf8');

      const cache = new LibraryScanCache({ filePath: cacheFile });
      cache.loadFromDisk();
      expect(cache.map.has('__proto__')).toBe(false);
      expect(cache.map.has('constructor')).toBe(false);
      expect(cache.map.has('prototype')).toBe(false);
      expect(cache.get('/valid/path', 10, 20)).toEqual({ mangaTitle: 'Safe' });

      // Symlinked cache file must be rejected
      const symlinkCacheFile = path.join(tmpRoot, 'symlink-cache.json');
      fs.symlinkSync(cacheFile, symlinkCacheFile);
      const symCache = new LibraryScanCache({ filePath: symlinkCacheFile });
      symCache.loadFromDisk();
      expect(symCache.map.size).toBe(0);

      // Oversized cache file must be rejected
      const origLstat = fs.lstatSync;
      jest.spyOn(fs, 'lstatSync').mockImplementation((p, ...args) => {
        if (p === cacheFile) {
          return {
            isFile: () => true,
            isSymbolicLink: () => false,
            size: MAX_CACHE_BYTES + 1,
          };
        }
        return origLstat.call(fs, p, ...args);
      });
      const bigCache = new LibraryScanCache({ filePath: cacheFile });
      bigCache.loadFromDisk();
      expect(bigCache.map.size).toBe(0);
    });

    test('flushNow cleans up temporary file when renameSync fails', () => {
      const cacheFile = path.join(tmpRoot, 'flush-fail.json');
      const cache = new LibraryScanCache({ filePath: cacheFile });
      cache.set('/manga/one', 100, null, { mangaTitle: 'One' });

      jest.spyOn(fs, 'renameSync').mockImplementation(() => {
        throw new Error('EACCES mock failure');
      });

      expect(() => cache.flushNow()).not.toThrow();
      const leftovers = fs.readdirSync(tmpRoot).filter((name) => name.includes('.tmp.'));
      expect(leftovers).toEqual([]);
    });
  });

  describe('listChapterImageFiles hardening', () => {
    test('handles null options and ignores subdirectories and symlinked files named like images', () => {
      const chapDir = path.join(tmpRoot, 'chapter1');
      fs.mkdirSync(chapDir, { recursive: true });
      const realImg = path.join(tmpRoot, 'outside.jpg');
      fs.writeFileSync(realImg, Buffer.from(TINY_PNG_BASE64, 'base64'));

      fs.writeFileSync(path.join(chapDir, '01.jpg'), 'real');
      fs.mkdirSync(path.join(chapDir, '02.jpg'));
      fs.symlinkSync(realImg, path.join(chapDir, '03.jpg'));

      const res = listChapterImageFiles(chapDir, null);
      expect(res.ok).toBe(true);
      expect(res.files).toEqual(['01.jpg']);
    });

    test('rejects symlinked chapterDir and symlinked raster subdir, and ignores non-file raster entries', () => {
      const realDir = path.join(tmpRoot, 'real-chap');
      fs.mkdirSync(realDir, { recursive: true });
      fs.writeFileSync(path.join(realDir, '01.png'), 'real');

      const symlinkDir = path.join(tmpRoot, 'sym-chap');
      fs.symlinkSync(realDir, symlinkDir);

      const symRes = listChapterImageFiles(symlinkDir);
      expect(symRes.ok).toBe(false);
      expect(symRes.files).toEqual([]);

      // Symlinked _drive_pdf_pages dir should return []
      const pdfChap = path.join(tmpRoot, 'pdf-chap');
      fs.mkdirSync(pdfChap, { recursive: true });
      const outsideRaster = path.join(tmpRoot, 'outside-raster');
      fs.mkdirSync(outsideRaster, { recursive: true });
      fs.writeFileSync(path.join(outsideRaster, 'page_01.png'), 'raster');
      fs.symlinkSync(outsideRaster, path.join(pdfChap, CHAPTER_PDF_RASTER_SUBDIR));

      const pdfSymRes = listChapterImageFiles(pdfChap);
      expect(pdfSymRes).toEqual({ ok: true, files: [] });

      // Regular _drive_pdf_pages ignores subdirs and symlinks inside it
      const cleanPdfChap = path.join(tmpRoot, 'clean-pdf-chap');
      const rasterDir = path.join(cleanPdfChap, CHAPTER_PDF_RASTER_SUBDIR);
      fs.mkdirSync(rasterDir, { recursive: true });
      fs.writeFileSync(path.join(rasterDir, 'page_01.png'), 'ok');
      fs.mkdirSync(path.join(rasterDir, 'page_02.png'));
      fs.symlinkSync(path.join(rasterDir, 'page_01.png'), path.join(rasterDir, 'page_03.png'));

      const cleanPdfRes = listChapterImageFiles(cleanPdfChap);
      expect(cleanPdfRes.ok).toBe(true);
      expect(cleanPdfRes.files).toEqual([`${CHAPTER_PDF_RASTER_SUBDIR}/page_01.png`]);
    });
  });

  describe('exportEpubCore & buildEpubFromImages hardening', () => {
    test('returns { ok: false } instead of throwing on null/non-object params or non-array images', async () => {
      const r1 = await buildEpubFromImages(null);
      const r2 = await buildEpubFromImages(undefined);
      const r3 = await exportEpubCore(null);
      const r4 = await exportEpubCore(undefined);
      const r5 = await buildEpubFromImages({ images: 'not-an-array', outputPath: path.join(tmpRoot, 'a.epub') });
      const r6 = await exportEpubCore({ images: 'abc', outputDir: tmpRoot });

      for (const res of [r1, r2, r3, r4, r5, r6]) {
        expect(res.ok).toBe(false);
        expect(typeof res.error).toBe('string');
      }
    });

    test('handles null metadata and null onProgress without throwing, and clamps maxMbPerFile safely', async () => {
      const imgPath = path.join(tmpRoot, 'p1.png');
      fs.writeFileSync(imgPath, Buffer.from(TINY_PNG_BASE64, 'base64'));
      const outPath = path.join(tmpRoot, 'out', 'book.epub');

      const buildRes = await buildEpubFromImages({
        images: [{ path: imgPath }],
        outputPath: outPath,
        metadata: null,
        onProgress: null,
      });
      expect(buildRes.ok).toBe(true);
      expect(fs.existsSync(outPath)).toBe(true);

      const splitOutDir = path.join(tmpRoot, 'split-out');
      const splitRes = await exportEpubCore({
        images: [{ path: imgPath, sz: NaN }],
        mangaTitle: '../../escape',
        outputDir: splitOutDir,
        packMode: 'sizeSplit',
        maxMbPerFile: NaN,
        metadata: null,
        onProgress: null,
      });
      expect(splitRes.ok).toBe(true);
      expect(splitRes.outputFiles.length).toBeGreaterThan(0);
      for (const f of splitRes.outputFiles) {
        const rel = path.relative(path.resolve(splitOutDir), path.resolve(f));
        expect(rel).not.toBe('..');
        expect(rel.startsWith(`..${path.sep}`)).toBe(false);
        expect(path.isAbsolute(rel)).toBe(false);
        expect(fs.existsSync(f)).toBe(true);
      }
    });
  });

  describe('createDownloadAdapters hardening', () => {
    test('handles null factory deps, null node/inputs/onProgress cleanly', async () => {
      const adapters = createDownloadAdapters(null);
      await expect(adapters.downloader(null, null, null)).rejects.toThrow('Danh sách chapter trống');
    });

    test('rejects invalid/non-HTTP(S) chapter URLs and null chapter entries without calling downloadChapter', async () => {
      const calledUrls = [];
      const mockConnectors = {
        detectSiteIdFromUrl: () => 'site1',
        downloadChapter: jest.fn(async (_siteId, payload) => {
          calledUrls.push(payload.chapterUrl);
          const chDir = path.join(payload.baseSaveDir, 'SafeManga', 'Chap2');
          fs.mkdirSync(chDir, { recursive: true });
          return { ok: true, outputDir: chDir, totalPages: 1 };
        }),
      };

      const baseDir = path.join(tmpRoot, 'downloads');
      const adapters = createDownloadAdapters({ activeConnectors: mockConnectors });
      const res = await adapters.downloader(
        { data: { outputBaseDir: baseDir } },
        {
          mangaTitle: 'Test',
          chapter_list: [
            null,
            { title: 'Bad File', url: 'file:///etc/passwd' },
            { title: 'Bad JS', url: 'javascript:alert(1)' },
            { title: 'Empty', url: '   ' },
            { title: 'Valid', url: 'https://example.com/ch1' },
          ],
        },
        null
      );

      expect(calledUrls).toEqual(['https://example.com/ch1']);
      expect(res.chapter_list).toHaveLength(1);
    });

    test('fallback mode prevents traversal via .. in mangaTitle or chapterTitle', async () => {
      const baseDir = path.join(tmpRoot, 'fallback-dl');
      const adapters = createDownloadAdapters({});
      const res = await adapters.downloader(
        { data: { outputBaseDir: baseDir } },
        {
          mangaTitle: '..',
          chapter_list: [{ title: '../..', url: 'https://example.com/c1' }],
        }
      );

      const relManga = path.relative(path.resolve(baseDir), path.resolve(res.images_dir));
      expect(relManga).not.toBe('');
      expect(relManga.startsWith('..')).toBe(false);
      expect(path.isAbsolute(relManga)).toBe(false);

      const chOut = res.chapter_list[0].outputDir;
      const relChap = path.relative(path.resolve(baseDir), path.resolve(chOut));
      expect(relChap.startsWith('..')).toBe(false);
      expect(path.isAbsolute(relChap)).toBe(false);
    });
  });

  describe('rename categories hardening', () => {
    const sampleFile = {
      name: 'Alpha 01.jpg',
      kind: 'file',
      ext: '.jpg',
      absPath: '/tmp/Alpha 01.jpg',
      relPath: 'Alpha 01.jpg',
      parentRel: '',
    };

    test('all 8 planner functions tolerate null options, params, entries, and malformed entries', () => {
      const planners = [
        planFindReplace,
        planSequenceNumbers,
        planInsertRemove,
        planChangeCase,
        planRegexReplace,
        planTruncate,
        planExtension,
        planDeleteDsStore,
      ];
      for (const fn of planners) {
        expect(() => fn(null)).not.toThrow();
        expect(() => fn({ entries: null, params: null })).not.toThrow();
        expect(() => fn({ entries: [null, {}, { kind: 'file' }, sampleFile], params: null })).not.toThrow();
      }
    });

    test('planRegexReplace treats empty pattern as no-op and rejects overly long regex patterns', () => {
      const emptyOps = planRegexReplace({
        entries: [sampleFile],
        params: { pattern: '', replacement: 'X' },
      });
      expect(emptyOps).toEqual([]);

      const longPattern = 'a'.repeat(501);
      expect(() =>
        planRegexReplace({ entries: [sampleFile], params: { pattern: longPattern, replacement: 'b' } })
      ).toThrow(/500|dài|length/i);

      expect(() =>
        planFindReplace({
          entries: [sampleFile],
          action: 'regex',
          params: { find: longPattern, replace: 'b' },
        })
      ).toThrow(/500|dài|length/i);
    });

    test('planSequenceNumbers clamps absurd padding and case-insensitive literal replace preserves $&', () => {
      const ops = planSequenceNumbers({
        entries: [sampleFile],
        params: { padding: 100000000, start: 1, step: 1 },
      });
      expect(ops).toHaveLength(1);
      expect(path.basename(ops[0].toRel, '.jpg').length).toBeLessThanOrEqual(12);

      const dollarOps = planFindReplace({
        entries: [sampleFile],
        action: 'literal',
        params: { find: 'alpha', replace: '$&_literal', caseSensitive: false },
      });
      expect(dollarOps[0].toRel).toBe('$&_literal 01.jpg');
    });
  });
});
