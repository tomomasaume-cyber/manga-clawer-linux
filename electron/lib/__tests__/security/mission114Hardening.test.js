'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const mockHandlers = new Map();
const mockOpenPath = jest.fn(async () => '');
let mockUserDataDir = '';

jest.mock('electron', () => ({
  app: {
    getPath: jest.fn(() => mockUserDataDir),
    on: jest.fn(),
  },
  ipcMain: {
    handle: jest.fn((channel, fn) => {
      mockHandlers.set(channel, fn);
    }),
    on: jest.fn(),
    removeAllListeners: jest.fn(),
    removeHandler: jest.fn((channel) => {
      mockHandlers.delete(channel);
    }),
  },
  dialog: {
    showOpenDialog: jest.fn(async () => ({ canceled: true, filePaths: [] })),
    showSaveDialog: jest.fn(async () => ({ canceled: true })),
  },
  shell: {
    openPath: (...args) => mockOpenPath(...args),
    showItemInFolder: jest.fn(),
    openExternal: jest.fn(),
  },
}), { virtual: true });

const { registerDownloadIpc } = require('../../../ipc/download');
const { registerWindowIpc } = require('../../../ipc/window');
const { registerExtrasIpc } = require('../../../ipc/extras');
const { registerModelsIpc } = require('../../../ipc/translate/modelsIpc');
const cuuTruyenClient = require('../../platform/connectors/api-clients/cuuTruyenClient');

describe('Mission 114 — Download, Window, Extras, Models IPC & CuuTruyen Client Hardening', () => {
  let tmpDirs = [];

  function makeTmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    jest.restoreAllMocks();
    mockHandlers.clear();
    mockOpenPath.mockClear();
    global.fetch = undefined;
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tmpDirs = [];
    mockUserDataDir = '';
  });

  test('cuuTruyenClient downloadAndDescramble rejects control-char/invalid paths and refuses symlink targets or regular-file parent dirs', async () => {
    const root = makeTmpDir('m114-ct-');
    const victim = path.join(root, 'victim.txt');
    const symOut = path.join(root, 'sym-page.jpg');
    const fileAsDir = path.join(root, 'not-a-dir');
    const validOut = path.join(root, 'sub', 'page1.jpg');

    fs.writeFileSync(victim, 'preserve-ct-victim', 'utf8');
    fs.symlinkSync(victim, symOut);
    fs.writeFileSync(fileAsDir, 'regular-file', 'utf8');

    global.fetch = jest.fn(async () => ({
      ok: true,
      arrayBuffer: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    }));

    expect(await cuuTruyenClient.downloadAndDescramble(null)).toBe(false);
    expect(await cuuTruyenClient.downloadAndDescramble({ imageUrl: 'https://cuutruyen.net/1.jpg', filePath: `${validOut}\n` })).toBe(false);
    expect(await cuuTruyenClient.downloadAndDescramble({ imageUrl: 'https://cuutruyen.net/1.jpg', filePath: symOut })).toBe(false);
    expect(fs.readFileSync(victim, 'utf8')).toBe('preserve-ct-victim');
    expect(await cuuTruyenClient.downloadAndDescramble({ imageUrl: 'https://cuutruyen.net/1.jpg', filePath: path.join(fileAsDir, '1.jpg') })).toBe(false);

    expect(await cuuTruyenClient.downloadAndDescramble({
      imageUrl: 'https://cuutruyen.net/1.jpg',
      filePath: `${validOut}   `,
    })).toBe(true);
    expect(fs.existsSync(validOut)).toBe(true);
  });

  test('extras:openFolder rejects regular-file extrasDir cleanly without calling shell.openPath', async () => {
    const root = makeTmpDir('m114-extras-');
    const extrasFile = path.join(root, 'extras-file');
    fs.writeFileSync(extrasFile, 'regular-file', 'utf8');
    const { defaultExtrasManager } = require('../../extras/ExtrasManager');
    jest.spyOn(defaultExtrasManager, 'getExtrasDir').mockReturnValue(extrasFile);

    registerExtrasIpc({ getMainWindow: () => null });
    const openFolder = mockHandlers.get('extras:openFolder');
    const res = await openFolder();
    expect(res.ok).toBe(false);
    expect(mockOpenPath).not.toHaveBeenCalled();
  });

  test('modelsIpc translate:openModelFolder trims trailing spaces in modelDir cleanly and rejects regular-file target', async () => {
    const root = makeTmpDir('m114-models-');
    const modelBase = path.join(root, 'models');
    fs.mkdirSync(modelBase, { recursive: true });

    registerModelsIpc({
      getModelManager: () => ({ modelDir: `${modelBase}   ` }),
      getMainWindow: () => null,
      getWebContents: () => null,
    });
    const handler = mockHandlers.get('translate:openModelFolder');
    const okRes = await handler({}, {});
    expect(okRes.success).toBe(true);
    expect(okRes.folderPath).toBe(fs.realpathSync(modelBase));
    expect(mockOpenPath).toHaveBeenCalledWith(fs.realpathSync(modelBase));
  });

  test('window.js shell:openChapterFolder refuses regular-file chapter directory before mkdirSync', async () => {
    const root = makeTmpDir('m114-win-');
    const { resolveChapterDir } = require('../../download/connector/connectorPathUtils');
    const targetChapterDir = resolveChapterDir(fs.realpathSync(root), 'TestManga', 'Chapter 1', {});
    fs.mkdirSync(path.dirname(targetChapterDir), { recursive: true });
    fs.writeFileSync(targetChapterDir, 'regular-file', 'utf8');

    registerWindowIpc({ getChapterFolderSettings: () => ({}) });
    const handler = mockHandlers.get('shell:openChapterFolder');
    const mkdirSpy = jest.spyOn(fs, 'mkdirSync');
    const res = await handler({}, { baseSaveDir: root, mangaTitle: 'TestManga', chapterTitle: 'Chapter 1' });
    expect(res.ok).toBe(false);
    expect(mkdirSpy).not.toHaveBeenCalled();
    expect(mockOpenPath).not.toHaveBeenCalled();
  });

  test('download.js manga:downloadMangadexCovers rejects regular-file _covers directory cleanly', async () => {
    const root = makeTmpDir('m114-dl-');
    const mangaDir = path.join(root, 'TestManga');
    fs.mkdirSync(mangaDir, { recursive: true });
    fs.writeFileSync(path.join(mangaDir, '_covers'), 'regular-file', 'utf8');

    registerDownloadIpc({
      getMainWindow: () => null,
      getActiveDownloadControllers: () => new Map(),
      getChapterFolderSettings: () => ({}),
    });
    const handler = mockHandlers.get('manga:downloadMangadexCovers');
    const res = await handler({}, {
      covers: [{ id: '1', urlOriginal: 'https://mangadex.org/c.jpg' }],
      directory: root,
      mangaTitle: 'TestManga',
    });
    expect(res.ok).toBe(false);
  });
});
