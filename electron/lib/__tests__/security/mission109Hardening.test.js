'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const archiver = require('archiver');

const { cropBatch, resolveTargetDir } = require('../../export/image/cropImage');
const { extractImagesFromBook } = require('../../export/converter/extractors');
const { convertSingleBook, batchConvertBooks } = require('../../export/converter/formatConverter');
const {
  buildEpubFromImages,
  exportEpubCore,
} = require('../../export/epub/exportEpubCore');
const {
  runCompiler,
  exportMobiCore,
} = require('../../export/mobi/exportMobiCore');

async function createMinimalZip(filePath, entries) {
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

describe('Mission 109 — Crop, Extractor, Converter, EPUB & MOBI Hardening', () => {
  let validPngBuf;
  let tmpDirs = [];

  function makeTmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  beforeAll(async () => {
    validPngBuf = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 25, g: 90, b: 160 } },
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

  test('cropImage resolveTargetDir allows valid ..-prefixed subdirectories/filenames while blocking traversal, and cropBatch refuses regular-file outputDir', async () => {
    const root = makeTmpDir('m109-crop-');
    const srcDir = path.join(root, 'src');
    const subDir = path.join(srcDir, '..chapter1');
    const imgPath = path.join(subDir, '..page01.png');
    const directPrefixedFile = path.join(srcDir, '..page00.png');
    const outDir = path.join(root, 'out');
    const fileAsOutDir = path.join(root, 'not-a-dir');

    expect(
      resolveTargetDir({
        sourceDir: srcDir,
        absolutePath: imgPath,
        inPlace: false,
        outputDir: outDir,
        isFilesMode: false,
      })
    ).toBe(path.join(outDir, '..chapter1'));

    expect(
      resolveTargetDir({
        sourceDir: srcDir,
        absolutePath: directPrefixedFile,
        inPlace: false,
        outputDir: outDir,
        isFilesMode: false,
      })
    ).toBe(outDir);

    expect(() =>
      resolveTargetDir({
        sourceDir: srcDir,
        absolutePath: path.join(root, 'outside.png'),
        inPlace: false,
        outputDir: outDir,
        isFilesMode: false,
      })
    ).toThrow(/escapes/i);

    fs.mkdirSync(srcDir, { recursive: true });
    const normalImg = path.join(srcDir, 'page01.png');
    fs.writeFileSync(normalImg, validPngBuf);
    fs.writeFileSync(fileAsOutDir, 'regular-file', 'utf8');

    const fileOutRes = await cropBatch({
      sourceDir: srcDir,
      outputDir: fileAsOutDir,
      inPlace: false,
      cropSettings: { includeSubfolders: true },
      customCropBoxes: {
        [normalImg]: { left: 2, top: 2, width: 10, height: 10 },
      },
    });
    expect(fileOutRes.ok).toBe(false);
    expect(fileOutRes.cropped).toBe(0);
  });

  test('extractImagesFromBook rejects non-directory tempExtractDir upfront', async () => {
    const root = makeTmpDir('m109-ext-');
    const cbzPath = path.join(root, 'book.cbz');
    const fileTempDir = path.join(root, 'file-temp');
    await createMinimalZip(cbzPath, { '01.png': validPngBuf });
    fs.writeFileSync(fileTempDir, 'not-a-directory', 'utf8');

    const res = await extractImagesFromBook(cbzPath, fileTempDir);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/không phải thư mục|symlink/i);
    expect(fs.readFileSync(fileTempDir, 'utf8')).toBe('not-a-directory');
  });

  test('convertSingleBook refuses pre-planted symlink CBZ output target without unlinking or modifying victim', async () => {
    const root = makeTmpDir('m109-fc-');
    const srcFolder = path.join(root, 'manga');
    const outDir = path.join(root, 'out');
    const victim = path.join(root, 'victim.txt');
    const symOutCbz = path.join(outDir, 'manga.cbz');
    const fileOutDir = path.join(root, 'file-out-dir');

    fs.mkdirSync(srcFolder, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(srcFolder, '01.png'), validPngBuf);
    fs.writeFileSync(victim, 'preserve-cbz-victim', 'utf8');
    fs.writeFileSync(fileOutDir, 'regular-file', 'utf8');
    fs.symlinkSync(victim, symOutCbz);

    await expect(
      convertSingleBook({
        inputPath: srcFolder,
        targetFormat: 'cbz',
        outputDir: outDir,
      })
    ).rejects.toThrow();
    expect(fs.lstatSync(symOutCbz).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(victim, 'utf8')).toBe('preserve-cbz-victim');

    const badDirRes = await convertSingleBook({
      inputPath: srcFolder,
      targetFormat: 'cbz',
      outputDir: fileOutDir,
    });
    expect(badDirRes.ok).toBe(false);

    const batchCtrlRes = await batchConvertBooks({
      inputPaths: [srcFolder],
      targetFormat: 'cbz',
      outputDir: `${outDir}\n`,
    });
    expect(batchCtrlRes).toHaveLength(1);
    expect(batchCtrlRes[0].ok).toBe(false);
  });

  test('exportEpubCore and buildEpubFromImages trim valid space-padded paths consistently and reject regular-file dirs', async () => {
    const root = makeTmpDir('m109-epub-');
    const imgPath = path.join(root, 'p1.png');
    const outDir = path.join(root, 'epub-out');
    const fileOutDir = path.join(root, 'file-out');
    fs.writeFileSync(imgPath, validPngBuf);
    fs.writeFileSync(fileOutDir, 'regular-file', 'utf8');

    const targetEpub = path.join(outDir, 'padded.epub');
    const buildRes = await buildEpubFromImages({
      images: [{ path: `  ${imgPath}  ` }],
      outputPath: `  ${targetEpub}  `,
    });
    expect(buildRes.ok).toBe(true);
    expect(buildRes.outputPath).toBe(targetEpub);
    expect(fs.existsSync(targetEpub)).toBe(true);

    const paddedDir = path.join(root, 'padded-core-out');
    const coreRes = await exportEpubCore({
      images: [{ path: ` ${imgPath} ` }],
      mangaTitle: 'TrimTest',
      outputDir: `  ${paddedDir}  `,
    });
    expect(coreRes.ok).toBe(true);
    expect(coreRes.outputFiles).toEqual([path.join(paddedDir, 'TrimTest.epub')]);
    expect(fs.existsSync(path.join(paddedDir, 'TrimTest.epub'))).toBe(true);

    const badDirRes = await exportEpubCore({
      images: [{ path: imgPath }],
      mangaTitle: 'Bad',
      outputDir: fileOutDir,
    });
    expect(badDirRes.ok).toBe(false);
  });

  test('exportMobiCore runCompiler refuses symlinked output mobi target without unlinking and handles space-padded paths', async () => {
    const root = makeTmpDir('m109-mobi-');
    const realEpub = path.join(root, 'book.epub');
    const outDir = path.join(root, 'out');
    const victim = path.join(root, 'victim.txt');
    const symMobi = path.join(outDir, 'sym-out.mobi');
    const fileOutDir = path.join(root, 'file-out');
    const fakeCalibre = path.join(root, 'fake-ebook-convert.sh');

    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(realEpub, 'dummy-epub', 'utf8');
    fs.writeFileSync(victim, 'preserve-mobi-victim', 'utf8');
    fs.writeFileSync(fileOutDir, 'regular-file', 'utf8');
    fs.symlinkSync(victim, symMobi);
    fs.writeFileSync(
      fakeCalibre,
      '#!/bin/sh\necho "compiled" > "$2"\nexit 0\n',
      { mode: 0o755 }
    );

    await expect(
      runCompiler({ type: 'calibre', path: fakeCalibre }, realEpub, symMobi)
    ).rejects.toThrow();
    expect(fs.lstatSync(symMobi).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(victim, 'utf8')).toBe('preserve-mobi-victim');

    const cleanMobi = path.join(outDir, 'padded.mobi');
    const okRes = await runCompiler(
      { type: 'calibre', path: `  ${fakeCalibre}  ` },
      `  ${realEpub}  `,
      `  ${cleanMobi}  `
    );
    expect(okRes.ok).toBe(true);
    expect(okRes.outputPath).toBe(cleanMobi);
    expect(fs.existsSync(cleanMobi)).toBe(true);

    const badDirRes = await exportMobiCore({
      images: [{ path: path.join(root, 'missing.png') }],
      outputDir: fileOutDir,
    });
    expect(badDirRes.ok).toBe(false);
  });
});
