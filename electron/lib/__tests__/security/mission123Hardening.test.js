'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

describe('Mission 123 Hardening', () => {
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

  test('library/listCbzInDirectory rejects CBZ paths inside symlinked intermediate directories', async () => {
    const root = makeTempDir('m123-cbz-root-');
    const outside = makeTempDir('m123-cbz-out-');
    const legit = path.join(root, 'legit.cbz');
    const escaped = path.join(outside, 'escaped.cbz');
    fs.writeFileSync(legit, 'cbz-ok');
    fs.writeFileSync(escaped, 'cbz-esc');
    const symSub = path.join(root, 'sym-sub');
    fs.symlinkSync(outside, symSub);

    await jest.isolateModulesAsync(async () => {
      jest.doMock('fast-glob', () => jest.fn(async () => [legit, path.join(symSub, 'escaped.cbz')]));
      const { listCbzInDirectory } = require('../../library/listCbzInDirectory');
      const res = await listCbzInDirectory(root);
      expect(res.ok).toBe(true);
      expect(res.files.map((f) => f.name)).toEqual(['legit.cbz']);
    });
  });

  test('library/filterExistingPaths rejects existing files inside multi-level symlinked ancestors', async () => {
    const root = makeTempDir('m123-fep-root-');
    const outside = makeTempDir('m123-fep-out-');
    const realFile = path.join(root, 'real.cbz');
    const nestedDir = path.join(outside, 'nested');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(realFile, 'real');
    fs.writeFileSync(path.join(nestedDir, 'secret.cbz'), 'secret');

    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const { filterExistingPaths } = require('../../library/filterExistingPaths');
    const result = await filterExistingPaths([
      realFile,
      path.join(symParent, 'nested', 'secret.cbz'),
    ]);
    expect(result).toEqual([realFile]);
  });

  test('ipc/kindle rejects trailing control chars before trim, symlinked manga dirs, and symlinked parents in statFiles', async () => {
    const root = makeTempDir('m123-kdl-root-');
    const outside = makeTempDir('m123-kdl-out-');
    const nestedOut = path.join(outside, 'nested');
    fs.mkdirSync(nestedOut, { recursive: true });
    const secretEpub = path.join(nestedOut, 'secret.epub');
    fs.writeFileSync(secretEpub, '123456789');
    const symMangaDir = path.join(root, 'sym-manga');
    fs.symlinkSync(outside, symMangaDir);

    await jest.isolateModulesAsync(async () => {
      const handlers = new Map();
      const mockSend = jest.fn(async () => ({ ok: true }));
      const mockSendFile = jest.fn(async () => ({ ok: true }));
      const mockGetSizes = jest.fn(async () => []);

      jest.doMock('electron', () => ({
        ipcMain: {
          handle: jest.fn((ch, fn) => handlers.set(ch, fn)),
          removeHandler: jest.fn((ch) => handlers.delete(ch)),
        },
        dialog: { showOpenDialog: jest.fn(async () => ({ canceled: true, filePaths: [] })) },
      }));
      jest.doMock('../../export/kindle/SendToKindleService', () => ({
        createSendToKindleService: () => ({
          isLoggedIn: jest.fn(async () => false),
          getAccountLabel: jest.fn(async () => null),
          login: jest.fn(async () => false),
          logout: jest.fn(async () => {}),
          send: mockSend,
          sendFile: mockSendFile,
        }),
      }));
      jest.doMock('../../library/getChapterSourceSizes', () => ({
        getChapterSourceSizes: mockGetSizes,
      }));

      const { registerKindleIpc } = require('../../../ipc/kindle');
      registerKindleIpc({ getMainWindow: () => null, getChapterFolderSettings: () => ({}) });

      const dirtyDirRes = await handlers.get('kindle:send')({}, { absoluteMangaDir: `${root}\n`, mangaTitle: 'T' });
      expect(dirtyDirRes.ok).toBe(false);

      const symDirRes = await handlers.get('kindle:send')({}, { absoluteMangaDir: symMangaDir, mangaTitle: 'T' });
      expect(symDirRes.ok).toBe(false);

      const dirtySizesRes = await handlers.get('kindle:getChapterSizes')({}, { absoluteMangaDir: `${root}\r`, chapters: [] });
      expect(dirtySizesRes.ok).toBe(false);

      const dirtyFileRes = await handlers.get('kindle:sendFile')({}, { filePath: `${secretEpub}\n` });
      expect(dirtyFileRes.ok).toBe(false);

      const nestedSymFile = path.join(symMangaDir, 'nested', 'secret.epub');
      const statRes = await handlers.get('kindle:statFiles')({}, { paths: [nestedSymFile] });
      expect(statRes.ok).toBe(true);
      expect(statRes.files).toEqual([
        { filePath: nestedSymFile, name: 'secret.epub', sizeBytes: 0, missing: true },
      ]);

      expect(mockSend).not.toHaveBeenCalled();
      expect(mockSendFile).not.toHaveBeenCalled();
      expect(mockGetSizes).not.toHaveBeenCalled();
    });
  });

  test('ipc/export/ebookIpc blocks symlinked ancestors and verifies Dirent entries via lstatSync in scanMangaDir', async () => {
    const root = makeTempDir('m123-eb-root-');
    const outside = makeTempDir('m123-eb-out-');
    const nestedOut = path.join(outside, 'nested');
    const scanDir = path.join(root, 'scan-books');
    fs.mkdirSync(nestedOut, { recursive: true });
    fs.mkdirSync(scanDir, { recursive: true });

    const realCbz = path.join(scanDir, '001.cbz');
    const secretBook = path.join(nestedOut, 'secret.cbz');
    fs.writeFileSync(realCbz, 'cbz-1');
    fs.writeFileSync(secretBook, 'cbz-sec');
    fs.symlinkSync(secretBook, path.join(scanDir, '002.cbz'));
    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    await jest.isolateModulesAsync(async () => {
      const handlers = new Map();
      const mockConvert = jest.fn(async () => ({ ok: true }));

      jest.doMock('electron', () => ({
        ipcMain: {
          handle: jest.fn((ch, fn) => handlers.set(ch, fn)),
          removeHandler: jest.fn((ch) => handlers.delete(ch)),
        },
        dialog: { showOpenDialog: jest.fn(async () => ({ canceled: true, filePaths: [] })) },
      }));
      jest.doMock('../../export/converter/formatConverter', () => ({
        convertSingleBook: mockConvert,
        batchConvertBooks: jest.fn(async () => []),
      }));
      jest.doMock('../../reader/loaders/loadOfflineMangaFromDisk', () => ({
        loadOfflineMangaFromAbsolutePath: jest.fn(() => ({ ok: false, chapters: [] })),
      }));

      const realReaddirSync = fs.readdirSync.bind(fs);
      jest.spyOn(fs, 'readdirSync').mockImplementation((target, opts) => {
        if (path.resolve(String(target)) === path.resolve(scanDir) && opts && opts.withFileTypes) {
          return [
            { name: '001.cbz', isFile: () => true, isSymbolicLink: () => false },
            { name: '002.cbz', isFile: () => true, isSymbolicLink: () => false },
          ];
        }
        return realReaddirSync(target, opts);
      });

      const { registerEbookIpc } = require('../../../ipc/export/ebookIpc');
      registerEbookIpc({ getMainWindow: () => null });

      const convNestedSym = await handlers.get('ebook:convertBook')({}, {
        inputPath: path.join(symParent, 'nested', 'secret.cbz'),
        targetFormat: 'epub',
        outputDir: root,
      });
      expect(convNestedSym.ok).toBe(false);
      expect(mockConvert).not.toHaveBeenCalled();

      const scanRes = await handlers.get('ebook:scanMangaDir')({}, { dir: scanDir });
      expect(scanRes.ok).toBe(true);
      expect(scanRes.chapters.map((c) => c.folderBasename)).toEqual(['001.cbz']);
    });
  });

  test('ipc/translate/exportAndFilesIpc blocks nested symlink ancestors, writes edited pages atomically, and lstat-checks listImagesInDir', async () => {
    const root = makeTempDir('m123-exp-root-');
    const outside = makeTempDir('m123-exp-out-');
    const nestedOut = path.join(outside, 'nested');
    fs.mkdirSync(nestedOut, { recursive: true });
    const secretPng = path.join(nestedOut, 'secret.png');
    fs.writeFileSync(secretPng, 'png-sec');
    const realPng = path.join(root, '001.png');
    fs.writeFileSync(realPng, 'png-real');
    fs.symlinkSync(secretPng, path.join(root, '002.png'));
    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    await jest.isolateModulesAsync(async () => {
      const handlers = new Map();
      jest.doMock('electron', () => ({
        ipcMain: {
          handle: jest.fn((ch, fn) => handlers.set(ch, fn)),
          removeHandler: jest.fn((ch) => handlers.delete(ch)),
        },
        dialog: { showSaveDialog: jest.fn(async () => ({ canceled: true, filePath: '' })) },
        shell: { openPath: jest.fn(async () => ''), showItemInFolder: jest.fn() },
      }));
      jest.doMock('../../shared/logger', () => ({
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
      }));

      const realReaddirSync = fs.readdirSync.bind(fs);
      jest.spyOn(fs, 'readdirSync').mockImplementation((target, opts) => {
        if (path.resolve(String(target)) === path.resolve(root) && opts && opts.withFileTypes) {
          return [
            { name: '001.png', isFile: () => true, isSymbolicLink: () => false },
            { name: '002.png', isFile: () => true, isSymbolicLink: () => false },
          ];
        }
        return realReaddirSync(target, opts);
      });
      const renameSpy = jest.spyOn(fs, 'renameSync');

      const { registerExportAndFilesIpc } = require('../../../ipc/translate/exportAndFilesIpc');
      registerExportAndFilesIpc({
        getModelManager: () => ({ getTotalDiskUsage: () => 0, modelDir: root }),
        getMainWindow: () => null,
      });

      const nestedReadRes = await handlers.get('translate:readImageDataUrl')({}, {
        filePath: path.join(symParent, 'nested', 'secret.png'),
      });
      expect(nestedReadRes.ok).toBe(false);

      const nestedWriteRes = await handlers.get('translate:exportEditedPage')({}, {
        imagePath: realPng,
        renderedDataUrl: 'data:image/png;base64,AAAA',
        options: { savePath: path.join(symParent, 'nested', 'pwn.png') },
      });
      expect(nestedWriteRes.success).toBe(false);
      expect(fs.existsSync(path.join(nestedOut, 'pwn.png'))).toBe(false);

      const listRes = await handlers.get('translate:listImagesInDir')({}, { dirPath: root });
      expect(listRes.ok).toBe(true);
      expect(listRes.files).toEqual([realPng]);

      const validOut = path.join(root, 'exported.png');
      const okWrite = await handlers.get('translate:exportEditedPage')({}, {
        imagePath: realPng,
        renderedDataUrl: 'data:image/png;base64,AAAA',
        options: { savePath: validOut },
      });
      expect(okWrite.success).toBe(true);
      expect(renameSpy).toHaveBeenCalled();
    });
  });
});
