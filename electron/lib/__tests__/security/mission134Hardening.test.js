'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

jest.mock('electron', () => ({
  session: {
    defaultSession: {
      getCacheSize: (cb) => {
        if (typeof cb === 'function') cb(0);
        return Promise.resolve(0);
      },
      clearCache: (cb) => {
        if (typeof cb === 'function') cb();
        return Promise.resolve();
      },
    },
  },
}), { virtual: true });

const { loadMobiFromFilePath } = require('../../reader/loaders/loadMobiForOfflineRead');
const { loadTextEpubFromFilePath, readSpineItem } = require('../../reader/loaders/loadTextEpub');
const { ensureChapterPdfRenderedAsPngPages } = require('../../library/ensureChapterPdfRenderedAsPngPages');
const { folderSizeBytes, clearReadCache } = require('../../reader/cache/readCacheSummary');
const bulkScanSessionStore = require('../../download/bulkScanSessionStore');

describe('Mission 134 — Remaining Loaders, Cache Cleanup & BulkScanStore Hardening', () => {
  let tmpDirs = [];

  function makeTmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    jest.restoreAllMocks();
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tmpDirs = [];
  });

  test('loadMobiForOfflineRead rejects symlinked ancestor dirs on mobiPath and tempRoot before mkdir', async () => {
    const root = makeTmpDir('m134-mobi-');
    const realDir = path.join(root, 'books');
    const symDir = path.join(root, 'sym-books');
    const outsideTemp = path.join(root, 'outside-temp');
    const symTempParent = path.join(root, 'sym-temp');
    const safeTemp = path.join(root, 'safe-temp');
    fs.mkdirSync(realDir, { recursive: true });
    fs.mkdirSync(outsideTemp, { recursive: true });
    fs.mkdirSync(safeTemp, { recursive: true });
    fs.symlinkSync(realDir, symDir);
    fs.symlinkSync(outsideTemp, symTempParent);

    const mobiPath = path.join(realDir, 'novel.mobi');
    fs.writeFileSync(mobiPath, 'BOOKMOBI', 'utf8');

    const mkdirSpy = jest.spyOn(fs.promises, 'mkdir');
    expect((await loadMobiFromFilePath(path.join(symDir, 'novel.mobi'), { tempRoot: safeTemp })).ok).toBe(false);
    expect((await loadMobiFromFilePath(mobiPath, { tempRoot: path.join(symTempParent, 'nested') })).ok).toBe(false);
    expect(mkdirSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(outsideTemp, 'nested'))).toBe(false);
  });

  test('loadTextEpub rejects symlinked ancestor dirs in loadTextEpubFromFilePath and readSpineItem and rejects regular-file tempRoot', async () => {
    const root = makeTmpDir('m134-textepub-');
    const realDir = path.join(root, 'books');
    const symDir = path.join(root, 'sym-books');
    const outsideTemp = path.join(root, 'outside-temp');
    const symTempParent = path.join(root, 'sym-temp');
    const fileTempRoot = path.join(root, 'file-temp');
    const safeTemp = path.join(root, 'safe-temp');
    fs.mkdirSync(realDir, { recursive: true });
    fs.mkdirSync(outsideTemp, { recursive: true });
    fs.mkdirSync(safeTemp, { recursive: true });
    fs.writeFileSync(fileTempRoot, 'not-a-dir', 'utf8');
    fs.symlinkSync(realDir, symDir);
    fs.symlinkSync(outsideTemp, symTempParent);

    const epubPath = path.join(realDir, 'story.epub');
    fs.writeFileSync(epubPath, 'not-a-real-zip', 'utf8');

    const extractRoot = path.join(realDir, 'extracted');
    fs.mkdirSync(extractRoot, { recursive: true });
    fs.writeFileSync(path.join(extractRoot, 'ch1.xhtml'), '<p>hello</p>', 'utf8');

    const mkdirSpy = jest.spyOn(fs.promises, 'mkdir');
    expect((await loadTextEpubFromFilePath(path.join(symDir, 'story.epub'), { tempRoot: safeTemp })).ok).toBe(false);
    expect((await loadTextEpubFromFilePath(epubPath, { tempRoot: path.join(symTempParent, 'nested') })).ok).toBe(false);
    expect((await loadTextEpubFromFilePath(epubPath, { tempRoot: fileTempRoot })).ok).toBe(false);
    expect(mkdirSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(outsideTemp, 'nested'))).toBe(false);

    expect((await readSpineItem(path.join(symDir, 'extracted'), 'ch1.xhtml')).ok).toBe(false);
  });

  test('ensureChapterPdfRenderedAsPngPages rejects chapterDir accessed through a symlinked ancestor directory', async () => {
    const root = makeTmpDir('m134-chap-');
    const outsideDir = path.join(root, 'outside');
    const outsideChapter = path.join(outsideDir, 'ch1');
    const symParent = path.join(root, 'sym-parent');
    fs.mkdirSync(outsideChapter, { recursive: true });
    fs.writeFileSync(path.join(outsideChapter, 'doc.pdf'), '%PDF-1.4', 'utf8');
    fs.symlinkSync(outsideDir, symParent);

    const res = await ensureChapterPdfRenderedAsPngPages(path.join(symParent, 'ch1'));
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/symlink|thư mục chương hợp lệ/i);
  });

  test('readCacheSummary skips symlinked ancestor directories in folderSizeBytes and clearReadCache without deleting outside targets', async () => {
    const root = makeTmpDir('m134-cache-');
    const outsideDir = path.join(root, 'outside');
    const outsideSub = path.join(outsideDir, 'hidden');
    const outsideTemp = path.join(outsideDir, 'temp');
    const symParent = path.join(root, 'sym-parent');
    fs.mkdirSync(outsideSub, { recursive: true });
    fs.mkdirSync(outsideTemp, { recursive: true });
    fs.writeFileSync(path.join(outsideSub, 'keep.txt'), 'preserve-hidden', 'utf8');
    fs.writeFileSync(path.join(outsideTemp, 'keep.txt'), 'preserve-temp', 'utf8');
    fs.symlinkSync(outsideDir, symParent);

    const symSub = path.join(symParent, 'hidden');
    const symTemp = path.join(symParent, 'temp');

    expect(await folderSizeBytes(symSub)).toBe(0);
    await clearReadCache({ hiddenAbsolutePaths: [symSub], tempRoot: symTemp });
    expect(fs.existsSync(path.join(outsideSub, 'keep.txt'))).toBe(true);
    expect(fs.existsSync(path.join(outsideTemp, 'keep.txt'))).toBe(true);
  });

  test('bulkScanSessionStore rejects symlinked ancestor dirs in readAll/writeAll and writes temp file with wx+0600', () => {
    const root = makeTmpDir('m134-scan-');
    const outsideDir = path.join(root, 'outside');
    const outsideSub = path.join(outsideDir, 'ud');
    const symParent = path.join(root, 'sym-parent');
    const safeDir = path.join(root, 'safe-ud');
    fs.mkdirSync(outsideSub, { recursive: true });
    fs.mkdirSync(safeDir, { recursive: true });
    fs.writeFileSync(
      path.join(outsideSub, bulkScanSessionStore.FILENAME),
      JSON.stringify({ siteA: { scannedAt: '2026-01-01', items: [{ url: 'u' }], selectedUrls: [] } }),
      'utf8',
    );
    fs.symlinkSync(outsideDir, symParent);

    expect(bulkScanSessionStore.readAll(path.join(symParent, 'ud'))).toEqual({});
    expect(bulkScanSessionStore.writeAll(path.join(symParent, 'brandnew'), { s: { items: [1] } })).toBe(false);
    expect(fs.existsSync(path.join(outsideDir, 'brandnew'))).toBe(false);

    const writeSpy = jest.spyOn(fs, 'writeFileSync');
    const saved = bulkScanSessionStore.saveSession(safeDir, 'siteA', { items: [{ url: 'ok' }] });
    expect(saved.ok).toBe(true);
    expect(writeSpy).toHaveBeenCalledWith(
      expect.stringMatching(/\.part-/),
      expect.any(String),
      expect.objectContaining({ encoding: 'utf8', mode: 0o600, flag: 'wx' }),
    );
  });
});
