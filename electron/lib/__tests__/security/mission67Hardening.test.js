'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const pluginTemplates = require('../../plugins/pluginTemplates');
const connectorReferer = require('../../download/connector/connectorReferer');
const providersIndex = require('../../translate/providers');
const findLocalCoverLib = require('../../library/findLocalCoverFile');
const { connectorDomainManager } = require('../../platform/connectors/domain/ConnectorDomainManager');

describe('Mission 67: pluginTemplates hardening', () => {
  test('exports security limits and blocks trailing-dot/IPv6/multicast SSRF while allowing fc/fd public domains', () => {
    expect(pluginTemplates.MAX_PUBLIC_URL_LENGTH).toBe(4096);
    expect(pluginTemplates.MAX_TS_READER_IMAGES).toBe(1000);

    const blockedUrls = [
      'http://localhost./secret',
      'http://[0:0:0:0:0:0:0:1]/',
      'http://[fe90::1]/',
      'http://[fc00::1]/',
      'http://[fd12:3456::1]/',
      'http://224.0.0.1/',
      'http://240.0.0.1/',
      'http://198.18.0.1/',
      'https://example.com/a\r\nb',
      `https://example.com/${'x'.repeat(4100)}`,
    ];
    for (const u of blockedUrls) {
      expect(pluginTemplates.validatePublicHttpUrl(u).ok).toBe(false);
    }

    // False positive regression fix: public hostnames starting with fc/fd are NOT IPv6 ULA
    expect(pluginTemplates.validatePublicHttpUrl('https://fcdn.example.com/1.jpg').ok).toBe(true);
    expect(pluginTemplates.validatePublicHttpUrl('https://fdroid.org/repo').ok).toBe(true);
  });

  test('extractTsReaderImages filters unsafe schemes and caps results; detectLatestUpdatesFromHtml tolerates bad $', () => {
    const imgs = [
      'https://cdn.example.com/1.jpg',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:image/png;base64,AAAA',
      'vbscript:msgbox(1)',
      ...Array.from({ length: 1050 }, (_, i) => `https://cdn.example.com/p${i}.jpg`),
    ];
    const html = `<script>ts_reader.run(${JSON.stringify({ sources: [{ images: imgs }] })});</script>`;
    const extracted = pluginTemplates.extractTsReaderImages(html);
    expect(extracted.every((u) => /^https?:\/\//i.test(u))).toBe(true);
    expect(extracted.length).toBeLessThanOrEqual(pluginTemplates.MAX_TS_READER_IMAGES);

    expect(pluginTemplates.detectLatestUpdatesFromHtml(null, 'https://example.com')).toMatchObject({
      detected: false,
      sampleCount: 0,
    });
  });
});

describe('Mission 67: connectorReferer hardening', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('exports MAX_REFERER_URL_LENGTH and sanitizeHttpReferer rejects CR/LF and non-HTTP schemes', () => {
    expect(connectorReferer.MAX_REFERER_URL_LENGTH).toBe(4096);
    expect(connectorReferer.sanitizeHttpReferer('https://evil.com/\r\nX-Injected: 1')).toBeNull();
    expect(connectorReferer.sanitizeHttpReferer('file:///etc/passwd')).toBeNull();
    expect(connectorReferer.sanitizeHttpReferer('https://mangadex.org/')).toBe('https://mangadex.org/');
  });

  test('getImageRefererForUrl rejects non-HTTP schemes / control chars / oversized URLs and unsafe dynamic domain overrides', () => {
    expect(connectorReferer.getImageRefererForUrl('file://uploads.mangadex.org/a.jpg')).toBeNull();
    expect(connectorReferer.getImageRefererForUrl('javascript://uploads.mangadex.org/a')).toBeNull();
    expect(connectorReferer.getImageRefererForUrl('https://uploads.mangadex.org/a\r\nb')).toBeNull();
    expect(
      connectorReferer.getImageRefererForUrl(`https://uploads.mangadex.org/${'x'.repeat(4100)}`)
    ).toBeNull();

    jest
      .spyOn(connectorDomainManager, 'getDomain')
      .mockReturnValue('https://evil.test/\r\nInjected: 1');
    const safeFallback = connectorReferer.getImageRefererForUrl(
      'https://uploads.mangadex.org/covers/1/a.jpg'
    );
    expect(safeFallback).toBe(connectorReferer.MANGADEX_IMAGE_REFERER);
  });
});

describe('Mission 67: translate/providers/index hardening', () => {
  test('exports sanitizeProviderBaseUrl & redactSecrets, handles null settings, blocks prototype keys and unsafe baseUrl', () => {
    expect(providersIndex.MAX_ERROR_MESSAGE_LENGTH).toBe(500);
    expect(() => providersIndex.createProvider('__proto__', {})).toThrow(/Unknown provider/i);
    expect(() => providersIndex.createProvider('constructor', {})).toThrow(/Unknown provider/i);
    expect(() => providersIndex.createProvider('unknown', null)).toThrow(/Unknown provider/i);

    expect(() =>
      providersIndex.createProvider('gemini', {
        providers: {
          gemini: {
            id: 'gemini',
            type: 'gemini',
            credential: 'AIzaSyTest123456',
            baseUrl: 'file:///etc/passwd',
          },
        },
      })
    ).toThrow(/baseUrl/i);

    expect(() => providersIndex.sanitizeProviderBaseUrl('https://api.example.com/\r\nBad: 1')).toThrow();
  });

  test('formatProviderError tolerates null context, redacts secrets, and bounds message length', () => {
    const msg = providersIndex.formatProviderError(
      {
        message: `Failed Bearer tok_secret_12345 with key AIzaSySecretKey99999999 and sk-abc1234567890xyz ?key=topsecret ${'A'.repeat(700)}`,
      },
      null
    );
    expect(msg).not.toContain('AIzaSySecretKey99999999');
    expect(msg).not.toContain('sk-abc1234567890xyz');
    expect(msg).not.toContain('tok_secret_12345');
    expect(msg).not.toContain('topsecret');
    expect(msg.length).toBeLessThanOrEqual(providersIndex.MAX_ERROR_MESSAGE_LENGTH);
  });
});

describe('Mission 67: findLocalCoverFile hardening', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm67-cover-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('exports scan caps and rejects empty/null/NUL paths cleanly', () => {
    expect(findLocalCoverLib.MAX_SUBDIRS_TO_SCAN).toBe(200);
    expect(findLocalCoverLib.MAX_DIRECT_IMAGES_CHECK).toBe(100);

    expect(findLocalCoverLib.findLocalCoverInMangaDir('')).toBeNull();
    expect(findLocalCoverLib.findLocalCoverInMangaDir(null)).toBeNull();
    expect(findLocalCoverLib.findLocalCoverInMangaDir(`${tmpDir}\0evil`)).toBeNull();
  });

  test('blocks escaping symlink cover files and escaping symlink chapter subdirectories', () => {
    const mangaDir = path.join(tmpDir, 'Manga');
    const outsideSecret = path.join(tmpDir, 'secret.jpg');
    const outsideDir = path.join(tmpDir, 'outside_ch');
    fs.mkdirSync(mangaDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(outsideSecret, 'outside-cover-bytes');
    fs.writeFileSync(path.join(outsideDir, '001.jpg'), 'outside-ch-bytes');

    fs.symlinkSync(outsideSecret, path.join(mangaDir, 'cover.jpg'));
    fs.symlinkSync(outsideDir, path.join(mangaDir, 'Chap 1'));

    expect(findLocalCoverLib.findLocalCoverInMangaDir(mangaDir)).toBeNull();
  });
});

describe('Mission 67: pdfRenderWorker hardening', () => {
  afterEach(() => {
    const worker = require('../../reader/workers/pdfRenderWorker');
    if (worker._SESSIONS) worker._SESSIONS.clear();
  });

  test('can be imported outside worker_threads and guards invalid openSession / renderPage tasks', async () => {
    const worker = require('../../reader/workers/pdfRenderWorker');
    expect(worker.MAX_PDF_FILE_BYTES).toBe(250 * 1024 * 1024);
    expect(worker.MAX_CONCURRENT_SESSIONS).toBe(16);
    expect(worker.MAX_CANVAS_DIM).toBe(8192);
    expect(worker.MAX_CANVAS_PIXELS).toBe(33_554_432);

    const messages = [];
    const mockPort = { postMessage: (m) => messages.push(m) };

    await expect(worker.handleTask(null, mockPort)).resolves.toBeUndefined();
    await worker.handleTask({ id: 1, type: 'openSession', sessionId: '', pdfPath: '/tmp/a.pdf' }, mockPort);
    await worker.handleTask({ id: 2, type: 'openSession', sessionId: 's1', pdfPath: '/tmp/a\0.pdf' }, mockPort);
    expect(messages[0]).toMatchObject({ id: 1, ok: false });
    expect(messages[1]).toMatchObject({ id: 2, ok: false });

    const getPageMock = jest.fn();
    worker._SESSIONS.set('s-range', {
      numPages: 3,
      scale: 1.5,
      pdfDoc: { numPages: 3, getPage: getPageMock, destroy: jest.fn() },
    });
    await worker.handleTask({ id: 3, type: 'renderPage', sessionId: 's-range', pageIndex: 0 }, mockPort);
    await worker.handleTask({ id: 4, type: 'renderPage', sessionId: 's-range', pageIndex: 999 }, mockPort);
    expect(getPageMock).not.toHaveBeenCalled();
    expect(messages[2]).toMatchObject({ id: 3, ok: false });
    expect(messages[3]).toMatchObject({ id: 4, ok: false });
  });

  test('enforces MAX_CONCURRENT_SESSIONS and clamps huge canvas viewports cleanly', async () => {
    const worker = require('../../reader/workers/pdfRenderWorker');
    const messages = [];
    const mockPort = { postMessage: (m) => messages.push(m) };

    const tmpPdf = path.join(os.tmpdir(), `m67-dummy-${Date.now()}.pdf`);
    fs.writeFileSync(tmpPdf, '%PDF-1.4\n');
    try {
      for (let i = 0; i < worker.MAX_CONCURRENT_SESSIONS; i += 1) {
        worker._SESSIONS.set(`fill-${i}`, { numPages: 1, scale: 1, pdfDoc: { destroy: () => {} } });
      }
      await worker.handleTask(
        { id: 10, type: 'openSession', sessionId: 'overflow', pdfPath: tmpPdf },
        mockPort
      );
      expect(messages[0]).toMatchObject({ id: 10, ok: false });
    } finally {
      fs.unlinkSync(tmpPdf);
    }

    worker._SESSIONS.clear();
    const viewportsRequested = [];
    worker._SESSIONS.set('huge', {
      numPages: 1,
      scale: 2.0,
      pdfDoc: {
        numPages: 1,
        destroy: jest.fn(),
        getPage: async () => ({
          getViewport: ({ scale }) => {
            viewportsRequested.push(scale);
            return { width: 10000 * scale, height: 10000 * scale };
          },
          render: () => ({ promise: Promise.resolve() }),
          cleanup: () => {},
        }),
      },
    });
    await worker.handleTask({ id: 11, type: 'renderPage', sessionId: 'huge', pageIndex: 1 }, mockPort);
    const renderReply = messages.find((m) => m.id === 11);
    expect(renderReply.ok).toBe(true);
    expect(Buffer.isBuffer(renderReply.buffer)).toBe(true);
    expect(viewportsRequested.length).toBeGreaterThanOrEqual(2);
    expect(viewportsRequested[viewportsRequested.length - 1]).toBeLessThan(1.0);
  });
});
