'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const cheerio = require('cheerio');

const MAIN_PATH = path.resolve(__dirname, '../../../main.js');
const PRELOAD_PATH = path.resolve(__dirname, '../../../preload.js');

function loadMainWithElectronMock(userDataDir, tempDir) {
  let mod;
  jest.isolateModules(() => {
    jest.doMock('electron', () => ({
      app: {
        getPath: (name) => {
          if (name === 'userData') return userDataDir;
          if (name === 'temp') return tempDir;
          if (name === 'downloads') return tempDir;
          return tempDir;
        },
        requestSingleInstanceLock: () => false,
        quit: jest.fn(),
        commandLine: { appendSwitch: jest.fn() },
        on: jest.fn(),
        whenReady: jest.fn(() => Promise.resolve()),
        isPackaged: true,
        dock: null,
      },
      BrowserWindow: Object.assign(jest.fn(), { getAllWindows: () => [] }),
      protocol: { registerSchemesAsPrivileged: jest.fn() },
      session: {
        defaultSession: {
          setPermissionRequestHandler: jest.fn(),
          webRequest: { onBeforeSendHeaders: jest.fn() },
          getUserAgent: () => 'Mozilla/5.0',
        },
      },
      shell: { openExternal: jest.fn(), trashItem: jest.fn() },
      screen: { getAllDisplays: () => [] },
      Tray: jest.fn(),
      Menu: { buildFromTemplate: jest.fn() },
      nativeImage: {
        createFromPath: () => ({ isEmpty: () => true }),
        createEmpty: () => ({ isEmpty: () => true }),
      },
    }));
    mod = require(MAIN_PATH);
  });
  return mod;
}

