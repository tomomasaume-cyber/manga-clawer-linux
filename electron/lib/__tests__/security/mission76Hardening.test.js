'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const mockHandlers = new Map();
const mockListeners = new Map();
const mockShowOpenDialog = jest.fn(async () => ({ canceled: true, filePaths: [] }));
const mockShowSaveDialog = jest.fn(async () => ({ canceled: true, filePath: '' }));
const mockShellOpenPath = jest.fn(async () => '');
const mockShellOpenExternal = jest.fn(async () => {});
const mockShellShowItemInFolder = jest.fn();
const mockTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm76-ipc-'));

jest.mock('electron', () => ({
  app: {
    getPath: jest.fn(() => mockTmpRoot),
    getVersion: jest.fn(() => '3.0.57'),
    dock: { setIcon: jest.fn() },
  },
  BrowserWindow: {
    getAllWindows: jest.fn(() => []),
  },
  Notification: class MockNotification {
    static isSupported() {
      return true;
    }
    on() {}
    show() {}
  },
  nativeImage: {
    createFromBuffer: jest.fn(() => ({ isEmpty: () => true })),
  },
  clipboard: {
    readText: jest.fn(() => ''),
  },
  ipcMain: {
    handle: jest.fn((ch, fn) => mockHandlers.set(ch, fn)),
    removeHandler: jest.fn((ch) => mockHandlers.delete(ch)),
    on: jest.fn((ch, fn) => mockListeners.set(ch, fn)),
    removeAllListeners: jest.fn((ch) => mockListeners.delete(ch)),
  },
  dialog: {
    showOpenDialog: (...args) => mockShowOpenDialog(...args),
    showSaveDialog: (...args) => mockShowSaveDialog(...args),
  },
  shell: {
    openPath: (...args) => mockShellOpenPath(...args),
    openExternal: (...args) => mockShellOpenExternal(...args),
    showItemInFolder: (...args) => mockShellShowItemInFolder(...args),
  },
}));

const mockJsPluginManager = {
  initialize: jest.fn(async () => {}),
  getInstalledPlugins: jest.fn(() => []),
  importFromFile: jest.fn(async () => ({})),
  importFromUrl: jest.fn(async () => ({ ok: true })),
  confirmPendingReplacement: jest.fn(async () => ({ success: true })),
  enablePlugin: jest.fn(async () => {}),
  disablePlugin: jest.fn(async () => {}),
  deletePlugin: jest.fn(async () => {}),
  updatePlugin: jest.fn(async () => ({ ok: true })),
  exportAllPlugins: jest.fn(async () => ''),
  restoreFromBackup: jest.fn(async () => []),
  getPluginSource: jest.fn(async () => ''),
  _importSource: jest.fn(async () => ({ success: true, metadata: { id: 'p' } })),
};
jest.mock('../../plugins/JsPluginManager', () => mockJsPluginManager);

const mockPluginAutoGen = {
  analyzeMangaPage: jest.fn(async () => ({ ok: true })),
  analyzeChapterPage: jest.fn(async () => ({ ok: true })),
  testGeneratedPlugin: jest.fn(async () => ({ ok: true })),
};
jest.mock('../../plugins/PluginAutoGenerator', () => mockPluginAutoGen);
jest.mock('../../plugins/PluginCodeGenerator', () => ({ generate: jest.fn(() => '//') }));
jest.mock('../../plugins/PluginValidator', () => jest.fn().mockImplementation(() => ({ validate: () => ({ isValid: true }) })));
jest.mock('../../platform/connectors', () => ({}));

const mockScheduleUpsert = jest.fn((v) => v);
jest.mock('../../workflow/workflowEngine', () => ({
  WorkflowEngine: jest.fn().mockImplementation(() => ({
    run: jest.fn(async () => {}),
    resume: jest.fn(async () => {}),
    stop: jest.fn(() => true),
    getRun: jest.fn(() => null),
  })),
}));
jest.mock('../../workflow/workflowScheduler', () => ({
  WorkflowScheduler: jest.fn().mockImplementation(() => ({
    start: jest.fn(),
    stop: jest.fn(),
    upsertSchedule: (...args) => mockScheduleUpsert(...args),
    syncWorkflowGraph: jest.fn(() => true),
  })),
}));
jest.mock('../../workflow/adapters', () => ({
  createAdapters: jest.fn(() => ({})),
}));

