'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

describe('Mission 125 Hardening', () => {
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

  test('tools/kindleGenManager rejects sourceFilePath and customToolsDir under symlinked ancestors', async () => {
    const root = makeTempDir('m125-kg-root-');
    const outside = makeTempDir('m125-kg-out-');
    const nestedOut = path.join(outside, 'nested');
    fs.mkdirSync(nestedOut, { recursive: true });
    const fakeBin = path.join(nestedOut, 'ebook-convert');
    const realBin = path.join(root, 'real-bin');
    fs.writeFileSync(fakeBin, '#!/bin/sh\necho ok\n', { mode: 0o755 });
    fs.writeFileSync(realBin, '#!/bin/sh\necho ok\n', { mode: 0o755 });
    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    await jest.isolateModulesAsync(async () => {
      jest.doMock('electron', () => ({ app: { getPath: jest.fn(() => root) } }));
      const { importKindleCompiler } = require('../../export/tools/kindleGenManager');

      const srcSymRes = await importKindleCompiler(path.join(symParent, 'nested', 'ebook-convert'), {
        customToolsDir: path.join(root, 'tools'),
      });
      expect(srcSymRes.ok).toBe(false);

      const dstSymRes = await importKindleCompiler(realBin, {
        customToolsDir: path.join(symParent, 'nested', 'tools'),
      });
      expect(dstSymRes.ok).toBe(false);
    });
  });

  test('kindle/prepareKindleFiles rejects symlinked ancestors and non-directory paths', async () => {
    const root = makeTempDir('m125-pk-root-');
    const outside = makeTempDir('m125-pk-out-');
    const nestedManga = path.join(outside, 'nested', 'manga');
    fs.mkdirSync(nestedManga, { recursive: true });
    const realManga = path.join(root, 'real-manga');
    fs.mkdirSync(realManga, { recursive: true });
    const regFile = path.join(root, 'not-a-dir.txt');
    fs.writeFileSync(regFile, 'txt');
    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const { prepareKindleFiles } = require('../../export/kindle/prepareKindleFiles');
    const mockPdf = jest.fn(async () => []);

    const symRes = await prepareKindleFiles(
      {
        absoluteMangaDir: path.join(symParent, 'nested', 'manga'),
        mangaTitle: 'T',
        chapters: [{ title: 'C1' }],
        outputDir: path.join(root, 'out'),
      },
      { exportChaptersToPdf: mockPdf },
    );
    expect(symRes.ok).toBe(false);

    const regRes = await prepareKindleFiles(
      {
        absoluteMangaDir: realManga,
        mangaTitle: 'T',
        chapters: [{ title: 'C1' }],
        outputDir: regFile,
      },
      { exportChaptersToPdf: mockPdf },
    );
    expect(regRes.ok).toBe(false);
    expect(mockPdf).not.toHaveBeenCalled();
  });

  test('export/mangaPackHelper blocks sourceDir and chapter paths under nested symlinked ancestors', async () => {
    const root = makeTempDir('m125-mp-root-');
    const outside = makeTempDir('m125-mp-out-');
    const nestedOut = path.join(outside, 'nested');
    fs.mkdirSync(nestedOut, { recursive: true });
    const outsideCbz = path.join(nestedOut, 'ch1.cbz');
    fs.writeFileSync(outsideCbz, 'cbz');
    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    await jest.isolateModulesAsync(async () => {
      const mockExtract = jest.fn(async () => ({ ok: true, images: [] }));
      jest.doMock('../../export/converter/extractors', () => ({
        extractImagesFromBook: mockExtract,
      }));
      const { prepareChaptersForPackaging } = require('../../export/mangaPackHelper');

      const resSrc = await prepareChaptersForPackaging({
        sourceDir: path.join(symParent, 'nested'),
        chapters: [{ title: 'Ch 1', folderBasename: 'ch1.cbz' }],
      });
      expect(resSrc.preparedChapters).toEqual([]);
      if (resSrc.tempRoot) fs.rmSync(resSrc.tempRoot, { recursive: true, force: true });

      const resCh = await prepareChaptersForPackaging({
        chapters: [{ title: 'Ch 1', path: path.join(symParent, 'nested', 'ch1.cbz') }],
      });
      expect(resCh.preparedChapters).toEqual([]);
      if (resCh.tempRoot) fs.rmSync(resCh.tempRoot, { recursive: true, force: true });
      expect(mockExtract).not.toHaveBeenCalled();
    });
  });

  test('translate/TranslateCache rejects symlinked ancestor cacheDir and writes temp files exclusively', async () => {
    const root = makeTempDir('m125-tc-root-');
    const outside = makeTempDir('m125-tc-out-');
    const nestedOut = path.join(outside, 'nested');
    fs.mkdirSync(nestedOut, { recursive: true });
    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    await jest.isolateModulesAsync(async () => {
      jest.doMock('electron', () => ({ app: { getPath: jest.fn(() => root) } }));
      const { TranslateCache } = require('../../translate/TranslateCache');

      expect(() => new TranslateCache(path.join(symParent, 'nested', 'cache'))).toThrow(/symlink/i);

      const safeDir = path.join(root, 'safe-cache');
      const cache = new TranslateCache(safeDir);
      const writeSpy = jest.spyOn(fs, 'writeFileSync');
      cache.setDetections(Buffer.from('img-data'), { detectionModel: 'm1' }, [{ bbox: [1, 2, 3, 4] }]);
      expect(writeSpy).toHaveBeenCalledWith(
        expect.stringContaining('.part-'),
        expect.any(String),
        expect.objectContaining({ flag: 'wx', mode: 0o600 }),
      );
    });
  });

  test('translate/ModelManager rejects modelDir and importModelFile paths under nested symlinked ancestors', async () => {
    const root = makeTempDir('m125-mm-root-');
    const outside = makeTempDir('m125-mm-out-');
    const nestedOut = path.join(outside, 'nested');
    fs.mkdirSync(nestedOut, { recursive: true });
    const fakeModel = path.join(nestedOut, 'detector.onnx');
    fs.writeFileSync(fakeModel, 'onnx-bytes');
    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    await jest.isolateModulesAsync(async () => {
      jest.doMock('electron', () => ({ app: { getPath: jest.fn(() => root) } }));
      const { ModelManager } = require('../../translate/ModelManager');

      expect(() => new ModelManager(path.join(symParent, 'nested', 'models'))).toThrow(/symlink/i);

      const safeManager = new ModelManager(path.join(root, 'models'));
      await expect(
        safeManager.importModelFile('comic-text-detector', path.join(symParent, 'nested', 'detector.onnx')),
      ).rejects.toThrow();
    });
  });
});
