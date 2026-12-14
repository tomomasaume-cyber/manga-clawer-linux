const fs = require('fs');
const os = require('os');
const path = require('path');
const archiver = require('archiver');

const cbzLoader = require('../../reader/loaders/loadCbzForOfflineRead');
const epubLoader = require('../../reader/loaders/loadEpubForOfflineRead');
const rarLoader = require('../../reader/loaders/loadRarForOfflineRead');
const zipLoader = require('../../reader/loaders/loadZipForOfflineRead');
const pdfLoader = require('../../reader/loaders/loadPdfForOfflineRead');

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108020000009001' +
    '2e00000000c4944415478016360f8cfc00000000200016e0221800000000049454e44ae426082',
  'hex'
);

function buildArchive(destPath, buildFn) {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(destPath);
    const archive = archiver('zip', { zlib: { level: 0 } });
    archive.on('error', reject);
    output.on('close', resolve);
    archive.pipe(output);
    buildFn(archive);
    archive.finalize();
  });
}

describe('Mission 62 Offline Reader Loaders Hardening', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm62-loaders-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('loadCbzForOfflineRead', () => {
    test('exports MAX_COMIC_INFO_BYTES and guards null opts, tempRoot, and streaming path', async () => {
      expect(cbzLoader.MAX_COMIC_INFO_BYTES).toBe(2 * 1024 * 1024);

      const cbzFile = path.join(tmpDir, 'test.cbz');
      await buildArchive(cbzFile, (a) => a.append(TINY_PNG, { name: '001.png' }));

      await expect(cbzLoader.loadCbzFromFilePath(cbzFile, null)).resolves.toMatchObject({ ok: false });
      await expect(cbzLoader.loadCbzFromFilePath(cbzFile, { tempRoot: '' })).resolves.toMatchObject({ ok: false });
      await expect(cbzLoader.loadCbzFromFilePath(cbzFile, { tempRoot: `${tmpDir}\0` })).resolves.toMatchObject({
        ok: false,
      });
      await expect(cbzLoader.loadCbzFromFilePath(`${cbzFile}\0`, { tempRoot: tmpDir })).resolves.toMatchObject({
        ok: false,
      });

      await expect(cbzLoader.loadCbzFromFilePathStreaming('')).resolves.toMatchObject({ ok: false });
      await expect(cbzLoader.loadCbzFromFilePathStreaming(`${cbzFile}\0`)).resolves.toMatchObject({ ok: false });
    });
  });

  describe('loadEpubForOfflineRead', () => {
    test('exports caps, guards null opts / tempRoot, and blocks symlink entries via extractCbzWithEncoding', async () => {
      expect(epubLoader.MAX_XML_BYTES).toBe(10 * 1024 * 1024);
      expect(epubLoader.MAX_EPUB_IMAGES).toBe(10_000);
      expect(epubLoader.MAX_OPF_WALK_DEPTH).toBe(10);

      const epubSym = path.join(tmpDir, 'sym.epub');
      await buildArchive(epubSym, (a) => {
        a.append(
          `<?xml version="1.0"?><package><manifest><item id="i1" href="img.png" media-type="image/png"/></manifest><spine><itemref idref="i1"/></spine></package>`,
          { name: 'OEBPS/content.opf' }
        );
        a.append(TINY_PNG, { name: 'OEBPS/img.png' });
        a.symlink('OEBPS/escape.png', '../../secret.png');
      });

      await expect(epubLoader.loadEpubFromFilePath(epubSym, null)).resolves.toMatchObject({ ok: false });
      await expect(epubLoader.loadEpubFromFilePath(epubSym, { tempRoot: `${tmpDir}\0` })).resolves.toMatchObject({
        ok: false,
      });

      const res = await epubLoader.loadEpubFromFilePath(epubSym, { tempRoot: tmpDir });
      expect(res.ok).toBe(false);
    });
  });

  describe('loadRarForOfflineRead', () => {
    test('exports caps, guards opts / tempRoot, and rejects invalid assertSafeRarEntryName inputs', async () => {
      expect(rarLoader.MAX_RAR_ENTRIES).toBe(20_000);
      expect(rarLoader.MAX_RAR_FILE_BYTES).toBe(100 * 1024 * 1024);
      expect(rarLoader.MAX_RAR_TOTAL_BYTES).toBe(2 * 1024 * 1024 * 1024);

      const rarFile = path.join(tmpDir, 'test.cbr');
      fs.writeFileSync(rarFile, 'not-a-rar');

      await expect(rarLoader.loadRarFromFilePath(rarFile, null)).resolves.toMatchObject({ ok: false });
      await expect(rarLoader.loadRarFromFilePath(rarFile, { tempRoot: '' })).resolves.toMatchObject({ ok: false });

      expect(() => rarLoader.assertSafeRarEntryName(null, 'a.jpg')).toThrow();
      expect(() => rarLoader.assertSafeRarEntryName(tmpDir, 'a\0b.jpg')).toThrow();
      expect(() => rarLoader.assertSafeRarEntryName(tmpDir, '../evil.jpg')).toThrow();
      expect(() => rarLoader.assertSafeRarEntryName(tmpDir, '..\\evil.jpg')).toThrow();
      expect(() => rarLoader.assertSafeRarEntryName(tmpDir, '/etc/passwd')).toThrow();
      expect(() => rarLoader.assertSafeRarEntryName(tmpDir, 'C:/evil.jpg')).toThrow();
    });
  });

  describe('loadZipForOfflineRead', () => {
    test('guards null opts / invalid tempRoot and loads valid PNG zip with valid tempRoot', async () => {
      const zipFile = path.join(tmpDir, 'manga.zip');
      await buildArchive(zipFile, (a) => a.append(TINY_PNG, { name: '001.png' }));

      await expect(zipLoader.loadZipFromFilePath(zipFile, null)).resolves.toMatchObject({ ok: false });
      await expect(zipLoader.loadZipFromFilePath(zipFile, { tempRoot: '' })).resolves.toMatchObject({ ok: false });
      await expect(zipLoader.loadZipFromFilePath(zipFile, { tempRoot: `${tmpDir}\0` })).resolves.toMatchObject({
        ok: false,
      });

      const okRes = await zipLoader.loadZipFromFilePath(zipFile, { tempRoot: tmpDir });
      expect(okRes.ok).toBe(true);
      expect(okRes.chapters).toHaveLength(1);
      if (okRes.cbzTempExtractDir) {
        fs.rmSync(okRes.cbzTempExtractDir, { recursive: true, force: true });
      }
    });
  });

  describe('loadPdfForOfflineRead', () => {
    test('exports page/scale bounds and guards null opts, tempRoot, and streaming path', async () => {
      expect(pdfLoader.MAX_PDF_PAGES).toBe(2000);
      expect(pdfLoader.MIN_PDF_SCALE).toBe(0.5);
      expect(pdfLoader.MAX_PDF_SCALE).toBe(4.0);

      const pdfFile = path.join(tmpDir, 'book.pdf');
      fs.writeFileSync(pdfFile, '%PDF-1.4\n');

      await expect(pdfLoader.loadPdfFromFilePath(pdfFile, null)).resolves.toMatchObject({ ok: false });
      await expect(pdfLoader.loadPdfFromFilePath(pdfFile, { tempRoot: '' })).resolves.toMatchObject({ ok: false });
      await expect(pdfLoader.loadPdfFromFilePath(pdfFile, { tempRoot: `${tmpDir}\0` })).resolves.toMatchObject({
        ok: false,
      });

      await expect(pdfLoader.loadPdfFromFilePathStreaming('')).resolves.toMatchObject({ ok: false });
      await expect(pdfLoader.loadPdfFromFilePathStreaming(`${pdfFile}\0`)).resolves.toMatchObject({ ok: false });
    });
  });
});
