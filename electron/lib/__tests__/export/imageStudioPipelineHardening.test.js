'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');

const { scanForDeskew, deskewSingleImage, deskewBatch } = require('../../export/image/deskewImage');
const { scanCompressibleImages, compressSingleImage, batchCompressImages } = require('../../export/image/compressImage');
const { scanImageFolder, encodeImageToFormat, convertFolderImages } = require('../../export/image/convertFolderImages');
const { scanForCrop, cropBatch } = require('../../export/image/cropImage');
const { scanForSplit, splitDoublePages, splitImageWithSharp } = require('../../export/image/splitDoublePage');

async function createPng(filePath, width = 80, height = 80) {
  await sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 240, g: 240, b: 240 },
    },
  })
    .png()
    .toFile(filePath);
}

describe('Mission 39: deskewImage hardening', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deskew-hardening-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('guards null opts in scanForDeskew and deskewBatch cleanly', async () => {
    expect(await scanForDeskew(null)).toMatchObject({ ok: false });
    expect(await deskewBatch(null)).toMatchObject({ ok: false });
  });

  it('deskewBatch preserves original image if inPlace rename fails (no pre-unlink data loss) and treats whitespace outputDir as inPlace', async () => {
    const imgPath = path.join(tmpRoot, 'page.png');
    await createPng(imgPath, 60, 80);
    const originalBytes = fs.readFileSync(imgPath);

    jest.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('EXDEV/EPERM simulated'));

    const res = await deskewBatch({
      sourceDir: tmpRoot,
      outputDir: '   ',
      customAngles: { [imgPath]: 5 },
    });

    expect(res.failed).toBe(1);
    expect(fs.existsSync(imgPath)).toBe(true);
    expect(fs.readFileSync(imgPath)).toEqual(originalBytes);
    expect(fs.readdirSync(tmpRoot)).toEqual(['page.png']);
  });

  it('deskewSingleImage writes atomically via .part + rename without leaving .part files', async () => {
    const inPath = path.join(tmpRoot, 'in.png');
    const outPath = path.join(tmpRoot, 'out.png');
    await createPng(inPath, 60, 80);

    const renameSpy = jest.spyOn(fs.promises, 'rename');
    const res = await deskewSingleImage(inPath, outPath, { angle: 4 });
    expect(res.ok).toBe(true);
    expect(fs.existsSync(outPath)).toBe(true);
    expect(renameSpy).toHaveBeenCalled();
    expect(renameSpy.mock.calls.some(([src]) => String(src).includes('.part-'))).toBe(true);
    expect(fs.readdirSync(tmpRoot).some((f) => f.includes('.part-'))).toBe(false);
  });
});

describe('Mission 39: compressImage hardening', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'compress-hardening-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('handles null inputs cleanly in scanCompressibleImages, compressSingleImage, and batchCompressImages', async () => {
    expect(await scanCompressibleImages(null)).toMatchObject({ ok: false });
    await expect(compressSingleImage(null)).rejects.toThrow();
    expect(await batchCompressImages(null)).toMatchObject({ completed: 0, total: 0 });
  });

  it('compressSingleImage writes atomically via .part file + rename and cleans temp files on error', async () => {
    const inPath = path.join(tmpRoot, 'photo.jpg');
    await sharp({
      create: { width: 80, height: 80, channels: 3, background: { r: 20, g: 120, b: 220 } },
    })
      .jpeg({ quality: 100 })
      .toFile(inPath);

    const outDir = path.join(tmpRoot, 'compressed');
    const outPath = path.join(outDir, 'photo.jpg');
    const renameSpy = jest.spyOn(fs, 'renameSync');

    await compressSingleImage({ inputPath: inPath, outputPath: outPath, quality: 50, resizePercent: 100 });
    expect(fs.existsSync(outPath)).toBe(true);
    expect(renameSpy).toHaveBeenCalled();
    expect(renameSpy.mock.calls.some(([src]) => String(src).includes('.part-'))).toBe(true);
    expect(fs.readdirSync(outDir).some((f) => f.includes('.part-'))).toBe(false);

    // Corrupt input should clean up any .part file
    const badPath = path.join(tmpRoot, 'corrupt.jpg');
    fs.writeFileSync(badPath, 'not-an-image');
    const badOut = path.join(outDir, 'corrupt.jpg');
    await expect(compressSingleImage({ inputPath: badPath, outputPath: badOut, quality: 50 })).rejects.toThrow();
    expect(fs.existsSync(badOut)).toBe(false);
    expect(fs.readdirSync(outDir).some((f) => f.includes('.part-'))).toBe(false);
  });
});

