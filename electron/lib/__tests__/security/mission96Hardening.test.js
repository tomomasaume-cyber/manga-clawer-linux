'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const listLocalMangaMod = require('../../library/listLocalMangaLibrary');
const listCbzMod = require('../../library/listCbzInDirectory');
const findCoverMod = require('../../library/findLocalCoverFile');
const chapterSizesMod = require('../../library/getChapterSourceSizes');
const scanCacheMod = require('../../library/libraryScanCache');

const PNG_1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

describe('Mission 96 Hardening', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm96-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('library/listLocalMangaLibrary', () => {
    test('exports bounds, rejects control chars & symlinked baseSaveDir, and ignores symlinked db/cover/archive', async () => {
      expect(listLocalMangaMod.MAX_DB_BYTES).toBe(10 * 1024 * 1024);
      expect(listLocalMangaMod.MAX_MANGA_ITEMS).toBe(10_000);

      const saveDir = path.join(tmpDir, 'save');
      const outsideDir = path.join(tmpDir, 'outside');
      const mangaDir = path.join(saveDir, 'MyManga');
      fs.mkdirSync(path.join(mangaDir, 'Ch1'), { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(mangaDir, 'Ch1', '001.jpg'), PNG_1x1);

      const outsideDb = path.join(outsideDir, 'db.json');
      fs.writeFileSync(
        outsideDb,
        JSON.stringify({ mangaUrl: 'https://leaked.example', connector: 'evil', chapters: { Ch1: { status: 'completed' } } })
      );
      fs.symlinkSync(outsideDb, path.join(mangaDir, 'download_db.json'));

      const outsideCover = path.join(outsideDir, 'cover.jpg');
      fs.writeFileSync(outsideCover, PNG_1x1);
      fs.symlinkSync(outsideCover, path.join(mangaDir, 'cover.jpg'));

      // Symlinked CBZ archive manga
      const cbzManga = path.join(saveDir, 'LinkedArchiveManga');
      fs.mkdirSync(cbzManga, { recursive: true });
      const outsideCbz = path.join(outsideDir, 'vol1.cbz');
      fs.writeFileSync(outsideCbz, 'PK-cbz');
      fs.symlinkSync(outsideCbz, path.join(cbzManga, 'Vol01.cbz'));

      expect(listLocalMangaMod.listLocalMangaUnderSaveDir(`${saveDir}\r\n`)).toEqual([]);
      expect(await listLocalMangaMod.listLocalMangaUnderSaveDirAsync(`${saveDir}\r\n`)).toEqual([]);

      const symSave = path.join(tmpDir, 'sym-save');
      fs.symlinkSync(saveDir, symSave);
      expect(listLocalMangaMod.listLocalMangaUnderSaveDir(symSave)).toEqual([]);
      expect(await listLocalMangaMod.listLocalMangaUnderSaveDirAsync(symSave)).toEqual([]);

      const cache1 = new scanCacheMod.LibraryScanCache({ filePath: path.join(tmpDir, 'c1.json') });
      const syncItems = listLocalMangaMod.listLocalMangaUnderSaveDir(saveDir, true, 2, 0, {
        force: true,
        cache: cache1,
      });
      const asyncItems = await listLocalMangaMod.listLocalMangaUnderSaveDirAsync(saveDir, true, 2, 0, {
        force: true,
        cache: cache1,
      });

      for (const items of [syncItems, asyncItems]) {
        expect(items.some((i) => i.mangaTitle === 'LinkedArchiveManga')).toBe(false);
        const my = items.find((i) => i.mangaTitle === 'MyManga');
        expect(my).toBeDefined();
        expect(my.hasDb).toBe(false);
        expect(my.mangaUrl).toBe('');
        expect(my.siteId).toBe('');
        expect(my.localCoverPath).not.toBe(path.resolve(mangaDir, 'cover.jpg'));
      }
    });
  });

  describe('library/listCbzInDirectory', () => {
    test('exports MAX_CBZ_RESULTS, rejects control chars & symlinked root dir, and skips symlinked .cbz files', async () => {
      expect(listCbzMod.MAX_CBZ_RESULTS).toBe(10_000);

      const scanDir = path.join(tmpDir, 'cbz-scan');
      const outsideDir = path.join(tmpDir, 'cbz-out');
      fs.mkdirSync(scanDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      const outsideCbz = path.join(outsideDir, 'out.cbz');
      fs.writeFileSync(outsideCbz, 'PK-cbz');
      fs.symlinkSync(outsideCbz, path.join(scanDir, 'linked.cbz'));
      fs.writeFileSync(path.join(scanDir, 'real.cbz'), 'PK-cbz');

      expect(await listCbzMod.listCbzInDirectory(`${scanDir}\r\n`)).toMatchObject({ ok: false, files: [] });

      const symRoot = path.join(tmpDir, 'sym-cbz-root');
      fs.symlinkSync(outsideDir, symRoot);
      expect(await listCbzMod.listCbzInDirectory(symRoot)).toMatchObject({ ok: false, files: [] });

      const res = await listCbzMod.listCbzInDirectory(scanDir);
      expect(res.ok).toBe(true);
      expect(res.files.map((f) => f.name)).toEqual(['real.cbz']);
    });
  });

  describe('library/findLocalCoverFile', () => {
    test('rejects control chars & symlinked mangaDir while permitting valid in-tree ..realcover.jpg target', () => {
      const mangaDir = path.join(tmpDir, 'manga');
      const outsideDir = path.join(tmpDir, 'outside');
      fs.mkdirSync(mangaDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, 'cover.jpg'), PNG_1x1);

      expect(findCoverMod.findLocalCoverInMangaDir(`${mangaDir}\r\n`)).toBeNull();
      expect(findCoverMod.findLocalCoverInMangaDir(`${mangaDir}\x07`)).toBeNull();

      const symMangaDir = path.join(tmpDir, 'sym-manga');
      fs.symlinkSync(outsideDir, symMangaDir);
      expect(findCoverMod.findLocalCoverInMangaDir(symMangaDir)).toBeNull();

      const dotDotTarget = path.join(mangaDir, '..realcover.jpg');
      const symCover = path.join(mangaDir, 'cover.jpg');
      fs.writeFileSync(dotDotTarget, PNG_1x1);
      fs.symlinkSync(dotDotTarget, symCover);
      expect(findCoverMod.findLocalCoverInMangaDir(mangaDir)).toBe(path.resolve(symCover));
    });
  });

  describe('library/getChapterSourceSizes', () => {
    test('exports caps, rejects control chars before .trim(), and allows ..ch1 subfolders', async () => {
      expect(chapterSizesMod.MAX_WALK_DEPTH).toBe(32);
      expect(chapterSizesMod.MAX_WALK_ENTRIES).toBe(50_000);
      expect(chapterSizesMod.MAX_CHAPTERS).toBe(10_000);

      const mangaDir = path.join(tmpDir, 'manga');
      const chDir = path.join(mangaDir, '..ch1');
      fs.mkdirSync(chDir, { recursive: true });
      fs.writeFileSync(path.join(chDir, '01.jpg'), Buffer.alloc(128));

      expect(await chapterSizesMod.folderSizeBytes(`${chDir}\r\n`)).toBe(0);
      expect(await chapterSizesMod.folderSizeBytes(`${chDir}\x07`)).toBe(0);

      const badDirRes = await chapterSizesMod.getChapterSourceSizes(`${mangaDir}\r\n`, [
        { title: 'C1', folderBasename: '..ch1' },
      ]);
      expect(badDirRes[0].sizeBytes).toBe(0);

      const badFolderRes = await chapterSizesMod.getChapterSourceSizes(mangaDir, [
        { title: 'C1', folderBasename: '..ch1\r\n' },
        { title: 'C2', folderBasename: '..ch1' },
      ]);
      expect(badFolderRes[0].sizeBytes).toBe(0);
      expect(badFolderRes[1].sizeBytes).toBe(128);
    });
  });

  describe('library/libraryScanCache', () => {
    test('rejects control chars in keys & filePath, blocks symlink flush targets, and avoids Math.random()', () => {
      const src = fs.readFileSync(path.join(__dirname, '../../library/libraryScanCache.js'), 'utf8');
      expect(src).toMatch(/crypto\.randomBytes/);
      expect(src).not.toMatch(/Math\.random\(\)/);

      const cacheFile = path.join(tmpDir, 'scan.json');
      const cache = new scanCacheMod.LibraryScanCache({ filePath: cacheFile });
      const badKey = `${path.join(tmpDir, 'm1')}\r\n`;
      cache.set(badKey, 1, 2, { mangaTitle: 'Bad' });
      expect(cache.get(path.join(tmpDir, 'm1'), 1, 2)).toBeNull();
      expect(cache.get(badKey, 1, 2)).toBeNull();

      const badPathCache = new scanCacheMod.LibraryScanCache({ filePath: `${cacheFile}\r\n` });
      expect(badPathCache.filePath).toBe('');
      badPathCache.set(path.join(tmpDir, 'm1'), 1, 2, { mangaTitle: 'M1' });
      badPathCache.flushNow();
      expect(fs.existsSync(cacheFile)).toBe(false);

      // Refuses overwriting pre-existing symlink at filePath
      const outsideTarget = path.join(tmpDir, 'outside.json');
      fs.writeFileSync(outsideTarget, 'ORIGINAL_CACHE', 'utf8');
      fs.symlinkSync(outsideTarget, cacheFile);

      cache.set(path.join(tmpDir, 'm2'), 10, 20, { mangaTitle: 'M2' });
      cache.flushNow();
      expect(fs.lstatSync(cacheFile).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(outsideTarget, 'utf8')).toBe('ORIGINAL_CACHE');
    });
  });
});
