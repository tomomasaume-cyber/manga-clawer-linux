'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const mockHandlers = new Map();

jest.mock(
  'electron',
  () => ({
    app: {
      getPath: jest.fn(() => require('os').tmpdir()),
      getAppPath: jest.fn(() => require('os').tmpdir()),
      isPackaged: false,
      getVersion: jest.fn(() => '3.0.57'),
    },
    dialog: {
      showOpenDialog: jest.fn(async () => ({ canceled: true, filePaths: [] })),
      showSaveDialog: jest.fn(async () => ({ canceled: true, filePath: '' })),
    },
    shell: {
      openPath: jest.fn(async () => ''),
    },
    nativeImage: {
      createFromBuffer: jest.fn(() => ({ isEmpty: () => true })),
    },
    ipcMain: {
      handle: jest.fn((channel, fn) => {
        mockHandlers.set(channel, fn);
      }),
      removeHandler: jest.fn((channel) => {
        mockHandlers.delete(channel);
      }),
    },
  }),
  { virtual: true }
);

const filterLibMod = require('../../library/filterChaptersWithLocalImages');
const exportCbzMod = require('../../export/exportCbz');
const dupMod = require('../../export/image/duplicateImageScanner');
const compressMod = require('../../export/image/compressImage');
const JsPluginManager = require('../../plugins/JsPluginManager');
const PluginAutoGenerator = require('../../plugins/PluginAutoGenerator');
const updaterMod = require('../../platform/connectors/api-clients/updater');
const { findFirstImageInDirectory } = require('../../reader/findFirstImageInDirectory');
const { registerLibraryIpc } = require('../../../ipc/library');
const { registerToolsIpc } = require('../../../ipc/tools');
const { registerPluginsIpc } = require('../../../ipc/plugins');
const { registerSettingsIpc } = require('../../../ipc/settings');

