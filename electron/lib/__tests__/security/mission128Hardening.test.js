'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const tempRoots = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  jest.restoreAllMocks();
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup */
    }
  }
});

describe('Mission 128 Hardening', () => {
  test('export/image/compressImage rejects nested symlinked ancestors for input and output paths', async () => {
    const root = makeTempDir('m128-cmp-root-');
    const outside = makeTempDir('m128-cmp-out-');
    const outsideInDir = path.join(outside, 'in');
    fs.mkdirSync(outsideInDir, { recursive: true });
    fs.writeFileSync(path.join(outsideInDir, '01.png'), TINY_PNG);

    const validPng = path.join(root, '01.png');
    fs.writeFileSync(validPng, TINY_PNG);
    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const { scanCompressibleImages, compressSingleImage } = require('../../export/image/compressImage');
    const scanRes = await scanCompressibleImages({ sourceDir: path.join(symParent, 'in') });
    expect(scanRes.ok).toBe(false);

    await expect(
      compressSingleImage({
        inputPath: validPng,
        outputPath: path.join(symParent, 'nested-out', 'out.png'),
      }),
    ).rejects.toThrow(/symlink/i);
    expect(fs.existsSync(path.join(outside, 'nested-out'))).toBe(false);
  });

  test('export/image/cropImage rejects nested symlinked ancestors in cropBatch and file guards', async () => {
    const root = makeTempDir('m128-crp-root-');
    const outside = makeTempDir('m128-crp-out-');
    const outsideSrc = path.join(outside, 'src');
    fs.mkdirSync(outsideSrc, { recursive: true });
    fs.writeFileSync(path.join(outsideSrc, '01.png'), TINY_PNG);

    const realSrc = path.join(root, 'src');
    fs.mkdirSync(realSrc, { recursive: true });
    fs.writeFileSync(path.join(realSrc, '01.png'), TINY_PNG);

    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const { cropBatch } = require('../../export/image/cropImage');
    const outRes = await cropBatch({
      sourceDir: realSrc,
      outputDir: path.join(symParent, 'nested-out', 'cropped'),
      inPlace: false,
      cropSettings: { cropMode: 'autoTrim' },
    });
    expect(outRes.ok).toBe(false);
    expect(fs.existsSync(path.join(outside, 'nested-out'))).toBe(false);

    const inRes = await cropBatch({
      sourceFiles: [path.join(symParent, 'src', '01.png')],
      outputDir: path.join(root, 'safe-out'),
      inPlace: false,
    });
    expect(inRes.ok).toBe(false);
  });

  test('export/image/deskewImage rejects nested symlinked ancestors in deskewBatch', async () => {
    const root = makeTempDir('m128-dsk-root-');
    const outside = makeTempDir('m128-dsk-out-');
    const outsideSrc = path.join(outside, 'src');
    fs.mkdirSync(outsideSrc, { recursive: true });
    fs.writeFileSync(path.join(outsideSrc, '01.png'), TINY_PNG);

    const realSrc = path.join(root, 'src');
    fs.mkdirSync(realSrc, { recursive: true });
    fs.writeFileSync(path.join(realSrc, '01.png'), TINY_PNG);

    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const { deskewBatch } = require('../../export/image/deskewImage');
    const outRes = await deskewBatch({
      sourceDir: realSrc,
      outputDir: path.join(symParent, 'nested-out', 'deskewed'),
    });
    expect(outRes.ok).toBe(false);
    expect(fs.existsSync(path.join(outside, 'nested-out'))).toBe(false);

    const inRes = await deskewBatch({
      sourceFiles: [path.join(symParent, 'src', '01.png')],
      outputDir: path.join(root, 'safe-out'),
    });
    expect(inRes.ok).toBe(false);
  });

  test('export/image/rotateDoublePage refuses symlinked ancestor input and output paths', async () => {
    const root = makeTempDir('m128-rot-root-');
    const outside = makeTempDir('m128-rot-out-');
    const nestedOut = path.join(outside, 'nested');
    fs.mkdirSync(nestedOut, { recursive: true });
    fs.writeFileSync(path.join(nestedOut, '01.png'), TINY_PNG);

    const validPng = path.join(root, '01.png');
    fs.writeFileSync(validPng, TINY_PNG);
    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const { processImageForDoublePageRotation } = require('../../export/image/rotateDoublePage');
    await expect(
      processImageForDoublePageRotation(path.join(symParent, 'nested', '01.png'), path.join(root, 'out.png')),
    ).rejects.toThrow(/symlink/i);

    await expect(
      processImageForDoublePageRotation(validPng, path.join(symParent, 'nested', 'missing', 'out.png')),
    ).rejects.toThrow(/symlink/i);
  });

  test('export/image/splitDoublePage blocks nested symlinked outputDir and sourceDir ancestors', async () => {
    const root = makeTempDir('m128-spl-root-');
    const outside = makeTempDir('m128-spl-out-');
    const outsideSrc = path.join(outside, 'src');
    fs.mkdirSync(outsideSrc, { recursive: true });
    fs.writeFileSync(path.join(outsideSrc, '01.png'), TINY_PNG);

    const realSrc = path.join(root, 'src');
    fs.mkdirSync(realSrc, { recursive: true });
    fs.writeFileSync(path.join(realSrc, '01.png'), TINY_PNG);

    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const { splitDoublePages } = require('../../export/image/splitDoublePage');
    const outRes = await splitDoublePages({
      sourceDir: realSrc,
      outputDir: path.join(symParent, 'nested-out', 'split'),
    });
    expect(outRes.ok).toBe(false);
    expect(fs.existsSync(path.join(outside, 'nested-out'))).toBe(false);

    const inRes = await splitDoublePages({
      sourceFiles: [path.join(symParent, 'src', '01.png')],
      outputDir: path.join(root, 'safe-out'),
    });
    expect(inRes.ok).toBe(false);
  });
});
