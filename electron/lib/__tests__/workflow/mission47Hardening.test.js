'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const mockWindows = [];
const mockBrowserWindow = jest.fn(function MockBrowserWindow(config) {
  const winListeners = new Map();
  const wcListeners = new Map();
  let windowOpenHandler = null;

  const win = {
    config,
    destroyed: false,
    loadedUrl: null,
    isDestroyed: jest.fn(() => win.destroyed),
    destroy: jest.fn(() => {
      win.destroyed = true;
    }),
    close: jest.fn(() => {
      win.destroyed = true;
    }),
    setTitle: jest.fn(),
    loadURL: jest.fn((u) => {
      win.loadedUrl = u;
      return Promise.resolve();
    }),
    on: jest.fn((ev, cb) => {
      winListeners.set(ev, cb);
    }),
    emit: (ev, ...args) => {
      const cb = winListeners.get(ev);
      if (cb) return cb(...args);
    },
    webContents: {
      getURL: jest.fn(() => win.loadedUrl || 'https://example.com/'),
      setUserAgent: jest.fn(),
      setWindowOpenHandler: jest.fn((fn) => {
        windowOpenHandler = fn;
      }),
      getWindowOpenHandler: () => windowOpenHandler,
      executeJavaScript: jest.fn(async () => false),
      loadURL: jest.fn(),
      on: jest.fn((ev, cb) => {
        wcListeners.set(ev, cb);
      }),
      emitWc: (ev, ...args) => {
        const cb = wcListeners.get(ev);
        if (cb) return cb(...args);
      },
      session: {
        cookies: {
          get: jest.fn(async () => []),
          remove: jest.fn(async () => {}),
        },
      },
    },
  };

  mockWindows.push(win);
  return win;
});

jest.mock('electron', () => ({
  app: { userAgentFallback: 'MockUA/1.0' },
  BrowserWindow: mockBrowserWindow,
  session: {
    defaultSession: {
      webRequest: { onBeforeSendHeaders: jest.fn() },
      cookies: { get: jest.fn(async () => []), remove: jest.fn(async () => {}) },
    },
    fromPartition: jest.fn(() => ({
      webRequest: { onBeforeSendHeaders: jest.fn() },
      cookies: { get: jest.fn(async () => []), remove: jest.fn(async () => {}) },
    })),
  },
  Notification: Object.assign(jest.fn(() => ({ show: jest.fn() })), {
    isSupported: () => false,
  }),
}));

const {
  createSafeTrash,
  resolveDownloadConcurrency,
  trashSourceImagesDir,
} = require('../../workflow/adapters/adapterHelpers');
const { createExportAdapters } = require('../../workflow/adapters/exportAdapters');
const { createImageAdapters } = require('../../workflow/adapters/imageAdapters');
const { createTriggerAdapters } = require('../../workflow/adapters/triggerAdapters');
const {
  filterCookiesForTargetHost,
  openLoginPopupAndGetCookies,
} = require('../../platform/cookies/cookieExtractor');

