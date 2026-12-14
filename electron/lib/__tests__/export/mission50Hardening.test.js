'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');

jest.mock('electron', () => ({
  app: { userAgentFallback: 'MockAgent/1.0' },
  session: {
    defaultSession: {
      cookies: {
        remove: jest.fn(async () => {}),
        set: jest.fn(async () => {}),
      },
      getCacheSize: jest.fn((cb) => cb(0)),
      clearCache: jest.fn((cb) => cb()),
    },
  },
}));

const {
  folderSizeBytes,
  getReadCacheSummary,
  clearReadCache,
} = require('../../reader/cache/readCacheSummary');
const {
  fetchHtml,
  parseMangaPage,
} = require('../../download/connector/htmlConnectorUtils');
const {
  processImageForDoublePageRotation,
  processRotateDoublePage,
  processBatchImages,
} = require('../../export/image/rotateDoublePage');
const { bfsScan, fetchRootItems } = require('../../gdrive/gdriveScanner');
const {
  escapeXml,
  generateComicInfoXml,
  parseComicInfoBookmarks,
} = require('../../export/comicInfo');

describe('Mission 50 hardening', () => {
  const tempDirs = [];

  function makeTempDir(prefix = 'm50-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    jest.restoreAllMocks();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('readCacheSummary', () => {
    test('handles null opts and refuses to delete root, home, or system directories', async () => {
      await expect(getReadCacheSummary(null)).resolves.toMatchObject({ bytes: 0, hiddenCount: 0 });

      const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
      const fsRoot = path.parse(process.cwd()).root;
      const sensitiveDir = ['/etc', '/usr', '/System'].find((p) => fs.existsSync(p));
      const targets = [fsRoot, os.homedir()];
      if (sensitiveDir) targets.push(sensitiveDir);

      await expect(
        clearReadCache({ hiddenAbsolutePaths: targets, tempRoot: fsRoot }),
      ).resolves.toEqual({ ok: true });
      expect(rmSpy).not.toHaveBeenCalled();
      await expect(clearReadCache(null)).resolves.toEqual({ ok: true });
    });

    test('folderSizeBytes skips symlinked directories outside target directory', async () => {
      const base = makeTempDir('m50-cache-sym-');
      const cacheDir = path.join(base, 'cache');
      const outsideDir = path.join(base, 'outside');
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(cacheDir, 'a.bin'), Buffer.alloc(120));
      fs.writeFileSync(path.join(outsideDir, 'big.bin'), Buffer.alloc(5000));
      fs.symlinkSync(outsideDir, path.join(cacheDir, 'sym-out'), 'dir');

      const sz = await folderSizeBytes(cacheDir);
      expect(sz).toBe(120);
    });
  });

  describe('htmlConnectorUtils', () => {
    test('fetchHtml rejects non-HTTP(S) URLs, handles null options, and rejects oversized responses', async () => {
      const fetchSpy = jest.fn();
      await expect(fetchHtml('file:///etc/passwd', { fetchImpl: fetchSpy })).resolves.toMatchObject({ ok: false });
      await expect(fetchHtml('javascript:alert(1)', { fetchImpl: fetchSpy })).resolves.toMatchObject({ ok: false });
      await expect(fetchHtml('not-a-url', { fetchImpl: fetchSpy })).resolves.toMatchObject({ ok: false });
      expect(fetchSpy).not.toHaveBeenCalled();

      const bigFetch = jest.fn(async () => ({
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-length' ? '999999999' : null) },
        text: async () => 'should-not-read',
      }));
      await expect(fetchHtml('https://example.com/big', { fetchImpl: bigFetch })).resolves.toMatchObject({
        ok: false,
      });

      const origFetch = global.fetch;
      global.fetch = jest.fn(async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => '<html></html>',
      }));
      try {
        await expect(fetchHtml('https://example.com/nullopts', null)).resolves.toMatchObject({ ok: true });
      } finally {
        global.fetch = origFetch;
      }

      expect(parseMangaPage(null, 'https://example.com', null)).toEqual({
        title: '',
        coverUrl: '',
        chapters: [],
      });
    });
  });

  describe('rotateDoublePage', () => {
    test('supports safe in-place rotation, null options, and sanitizes traversal ext in processRotateDoublePage', async () => {
      const base = makeTempDir('m50-rot-');
      const spreadImg = path.join(base, 'spread.jpg');
      await sharp({
        create: { width: 1200, height: 800, channels: 3, background: { r: 20, g: 40, b: 60 } },
      })
        .jpeg()
        .toFile(spreadImg);

      const rotated = await processImageForDoublePageRotation(spreadImg, spreadImg, null);
      expect(rotated).toBe(true);
      const meta = await sharp(spreadImg).metadata();
      expect(meta.width).toBe(800);
      expect(meta.height).toBe(1200);

      const res = await processRotateDoublePage(
        [{ path: spreadImg, ext: '/../../escaped.jpg' }],
        true,
        1.2,
      );
      try {
        expect(res.tempDir).toBeTruthy();
        const rel = path.relative(path.resolve(res.tempDir), path.resolve(res.processedItems[0].path));
        expect(rel.startsWith('..')).toBe(false);
        expect(path.isAbsolute(rel)).toBe(false);
      } finally {
        if (res.tempDir) fs.rmSync(res.tempDir, { recursive: true, force: true });
      }

      await expect(processBatchImages(null, null)).resolves.toEqual({ total: 0, rotated: 0 });
    });
  });

  describe('gdriveScanner', () => {
    test('handles batchSize <= 0 and null opts without hanging, and ignores prototype-polluting file IDs', async () => {
      const api = {
        listAll: jest.fn(async () => [
          { id: 'folder_1', name: 'Folder 1', mimeType: 'application/vnd.google-apps.folder', parents: ['root1'] },
          { id: '__proto__', name: 'EvilProto', mimeType: 'application/vnd.google-apps.folder', parents: ['root1'] },
          { id: 'toString', name: 'InheritedKey', mimeType: 'application/vnd.google-apps.folder', parents: ['root1'] },
          { id: 'vol1', name: 'Vol 1.cbz', mimeType: 'application/x-cbz', parents: ['root1'], size: '100' },
        ]),
        getFile: jest.fn(async (id) => ({
          id,
          name: 'Root',
          mimeType: 'application/vnd.google-apps.folder',
        })),
      };

      const items = await bfsScan(api, ['root1'], { batchSize: 0 });
      expect(Object.prototype.hasOwnProperty.call(items, '__proto__')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(items, 'toString')).toBe(false);
      expect(items.folder_1).toBeDefined();
      expect(items.vol1).toBeDefined();

      await expect(bfsScan(api, ['root1'], null)).resolves.toBeDefined();
      const roots = await fetchRootItems(api, ['__proto__', 'valid_root'], null);
      expect(Object.prototype.hasOwnProperty.call(roots, '__proto__')).toBe(false);
      expect(roots.valid_root).toBeDefined();
    });
  });

  describe('comicInfo', () => {
    test('handles null opts, strips illegal XML control characters, and decodes entities in single pass', () => {
      expect(() => generateComicInfoXml(null)).not.toThrow();

      const escaped = escapeXml('Title\x00Bad\x07Ctrl\x1F & <Tag>');
      expect(escaped).toBe('TitleBadCtrl &amp; &lt;Tag&gt;');
      expect(escaped).not.toMatch(/[\x00-\x08\x0B\x0C\x0E-\x1F]/);

      const doubleEncodedXml = `<?xml version="1.0" encoding="utf-8"?>
<ComicInfo><Pages><Page Image="0" Bookmark="&amp;lt;script&amp;gt;alert(1)&amp;lt;/script&amp;gt;" Type="Story" /></Pages></ComicInfo>`;
      const parsed = parseComicInfoBookmarks(doubleEncodedXml);
      expect(parsed).toEqual([{ imageIndex: 0, title: '&lt;script&gt;alert(1)&lt;/script&gt;' }]);
    });
  });
});