describe('Mission 121 Hardening', () => {
  let tmpDir;

  beforeEach(() => {
    mockHandlers.clear();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm121-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('ipc/library', () => {
    test('rejects symlinked absDir/baseSaveDir upfront in filterChaptersWithLocalImages and checkChapterSubfolders', async () => {
      const outside = path.join(tmpDir, 'outside-lib');
      fs.mkdirSync(outside, { recursive: true });
      const symDir = path.join(tmpDir, 'sym-lib');
      fs.symlinkSync(outside, symDir);

      const filterAbsSpy = jest.spyOn(filterLibMod, 'filterChaptersWithLocalImagesAbsolute').mockReturnValue([]);
      const subfolderSpy = jest.spyOn(exportCbzMod, 'checkChaptersWithSubfolderImages').mockReturnValue([]);

      registerLibraryIpc({
        getChapterFolderSettings: () => ({}),
        resolveMangaRootForRead: () => null,
      });

      const resFilter = await mockHandlers.get('manga:filterChaptersWithLocalImages')(
        {},
        { absoluteMangaDir: symDir, chapters: [{ title: 'Ch1' }] }
      );
      expect(resFilter.ok).toBe(false);
      expect(filterAbsSpy).not.toHaveBeenCalled();

      const resSub = await mockHandlers.get('manga:checkChapterSubfolders')(
        {},
        { baseSaveDir: symDir, mangaTitle: 'M', chapters: [{ title: 'Ch1' }] }
      );
      expect(resSub.ok).toBe(false);
      expect(subfolderSpy).not.toHaveBeenCalled();
    });
  });

  describe('ipc/tools', () => {
    test('rejects symlinked parent in duplicate:deleteFiles, regular-file compress:scan, and symlinked parent in compress:start', async () => {
      const realRoot = path.join(tmpDir, 'tools-root');
      fs.mkdirSync(realRoot, { recursive: true });
      const outsideDir = path.join(tmpDir, 'outside-tools');
      fs.mkdirSync(outsideDir, { recursive: true });
      const victim = path.join(outsideDir, 'a.png');
      fs.writeFileSync(victim, 'img');
      const symChild = path.join(realRoot, 'sym-child');
      fs.symlinkSync(outsideDir, symChild);

      const delSpy = jest.spyOn(dupMod, 'deleteFilesUnderRoots').mockResolvedValue({ deleted: [], errors: [] });
      const scanSpy = jest.spyOn(compressMod, 'scanCompressibleImages').mockResolvedValue({ ok: true, images: [] });
      const compSpy = jest.spyOn(compressMod, 'batchCompressImages').mockResolvedValue({ completed: 0, failed: 0, total: 0 });

      registerToolsIpc({ getMainWindow: () => null });

      const delRes = await mockHandlers.get('duplicate:deleteFiles')(
        {},
        { allowedRoots: [realRoot], paths: [path.join(symChild, 'a.png')] }
      );
      expect(delRes.ok).toBe(false);
      expect(delSpy).not.toHaveBeenCalled();

      const regFile = path.join(tmpDir, 'not-a-dir.png');
      fs.writeFileSync(regFile, 'x');
      const scanRes = await mockHandlers.get('compress:scan')({}, { dirPath: regFile });
      expect(scanRes.ok).toBe(false);
      expect(scanSpy).not.toHaveBeenCalled();

      const compRes = await mockHandlers.get('compress:start')(
        {},
        { images: [], sourceDir: realRoot, outputDir: path.join(symChild, 'nested-out') }
      );
      expect(compRes.ok).toBe(false);
      expect(compSpy).not.toHaveBeenCalled();
    });
  });

  describe('ipc/plugins', () => {
    test('rejects zipPath under symlinked parent in restoreFromBackup and trims baseUrl in analyzeChapterPage', async () => {
      const outside = path.join(tmpDir, 'outside-plug');
      fs.mkdirSync(outside, { recursive: true });
      const symParent = path.join(tmpDir, 'sym-plug-parent');
      fs.symlinkSync(outside, symParent);

      jest.spyOn(JsPluginManager, 'initialize').mockResolvedValue();
      const restoreSpy = jest.spyOn(JsPluginManager, 'restoreFromBackup').mockResolvedValue([]);
      const analyzeSpy = jest.spyOn(PluginAutoGenerator, 'analyzeChapterPage').mockResolvedValue({ ok: true });

      registerPluginsIpc({});

      const restoreRes = await mockHandlers.get('plugin:restoreFromBackup')(
        {},
        { zipPath: path.join(symParent, 'backup.zip') }
      );
      expect(restoreRes.ok).toBe(false);
      expect(restoreSpy).not.toHaveBeenCalled();

      await mockHandlers.get('plugin:analyzeChapterPage')(
        {},
        { chapterUrl: 'https://example.com/ch1', baseUrl: '  https://example.com  ' }
      );
      expect(analyzeSpy).toHaveBeenCalledWith(
        'https://example.com/ch1',
        'https://example.com',
        expect.any(Object)
      );
    });
  });

  describe('ipc/settings', () => {
    test('rejects update:install path under symlinked parent and trims valid filePath', async () => {
      const outside = path.join(tmpDir, 'outside-upd');
      fs.mkdirSync(outside, { recursive: true });
      const outsidePkg = path.join(outside, 'app.dmg');
      fs.writeFileSync(outsidePkg, 'pkg');
      const symParent = path.join(tmpDir, 'sym-upd-parent');
      fs.symlinkSync(outside, symParent);

      const installSpy = jest.spyOn(updaterMod, 'installUpdate').mockResolvedValue({ started: true });
      registerSettingsIpc({
        getDefaultMangaSaveDir: () => tmpDir,
        readSettings: () => ({}),
        writeSettings: () => {},
        getChapterFolderSettings: () => ({}),
        getMainWindow: () => null,
      });

      const badRes = await mockHandlers.get('update:install')(
        {},
        { filePath: path.join(symParent, 'app.dmg') }
      );
      expect(badRes.ok).toBe(false);
      expect(installSpy).not.toHaveBeenCalled();

      const okRes = await mockHandlers.get('update:install')(
        {},
        { filePath: `  ${outsidePkg}  ` }
      );
      expect(okRes.ok).toBe(true);
      expect(installSpy).toHaveBeenCalledWith(outsidePkg);
    });
  });

  describe('reader/findFirstImageInDirectory', () => {
    test('refuses to return symlinked image file even if dirent omits symlink flag', () => {
      const dir = path.join(tmpDir, 'cover-scan');
      fs.mkdirSync(dir, { recursive: true });
      const outsideImg = path.join(tmpDir, 'outside-secret.jpg');
      fs.writeFileSync(outsideImg, 'img');
      const symCover = path.join(dir, 'cover.jpg');
      fs.symlinkSync(outsideImg, symCover);

      const origReaddir = fs.readdirSync;
      jest.spyOn(fs, 'readdirSync').mockImplementation((p, opts) => {
        if (path.resolve(String(p)) === path.resolve(dir) && opts?.withFileTypes) {
          return [{
            name: 'cover.jpg',
            isSymbolicLink: () => false,
            isDirectory: () => false,
            isFile: () => true,
          }];
        }
        return origReaddir.call(fs, p, opts);
      });

      const res = findFirstImageInDirectory(dir);
      expect(res.ok).toBe(false);
    });
  });
});
