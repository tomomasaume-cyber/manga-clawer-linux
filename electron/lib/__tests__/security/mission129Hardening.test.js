'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const archiver = require('archiver');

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

function createCbz(cbzPath, entries = { '01.png': TINY_PNG }) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(cbzPath);
    const archive = archiver('zip');
    out.on('close', resolve);
    out.on('error', reject);
    archive.on('error', reject);
    archive.pipe(out);
    for (const [name, content] of Object.entries(entries)) {
      archive.append(content, { name });
    }
    archive.finalize();
  });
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

describe('Mission 129 Hardening', () => {
  test('export/image/convertFolderImages rejects nested symlinked input and output ancestors', async () => {
    const root = makeTempDir('m129-cfi-root-');
    const outside = makeTempDir('m129-cfi-out-');
    const outsideSrc = path.join(outside, 'src');
    fs.mkdirSync(outsideSrc, { recursive: true });
    fs.writeFileSync(path.join(outsideSrc, '01.png'), TINY_PNG);

    const realSrc = path.join(root, 'src');
    fs.mkdirSync(realSrc, { recursive: true });
    const realImg = path.join(realSrc, '01.png');
    fs.writeFileSync(realImg, TINY_PNG);

    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const { convertFolderImages, encodeImageToFormat } = require('../../export/image/convertFolderImages');
    await expect(
      encodeImageToFormat(realImg, path.join(symParent, 'nested-out', '01.png'), 'original'),
    ).rejects.toThrow(/symlink/i);
    expect(fs.existsSync(path.join(outside, 'nested-out'))).toBe(false);

    const outRes = await convertFolderImages({
      sourceDir: realSrc,
      outputDir: path.join(symParent, 'nested-batch', 'out'),
      targetFormat: 'png',
    });
    expect(outRes.ok).toBe(false);
    expect(fs.existsSync(path.join(outside, 'nested-batch'))).toBe(false);
  });

  test('export/image/duplicateImageScanner blocks symlinked ancestors and verifies buckets with lstatSync', async () => {
    const root = makeTempDir('m129-dup-root-');
    const outside = makeTempDir('m129-dup-out-');
    const secretSub = path.join(outside, 'nested', 'chap1');
    fs.mkdirSync(secretSub, { recursive: true });
    const secretFile = path.join(secretSub, '01.png');
    fs.writeFileSync(secretFile, TINY_PNG);

    const realBucket = path.join(root, 'manga');
    fs.mkdirSync(realBucket, { recursive: true });
    fs.symlinkSync(secretSub, path.join(realBucket, 'sym-chap'));

    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const {
      expandScanBuckets,
      listImportedImages,
      deleteFilesUnderRoots,
    } = require('../../export/image/duplicateImageScanner');

    expect(expandScanBuckets(path.join(symParent, 'nested', 'chap1'))).toEqual([]);

    const realReaddirSync = fs.readdirSync.bind(fs);
    jest.spyOn(fs, 'readdirSync').mockImplementation((target, opts) => {
      if (path.resolve(String(target)) === path.resolve(realBucket) && opts && opts.withFileTypes) {
        return [{ name: 'sym-chap', isFile: () => false, isDirectory: () => true, isSymbolicLink: () => false }];
      }
      return realReaddirSync(target, opts);
    });
    expect(expandScanBuckets(realBucket)).toEqual([]);

    const listRes = await listImportedImages({ folders: [path.join(symParent, 'nested', 'chap1')] });
    expect(listRes.files).toEqual([]);

    const delRes = await deleteFilesUnderRoots(
      [path.join(symParent, 'nested', 'chap1', '01.png')],
      [path.join(symParent, 'nested')],
    );
    expect(delRes.deleted).toEqual([]);
    expect(fs.existsSync(secretFile)).toBe(true);
  });

  test('export/combineCbz rejects nested symlinked outputDir and inputFile ancestors', async () => {
    const root = makeTempDir('m129-cmb-root-');
    const outside = makeTempDir('m129-cmb-out-');
    const outsideCbzDir = path.join(outside, 'in');
    fs.mkdirSync(outsideCbzDir, { recursive: true });

    const cbz1 = path.join(root, 'c1.cbz');
    const cbz2 = path.join(root, 'c2.cbz');
    await createCbz(cbz1, { '01.png': TINY_PNG });
    await createCbz(cbz2, { '02.png': TINY_PNG });
    fs.copyFileSync(cbz1, path.join(outsideCbzDir, 'out.cbz'));

    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const { combineCbz } = require('../../export/combineCbz');
    const outRes = await combineCbz({
      inputFiles: [cbz1, cbz2],
      outputDir: path.join(symParent, 'nested-out', 'combined'),
    });
    expect(outRes.ok).toBe(false);
    expect(fs.existsSync(path.join(outside, 'nested-out'))).toBe(false);

    const inRes = await combineCbz({
      inputFiles: [path.join(symParent, 'in', 'out.cbz')],
      outputDir: path.join(root, 'safe-out'),
    });
    expect(inRes.ok).toBe(false);
  });

  test('export/splitCbz rejects nested symlinked outputDir and inputFile ancestors', async () => {
    const root = makeTempDir('m129-spt-root-');
    const outside = makeTempDir('m129-spt-out-');
    const outsideCbzDir = path.join(outside, 'in');
    fs.mkdirSync(outsideCbzDir, { recursive: true });

    const cbz1 = path.join(root, 'book.cbz');
    await createCbz(cbz1, { '01.png': TINY_PNG });
    fs.copyFileSync(cbz1, path.join(outsideCbzDir, 'book.cbz'));

    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const { splitCbz } = require('../../export/splitCbz');
    const outRes = await splitCbz({
      inputFile: cbz1,
      outputDir: path.join(symParent, 'nested-out', 'split'),
      maxBytes: 1024 * 1024,
    });
    expect(outRes.ok).toBe(false);
    expect(fs.existsSync(path.join(outside, 'nested-out'))).toBe(false);

    const inRes = await splitCbz({
      inputFile: path.join(symParent, 'in', 'book.cbz'),
      outputDir: path.join(root, 'safe-out'),
      maxBytes: 1024 * 1024,
    });
    expect(inRes.ok).toBe(false);
  });

  test('export/exportEpub blocks nested symlinked outputPath, outputDir, and image ancestors', async () => {
    const root = makeTempDir('m129-ep-root-');
    const outside = makeTempDir('m129-ep-out-');
    const outsideImgDir = path.join(outside, 'imgs');
    fs.mkdirSync(outsideImgDir, { recursive: true });
    fs.writeFileSync(path.join(outsideImgDir, '01.png'), TINY_PNG);

    const chDir = path.join(root, 'ch1');
    fs.mkdirSync(chDir, { recursive: true });
    const validImg = path.join(chDir, '01.png');
    fs.writeFileSync(validImg, TINY_PNG);

    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const { writeFixedLayoutEpub, exportChaptersToEpub } = require('../../export/exportEpub');
    await expect(
      writeFixedLayoutEpub({
        images: [{ path: validImg }],
        outputPath: path.join(symParent, 'nested-out', 'book.epub'),
      }),
    ).rejects.toThrow(/symlink/i);
    expect(fs.existsSync(path.join(outside, 'nested-out'))).toBe(false);

    await expect(
      writeFixedLayoutEpub({
        images: [{ path: path.join(symParent, 'imgs', '01.png') }],
        outputPath: path.join(root, 'ok.epub'),
      }),
    ).rejects.toThrow(/symlink/i);

    await expect(
      exportChaptersToEpub({
        mode: 'sizeSplit',
        mangaTitle: 'M',
        chapters: [{ title: 'C1', folderBasename: 'ch1' }],
        absoluteMangaDir: root,
        outputDir: path.join(symParent, 'nested-split', 'out'),
        maxBytes: 1024 * 1024,
      }),
    ).rejects.toThrow(/symlink/i);
    expect(fs.existsSync(path.join(outside, 'nested-split'))).toBe(false);
  });
});