describe('Mission 47 hardening', () => {
  const tempDirs = [];

  function makeTempDir(prefix = 'm47-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    mockWindows.length = 0;
    mockBrowserWindow.mockClear();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('adapterHelpers', () => {
    test('trashSourceImagesDir ignores sibling path sharing a string prefix and rejects filesystem root', async () => {
      const base = makeTempDir('m47-helpers-');
      const imagesDir = path.join(base, 'manga');
      const siblingDir = path.join(base, 'manga-out');
      fs.mkdirSync(imagesDir, { recursive: true });
      fs.mkdirSync(siblingDir, { recursive: true });

      const siblingBook = path.join(siblingDir, 'book.cbz');
      fs.writeFileSync(siblingBook, 'cbz-bytes');

      const trashed = [];
      const res = await trashSourceImagesDir(imagesDir, [siblingBook], async (p) => {
        trashed.push(p);
      });

      expect(trashed).toEqual([path.resolve(imagesDir)]);
      expect(fs.existsSync(siblingBook)).toBe(true);
      expect(res.generatedFiles).toEqual([siblingBook]);

      const fsRoot = path.parse(process.cwd()).root;
      const trashFn = jest.fn(async () => {});
      await expect(trashSourceImagesDir(fsRoot, [], trashFn)).rejects.toThrow(/root|gốc|nhạy cảm/i);
      expect(trashFn).not.toHaveBeenCalled();
    });

    test('createSafeTrash blocks critical OS system directories and resolveDownloadConcurrency handles null node', async () => {
      expect(() => resolveDownloadConcurrency(null, null)).not.toThrow();
      expect(resolveDownloadConcurrency(null, null)).toBeGreaterThanOrEqual(1);

      const safeTrash = createSafeTrash({ trashItem: jest.fn(async () => {}) });
      const sensitiveDir = ['/etc', '/usr', '/System'].find((p) => fs.existsSync(p));
      if (sensitiveDir) {
        await expect(safeTrash(sensitiveDir)).rejects.toThrow(/nhạy cảm|hệ thống/i);
      }
    });
  });

  describe('exportAdapters', () => {
    test('export_pdf propagates failure instead of writing dummy placeholder or trashing source images', async () => {
      const base = makeTempDir('m47-pdf-fail-');
      const imagesDir = path.join(base, 'manga_empty');
      const outDir = path.join(base, 'out');
      fs.mkdirSync(imagesDir, { recursive: true });
      fs.mkdirSync(outDir, { recursive: true });
      // Empty folder (no images) or mocked throwing exporter triggers failure
      const exportPdf = require('../../export/exportPdf');
      const origExport = exportPdf.exportChaptersToPdf;
      exportPdf.exportChaptersToPdf = async () => {
        throw new Error('simulated pdf failure');
      };

      const safeTrash = jest.fn(async () => {});
      const adapters = createExportAdapters({ ipc_context: {}, safeTrashFolderOrFile: safeTrash });
      try {
        await expect(
          adapters.export_pdf(
            { data: { outputDir: outDir, trashSourceAfterExport: true } },
            { images_dir: imagesDir, mangaTitle: 'Broken Book' },
          ),
        ).rejects.toThrow(/simulated pdf failure|PDF/i);

        expect(fs.existsSync(path.join(outDir, 'Broken Book.pdf'))).toBe(false);
        expect(safeTrash).not.toHaveBeenCalled();
        expect(fs.existsSync(imagesDir)).toBe(true);
      } finally {
        exportPdf.exportChaptersToPdf = origExport;
      }
    });

    test('export_cbz aborts cleanly without leaving partial .cbz or temp files behind', async () => {
      const base = makeTempDir('m47-cbz-abort-');
      const imagesDir = path.join(base, 'manga');
      const outDir = path.join(base, 'out');
      fs.mkdirSync(imagesDir, { recursive: true });
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(imagesDir, '001.jpg'), 'fake-img-bytes');

      const controller = new AbortController();
      controller.abort();

      const adapters = createExportAdapters({ ipc_context: {}, safeTrashFolderOrFile: jest.fn() });
      await expect(
        adapters.export_cbz(
          { data: { outputDir: outDir, packMode: 'singleVolume' } },
          { images_dir: imagesDir, mangaTitle: 'Aborted Comic' },
          () => {},
          controller.signal,
        ),
      ).rejects.toThrow(/hủy/i);

      expect(fs.readdirSync(outDir)).toEqual([]);
    });
  });

  describe('imageAdapters', () => {
    test('duplicate_cleaner blocks out-of-bounds paths from scanner in both trash and delete modes', async () => {
      const base = makeTempDir('m47-dup-');
      const imagesDir = path.join(base, 'manga');
      fs.mkdirSync(imagesDir, { recursive: true });
      const inBoundsA = path.join(imagesDir, 'a.jpg');
      const inBoundsB = path.join(imagesDir, 'b.jpg');
      const secretOutside = path.join(base, 'secret-outside.txt');
      fs.writeFileSync(inBoundsA, 'img1');
      fs.writeFileSync(inBoundsB, 'img2');
      fs.writeFileSync(secretOutside, 'top-secret');

      const dupScanner = require('../../export/image/duplicateImageScanner');
      const origFind = dupScanner.findDuplicatesInDirectory;
      dupScanner.findDuplicatesInDirectory = async () => ({
        duplicateGroups: [
          {
            hash: 'h1',
            files: [
              { fullPath: inBoundsA },
              { fullPath: inBoundsB },
              { fullPath: secretOutside },
            ],
          },
        ],
      });

      const trashedPaths = [];
      const adapters = createImageAdapters({
        ipc_context: {
          trashItem: async (p) => {
            trashedPaths.push(p);
          },
        },
      });

      try {
        await adapters.duplicate_cleaner(
          { data: { smartMode: false, minDuplicateCount: 2, action: 'trash' } },
          { images_dir: imagesDir, mangaTitle: 'Test' },
        );
        expect(trashedPaths).not.toContain(secretOutside);
        expect(fs.existsSync(secretOutside)).toBe(true);

        await adapters.duplicate_cleaner(
          { data: { smartMode: false, minDuplicateCount: 2, action: 'delete' } },
          { images_dir: imagesDir, mangaTitle: 'Test' },
        );
        expect(fs.existsSync(secretOutside)).toBe(true);
      } finally {
        dupScanner.findDuplicatesInDirectory = origFind;
      }
    });

    test('image_upscale inPlace rejects overwriting valid image with empty 0-byte temp output', async () => {
      const base = makeTempDir('m47-upscale-');
      const imagesDir = path.join(base, 'manga');
      fs.mkdirSync(imagesDir, { recursive: true });
      const origImg = path.join(imagesDir, '001.jpg');
      fs.writeFileSync(origImg, 'ORIGINAL-IMAGE-CONTENT');

      class FakeBinaryManager {
        isBinaryAvailable() {
          return true;
        }
      }
      class FakeUpscaleEngine {
        async upscaleBatch({ images }) {
          for (const task of images) {
            fs.writeFileSync(task.output, Buffer.alloc(0)); // 0-byte corrupted output
          }
          return { completed: 1, failed: 0 };
        }
        cancel() {}
      }

      const adapters = createImageAdapters({
        ipc_context: {
          BinaryManager: FakeBinaryManager,
          UpscaleEngine: FakeUpscaleEngine,
        },
      });

      await adapters.image_upscale(
        { data: { inPlace: true, engine: 'realesrgan', scale: 2 } },
        { images_dir: imagesDir, mangaTitle: 'Test' },
      );

      expect(fs.readFileSync(origImg, 'utf8')).toBe('ORIGINAL-IMAGE-CONTENT');
      const leftovers = fs.readdirSync(imagesDir).filter((f) => f.includes('.tmp_upscale'));
      expect(leftovers).toEqual([]);
    });
  });

  describe('triggerAdapters', () => {
    test('manual_trigger and manga_crawler reject non-HTTP(S) URLs before calling connector load', async () => {
      const loadSpy = jest.fn(async () => ({ ok: true, chapters: [{ title: 'Ch 1', url: 'https://x.com/1' }] }));
      const adapters = createTriggerAdapters({
        activeConnectors: { load: loadSpy, detectSiteIdFromUrl: () => null },
        ipc_context: {},
      });

      await expect(
        adapters.manual_trigger({ data: { defaultUrl: 'file:///etc/passwd' } }, {}),
      ).rejects.toThrow(/URL không hợp lệ|HTTP/i);

      await expect(
        adapters.manual_trigger({ data: { defaultUrl: 'javascript:alert(1)' } }, {}),
      ).rejects.toThrow(/URL không hợp lệ|HTTP/i);

      await expect(
        adapters.manga_crawler({ data: { defaultUrl: 'http://' } }, {}),
      ).rejects.toThrow(/URL không hợp lệ|HTTP/i);

      expect(loadSpy).not.toHaveBeenCalled();
    });

    test('folder_trigger rejects a regular file path instead of accepting it as images_dir', async () => {
      const base = makeTempDir('m47-folder-trig-');
      const regularFile = path.join(base, 'not-a-dir.txt');
      fs.writeFileSync(regularFile, 'text');

      const adapters = createTriggerAdapters({ activeConnectors: null, ipc_context: {} });
      await expect(
        adapters.folder_trigger({ data: { folderPath: regularFile } }, {}),
      ).rejects.toThrow(/thư mục/i);
    });
  });

  describe('cookieExtractor', () => {
    test('filterCookiesForTargetHost blocks unrelated suffix lookalike hosts while preserving subdomains', () => {
      const cookies = [
        { name: 'sid', value: 'secret', domain: 'example.com' },
        { name: 'sub', value: 'ok', domain: 'cdn.example.com' },
      ];
      const leaked = filterCookiesForTargetHost(cookies, 'https://notexample.com/');
      expect(leaked).toEqual([]);

      const kept = filterCookiesForTargetHost(cookies, 'https://sub.example.com/');
      expect(kept.map((c) => c.name)).toContain('sid');
    });

    test('openLoginPopupAndGetCookies enables sandbox, validates targetUrl, and blocks unsafe will-navigate', async () => {
      await expect(openLoginPopupAndGetCookies('file:///etc/passwd')).rejects.toThrow(/không hợp lệ/i);
      await expect(openLoginPopupAndGetCookies('http://')).rejects.toThrow(/không hợp lệ/i);

      const pending = openLoginPopupAndGetCookies('https://example.com/login');
      expect(mockWindows).toHaveLength(1);
      const popup = mockWindows[0];

      expect(popup.config.webPreferences.sandbox).toBe(true);

      const blockFile = { preventDefault: jest.fn() };
      popup.webContents.emitWc('will-navigate', blockFile, 'file:///etc/passwd');
      expect(blockFile.preventDefault).toHaveBeenCalledTimes(1);

      const blockJs = { preventDefault: jest.fn() };
      popup.webContents.emitWc('will-navigate', blockJs, 'javascript:alert(1)');
      expect(blockJs.preventDefault).toHaveBeenCalledTimes(1);

      const allowHttp = { preventDefault: jest.fn() };
      popup.webContents.emitWc('will-navigate', allowHttp, 'https://example.com/dashboard');
      expect(allowHttp.preventDefault).not.toHaveBeenCalled();

      popup.emit('close', { preventDefault: jest.fn() });
      await expect(pending).resolves.toMatchObject({ loginDetected: false });
    });
  });
});
