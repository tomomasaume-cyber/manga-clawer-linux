'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const loadTextEpub = require('../../reader/loaders/loadTextEpub');
const { UpscaleEngine } = require('../../upscale/UpscaleEngine');
const { createMetadataService } = require('../../gdrive/gdriveMetadataService');
const { searchMangaDex, searchAniList } = require('../../gdrive/metadata/onlineProviders');
const {
  loadOfflineMangaFromAbsolutePath,
} = require('../../reader/loaders/loadOfflineMangaFromDisk');

describe('Mission 45 — Text EPUB, UpscaleEngine, GDrive Metadata & Offline Manga Hardening', () => {
  const tempDirs = [];

  function makeDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    jest.clearAllMocks();
    while (tempDirs.length) {
      const dir = tempDirs.pop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('loadTextEpub', () => {
    test('rejects null opts/empty tempRoot, sanitizes cover MIME, and caps spine size', async () => {
      const dir = makeDir('m45-epub-');
      const epubFile = path.join(dir, 'book.epub');
      fs.writeFileSync(epubFile, 'fake-epub');

      const nullOpts = await loadTextEpub.loadTextEpubFromFilePath(epubFile, null);
      expect(nullOpts.ok).toBe(false);

      const emptyTempRoot = await loadTextEpub.loadTextEpubFromFilePath(epubFile, { tempRoot: '' });
      expect(emptyTempRoot.ok).toBe(false);

      expect(typeof loadTextEpub.sanitizeCoverMime).toBe('function');
      expect(loadTextEpub.sanitizeCoverMime('IMAGE/PNG')).toBe('image/png');
      expect(loadTextEpub.sanitizeCoverMime('image/svg+xml')).toBe('image/jpeg');
      expect(loadTextEpub.sanitizeCoverMime('text/html')).toBe('image/jpeg');

      const extractDir = makeDir('m45-epub-extract-');
      const chapterPath = path.join(extractDir, 'ch1.xhtml');
      fs.writeFileSync(chapterPath, 'x'.repeat(2048));
      const oversized = await loadTextEpub.readSpineItem(extractDir, 'ch1.xhtml', { maxBytes: 256 });
      expect(oversized.ok).toBe(false);
    });
  });

  describe('UpscaleEngine', () => {
    test('guards null/invalid inputs cleanly across buildArgs, upscaleImage, and upscaleBatch', async () => {
      const engine = new UpscaleEngine('/fake/res', '/fake/data');

      expect(engine.buildArgs(null)).toEqual([]);

      const nullImg = await engine.upscaleImage(null);
      expect(nullImg.success).toBe(false);

      const emptyInput = await engine.upscaleImage({ engineId: 'waifu2x', input: '', output: '' });
      expect(emptyInput.success).toBe(false);

      const nullBatch = await engine.upscaleBatch(null);
      expect(nullBatch).toMatchObject({ completed: 0, failed: 0, total: 0 });

      const nullImagesBatch = await engine.upscaleBatch({ images: null });
      expect(nullImagesBatch).toMatchObject({ completed: 0, failed: 0, total: 0 });
    });
  });

  describe('gdriveMetadataService', () => {
    test('blocks prototype-polluting seriesIds and handles null patches/options', async () => {
      let saveCalls = 0;
      const state = { metadata: {}, metadataSettings: { sheetUrl: '', useSheet: false, useOnline: false } };
      const sync = {
        getState: () => state,
        save: () => { saveCalls += 1; },
        findSeries: () => null,
        allSeries: () => [],
      };
      const svc = createMetadataService({ sync });

      expect(svc.setManualMetadata('__proto__', { title: 'x' })).toEqual({ ok: false, error: 'invalid seriesId' });
      expect(svc.setManualMetadata('constructor', { title: 'x' })).toEqual({ ok: false, error: 'invalid seriesId' });
      expect(svc.deleteMetadata('toString')).toEqual({ ok: false, error: 'invalid seriesId' });
      expect(saveCalls).toBe(0);
      expect({}.polluted).toBeUndefined();

      expect(() => svc.saveSettings(null)).not.toThrow();
      const batchRes = await svc.fetchBatch(null);
      expect(batchRes.ok).toBe(true);
    });
  });

  describe('onlineProviders', () => {
    test('handles bad res.json, blocks traversal in coverFile, and strips non-HTTP URLs from AniList', async () => {
      const badJsonFetch = async () => ({
        ok: true,
        json: async () => { throw new SyntaxError('Unexpected token <'); },
      });

      expect(await searchMangaDex('One Piece', { fetchImpl: badJsonFetch })).toBeNull();
      expect(await searchAniList('One Piece', { fetchImpl: badJsonFetch })).toBeNull();

      const mdTraversalFetch = async (url) => {
        if (url.includes('/manga?')) {
          return {
            ok: true,
            json: async () => ({
              data: [{
                id: 'md1',
                attributes: { title: { en: 'One Piece' }, altTitles: [], description: {}, tags: [] },
                relationships: [{ type: 'cover_art', attributes: { fileName: '../../evil' } }],
              }],
            }),
          };
        }
        return { ok: false, json: async () => ({}) };
      };
      const mdRes = await searchMangaDex('One Piece', { fetchImpl: mdTraversalFetch });
      expect(mdRes).toBeTruthy();
      expect(mdRes.coverUrl).toBe('');

      const alUnsafeUrlFetch = async () => ({
        ok: true,
        json: async () => ({
          data: {
            Page: {
              media: [{
                id: 1,
                siteUrl: 'javascript:alert(1)',
                title: { english: 'One Piece' },
                synonyms: [],
                coverImage: { large: 'data:text/html,<script>' },
                staff: { edges: [] },
              }],
            },
          },
        }),
      });
      const alRes = await searchAniList('One Piece', { fetchImpl: alUnsafeUrlFetch });
      expect(alRes).toBeTruthy();
      expect(alRes.coverUrl).toBe('');
      expect(alRes.externalUrl).toBe('');

      await expect(searchMangaDex('', null)).resolves.toBeNull();
      await expect(searchAniList('', null)).resolves.toBeNull();
    });
  });

  describe('loadOfflineMangaFromDisk', () => {
    test('rejects traversal fileName in download_db.json, handles null db JSON, and skips symlinked dirs', () => {
      const root = makeDir('m45-offline-');

      // 1. Traversal fileName inside download_db.json must NOT validate against outside files
      const mangaTrav = path.join(root, 'trav-manga');
      const outsideImg = path.join(mangaTrav, 'outside.jpg');
      const chDir = path.join(mangaTrav, 'ch1');
      fs.mkdirSync(chDir, { recursive: true });
      fs.writeFileSync(outsideImg, 'outside-bytes');
      fs.writeFileSync(path.join(chDir, '001.jpg'), 'inside-bytes');
      fs.writeFileSync(
        path.join(mangaTrav, 'download_db.json'),
        JSON.stringify({
          mangaTitle: 'Trav',
          chapters: {
            'Ch 1': {
              status: 'completed',
              expectedFileCount: 1,
              pages: [{ index: 0, status: 'completed', fileName: '../outside.jpg' }],
            },
          },
        })
      );
      const travRes = loadOfflineMangaFromAbsolutePath(mangaTrav);
      expect(travRes.manga?.title).not.toBe('Trav');

      // 2. download_db.json containing JSON null falls back to disk scan cleanly
      const mangaNullDb = path.join(root, 'null-db-manga');
      fs.mkdirSync(path.join(mangaNullDb, 'Ch 1'), { recursive: true });
      fs.writeFileSync(path.join(mangaNullDb, 'Ch 1', '001.jpg'), 'img-bytes');
      fs.writeFileSync(path.join(mangaNullDb, 'download_db.json'), 'null');
      const nullDbRes = loadOfflineMangaFromAbsolutePath(mangaNullDb);
      expect(nullDbRes.ok).toBe(true);
      expect(nullDbRes.chapters).toHaveLength(1);

      // 3. Symlinked chapter folder pointing outside is ignored
      const outsideCh = makeDir('m45-outside-ch-');
      fs.writeFileSync(path.join(outsideCh, '001.jpg'), 'secret');
      const mangaSym = path.join(root, 'sym-manga');
      fs.mkdirSync(mangaSym, { recursive: true });
      fs.symlinkSync(outsideCh, path.join(mangaSym, 'Ch Linked'));
      const symRes = loadOfflineMangaFromAbsolutePath(mangaSym);
      expect(symRes.ok).toBe(false);
    });
  });
});
