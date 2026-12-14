'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { resolveChapterDir } = require('../../download/connector/connectorPathUtils');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildElectronHarness(tempDir) {
  const handlers = new Map();
  const mockShell = {
    openExternal: jest.fn(async () => {}),
    openPath: jest.fn(async () => ''),
    trashItem: jest.fn(async () => {}),
  };
  const mockElectron = {
    app: {
      getPath: jest.fn(() => tempDir),
      requestSingleInstanceLock: () => false,
      quit: jest.fn(),
      commandLine: { appendSwitch: jest.fn() },
      on: jest.fn(),
      whenReady: jest.fn(() => Promise.resolve()),
      isPackaged: true,
      dock: null,
    },
    ipcMain: {
      handle: jest.fn((ch, fn) => handlers.set(ch, fn)),
      removeHandler: jest.fn((ch) => handlers.delete(ch)),
      removeAllListeners: jest.fn(),
      on: jest.fn(),
    },
    dialog: {
      showOpenDialog: jest.fn(async () => ({ canceled: true, filePaths: [] })),
    },
    shell: mockShell,
    clipboard: { readText: jest.fn(() => ''), writeText: jest.fn() },
    Notification: Object.assign(jest.fn(), { isSupported: () => false }),
    BrowserWindow: Object.assign(jest.fn(), { getAllWindows: () => [] }),
    protocol: { registerSchemesAsPrivileged: jest.fn() },
    session: {
      defaultSession: {
        setPermissionRequestHandler: jest.fn(),
        webRequest: { onBeforeSendHeaders: jest.fn() },
        getUserAgent: () => 'Mozilla/5.0',
      },
    },
    screen: { getAllDisplays: () => [] },
    Tray: jest.fn(),
    Menu: { buildFromTemplate: jest.fn() },
    nativeImage: {
      createFromPath: () => ({ isEmpty: () => true }),
      createEmpty: () => ({ isEmpty: () => true }),
    },
  };
  return { handlers, mockShell, mockElectron };
}

describe('Mission 107: Updater, main entry, window/models IPC & connectorPathUtils hardening', () => {
  const tempRoots = [];

  afterEach(() => {
    jest.restoreAllMocks();
    jest.resetModules();
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop();
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  });

  test('updater.js blocks symlinked update tempDir and uses crypto.randomBytes instead of Math.random', async () => {
    const root = makeTempDir('m107-upd-');
    tempRoots.push(root);
    const realTemp = path.join(root, 'real-temp');
    fs.mkdirSync(realTemp, { recursive: true });
    const linkUpdateDir = path.join(realTemp, 'manga-crawler-update');
    const targetDir = path.join(root, 'outside');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.symlinkSync(targetDir, linkUpdateDir, 'dir');

    const { mockElectron } = buildElectronHarness(realTemp);
    let updaterMod;
    jest.isolateModules(() => {
      jest.doMock('electron', () => mockElectron);
      updaterMod = require('../../platform/connectors/api-clients/updater');
    });

    await expect(
      updaterMod.downloadUpdate({
        url: 'https://github.com/suutamebooktruyentranh2025-hub/manga-crawler-pc-releases/releases/download/v1.0.0/setup.dmg',
        filename: 'setup.dmg',
      })
    ).rejects.toThrow(/symlink/i);

    const src = fs.readFileSync(
      path.join(__dirname, '../../platform/connectors/api-clients/updater.js'),
      'utf8'
    );
    expect(src).toMatch(/require\(['"]crypto['"]\)/);
    expect(src).not.toMatch(/Math\.random\s*\(/);
  });

  test('electron/main.js isAllowedCbzTempPath allows ..-prefixed directories inside CBZ temp root', () => {
    const root = makeTempDir('m107-main-');
    tempRoots.push(root);
    const { mockElectron } = buildElectronHarness(root);
    let mainMod;
    jest.isolateModules(() => {
      jest.doMock('electron', () => mockElectron);
      mainMod = require('../../../main');
    });

    const dotTemp = path.join(root, 'manga-crawler-cbz', '..export-dir');
    const escapeTemp = path.join(root, 'other', 'export-dir');
    expect(mainMod.isAllowedCbzTempPath(dotTemp)).toBe(true);
    expect(mainMod.isAllowedCbzTempPath(escapeTemp)).toBe(false);
  });

  test('window.js rejects control chars before trim and allows ..-prefixed folders inside root', async () => {
    const root = makeTempDir('m107-win-');
    tempRoots.push(root);
    const baseDir = path.join(root, 'library');
    const dotMangaDir = path.join(baseDir, '..Manga');
    const validFile = path.join(root, 'safe.txt');
    fs.mkdirSync(dotMangaDir, { recursive: true });
    fs.writeFileSync(validFile, 'ok');

    const { handlers, mockShell, mockElectron } = buildElectronHarness(root);
    jest.isolateModules(() => {
      jest.doMock('electron', () => mockElectron);
      const { registerWindowIpc } = require('../../../ipc/window');
      registerWindowIpc({});
    });

    const openPathRes = await handlers.get('shell:openPath')(null, `${validFile}\n`);
    expect(openPathRes.ok).toBe(false);
    expect(mockShell.openPath).not.toHaveBeenCalled();

    const openMangaRes = await handlers.get('shell:openMangaFolder')(null, {
      baseSaveDir: baseDir,
      mangaTitle: '..Manga',
    });
    expect(openMangaRes.ok).toBe(true);
    expect(mockShell.openPath).toHaveBeenCalledTimes(1);
  });

  test('modelsIpc.js rejects control chars in raw modelId before trim and allows ..-prefixed model folder', async () => {
    const root = makeTempDir('m107-models-');
    tempRoots.push(root);
    const modelBase = path.join(root, 'models');
    fs.mkdirSync(path.join(modelBase, '..custom'), { recursive: true });

    const downloadModel = jest.fn(async () => {});
    const { handlers, mockShell, mockElectron } = buildElectronHarness(root);
    jest.isolateModules(() => {
      jest.doMock('electron', () => mockElectron);
      const { registerModelsIpc } = require('../../../ipc/translate/modelsIpc');
      registerModelsIpc({
        getModelManager: () => ({
          modelDir: modelBase,
          downloadModel,
          cancelDownload: jest.fn(),
          deleteModel: jest.fn(),
        }),
        getMainWindow: () => null,
        getWebContents: () => null,
      });
    });

    const badDl = await handlers.get('translate:downloadModel')(null, {
      modelId: 'comic-text-detector\n',
    });
    expect(badDl.success).toBe(false);
    expect(downloadModel).not.toHaveBeenCalled();

    const openRes = await handlers.get('translate:openModelFolder')(null, {
      modelId: '..custom',
    });
    expect(openRes.success).toBe(true);
    expect(mockShell.openPath).toHaveBeenCalledTimes(1);
  });

  test('connectorPathUtils.js preserves valid ..-prefixed chapter folder names inside mangaDir', () => {
    const base = path.join(os.tmpdir(), 'm107-cpu');
    const resolved = resolveChapterDir(base, 'One Piece', '..Prologue', { mode: 'named' });
    expect(resolved).toBe(path.join(base, 'One Piece', '..Prologue'));
  });
});
