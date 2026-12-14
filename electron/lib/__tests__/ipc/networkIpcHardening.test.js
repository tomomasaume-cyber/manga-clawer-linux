const fs = require('fs');
const os = require('os');
const path = require('path');

const mockHandlers = new Map();
const mockListeners = new Map();
const mockRemovedHandlers = [];
const mockRemovedListeners = [];
const mockTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'net-ipc-test-'));

jest.mock('electron', () => ({
  app: {
    getPath: jest.fn(() => mockTmpRoot),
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
}));

const mockTestConnector = jest.fn();
const mockLoadConnector = jest.fn(async () => ({ ok: true }));
const mockFetchBulkScan = jest.fn(async () => ({ ok: true, items: [] }));
const mockDownloadChapter = jest.fn(async () => ({ ok: true }));

jest.mock('../../platform/connectors', () => ({
  listConnectors: jest.fn(() => []),
  detectSiteIdFromUrl: jest.fn(() => null),
  get: jest.fn(() => null),
  load: (...args) => mockLoadConnector(...args),
  clampLatestUpdatesListingPage: jest.fn((p) => Number(p) || 1),
  fetchLatestUpdates: jest.fn(async () => ({ ok: true, results: [] })),
  fetchBulkScan: (...args) => mockFetchBulkScan(...args),
  downloadChapter: (...args) => mockDownloadChapter(...args),
  testConnector: (...args) => mockTestConnector(...args),
}));

jest.mock('../../platform/cookies/cookieManager', () => ({
  getEffectiveCookie: jest.fn(() => ''),
  set: jest.fn(() => ({ ok: true })),
  delete: jest.fn(() => ({ ok: true })),
  getStatus: jest.fn(() => ({})),
  setCookieSendEnabled: jest.fn(() => ({ ok: true })),
}));

const mockOpenLoginPopupAndGetCookies = jest.fn(async () => []);
jest.mock('../../platform/cookies/cookieExtractor', () => ({
  openLoginPopupAndGetCookies: (...args) => mockOpenLoginPopupAndGetCookies(...args),
}));

jest.mock('../../download/bandwidthLimiter', () => ({
  globalBandwidthLimiter: {
    getLimitKBps: jest.fn(() => 0),
    setLimitKBps: jest.fn((v) => Number(v) || 0),
    getSpeedBytesPerSec: jest.fn(() => 0),
  },
}));

jest.mock('../../download/bulkScanSessionStore', () => ({
  readAll: jest.fn(() => ({})),
  saveSession: jest.fn(() => ({ ok: true })),
}));

const mockDownloadImageWithRetry = jest.fn(async () => ({ ok: true }));
jest.mock('../../download/connector/connectorDownloadUtils', () => ({
  downloadImageWithRetry: (...args) => mockDownloadImageWithRetry(...args),
}));

jest.mock('../../platform/connectors/services/mangadexService', () => ({
  fetchCovers: jest.fn(async () => ({ ok: true, covers: [] })),
}));

const mockExportAllPlugins = jest.fn(async () => '/tmp/plugins.zip');
jest.mock('../../plugins/JsPluginManager', () => ({
  initialize: jest.fn(async () => {}),
  getInstalledPlugins: jest.fn(() => []),
  importFromFile: jest.fn(async () => ({ ok: true })),
  importFromUrl: jest.fn(async () => ({ ok: true })),
  confirmPendingReplacement: jest.fn(async () => ({ ok: true })),
  enablePlugin: jest.fn(async () => {}),
  disablePlugin: jest.fn(async () => {}),
  deletePlugin: jest.fn(async () => {}),
  updatePlugin: jest.fn(async () => ({ ok: true })),
  exportAllPlugins: (...args) => mockExportAllPlugins(...args),
  restoreFromBackup: jest.fn(async () => []),
  getPluginSource: jest.fn(async () => ''),
  _importSource: jest.fn(async () => ({ success: true, metadata: { id: 'p1' } })),
}));

const mockAnalyzeMangaPage = jest.fn(async () => ({ ok: true }));
const mockAnalyzeChapterPage = jest.fn(async () => ({ ok: true }));
jest.mock('../../plugins/PluginAutoGenerator', () => ({
  analyzeMangaPage: (...args) => mockAnalyzeMangaPage(...args),
  analyzeChapterPage: (...args) => mockAnalyzeChapterPage(...args),
  testGeneratedPlugin: jest.fn(async () => ({ ok: true })),
}));

jest.mock('../../plugins/PluginCodeGenerator', () => ({
  generate: jest.fn(() => '// plugin'),
}));

jest.mock('../../plugins/PluginValidator', () => {
  return jest.fn().mockImplementation(() => ({
    validate: jest.fn(() => ({ isValid: true })),
  }));
});

const { registerDownloadIpc } = require('../../../ipc/download');
const { registerPluginsIpc } = require('../../../ipc/plugins');
const { registerCookiesIpc } = require('../../../ipc/cookies');

function makeDownloadCtx() {
  return {
    setAbortRequested: jest.fn(),
    isAbortRequested: jest.fn(() => false),
    sendLog: jest.fn(),
    sendDownloadProgress: jest.fn(),
    getChapterFolderSettings: jest.fn(() => ({})),
    readSettings: jest.fn(() => ({})),
    writeSettings: jest.fn(),
  };
}

describe('Network IPC Hardening (download / plugins / cookies)', () => {
  beforeEach(() => {
    mockHandlers.clear();
    mockListeners.clear();
    mockRemovedHandlers.length = 0;
    mockRemovedListeners.length = 0;
    mockTestConnector.mockReset();
    mockLoadConnector.mockClear();
    mockFetchBulkScan.mockClear();
    mockDownloadChapter.mockClear();
    mockDownloadImageWithRetry.mockReset().mockResolvedValue({ ok: true });
    mockExportAllPlugins.mockReset().mockResolvedValue('/tmp/plugins.zip');
    mockAnalyzeMangaPage.mockReset().mockResolvedValue({ ok: true });
    mockAnalyzeChapterPage.mockReset().mockResolvedValue({ ok: true });
    mockOpenLoginPopupAndGetCookies.mockReset().mockResolvedValue([]);
  });

  afterAll(() => {
    fs.rmSync(mockTmpRoot, { recursive: true, force: true });
  });

  describe('registerDownloadIpc', () => {
    test('calls removeHandler and removeAllListeners for idempotent re-registration', () => {
      registerDownloadIpc(makeDownloadCtx());
      expect(mockRemovedListeners).toContain('manga:abortDownload');
      expect(mockRemovedHandlers).toContain('download:getBandwidthLimit');
      expect(mockRemovedHandlers).toContain('app:testConnector');
      expect(mockRemovedHandlers).toContain('manga:fetchBulkScan');
      expect(mockRemovedHandlers).toContain('manga:downloadChapter');
    });

    test('app:testConnector aborts prior controller on same siteId and skips destroyed sender', async () => {
      registerDownloadIpc(makeDownloadCtx());
      const signals = [];
      let resolveFirst;
      mockTestConnector
        .mockImplementationOnce((_siteId, _domain, onProgress, signal) => {
          signals.push(signal);
          onProgress('probe', 'running', 10);
          return new Promise((res) => {
            resolveFirst = res;
          });
        })
        .mockImplementationOnce(async (_siteId, _domain, onProgress, signal) => {
          signals.push(signal);
          onProgress('probe', 'ok', 20);
          return { ok: true, steps: {} };
        });

      const destroyedSender = {
        isDestroyed: jest.fn(() => true),
        send: jest.fn(() => {
          throw new Error('destroyed sender');
        }),
      };

      const p1 = mockHandlers.get('app:testConnector')(
        { sender: destroyedSender },
        { siteId: 'siteA' }
      );
      const p2 = mockHandlers.get('app:testConnector')(
        { sender: destroyedSender },
        { siteId: 'siteA' }
      );

      expect(signals[0].aborted).toBe(true);
      resolveFirst({ ok: false, aborted: true, steps: {} });
      await Promise.all([p1, p2]);
      expect(destroyedSender.send).not.toHaveBeenCalled();
    });

    test('manga:fetchBulkScan rejects empty siteId and skips destroyed sender', async () => {
      registerDownloadIpc(makeDownloadCtx());

      const emptyRes = await mockHandlers.get('manga:fetchBulkScan')({}, { siteId: '   ' });
      expect(emptyRes.ok).toBe(false);
      expect(mockFetchBulkScan).not.toHaveBeenCalled();

      const destroyedSender = {
        isDestroyed: jest.fn(() => true),
        send: jest.fn(),
      };
      mockFetchBulkScan.mockImplementationOnce(async (_siteId, opts) => {
        opts.onProgress?.({ page: 1 });
        return { ok: true, items: [] };
      });
      await mockHandlers.get('manga:fetchBulkScan')(
        { sender: destroyedSender },
        { siteId: 'mangadex', maxPages: 1 }
      );
      expect(destroyedSender.send).not.toHaveBeenCalled();
    });

    test('handles null payloads on manga:load, manga:fetchMangadexCovers, and manga:downloadChapter', async () => {
      registerDownloadIpc(makeDownloadCtx());

      await expect(mockHandlers.get('manga:load')({}, null)).resolves.toMatchObject({ ok: false });
      await expect(mockHandlers.get('manga:fetchMangadexCovers')({}, null)).resolves.toMatchObject({ ok: false });
      await expect(mockHandlers.get('manga:downloadChapter')({}, null)).resolves.toMatchObject({ ok: false });

      const destroyedSender = {
        isDestroyed: jest.fn(() => true),
        send: jest.fn(() => {
          throw new Error('closed');
        }),
      };
      mockDownloadChapter.mockImplementationOnce(async (_site, opts) => {
        opts.onChapterTotal?.(10);
        opts.onPageDownloaded?.('001.jpg', 0, 10);
        return { ok: true };
      });
      await mockHandlers.get('manga:downloadChapter')(
        { sender: destroyedSender },
        {
          site: 'mangadex',
          mangaTitle: 'Test',
          chapterUrl: 'https://example.com/ch1',
          baseSaveDir: mockTmpRoot,
          streamRequestId: 'stream-1',
        }
      );
      expect(destroyedSender.send).not.toHaveBeenCalled();
    });

    test('manga:downloadMangadexCovers guards null payload and prevents path traversal in _covers', async () => {
      registerDownloadIpc(makeDownloadCtx());

      await expect(mockHandlers.get('manga:downloadMangadexCovers')({}, null)).resolves.toMatchObject({ ok: false });

      const res = await mockHandlers.get('manga:downloadMangadexCovers')(
        {},
        {
          directory: mockTmpRoot,
          mangaTitle: 'Test Series',
          covers: [
            {
              id: '../evil-id',
              volume: '../../outside',
              fileName: 'cover.png/../../escape.exe',
              urlOriginal: 'https://uploads.mangadex.org/covers/1/a.png',
            },
            {
              id: 'missing-url',
              fileName: 'b.jpg',
            },
          ],
        }
      );

      expect(res.ok).toBe(true);
      expect(res.successCount).toBe(1);
      expect(res.errorCount).toBe(1);
      expect(mockDownloadImageWithRetry).toHaveBeenCalledTimes(1);
      const writtenPath = mockDownloadImageWithRetry.mock.calls[0][1];
      const resolvedCoversDir = path.resolve(res.coversFolder);
      expect(path.resolve(writtenPath).startsWith(resolvedCoversDir + path.sep)).toBe(true);
      expect(path.basename(writtenPath)).not.toContain('..');
    });
  });

  describe('registerPluginsIpc', () => {
    test('calls removeHandler and handles null payloads & non-Error throws safely', async () => {
      registerPluginsIpc({});
      expect(mockRemovedHandlers).toContain('plugin:list');
      expect(mockRemovedHandlers).toContain('plugin:importFromUrl');
      expect(mockRemovedHandlers).toContain('plugin:generateAndInstall');

      await expect(mockHandlers.get('plugin:importFromUrl')({}, null)).resolves.toMatchObject({ ok: false });
      await expect(mockHandlers.get('plugin:confirmReplacement')({}, null)).resolves.toMatchObject({ ok: false });
      await expect(mockHandlers.get('plugin:enable')({}, null)).resolves.toMatchObject({ ok: false });
      await expect(mockHandlers.get('plugin:disable')({}, null)).resolves.toMatchObject({ ok: false });
      await expect(mockHandlers.get('plugin:delete')({}, null)).resolves.toMatchObject({ ok: false });
      await expect(mockHandlers.get('plugin:update')({}, null)).resolves.toMatchObject({ ok: false });
      await expect(mockHandlers.get('plugin:restoreFromBackup')({}, null)).resolves.toMatchObject({ ok: false });
      await expect(mockHandlers.get('plugin:getSource')({}, null)).resolves.toMatchObject({ ok: false });

      mockExportAllPlugins.mockRejectedValueOnce('string-failure');
      await expect(mockHandlers.get('plugin:exportAll')({})).resolves.toEqual({
        ok: false,
        error: 'string-failure',
      });
    });

    test('skips destroyed sender in plugin:analyzeMangaPage and plugin:analyzeChapterPage', async () => {
      registerPluginsIpc({});
      const destroyedSender = {
        isDestroyed: jest.fn(() => true),
        send: jest.fn(),
      };

      mockAnalyzeMangaPage.mockImplementationOnce(async (_url, opts) => {
        opts.onProgress?.({ step: 'fetch' });
        return { ok: true };
      });
      mockAnalyzeChapterPage.mockImplementationOnce(async (_url, _base, opts) => {
        opts.onProgress?.({ step: 'parse' });
        return { ok: true };
      });

      await mockHandlers.get('plugin:analyzeMangaPage')({ sender: destroyedSender }, { url: 'https://example.com' });
      await mockHandlers.get('plugin:analyzeChapterPage')({ sender: destroyedSender }, { chapterUrl: 'https://example.com/1' });
      expect(destroyedSender.send).not.toHaveBeenCalled();
    });
  });

  describe('registerCookiesIpc', () => {
    test('calls removeHandler and validates targetUrl in cookie:extractCloudflare', async () => {
      registerCookiesIpc({});
      expect(mockRemovedHandlers).toContain('cookie:set');
      expect(mockRemovedHandlers).toContain('cookie:extractCloudflare');

      await expect(mockHandlers.get('cookie:extractCloudflare')({}, null)).resolves.toMatchObject({ ok: false });
      await expect(mockHandlers.get('cookie:extractCloudflare')({}, { targetUrl: 'http://' })).resolves.toMatchObject({ ok: false });
      await expect(mockHandlers.get('cookie:extractCloudflare')({}, { targetUrl: 'javascript:alert(1)' })).resolves.toMatchObject({ ok: false });
      await expect(mockHandlers.get('cookie:extractCloudflare')({}, { targetUrl: 'file:///etc/passwd' })).resolves.toMatchObject({ ok: false });
      expect(mockOpenLoginPopupAndGetCookies).not.toHaveBeenCalled();

      mockOpenLoginPopupAndGetCookies.mockRejectedValueOnce('cf-failed');
      await expect(
        mockHandlers.get('cookie:extractCloudflare')({}, { targetUrl: 'https://example.com/login' })
      ).resolves.toEqual({ ok: false, error: 'cf-failed' });
    });
  });
});
