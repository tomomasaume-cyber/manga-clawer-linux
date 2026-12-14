'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const mockHandlers = new Map();
const mockTrashItem = jest.fn(async () => {});

jest.mock(
  'electron',
  () => ({
    app: {
      getPath: jest.fn(() => require('os').tmpdir()),
    },
    dialog: {
      showOpenDialog: jest.fn(async () => ({ canceled: true, filePaths: [] })),
    },
    shell: {
      trashItem: (...args) => mockTrashItem(...args),
      openPath: jest.fn(async () => ''),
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

const { fetchRemoteImageAsDataUrl } = require('../../export/image/fetchRemoteImageForUi');
const { scanRenameTree } = require('../../export/rename/scanRenameTree');
const { registerReaderIpc } = require('../../../ipc/reader');
const { registerRenameIpc } = require('../../../ipc/export/renameIpc');
const { registerPipelineIpc } = require('../../../ipc/translate/pipelineIpc');

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108020000009001'
    + '2e00000000c4944415478016360f8cfc00000000200016e0221800000000049454e44ae426082',
  'hex'
);

describe('Mission 119 Hardening', () => {
  let tmpDir;

  beforeEach(() => {
    mockHandlers.clear();
    mockTrashItem.mockClear();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm119-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('export/image/fetchRemoteImageForUi', () => {
    test('refuses to read symlinked local image files via path or file:// URL', async () => {
      const outsidePng = path.join(tmpDir, 'outside.png');
      fs.writeFileSync(outsidePng, TINY_PNG);
      const symPng = path.join(tmpDir, 'sym.png');
      fs.symlinkSync(outsidePng, symPng);

      await expect(fetchRemoteImageAsDataUrl(symPng)).resolves.toBeNull();
      await expect(fetchRemoteImageAsDataUrl(pathToFileURL(symPng).href)).resolves.toBeNull();
    });
  });

  describe('export/rename/scanRenameTree', () => {
    test('refuses symlinked rootDir and control characters in inputs', () => {
      const realDir = path.join(tmpDir, 'real-scan');
      fs.mkdirSync(realDir, { recursive: true });
      fs.writeFileSync(path.join(realDir, 'a.jpg'), '1');
      const symRoot = path.join(tmpDir, 'sym-scan');
      fs.symlinkSync(realDir, symRoot);

      const symRes = scanRenameTree({ rootDir: symRoot });
      expect(symRes.ok).toBe(false);
      expect(symRes.entries).toEqual([]);

      const ctrlRes = scanRenameTree({ sourceFiles: [`${path.join(realDir, 'a.jpg')}\x07`] });
      expect(ctrlRes.entries).toEqual([]);
    });
  });

  describe('ipc/reader', () => {
    test('does not rmSync disallowed or symlinked cbzTempDir on load and refuses regular-file releaseCbzTempDir', async () => {
      const outsideProtected = path.join(tmpDir, 'protected-user-dir');
      fs.mkdirSync(outsideProtected, { recursive: true });
      fs.writeFileSync(path.join(outsideProtected, 'keep.txt'), 'keep');

      const dummyArchive = path.join(tmpDir, 'dummy.unknown');
      fs.writeFileSync(dummyArchive, 'not-an-archive');

      const allowedRoot = path.join(tmpDir, 'cbz-tmp-root');
      fs.mkdirSync(allowedRoot, { recursive: true });
      const regFileInsideAllowed = path.join(allowedRoot, 'not-a-dir.txt');
      fs.writeFileSync(regFileInsideAllowed, 'keep-file');

      let currentTempDir = outsideProtected;
      registerReaderIpc({
        getMainWindow: () => null,
        closeActiveReaderSessions: () => {},
        getCbzTempDir: () => currentTempDir,
        setCbzTempDir: (v) => { currentTempDir = v; },
        getCbzTempRoot: () => allowedRoot,
        isAllowedCbzTempPath: (p) => path.resolve(p).startsWith(path.resolve(allowedRoot) + path.sep),
        setCbzSessionId: () => {},
        setPdfSessionId: () => {},
        getCbzSessionId: () => null,
        getPdfSessionId: () => null,
        sendLog: () => {},
        sendCbzLoadProgress: () => {},
      });

      const loadArchive = mockHandlers.get('manga:loadArchiveFromAbsolutePath');
      await loadArchive({}, { absolutePath: dummyArchive });
      expect(fs.existsSync(path.join(outsideProtected, 'keep.txt'))).toBe(true);

      const releaseDir = mockHandlers.get('manga:releaseCbzTempDir');
      const releaseRes = await releaseDir({}, { dir: regFileInsideAllowed });
      expect(releaseRes.ok).toBe(false);
      expect(fs.existsSync(regFileInsideAllowed)).toBe(true);
    });
  });

  describe('ipc/export/renameIpc', () => {
    test('filters out symlinked parent directory and symlink targets before forwarding ops to applyRenamePlan and applyUndoOps', async () => {
      const outsideDir = path.join(tmpDir, 'outside-ren');
      fs.mkdirSync(outsideDir, { recursive: true });
      const targetFile = path.join(outsideDir, 'victim.txt');
      fs.writeFileSync(targetFile, 'victim');
      const symParent = path.join(tmpDir, 'sym-parent');
      fs.symlinkSync(outsideDir, symParent);

      const renameLib = require('../../export/rename');
      const applySpy = jest.spyOn(renameLib, 'applyRenamePlan');
      const undoSpy = jest.spyOn(renameLib, 'applyUndoOps');

      registerRenameIpc({ getMainWindow: () => null });
      const renameApply = mockHandlers.get('manga:renameApply');
      await renameApply(
        {},
        { ops: [{ opType: 'delete', fromAbs: path.join(symParent, 'victim.txt') }] }
      );
      expect(mockTrashItem).not.toHaveBeenCalled();
      expect(applySpy).toHaveBeenCalledWith(expect.objectContaining({ ops: [] }));

      const renameUndo = mockHandlers.get('manga:renameUndo');
      await renameUndo(
        {},
        { undoOps: [{ fromAbs: path.join(symParent, 'victim.txt'), toAbs: path.join(symParent, 'moved.txt') }] }
      );
      expect(undoSpy).toHaveBeenCalledWith(expect.objectContaining({ undoOps: [] }));
    });
  });

  describe('ipc/translate/pipelineIpc', () => {
    test('skips symlinked chapterDir before scanning and drops symlinked outputDir in translate:translateChapter', async () => {
      const mangaRoot = path.join(tmpDir, 'manga-root');
      fs.mkdirSync(mangaRoot, { recursive: true });
      const outsideChap = path.join(tmpDir, 'outside-chap');
      fs.mkdirSync(outsideChap, { recursive: true });
      const outsideImg = path.join(outsideChap, '001.png');
      fs.writeFileSync(outsideImg, TINY_PNG);

      const symChap = path.join(mangaRoot, 'chap-1');
      fs.symlinkSync(outsideChap, symChap);

      const listChapMod = require('../../library/listChapterImageFiles');
      const listSpy = jest.spyOn(listChapMod, 'listChapterImageFiles');

      const translateChapterMock = jest.fn(async (imgs) =>
        imgs.map((img) => ({ path: img.path, cleanImage: TINY_PNG }))
      );
      registerPipelineIpc({
        ipc_context: {
          resolveMangaRootForRead: () => mangaRoot,
          getChapterFolderSettings: () => ({}),
        },
        getPipeline: () => ({ translateChapter: translateChapterMock }),
        getActivePipeline: () => null,
        getWebContents: () => null,
      });

      const translateChapter = mockHandlers.get('translate:translateChapter');
      await expect(
        translateChapter({}, { baseSaveDir: mangaRoot, mangaTitle: 'M', folderBasename: 'chap-1' })
      ).rejects.toThrow();
      expect(listSpy).not.toHaveBeenCalled();

      const realChap = path.join(mangaRoot, 'real-chap');
      fs.mkdirSync(realChap, { recursive: true });
      const realImg = path.join(realChap, '001.png');
      fs.writeFileSync(realImg, TINY_PNG);
      const res = await translateChapter(
        {},
        { imagePaths: [realImg], outputDir: symChap }
      );
      expect(res.success).toBe(true);
      expect(res.outputDir).not.toBe(symChap);
    });
  });
});
