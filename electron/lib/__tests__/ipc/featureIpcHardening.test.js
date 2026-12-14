const fs = require('fs');
const os = require('os');
const path = require('path');

const mockHandlers = new Map();
const mockListeners = new Map();
const mockRemovedHandlers = [];
const mockRemovedListeners = [];
const mockShowOpenDialog = jest.fn();
const mockShowSaveDialog = jest.fn();
const mockShellOpenPath = jest.fn();
const mockTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'feat-ipc-test-'));
const mockExtrasDir = path.join(mockTmpRoot, 'extras');

jest.mock('electron', () => ({
  app: {
    getPath: jest.fn(() => mockTmpRoot),
  },
  BrowserWindow: {
    getAllWindows: jest.fn(() => []),
  },
  Notification: class MockNotification {
    static isSupported() { return true; }
    show() {}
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
  shell: {
    openPath: (...args) => mockShellOpenPath(...args),
  },
}));

const mockWorkflowRun = jest.fn(async () => ({}));
const mockWorkflowResume = jest.fn(async () => ({}));
jest.mock('../../workflow/workflowEngine', () => ({
  WorkflowEngine: jest.fn().mockImplementation(() => ({
    run: (...args) => mockWorkflowRun(...args),
    resume: (...args) => mockWorkflowResume(...args),
    stop: jest.fn(() => true),
    getRun: jest.fn(() => null),
  })),
}));

jest.mock('../../workflow/workflowScheduler', () => ({
  WorkflowScheduler: jest.fn().mockImplementation(() => ({
    start: jest.fn(),
    stop: jest.fn(),
    listSchedules: jest.fn(() => []),
    upsertSchedule: jest.fn((v) => v),
    syncWorkflowGraph: jest.fn(() => true),
    removeSchedule: jest.fn(() => true),
    triggerNow: jest.fn(async () => ({ ok: true })),
    getHistory: jest.fn(() => []),
    clearHistory: jest.fn(),
  })),
}));

jest.mock('../../workflow/adapters', () => ({
  createAdapters: jest.fn(() => ({})),
  detectGoogleDriveLocalPath: jest.fn(() => null),
}));

const mockAnalyzePipeline = jest.fn(async () => ({ ok: true, results: [] }));
jest.mock('../../export/image/pipeline/analyzePipeline', () => ({
  analyzePipeline: (...args) => mockAnalyzePipeline(...args),
}));

const mockKindleSend = jest.fn(async () => ({ ok: true }));
const mockKindleSendFile = jest.fn(async () => ({ ok: true }));
jest.mock('../../export/kindle/SendToKindleService', () => ({
  createSendToKindleService: () => ({
    isLoggedIn: jest.fn(async () => false),
    getAccountLabel: jest.fn(async () => null),
    login: jest.fn(async () => false),
    logout: jest.fn(async () => {}),
    send: (...args) => mockKindleSend(...args),
    sendFile: (...args) => mockKindleSendFile(...args),
  }),
}));

const mockInstallFromZip = jest.fn(async () => ({ installed: true }));
const mockDownloadAndInstall = jest.fn(async () => ({ installed: true }));
jest.mock('../../extras/ExtrasManager', () => ({
  defaultExtrasManager: {
    getStatus: jest.fn(() => ({ installed: false })),
    getExtrasDir: jest.fn(() => mockExtrasDir),
    installFromZip: (...args) => mockInstallFromZip(...args),
    downloadAndInstall: (...args) => mockDownloadAndInstall(...args),
    deleteExtras: jest.fn(() => ({ installed: false })),
  },
}));

jest.mock('../../shared/persistentStore', () => ({
  createPersistentStore: jest.fn(() => ({
    getAll: jest.fn(() => ({})),
    get: jest.fn(() => null),
    set: jest.fn(() => ({ ok: true })),
    remove: jest.fn(() => ({ ok: true })),
    setMany: jest.fn(() => ({ ok: true })),
  })),
}));

const { registerWorkflowIpc } = require('../../../ipc/workflow');
const { registerImagePipelineIpc } = require('../../../ipc/imagePipeline');
const { registerKindleIpc } = require('../../../ipc/kindle');
const { registerExtrasIpc } = require('../../../ipc/extras');
const { registerStoreIpc } = require('../../../ipc/store');

function makeWindow(destroyed = false, wcDestroyed = destroyed) {
  return {
    isDestroyed: jest.fn(() => destroyed),
    webContents: {
      isDestroyed: jest.fn(() => wcDestroyed),
      send: jest.fn(),
    },
  };
}

describe('Feature IPC Hardening (workflow / imagePipeline / kindle / extras / store)', () => {
  beforeEach(() => {
    mockHandlers.clear();
    mockListeners.clear();
    mockRemovedHandlers.length = 0;
    mockRemovedListeners.length = 0;
    mockShowOpenDialog.mockReset().mockResolvedValue({ canceled: true, filePaths: [] });
    mockShowSaveDialog.mockReset().mockResolvedValue({ canceled: true, filePath: '' });
    mockShellOpenPath.mockReset().mockResolvedValue('');
    mockWorkflowRun.mockReset().mockResolvedValue({});
    mockWorkflowResume.mockReset().mockResolvedValue({});
    mockAnalyzePipeline.mockReset().mockResolvedValue({ ok: true, results: [] });
    mockKindleSend.mockReset().mockResolvedValue({ ok: true });
    mockKindleSendFile.mockReset().mockResolvedValue({ ok: true });
    mockInstallFromZip.mockReset().mockResolvedValue({ installed: true });
    mockDownloadAndInstall.mockReset().mockResolvedValue({ installed: true });
  });

  afterAll(() => {
    fs.rmSync(mockTmpRoot, { recursive: true, force: true });
  });

  describe('registerWorkflowIpc', () => {
    test('calls removeHandler, handles null payloads, and skips destroyed sender', async () => {
      registerWorkflowIpc({});
      expect(mockRemovedHandlers).toContain('workflow:run');
      expect(mockRemovedHandlers).toContain('workflow:resume');
      expect(mockRemovedHandlers).toContain('workflow:scheduleClearHistory');

      await expect(mockHandlers.get('workflow:run')({}, null)).resolves.toMatchObject({ ok: true });
      await expect(mockHandlers.get('workflow:resume')({}, null)).resolves.toMatchObject({ ok: false });
      await expect(mockHandlers.get('workflow:stop')({}, null)).resolves.toMatchObject({ ok: true });
      await expect(mockHandlers.get('workflow:getRun')({}, null)).resolves.toMatchObject({ ok: true });
      await expect(mockHandlers.get('workflow:testGoogleDriveToken')({}, null)).resolves.toMatchObject({ ok: false });
      await expect(mockHandlers.get('workflow:scheduleDelete')({}, null)).resolves.toMatchObject({ ok: true });
      await expect(mockHandlers.get('workflow:scheduleRunNow')({}, null)).resolves.toMatchObject({ ok: true });
      await expect(mockHandlers.get('workflow:scheduleHistory')({}, null)).resolves.toMatchObject({ ok: true });
      await expect(mockHandlers.get('workflow:scheduleClearHistory')({}, null)).resolves.toMatchObject({ ok: true });

      const destroyedSender = { isDestroyed: jest.fn(() => true), send: jest.fn() };
      mockWorkflowRun.mockImplementationOnce(async (_id, _g, onEvent) => {
        onEvent({ event: 'step' });
        throw new Error('run boom');
      });
      await mockHandlers.get('workflow:run')({ sender: destroyedSender }, { runId: 'r1' });
      await new Promise((r) => setImmediate(r));
      expect(destroyedSender.send).not.toHaveBeenCalled();
    });
  });

  describe('registerImagePipelineIpc', () => {
    test('calls removeHandler, guards destroyed windows in dialogs/send, and exports atomically', async () => {
      const deadWcWin = makeWindow(false, true);
      registerImagePipelineIpc({ getMainWindow: () => deadWcWin });
      expect(mockRemovedHandlers).toContain('imagePipeline:scan');
      expect(mockRemovedHandlers).toContain('imagePipeline:exportTemplate');

      mockAnalyzePipeline.mockImplementationOnce(async (opts) => {
        opts.onProgress({ done: 1 });
        return { ok: true, results: [] };
      });
      await mockHandlers.get('imagePipeline:analyze')({}, { files: [] });
      expect(deadWcWin.webContents.send).not.toHaveBeenCalled();

      const destroyedWin = makeWindow(true, true);
      registerImagePipelineIpc({ getMainWindow: () => destroyedWin });
      const tplOut = path.join(mockTmpRoot, 'tpl.json');
      mockShowSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: tplOut });

      const renameSpy = jest.spyOn(fs.promises, 'rename');
      const expRes = await mockHandlers.get('imagePipeline:exportTemplate')({}, { template: { name: 'Demo', steps: [] } });
      await mockHandlers.get('imagePipeline:importTemplate')({});
      const renameCalls = renameSpy.mock.calls.length;
      renameSpy.mockRestore();

      expect(expRes.ok).toBe(true);
      expect(JSON.parse(fs.readFileSync(tplOut, 'utf8'))).toEqual({ name: 'Demo', steps: [] });
      expect(renameCalls).toBe(1);
      expect(mockShowSaveDialog.mock.calls[0][0]).not.toBe(destroyedWin);
      expect(mockShowSaveDialog.mock.calls[0][0]).not.toBeNull();
      expect(mockShowOpenDialog.mock.calls[0][0]).not.toBe(destroyedWin);
      expect(mockShowOpenDialog.mock.calls[0][0]).not.toBeNull();
    });
  });

  describe('registerKindleIpc', () => {
    test('calls removeHandler, guards destroyed dialog window and destroyed sender', async () => {
      const destroyedWin = makeWindow(true, true);
      registerKindleIpc({
        getMainWindow: () => destroyedWin,
        getChapterFolderSettings: () => ({}),
      });
      expect(mockRemovedHandlers).toContain('kindle:getChapterSizes');
      expect(mockRemovedHandlers).toContain('kindle:pickFiles');
      expect(mockRemovedHandlers).toContain('kindle:statFiles');

      await mockHandlers.get('kindle:pickFiles')({});
      expect(mockShowOpenDialog.mock.calls[0][0]).not.toBe(destroyedWin);
      expect(mockShowOpenDialog.mock.calls[0][0]).not.toBeNull();

      const destroyedSender = { isDestroyed: jest.fn(() => true), send: jest.fn() };
      mockKindleSend.mockImplementationOnce(async (opts) => {
        opts.onProgress({ pct: 10 });
        return { ok: true };
      });
      mockKindleSendFile.mockImplementationOnce(async (opts) => {
        opts.onProgress({ pct: 20 });
        return { ok: true };
      });
      await mockHandlers.get('kindle:send')({ sender: destroyedSender }, { absoluteMangaDir: mockTmpRoot, mangaTitle: 'M' });
      await mockHandlers.get('kindle:sendFile')({ sender: destroyedSender }, { filePath: '/tmp/a.epub' });
      expect(destroyedSender.send).not.toHaveBeenCalled();
    });
  });

  describe('registerExtrasIpc', () => {
    test('calls removeHandler, guards dialog/openFolder/installFromZip, and prevents startDownload abort race', async () => {
      const destroyedWin = makeWindow(true, true);
      registerExtrasIpc({ getMainWindow: () => destroyedWin });
      expect(mockRemovedHandlers).toContain('extras:getStatus');
      expect(mockRemovedHandlers).toContain('extras:startDownload');
      expect(mockRemovedHandlers).toContain('extras:delete');

      mockShellOpenPath.mockResolvedValueOnce('Failed to open dir');
      const openErrRes = await mockHandlers.get('extras:openFolder')({});
      expect(openErrRes).toEqual({ ok: false, error: 'Failed to open dir' });

      await mockHandlers.get('extras:selectZipFile')({});
      expect(mockShowOpenDialog.mock.calls[0][0]).not.toBe(destroyedWin);
      expect(mockShowOpenDialog.mock.calls[0][0]).not.toBeNull();

      await expect(mockHandlers.get('extras:installFromZip')({}, { filePath: 123 })).resolves.toMatchObject({ ok: false });
      await expect(mockHandlers.get('extras:installFromZip')({}, null)).resolves.toMatchObject({ ok: false });

      let rejectFirst;
      let resolveSecond;
      const signals = [];
      const destroyedSender = { isDestroyed: jest.fn(() => true), send: jest.fn() };
      mockDownloadAndInstall
        .mockImplementationOnce((_url, onProg, signal) => {
          signals.push(signal);
          onProg({ pct: 5 });
          return new Promise((_res, rej) => {
            rejectFirst = rej;
          });
        })
        .mockImplementationOnce((_url, onProg, signal) => {
          signals.push(signal);
          onProg({ pct: 15 });
          return new Promise((res) => {
            resolveSecond = res;
          });
        });

      const p1 = mockHandlers.get('extras:startDownload')({ sender: destroyedSender }, {});
      const p2 = mockHandlers.get('extras:startDownload')({ sender: destroyedSender }, {});
      expect(signals[0].aborted).toBe(true);

      rejectFirst(new Error('aborted old download'));
      await p1;

      await mockHandlers.get('extras:cancel')({});
      expect(signals[1].aborted).toBe(true);

      resolveSecond({ installed: true });
      await p2;
      expect(destroyedSender.send).not.toHaveBeenCalled();
    });
  });

  describe('registerStoreIpc', () => {
    test('calls removeHandler and removeAllListeners before registering store channels', () => {
      registerStoreIpc({});
      expect(mockRemovedHandlers).toContain('store:getAll');
      expect(mockRemovedHandlers).toContain('store:get');
      expect(mockRemovedHandlers).toContain('store:set');
      expect(mockRemovedHandlers).toContain('store:remove');
      expect(mockRemovedHandlers).toContain('store:setMany');
      expect(mockRemovedListeners).toContain('store:flushSync');
    });
  });
});
