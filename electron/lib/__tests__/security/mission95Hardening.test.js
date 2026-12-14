'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const archiver = require('archiver');

jest.mock('electron', () => ({
  session: {
    defaultSession: {
      getCacheSize: (cb) => cb(0),
      clearCache: (cb) => cb(),
    },
  },
}));

const chapterDirResolver = require('../../library/chapterDirResolver');
const listArchivesMod = require('../../reader/listArchivesInDirectory');
const findFirstImgMod = require('../../reader/findFirstImageInDirectory');
const detectEbookMod = require('../../reader/detectEbookContentType');
const readCacheSummaryMod = require('../../reader/cache/readCacheSummary');

const PNG_1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

function createZip(zipPath, entries) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(zipPath);
    const archive = archiver('zip', { zlib: { level: 0 } });
    out.on('close', resolve);
    out.on('error', reject);
    archive.on('error', reject);
    archive.pipe(out);
    for (const e of entries) {
      archive.append(e.body || PNG_1x1, { name: e.name });
    }
    archive.finalize();
  });
}

describe('Mission 95 Hardening', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm95-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('library/chapterDirResolver', () => {
    test('isInsideDir rejects empty/control-char inputs and traversal while allowing ..cover siblings', () => {
      expect(chapterDirResolver.isInsideDir('', '/tmp/a')).toBe(false);
      expect(chapterDirResolver.isInsideDir(tmpDir, '')).toBe(false);
      expect(chapterDirResolver.isInsideDir(`${tmpDir}\r\n`, path.join(tmpDir, 'ch1'))).toBe(false);
      expect(chapterDirResolver.isInsideDir(tmpDir, `${path.join(tmpDir, 'ch1')}\x07`)).toBe(false);
      expect(chapterDirResolver.isInsideDir(tmpDir, path.join(tmpDir, '../outside'))).toBe(false);
      expect(chapterDirResolver.isInsideDir(tmpDir, path.join(tmpDir, '..cover'))).toBe(true);
    });

    test('resolveSafeChapterDir rejects missing mangaRoot and control chars before .trim() across inputs', () => {
      expect(chapterDirResolver.resolveSafeChapterDir({})).toMatchObject({ ok: false });
      expect(chapterDirResolver.resolveSafeChapterDir({ mangaRoot: '   ' })).toMatchObject({ ok: false });
      expect(chapterDirResolver.resolveSafeChapterDir({ mangaRoot: `${tmpDir}\r\n` })).toMatchObject({ ok: false });
      expect(chapterDirResolver.resolveSafeChapterDir({ mangaRoot: tmpDir, folderBasename: 'ch1\r\n' })).toMatchObject({
        ok: false,
      });
      expect(chapterDirResolver.resolveSafeChapterDir({ mangaRoot: tmpDir, chapterTitle: 'Ch 1\x07' })).toMatchObject({
        ok: false,
      });
      expect(
        chapterDirResolver.resolveSafeChapterDir({
          mangaRoot: tmpDir,
          offlineMangaDirAbsolute: `${tmpDir}\n`,
        })
      ).toMatchObject({ ok: false });
      expect(
        chapterDirResolver.resolveSafeChapterDir({
          mangaRoot: tmpDir,
          baseSaveDir: `${tmpDir}\r`,
          mangaTitle: 'M',
          chapterTitle: 'C1',
        })
      ).toMatchObject({ ok: false });
      expect(
        chapterDirResolver.resolveSafeChapterDir({
          mangaRoot: tmpDir,
          baseSaveDir: tmpDir,
          mangaTitle: 'M\x07',
          chapterTitle: 'C1',
        })
      ).toMatchObject({ ok: false });
    });
  });

  describe('reader/listArchivesInDirectory', () => {
    test('exports caps, rejects control chars, symlinked root dir, and symlinked/oversized archives', async () => {
      expect(listArchivesMod.MAX_ARCHIVE_SCAN_BYTES).toBe(2 * 1024 * 1024 * 1024);
      expect(listArchivesMod.MAX_SCAN_ENTRIES).toBe(10_000);
      expect(listArchivesMod.MAX_ARCHIVE_RESULTS).toBe(10_000);

      const scanDir = path.join(tmpDir, 'scan');
      const outsideDir = path.join(tmpDir, 'outside');
      fs.mkdirSync(scanDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      const outsideZip = path.join(outsideDir, 'comic.zip');
      await createZip(outsideZip, [{ name: '01.jpg' }]);
      const symZip = path.join(scanDir, 'linked.zip');
      fs.symlinkSync(outsideZip, symZip);

      const symDir = path.join(tmpDir, 'sym-scan');
      fs.symlinkSync(outsideDir, symDir);

      expect(await listArchivesMod.listArchivesInDirectory(`${scanDir}\r\n`)).toMatchObject({
        ok: false,
        files: [],
      });
      expect(await listArchivesMod.listArchivesInDirectory(symDir)).toMatchObject({
        ok: false,
        files: [],
      });

      expect(await listArchivesMod.isZipComicArchive(`${outsideZip}\r\n`)).toBe(false);
      expect(await listArchivesMod.isZipComicArchive(symZip)).toBe(false);
      expect(await listArchivesMod.isRarComicArchive(`${outsideZip}\x07`)).toBe(false);

      // Oversized archive (> MAX_ARCHIVE_SCAN_BYTES) rejected before yauzl.open
      const regularZip = path.join(scanDir, 'regular.zip');
      await createZip(regularZip, [{ name: '01.jpg' }]);
      const realLstat = fs.lstatSync;
      const lstatSpy = jest.spyOn(fs, 'lstatSync').mockImplementation((target, ...rest) => {
        const st = realLstat.call(fs, target, ...rest);
        if (path.resolve(String(target)) === path.resolve(regularZip)) {
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
            size: listArchivesMod.MAX_ARCHIVE_SCAN_BYTES + 1,
            isFile: () => true,
            isSymbolicLink: () => false,
          });
        }
        return st;
      });
      try {
        expect(await listArchivesMod.isZipComicArchive(regularZip)).toBe(false);
      } finally {
        lstatSpy.mockRestore();
      }
    });
  });

  describe('reader/findFirstImageInDirectory', () => {
    test('exports depth/entry caps, rejects control chars & symlink root, skips symlinks, and stops past MAX_WALK_DEPTH', () => {
      expect(findFirstImgMod.MAX_WALK_DEPTH).toBe(16);
      expect(findFirstImgMod.MAX_WALK_ENTRIES).toBe(50_000);

      const rootDir = path.join(tmpDir, 'root');
      const outsideDir = path.join(tmpDir, 'outside');
      fs.mkdirSync(rootDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      const outsideImg = path.join(outsideDir, 'cover.jpg');
      fs.writeFileSync(outsideImg, PNG_1x1);

      expect(findFirstImgMod.findFirstImageInDirectory(`${rootDir}\r\n`).ok).toBe(false);
      expect(findFirstImgMod.findFirstImageInDirectory(`${rootDir}\x07`).ok).toBe(false);
      expect(findFirstImgMod.findFirstImageInDirectory(outsideImg).ok).toBe(false);

      const symRoot = path.join(tmpDir, 'sym-root');
      fs.symlinkSync(outsideDir, symRoot);
      expect(findFirstImgMod.findFirstImageInDirectory(symRoot).ok).toBe(false);

      // Symlinked file & subdir inside rootDir are skipped
      fs.symlinkSync(outsideImg, path.join(rootDir, 'cover.jpg'));
      fs.symlinkSync(outsideDir, path.join(rootDir, 'linked-sub'));
      expect(findFirstImgMod.findFirstImageInDirectory(rootDir).ok).toBe(false);

      // Image deeper than MAX_WALK_DEPTH (16) is not visited
      const deepRoot = path.join(tmpDir, 'deep-root');
      let cur = deepRoot;
      for (let i = 0; i < 18; i += 1) {
        cur = path.join(cur, `d${i}`);
      }
      fs.mkdirSync(cur, { recursive: true });
      fs.writeFileSync(path.join(cur, 'deep.png'), PNG_1x1);
      expect(findFirstImgMod.findFirstImageInDirectory(deepRoot).ok).toBe(false);
    });
  });

  describe('reader/detectEbookContentType', () => {
    test('exports MAX_EBOOK_BYTES and rejects control chars, symlinked ebooks, and oversized ebooks', async () => {
      expect(detectEbookMod.MAX_EBOOK_BYTES).toBe(500 * 1024 * 1024);

      const realEpub = path.join(tmpDir, 'book.epub');
      const realMobi = path.join(tmpDir, 'book.mobi');
      fs.writeFileSync(realEpub, 'PK-epub');
      fs.writeFileSync(realMobi, 'MOBI-book');

      expect(await detectEbookMod.detectEbookContentType(`${realEpub}\r\n`)).toMatchObject({ ok: false });
      expect(await detectEbookMod.detectEbookContentType(`${realEpub}\x07`)).toMatchObject({ ok: false });

      const symEpub = path.join(tmpDir, 'sym.epub');
      const symMobi = path.join(tmpDir, 'sym.mobi');
      fs.symlinkSync(realEpub, symEpub);
      fs.symlinkSync(realMobi, symMobi);
      expect(await detectEbookMod.detectEbookContentType(symEpub)).toMatchObject({ ok: false });
      expect(await detectEbookMod.detectEbookContentType(symMobi)).toMatchObject({ ok: false });

      // Oversized file (> MAX_EBOOK_BYTES)
      const realLstat = fs.lstatSync;
      const lstatSpy = jest.spyOn(fs, 'lstatSync').mockImplementation((target, ...rest) => {
        const st = realLstat.call(fs, target, ...rest);
        if (path.resolve(String(target)) === path.resolve(realMobi)) {
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
            size: detectEbookMod.MAX_EBOOK_BYTES + 1,
            isFile: () => true,
            isSymbolicLink: () => false,
          });
        }
        return st;
      });
      try {
        expect(await detectEbookMod.detectEbookContentType(realMobi)).toMatchObject({ ok: false });
      } finally {
        lstatSpy.mockRestore();
      }
    });
  });

  describe('reader/cache/readCacheSummary', () => {
    test('exports bounds & isSensitivePath, rejects relative/control-char paths, and refuses deleting symlink targets', async () => {
      expect(readCacheSummaryMod.MAX_WALK_DEPTH).toBe(16);
      expect(readCacheSummaryMod.MAX_WALK_ENTRIES).toBe(50_000);
      expect(readCacheSummaryMod.MAX_HIDDEN_PATHS).toBe(500);
      expect(typeof readCacheSummaryMod.isSensitivePath).toBe('function');

      expect(readCacheSummaryMod.isSensitivePath('relative/cache')).toBe(true);
      expect(readCacheSummaryMod.isSensitivePath('./cache')).toBe(true);
      expect(readCacheSummaryMod.isSensitivePath(`${tmpDir}\r\n`)).toBe(true);
      expect(readCacheSummaryMod.isSensitivePath(`${tmpDir}\x07`)).toBe(true);

      const dir = path.join(tmpDir, 'cache');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'a.bin'), Buffer.alloc(64));
      expect(await readCacheSummaryMod.folderSizeBytes(`${dir}\r\n`)).toBe(0);

      const outsideHidden = path.join(tmpDir, 'outside-hidden');
      const outsideTemp = path.join(tmpDir, 'outside-temp');
      fs.mkdirSync(outsideHidden, { recursive: true });
      fs.mkdirSync(outsideTemp, { recursive: true });
      fs.writeFileSync(path.join(outsideHidden, 'keep.txt'), 'KEEP_HIDDEN');
      fs.writeFileSync(path.join(outsideTemp, 'keep.txt'), 'KEEP_TEMP');

      const symHidden = path.join(tmpDir, 'sym-hidden');
      const symTemp = path.join(tmpDir, 'sym-temp');
      fs.symlinkSync(outsideHidden, symHidden);
      fs.symlinkSync(outsideTemp, symTemp);

      await readCacheSummaryMod.clearReadCache({
        hiddenAbsolutePaths: [symHidden, 'relative/bad', `${dir}\r\n`],
        tempRoot: symTemp,
      });

      expect(fs.lstatSync(symHidden).isSymbolicLink()).toBe(true);
      expect(fs.lstatSync(symTemp).isSymbolicLink()).toBe(true);
      expect(fs.existsSync(path.join(outsideHidden, 'keep.txt'))).toBe(true);
      expect(fs.existsSync(path.join(outsideTemp, 'keep.txt'))).toBe(true);
    });
  });
});
