'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// Shared mock hooks controlled per test
const mockElectronWindows = [];
const mockBrowserWindowCtor = jest.fn(function MockBrowserWindow(config) {
  const listeners = new Map();
  const webContentsListeners = new Map();
  let windowOpenHandler = null;

  const win = {
    config,
    destroyed: false,
    loadedUrl: null,
    userAgent: null,
    isDestroyed: jest.fn(() => win.destroyed),
    destroy: jest.fn(() => {
      win.destroyed = true;
    }),
    focus: jest.fn(),
    on: jest.fn((event, handler) => {
      listeners.set(event, handler);
    }),
    emit: (event, ...args) => {
      const handler = listeners.get(event);
      if (handler) return handler(...args);
    },
    loadURL: jest.fn((url) => {
      win.loadedUrl = url;
      return Promise.resolve();
    }),
    webContents: {
      setUserAgent: jest.fn((ua) => {
        win.userAgent = ua;
      }),
      setWindowOpenHandler: jest.fn((fn) => {
        windowOpenHandler = fn;
      }),
      getWindowOpenHandler: () => windowOpenHandler,
      on: jest.fn((event, handler) => {
        webContentsListeners.set(event, handler);
      }),
      emitWebContentsEvent: (event, ...args) => {
        const handler = webContentsListeners.get(event);
        if (handler) return handler(...args);
      },
      executeJavaScript: jest.fn(async (code) => {
        if (code === 'document.title') return 'Normal Page';
        if (String(code).includes('cf-browser-verification')) return false;
        return '<html>ok</html>';
      }),
      session: {
        cookies: {
          set: jest.fn(async () => {}),
        },
      },
    },
  };

  mockElectronWindows.push(win);
  return win;
});

jest.mock('electron', () => ({
  BrowserWindow: mockBrowserWindowCtor,
  app: { userAgentFallback: 'MockUA/1.0' },
  Notification: Object.assign(jest.fn(() => ({ show: jest.fn() })), {
    isSupported: () => false,
  }),
}));

const mockAxiosPost = jest.fn();
const mockAxiosPut = jest.fn();
jest.mock('axios', () => ({
  post: (...args) => mockAxiosPost(...args),
  put: (...args) => mockAxiosPut(...args),
}));

const { createDeliveryAdapters } = require('../../workflow/adapters/deliveryAdapters');
const { KindleAuthSession } = require('../../export/kindle/KindleAuthSession');
const { prepareKindleFiles } = require('../../export/kindle/prepareKindleFiles');
const { createSyncService } = require('../../gdrive/gdriveSyncService');
const { emptyState } = require('../../gdrive/gdriveIndexStore');
const { createFakeDrive, sampleLibrary } = require('../gdrive/fakeDrive');
const { runBrowserWindow } = require('../../platform/renderedFetch');