describe('Mission 84 — electron/main.js hardening', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm84-main-'));
  });

  afterEach(() => {
    delete process.env.MISSION84_SAFE_TEST_KEY;
    delete process.env.MISSION84_CTRL_VAL;
    jest.restoreAllMocks();
    jest.resetModules();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test('source enforces strict mode, sandbox/webSecurity, webview block, and permission handler', () => {
    const src = fs.readFileSync(MAIN_PATH, 'utf8');
    expect(src.startsWith("'use strict';")).toBe(true);
    expect(src).toContain('sandbox: true');
    expect(src).toContain('webSecurity: true');
    expect(src).toContain('allowRunningInsecureContent: false');
    expect(src).toContain("will-attach-webview");
    expect(src).toContain('event.preventDefault()');
    expect(src).toContain('setPermissionRequestHandler');
  });

  test('loadProjectEnvFile blocks symlinks, oversized files, dangerous keys, and control chars', () => {
    const userData = path.join(tmpRoot, 'userdata');
    const tempDir = path.join(tmpRoot, 'temp');
    fs.mkdirSync(userData, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const mainMod = loadMainWithElectronMock(userData, tempDir);
    expect(typeof mainMod.loadProjectEnvFile).toBe('function');

    // 1. Symlinked .env must be ignored
    const realTarget = path.join(tmpRoot, 'real.env');
    const symEnv = path.join(tmpRoot, 'sym.env');
    fs.writeFileSync(realTarget, 'MISSION84_SAFE_TEST_KEY=from_symlink\n', 'utf8');
    fs.symlinkSync(realTarget, symEnv);
    mainMod.loadProjectEnvFile(symEnv);
    expect(process.env.MISSION84_SAFE_TEST_KEY).toBeUndefined();

    // 2. Oversized .env (> 64 KiB) must be ignored
    const bigEnv = path.join(tmpRoot, 'big.env');
    fs.writeFileSync(
      bigEnv,
      `MISSION84_SAFE_TEST_KEY=from_big\n# ${'A'.repeat(70 * 1024)}\n`,
      'utf8',
    );
    mainMod.loadProjectEnvFile(bigEnv);
    expect(process.env.MISSION84_SAFE_TEST_KEY).toBeUndefined();

    // 3. Dangerous keys & control-char values blocked, safe key allowed
    const origNodeOpts = process.env.NODE_OPTIONS;
    const origElectronRunAsNode = process.env.ELECTRON_RUN_AS_NODE;
    delete process.env.NODE_OPTIONS;
    delete process.env.ELECTRON_RUN_AS_NODE;
    const validEnv = path.join(tmpRoot, 'safe.env');
    fs.writeFileSync(
      validEnv,
      [
        'NODE_OPTIONS=--require=/tmp/evil.js',
        'ELECTRON_RUN_AS_NODE=1',
        'LD_PRELOAD=/tmp/evil.so',
        'DYLD_INSERT_LIBRARIES=/tmp/evil.dylib',
        'MISSION84_CTRL_VAL=bad\x00value',
        'MISSION84_SAFE_TEST_KEY=hello_world',
      ].join('\n'),
      'utf8',
    );
    try {
      mainMod.loadProjectEnvFile(validEnv);
      expect(process.env.NODE_OPTIONS).toBeUndefined();
      expect(process.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
      expect(process.env.LD_PRELOAD).toBeUndefined();
      expect(process.env.DYLD_INSERT_LIBRARIES).toBeUndefined();
      expect(process.env.MISSION84_CTRL_VAL).toBeUndefined();
      expect(process.env.MISSION84_SAFE_TEST_KEY).toBe('hello_world');
    } finally {
      if (origNodeOpts !== undefined) process.env.NODE_OPTIONS = origNodeOpts;
      if (origElectronRunAsNode !== undefined) process.env.ELECTRON_RUN_AS_NODE = origElectronRunAsNode;
    }
  });

  test('resolveMangaRootForRead and isAllowedCbzTempPath reject control chars, relative paths, and symlinks', () => {
    const userData = path.join(tmpRoot, 'userdata');
    const tempDir = path.join(tmpRoot, 'temp');
    fs.mkdirSync(userData, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const mainMod = loadMainWithElectronMock(userData, tempDir);

    const realDir = path.join(tmpRoot, 'real-manga');
    const symDir = path.join(tmpRoot, 'sym-manga');
    fs.mkdirSync(realDir, { recursive: true });
    fs.symlinkSync(realDir, symDir);

    expect(mainMod.resolveMangaRootForRead(tmpRoot, 'Manga\0', '')).toBeNull();
    expect(mainMod.resolveMangaRootForRead(tmpRoot, 'Manga', 'relative/path')).toBeNull();
    expect(mainMod.resolveMangaRootForRead('', '', symDir)).toBeNull();
    expect(mainMod.resolveMangaRootForRead('', '', realDir)).toBe(path.resolve(realDir));

    const cbzRoot = path.join(tempDir, 'manga-crawler-cbz');
    fs.mkdirSync(cbzRoot, { recursive: true });
    const cbzReal = path.join(cbzRoot, 'ok-session');
    const cbzSym = path.join(cbzRoot, 'sym-session');
    fs.mkdirSync(cbzReal, { recursive: true });
    fs.symlinkSync(realDir, cbzSym);

    expect(mainMod.isAllowedCbzTempPath(`${cbzReal}\0evil`)).toBe(false);
    expect(mainMod.isAllowedCbzTempPath(cbzSym)).toBe(false);
    expect(mainMod.isAllowedCbzTempPath(cbzReal)).toBe(true);
  });
});

describe('Mission 84 — electron/preload.js hardening', () => {
  afterEach(() => {
    delete Object.prototype.polluted;
    jest.restoreAllMocks();
    jest.resetModules();
  });

  function loadPreloadWithMock() {
    const exposed = {};
    const listeners = new Map();
    const invoke = jest.fn(async () => ({ ok: true }));
    const on = jest.fn((ch, fn) => {
      if (!listeners.has(ch)) listeners.set(ch, new Set());
      listeners.get(ch).add(fn);
    });
    const removeListener = jest.fn((ch, fn) => {
      listeners.get(ch)?.delete(fn);
    });

    jest.isolateModules(() => {
      jest.doMock('electron', () => ({
        contextBridge: {
          exposeInMainWorld: (name, obj) => {
            exposed[name] = obj;
          },
        },
        ipcRenderer: {
          invoke,
          send: jest.fn(),
          sendSync: jest.fn(),
          on,
          removeListener,
        },
        webFrame: { getZoomFactor: () => 1 },
      }));
      require(PRELOAD_PATH);
    });

    return { exposed, invoke, listeners };
  }

  test('source enforces strict mode, freezes exposed API, validates channels, and guards option spreads', () => {
    const src = fs.readFileSync(PRELOAD_PATH, 'utf8');
    expect(src.startsWith("'use strict';")).toBe(true);
    expect(src).toContain('ALLOWED_EVENT_CHANNELS');
    expect(src).toContain('Object.freeze(api)');

    const { exposed, invoke, listeners } = loadPreloadWithMock();
    expect(Object.isFrozen(exposed.electronAPI)).toBe(true);

    const maliciousOpts = JSON.parse('{"site":"evil","url":"http://127.0.0.1","extra":42,"__proto__":{"polluted":true}}');
    exposed.electronAPI.loadManga('safeSite', 'https://good.example/m', maliciousOpts);
    expect(Object.prototype.polluted).toBeUndefined();
    expect(invoke).toHaveBeenLastCalledWith('manga:load', {
      extra: 42,
      site: 'safeSite',
      url: 'https://good.example/m',
    });

    // Array opts ignored
    exposed.electronAPI.analyzeMangaPage('https://good.example/m', ['bad']);
    expect(invoke).toHaveBeenLastCalledWith('plugin:analyzeMangaPage', {
      url: 'https://good.example/m',
    });

    exposed.electronAPI.analyzeChapterPage('https://good.example/c1', 'https://good.example', {
      chapterUrl: 'http://127.0.0.1',
      baseUrl: 'http://127.0.0.1',
      referer: 'https://good.example',
    });
    expect(invoke).toHaveBeenLastCalledWith('plugin:analyzeChapterPage', {
      referer: 'https://good.example',
      chapterUrl: 'https://good.example/c1',
      baseUrl: 'https://good.example',
    });

    exposed.electronAPI.gdriveFetchSeriesMetadata('series-1', { seriesId: 'hijack', force: true });
    expect(invoke).toHaveBeenLastCalledWith('gdrive:fetchSeriesMetadata', {
      force: true,
      seriesId: 'series-1',
    });

    // Renderer callback throwing does not crash listener dispatch
    exposed.electronAPI.subscribeMangaLog(() => {
      throw new Error('renderer crash');
    });
    const fns = [...listeners.get('manga:log')];
    expect(() => fns[0]({}, { msg: 'hi' })).not.toThrow();
  });
});

describe('Mission 84 — PluginAutoGenerator hardening', () => {
  const autoGen = require('../../plugins/PluginAutoGenerator');

  test('rejects CRLF headers, private redirect targets, and caps oversized HTML', async () => {
    const mockFetch = jest.fn(async (targetUrl, opts) => {
      expect(opts.cookie).toBeUndefined();
      expect(opts.referer).not.toMatch(/[\r\n]/);
      return {
        ok: true,
        html: `<html><h1>Title</h1>${'x'.repeat(5 * 1024 * 1024 + 500)}</html>`,
        finalUrl: targetUrl,
      };
    });

    const okRes = await autoGen._fetchPageHtml('https://pub.example/manga/1', {
      cookie: 'a=1\r\nX-Injected: yes',
      referer: 'https://pub.example/\r\nEvil: 1',
      fetchHtmlImpl: mockFetch,
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.html.length).toBeLessThanOrEqual(5 * 1024 * 1024);

    // Private finalUrl redirect must fail
    const ssrfRes = await autoGen._fetchPageHtml('https://pub.example/redirect', {
      fetchHtmlImpl: async () => ({
        ok: true,
        html: '<html>secret</html>',
        finalUrl: 'http://127.0.0.1:9222/json',
      }),
    });
    expect(ssrfRes.ok).toBe(false);
  });

  test('_extractDomains, _extractLinksFromSelection, analyzeMangaPage, and analyzeChapterPage strip unsafe URLs', async () => {
    const $ = cheerio.load(`
      <html>
        <img src="http://127.0.0.1:8080/a.jpg" />
        <img src="http://169.254.169.254/latest.png" />
        <img src="http://localhost/b.png" />
        <img src="https://cdn.pub.example/ok.jpg" />
        <a href="JavaScript:void(0)">JS</a>
        <a href="DATA:text/html,hi">Data</a>
        <a href="https://pub.example/ch1">Chapter 1</a>
      </html>
    `);

    const domains = autoGen._extractDomains($, 'pub.example', 'http://127.0.0.1/cover.jpg');
    expect(domains).toEqual(['pub.example', 'cdn.pub.example']);

    const links = autoGen._extractLinksFromSelection($, $('a'), 'https://pub.example/');
    expect(links).toEqual([{ title: 'Chapter 1', url: 'https://pub.example/ch1' }]);

    const mangaRes = await autoGen.analyzeMangaPage('https://spa.pub.example/series/test', {
      skipLatestProbe: true,
      fetchHtmlImpl: async () => ({ ok: true, html: '<html><h1>SPA Manga</h1></html>' }),
      browserSnifferImpl: async () => ({
        ok: true,
        renderedHtml: '<html><h1>SPA Manga</h1></html>',
        apiResponses: [
          {
            url: 'http://127.0.0.1:8080/internal/chapters',
            json: {
              chapters: [
                { title: 'Ch 1', url: 'http://127.0.0.1:8080/c1' },
                { title: 'Ch 2', url: 'https://spa.pub.example/c2' },
              ],
            },
          },
        ],
        renderedLinks: [],
      }),
    });
    expect(mangaRes.ok).toBe(true);
    expect(mangaRes.detected.chapterApi).toBeNull();
    expect(mangaRes.siteInfo.domains).not.toContain('127.0.0.1');

    const chRes = await autoGen.analyzeChapterPage(
      'https://spa.pub.example/series/test/ch-1',
      'http://127.0.0.1/evil-ref',
      {
        fetchHtmlImpl: async (_url, opts) => {
          expect(opts.referer).not.toContain('127.0.0.1');
          return {
            ok: true,
            html: '<html><img src="http://127.0.0.1/secret.jpg"><img src="https://cdn.spa.pub.example/1.jpg"><img src="https://cdn.spa.pub.example/2.jpg"></html>',
          };
        },
        enableBrowserSniffer: false,
      },
    );
    expect(chRes.ok).toBe(true);
    expect(chRes.extraDomains).not.toContain('127.0.0.1');
    expect(chRes.extraDomains).toContain('cdn.spa.pub.example');
  });
});

describe('Mission 84 — PluginCodeGenerator hardening', () => {
  const codeGen = require('../../plugins/PluginCodeGenerator');
  const PluginValidator = require('../../plugins/PluginValidator');

  test('sanitizes domains, baseUrl, urlTemplates, control chars, and prototype-safe seen maps', () => {
    const source = codeGen.generate({
      siteInfo: {
        id: 'safe_test',
        name: 'Safe\x07Test',
        baseUrl: 'javascript:alert(1)',
        hostname: '127.0.0.1',
        domains: ['127.0.0.1', 'localhost', '169.254.169.254', 'evil.com/path', '*.wild.com', 'pub.example'],
      },
      detected: {
        titleSelector: 'h1',
        coverSelector: 'meta[property="og:image"]',
        chapterSelector: 'a.chap',
        chapterStrategy: 'api-json',
        chapterApi: {
          urlTemplate: 'http://127.0.0.1:9222/api/chapters',
          arrayPath: 'data',
          urlField: 'url',
        },
        imageStrategy: 'api-json',
        imageApi: {
          urlTemplate: 'http://169.254.169.254/latest/meta-data',
          arrayPath: 'images',
        },
        imageSelector: '#reader img',
        latestUpdates: {
          detected: true,
          pageUrlTemplate: 'http://localhost:8080/latest?page={page}',
          itemSelector: '.item',
          linkSelector: 'a',
        },
      },
    });

    expect(source).toContain("baseUrl: 'https://pub.example'");
    expect(source).not.toContain('javascript:alert(1)');
    expect(source).not.toContain('127.0.0.1');
    expect(source).not.toContain('169.254.169.254');
    expect(source).not.toContain('localhost');
    expect(source).not.toContain('*.wild.com');
    expect(source).not.toContain('\x07');
    expect(source).toContain('Object.prototype.hasOwnProperty.call');

    const validation = new PluginValidator().validate(source);
    expect(validation.isValid).toBe(true);
  });

  test('_escapeString escapes all ASCII control characters cleanly', () => {
    const escaped = codeGen._escapeString('a\x00b\x07c\x1bd\x7fe');
    expect(escaped).toBe('a\\0b\\x07c\\x1bd\\x7fe');
  });
});

describe('Mission 84 — spaJsonAnalyzer hardening', () => {
  const analyzer = require('../../plugins/spaJsonAnalyzer');

  test('blocks private/loopback/IPv4-mapped hosts, credentials, control chars, and prototype keys', () => {
    expect(analyzer.findChapterArrayInJson(JSON.parse('{"__proto__":{"chapters":[{"title":"Ch 1","url":"https://spa.example/c1"},{"title":"Ch 2","url":"https://spa.example/c2"}]}}'), 'https://spa.example/m')).toBeNull();

    // Mixed public + private chapter URLs: only public URL retained
    const chRes = analyzer.findChapterArrayInJson(
      {
        chapters: [
          { title: 'Evil 1', url: 'http://127.0.0.1:8080/c1' },
          { title: 'Evil 2', url: 'http://169.254.169.254/c2' },
          { title: 'Evil 3', url: 'http://[::ffff:127.0.0.1]/c3' },
          { title: 'Evil 4', url: 'https://user:pass@spa.example/c4' },
          { title: 'Evil 5', url: 'https://spa.example/c5\r\n' },
          { title: 'Chapter 1', url: 'https://spa.example/c1' },
          { title: 'Chapter 2', url: 'https://spa.example/c2' },
        ],
      },
      'https://spa.example/manga',
    );
    expect(chRes).not.toBeNull();
    expect(chRes.chapters.map((c) => c.url)).toEqual([
      'https://spa.example/c1',
      'https://spa.example/c2',
    ]);

    // inferApiUrlTemplate / inferChapterApiUrlTemplate return null on private/unsafe URLs
    expect(analyzer.inferApiUrlTemplate('http://127.0.0.1/api?page=1', 'https://spa.example/m')).toBeNull();
    expect(analyzer.inferApiUrlTemplate('http://[::ffff:127.0.0.1]/api?page=1', 'https://spa.example/m')).toBeNull();
    expect(analyzer.inferChapterApiUrlTemplate('http://169.254.169.254/api/ch1', 'https://spa.example/m/ch1')).toBeNull();

    // Case-variant JavaScript: and control-char href ignored in pagination
    const $ = cheerio.load(`
      <div class="pagination">
        <a href="JavaScript:void(0)">2</a>
        <a href="/manga?page=3&#10;">3</a>
      </div>
    `);
    expect(analyzer.detectHtmlChapterPagination($, 'https://spa.example/manga').detected).toBe(false);
  });
});
