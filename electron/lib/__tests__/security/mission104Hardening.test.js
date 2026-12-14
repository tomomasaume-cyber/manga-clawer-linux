'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');

const {
  buildCompressOutputPath,
  compressSingleImage,
} = require('../../export/image/compressImage');
const {
  buildOutputPath,
  encodeImageToFormat,
} = require('../../export/image/convertFolderImages');
const {
  deskewSingleImage,
} = require('../../export/image/deskewImage');
const {
  processImageForDoublePageRotation,
} = require('../../export/image/rotateDoublePage');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function createSamplePng(filePath, width = 20, height = 20) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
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

describe('Mission 104: Batch image export & tool processors hardening', () => {
  const tempRoots = [];

  afterEach(() => {
    jest.restoreAllMocks();
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop();
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  });

  test('compressImage allows ..-prefixed filenames, rejects symlinked outDir, and uses crypto.randomBytes instead of Math.random', async () => {
    const root = makeTempDir('m104-comp-');
    tempRoots.push(root);
    const srcDir = path.join(root, 'src');
    const outDir = path.join(root, 'out');
    const realTargetDir = path.join(root, 'real-target');
    const linkOutDir = path.join(root, 'link-out');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(realTargetDir, { recursive: true });
    fs.symlinkSync(realTargetDir, linkOutDir, 'dir');

    const dotImg = path.join(srcDir, '..page.png');
    await createSamplePng(dotImg);

    expect(
      buildCompressOutputPath({
        absolutePath: dotImg,
        relativePath: '..page.png',
        sourceDir: srcDir,
        inPlace: false,
        outputDir: outDir,
      })
    ).toBe(path.join(outDir, '..page.png'));

    await expect(
      compressSingleImage({
        inputPath: dotImg,
        outputPath: path.join(linkOutDir, 'out.png'),
      })
    ).rejects.toThrow(/symlink/i);

    const src = fs.readFileSync(
      path.join(__dirname, '../../export/image/compressImage.js'),
      'utf8'
    );
    expect(src).toMatch(/require\(['"]crypto['"]\)/);
    expect(src).not.toMatch(/Math\.random\s*\(/);
  });

  test('convertFolderImages allows ..-prefixed filenames, rejects symlinked parent outputDir, and avoids Math.random', async () => {
    const root = makeTempDir('m104-conv-');
    tempRoots.push(root);
    const srcDir = path.join(root, 'src');
    const outDir = path.join(root, 'out');
    const realTargetDir = path.join(root, 'real-target');
    const linkOutDir = path.join(root, 'link-out');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(realTargetDir, { recursive: true });
    fs.symlinkSync(realTargetDir, linkOutDir, 'dir');

    const dotImg = path.join(srcDir, '..page.png');
    await createSamplePng(dotImg);

    expect(
      buildOutputPath({
        sourceDir: srcDir,
        absolutePath: dotImg,
        sameAsSource: false,
        outputDir: outDir,
        targetFormat: 'jpg',
      })
    ).toBe(path.join(outDir, '..page.jpg'));

    await expect(
      encodeImageToFormat(dotImg, path.join(linkOutDir, 'out.jpg'), 'jpg')
    ).rejects.toThrow(/symlink/i);

    const src = fs.readFileSync(
      path.join(__dirname, '../../export/image/convertFolderImages.js'),
      'utf8'
    );
    expect(src).toMatch(/require\(['"]crypto['"]\)/);
    expect(src).not.toMatch(/Math\.random\s*\(/);
  });

  test('cropImage blocks symlinked parent dir in assertSafeOutputTarget and avoids Math.random', async () => {
    const root = makeTempDir('m104-crop-');
    tempRoots.push(root);
    const srcDir = path.join(root, 'src');
    const realTargetDir = path.join(root, 'real-target');
    const linkOutDir = path.join(root, 'link-out');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(realTargetDir, { recursive: true });
    fs.symlinkSync(realTargetDir, linkOutDir, 'dir');

    const img = path.join(srcDir, 'page.png');
    await createSamplePng(img, 40, 40);

    const { cropBatch } = require('../../export/image/cropImage');
    const res = await cropBatch({
      sourceDir: srcDir,
      outputDir: linkOutDir,
      inPlace: false,
      cropSettings: { cropMode: 'fixedMargin', marginTop: 2, includeSubfolders: false },
    });
    expect(res.ok).toBe(false);

    const src = fs.readFileSync(
      path.join(__dirname, '../../export/image/cropImage.js'),
      'utf8'
    );
    expect(src).toMatch(/require\(['"]crypto['"]\)/);
    expect(src).not.toMatch(/Math\.random\s*\(/);
  });

  test('deskewImage allows ..-prefixed filenames in deskewBatch, blocks symlinked parent outDir in deskewSingleImage, and avoids Math.random', async () => {
    const root = makeTempDir('m104-deskew-');
    tempRoots.push(root);
    const srcDir = path.join(root, 'src');
    const outDir = path.join(root, 'out');
    const realTargetDir = path.join(root, 'real-target');
    const linkOutDir = path.join(root, 'link-out');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(realTargetDir, { recursive: true });
    fs.symlinkSync(realTargetDir, linkOutDir, 'dir');

    const img = path.join(srcDir, 'page.png');
    await createSamplePng(img, 40, 40);

    await expect(
      deskewSingleImage(img, path.join(linkOutDir, 'out.png'), { angle: 1.5 })
    ).rejects.toThrow(/symlink/i);

    const dotImg = path.join(srcDir, '..page.png');
    await createSamplePng(dotImg, 40, 40);
    await expect(
      deskewSingleImage(dotImg, path.join(outDir, '..page.png'), { angle: 1.5 })
    ).resolves.toMatchObject({ ok: true });
    expect(fs.existsSync(path.join(outDir, '..page.png'))).toBe(true);

    const src = fs.readFileSync(
      path.join(__dirname, '../../export/image/deskewImage.js'),
      'utf8'
    );
    expect(src).toMatch(/require\(['"]crypto['"]\)/);
    expect(src).not.toMatch(/Math\.random\s*\(/);
  });

  test('rotateDoublePage rejects symlinked output parent dir and uses crypto.randomBytes instead of Math.random', async () => {
    const root = makeTempDir('m104-rot-');
    tempRoots.push(root);
    const srcDir = path.join(root, 'src');
    const realTargetDir = path.join(root, 'real-target');
    const linkOutDir = path.join(root, 'link-out');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(realTargetDir, { recursive: true });
    fs.symlinkSync(realTargetDir, linkOutDir, 'dir');

    const spreadImg = path.join(srcDir, 'spread.png');
    await createSamplePng(spreadImg, 80, 40);

    await expect(
      processImageForDoublePageRotation(spreadImg, path.join(linkOutDir, 'out.png'))
    ).rejects.toThrow(/symlink/i);

    const src = fs.readFileSync(
      path.join(__dirname, '../../export/image/rotateDoublePage.js'),
      'utf8'
    );
    expect(src).toMatch(/require\(['"]crypto['"]\)/);
    expect(src).not.toMatch(/Math\.random\s*\(/);
  });
});