const mockHttpsRequest = jest.fn();
jest.mock('https', () => ({
  request: (...args) => mockHttpsRequest(...args),
}));

const mockUpdater = {
  checkForUpdate: jest.fn(async () => ({ hasUpdate: false })),
  downloadUpdate: jest.fn(async () => ''),
  installUpdate: jest.fn(async () => ({ ok: true })),
};
jest.mock('../../platform/connectors/api-clients/updater', () => mockUpdater);

jest.mock('../../platform/storage/brandingStorage', () => ({
  getBrandingConfig: jest.fn(() => ({ appName: 'App', iconType: 'default' })),
  saveBrandingConfig: jest.fn((v) => ({ appName: v?.appName || 'App', iconType: 'default' })),
  resetBrandingConfig: jest.fn(() => ({ appName: 'App', iconType: 'default' })),
  resolveNativeIcon: jest.fn(() => ({ isEmpty: () => true })),
}));

const { registerWindowIpc } = require('../../../ipc/window');
const { registerPluginsIpc } = require('../../../ipc/plugins');
const { registerPipelineIpc } = require('../../../ipc/translate/pipelineIpc');
const { registerWorkflowIpc, stopWorkflowScheduler } = require('../../../ipc/workflow');
const { registerSettingsIpc } = require('../../../ipc/settings');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Mission 76 — Core IPC Hardening (window / plugins / pipelineIpc / workflow / settings)', () => {
  const tempDirs = [];

  beforeEach(() => {
    mockHandlers.clear();
    mockListeners.clear();
    mockShowOpenDialog.mockReset().mockResolvedValue({ canceled: true, filePaths: [] });
    mockShowSaveDialog.mockReset().mockResolvedValue({ canceled: true, filePath: '' });
    mockShellOpenPath.mockReset().mockResolvedValue('');
    mockShellOpenExternal.mockReset().mockResolvedValue();
    mockShellShowItemInFolder.mockReset();
    mockJsPluginManager.importFromUrl.mockClear();
    mockJsPluginManager.enablePlugin.mockClear();
    mockJsPluginManager.restoreFromBackup.mockClear();
    mockPluginAutoGen.analyzeMangaPage.mockClear();
    mockPluginAutoGen.analyzeChapterPage.mockClear();
    mockScheduleUpsert.mockClear();
    mockHttpsRequest.mockReset();
    mockUpdater.checkForUpdate.mockClear();
    mockUpdater.installUpdate.mockClear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    stopWorkflowScheduler();
    while (tempDirs.length) {
      const d = tempDirs.pop();
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch (_) {}
    }
  });

  afterAll(() => {
    fs.rmSync(mockTmpRoot, { recursive: true, force: true });
  });

  describe('window IPC hardening', () => {
    test('blocks unsafe shell:openPath extensions/symlinks/relative, credentialed openExternal, and symlink manga folders', async () => {
      const dir = makeTempDir('m76-win-');
      const outside = makeTempDir('m76-win-out-');
      tempDirs.push(dir, outside);

      const symSh = path.join(dir, 'run.sh');
      fs.writeFileSync(symSh, 'echo pwn');
      const linkTarget = path.join(outside, 'doc.pdf');
      fs.writeFileSync(linkTarget, 'pdf');
      const symPdf = path.join(dir, 'sym.pdf');
      fs.symlinkSync(linkTarget, symPdf);
      fs.symlinkSync(outside, path.join(dir, 'SymManga'));

      registerWindowIpc({
        getMainWindow: () => null,
        readSettings: () => ({}),
        writeSettings: jest.fn(),
        getChapterFolderSettings: () => ({}),
      });

      expect(await mockHandlers.get('shell:openPath')({}, './rel.pdf')).toMatchObject({ ok: false });
      expect(await mockHandlers.get('shell:openPath')({}, symSh)).toMatchObject({ ok: false });
      expect(await mockHandlers.get('shell:openPath')({}, symPdf)).toMatchObject({ ok: false });
      expect(await mockHandlers.get('shell:openPath')({}, 'smb://evil/share')).toMatchObject({ ok: false });
      expect(mockShellOpenPath).not.toHaveBeenCalled();

      expect(await mockHandlers.get('shell:showItemInFolder')({}, './rel.txt')).toMatchObject({ ok: false });
      expect(mockShellShowItemInFolder).not.toHaveBeenCalled();

      expect(await mockHandlers.get('shell:openExternal')({}, 'https://user:pass@example.com')).toMatchObject({ ok: false });
      expect(await mockHandlers.get('shell:openExternal')({}, 'https://example.com\r\n')).toMatchObject({ ok: false });
      expect(mockShellOpenExternal).not.toHaveBeenCalled();

      expect(
        await mockHandlers.get('shell:openMangaFolder')({}, { baseSaveDir: dir, mangaTitle: 'SymManga' })
      ).toMatchObject({ ok: false });
      expect(mockShellOpenPath).not.toHaveBeenCalled();
    });
  });

  describe('plugins IPC hardening', () => {
    test('blocks SSRF URLs, traversal/NUL pluginIds, symlink zip restores, and huge inline source', async () => {
      const dir = makeTempDir('m76-plug-');
      const outside = makeTempDir('m76-plug-out-');
      tempDirs.push(dir, outside);

      const outsideZip = path.join(outside, 'p.zip');
      fs.writeFileSync(outsideZip, 'pk');
      const symZip = path.join(dir, 'sym.zip');
      fs.symlinkSync(outsideZip, symZip);

      registerPluginsIpc({});

      for (const badUrl of ['file:///etc/passwd', 'http://127.0.0.1/p.js', 'http://169.254.169.254/p.js', 'https://u:p@example.com/p.js']) {
        expect(await mockHandlers.get('plugin:importFromUrl')({}, { url: badUrl })).toMatchObject({ ok: false });
        expect(await mockHandlers.get('plugin:analyzeMangaPage')({}, { url: badUrl })).toMatchObject({ ok: false });
      }
      expect(mockJsPluginManager.importFromUrl).not.toHaveBeenCalled();
      expect(mockPluginAutoGen.analyzeMangaPage).not.toHaveBeenCalled();

      expect(await mockHandlers.get('plugin:enable')({}, { pluginId: '../evil' })).toMatchObject({ ok: false });
      expect(await mockHandlers.get('plugin:disable')({}, { pluginId: 'a/b' })).toMatchObject({ ok: false });
      expect(await mockHandlers.get('plugin:delete')({}, { pluginId: 'p\0' })).toMatchObject({ ok: false });
      expect(mockJsPluginManager.enablePlugin).not.toHaveBeenCalled();

      expect(await mockHandlers.get('plugin:restoreFromBackup')({}, { zipPath: './rel.zip' })).toMatchObject({ ok: false });
      expect(await mockHandlers.get('plugin:restoreFromBackup')({}, { zipPath: symZip })).toMatchObject({ ok: false });
      expect(mockJsPluginManager.restoreFromBackup).not.toHaveBeenCalled();

      expect(
        await mockHandlers.get('plugin:generateAndInstall')({}, { customSource: 'x'.repeat(1024 * 1024 + 10) })
      ).toMatchObject({ ok: false });
    });
  });

  describe('translate pipelineIpc hardening', () => {
    test('translate:translateChapter refuses non-image files, symlinks, SVG data URLs; runDetection strips __proto__', async () => {
      const dir = makeTempDir('m76-pipe-');
      const outside = makeTempDir('m76-pipe-out-');
      tempDirs.push(dir, outside);

      const txtFile = path.join(dir, 'secret.txt');
      fs.writeFileSync(txtFile, 'top-secret');
      const realPng = path.join(outside, 'secret.png');
      fs.writeFileSync(realPng, 'png');
      const symPng = path.join(dir, 'sym.png');
      fs.symlinkSync(realPng, symPng);

      const mockRunDetection = jest.fn(async () => []);
      const mockTranslateChapter = jest.fn(async () => []);
      registerPipelineIpc({
        ipc_context: {},
        getPipeline: () => ({
          runDetection: mockRunDetection,
          translateChapter: mockTranslateChapter,
        }),
        getActivePipeline: () => null,
        getWebContents: () => null,
      });

      await expect(
        mockHandlers.get('translate:translateChapter')({}, {
          imagePaths: [txtFile, symPng, './rel.png'],
          imageItems: [{ dataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' }],
        })
      ).rejects.toThrow(/Không tìm thấy dữ liệu ảnh hợp lệ/);
      expect(mockTranslateChapter).not.toHaveBeenCalled();

      const pollutedSettings = JSON.parse('{"__proto__":{"polluted":"yes"},"threshold":0.5}');
      await mockHandlers.get('translate:runDetection')(
        {},
        {
          imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
          overrideSettings: pollutedSettings,
        }
      );
      const passedSettings = mockRunDetection.mock.calls[0][1];
      expect(Object.prototype.hasOwnProperty.call(passedSettings, '__proto__')).toBe(false);
      expect({}.polluted).toBeUndefined();
      expect(passedSettings.threshold).toBe(0.5);
    });
  });

  describe('workflow IPC hardening', () => {
    test('rejects CRLF/whitespace tokens before https.request, rejects control chars in resume, and strips __proto__ in scheduleUpsert', async () => {
      registerWorkflowIpc({});

      const badTok1 = await mockHandlers.get('workflow:testGoogleDriveToken')(
        {},
        { accessToken: 'ya29.abc\r\nX-Injected: 1' }
      );
      const badTok2 = await mockHandlers.get('workflow:testGoogleDriveToken')(
        {},
        { accessToken: 'ya29.abc def' }
      );
      expect(badTok1.ok).toBe(false);
      expect(badTok2.ok).toBe(false);
      expect(mockHttpsRequest).not.toHaveBeenCalled();

      expect(
        await mockHandlers.get('workflow:resume')({}, { runId: 'r1\nforged', fromNodeId: 'n1' })
      ).toMatchObject({ ok: false });

      const pollutedSched = JSON.parse('{"__proto__":{"polluted":"yes"},"workflowId":"wf1","cron":"0 * * * *"}');
      await mockHandlers.get('workflow:scheduleUpsert')({}, pollutedSched);
      const savedSched = mockScheduleUpsert.mock.calls[0][0];
      expect(Object.prototype.hasOwnProperty.call(savedSched, '__proto__')).toBe(false);
      expect({}.polluted).toBeUndefined();
      expect(savedSched.workflowId).toBe('wf1');
    });
  });

  describe('settings IPC hardening', () => {
    test('validates savedDownloadPath, caps backup & branding sizes, blocks symlink pickIconFile, and guards explicit update URL/path', async () => {
      const dir = makeTempDir('m76-set-');
      const outside = makeTempDir('m76-set-out-');
      tempDirs.push(dir, outside);

      const writeSettings = jest.fn();
      registerSettingsIpc({
        getMainWindow: () => null,
        getDefaultMangaSaveDir: () => dir,
        readSettings: () => ({}),
        writeSettings,
        getChapterFolderSettings: () => ({}),
      });

      await mockHandlers.get('app:setSavedDownloadPath')({}, './rel-downloads');
      await mockHandlers.get('app:setSavedDownloadPath')({}, `${dir}\0evil`);
      expect(writeSettings).not.toHaveBeenCalled();

      const bigBackup = await mockHandlers.get('backup:writeAutoBackup')({}, 'x'.repeat(20 * 1024 * 1024 + 10));
      expect(bigBackup.ok).toBe(false);

      const bigIcon = await mockHandlers.get('branding:set')({}, { iconBase64: Buffer.alloc(5 * 1024 * 1024 + 10).toString('base64') });
      expect(bigIcon.ok).toBe(false);

      const secretPng = path.join(outside, 'secret.png');
      fs.writeFileSync(secretPng, 'png');
      const symPng = path.join(dir, 'sym.png');
      fs.symlinkSync(secretPng, symPng);
      mockShowOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [symPng] });
      expect(await mockHandlers.get('branding:pickIconFile')({})).toMatchObject({ ok: false });

      expect(
        await mockHandlers.get('update:check')({}, { versionJsonUrl: 'http://127.0.0.1/ver.json' })
      ).toMatchObject({ ok: false });
      expect(mockUpdater.checkForUpdate).not.toHaveBeenCalled();

      expect(
        await mockHandlers.get('update:install')({}, { filePath: symPng })
      ).toMatchObject({ ok: false });
      expect(mockUpdater.installUpdate).not.toHaveBeenCalled();
    });
  });
});
