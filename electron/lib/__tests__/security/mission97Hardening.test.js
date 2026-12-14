'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const filterChaptersMod = require('../../library/filterChaptersWithLocalImages');
const listChapterImgsMod = require('../../library/listChapterImageFiles');
const listCompletedTitlesMod = require('../../library/listCompletedLocalChapterTitles');
const localChapterCountMod = require('../../library/localChapterCount');
const ensurePdfMod = require('../../library/ensureChapterPdfRenderedAsPngPages');

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
);

describe('Mission 97 Hardening', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm97-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('library/filterChaptersWithLocalImages', () => {
    test('rejects control chars before .trim(), rejects symlinked dirs/db/flat images, and allows ..ch1', () => {
      const baseDir = path.join(tmpDir, 'base');
      const outsideDir = path.join(tmpDir, 'outside');
      const mangaDir = path.join(baseDir, 'TestManga');
      const dotDotChapDir = path.join(mangaDir, '..ch1');
      fs.mkdirSync(dotDotChapDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(dotDotChapDir, '001.jpg'), PNG_1X1);

      // Control chars before .trim()
      expect(
        filterChaptersMod.filterChaptersWithLocalImages(`${baseDir}\r\n`, 'TestManga', [
          { url: 'https://example.com/1', title: 'Ch 1' },
        ])
      ).toEqual([]);
      expect(
        filterChaptersMod.filterChaptersWithLocalImagesNoDb(`${baseDir}\x07`, 'TestManga', [
          { url: 'https://example.com/1', title: 'Ch 1' },
        ])
      ).toEqual([]);
      expect(
        filterChaptersMod.filterChaptersWithLocalImagesAbsolute(`${mangaDir}\r\n`, [
          { url: 'offline:1', title: 'Ch 1', folderBasename: '..ch1' },
        ])
      ).toEqual([]);

      // ..ch1 inside mangaDir must NOT be falsely rejected as parent traversal
      const allowedDotDot = filterChaptersMod.filterChaptersWithLocalImagesAbsolute(mangaDir, [
        { url: 'offline:1', title: 'Ch 1', folderBasename: '..ch1' },
      ]);
      expect(allowedDotDot).toHaveLength(1);
      expect(allowedDotDot[0].folderBasename).toBe('..ch1');

      // Symlinked mangaDir & symlinked baseDir must be rejected
      const symBase = path.join(tmpDir, 'sym-base');
      fs.symlinkSync(baseDir, symBase);
      expect(
        filterChaptersMod.filterChaptersWithLocalImagesNoDb(symBase, 'TestManga', [
          { url: 'https://example.com/1', title: 'Ch 1' },
        ])
      ).toEqual([]);

      // Symlinked download_db.json must NOT be read
      const outsideDb = path.join(outsideDir, 'download_db.json');
      fs.writeFileSync(
        outsideDb,
        JSON.stringify({
          chapters: {
            'Chapter 999': { status: 'completed', url: 'https://example.com/999' },
          },
        })
      );
      const symDbManga = path.join(baseDir, 'SymDbManga');
      fs.mkdirSync(symDbManga, { recursive: true });
      fs.symlinkSync(outsideDb, path.join(symDbManga, 'download_db.json'));
      expect(
        filterChaptersMod.filterChaptersWithLocalImages(baseDir, 'SymDbManga', [
          { url: 'https://example.com/999', title: 'Chapter 999' },
        ])
      ).toEqual([]);

      // Symlinked flat-layout image must be ignored
      const flatManga = path.join(baseDir, 'FlatManga');
      fs.mkdirSync(flatManga, { recursive: true });
      const outsideImg = path.join(outsideDir, 'page.jpg');
      fs.writeFileSync(outsideImg, PNG_1X1);
      fs.symlinkSync(outsideImg, path.join(flatManga, 'Ch 0001 - 001.jpg'));
      expect(
        filterChaptersMod.filterChaptersWithLocalImagesNoDb(
          baseDir,
          'FlatManga',
          [{ url: 'https://example.com/1', title: 'Chapter 1' }],
          { type: 'flat' }
        )
      ).toEqual([]);
    });
  });

  describe('library/listChapterImageFiles', () => {
    test('exports MAX_CHAPTER_IMAGES and rejects control chars before .trim() in chapterDir and namePrefix', () => {
      expect(listChapterImgsMod.MAX_CHAPTER_IMAGES).toBe(10_000);

      const chDir = path.join(tmpDir, 'chap1');
      fs.mkdirSync(chDir, { recursive: true });
      fs.writeFileSync(path.join(chDir, '001.jpg'), PNG_1X1);

      expect(listChapterImgsMod.listChapterImageFiles(`${chDir}\r\n`)).toMatchObject({
        ok: false,
        files: [],
      });
      expect(listChapterImgsMod.listChapterImageFiles(`${chDir}\x07`)).toMatchObject({
        ok: false,
        files: [],
      });
      expect(
        listChapterImgsMod.listChapterImageFiles(chDir, { namePrefix: '001\r\n' })
      ).toMatchObject({
        ok: false,
        files: [],
      });

      const okRes = listChapterImgsMod.listChapterImageFiles(chDir);
      expect(okRes).toEqual({ ok: true, files: ['001.jpg'] });
    });
  });

  describe('library/listCompletedLocalChapterTitles', () => {
    test('exports caps and rejects control chars before .trim()', () => {
      expect(listCompletedTitlesMod.MAX_DB_FILE_BYTES).toBe(10 * 1024 * 1024);
      expect(listCompletedTitlesMod.MAX_TITLES).toBe(20_000);

      const baseDir = path.join(tmpDir, 'base-titles');
      const mangaDir = path.join(baseDir, 'SafeTitle');
      fs.mkdirSync(mangaDir, { recursive: true });
      fs.writeFileSync(
        path.join(mangaDir, 'download_db.json'),
        JSON.stringify({ chapters: { 'Ch 1': { status: 'completed' } } })
      );

      expect(
        listCompletedTitlesMod.listCompletedLocalChapterTitles(`${baseDir}\r\n`, 'SafeTitle')
      ).toEqual([]);
      expect(
        listCompletedTitlesMod.listCompletedLocalChapterTitles(baseDir, 'SafeTitle\r\n')
      ).toEqual([]);
      expect(
        listCompletedTitlesMod.listCompletedLocalChapterTitles(baseDir, 'SafeTitle')
      ).toEqual(['Ch 1']);
    });
  });

  describe('library/localChapterCount', () => {
    test('exports MAX_DB_FILE_BYTES and rejects control chars before .trim()', () => {
      expect(localChapterCountMod.MAX_DB_FILE_BYTES).toBe(10 * 1024 * 1024);

      const baseDir = path.join(tmpDir, 'base-count');
      const mangaDir = path.join(baseDir, 'CountManga');
      fs.mkdirSync(mangaDir, { recursive: true });
      fs.writeFileSync(
        path.join(mangaDir, 'download_db.json'),
        JSON.stringify({ chapters: { 'Ch 1': { status: 'completed' } } })
      );

      expect(localChapterCountMod.countCompletedChaptersAtPath(`${mangaDir}\r\n`)).toBe(0);
      expect(
        localChapterCountMod.countCompletedChaptersOnDisk(`${baseDir}\r\n`, 'CountManga')
      ).toBe(0);
      expect(
        localChapterCountMod.countCompletedChaptersOnDisk(baseDir, 'CountManga\x07')
      ).toBe(0);
      expect(localChapterCountMod.countCompletedChaptersOnDisk(baseDir, 'CountManga')).toBe(1);
    });
  });

  describe('library/ensureChapterPdfRenderedAsPngPages', () => {
    test('exports bounds, rejects control chars, symlinked raster subdir, oversized PDFs, and uses CSPRNG temp files', async () => {
      expect(ensurePdfMod.MAX_CHAPTER_PDF_PAGES).toBe(2000);
      expect(ensurePdfMod.MAX_META_BYTES).toBe(1 * 1024 * 1024);
      expect(ensurePdfMod.MAX_PDF_BYTES).toBe(500 * 1024 * 1024);

      const chDir = path.join(tmpDir, 'pdf-chap');
      const outsideDir = path.join(tmpDir, 'outside-raster');
      fs.mkdirSync(chDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(chDir, '01.pdf'), '%PDF-1.4\n');

      // Control chars before .trim()
      await expect(
        ensurePdfMod.ensureChapterPdfRenderedAsPngPages(`${chDir}\r\n`)
      ).resolves.toMatchObject({ ok: false });

      // Pre-existing symlinked raster dir pointing outside must be rejected immediately
      fs.symlinkSync(outsideDir, path.join(chDir, ensurePdfMod.CHAPTER_PDF_RASTER_SUBDIR));
      await expect(
        ensurePdfMod.ensureChapterPdfRenderedAsPngPages(chDir)
      ).resolves.toMatchObject({ ok: false });
      expect(fs.readdirSync(outsideDir)).toEqual([]);

      // Oversized PDF must be rejected without invoking renderer
      fs.unlinkSync(path.join(chDir, ensurePdfMod.CHAPTER_PDF_RASTER_SUBDIR));
      const origLstatSync = fs.lstatSync;
      jest.spyOn(fs, 'lstatSync').mockImplementation((p, ...args) => {
        if (String(p).endsWith('01.pdf')) {
          return {
            isSymbolicLink: () => false,
            isFile: () => true,
            isDirectory: () => false,
            size: ensurePdfMod.MAX_PDF_BYTES + 1,
            mtimeMs: 12345,
          };
        }
        return origLstatSync.call(fs, p, ...args);
      });
      await expect(
        ensurePdfMod.ensureChapterPdfRenderedAsPngPages(chDir)
      ).resolves.toMatchObject({ ok: false });

      const src = fs.readFileSync(
        path.join(__dirname, '../../library/ensureChapterPdfRenderedAsPngPages.js'),
        'utf8'
      );
      expect(src).toMatch(/crypto\.randomBytes/);
    });
  });
});
