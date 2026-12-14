const fs = require('fs');
const os = require('os');
const path = require('path');

const loadTextPdf = require('../../reader/loaders/loadTextPdf');
const extractors = require('../../export/converter/extractors');
const combineCbzMod = require('../../export/combineCbz');
const splitCbzMod = require('../../export/splitCbz');
const kindleUpload = require('../../export/kindle/KindleUploadClient');

describe('Mission 63 Hardening', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm63-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('loadTextPdf', () => {
    test('exports caps & helpers, escapes quotes, bounds HTML size, and rejects NUL/non-string paths', async () => {
      expect(loadTextPdf.MAX_PDF_BYTES).toBe(250 * 1024 * 1024);
      expect(loadTextPdf.MAX_TEXT_ITEMS_PER_PAGE).toBe(50_000);
      expect(loadTextPdf.MAX_PAGE_HTML_CHARS).toBe(2 * 1024 * 1024);
      expect(loadTextPdf.escapeHtml(`<script>'a'&"b"</script>`)).toBe(
        '&lt;script&gt;&#39;a&#39;&amp;&quot;b&quot;&lt;/script&gt;'
      );

      expect(loadTextPdf.buildHtmlFromTextItems(null)).toBe('<p></p>');
      expect(loadTextPdf.buildHtmlFromTextItems([null, { str: 123 }])).toBe('<p></p>');

      const hugeChunk = 'A'.repeat(200_000);
      const hugeItems = Array.from({ length: 20 }, () => ({ str: hugeChunk, transform: [1, 0, 0, 12, 0, 0] }));
      const html = loadTextPdf.buildHtmlFromTextItems(hugeItems);
      expect(html.length).toBeLessThanOrEqual(loadTextPdf.MAX_PAGE_HTML_CHARS + 50);

      await expect(loadTextPdf.loadTextPdfFromFilePath('bad\0.pdf')).resolves.toMatchObject({ ok: false });
      await expect(loadTextPdf.loadTextPdfFromFilePath(123)).resolves.toMatchObject({ ok: false });
      await expect(loadTextPdf.readPdfPage('bad\0.pdf', 0)).resolves.toMatchObject({ ok: false });
    });
  });

  describe('extractors', () => {
    test('exports walk limits, skips symlinks, and guards NUL/null opts cleanly', async () => {
      expect(extractors.MAX_WALK_DEPTH).toBe(16);
      expect(extractors.MAX_IMAGES).toBe(20_000);

      expect(extractors.findImagesRecursively(null)).toEqual([]);

      const outsideImg = path.join(os.tmpdir(), `m63-out-${Date.now()}.jpg`);
      fs.writeFileSync(outsideImg, 'x');
      try {
        fs.symlinkSync(outsideImg, path.join(tmpDir, 'sym.jpg'));
      } catch {}
      expect(extractors.findImagesRecursively(tmpDir)).toEqual([]);
      fs.rmSync(outsideImg, { force: true });

      const dummyDir = path.join(tmpDir, 'src');
      fs.mkdirSync(dummyDir, { recursive: true });
      fs.writeFileSync(path.join(dummyDir, '01.jpg'), 'img');

      await expect(extractors.extractImagesFromBook(`${dummyDir}\0`, tmpDir)).resolves.toMatchObject({ ok: false });
      await expect(extractors.extractImagesFromBook(path.join(tmpDir, 'book.cbz'), `${tmpDir}\0`)).resolves.toMatchObject({
        ok: false,
      });
      await expect(extractors.extractImagesFromBook(dummyDir, tmpDir, { onProgress: null })).resolves.toMatchObject({
        ok: true,
      });
    });
  });

  describe('combineCbz', () => {
    test('exports bounds, handles null helper inputs, and rejects NUL / oversized batches / control chars', async () => {
      expect(combineCbzMod.MAX_INPUT_FILES).toBe(500);
      expect(combineCbzMod.MAX_WALK_DEPTH).toBe(16);
      expect(combineCbzMod.MAX_TOTAL_IMAGES).toBe(20_000);

      expect(combineCbzMod.deduplicateFolderNames(null)).toEqual([]);
      expect(combineCbzMod.resolveDefaultOutputDir(null)).toBe('');

      await expect(
        combineCbzMod.combineCbz({ inputFiles: ['a.cbz\0'], outputDir: tmpDir })
      ).resolves.toMatchObject({ ok: false });
      await expect(
        combineCbzMod.combineCbz({ inputFiles: ['a.cbz'], outputDir: `${tmpDir}\0` })
      ).resolves.toMatchObject({ ok: false });
      await expect(
        combineCbzMod.combineCbz({
          inputFiles: Array.from({ length: 501 }, (_, i) => `/tmp/${i}.cbz`),
          outputDir: tmpDir,
        })
      ).resolves.toMatchObject({ ok: false });
      await expect(
        combineCbzMod.combineCbz({
          inputFiles: ['a.cbz'],
          outputDir: tmpDir,
          outputFileName: 'bad\nname',
        })
      ).resolves.toMatchObject({ ok: false });
    });
  });

  describe('splitCbz', () => {
    test('exports bounds, handles null helper inputs, and rejects NUL / control chars', async () => {
      expect(splitCbzMod.MAX_WALK_DEPTH).toBe(16);
      expect(splitCbzMod.MAX_TOTAL_IMAGES).toBe(20_000);
      expect(splitCbzMod.MAX_PARTS).toBe(500);

      expect(splitCbzMod.packChaptersIntoParts(null, 100)).toEqual([]);

      await expect(
        splitCbzMod.splitCbz({ inputFile: 'bad\0.cbz', outputDir: tmpDir, maxBytes: 100 })
      ).resolves.toMatchObject({ ok: false });
      await expect(
        splitCbzMod.splitCbz({ inputFile: 'ok.cbz', outputDir: `${tmpDir}\0`, maxBytes: 100 })
      ).resolves.toMatchObject({ ok: false });
      await expect(
        splitCbzMod.splitCbz({ inputFile: 'ok.cbz', outputDir: tmpDir, maxBytes: 100, outputBaseName: 'bad\rname' })
      ).resolves.toMatchObject({ ok: false });
    });
  });

  describe('KindleUploadClient', () => {
    test('exports length limits and guards createUploadClient / makeDefaultPutFile / uploadFile inputs', async () => {
      expect(kindleUpload.MAX_TITLE_LENGTH).toBe(256);
      expect(kindleUpload.MAX_AUTHOR_LENGTH).toBe(128);

      expect(() => kindleUpload.createUploadClient(null)).toThrow(/auth session/i);

      const putFile = kindleUpload.makeDefaultPutFile();
      await expect(
        putFile('https://user:pass@s3.example/put', { filePath: '/tmp/a.pdf', contentType: 'application/pdf', size: 10 })
      ).rejects.toThrow(/Invalid uploadUrl/i);
      await expect(
        putFile('https://s3.example/put', {
          filePath: '/tmp/a.pdf',
          contentType: 'application/pdf\r\nX-Injected: 1',
          size: 10,
        })
      ).rejects.toThrow(/Invalid contentType/i);
      await expect(
        putFile('https://s3.example/put', { filePath: '/tmp/a\0.pdf', contentType: 'application/pdf', size: 10 })
      ).rejects.toThrow(/Invalid filePath/i);

      const pdfPath = path.join(tmpDir, 'book.pdf');
      fs.writeFileSync(pdfPath, '%PDF-1.4\n123');
      const sentBodies = [];
      const auth = {
        getCsrfToken: jest.fn().mockResolvedValue('csrf'),
        fetch: jest.fn(async (url, init) => {
          const parsed = JSON.parse(init.body);
          sentBodies.push({ url, body: parsed });
          if (url.includes('/init')) {
            return {
              status: 200,
              json: async () => ({ uploadUrl: 'https://s3.example/put', stkToken: 'tok' }),
            };
          }
          return { status: 200, json: async () => ({ status: 1, sku: 'SKU-1' }) };
        }),
      };
      const client = kindleUpload.createUploadClient({
        auth,
        putFile: jest.fn().mockResolvedValue({ status: 200 }),
      });

      const res = await client.uploadFile({
        filePath: pdfPath,
        title: `T\x00\n${'A'.repeat(400)}`,
        author: `Auth\r\n${'B'.repeat(200)}`,
        onProgress: null,
      });
      expect(res).toEqual({ ok: true, sku: 'SKU-1' });
      const sendCall = sentBodies.find((b) => b.url.includes('/send-v2'));
      expect(sendCall.body.title.length).toBe(256);
      expect(sendCall.body.title).not.toMatch(/[\x00-\x1f]/);
      expect(sendCall.body.author.length).toBe(128);
      expect(sendCall.body.author).not.toMatch(/[\x00-\x1f]/);
    });
  });
});