describe('Mission 39: convertFolderImages hardening', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'convertimg-hardening-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('guards null opts and invalid sourceFiles entries cleanly', async () => {
    expect(await scanImageFolder(null)).toMatchObject({ ok: false });
    expect(await convertFolderImages(null)).toMatchObject({ ok: false });
    expect(await convertFolderImages({ sourceFiles: [null, ''], sameAsSource: true })).toMatchObject({ ok: false });
  });

  it('encodeImageToFormat writes via atomic .part + rename when using real encoder', async () => {
    const inPath = path.join(tmpRoot, 'in.png');
    const outPath = path.join(tmpRoot, 'out.jpg');
    await createPng(inPath, 40, 40);

    const renameSpy = jest.spyOn(fs, 'renameSync');
    await encodeImageToFormat(inPath, outPath, 'jpg');
    expect(fs.existsSync(outPath)).toBe(true);
    expect(renameSpy).toHaveBeenCalled();
    expect(renameSpy.mock.calls.some(([src]) => String(src).includes('.part-'))).toBe(true);
    expect(fs.readdirSync(tmpRoot).some((f) => f.includes('.part-'))).toBe(false);
  });
});

describe('Mission 39: cropImage hardening', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crop-hardening-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('guards null opts cleanly in scanForCrop and cropBatch', async () => {
    expect(await scanForCrop(null)).toMatchObject({ ok: true, images: [] });
    expect(await cropBatch(null)).toMatchObject({ ok: false });
  });

  it('cleans up temporary .tmp file when fs.promises.rename fails during cropBatch', async () => {
    const inDir = path.join(tmpRoot, 'in');
    const outDir = path.join(tmpRoot, 'out');
    fs.mkdirSync(inDir, { recursive: true });
    await createPng(path.join(inDir, 'page.png'), 50, 50);

    jest.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('rename failed'));

    const res = await cropBatch({
      sourceDir: inDir,
      outputDir: outDir,
      inPlace: false,
      cropSettings: { cropMode: 'margin', margins: { top: 5 } },
    });

    expect(res.failed).toBe(1);
    expect(fs.readdirSync(outDir)).toEqual([]);
  });
});

describe('Mission 39: splitDoublePage hardening', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'splitdouble-hardening-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('guards null opts and rejects empty sourceDir without scanning cwd', async () => {
    expect(await scanForSplit(null)).toMatchObject({ ok: false });
    expect(await splitDoublePages(null)).toMatchObject({ ok: false });
    expect(await splitDoublePages({ sourceDir: '' })).toMatchObject({ ok: false });
  });

  it('splitImageWithSharp writes split halves atomically via .part + rename', async () => {
    const inPath = path.join(tmpRoot, 'spread.png');
    await createPng(inPath, 200, 100);

    const outDir = path.join(tmpRoot, 'halves');
    const outA = path.join(outDir, 'spread-a.png');
    const outB = path.join(outDir, 'spread-b.png');
    const renameSpy = jest.spyOn(fs, 'renameSync');

    await splitImageWithSharp(inPath, outA, outB, 'ltr', 'png', 0.5);

    expect(fs.existsSync(outA)).toBe(true);
    expect(fs.existsSync(outB)).toBe(true);
    expect(renameSpy).toHaveBeenCalledTimes(2);
    expect(renameSpy.mock.calls.every(([src]) => String(src).includes('.part-'))).toBe(true);
    expect(fs.readdirSync(outDir).some((f) => f.includes('.part-'))).toBe(false);
  });
});
