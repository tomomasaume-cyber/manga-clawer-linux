const fs = require('fs');
const os = require('os');
const path = require('path');

const mockHandlers = new Map();
const mockRemovedHandlers = [];
const mockShowOpenDialog = jest.fn();
const mockShowSaveDialog = jest.fn();
const mockTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gd-exp-ipc-test-'));

jest.mock('electron', () => ({
  app: {
    getPath: jest.fn(() => mockTmpRoot),
    on: jest.fn(),
  },
  ipcMain: {
    handle: jest.fn((channel, fn) => {
      mockHandlers.set(channel, fn);
    }),
    removeHandler: jest.fn((channel) => {
      mockRemovedHandlers.push(channel);
      mockHandlers.delete(channel);
    }),
  },
  dialog: {
    showOpenDialog: (...args) => mockShowOpenDialog(...args),
    showSaveDialog: (...args) => mockShowSaveDialog(...args),
  },
  shell: {
    openExternal: jest.fn(),
    openPath: jest.fn(async () => ''),
    trashItem: jest.fn(async () => {}),
  },
  safeStorage: {
    isEncryptionAvailable: jest.fn(() => false),
  },
}));

const mockDisconnect = jest.fn();
jest.mock('../../gdrive/gdriveCredentialStore', () => ({
  createCredentialStore: jest.fn(() => ({})),
}));
jest.mock('../../gdrive/gdriveAuth', () => ({
  GDriveAuth: jest.fn().mockImplementation(() => ({
    status: jest.fn(() => ({ connected: true, hasCredentials: true, email: 'a@b.c', clientId: 'cid' })),
    disconnect: (...args) => mockDisconnect(...args),
    saveCredentials: jest.fn(),
    authorize: jest.fn(async () => ({ ok: true })),
    cancelAuthorization: jest.fn(),
  })),
}));
jest.mock('../../gdrive/gdriveApi', () => ({
  createDriveApi: jest.fn(() => ({
    downloadToFile: jest.fn(),
    listFolders: jest.fn(async () => []),
  })),
}));
jest.mock('../../gdrive/gdriveIndexStore', () => ({
  createIndexStore: jest.fn(() => ({})),
}));
jest.mock('../../gdrive/gdriveSyncService', () => ({
  createSyncService: jest.fn(() => ({
    isRunning: jest.fn(() => false),
    flush: jest.fn(),
    buildView: jest.fn(() => ({ series: [] })),
    allSeries: jest.fn(() => []),
    markUpdatesSeen: jest.fn(),
    markSeriesSeen: jest.fn(() => false),
    buildExportPayload: jest.fn(() => ({ payload: { manifest: {} }, coverSeriesIds: [] })),
    importCatalog: jest.fn(() => ({ ok: true, needsConfirm: false })),
  })),
}));
jest.mock('../../gdrive/gdriveReadCache', () => ({
  createReadCache: jest.fn(() => ({
    dir: mockTmpRoot,
    usage: jest.fn(() => ({ bytes: 0, files: 0 })),
    maxBytes: 1024,
    listEntries: jest.fn(() => []),
    clear: jest.fn(() => ({ removedPaths: [] })),
    removeFile: jest.fn(() => ({ ok: true, removedPath: '' })),
  })),
  isPathInsideDir: jest.fn(() => false),
}));
jest.mock('../../gdrive/gdriveDownloadQueue', () => ({
  createDownloadQueue: jest.fn(() => ({ list: jest.fn(() => []), enqueue: jest.fn(() => []), cancel: jest.fn() })),
  safeFileName: jest.fn((v) => String(v || 'file').replace(/[^a-zA-Z0-9._-]/g, '_')),
}));

const mockExportPack = jest.fn(async () => {});
const mockImportPack = jest.fn();
jest.mock('../../gdrive/gdriveCatalogPack', () => ({
  exportPack: (...args) => mockExportPack(...args),
  importPack: (...args) => mockImportPack(...args),
  ID_RE: /^[A-Za-z0-9_-]{1,128}$/,
}));

jest.mock('../../gdrive/gdriveCoverProtocol', () => ({
  coverFilePathToUrl: jest.fn((_dir, p) => `gdrive-cover://${p}`),
}));

jest.mock('../../gdrive/gdriveMetadataService', () => ({
  createMetadataService: jest.fn(() => ({
    getStatus: jest.fn(() => ({})),
    getSettings: jest.fn(() => ({})),
    saveSettings: jest.fn(() => ({})),
    fetchBatch: jest.fn(async () => ({ ok: true })),
    fetchSingle: jest.fn(async () => ({ ok: true })),
    cancel: jest.fn(),
    setManualMetadata: jest.fn(async () => ({ ok: true })),
    deleteMetadata: jest.fn(async () => ({ ok: true })),
  })),
}));

const { registerGDriveIpc } = require('../../../ipc/gdrive');
const { registerExportIpc } = require('../../../ipc/export');
const { createWindowProgressSender } = require('../../../ipc/export/helpers');

function makeWindow(destroyed = false, wcDestroyed = destroyed) {
  return {
    isDestroyed: jest.fn(() => destroyed),
    webContents: {
      isDestroyed: jest.fn(() => wcDestroyed),
      send: jest.fn(),
    },
  };
}

