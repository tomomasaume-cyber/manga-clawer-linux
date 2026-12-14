'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');

const mockTrashItem = jest.fn(async () => {});
jest.mock(
  'electron',
  () => ({
    shell: { trashItem: mockTrashItem },
    app: { getPath: () => require('os').tmpdir() },
  }),
  { virtual: true },
);

const exportCbz = require('../../export/exportCbz');
const exportEpub = require('../../export/exportEpub');
const exportPdf = require('../../export/exportPdf');
const duplicateImageScanner = require('../../export/image/duplicateImageScanner');
const compressImage = require('../../export/image/compressImage');

let REAL_PNG;

describe('Mission 87 — Export & Image Processing Hardening', () => {
  const tempDirs = [];

  beforeAll(async () => {
    REAL_PNG = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 20, g: 40, b: 60 } },
    })
      .png()
      .toBuffer();
  });

  function makeDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    mockTrashItem.mockReset();
  });

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  describe('exportCbz.js', () => {
    test('declares strict mode, sanitizes zipEntryName, skips symlinks, and blocks control-char/symlink outputs', async () => {
      const src = fs.readFileSync(path.resolve(__dirname, '../../export/exportCbz.js'), 'utf8');
      expect(src.startsWith("'use strict';")).toBe(true);

      expect(exportCbz.zipEntryName('../evil', '/abs/path', 'a\x00b/01.jpg')).toBe('evil/abs/path/ab/01.jpg');

      const dir = makeDir('m87-cbz-');
      const outsideImg = path.join(dir, 'outside.png');
      fs.writeFileSync(outsideImg, REAL_PNG);
      const chapterDir = path.join(dir, 'manga', 'ch1');
      fs.mkdirSync(chapterDir, { recursive: true });
      fs.writeFileSync(path.join(chapterDir, '01.png'), REAL_PNG);
      fs.symlinkSync(outsideImg, path.join(chapterDir, '02-sym.png'));

      const collected = exportCbz.collectChapterImages(chapterDir, true);
      expect(collected).toEqual(['01.png']);

      const symOut = path.join(dir, 'out-sym.cbz');
      fs.symlinkSync(outsideImg, symOut);

      await expect(exportCbz.exportChaptersToCbz({
        mode: 'singleVolume',
        baseSaveDir: dir,
        mangaTitle: 'manga',
        chapters: [{ title: 'ch1', folderBasename: 'ch1' }],
        outputFile: `${dir}/bad\x00.cbz`,
        absoluteMangaDir: path.join(dir, 'manga'),
      })).rejects.toThrow();

      await expect(exportCbz.exportChaptersToCbz({
        mode: 'singleVolume',
        baseSaveDir: dir,
        mangaTitle: 'manga',
        chapters: [{ title: 'ch1', folderBasename: 'ch1' }],
        outputFile: symOut,
        absoluteMangaDir: path.join(dir, 'manga'),
      })).rejects.toThrow();
    });
  });

  describe('exportEpub.js', () => {
    test('rejects control chars, symlinked images, and pre-existing symlink output in EPUB export', async () => {
      const dir = makeDir('m87-epub-');
      const realImg = path.join(dir, 'real.png');
      const symImg = path.join(dir, 'sym.png');
      fs.writeFileSync(realImg, REAL_PNG);
      fs.symlinkSync(realImg, symImg);

      await expect(exportEpub.writeFixedLayoutEpub({
        images: [{ path: realImg, title: 'p1' }],
        outputPath: `${dir}/bad\x00.epub`,
      })).rejects.toThrow();

      await expect(exportEpub.writeFixedLayoutEpub({
        images: [{ path: symImg, title: 'p1' }],
        outputPath: path.join(dir, 'ok.epub'),
      })).rejects.toThrow();

      const symOut = path.join(dir, 'out-sym.epub');
      fs.symlinkSync(realImg, symOut);
      await expect(exportEpub.writeFixedLayoutEpub({
        images: [{ path: realImg, title: 'p1' }],
        outputPath: symOut,
      })).rejects.toThrow();

      await expect(exportEpub.exportChaptersToEpub({
        mode: 'sizeSplit',
        mangaTitle: 'M',
        chapters: [{ title: 'ch1', folderBasename: 'ch1' }],
        outputDir: `${dir}/out\x00dir`,
        maxBytes: 1024 * 1024,
      })).rejects.toThrow();
    });
  });

  describe('exportPdf.js', () => {
    test('declares strict mode, skips symlinked images, and blocks control-char/symlink outputs', async () => {
      const src = fs.readFileSync(path.resolve(__dirname, '../../export/exportPdf.js'), 'utf8');
      expect(src.startsWith("'use strict';")).toBe(true);

      const dir = makeDir('m87-pdf-');
      const outsideImg = path.join(dir, 'outside.png');
      fs.writeFileSync(outsideImg, REAL_PNG);

      const mangaDir = path.join(dir, 'manga');
      const chDir = path.join(mangaDir, 'ch1');
      fs.mkdirSync(chDir, { recursive: true });
      fs.writeFileSync(path.join(chDir, '01.png'), REAL_PNG);

      const symOut = path.join(dir, 'out-sym.pdf');
      fs.symlinkSync(outsideImg, symOut);

      await expect(exportPdf.exportChaptersToPdf({
        mode: 'singleVolume',
        baseSaveDir: dir,
        mangaTitle: 'manga',
        chapters: [{ title: 'ch1', folderBasename: 'ch1' }],
        outputFile: `${dir}/bad\x00.pdf`,
        absoluteMangaDir: mangaDir,
      })).rejects.toThrow();

      await expect(exportPdf.exportChaptersToPdf({
        mode: 'singleVolume',
        baseSaveDir: dir,
        mangaTitle: 'manga',
        chapters: [{ title: 'ch1', folderBasename: 'ch1' }],
        outputFile: symOut,
        absoluteMangaDir: mangaDir,
      })).rejects.toThrow();
    });
  });

  describe('duplicateImageScanner.js', () => {
    test('declares strict mode, rejects control chars, and skips symlinks in scan/list/delete', async () => {
      const src = fs.readFileSync(
        path.resolve(__dirname, '../../export/image/duplicateImageScanner.js'),
        'utf8',
      );
      expect(src.startsWith("'use strict';")).toBe(true);

      const dir = makeDir('m87-dup-');
      const outside = path.join(dir, 'outside');
      const scanDir = path.join(dir, 'scan');
      fs.mkdirSync(outside, { recursive: true });
      fs.mkdirSync(scanDir, { recursive: true });

      const outImg = path.join(outside, 'secret.png');
      fs.writeFileSync(outImg, REAL_PNG);
      fs.writeFileSync(path.join(scanDir, '01.png'), REAL_PNG);
      const symFile = path.join(scanDir, 'link.png');
      fs.symlinkSync(outImg, symFile);

      expect(duplicateImageScanner.expandScanBuckets(`${scanDir}\x00`)).toEqual([]);
      expect(duplicateImageScanner.isPathUnderAllowedRoots(`${scanDir}/01.png\x00`, [scanDir])).toBe(false);

      const scanRes = await duplicateImageScanner.scanDuplicateImages([scanDir], { recursive: true });
      expect(scanRes.ok).toBe(true);
      expect(scanRes.images.map((i) => i.name)).toEqual(['01.png']);

      const listRes = await duplicateImageScanner.listImportedImages({ sourceDir: scanDir });
      expect(listRes.ok).toBe(true);
      expect(listRes.files.map((f) => f.name)).toEqual(['01.png']);

      const delRes = await duplicateImageScanner.deleteFilesUnderRoots([symFile], [scanDir]);
      expect(delRes.deleted).toEqual([]);
      expect(delRes.errors).toHaveLength(1);
      expect(mockTrashItem).not.toHaveBeenCalled();
    });
  });

  describe('compressImage.js', () => {
    test('blocks path traversal in buildCompressOutputPath, skips symlinks in scan, and guards single/batch compress', async () => {
      const dir = makeDir('m87-comp-');
      const outside = path.join(dir, 'outside');
      const srcDir = path.join(dir, 'src');
      const outDir = path.join(dir, 'out');
      fs.mkdirSync(outside, { recursive: true });
      fs.mkdirSync(srcDir, { recursive: true });
      fs.mkdirSync(outDir, { recursive: true });

      expect(() => compressImage.buildCompressOutputPath({
        absolutePath: path.join(srcDir, '01.png'),
        relativePath: '../../outside/01.png',
        sourceDir: srcDir,
        inPlace: false,
        outputDir: outDir,
      })).toThrow();

      expect(() => compressImage.buildCompressOutputPath({
        absolutePath: `${srcDir}/01.png\x00`,
        relativePath: '01.png',
        sourceDir: srcDir,
        inPlace: false,
        outputDir: outDir,
      })).toThrow();

      const outsideImg = path.join(outside, 'secret.png');
      fs.writeFileSync(outsideImg, REAL_PNG);
      fs.writeFileSync(path.join(srcDir, 'ok.png'), REAL_PNG);
      const symIn = path.join(srcDir, 'sym.png');
      fs.symlinkSync(outsideImg, symIn);

      expect((await compressImage.scanCompressibleImages({ sourceDir: `${srcDir}\x00` })).ok).toBe(false);
      const scanRes = await compressImage.scanCompressibleImages({ sourceDir: srcDir, includeSubfolders: true });
      expect(scanRes.ok).toBe(true);
      expect(scanRes.images.map((i) => i.fileName)).toEqual(['ok.png']);

      const symOut = path.join(outDir, 'sym-out.png');
      fs.symlinkSync(outsideImg, symOut);
      await expect(compressImage.compressSingleImage({
        inputPath: symIn,
        outputPath: path.join(outDir, 'x.png'),
      })).rejects.toThrow();
      await expect(compressImage.compressSingleImage({
        inputPath: path.join(srcDir, 'ok.png'),
        outputPath: symOut,
      })).rejects.toThrow();

      const batchRes = await compressImage.batchCompressImages({
        images: [null, { input: symIn, relativePath: 'sym.png', fileName: 'sym.png' }],
        sourceDir: srcDir,
        outputDir: outDir,
      });
      expect(batchRes.failed).toBe(2);
    });
  });
});
