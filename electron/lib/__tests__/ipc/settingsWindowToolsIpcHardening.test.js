const fs = require('fs');
const os = require('os');
const path = require('path');

const mockHandlers = new Map();
const mockListeners = new Map();
const mockRemovedHandlers = [];
const mockRemovedListeners = [];
const mockShowOpenDialog = jest.fn();
const mockShowSaveDialog = jest.fn();
const mockShellShowItemInFolder = jest.fn();
const mockShellOpenExternal = jest.fn();
const mockShellOpenPath = jest.fn();
const mockTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'swt-ipc-test-'));

jest.mock('electron', () => ({
  app: {
    getPath: jest.fn(() => mockTmpRoot),
    getAppPath: jest.fn(() => mockTmpRoot),
    getVersion: jest.fn(() => '1.0.0-test'),
    getName: jest.fn(() => 'CrawlerTest'),
    isPackaged: false,
  },
  ipcMain: {
    handle: jest.fn((channel, fn) => {
      mockHandlers.set(channel, fn);
    }),
    removeHandler: jest.fn((channel) => {
      mockRemovedHandlers.push(channel);
      mockHandlers.delete(channel);
    }),
    on: jest.fn((channel, fn) => {
      mockListeners.set(channel, fn);
    }),
    removeAllListeners: jest.fn((channel) => {
      mockRemovedListeners.push(channel);
      mockListeners.delete(channel);
    }),
  },
  dialog: {
    showOpenDialog: (...args) => mockShowOpenDialog(...args),
    showSaveDialog: (...args) => mockShowSaveDialog(...args),
  },
  nativeImage: {
    createFromPath: jest.fn(() => ({ isEmpty: () => false, getSize: () => ({ width: 64, height: 64 }), toDataURL: () => 'data:image/png;base64,abc' })),
    createFromDataURL: jest.fn(() => ({ isEmpty: () => false, getSize: () => ({ width: 64, height: 64 }), toDataURL: () => 'data:image/png;base64,abc' })),
  },
  shell: {
    showItemInFolder: (...args) => mockShellShowItemInFolder(...args),
    openExternal: (...args) => mockShellOpenExternal(...args),
    openPath: (...args) => mockShellOpenPath(...args),
  },
  clipboard: {
    readText: jest.fn(() => 'copied-text'),
  },
  Notification: class MockNotification {
    static isSupported() { return true; }
    show() {}
  },
}));

const mockCheckForUpdate = jest.fn(async () => ({ hasUpdate: false }));
jest.mock('../../platform/connectors/api-clients/updater', () => ({
  checkForUpdate: (...args) => mockCheckForUpdate(...args),
  downloadUpdate: jest.fn(async () => '/tmp/setup.exe'),
  installUpdate: jest.fn(async () => ({ restarted: false })),
}));

jest.mock('../../platform/storage/brandingStorage', () => ({
  getBrandingConfig: jest.fn(() => ({ appName: 'Test', iconType: 'default' })),
  saveBrandingConfig: jest.fn((v) => ({ appName: v?.appName || 'Test', iconType: v?.iconType || 'default' })),
  resetBrandingConfig: jest.fn(() => ({ appName: 'Test', iconType: 'default' })),
  resolveNativeIcon: jest.fn(() => ({ isEmpty: () => true })),
}));

const mockUpscaleInstances = [];
let mockUpscaleRunImpl = async () => ({ completed: 1, failed: 0, total: 1 });
jest.mock('../../upscale/UpscaleEngine', () => ({
  UpscaleEngine: jest.fn().mockImplementation(() => {
    const inst = {
      upscaleBatch: jest.fn((...args) => mockUpscaleRunImpl(inst, ...args)),
      cancel: jest.fn(),
    };
    mockUpscaleInstances.push(inst);
    return inst;
  }),
}));

const mockBatchCompressImagesImpl = jest.fn(async (opts) => {
  opts?.onProgress?.({ current: 1, total: 1 });
  return { completed: 1, failed: 0, total: 1 };
});
jest.mock('../../export/image/compressImage', () => ({
  scanCompressibleImages: jest.fn(async () => ({ images: [] })),
  batchCompressImages: (...args) => mockBatchCompressImagesImpl(...args),
  resetCompressCancel: jest.fn(),
  requestCancelCompress: jest.fn(),
}));

jest.mock('../../export/image/duplicateImageScanner', () => ({
  listImportedImages: jest.fn(async () => []),
  scanDuplicateImages: jest.fn(async () => ({ groups: [] })),
  cancelScan: jest.fn(),
  deleteFilesUnderRoots: jest.fn(async () => ({ deleted: [], errors: [] })),
}));

