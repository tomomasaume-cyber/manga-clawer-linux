'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

describe('Mission 126 Hardening', () => {
  const tempDirs = [];

  function makeTempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    jest.restoreAllMocks();
    while (tempDirs.length) {
      const dir = tempDirs.pop();
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  test('export/epub/exportEpubCore rejects images and outputDir under nested symlinked ancestors', async () => {
    const root = makeTempDir('m126-ep-root-');
    const outside = makeTempDir('m126-ep-out-');
    const nestedOut = path.join(outside, 'nested');
    fs.mkdirSync(nestedOut, { recursive: true });
    const validPng = path.join(root, '01.png');
    const outsidePng = path.join(nestedOut, '01.png');
    fs.writeFileSync(validPng, TINY_PNG);
    fs.writeFileSync(outsidePng, TINY_PNG);
    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const { exportEpubCore, buildEpubFromImages } = require('../../export/epub/exportEpubCore');

    const imgSymRes = await exportEpubCore({
      images: [{ path: path.join(symParent, 'nested', '01.png') }],
      mangaTitle: 'Manga',
      outputDir: path.join(root, 'out'),
    });
    expect(imgSymRes.ok).toBe(false);

    const outSymRes = await buildEpubFromImages({
      images: [{ path: validPng }],
      outputPath: path.join(symParent, 'nested', 'escaped.epub'),
    });
    expect(outSymRes.ok).toBe(false);
    expect(fs.existsSync(path.join(nestedOut, 'escaped.epub'))).toBe(false);
  });

  test('export/mobi/exportMobiCore rejects epubPath and outputDir under nested symlinked ancestors', async () => {
    const root = makeTempDir('m126-mb-root-');
    const outside = makeTempDir('m126-mb-out-');
    const nestedOut = path.join(outside, 'nested');
    fs.mkdirSync(nestedOut, { recursive: true });
    const fakeCompiler = path.join(root, 'ebook-convert');
    fs.writeFileSync(fakeCompiler, '#!/bin/sh\necho ok\n', { mode: 0o755 });
    const outsideEpub = path.join(nestedOut, 'book.epub');
    fs.writeFileSync(outsideEpub, 'epub-data');
    const validPng = path.join(root, '01.png');
    fs.writeFileSync(validPng, TINY_PNG);
    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const { runCompiler, exportMobiCore } = require('../../export/mobi/exportMobiCore');

    await expect(
      runCompiler(
        { path: fakeCompiler, type: 'calibre' },
        path.join(symParent, 'nested', 'book.epub'),
        path.join(root, 'out.mobi'),
      ),
    ).rejects.toThrow();

    const expRes = await exportMobiCore({
      images: [{ path: validPng }],
      mangaTitle: 'Manga',
      outputDir: path.join(symParent, 'nested', 'out'),
    });
    expect(expRes.ok).toBe(false);
  });

  test('export/exportCbz rejects nested symlinked output parents, uses exclusive wx stream, and lstat-checks collectChapterImages', async () => {
    const root = makeTempDir('m126-cbz-root-');
    const outside = makeTempDir('m126-cbz-out-');
    const nestedOut = path.join(outside, 'nested');
    const chDir = path.join(root, 'ch1');
    fs.mkdirSync(nestedOut, { recursive: true });
    fs.mkdirSync(chDir, { recursive: true });
    fs.writeFileSync(path.join(chDir, '01.png'), TINY_PNG);
    const outImg = path.join(nestedOut, 'secret.png');
    fs.writeFileSync(outImg, TINY_PNG);
    fs.symlinkSync(outImg, path.join(chDir, '02.png'));
    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const { runArchiveToFile, collectChapterImages } = require('../../export/exportCbz');

    await expect(
      runArchiveToFile(path.join(symParent, 'nested', 'evil.cbz'), () => {}),
    ).rejects.toThrow(/symlink/i);
    expect(fs.existsSync(path.join(nestedOut, 'evil.cbz'))).toBe(false);

    const realReaddirSync = fs.readdirSync.bind(fs);
    jest.spyOn(fs, 'readdirSync').mockImplementation((target, opts) => {
      if (path.resolve(String(target)) === path.resolve(chDir) && opts && opts.withFileTypes) {
        return [
          { name: '01.png', isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false },
          { name: '02.png', isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false },
        ];
      }
      return realReaddirSync(target, opts);
    });

    const collected = collectChapterImages(chDir, true);
    expect(collected).toEqual(['01.png']);
  });

  test('export/exportPdf blocks nested symlinked output parents and lstat-checks collectChapterImages', async () => {
    const root = makeTempDir('m126-pdf-root-');
    const outside = makeTempDir('m126-pdf-out-');
    const nestedOut = path.join(outside, 'nested');
    const chDir = path.join(root, 'ch1');
    fs.mkdirSync(nestedOut, { recursive: true });
    fs.mkdirSync(chDir, { recursive: true });
    fs.writeFileSync(path.join(chDir, '01.png'), TINY_PNG);
    const outImg = path.join(nestedOut, 'secret.png');
    fs.writeFileSync(outImg, TINY_PNG);
    fs.symlinkSync(outImg, path.join(chDir, '02.png'));
    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const { exportChaptersToPdf, collectChapterImages } = require('../../export/exportPdf');

    await expect(
      exportChaptersToPdf({
        mode: 'singleVolume',
        baseSaveDir: root,
        absoluteMangaDir: root,
        mangaTitle: 'M',
        chapters: [{ title: 'C1', folderBasename: 'ch1' }],
        outputFile: path.join(symParent, 'nested', 'evil.pdf'),
      }),
    ).rejects.toThrow(/symlink/i);
    expect(fs.existsSync(path.join(nestedOut, 'evil.pdf'))).toBe(false);

    const realReaddirSync = fs.readdirSync.bind(fs);
    jest.spyOn(fs, 'readdirSync').mockImplementation((target, opts) => {
      if (path.resolve(String(target)) === path.resolve(chDir) && opts && opts.withFileTypes) {
        return [
          { name: '01.png', isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false },
          { name: '02.png', isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false },
        ];
      }
      return realReaddirSync(target, opts);
    });

    const collected = collectChapterImages(chDir, true);
    expect(collected).toEqual(['01.png']);
  });

  test('export/pdfGenerator refuses symlinked ancestor outputPath and symlinked ancestor images', async () => {
    const root = makeTempDir('m126-pg-root-');
    const outside = makeTempDir('m126-pg-out-');
    const nestedOut = path.join(outside, 'nested');
    fs.mkdirSync(nestedOut, { recursive: true });
    const validPng = path.join(root, '01.png');
    const outsidePng = path.join(nestedOut, '01.png');
    fs.writeFileSync(validPng, TINY_PNG);
    fs.writeFileSync(outsidePng, TINY_PNG);
    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const { generatePdf } = require('../../export/pdfGenerator');

    await expect(
      generatePdf({
        images: [{ path: validPng }],
        outputPath: path.join(symParent, 'nested', 'escaped.pdf'),
      }),
    ).rejects.toThrow(/symlink/i);
    expect(fs.existsSync(path.join(nestedOut, 'escaped.pdf'))).toBe(false);

    await expect(
      generatePdf({
        images: [{ path: path.join(symParent, 'nested', '01.png') }],
        outputPath: path.join(root, 'safe.pdf'),
      }),
    ).rejects.toThrow(/symlink|not found/i);
  });
});
