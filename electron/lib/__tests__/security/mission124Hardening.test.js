'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { borderedPagePng } = require('../export/pipeline/fixtures');

describe('Mission 124 Hardening', () => {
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

  test('pipeline/scanImages rejects symlinked intermediate subdirs and symlinked ancestors on sourceFiles', async () => {
    const root = makeTempDir('m124-scan-root-');
    const outside = makeTempDir('m124-scan-out-');
    const nestedOut = path.join(outside, 'nested');
    fs.mkdirSync(nestedOut, { recursive: true });
    const pngBuf = await borderedPagePng({ width: 120, height: 160 });
    const legit = path.join(root, 'legit.png');
    const escaped = path.join(nestedOut, 'escaped.png');
    fs.writeFileSync(legit, pngBuf);
    fs.writeFileSync(escaped, pngBuf);
    const symSub = path.join(root, 'sym-sub');
    fs.symlinkSync(outside, symSub);

    await jest.isolateModulesAsync(async () => {
      const symCandidate = path.join(symSub, 'nested', 'escaped.png');
      jest.doMock('fast-glob', () => jest.fn(async () => [legit, symCandidate]));
      const { scanPipelineImages } = require('../../export/image/pipeline/scanImages');

      const dirRes = await scanPipelineImages({ sourceDir: root });
      expect(dirRes.ok).toBe(true);
      expect(dirRes.images.map((i) => path.basename(i.absolutePath))).toEqual(['legit.png']);

      const filesRes = await scanPipelineImages({ sourceFiles: [legit, symCandidate] });
      expect(filesRes.ok).toBe(true);
      expect(filesRes.images.filter((i) => !i.error).map((i) => path.basename(i.absolutePath))).toEqual(['legit.png']);
    });
  });

  test('pipeline/analyzePipeline blocks nested symlinked ancestors and ignores inherited prototype overrides', async () => {
    const root = makeTempDir('m124-an-root-');
    const outside = makeTempDir('m124-an-out-');
    const nestedOut = path.join(outside, 'nested');
    fs.mkdirSync(nestedOut, { recursive: true });
    const pngBuf = await borderedPagePng({ width: 400, height: 600 });
    const legit = path.join(root, 'legit.png');
    const secret = path.join(nestedOut, 'secret.png');
    fs.writeFileSync(legit, pngBuf);
    fs.writeFileSync(secret, pngBuf);
    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const { analyzePipeline } = require('../../export/image/pipeline/analyzePipeline');
    const protoOverrides = Object.create({ [legit]: { c: { enabled: false } } });
    const res = await analyzePipeline({
      files: [
        { absolutePath: legit, relativePath: 'legit.png' },
        { absolutePath: path.join(symParent, 'nested', 'secret.png'), relativePath: 'secret.png' },
      ],
      actions: [{ id: 'c', type: 'crop' }],
      overrides: protoOverrides,
    });
    expect(res.ok).toBe(true);
    expect(res.results[0].ok).toBe(true);
    expect(res.results[0].badges.hasBorder).toBe(true);
    expect(res.results[1].ok).toBe(false);
  });

  test('pipeline/previewPipeline rejects trailing control chars before trim and symlinked parent paths', async () => {
    const root = makeTempDir('m124-prev-root-');
    const outside = makeTempDir('m124-prev-out-');
    const nestedOut = path.join(outside, 'nested');
    fs.mkdirSync(nestedOut, { recursive: true });
    const pngBuf = await borderedPagePng({ width: 200, height: 300 });
    const legit = path.join(root, 'legit.png');
    const secret = path.join(nestedOut, 'secret.png');
    fs.writeFileSync(legit, pngBuf);
    fs.writeFileSync(secret, pngBuf);
    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const { previewPipeline } = require('../../export/image/pipeline/previewPipeline');
    await expect(previewPipeline({ filePath: `${legit}\n`, actions: [] })).rejects.toThrow();
    await expect(previewPipeline({ filePath: path.join(symParent, 'nested', 'secret.png'), actions: [] })).rejects.toThrow();
  });

  test('pipeline/runPipeline blocks symlinked outputDir ancestors and writeAtomic blocks symlinked parents', async () => {
    const root = makeTempDir('m124-run-root-');
    const outside = makeTempDir('m124-run-out-');
    const nestedOut = path.join(outside, 'nested');
    fs.mkdirSync(nestedOut, { recursive: true });
    const pngBuf = await borderedPagePng({ width: 200, height: 300 });
    const legit = path.join(root, 'legit.png');
    fs.writeFileSync(legit, pngBuf);
    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const { runPipeline, writeAtomic } = require('../../export/image/pipeline/runPipeline');
    const runRes = await runPipeline({
      files: [{ absolutePath: legit, relativePath: 'legit.png' }],
      actions: [],
      output: { format: 'webp', inPlace: false, outputDir: path.join(symParent, 'nested') },
    });
    expect(runRes.ok).toBe(false);
    expect(fs.existsSync(path.join(nestedOut, 'legit.webp'))).toBe(false);

    await expect(
      writeAtomic(path.join(symParent, 'nested', 'evil.png'), Buffer.from('x')),
    ).rejects.toThrow(/symlink/i);
    expect(fs.existsSync(path.join(nestedOut, 'evil.png'))).toBe(false);
  });

  test('ipc/gdrive blocks symlinked ancestors in importCatalog/deleteReadCacheFile and writes imported covers atomically', async () => {
    const userDataRoot = makeTempDir('m124-gd-data-');
    const outside = makeTempDir('m124-gd-out-');
    const nestedOut = path.join(outside, 'nested');
    fs.mkdirSync(nestedOut, { recursive: true });
    const outsidePack = path.join(nestedOut, 'catalog.mangadrive');
    const outsideCache = path.join(nestedOut, 'vol.cbz');
    fs.writeFileSync(outsidePack, 'zip');
    fs.writeFileSync(outsideCache, 'cbz');
    const symParent = path.join(userDataRoot, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    await jest.isolateModulesAsync(async () => {
      const handlers = new Map();
      const mockImportPack = jest.fn(async () => ({
        manifest: { catalogId: 'cat_1' },
        index: {},
        metadata: {},
        covers: { s1: Buffer.from('JPG_BYTES') },
      }));
      const mockRemoveFile = jest.fn(() => ({ ok: true, removedPath: '' }));

      jest.doMock('electron', () => ({
        app: { getPath: jest.fn(() => userDataRoot), on: jest.fn() },
        ipcMain: {
          handle: jest.fn((ch, fn) => handlers.set(ch, fn)),
          removeHandler: jest.fn((ch) => handlers.delete(ch)),
        },
        dialog: {
          showOpenDialog: jest.fn(async () => ({
            canceled: false,
            filePaths: [path.join(symParent, 'nested', 'catalog.mangadrive')],
          })),
          showSaveDialog: jest.fn(async () => ({ canceled: true, filePath: '' })),
        },
        shell: { openExternal: jest.fn(), openPath: jest.fn(async () => '') },
        safeStorage: { isEncryptionAvailable: jest.fn(() => false) },
      }));
      jest.doMock('../../gdrive/gdriveCredentialStore', () => ({ createCredentialStore: jest.fn(() => ({})) }));
      jest.doMock('../../gdrive/gdriveAuth', () => ({
        GDriveAuth: jest.fn().mockImplementation(() => ({
          status: jest.fn(() => ({ connected: false, hasCredentials: false, email: null, clientId: null })),
        })),
      }));
      jest.doMock('../../gdrive/gdriveApi', () => ({ createDriveApi: jest.fn(() => ({})) }));
      jest.doMock('../../gdrive/gdriveIndexStore', () => ({ createIndexStore: jest.fn(() => ({})) }));
      jest.doMock('../../gdrive/gdriveSyncService', () => ({
        createSyncService: jest.fn(() => ({
          isRunning: jest.fn(() => false),
          flush: jest.fn(),
          importCatalog: jest.fn(() => ({ ok: true, needsConfirm: false })),
        })),
      }));
      jest.doMock('../../gdrive/gdriveReadCache', () => ({
        createReadCache: jest.fn(() => ({
          dir: userDataRoot,
          usage: jest.fn(() => ({ bytes: 0, files: 0 })),
          maxBytes: 1024,
          listEntries: jest.fn(() => []),
          clear: jest.fn(() => ({ removedPaths: [] })),
          removeFile: mockRemoveFile,
        })),
        isPathInsideDir: jest.fn(() => false),
      }));
      jest.doMock('../../gdrive/gdriveDownloadQueue', () => ({
        createDownloadQueue: jest.fn(() => ({})),
        safeFileName: jest.fn((v) => String(v || 'file')),
      }));
      jest.doMock('../../gdrive/gdriveCatalogPack', () => ({
        exportPack: jest.fn(async () => {}),
        importPack: mockImportPack,
        ID_RE: /^[A-Za-z0-9_-]{1,128}$/,
      }));
      jest.doMock('../../gdrive/gdriveCoverProtocol', () => ({ coverFilePathToUrl: jest.fn((_d, p) => p) }));
      jest.doMock('../../gdrive/gdriveMetadataService', () => ({ createMetadataService: jest.fn(() => ({})) }));

      const { registerGDriveIpc } = require('../../../ipc/gdrive');
      registerGDriveIpc({ getMainWindow: () => null });

      const impSymRes = await handlers.get('gdrive:importCatalog')({}, {});
      expect(impSymRes.ok).toBe(false);
      expect(mockImportPack).not.toHaveBeenCalled();

      const delSymRes = await handlers.get('gdrive:deleteReadCacheFile')(
        {},
        { filePath: path.join(symParent, 'nested', 'vol.cbz') },
      );
      expect(delSymRes.ok).toBe(false);
      expect(mockRemoveFile).not.toHaveBeenCalled();

      const realPack = path.join(userDataRoot, 'real.mangadrive');
      fs.writeFileSync(realPack, 'zip');
      const { dialog } = require('electron');
      dialog.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [realPack] });
      const renameSpy = jest.spyOn(fs, 'renameSync');
      const impOk = await handlers.get('gdrive:importCatalog')({}, {});
      expect(impOk.ok).toBe(true);
      expect(renameSpy).toHaveBeenCalled();
    });
  });
});
