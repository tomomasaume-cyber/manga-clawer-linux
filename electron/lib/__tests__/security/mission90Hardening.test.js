'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const archiver = require('archiver');

const {
  findImagesRecursively,
  extractImagesFromBook,
} = require('../../export/converter/extractors');
const { convertSingleBook } = require('../../export/converter/formatConverter');
const {
  buildEpubFromImages,
  exportEpubCore,
} = require('../../export/epub/exportEpubCore');
const {
  runCompiler,
  buildMobiFromImages,
  exportMobiCore,
} = require('../../export/mobi/exportMobiCore');
const { generatePdf } = require('../../export/pdfGenerator');

async function createMinimalCbz(filePath, entries) {
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(filePath);
    const archive = archiver('zip');
    out.on('close', resolve);
    out.on('error', reject);
    archive.on('error', reject);
    archive.pipe(out);
    for (const [name, content] of Object.entries(entries)) {
      archive.append(Buffer.isBuffer(content) ? content : Buffer.from(content), { name });
    }
    archive.finalize();
  });
}

describe('Mission 90 — Ebook Converter, EPUB/MOBI Core & PDF Generator Hardening', () => {
  let validPngBuf;
  let tmpDirs = [];

  function makeTmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  beforeAll(async () => {
    validPngBuf = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 40, g: 80, b: 120 } },
    })
      .png()
      .toBuffer();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tmpDirs = [];
  });

  describe('extractors hardening', () => {
    test('findImagesRecursively and extractImagesFromBook reject control chars and symlinks', async () => {
      const root = makeTmpDir('m90-ext-');
      const srcDir = path.join(root, 'src');
      const linkDir = path.join(root, 'link-src');
      const realCbz = path.join(root, 'book.cbz');
      const linkCbz = path.join(root, 'link-book.cbz');
      const extractDir = path.join(root, 'tmp-extract');
      const linkExtractDir = path.join(root, 'link-extract');

      fs.mkdirSync(srcDir, { recursive: true });
      fs.mkdirSync(extractDir, { recursive: true });
      fs.writeFileSync(path.join(srcDir, '01.png'), validPngBuf);
      await createMinimalCbz(realCbz, { '01.png': validPngBuf });
      fs.symlinkSync(srcDir, linkDir);
      fs.symlinkSync(realCbz, linkCbz);
      fs.symlinkSync(extractDir, linkExtractDir);

      expect(findImagesRecursively(`${srcDir}\n`)).toEqual([]);
      expect(findImagesRecursively(linkDir)).toEqual([]);

      expect((await extractImagesFromBook(`${realCbz}\n`, extractDir)).ok).toBe(false);
      expect((await extractImagesFromBook(realCbz, `${extractDir}\r`)).ok).toBe(false);
      expect((await extractImagesFromBook(linkDir, extractDir)).ok).toBe(false);
      expect((await extractImagesFromBook(linkCbz, extractDir)).ok).toBe(false);
      expect((await extractImagesFromBook(realCbz, linkExtractDir)).ok).toBe(false);
    });
  });

  describe('formatConverter hardening', () => {
    test('convertSingleBook rejects control chars before trim, symlink input/output dirs, and symlink dest files in folder export', async () => {
      const root = makeTmpDir('m90-fc-');
      const srcFolder = path.join(root, 'manga');
      const symOnlyFolder = path.join(root, 'sym-only');
      const realCbz = path.join(root, 'book.cbz');
      const linkCbz = path.join(root, 'link-book.cbz');
      const linkSrcFolder = path.join(root, 'link-manga');
      const realOut = path.join(root, 'out');
      const linkOut = path.join(root, 'link-out');
      const victim = path.join(root, 'victim.txt');

      fs.mkdirSync(srcFolder, { recursive: true });
      fs.mkdirSync(symOnlyFolder, { recursive: true });
      fs.mkdirSync(realOut, { recursive: true });
      fs.writeFileSync(path.join(srcFolder, '01.png'), validPngBuf);
      fs.writeFileSync(victim, 'untouched-victim', 'utf8');
      await createMinimalCbz(realCbz, { '01.png': validPngBuf });

      fs.symlinkSync(path.join(srcFolder, '01.png'), path.join(symOnlyFolder, 'only.png'));
      fs.symlinkSync(realCbz, linkCbz);
      fs.symlinkSync(srcFolder, linkSrcFolder);
      fs.symlinkSync(realOut, linkOut);

      expect((await convertSingleBook({ inputPath: `${realCbz}\n`, targetFormat: 'cbz', outputDir: realOut })).ok).toBe(false);
      expect((await convertSingleBook({ inputPath: realCbz, targetFormat: 'cbz', outputDir: `${realOut}\n` })).ok).toBe(false);
      expect((await convertSingleBook({ inputPath: linkCbz, targetFormat: 'epub', outputDir: realOut })).ok).toBe(false);
      expect((await convertSingleBook({ inputPath: linkSrcFolder, targetFormat: 'epub', outputDir: realOut })).ok).toBe(false);
      expect((await convertSingleBook({ inputPath: realCbz, targetFormat: 'epub', outputDir: linkOut })).ok).toBe(false);
      expect((await convertSingleBook({ inputPath: symOnlyFolder, targetFormat: 'cbz', outputDir: realOut })).ok).toBe(false);

      // Folder export must refuse overwriting a pre-planted symlink file inside target folder
      const targetSubdir = path.join(realOut, 'manga');
      fs.mkdirSync(targetSubdir, { recursive: true });
      const symDestImg = path.join(targetSubdir, '0001.png');
      fs.symlinkSync(victim, symDestImg);

      await expect(
        convertSingleBook({ inputPath: srcFolder, targetFormat: 'folder', outputDir: realOut })
      ).rejects.toThrow();
      expect(fs.lstatSync(symDestImg).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(victim, 'utf8')).toBe('untouched-victim');
    });
  });

  describe('exportEpubCore hardening', () => {
    test('rejects control chars, symlink dirs/targets, and symlinked input images', async () => {
      const root = makeTmpDir('m90-epub-');
      const img = path.join(root, 'p1.png');
      const symImg = path.join(root, 'sym-p1.png');
      const realOut = path.join(root, 'out');
      const linkOutDir = path.join(root, 'link-out');
      const victim = path.join(root, 'victim.txt');
      const linkEpub = path.join(realOut, 'Target.epub');

      fs.mkdirSync(realOut, { recursive: true });
      fs.writeFileSync(img, validPngBuf);
      fs.writeFileSync(victim, 'preserve-epub-victim', 'utf8');
      fs.symlinkSync(img, symImg);
      fs.symlinkSync(realOut, linkOutDir);
      fs.symlinkSync(victim, linkEpub);

      expect(
        (await buildEpubFromImages({ images: [{ path: img }], outputPath: `${path.join(realOut, 'a.epub')}\n` })).ok
      ).toBe(false);
      expect(
        (await buildEpubFromImages({ images: [{ path: img }], outputPath: path.join(linkOutDir, 'a.epub') })).ok
      ).toBe(false);
      expect(
        (await buildEpubFromImages({ images: [{ path: img }], outputPath: linkEpub })).ok
      ).toBe(false);
      expect(
        (await buildEpubFromImages({ images: [{ path: symImg }], outputPath: path.join(realOut, 'sym-img.epub') })).ok
      ).toBe(false);
      expect(
        (await buildEpubFromImages({ images: [{ path: `${img}\n` }], outputPath: path.join(realOut, 'ctrl-img.epub') })).ok
      ).toBe(false);

      expect(
        (await exportEpubCore({ images: [{ path: img }], mangaTitle: 'Book', outputDir: `${realOut}\r` })).ok
      ).toBe(false);
      expect(
        (await exportEpubCore({ images: [{ path: img }], mangaTitle: 'Book', outputDir: linkOutDir })).ok
      ).toBe(false);
      expect(
        (await exportEpubCore({ images: [{ path: symImg }], mangaTitle: 'Book', outputDir: realOut })).ok
      ).toBe(false);
      expect(
        (await exportEpubCore({ images: [{ path: img }], mangaTitle: 'Target', outputDir: realOut })).ok
      ).toBe(false);
      expect(fs.readFileSync(victim, 'utf8')).toBe('preserve-epub-victim');
    });
  });

  describe('exportMobiCore hardening', () => {
    test('rejects control chars before trim, symlink epubPath, directory epubPath, and symlink output dirs', async () => {
      const root = makeTmpDir('m90-mobi-');
      const realEpub = path.join(root, 'book.epub');
      const symEpub = path.join(root, 'sym-book.epub');
      const dirAsEpub = path.join(root, 'dir-as.epub');
      const realOut = path.join(root, 'out');
      const linkOutDir = path.join(root, 'link-out');
      const img = path.join(root, '01.png');
      const fakeCompiler = path.join(root, 'fake-kg.sh');

      fs.mkdirSync(dirAsEpub, { recursive: true });
      fs.mkdirSync(realOut, { recursive: true });
      fs.writeFileSync(realEpub, 'dummy-epub', 'utf8');
      fs.writeFileSync(img, validPngBuf);
      fs.writeFileSync(fakeCompiler, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      fs.symlinkSync(realEpub, symEpub);
      fs.symlinkSync(realOut, linkOutDir);

      await expect(
        runCompiler({ type: 'kindlegen', path: `${fakeCompiler}\n` }, realEpub, path.join(realOut, 'a.mobi'))
      ).rejects.toThrow();
      await expect(
        runCompiler({ type: 'kindlegen', path: fakeCompiler }, `${realEpub}\r`, path.join(realOut, 'a.mobi'))
      ).rejects.toThrow();
      await expect(
        runCompiler({ type: 'kindlegen', path: fakeCompiler }, realEpub, `${path.join(realOut, 'a.mobi')}\n`)
      ).rejects.toThrow();
      await expect(
        runCompiler({ type: 'kindlegen', path: fakeCompiler }, symEpub, path.join(realOut, 'a.mobi'))
      ).rejects.toThrow();
      await expect(
        runCompiler({ type: 'kindlegen', path: fakeCompiler }, dirAsEpub, path.join(realOut, 'a.mobi'))
      ).rejects.toThrow();
      await expect(
        runCompiler({ type: 'kindlegen', path: fakeCompiler }, realEpub, path.join(linkOutDir, 'a.mobi'))
      ).rejects.toThrow();

      expect(
        (await buildMobiFromImages({ images: [{ path: img }], outputPath: `${path.join(realOut, 'b.mobi')}\n` })).ok
      ).toBe(false);
      expect(
        (await buildMobiFromImages({ images: [{ path: img }], outputPath: path.join(linkOutDir, 'b.mobi') })).ok
      ).toBe(false);

      expect(
        (await exportMobiCore({ images: [{ path: img }], outputDir: `${realOut}\n` })).ok
      ).toBe(false);
      expect(
        (await exportMobiCore({ images: [{ path: img }], outputDir: linkOutDir })).ok
      ).toBe(false);
    });
  });

  describe('pdfGenerator hardening', () => {
    test('rejects control-char outputPath, symlink outputDir, and symlink/directory/oversized images in normal and seamless modes', async () => {
      const root = makeTmpDir('m90-pdf-');
      const img = path.join(root, '01.png');
      const symImg = path.join(root, 'sym-01.png');
      const dirImg = path.join(root, 'dir-img.png');
      const hugeImg = path.join(root, 'huge.png');
      const realOut = path.join(root, 'out');
      const linkOutDir = path.join(root, 'link-out');

      fs.mkdirSync(dirImg, { recursive: true });
      fs.mkdirSync(realOut, { recursive: true });
      fs.writeFileSync(img, validPngBuf);
      fs.writeFileSync(hugeImg, validPngBuf);
      fs.truncateSync(hugeImg, 101 * 1024 * 1024);
      fs.symlinkSync(img, symImg);
      fs.symlinkSync(realOut, linkOutDir);

      await expect(
        generatePdf({ images: [{ path: img }], outputPath: `${path.join(realOut, 'a.pdf')}\n` })
      ).rejects.toThrow();
      await expect(
        generatePdf({ images: [{ path: img }], outputPath: path.join(linkOutDir, 'a.pdf') })
      ).rejects.toThrow();

      for (const seamless of [false, true]) {
        await expect(
          generatePdf({ images: [{ path: symImg }], outputPath: path.join(realOut, `sym-${seamless}.pdf`), seamless })
        ).rejects.toThrow();
        await expect(
          generatePdf({ images: [{ path: dirImg }], outputPath: path.join(realOut, `dir-${seamless}.pdf`), seamless })
        ).rejects.toThrow();
        await expect(
          generatePdf({ images: [{ path: hugeImg }], outputPath: path.join(realOut, `huge-${seamless}.pdf`), seamless })
        ).rejects.toThrow();
      }
    });
  });
});