describe('GDrive & Export IPC Hardening', () => {
  beforeEach(() => {
    mockHandlers.clear();
    mockRemovedHandlers.length = 0;
    mockShowOpenDialog.mockReset().mockResolvedValue({ canceled: true, filePaths: [] });
    mockShowSaveDialog.mockReset().mockResolvedValue({ canceled: true, filePath: '' });
    mockDisconnect.mockClear();
    mockExportPack.mockReset().mockResolvedValue(undefined);
    mockImportPack.mockReset();
  });

  afterAll(() => {
    fs.rmSync(mockTmpRoot, { recursive: true, force: true });
  });

  describe('registerGDriveIpc', () => {
    test('skips destroyed webContents in send and normalizes non-object payloads', async () => {
      const deadWcWin = makeWindow(false, true);
      registerGDriveIpc({ getMainWindow: () => deadWcWin });

      const res = await mockHandlers.get('gdrive:disconnect')({}, 'not-an-object');
      expect(res).toEqual({ ok: true });
      expect(mockDisconnect).toHaveBeenCalledWith({ keepCredentials: true });
      expect(deadWcWin.webContents.send).not.toHaveBeenCalled();
    });

    test('gdrive:exportCatalog guards destroyed window and blocks concurrent export during dialog', async () => {
      const destroyedWin = makeWindow(true, true);
      registerGDriveIpc({ getMainWindow: () => destroyedWin });

      let resolveSaveDialog;
      mockShowSaveDialog.mockImplementationOnce(
        () => new Promise((res) => {
          resolveSaveDialog = res;
        })
      );

      const p1 = mockHandlers.get('gdrive:exportCatalog')({}, { name: 'MyCatalog' });
      const p2Res = await mockHandlers.get('gdrive:exportCatalog')({}, { name: 'MyCatalog2' });

      expect(p2Res).toEqual({ ok: false, error: 'export_running' });
      expect(mockShowSaveDialog).toHaveBeenCalledTimes(1);
      expect(mockShowSaveDialog.mock.calls[0][0]).not.toBe(destroyedWin);
      expect(mockShowSaveDialog.mock.calls[0][0]).not.toBeNull();

      resolveSaveDialog({ canceled: true, filePath: '' });
      await p1;
    });

    test('gdrive:importCatalog guards destroyed window and blocks cover path traversal', async () => {
      const destroyedWin = makeWindow(true, true);
      registerGDriveIpc({ getMainWindow: () => destroyedWin });

      const dummyPack = path.join(mockTmpRoot, 'pack.mangadrive');
      fs.writeFileSync(dummyPack, 'dummy');
      mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: [dummyPack] });

      // Case 1: invalid catalogId traversal
      mockImportPack.mockResolvedValueOnce({
        manifest: { catalogId: '../../escape-cat' },
        index: {},
        metadata: {},
        covers: { s1: Buffer.from('bad') },
      });
      const badCatRes = await mockHandlers.get('gdrive:importCatalog')({}, {});
      expect(badCatRes.ok).toBe(false);
      expect(mockShowOpenDialog.mock.calls[0][0]).not.toBe(destroyedWin);
      expect(mockShowOpenDialog.mock.calls[0][0]).not.toBeNull();
      expect(fs.existsSync(path.join(mockTmpRoot, 'escape-cat'))).toBe(false);

      // Case 2: valid catalogId with malicious seriesId key in covers
      mockImportPack.mockResolvedValueOnce({
        manifest: { catalogId: 'cat_valid_1' },
        index: {},
        metadata: {},
        covers: {
          '../../outside-cover': Buffer.from('evil'),
          valid_series_1: Buffer.from('good'),
        },
      });
      const okCatRes = await mockHandlers.get('gdrive:importCatalog')({}, {});
      expect(okCatRes.ok).toBe(true);
      expect(fs.existsSync(path.join(mockTmpRoot, 'gdrive', 'outside-cover.jpg'))).toBe(false);
      expect(fs.existsSync(path.join(mockTmpRoot, 'outside-cover.jpg'))).toBe(false);
      expect(
        fs.existsSync(path.join(mockTmpRoot, 'gdrive', 'covers', 'catalog-cat_valid_1', 'valid_series_1.jpg'))
      ).toBe(true);
    });
  });

  describe('registerExportIpc & helpers', () => {
    test('createWindowProgressSender skips destroyed webContents and swallows throws', () => {
      const deadWcWin = makeWindow(false, true);
      const emit = createWindowProgressSender({ getMainWindow: () => deadWcWin }, 'manga:exportProgress');
      emit({ pct: 50 });
      expect(deadWcWin.webContents.send).not.toHaveBeenCalled();

      const throwingWin = {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          send: jest.fn(() => {
            throw new Error('send crash');
          }),
        },
      };
      const emitThrow = createWindowProgressSender({ getMainWindow: () => throwingWin }, 'manga:exportProgress');
      expect(() => emitThrow({ pct: 80 })).not.toThrow();
    });

    test('calls removeHandler across export submodules and guards destroyed dialog windows', async () => {
      const destroyedWin = makeWindow(true, true);
      registerExportIpc({
        getMainWindow: () => destroyedWin,
        getChapterFolderSettings: () => ({}),
        materializeIfSession: async () => ({ ok: true, materialized: false, cleanup: async () => {} }),
      });

      expect(mockRemovedHandlers).toContain('dialog:selectCbzFiles');
      expect(mockRemovedHandlers).toContain('manga:exportpdf');
      expect(mockRemovedHandlers).toContain('manga:renameScan');
      expect(mockRemovedHandlers).toContain('manga:scanImageFolder');
      expect(mockRemovedHandlers).toContain('ebook:selectFiles');

      await mockHandlers.get('dialog:selectCbzFiles')({});
      await mockHandlers.get('dialog:selectImageFiles')({});
      await mockHandlers.get('dialog:selectFiles')({});
      await mockHandlers.get('ebook:selectFiles')({});

      expect(mockShowOpenDialog).toHaveBeenCalledTimes(4);
      for (const call of mockShowOpenDialog.mock.calls) {
        expect(call[0]).not.toBe(destroyedWin);
        expect(call[0]).not.toBeNull();
      }
    });
  });
});
