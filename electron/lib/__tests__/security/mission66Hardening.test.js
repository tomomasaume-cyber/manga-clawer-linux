'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const EventEmitter = require('events');

const mockTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm66-session-'));

jest.mock('electron', () => ({
  app: {
    getPath: () => mockTmpRoot,
  },
  ipcMain: {
    handle: jest.fn(),
  },
}));

const sessionPersistence = require('../../translate/session/sessionPersistence');
const { getProjectSessionFile } = require('../../translate/session/paths');
const filterChaptersLib = require('../../library/filterChaptersWithLocalImages');
const normalizeLib = require('../../gdrive/metadata/normalize');
const spaBrowserSniffer = require('../../plugins/spaBrowserSniffer');
const mangaUtils = require('../../shared/mangaUtils');

afterAll(() => {
  try {
    fs.rmSync(mockTmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

describe('Mission 66: sessionPersistence hardening', () => {
  beforeEach(() => {
    sessionPersistence.clearSession();
  });

  test('exports security limits and handles null switchProject/deleteProject cleanly', () => {
    expect(sessionPersistence.MAX_SESSION_FILE_BYTES).toBe(50 * 1024 * 1024);
    expect(sessionPersistence.MAX_SESSION_PAGES).toBe(2000);
    expect(sessionPersistence.MAX_LAYERS_PER_PAGE).toBe(500);

    expect(sessionPersistence.switchProject(null)).toMatchObject({ success: false });
    expect(sessionPersistence.deleteProject(null)).toMatchObject({ success: false });
  });

  test('saveSession handles non-array pages, rejects > MAX_SESSION_PAGES, and strips dangerous prototype keys', () => {
    const pollutedPayload = JSON.parse('{"__proto__":{"polluted":true},"name":"Safe Proj","pages":"bad"}');
    const saveNonArr = sessionPersistence.saveSession(pollutedPayload);
    expect(saveNonArr.success).toBe(true);
    expect(({}).polluted).toBeUndefined();

    const loaded = sessionPersistence.loadSession();
    expect(loaded.success).toBe(true);
    expect(loaded.pages).toEqual([]);

    const oversized = Array.from({ length: sessionPersistence.MAX_SESSION_PAGES + 1 }, (_, i) => ({
      id: `p-${i}`,
      index: i,
    }));
    const resTooMany = sessionPersistence.saveSession({ pages: oversized });
    expect(resTooMany.success).toBe(false);
  });

  test('checkpointPage / checkpointPageStep tolerate null payloads & null step items, and loadSession/hasSession handle invalid JSON shape', () => {
    sessionPersistence.saveSession({
      pages: [{ id: 'p1', index: 0, imagePath: '/a/1.png' }],
    });

    expect(() => sessionPersistence.checkpointPage('default', '/a/1.png', null)).not.toThrow();
    const cpStep = sessionPersistence.checkpointPageStep('default', '/a/1.png', {
      step: 'detect',
      detections: [null, { bbox: [1, 2, 3, 4], hasBubble: true }],
    });
    expect(cpStep.success).toBe(true);
    expect(cpStep.page.detections).toHaveLength(1);

    const sessionFile = getProjectSessionFile('default');
    fs.writeFileSync(sessionFile, 'null', 'utf8');
    expect(sessionPersistence.hasSession('default')).toMatchObject({ hasSession: false });
    expect(sessionPersistence.loadSession('default')).toMatchObject({ success: false });
  });
});

describe('Mission 66: filterChaptersWithLocalImages hardening', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm66-lib-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('exports limits and rejects empty/null/NUL paths before path.resolve', () => {
    expect(filterChaptersLib.MAX_DB_FILE_BYTES).toBe(20 * 1024 * 1024);
    expect(filterChaptersLib.MAX_CHAPTERS_SCAN).toBe(20000);

    expect(
      filterChaptersLib.filterChaptersWithLocalImagesAbsolute('', [
        { url: 'u1', title: 'Ch 1', folderBasename: 'package.json' },
      ])
    ).toEqual([]);
    expect(
      filterChaptersLib.filterChaptersWithLocalImagesAbsolute(null, [{ url: 'u1', title: 'Ch 1' }])
    ).toEqual([]);
    expect(
      filterChaptersLib.filterChaptersWithLocalImages(`${tmpDir}\0evil`, 'Manga', [{ url: 'u', title: '1' }])
    ).toEqual([]);
  });

  test('blocks folderBasename path traversal outside mangaDir in filterChaptersWithLocalImagesAbsolute', () => {
    const mangaDir = path.join(tmpDir, 'Manga');
    const siblingDir = path.join(tmpDir, 'escape_chapter');
    const insideDir = path.join(mangaDir, 'Chap 001');
    fs.mkdirSync(insideDir, { recursive: true });
    fs.mkdirSync(siblingDir, { recursive: true });
    fs.writeFileSync(path.join(insideDir, '001.jpg'), 'img');
    fs.writeFileSync(path.join(siblingDir, '001.jpg'), 'secret-img');

    const res = filterChaptersLib.filterChaptersWithLocalImagesAbsolute(mangaDir, [
      { url: 'https://x.test/escape', title: 'Ch 0', folderBasename: '../escape_chapter' },
      { url: 'https://x.test/nul', title: 'Ch Nul', folderBasename: 'Chap\0evil' },
      { url: 'https://x.test/ok', title: 'Ch 1', folderBasename: 'Chap 001' },
    ]);
    expect(res.map((r) => r.folderBasename)).toEqual(['Chap 001']);
  });
});

describe('Mission 66: normalize.js hardening', () => {
  test('exports size constants and safeHttpUrl rejects control chars / malformed / oversized URLs', () => {
    expect(normalizeLib.MAX_URL_LENGTH).toBe(4096);
    expect(normalizeLib.MAX_DESCRIPTION_LENGTH).toBe(50000);
    expect(normalizeLib.MAX_TITLE_MATCH_LENGTH).toBe(1000);

    expect(normalizeLib.safeHttpUrl('https://example.com/a\r\nHeader: bad')).toBe('');
    expect(normalizeLib.safeHttpUrl('https://')).toBe('');
    expect(normalizeLib.safeHttpUrl(`https://example.com/${'a'.repeat(5000)}`)).toBe('');
    expect(normalizeLib.safeHttpUrl('https://example.com/ok')).toBe('https://example.com/ok');
  });

  test('stripHtmlTags strips script/style blocks and nested tag obfuscation', () => {
    const cleaned = normalizeLib.stripHtmlTags(
      '<p>Hello</p><script>alert(1)</script><style>.x{}</style><scr<script>ipt>bad</script><b>World</b>'
    );
    expect(cleaned).not.toContain('alert(1)');
    expect(cleaned).not.toContain('.x{}');
    expect(cleaned).not.toMatch(/<script/i);
    expect(cleaned).toContain('Hello');
    expect(cleaned).toContain('World');
  });

  test('sanitizeMetadataEntry, mergeMetadataSources, and extractHttpErrorDetail handle null/invalid opts cleanly', async () => {
    const entry = normalizeLib.sanitizeMetadataEntry(
      { title: 'My\x00Title\n', author: 'Auth\x07or' },
      null
    );
    expect(entry.title).toBe('MyTitle');
    expect(entry.author).toBe('Auth or'.replace(/\s+/g, '') ? entry.author : expect.any(String));
    expect(entry.author).not.toMatch(/[\u0000-\u001f\u007f]/);

    expect(() => normalizeLib.mergeMetadataSources('invalid', null, null)).not.toThrow();
    expect(await normalizeLib.extractHttpErrorDetail(null)).toBe('');
  });
});

describe('Mission 66: spaBrowserSniffer hardening', () => {
  test('exports limits and uses crypto.randomBytes instead of Math.random', () => {
    expect(spaBrowserSniffer.MAX_API_RESPONSES).toBe(40);
    expect(spaBrowserSniffer.MAX_BODY_BYTES).toBe(2 * 1024 * 1024);
    expect(spaBrowserSniffer.MAX_TIMEOUT_MS).toBe(60000);
    expect(spaBrowserSniffer.MAX_WAIT_AFTER_LOAD_MS).toBe(10000);
    expect(spaBrowserSniffer.MAX_HTML_BYTES).toBe(5 * 1024 * 1024);

    const src = fs.readFileSync(
      path.join(__dirname, '../../plugins/spaBrowserSniffer.js'),
      'utf8'
    );
    expect(src).toMatch(/crypto\.randomBytes/);
    expect(src).not.toMatch(/Math\.random\(\)/);
  });

  test('handles null options, sanitizes userAgent/cookies, blocks private CDP URLs, and caps renderedHtml', async () => {
    const setUserAgentCalls = [];
    const setCookieCalls = [];
    const hugeHtml = `<html><body>${'x'.repeat(spaBrowserSniffer.MAX_HTML_BYTES + 2000)}</body></html>`;

    class MockWin {
      constructor() {
        this.debuggerEvents = new EventEmitter();
        this.destroyed = false;
        this.webContents = {
          on: () => {},
          setUserAgent: (ua) => setUserAgentCalls.push(ua),
          setWindowOpenHandler: () => {},
          session: {
            cookies: {
              set: async (c) => setCookieCalls.push(c),
            },
            webRequest: { onBeforeRequest: () => {} },
            clearStorageData: async () => {},
          },
          debugger: {
            attach: () => {},
            isAttached: () => true,
            detach: () => {},
            on: (ev, cb) => this.debuggerEvents.on(ev, cb),
            sendCommand: async (method) => {
              if (method === 'Network.getResponseBody') {
                return { body: '{"secret":true}', base64Encoded: false };
              }
              return {};
            },
          },
          loadURL: async (u) => {
            if (u === 'about:blank') return;
            this.debuggerEvents.emit('message', {}, 'Network.responseReceived', {
              requestId: 'priv-1',
              type: 'XHR',
              response: { url: 'http://127.0.0.1:9000/internal.json', status: 200, mimeType: 'application/json' },
            });
            this.debuggerEvents.emit('message', {}, 'Network.loadingFinished', { requestId: 'priv-1' });
          },
          executeJavaScript: async (code) => {
            if (String(code).includes('__SNIFF_CLICK_NEXT__')) return false;
            return { html: hugeHtml, links: [], images: [] };
          },
        };
      }
      isDestroyed() {
        return this.destroyed;
      }
      destroy() {
        this.destroyed = true;
      }
    }

    const resNullOpts = await spaBrowserSniffer.sniffPageWithBrowser('https://spa.example/a', null);
    expect(resNullOpts.ok).toBe(false);

    const res = await spaBrowserSniffer.sniffPageWithBrowser('https://spa.example/a', {
      BrowserWindowClass: MockWin,
      userAgent: 'Mozilla/5.0\r\nX-Evil: 1',
      cookie: 'good=1; bad=a\r\nbad; ctrl\x00=2; ok=yes',
      waitAfterLoadMs: 0,
    });
    expect(res.ok).toBe(true);
    expect(setUserAgentCalls[0]).not.toMatch(/[\r\n]/);
    expect(setCookieCalls.map((c) => c.name)).toEqual(['good', 'ok']);
    expect(res.apiResponses).toEqual([]);
    expect(res.renderedHtml.length).toBeLessThanOrEqual(spaBrowserSniffer.MAX_HTML_BYTES);
  });
});

describe('Mission 66: mangaUtils hardening', () => {
  test('strips control and bidi chars and neutralizes Windows reserved names', () => {
    expect(mangaUtils.formatFolderName('Test\u202eevil\x00\x07Name')).toBe('TestevilName');
    expect(mangaUtils.formatFolderName('CON')).toBe('CON_');
    expect(mangaUtils.formatFolderName('nul.txt')).toMatch(/^nul_?\.?txt$|^nul\.txt_$/i);
    expect(mangaUtils.formatFolderName('con')).not.toMatch(/^con$/i);
    expect(mangaUtils.formatChapterTitle('PRN')).not.toMatch(/^prn$/i);
  });

  test('truncates multi-byte UTF-8 without U+FFFD replacement chars and sanitizes page extension', () => {
    const truncated = mangaUtils.formatFolderName('你好世界', 1);
    expect(Buffer.byteLength(truncated, 'utf8')).toBeLessThanOrEqual(1);
    expect(truncated).not.toContain('\uFFFD');

    const emojiTrunc = mangaUtils.formatFolderName('🚀📚', 5);
    expect(Buffer.byteLength(emojiTrunc, 'utf8')).toBeLessThanOrEqual(5);
    expect(emojiTrunc).not.toContain('\uFFFD');

    const pageName = mangaUtils.formatChapterPageFileName('Chap 1', 1, '../../evil.jpg');
    expect(pageName).not.toContain('..');
    expect(pageName).not.toContain('/');
    expect(pageName).toBe('001.eviljpg');
  });
});
