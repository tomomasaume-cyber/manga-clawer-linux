'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');

const {
  buildOutputPath,
  scanImageFolder,
  encodeImageToFormat,
  convertFolderImages,
} = require('../../export/image/convertFolderImages');
const {
  resolveTargetDir,
  scanForCrop,
  previewCrop,
  cropBatch,
} = require('../../export/image/cropImage');
const {
  detectSkewAngle,
  previewDeskew,
  deskewSingleImage,
  scanForDeskew,
  deskewBatch,
} = require('../../export/image/deskewImage');
const {
  storeBlobFromDataUrl,
  resolveBlobRef,
  serializePagesBlobs,
  hydratePagesBlobs,
} = require('../../translate/session/blobStore');
const {
  FILENAME: BULK_FILENAME,
  readAll,
  writeAll,
  saveSession,
} = require('../../download/bulkScanSessionStore');

describe('Mission 88 — Image Tools & Session/Storage Hardening', () => {
  let validPngBuf;
  let validPngBase64;
  let validPngDataUrl;
  let tmpDirs = [];

  function makeTmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  beforeAll(async () => {
    validPngBuf = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 20, g: 40, b: 60 } },
    })
      .png()
      .toBuffer();
    validPngBase64 = validPngBuf.toString('base64');
    validPngDataUrl = `data:image/png;base64,${validPngBase64}`;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tmpDirs = [];
  });

  describe('convertFolderImages hardening', () => {
    test('buildOutputPath blocks path escape outside sourceDir and rejects control chars', () => {
      const root = makeTmpDir('m88-cfi-');
      const srcDir = path.join(root, 'src');
      const outDir = path.join(root, 'out');
      const escapedFile = path.join(root, 'outside.jpg');

      expect(() =>
        buildOutputPath({
          sourceDir: srcDir,
          absolutePath: escapedFile,
          sameAsSource: false,
          outputDir: outDir,
          targetFormat: 'png',
        })
      ).toThrow();

      expect(() =>
        buildOutputPath({
          sourceDir: `${srcDir}\n`,
          absolutePath: path.join(srcDir, 'a.jpg'),
          sameAsSource: false,
          outputDir: outDir,
          targetFormat: 'png',
        })
      ).toThrow();
    });

    test('scanImageFolder rejects control-char/symlink sourceDir and skips symlinked images in folder and files mode', async () => {
      const root = makeTmpDir('m88-cfi-scan-');
      const srcDir = path.join(root, 'src');
      const outsideDir = makeTmpDir('m88-cfi-out-');
      fs.mkdirSync(srcDir, { recursive: true });

      const realImg = path.join(srcDir, 'real.png');
      const outsideImg = path.join(outsideDir, 'secret.png');
      fs.writeFileSync(realImg, validPngBuf);
      fs.writeFileSync(outsideImg, validPngBuf);

      const linkImg = path.join(srcDir, 'link.png');
      fs.symlinkSync(outsideImg, linkImg);

      const linkDir = path.join(root, 'dir-link');
      fs.symlinkSync(srcDir, linkDir);

      expect((await scanImageFolder({ sourceDir: `${srcDir}\n`, targetFormat: 'jpg' })).ok).toBe(false);
      expect((await scanImageFolder({ sourceDir: linkDir, targetFormat: 'jpg' })).ok).toBe(false);

      const folderRes = await scanImageFolder({ sourceDir: srcDir, targetFormat: 'jpg' });
      expect(folderRes.ok).toBe(true);
      expect(folderRes.images.map((i) => i.relativePath)).toEqual(['real.png']);

      const filesRes = await scanImageFolder({ sourceFiles: [realImg, linkImg], targetFormat: 'jpg' });
      expect(filesRes.ok).toBe(true);
      expect(filesRes.images.map((i) => i.relativePath)).toEqual(['real.png']);
    });

    test('encodeImageToFormat rejects control chars, symlink input, and symlink output target', async () => {
      const root = makeTmpDir('m88-cfi-enc-');
      const src = path.join(root, 'in.png');
      const out = path.join(root, 'out.jpg');
      const victim = path.join(root, 'victim.txt');
      const linkIn = path.join(root, 'in-link.png');
      const linkOut = path.join(root, 'out-link.jpg');

      fs.writeFileSync(src, validPngBuf);
      fs.writeFileSync(victim, 'untouched', 'utf8');
      fs.symlinkSync(src, linkIn);
      fs.symlinkSync(victim, linkOut);

      await expect(encodeImageToFormat(`${src}\0`, out, 'jpg')).rejects.toThrow();
      await expect(encodeImageToFormat(linkIn, out, 'jpg')).rejects.toThrow();
      await expect(encodeImageToFormat(src, linkOut, 'jpg')).rejects.toThrow();
      expect(fs.readFileSync(victim, 'utf8')).toBe('untouched');
    });

    test('convertFolderImages rejects control-char or symlink outputDir', async () => {
      const root = makeTmpDir('m88-cfi-batch-');
      const srcDir = path.join(root, 'src');
      const realOut = path.join(root, 'real-out');
      const linkOut = path.join(root, 'link-out');
      fs.mkdirSync(srcDir, { recursive: true });
      fs.mkdirSync(realOut, { recursive: true });
      fs.writeFileSync(path.join(srcDir, '01.png'), validPngBuf);
      fs.symlinkSync(realOut, linkOut);

      const ctrlRes = await convertFolderImages({
        sourceDir: srcDir,
        sameAsSource: false,
        outputDir: `${realOut}\n`,
        targetFormat: 'jpg',
      });
      expect(ctrlRes.ok).toBe(false);

      const symRes = await convertFolderImages({
        sourceDir: srcDir,
        sameAsSource: false,
        outputDir: linkOut,
        targetFormat: 'jpg',
      });
      expect(symRes.ok).toBe(false);
    });
  });

  describe('cropImage hardening', () => {
    test('resolveTargetDir blocks path escape outside sourceDir and rejects control chars', () => {
      const root = makeTmpDir('m88-crop-rel-');
      const srcDir = path.join(root, 'src');
      const outDir = path.join(root, 'out');
      const escaped = path.join(root, 'escape.png');

      expect(() =>
        resolveTargetDir({
          sourceDir: srcDir,
          absolutePath: escaped,
          inPlace: false,
          outputDir: outDir,
          isFilesMode: false,
        })
      ).toThrow();

      expect(() =>
        resolveTargetDir({
          sourceDir: srcDir,
          absolutePath: path.join(srcDir, '01.png'),
          inPlace: false,
          outputDir: `${outDir}\r\n`,
          isFilesMode: false,
        })
      ).toThrow();
    });

    test('scanForCrop rejects control-char/symlink sourceDir and skips symlinked images', async () => {
      const root = makeTmpDir('m88-crop-scan-');
      const srcDir = path.join(root, 'src');
      const outside = makeTmpDir('m88-crop-outside-');
      fs.mkdirSync(srcDir, { recursive: true });

      const realImg = path.join(srcDir, 'real.png');
      const outsideImg = path.join(outside, 'secret.png');
      const linkImg = path.join(srcDir, 'link.png');
      const linkDir = path.join(root, 'src-link');

      fs.writeFileSync(realImg, validPngBuf);
      fs.writeFileSync(outsideImg, validPngBuf);
      fs.symlinkSync(outsideImg, linkImg);
      fs.symlinkSync(srcDir, linkDir);

      expect((await scanForCrop({ sourceDir: `${srcDir}\n`, cropMode: 'margin' })).ok).toBe(false);
      expect((await scanForCrop({ sourceDir: linkDir, cropMode: 'margin' })).ok).toBe(false);

      const folderScan = await scanForCrop({ sourceDir: srcDir, cropMode: 'margin' });
      expect(folderScan.ok).toBe(true);
      expect(folderScan.images.map((i) => i.relativePath)).toEqual(['real.png']);

      const filesScan = await scanForCrop({ sourceFiles: [realImg, linkImg], cropMode: 'margin' });
      expect(filesScan.ok).toBe(true);
      expect(filesScan.images.map((i) => path.basename(i.absolutePath))).toEqual(['real.png']);
    });

    test('previewCrop rejects control chars and symlink imagePath', async () => {
      const root = makeTmpDir('m88-crop-prev-');
      const realImg = path.join(root, 'real.png');
      const linkImg = path.join(root, 'link.png');
      fs.writeFileSync(realImg, validPngBuf);
      fs.symlinkSync(realImg, linkImg);

      await expect(previewCrop(`${realImg}\n`, { left: 0, top: 0, width: 8, height: 8 })).rejects.toThrow();
      await expect(previewCrop(linkImg, { left: 0, top: 0, width: 8, height: 8 })).rejects.toThrow();
    });

    test('cropBatch rejects control-char/symlink outputDir and refuses overwriting symlink destination', async () => {
      const root = makeTmpDir('m88-crop-batch-');
      const srcDir = path.join(root, 'src');
      const outDir = path.join(root, 'out');
      const realOutTarget = path.join(root, 'real-out-dir');
      const linkOutDir = path.join(root, 'link-out-dir');
      const victim = path.join(root, 'victim.txt');

      fs.mkdirSync(srcDir, { recursive: true });
      fs.mkdirSync(outDir, { recursive: true });
      fs.mkdirSync(realOutTarget, { recursive: true });
      fs.writeFileSync(path.join(srcDir, 'page.png'), validPngBuf);
      fs.writeFileSync(victim, 'keep-safe', 'utf8');
      fs.symlinkSync(realOutTarget, linkOutDir);
      fs.symlinkSync(victim, path.join(outDir, 'page.png'));

      const ctrlRes = await cropBatch({
        sourceDir: srcDir,
        outputDir: `${outDir}\n`,
        inPlace: false,
      });
      expect(ctrlRes.ok).toBe(false);

      const symDirRes = await cropBatch({
        sourceDir: srcDir,
        outputDir: linkOutDir,
        inPlace: false,
      });
      expect(symDirRes.ok).toBe(false);

      const symDestRes = await cropBatch({
        sourceDir: srcDir,
        outputDir: outDir,
        inPlace: false,
        cropSettings: { cropMode: 'margin', margins: { top: 2, bottom: 2, left: 2, right: 2 } },
      });
      expect(symDestRes.ok).toBe(false);
      expect(symDestRes.failed).toBe(1);
      expect(fs.readFileSync(victim, 'utf8')).toBe('keep-safe');
    });
  });

  describe('deskewImage hardening', () => {
    test('detectSkewAngle and previewDeskew reject control chars, non-strings, and symlink files', async () => {
      const root = makeTmpDir('m88-deskew-single-');
      const realImg = path.join(root, 'real.png');
      const linkImg = path.join(root, 'link.png');
      fs.writeFileSync(realImg, validPngBuf);
      fs.symlinkSync(realImg, linkImg);

      const readSpy = jest.spyOn(fs.promises, 'readFile');
      expect(await detectSkewAngle(`${realImg}\n`)).toEqual({ angle: 0, confidence: 0 });
      expect(await detectSkewAngle(linkImg)).toEqual({ angle: 0, confidence: 0 });
      expect(readSpy).not.toHaveBeenCalled();

      expect((await previewDeskew(null, 2)).ok).toBe(false);
      expect((await previewDeskew(`${realImg}\n`, 2)).ok).toBe(false);
      expect((await previewDeskew(linkImg, 2)).ok).toBe(false);
      expect(readSpy).not.toHaveBeenCalled();
    });

    test('deskewSingleImage rejects control chars, symlink input, and refuses overwriting symlink output', async () => {
      const root = makeTmpDir('m88-deskew-io-');
      const src = path.join(root, 'in.png');
      const out = path.join(root, 'out.png');
      const linkIn = path.join(root, 'link-in.png');
      const linkOut = path.join(root, 'link-out.png');
      const victim = path.join(root, 'victim.txt');

      fs.writeFileSync(src, validPngBuf);
      fs.writeFileSync(victim, 'do-not-clobber', 'utf8');
      fs.symlinkSync(src, linkIn);
      fs.symlinkSync(victim, linkOut);

      await expect(deskewSingleImage(`${src}\n`, out, { angle: 2 })).rejects.toThrow();
      await expect(deskewSingleImage(linkIn, out, { angle: 2 })).rejects.toThrow();
      await expect(deskewSingleImage(src, linkOut, { angle: 2 })).rejects.toThrow();
      expect(fs.readFileSync(victim, 'utf8')).toBe('do-not-clobber');
    });

    test('scanForDeskew and deskewBatch reject control-char/symlink dirs, skip symlinks, and protect symlink dests', async () => {
      const root = makeTmpDir('m88-deskew-batch-');
      const srcDir = path.join(root, 'src');
      const outDir = path.join(root, 'out');
      const outsideDir = makeTmpDir('m88-deskew-outside-');
      const realOut = path.join(root, 'real-out');
      const linkOutDir = path.join(root, 'link-out-dir');
      const linkSrcDir = path.join(root, 'link-src-dir');
      const victim = path.join(root, 'victim.txt');

      fs.mkdirSync(srcDir, { recursive: true });
      fs.mkdirSync(outDir, { recursive: true });
      fs.mkdirSync(realOut, { recursive: true });

      const realImg = path.join(srcDir, 'page.png');
      const outsideImg = path.join(outsideDir, 'outside.png');
      const linkImg = path.join(srcDir, 'link.png');

      fs.writeFileSync(realImg, validPngBuf);
      fs.writeFileSync(outsideImg, validPngBuf);
      fs.writeFileSync(victim, 'intact', 'utf8');
      fs.symlinkSync(outsideImg, linkImg);
      fs.symlinkSync(srcDir, linkSrcDir);
      fs.symlinkSync(realOut, linkOutDir);
      fs.symlinkSync(victim, path.join(outDir, 'page.png'));

      expect((await scanForDeskew({ sourceDir: `${srcDir}\n`, autoDetect: false })).ok).toBe(false);
      expect((await scanForDeskew({ sourceDir: linkSrcDir, autoDetect: false })).ok).toBe(false);

      const folderScan = await scanForDeskew({ sourceDir: srcDir, autoDetect: false });
      expect(folderScan.ok).toBe(true);
      expect(folderScan.images.map((i) => i.relativePath)).toEqual(['page.png']);

      const filesScan = await scanForDeskew({ sourceFiles: [realImg, linkImg], autoDetect: false });
      expect(filesScan.ok).toBe(true);
      expect(filesScan.images.map((i) => i.relativePath)).toEqual(['page.png']);

      expect((await deskewBatch({ sourceDir: srcDir, outputDir: `${outDir}\n` })).ok).toBe(false);
      expect((await deskewBatch({ sourceDir: srcDir, outputDir: linkOutDir })).ok).toBe(false);

      const batchRes = await deskewBatch({
        sourceDir: srcDir,
        outputDir: outDir,
        cropMode: 'none',
        customAngles: { [realImg]: 2.0 },
      });
      expect(batchRes.failed).toBe(1);
      expect(fs.readFileSync(victim, 'utf8')).toBe('intact');
    });
  });

  describe('blobStore hardening', () => {
    test('storeBlobFromDataUrl rejects control chars, symlink blobsDir, symlink target files, and oversized payloads', () => {
      const root = makeTmpDir('m88-blob-store-');
      const realBlobsDir = path.join(root, 'blobs');
      const linkBlobsDir = path.join(root, 'blobs-link');
      const victim = path.join(root, 'victim.txt');
      fs.mkdirSync(realBlobsDir, { recursive: true });
      fs.writeFileSync(victim, 'keep-me', 'utf8');
      fs.symlinkSync(realBlobsDir, linkBlobsDir);

      expect(storeBlobFromDataUrl(validPngDataUrl, `${realBlobsDir}\n`)).toBeNull();
      expect(storeBlobFromDataUrl(validPngDataUrl, linkBlobsDir)).toBeNull();

      // Oversized payload > 50 MiB decoded (70M chars base64)
      const hugeDataUrl = `data:image/png;base64,${'A'.repeat(70 * 1024 * 1024)}`;
      expect(storeBlobFromDataUrl(hugeDataUrl, realBlobsDir)).toBeNull();
      expect(fs.readdirSync(realBlobsDir)).toEqual([]);

      // Pre-planted symlink .bin file for valid payload hash
      const crypto = require('crypto');
      const expectedHash = crypto.createHash('sha256').update(validPngBase64).digest('hex');
      const binLink = path.join(realBlobsDir, `${expectedHash}.bin`);
      fs.symlinkSync(victim, binLink);
      expect(storeBlobFromDataUrl(validPngDataUrl, realBlobsDir)).toBeNull();
      expect(fs.readFileSync(victim, 'utf8')).toBe('keep-me');
    });

    test('resolveBlobRef rejects control chars, symlink blobsDir, and oversized .bin or .meta files', () => {
      const root = makeTmpDir('m88-blob-res-');
      const realBlobsDir = path.join(root, 'blobs');
      const linkBlobsDir = path.join(root, 'blobs-link');
      fs.mkdirSync(realBlobsDir, { recursive: true });
      fs.symlinkSync(realBlobsDir, linkBlobsDir);

      const ref = storeBlobFromDataUrl(validPngDataUrl, realBlobsDir);
      expect(ref).toMatch(/^blob:\/\/[a-f0-9]{64}$/);
      const hash = ref.slice('blob://'.length);

      expect(resolveBlobRef(ref, `${realBlobsDir}\n`)).toBeNull();
      expect(resolveBlobRef(ref, linkBlobsDir)).toBeNull();

      // Oversized .meta (> 64 KiB) declaring image/webp must be ignored -> default image/png
      const metaPath = path.join(realBlobsDir, `${hash}.meta`);
      const bigMeta = JSON.stringify({ mime: 'image/webp', pad: 'x'.repeat(70 * 1024) });
      fs.writeFileSync(metaPath, bigMeta, 'utf8');
      const resolvedWithBigMeta = resolveBlobRef(ref, realBlobsDir);
      expect(resolvedWithBigMeta).toMatch(/^data:image\/png;base64,/);

      // Oversized .bin (> 50 MiB) using sparse truncate must be rejected cleanly
      const binPath = path.join(realBlobsDir, `${hash}.bin`);
      fs.truncateSync(binPath, 51 * 1024 * 1024);
      expect(resolveBlobRef(ref, realBlobsDir)).toBeNull();
    });

    test('serializePagesBlobs neutralizes unsafe active data URLs and tolerates null/non-object entries', () => {
      const blobsDir = makeTmpDir('m88-blob-ser-');
      const pages = [
        null,
        {
          id: 'p1',
          cleanDataUrl: 'data:image/svg+xml;base64,PHN2Zy8+',
          dataUrl: validPngDataUrl,
          layers: [
            null,
            {
              id: 'l1',
              originalDataUrl: 'data:text/html;base64,PGgxPkZhaWw8L2gxPg==',
            },
          ],
        },
      ];

      const serialized = serializePagesBlobs(pages, blobsDir);
      expect(serialized[0]).toBeNull();
      expect(serialized[1].cleanDataUrl).toBeNull();
      expect(serialized[1].dataUrl).toMatch(/^blob:\/\/[a-f0-9]{64}$/);
      expect(serialized[1].layers[0]).toBeNull();
      expect(serialized[1].layers[1].originalDataUrl).toBeNull();

      const hydrated = hydratePagesBlobs([null, { id: 'p2', layers: [null] }], blobsDir);
      expect(hydrated).toEqual([null, { id: 'p2', layers: [null] }]);
    });
  });

  describe('bulkScanSessionStore hardening', () => {
    test('readAll rejects control chars, symlink userDataPath/file, oversized store, and strips polluted keys', () => {
      const root = makeTmpDir('m88-bulk-read-');
      const realDir = path.join(root, 'real');
      const linkDir = path.join(root, 'link');
      const outside = makeTmpDir('m88-bulk-outside-');
      fs.mkdirSync(realDir, { recursive: true });
      fs.symlinkSync(realDir, linkDir);

      // Control chars and symlink directory
      expect(readAll(`${realDir}\n`)).toEqual({});
      expect(readAll(linkDir)).toEqual({});

      // Prototype-polluted JSON payload + safe key
      const storeFile = path.join(realDir, BULK_FILENAME);
      fs.writeFileSync(
        storeFile,
        '{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"comic":{"items":[{"id":1}]}}',
        'utf8'
      );
      const loaded = readAll(realDir);
      expect(loaded).toEqual({ comic: { items: [{ id: 1 }] } });
      expect(Object.prototype.hasOwnProperty.call(loaded, '__proto__')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(loaded, 'constructor')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(loaded, 'prototype')).toBe(false);
      expect(({}).polluted).toBeUndefined();

      // Oversized store file (> 10 MiB sparse)
      fs.truncateSync(storeFile, 11 * 1024 * 1024);
      expect(readAll(realDir)).toEqual({});

      // Symlinked bulk-scan-sessions.json
      fs.unlinkSync(storeFile);
      const outsideJson = path.join(outside, 'secret.json');
      fs.writeFileSync(outsideJson, '{"secret":{"items":[1]}}', 'utf8');
      fs.symlinkSync(outsideJson, storeFile);
      expect(readAll(realDir)).toEqual({});
    });

    test('writeAll and saveSession reject control chars, symlink dir/file, long siteId, and Object.prototype key collisions', () => {
      const root = makeTmpDir('m88-bulk-write-');
      const realDir = path.join(root, 'real');
      const linkDir = path.join(root, 'link');
      const victim = path.join(root, 'victim.txt');

      fs.mkdirSync(realDir, { recursive: true });
      fs.writeFileSync(victim, 'preserve-me', 'utf8');
      fs.symlinkSync(realDir, linkDir);

      expect(writeAll(`${realDir}\n`, { a: {} })).toBe(false);
      expect(writeAll(linkDir, { a: {} })).toBe(false);

      // Symlinked target file must not be overwritten
      const storeFile = path.join(realDir, BULK_FILENAME);
      fs.symlinkSync(victim, storeFile);
      expect(writeAll(realDir, { a: { items: [1] } })).toBe(false);
      expect(fs.readFileSync(victim, 'utf8')).toBe('preserve-me');
      fs.unlinkSync(storeFile);

      // saveSession checks
      expect(saveSession(`${realDir}\n`, 'site1', { items: [1] }).ok).toBe(false);
      expect(saveSession(realDir, 'site\n1', { items: [1] }).ok).toBe(false);
      expect(saveSession(realDir, 'a'.repeat(129), { items: [1] }).ok).toBe(false);

      // toString should not throw on all[id]?.items when using hasOwnProperty
      const toStrRes = saveSession(realDir, 'toString', { items: [{ mangaUrl: 'u', title: 't' }] });
      expect(toStrRes.ok).toBe(true);
    });
  });
});