const { registerSettingsIpc } = require('../../../ipc/settings');
const { registerWindowIpc } = require('../../../ipc/window');
const { registerToolsIpc } = require('../../../ipc/tools');

function makeWindow(destroyed = false) {
  return {
    isDestroyed: jest.fn(() => destroyed),
    isMaximized: jest.fn(() => false),
    minimize: jest.fn(),
    maximize: jest.fn(),
    unmaximize: jest.fn(),
    close: jest.fn(),
    setTitle: jest.fn(),
    setIcon: jest.fn(),
    setProgressBar: jest.fn(),
    webContents: {
      isDestroyed: jest.fn(() => destroyed),
      setZoomFactor: jest.fn(),
      getZoomFactor: jest.fn(() => 1),
      send: jest.fn(),
    },
  };
}

describe('Core IPC Hardening (settings / window / tools)', () => {
  beforeEach(() => {
    mockHandlers.clear();
    mockListeners.clear();
    mockRemovedHandlers.length = 0;
    mockRemovedListeners.length = 0;
    mockShowOpenDialog.mockReset().mockResolvedValue({ canceled: true, filePaths: [] });
    mockShowSaveDialog.mockReset().mockResolvedValue({ canceled: true, filePath: '' });
    mockShellShowItemInFolder.mockReset();
    mockShellOpenExternal.mockReset().mockResolvedValue(undefined);
    mockShellOpenPath.mockReset().mockResolvedValue('');
    mockUpscaleInstances.length = 0;
    mockUpscaleRunImpl = async () => ({ completed: 1, failed: 0, total: 1 });
    mockBatchCompressImagesImpl.mockClear();
  });

  afterAll(() => {
    fs.rmSync(mockTmpRoot, { recursive: true, force: true });
  });

  describe('registerSettingsIpc', () => {
    function makeSettingsCtx(mainWindow) {
      return {
        getMainWindow: () => mainWindow,
        getDefaultMangaSaveDir: () => path.join(mockTmpRoot, 'downloads'),
        getSavedDownloadPath: () => path.join(mockTmpRoot, 'downloads'),
        setSavedDownloadPath: jest.fn(),
        getChapterFolderSettings: () => ({ chapterFolderFormat: 'default' }),
        setChapterFolderSettings: jest.fn(),
        readSettings: jest.fn(() => ({ minimizeToTray: false, zoomFactor: 1 })),
        writeSettings: jest.fn(),
        syncTray: jest.fn(),
        refreshTrayBranding: jest.fn(),
        diagnosticLogger: {
          getInfo: jest.fn(() => ({ logsDir: mockTmpRoot })),
          ensureLogsDir: jest.fn(() => mockTmpRoot),
          buildDiagnosticBundle: jest.fn(() => ({ extra: 1 })),
        },
      };
    }

    test('calls removeHandler on every channel for idempotent re-registration', () => {
      registerSettingsIpc(makeSettingsCtx(makeWindow(false)));
      expect(mockRemovedHandlers).toContain('app:defaultDownloadPath');
      expect(mockRemovedHandlers).toContain('backup:writeAutoBackup');
      expect(mockRemovedHandlers).toContain('diagnostics:exportBundle');
      expect(mockRemovedHandlers).toContain('branding:pickIconFile');
    });

    test('does not pass destroyed mainWindow or null to dialog methods', async () => {
      const destroyedWin = makeWindow(true);
      registerSettingsIpc(makeSettingsCtx(destroyedWin));

      await mockHandlers.get('dialog:selectDirectory')({}, '');
      await mockHandlers.get('branding:pickIconFile')({});
      await mockHandlers.get('diagnostics:exportBundle')({}, {});

      expect(mockShowOpenDialog).toHaveBeenCalledTimes(2);
      for (const call of mockShowOpenDialog.mock.calls) {
        expect(call[0]).not.toBe(destroyedWin);
        expect(call[0]).not.toBeNull();
      }
      expect(mockShowSaveDialog).toHaveBeenCalledTimes(1);
      expect(mockShowSaveDialog.mock.calls[0][0]).not.toBe(destroyedWin);
      expect(mockShowSaveDialog.mock.calls[0][0]).not.toBeNull();
    });

    test('writes auto-backup and diagnostics bundle atomically via renameSync', async () => {
      registerSettingsIpc(makeSettingsCtx(makeWindow(false)));
      const diagOut = path.join(mockTmpRoot, 'diag-bundle.json');
      mockShowSaveDialog.mockResolvedValue({ canceled: false, filePath: diagOut });

      const renameSpy = jest.spyOn(fs, 'renameSync');
      const backupRes = await mockHandlers.get('backup:writeAutoBackup')({}, '{"ok":true}');
      const diagRes = await mockHandlers.get('diagnostics:exportBundle')({}, { extra: 1 });
      const renameCount = renameSpy.mock.calls.length;
      renameSpy.mockRestore();

      expect(backupRes.ok).toBe(true);
      expect(fs.readFileSync(backupRes.path, 'utf8')).toBe('{"ok":true}');
      expect(diagRes.ok).toBe(true);
      expect(JSON.parse(fs.readFileSync(diagOut, 'utf8')).extra).toBe(1);
      expect(renameCount).toBe(2);
    });

    test('handles null payloads safely without throwing TypeError', async () => {
      registerSettingsIpc(makeSettingsCtx(makeWindow(false)));

      await expect(mockHandlers.get('update:check')({}, null)).resolves.toMatchObject({ ok: true });
      await expect(mockHandlers.get('update:download')({}, null)).resolves.toMatchObject({ ok: true });
      await expect(mockHandlers.get('update:install')({}, null)).resolves.toMatchObject({ ok: true });
      await expect(mockHandlers.get('branding:set')({}, null)).resolves.toMatchObject({ ok: true });
      await expect(Promise.resolve(mockHandlers.get('system:setTraySettings')({}, null))).resolves.toMatchObject({ ok: true });
    });
  });

  describe('registerWindowIpc', () => {
    function makeWindowCtx(mainWindow) {
      return {
        getMainWindow: () => mainWindow,
        getSavedDownloadPath: () => path.join(mockTmpRoot, 'downloads'),
        getDefaultMangaSaveDir: () => path.join(mockTmpRoot, 'downloads'),
        getWindowZoomFactor: () => 1,
        setWindowZoomFactor: jest.fn(),
        normalizeChapterFolderFormat: (v) => v,
        getChapterFolderSettings: () => ({}),
      };
    }

    test('removes handlers and listeners before re-registering', () => {
      registerWindowIpc(makeWindowCtx(makeWindow(false)));
      expect(mockRemovedHandlers).toContain('clipboard:readText');
      expect(mockRemovedHandlers).toContain('shell:openExternal');
      expect(mockRemovedListeners).toContain('window:minimize');
      expect(mockRemovedListeners).toContain('window:maximize');
      expect(mockRemovedListeners).toContain('window:close');
      expect(mockRemovedListeners).toContain('window:setProgressBar');
    });

    test('skips destroyed mainWindow in window control listeners', () => {
      const destroyedWin = makeWindow(true);
      registerWindowIpc(makeWindowCtx(destroyedWin));

      mockListeners.get('window:minimize')({});
      mockListeners.get('window:maximize')({});
      mockListeners.get('window:close')({});
      mockListeners.get('window:setProgressBar')({}, 0.5);

      expect(destroyedWin.minimize).not.toHaveBeenCalled();
      expect(destroyedWin.isMaximized).not.toHaveBeenCalled();
      expect(destroyedWin.maximize).not.toHaveBeenCalled();
      expect(destroyedWin.close).not.toHaveBeenCalled();
      expect(destroyedWin.setProgressBar).not.toHaveBeenCalled();
    });

    test('handles null payloads and validates shell URLs/paths strictly', async () => {
      registerWindowIpc(makeWindowCtx(makeWindow(false)));

      await expect(mockHandlers.get('shell:openMangaFolder')({}, null)).resolves.toMatchObject({ ok: false });
      await expect(mockHandlers.get('shell:openChapterFolder')({}, null)).resolves.toMatchObject({ ok: false });
      expect(await mockHandlers.get('window:setZoomFactor')({}, null)).toEqual({ ok: true, zoomFactor: 1 });
      expect(await mockHandlers.get('window:stepZoom')({}, null)).toEqual({ ok: true, zoomFactor: 1.1 });
      expect(await mockHandlers.get('app:notify')({}, null)).toMatchObject({ ok: false });

      const emptyShowRes = await mockHandlers.get('shell:showItemInFolder')({}, '   ');
      expect(emptyShowRes.ok).toBe(false);
      expect(mockShellShowItemInFolder).not.toHaveBeenCalled();

      const badUrlRes = await mockHandlers.get('shell:openExternal')({}, 'http://');
      expect(badUrlRes.ok).toBe(false);
      expect(mockShellOpenExternal).not.toHaveBeenCalled();

      const goodUrlRes = await mockHandlers.get('shell:openExternal')({}, 'https://example.com/manga');
      expect(goodUrlRes.ok).toBe(true);
      expect(mockShellOpenExternal).toHaveBeenCalledWith('https://example.com/manga');
    });
  });

  describe('registerToolsIpc', () => {
    function makeToolsCtx(mainWindow) {
      return {
        getMainWindow: () => mainWindow,
        resourcesPath: path.join(mockTmpRoot, 'resources'),
      };
    }

    test('calls removeHandler and avoids passing destroyed mainWindow to dialog', async () => {
      const destroyedWin = makeWindow(true);
      registerToolsIpc(makeToolsCtx(destroyedWin));

      expect(mockRemovedHandlers).toContain('duplicate:selectFolders');
      expect(mockRemovedHandlers).toContain('upscale:start');
      expect(mockRemovedHandlers).toContain('compress:cancel');

      await mockHandlers.get('duplicate:selectFolders')({});
      expect(mockShowOpenDialog).toHaveBeenCalledTimes(1);
      expect(mockShowOpenDialog.mock.calls[0][0]).not.toBe(destroyedWin);
      expect(mockShowOpenDialog.mock.calls[0][0]).not.toBeNull();
    });

    test('duplicate:readPreview rejects empty filePath and returns image/bmp for .bmp', async () => {
      registerToolsIpc(makeToolsCtx(makeWindow(false)));

      const emptyRes = await mockHandlers.get('duplicate:readPreview')({}, { filePath: '   ' });
      expect(emptyRes.ok).toBe(false);

      const nullPayloadRes = await mockHandlers.get('duplicate:readPreview')({}, null);
      expect(nullPayloadRes.ok).toBe(false);

      const deleteNullRes = await mockHandlers.get('duplicate:deleteFiles')({}, null);
      expect(deleteNullRes.ok).toBe(false);

      const bmpPath = path.join(mockTmpRoot, 'sample.bmp');
      fs.writeFileSync(bmpPath, Buffer.from('BM-fake-bmp'));
      const bmpRes = await mockHandlers.get('duplicate:readPreview')({}, { filePath: bmpPath });
      expect(bmpRes.ok).toBe(true);
      expect(bmpRes.dataUrl.startsWith('data:image/bmp;base64,')).toBe(true);
    });

    test('skips sending progress to destroyed sender in upscale:start and compress:start', async () => {
      registerToolsIpc(makeToolsCtx(makeWindow(false)));
      const destroyedSender = {
        isDestroyed: jest.fn(() => true),
        send: jest.fn(),
      };

      mockUpscaleRunImpl = async (_inst, _opts) => {
        _opts.onProgress({ percent: 50 });
        return { completed: 1, failed: 0, total: 1 };
      };
      const upscaleDir = path.join(mockTmpRoot, 'up-in');
      fs.mkdirSync(upscaleDir, { recursive: true });
      await mockHandlers.get('upscale:start')(
        { sender: destroyedSender },
        { inputPath: upscaleDir, outputPath: path.join(mockTmpRoot, 'up-out') }
      );
      await mockHandlers.get('compress:start')({ sender: destroyedSender }, {});

      expect(destroyedSender.send).not.toHaveBeenCalled();
    });

    test('concurrent upscale:start race does not clear a newer _upscaleEngine when older run rejects', async () => {
      registerToolsIpc(makeToolsCtx(makeWindow(false)));
      const inDir = path.join(mockTmpRoot, 'up-race');
      fs.mkdirSync(inDir, { recursive: true });

      let rejectRun1;
      let resolveRun2;
      let runCount = 0;
      mockUpscaleRunImpl = () => {
        runCount += 1;
        if (runCount === 1) {
          return new Promise((_res, rej) => {
            rejectRun1 = rej;
          });
        }
        return new Promise((res) => {
          resolveRun2 = res;
        });
      };

      const sender = { isDestroyed: () => false, send: jest.fn() };
      const p1 = mockHandlers.get('upscale:start')({ sender }, { inputPath: inDir, outputPath: path.join(mockTmpRoot, 'out1') });
      const p2 = mockHandlers.get('upscale:start')({ sender }, { inputPath: inDir, outputPath: path.join(mockTmpRoot, 'out2') });

      expect(mockUpscaleInstances).toHaveLength(2);
      rejectRun1(new Error('old run aborted'));
      await p1;

      await mockHandlers.get('upscale:cancel')({});
      expect(mockUpscaleInstances[1].cancel).toHaveBeenCalledTimes(1);

      resolveRun2({ completed: 1, failed: 0, total: 1 });
      await p2;
    });
  });
});
