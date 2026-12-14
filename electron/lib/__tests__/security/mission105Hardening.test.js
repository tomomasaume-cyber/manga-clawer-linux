'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');

const { splitDoublePages } = require('../../export/image/splitDoublePage');
const { isPathUnderAllowedRoots } = require('../../export/image/duplicateImageScanner');
const { exportChaptersToPdf } = require('../../export/exportPdf');
const { exportChaptersToCbz } = require('../../export/exportCbz');
const { writeFixedLayoutEpub } = require('../../export/exportEpub');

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
      background: { r: 245, g: 245, b: 245 },
    },
  })
    .png()
    .toFile(filePath);
}

describe('Mission 105: Exporters, splitter & duplicate scanner hardening', () => {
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

  test('splitDoublePage blocks symlinked parent output dir and avoids Math.random', async () => {
    const root = makeTempDir('m105-split-');
    tempRoots.push(root);
    const srcDir = path.join(root, 'src');
    const realOut = path.join(root, 'real-out');
    const linkOut = path.join(root, 'link-out');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(realOut, { recursive: true });
    fs.symlinkSync(realOut, linkOut, 'dir');

    const img = path.join(srcDir, 'spread.png');
    await createSamplePng(img, 80, 40);

    const res = await splitDoublePages({
      sourceDir: srcDir,
      outputDir: linkOut,
      inPlace: false,
      splitSettings: { includeSubfolders: false },
    });
    expect(res.ok).toBe(false);

    const src = fs.readFileSync(
      path.join(__dirname, '../../export/image/splitDoublePage.js'),
      'utf8'
    );
    expect(src).toMatch(/require\(['"]crypto['"]\)/);
    expect(src).not.toMatch(/Math\.random\s*\(/);
  });

  test('exportPdf blocks symlinked output parent dir and uses crypto.randomBytes instead of Math.random', async () => {
    const root = makeTempDir('m105-pdf-');
    tempRoots.push(root);
    const baseSaveDir = path.join(root, 'library');
    const chDir = path.join(baseSaveDir, 'Manga', 'Ch1');
    const realOut = path.join(root, 'real-out');
    const linkOut = path.join(root, 'link-out');
    fs.mkdirSync(realOut, { recursive: true });
    fs.symlinkSync(realOut, linkOut, 'dir');

    await createSamplePng(path.join(chDir, '01.png'));

    await expect(
      exportChaptersToPdf({
        mode: 'singleVolume',
        baseSaveDir,
        mangaTitle: 'Manga',
        chapters: [{ title: 'Ch1', folderBasename: 'Ch1' }],
        outputFile: path.join(linkOut, 'out.pdf'),
      })
    ).rejects.toThrow(/symlink/i);

    const src = fs.readFileSync(
      path.join(__dirname, '../../export/exportPdf.js'),
      'utf8'
    );
    expect(src).toMatch(/require\(['"]crypto['"]\)/);
    expect(src).not.toMatch(/Math\.random\s*\(/);
  });

  test('exportCbz blocks symlinked output parent dir and avoids Math.random', async () => {
    const root = makeTempDir('m105-cbz-');
    tempRoots.push(root);
    const baseSaveDir = path.join(root, 'library');
    const chDir = path.join(baseSaveDir, 'Manga', 'Ch1');
    const realOut = path.join(root, 'real-out');
    const linkOut = path.join(root, 'link-out');
    fs.mkdirSync(realOut, { recursive: true });
    fs.symlinkSync(realOut, linkOut, 'dir');

    await createSamplePng(path.join(chDir, '01.png'));

    await expect(
      exportChaptersToCbz({
        mode: 'singleVolume',
        baseSaveDir,
        mangaTitle: 'Manga',
        chapters: [{ title: 'Ch1', folderBasename: 'Ch1' }],
        outputFile: path.join(linkOut, 'out.cbz'),
      })
    ).rejects.toThrow(/symlink/i);

    const src = fs.readFileSync(
      path.join(__dirname, '../../export/exportCbz.js'),
      'utf8'
    );
    expect(src).toMatch(/require\(['"]crypto['"]\)/);
    expect(src).not.toMatch(/Math\.random\s*\(/);
  });

  test('exportEpub blocks symlinked output parent dir and avoids Math.random', async () => {
    const root = makeTempDir('m105-epub-');
    tempRoots.push(root);
    const srcDir = path.join(root, 'src');
    const realOut = path.join(root, 'real-out');
    const linkOut = path.join(root, 'link-out');
    fs.mkdirSync(realOut, { recursive: true });
    fs.symlinkSync(realOut, linkOut, 'dir');

    const img = path.join(srcDir, '01.png');
    await createSamplePng(img);

    await expect(
      writeFixedLayoutEpub({
        images: [{ path: img, title: 'P1' }],
        outputPath: path.join(linkOut, 'out.epub'),
        metadata: { title: 'Manga' },
      })
    ).rejects.toThrow(/symlink/i);

    const src = fs.readFileSync(
      path.join(__dirname, '../../export/exportEpub.js'),
      'utf8'
    );
    expect(src).not.toMatch(/Math\.random\s*\(/);
  });

  test('duplicateImageScanner allows ..-prefixed filenames inside allowed roots', () => {
    const root = path.join(os.tmpdir(), 'm105-dup-root');
    const dotFile = path.join(root, '..cover.jpg');
    const escapedFile = path.join(os.tmpdir(), 'outside.jpg');

    expect(isPathUnderAllowedRoots(dotFile, [root])).toBe(true);
    expect(isPathUnderAllowedRoots(escapedFile, [root])).toBe(false);
  });
});