describe('Mission 46 hardening', () => {
  const tempDirs = [];

  function makeTempDir(prefix = 'm46-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    mockElectronWindows.length = 0;
    mockBrowserWindowCtor.mockClear();
    mockAxiosPost.mockReset();
    mockAxiosPut.mockReset();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('deliveryAdapters', () => {
    test('trash_cleanup rejects filesystem root without invoking safeTrashFolderOrFile', async () => {
      const safeTrashFolderOrFile = jest.fn(async () => {});
      const adapters = createDeliveryAdapters({ safeTrashFolderOrFile });
      const fsRoot = path.parse(process.cwd()).root;

      await expect(
        adapters.trash_cleanup({ data: { targetDir: fsRoot } }, {})
      ).rejects.toThrow(/root|gốc/i);

      expect(safeTrashFolderOrFile).not.toHaveBeenCalled();
    });

    test('trash_cleanup does not touch sibling book whose directory only shares a string prefix', async () => {
      const base = makeTempDir('m46-trash-');
      const targetDir = path.join(base, 'manga');
      const siblingDir = path.join(base, 'manga-backup');
      fs.mkdirSync(targetDir, { recursive: true });
      fs.mkdirSync(siblingDir, { recursive: true });

      const siblingBook = path.join(siblingDir, 'book.cbz');
      fs.writeFileSync(siblingBook, 'keep-me');

      const safeTrashFolderOrFile = jest.fn(async () => {});
      const adapters = createDeliveryAdapters({ safeTrashFolderOrFile });

      const res = await adapters.trash_cleanup(
        { data: { targetDir, preserveBookFiles: true } },
        { book_file: { path: siblingBook } }
      );

      expect(safeTrashFolderOrFile).toHaveBeenCalledWith(path.resolve(targetDir));
      expect(fs.existsSync(siblingBook)).toBe(true);
      expect(res.book_file.path).toBe(siblingBook);
    });

    test('upload_google_drive desktop_sync rejects copying a directory into a nested subdirectory of itself', async () => {
      const base = makeTempDir('m46-selfnest-');
      const sourceDir = path.join(base, 'album');
      const nestedSyncDir = path.join(sourceDir, 'nested-sync');
      fs.mkdirSync(nestedSyncDir, { recursive: true });
      fs.writeFileSync(path.join(sourceDir, '01.jpg'), 'img');

      const adapters = createDeliveryAdapters({ safeTrashFolderOrFile: jest.fn() });

      await expect(
        adapters.upload_google_drive(
          { data: { uploadMode: 'desktop_sync', syncFolderPath: nestedSyncDir } },
          { images_dir: sourceDir }
        )
      ).rejects.toThrow(/nằm bên trong|thư mục nguồn|inside/i);
    });

    test('upload_google_drive api_token rejects untrusted non-googleapis upload Location (SSRF guard)', async () => {
      const base = makeTempDir('m46-gdrive-ssrf-');
      const bookFile = path.join(base, 'book.cbz');
      fs.writeFileSync(bookFile, 'PK\x03\x04dummy-cbz-bytes');

      mockAxiosPost.mockResolvedValue({
        status: 200,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
      });

      const adapters = createDeliveryAdapters({ safeTrashFolderOrFile: jest.fn() });

      await expect(
        adapters.upload_google_drive(
          { data: { uploadMode: 'api_token', accessToken: 'ya29.test-token' } },
          { book_file: { path: bookFile } }
        )
      ).rejects.toThrow(/googleapis\.com|Upload Session URL|không hợp lệ/i);

      expect(mockAxiosPut).not.toHaveBeenCalled();
    });

    test('upload_google_drive api_token passes timeouts and accepts trusted googleapis.com Location', async () => {
      const base = makeTempDir('m46-gdrive-ok-');
      const bookFile = path.join(base, 'book.cbz');
      fs.writeFileSync(bookFile, 'PK\x03\x04dummy-cbz-bytes');

      mockAxiosPost.mockResolvedValue({
        status: 200,
        headers: { location: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc' },
      });
      mockAxiosPut.mockResolvedValue({
        status: 200,
        data: { id: 'file_123' },
      });

      const adapters = createDeliveryAdapters({ safeTrashFolderOrFile: jest.fn() });

      const res = await adapters.upload_google_drive(
        { data: { uploadMode: 'api_token', accessToken: 'ya29.test-token' } },
        { book_file: { path: bookFile } }
      );

      expect(res.signal.fileId).toBe('file_123');
      expect(mockAxiosPost.mock.calls[0][2].timeout).toEqual(expect.any(Number));
      expect(mockAxiosPut.mock.calls[0][2].timeout).toEqual(expect.any(Number));
    });
  });

  describe('KindleAuthSession', () => {
    function makeMockElectronForKindle() {
      const sesFetch = jest.fn(async () => ({ ok: true, text: async () => '' }));
      const electron = {
        session: {
          fromPartition: jest.fn(() => ({
            setUserAgent: jest.fn(),
            fetch: sesFetch,
            cookies: { get: jest.fn(async () => []) },
            clearStorageData: jest.fn(async () => {}),
          })),
        },
        BrowserWindow: mockBrowserWindowCtor,
      };
      return { electron, sesFetch };
    }

    test('fetch rejects non-HTTPS and malformed URLs without sending cookies', async () => {
      const { electron, sesFetch } = makeMockElectronForKindle();
      const auth = new KindleAuthSession(electron);

      expect(() => auth.fetch('http://www.amazon.com/sendtokindle')).toThrow(/HTTPS/i);
      expect(() => auth.fetch('file:///etc/passwd')).toThrow(/HTTPS/i);
      expect(() => auth.fetch('not-a-valid-url')).toThrow();
      expect(sesFetch).not.toHaveBeenCalled();

      await expect(auth.fetch('https://www.amazon.com/sendtokindle', null)).resolves.toMatchObject({ ok: true });
      expect(sesFetch).toHaveBeenCalledTimes(1);
    });

    test('login configures sandbox, denies popups, and blocks non-Amazon/non-HTTPS navigation', async () => {
      const { electron } = makeMockElectronForKindle();
      const auth = new KindleAuthSession(electron);

      const loginPromise = auth.login();
      expect(mockElectronWindows).toHaveLength(1);
      const win = mockElectronWindows[0];

      expect(win.config.webPreferences.sandbox).toBe(true);
      expect(win.webContents.setWindowOpenHandler).toHaveBeenCalledTimes(1);
      expect(win.webContents.getWindowOpenHandler()({ url: 'https://evil.example/popup' })).toEqual({ action: 'deny' });

      const blockedHttp = { preventDefault: jest.fn() };
      win.webContents.emitWebContentsEvent('will-navigate', blockedHttp, 'http://www.amazon.com/ap/signin');
      expect(blockedHttp.preventDefault).toHaveBeenCalledTimes(1);

      const blockedEvil = { preventDefault: jest.fn() };
      win.webContents.emitWebContentsEvent('will-navigate', blockedEvil, 'https://evil.example/phish');
      expect(blockedEvil.preventDefault).toHaveBeenCalledTimes(1);

      const allowedAmazon = { preventDefault: jest.fn() };
      win.webContents.emitWebContentsEvent('will-navigate', allowedAmazon, 'https://www.amazon.com/ap/signin');
      expect(allowedAmazon.preventDefault).not.toHaveBeenCalled();

      const allowedCloudfront = { preventDefault: jest.fn() };
      win.webContents.emitWebContentsEvent('will-navigate', allowedCloudfront, 'https://d123abc.cloudfront.net/login');
      expect(allowedCloudfront.preventDefault).not.toHaveBeenCalled();

      await win.emit('closed');
      await expect(loginPromise).resolves.toBe(false);
    });
  });

  describe('prepareKindleFiles', () => {
    test('handles null/undefined params and null deps without throwing', async () => {
      await expect(prepareKindleFiles(null)).resolves.toEqual({
        ok: false,
        error: expect.any(String),
      });
      await expect(prepareKindleFiles(undefined)).resolves.toEqual({
        ok: false,
        error: expect.any(String),
      });

      const outDir = makeTempDir('m46-kindle-prep-');
      await expect(
        prepareKindleFiles(
          { format: 'pdf', chapters: [], absoluteMangaDir: '/tmp/x', outputDir: outDir },
          null
        )
      ).resolves.toEqual({
        ok: false,
        error: expect.any(String),
      });
    });

    test('blocks single-part rename from escaping outputDir if safePdfBaseName returns traversal', async () => {
      const outDir = makeTempDir('m46-kindle-out-');
      const parentDir = path.dirname(outDir);
      const leakedName = `m46-escaped-${Date.now()}`;
      const generatedFile = path.join(outDir, 'Manga - Part 01.pdf');
      fs.writeFileSync(generatedFile, '%PDF-1.4 mock');

      let isolatedResult;
      jest.isolateModules(() => {
        jest.doMock('../../export/exportPdf', () => ({
          exportChaptersToPdf: jest.fn(async () => [generatedFile]),
          safePdfBaseName: jest.fn(() => `../${leakedName}`),
        }));
        jest.doMock('../../export/exportEpub', () => ({
          exportChaptersToEpub: jest.fn(async () => []),
          safeEpubBaseName: jest.fn((t) => t),
        }));
        const { prepareKindleFiles: isolatedPrepare } = require('../../export/kindle/prepareKindleFiles');
        isolatedResult = isolatedPrepare({
          absoluteMangaDir: '/tmp/manga',
          mangaTitle: 'Test',
          chapters: [{ title: 'Ch 1' }],
          outputDir: outDir,
          format: 'pdf',
        });
      });

      const res = await isolatedResult;
      const escapedTarget = path.join(parentDir, `${leakedName}.pdf`);
      try {
        expect(res.ok).toBe(true);
        expect(fs.existsSync(escapedTarget)).toBe(false);
        expect(res.files).toEqual([generatedFile]);
      } finally {
        if (fs.existsSync(escapedTarget)) fs.unlinkSync(escapedTarget);
      }
    });
  });

  describe('gdriveSyncService', () => {
    function setupSyncService() {
      let saved = null;
      const store = {
        load: () => (saved ? JSON.parse(JSON.stringify(saved)) : emptyState()),
        save: (s) => {
          saved = JSON.parse(JSON.stringify(s));
        },
      };
      const api = createFakeDrive(sampleLibrary());
      const svc = createSyncService({ api, store, now: () => 1000, emit: () => {} });
      return { svc };
    }

    test('handles null options/arguments safely without TypeError', async () => {
      const { svc } = setupSyncService();

      expect(svc.addSource(null)).toEqual({ ok: false, error: 'invalid' });
      expect(() => svc.removeSource('nonexistent', null)).not.toThrow();
      await expect(svc.sync(null)).resolves.toMatchObject({ ok: true });
      expect(() => svc.buildExportPayload(null)).not.toThrow();

      const validPayload = svc.buildExportPayload({ sourceIds: [], name: 'Empty' }).payload;
      expect(() => svc.importCatalog(validPayload, null)).not.toThrow();
    });

    test('prevents Object.prototype reads and prototype pollution via setAccess and importCatalog', () => {
      const { svc } = setupSyncService();
      svc.addSource({ type: 'root', input: 'ROOTFOLDER01' });

      // setAccess must ignore dangerous keys
      svc.setAccess('__proto__', 'ok');
      svc.setAccess('constructor', 'ok');
      expect(Object.prototype.state).toBeUndefined();

      // importCatalog rejects unsafe catalogId and skips __proto__/constructor metadata keys
      const { payload } = svc.buildExportPayload({ sourceIds: ['root:ROOTFOLDER01'], name: 'Lib' });
      const badCatalogPayload = JSON.parse(JSON.stringify(payload));
      badCatalogPayload.manifest.catalogId = '__proto__';
      expect(() => svc.importCatalog(badCatalogPayload)).toThrow(/catalogId|invalid/i);

      const pollutedMetaPayload = JSON.parse(JSON.stringify(payload));
      pollutedMetaPayload.metadata = JSON.parse(
        '{"__proto__":{"title":"pwned"},"constructor":{"title":"pwned"},"safe_id":{"title":"Safe","updatedAt":123}}'
      );
      svc.importCatalog(pollutedMetaPayload);

      const metaState = svc.getState().metadata;
      expect(Object.prototype.hasOwnProperty.call(metaState, '__proto__')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(metaState, 'constructor')).toBe(false);
      expect(metaState.safe_id).toMatchObject({ title: 'Safe' });
      expect({}.title).toBeUndefined();
    });
  });

  describe('renderedFetch', () => {
    test('rejects non-HTTP(S) URLs and non-function on_ready before instantiating BrowserWindow', async () => {
      await expect(runBrowserWindow('file:///etc/passwd', () => 'ok')).rejects.toThrow(/http/i);
      await expect(runBrowserWindow('javascript:alert(1)', () => 'ok')).rejects.toThrow(/http/i);
      await expect(runBrowserWindow('not-a-url', () => 'ok')).rejects.toThrow();
      await expect(runBrowserWindow('https://example.com', null)).rejects.toThrow(/on_ready|function/i);
      expect(mockBrowserWindowCtor).not.toHaveBeenCalled();
    });

    test('sets sandbox: true, denies popups, and handles null options', async () => {
      const promise = runBrowserWindow(
        'https://example.com/chapter-1',
        async () => 'rendered-result',
        null
      );

      // Flush setupCookiesAndLoad microtasks so loadURL + event listeners attach
      await new Promise((r) => setTimeout(r, 20));
      expect(mockElectronWindows).toHaveLength(1);
      const win = mockElectronWindows[0];

      expect(win.config.webPreferences.sandbox).toBe(true);
      expect(win.webContents.setWindowOpenHandler).toHaveBeenCalledTimes(1);
      expect(win.webContents.getWindowOpenHandler()({ url: 'https://evil.example' })).toEqual({ action: 'deny' });

      // Override waitAfterLoad quickly by emitting did-finish-load (waitAfterLoad default = 2000ms unless overridden)
      // For this test pass small waitAfterLoad in a second run, and close first cleanly
      await expect(
        Promise.race([
          promise,
          new Promise((_, rej) => setTimeout(() => rej(new Error('noop-race')), 10)),
        ])
      ).rejects.toThrow('noop-race');

      // Destroy first window via did-fail-load so no open handle remains
      win.webContents.emitWebContentsEvent('did-fail-load', {}, -2, 'ERR_ABORTED');
      await expect(promise).rejects.toThrow(/Failed to load/i);

      const quickPromise = runBrowserWindow(
        'https://example.com/chapter-2',
        async () => 'fast-ok',
        { timeout: 5000, waitAfterLoad: 0 }
      );
      await new Promise((r) => setTimeout(r, 10));
      const win2 = mockElectronWindows[1];
      await win2.webContents.emitWebContentsEvent('did-finish-load');
      await expect(quickPromise).resolves.toBe('fast-ok');
    });
  });
});
