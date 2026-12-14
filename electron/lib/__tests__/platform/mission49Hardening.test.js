'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const mockWindows = [];
const mockBrowserWindow = jest.fn(function MockBrowserWindow(config) {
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
    loadURL: jest.fn((u) => {
      win.loadedUrl = u;
      return Promise.resolve();
    }),
    webContents: {
      setUserAgent: jest.fn(),
      setWindowOpenHandler: jest.fn((fn) => {
        windowOpenHandler = fn;
      }),
      getWindowOpenHandler: () => windowOpenHandler,
      executeJavaScript: jest.fn(async () => 'extracted-ok'),
      on: jest.fn((ev, cb) => {
        wcListeners.set(ev, cb);
      }),
      emitWc: (ev, ...args) => {
        const cb = wcListeners.get(ev);
        if (cb) return cb(...args);
      },
    },
  };

  mockWindows.push(win);
  return win;
});

jest.mock('electron', () => ({
  BrowserWindow: mockBrowserWindow,
  app: { userAgentFallback: 'MockUA/1.0' },
}));

const { renderAndExtract } = require('../../platform/browserRenderer');
const {
  downloadCoverIfNeeded,
  downloadImageToFile,
} = require('../../download/connector/connectorDownloadUtils');
const { scanRenameTree } = require('../../export/rename/scanRenameTree');
const { createDownloadQueue, safeFileName } = require('../../gdrive/gdriveDownloadQueue');
const {
  listLocalMangaUnderSaveDir,
  listLocalMangaUnderSaveDirAsync,
} = require('../../library/listLocalMangaLibrary');

describe('Mission 49 hardening', () => {
  const tempDirs = [];
  const origFetch = global.fetch;

  function makeTempDir(prefix = 'm49-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    global.fetch = origFetch;
    mockWindows.length = 0;
    mockBrowserWindow.mockClear();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('browserRenderer', () => {
    test('rejects non-HTTP(S) URLs and non-function extractFn before constructing BrowserWindow', async () => {
      await expect(renderAndExtract('file:///etc/passwd', () => 1)).resolves.toMatchObject({ ok: false });
      await expect(renderAndExtract('javascript:alert(1)', () => 1)).resolves.toMatchObject({ ok: false });
      await expect(renderAndExtract('https://example.com', null)).resolves.toMatchObject({ ok: false });
      expect(mockBrowserWindow).not.toHaveBeenCalled();
    });

    test('configures sandbox: true, denies popups, handles null options, and destroys window on completion', async () => {
      const quickPromise = renderAndExtract('https://example.com/page', () => 'ok', {
        timeout: 5000,
        waitAfterLoad: 0,
      });
      expect(mockWindows).toHaveLength(1);
      const win = mockWindows[0];
      expect(win.config.webPreferences.sandbox).toBe(true);
      expect(win.webContents.setWindowOpenHandler).toHaveBeenCalledTimes(1);
      expect(win.webContents.getWindowOpenHandler()({ url: 'https://evil.example' })).toEqual({ action: 'deny' });

      win.webContents.emitWc('did-finish-load');
      await expect(quickPromise).resolves.toEqual({ ok: true, data: 'extracted-ok' });
      expect(win.destroy).toHaveBeenCalled();

      // Null options must not crash and failure must still destroy window
      const nullOptsPromise = renderAndExtract('https://example.com/fail', () => 'ok', null);
      const win2 = mockWindows[1];
      win2.webContents.emitWc('did-fail-load', {}, -2, 'ERR_FAILED');
      await expect(nullOptsPromise).resolves.toMatchObject({ ok: false });
      expect(win2.destroy).toHaveBeenCalled();
    });
  });

  describe('connectorDownloadUtils', () => {
    test('downloadCoverIfNeeded blocks non-HTTP(S) schemes and handles null log safely', async () => {
      const base = makeTempDir('m49-cover-');
      global.fetch = jest.fn();

      await expect(
        downloadCoverIfNeeded('file:///etc/passwd', base, 'https://example.com', 'UA', null),
      ).resolves.toBeUndefined();
      expect(global.fetch).not.toHaveBeenCalled();
    });

    test('downloadImageToFile rejects file://, non-image data: URLs, empty filePath, and oversized responses', async () => {
      const base = makeTempDir('m49-imgdl-');
      const outPath = path.join(base, 'img.jpg');
      global.fetch = jest.fn();

      await expect(downloadImageToFile('file:///etc/passwd', outPath, {})).resolves.toMatchObject({ ok: false });
      await expect(
        downloadImageToFile('data:text/html;base64,PHNjcmlwdD4=', outPath, {}),
      ).resolves.toMatchObject({ ok: false });
      await expect(downloadImageToFile('https://example.com/a.jpg', '', {})).resolves.toMatchObject({ ok: false });
      expect(global.fetch).not.toHaveBeenCalled();
      expect(fs.existsSync(outPath)).toBe(false);

      global.fetch.mockResolvedValueOnce({
        ok: true,
        headers: { get: (k) => (k.toLowerCase() === 'content-length' ? '999999999' : null) },
        arrayBuffer: async () => new ArrayBuffer(16),
      });
      await expect(downloadImageToFile('https://example.com/huge.jpg', outPath, {})).resolves.toMatchObject({
        ok: false,
      });
      expect(fs.existsSync(outPath)).toBe(false);
    });
  });

  describe('scanRenameTree', () => {
    test('handles null/undefined input and skips empty/blank sourceFiles instead of resolving cwd', () => {
      expect(scanRenameTree(null)).toMatchObject({ ok: false, entries: [] });
      expect(scanRenameTree(undefined)).toMatchObject({ ok: false, entries: [] });
      expect(scanRenameTree({ sourceFiles: ['', null, '   '] })).toEqual({ ok: true, entries: [] });
    });

    test('skips symlinked directories pointing outside rootDir', () => {
      const base = makeTempDir('m49-renamescan-');
      const rootDir = path.join(base, 'manga');
      const outsideDir = path.join(base, 'outside');
      fs.mkdirSync(rootDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(rootDir, '01.jpg'), 'a');
      fs.writeFileSync(path.join(outsideDir, 'secret.jpg'), 'b');
      fs.symlinkSync(outsideDir, path.join(rootDir, 'linked'), 'dir');

      const res = scanRenameTree({ rootDir });
      expect(res.ok).toBe(true);
      expect(res.entries.map((e) => e.name)).toEqual(['01.jpg']);
    });
  });

  describe('gdriveDownloadQueue', () => {
    test('strips Unicode bidi override chars, clamps zero concurrency, and skips invalid enqueue items', async () => {
      expect(safeFileName('report\u202Egpj.exe')).toBe('reportgpj.exe');

      const download = jest.fn(async () => {});
      const q = createDownloadQueue({ download, concurrency: 0 });
      const base = makeTempDir('m49-gdq-');
      const validDest = path.join(base, 'vol1.cbz');
      const added = q.enqueue([null, {}, { fileId: '', destPath: validDest }, { fileId: 'f1', name: 'vol1.cbz', destPath: validDest }]);
      expect(added).toHaveLength(1);
      await new Promise((r) => setTimeout(r, 20));
      expect(download).toHaveBeenCalledTimes(1);
      expect(q.list()[0].status).toBe('done');
    });

    test('does not overwrite cancelled status to done if in-flight download resolves after cancel', async () => {
      let finishDownload;
      const download = jest.fn(
        () =>
          new Promise((resolve) => {
            finishDownload = resolve;
          }),
      );
      const base = makeTempDir('m49-gdq-cancel-');
      const q = createDownloadQueue({ download, concurrency: 1 });
      const [job] = q.enqueue([{ fileId: 'f1', name: 'a.cbz', destPath: path.join(base, 'a.cbz') }]);

      await new Promise((r) => setTimeout(r, 10));
      q.cancel(job.jobId);
      finishDownload();
      await new Promise((r) => setTimeout(r, 20));

      expect(q.list()[0].status).toBe('cancelled');
    });
  });

  describe('listLocalMangaLibrary', () => {
    test('returns empty list for empty/null/whitespace baseSaveDir instead of scanning process.cwd()', async () => {
      expect(listLocalMangaUnderSaveDir('')).toEqual([]);
      expect(listLocalMangaUnderSaveDir(null)).toEqual([]);
      expect(listLocalMangaUnderSaveDir('   ')).toEqual([]);
      await expect(listLocalMangaUnderSaveDirAsync('')).resolves.toEqual([]);
      await expect(listLocalMangaUnderSaveDirAsync('   ')).resolves.toEqual([]);
    });

    test('ignores symlinked manga folders pointing outside baseSaveDir in sync and async scans', async () => {
      const base = makeTempDir('m49-lib-');
      const saveDir = path.join(base, 'save');
      const outsideManga = path.join(base, 'outside-manga');
      const outsideChap = path.join(outsideManga, 'Chapter 1');
      fs.mkdirSync(saveDir, { recursive: true });
      fs.mkdirSync(outsideChap, { recursive: true });
      fs.writeFileSync(path.join(outsideChap, '01.jpg'), 'img');
      fs.symlinkSync(outsideManga, path.join(saveDir, 'linked-manga'), 'dir');

      expect(listLocalMangaUnderSaveDir(saveDir, true, 2, 0, { force: true })).toEqual([]);
      await expect(listLocalMangaUnderSaveDirAsync(saveDir, true, 2, 0, { force: true })).resolves.toEqual([]);
    });
  });
});
