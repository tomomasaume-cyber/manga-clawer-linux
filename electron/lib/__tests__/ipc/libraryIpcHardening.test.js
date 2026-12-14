const fs = require('fs');
const os = require('os');
const path = require('path');

const mockHandlers = new Map();
const mockRemovedChannels = [];
const mockTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-ipc-test-'));

jest.mock('electron', () => ({
  app: {
    getPath: jest.fn(() => mockTmpRoot),
  },
  ipcMain: {
    handle: jest.fn((channel, fn) => {
      mockHandlers.set(channel, fn);
    }),
    removeHandler: jest.fn((channel) => {
      mockRemovedChannels.push(channel);
      mockHandlers.delete(channel);
    }),
  },
}));

const { resolveSafeChapterDir, getImageMimeType } = require('../../library/chapterDirResolver');
const { registerLibraryIpc } = require('../../../ipc/library');

const EXPECTED_CHANNELS = [
  'manga:countLocalChapters',
  'manga:computeFavoriteChapterSync',
  'manga:listLocalMangaLibrary',
  'manga:loadOfflineFromAbsolutePath',
  'manga:loadOfflineFromDisk',
  'manga:filterChaptersWithLocalImages',
  'manga:listChapterImageFiles',
  'manga:readLocalChapterImage',
  'manga:checkChapterSubfolders',
  'manga:fetchRemoteImageAsDataUrl',
  'manga:filterExistingPaths',
];

describe('chapterDirResolver', () => {
  test('maps image MIME types accurately including BMP', () => {
    expect(getImageMimeType('01.png')).toBe('image/png');
    expect(getImageMimeType('01.webp')).toBe('image/webp');
    expect(getImageMimeType('01.gif')).toBe('image/gif');
    expect(getImageMimeType('01.avif')).toBe('image/avif');
    expect(getImageMimeType('01.bmp')).toBe('image/bmp');
    expect(getImageMimeType('01.BMP')).toBe('image/bmp');
    expect(getImageMimeType('01.jpg')).toBe('image/jpeg');
  });

  test('resolves dot, single, and nested folders inside mangaRoot while blocking traversal and absolute paths', () => {
    const mangaRoot = path.join(mockTmpRoot, 'manga-series');
    const nestedDir = path.join(mangaRoot, 'Vol 1', 'Ch 1');
    fs.mkdirSync(nestedDir, { recursive: true });

    expect(resolveSafeChapterDir({ mangaRoot, folderBasename: '.' })).toEqual({
      ok: true,
      chapterDir: path.resolve(mangaRoot),
      listOptions: {},
    });

    expect(resolveSafeChapterDir({ mangaRoot, folderBasename: 'Vol 1/Ch 1' })).toEqual({
      ok: true,
      chapterDir: path.resolve(nestedDir),
      listOptions: {},
    });

    for (const bad of ['../outside', 'Vol 1/../../outside', 'a\\..\\..\\outside', '/etc/passwd', 'C:\\Windows\\System32', 'ch1\0bad']) {
      const res = resolveSafeChapterDir({ mangaRoot, folderBasename: bad });
      expect(res.ok).toBe(false);
    }
  });
});

describe('registerLibraryIpc hardening', () => {
  const seriesRoot = path.join(mockTmpRoot, 'library-series');
  const outsideDir = path.join(mockTmpRoot, 'outside');

  beforeAll(() => {
    fs.mkdirSync(path.join(seriesRoot, 'Ch 1'), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'secret.png'), Buffer.from('secret-bytes'));
    fs.writeFileSync(path.join(seriesRoot, 'Ch 1', 'page.bmp'), Buffer.from('BM-fake-bmp'));
  });

  afterAll(() => {
    fs.rmSync(mockTmpRoot, { recursive: true, force: true });
  });

  function makeContext() {
    return {
      resolveMangaRootForRead: () => seriesRoot,
      getChapterFolderSettings: () => ({}),
    };
  }

  beforeEach(() => {
    mockHandlers.clear();
    mockRemovedChannels.length = 0;
  });

  test('calls removeHandler before registering all 11 library IPC channels', () => {
    registerLibraryIpc(makeContext());
    expect(mockRemovedChannels.sort()).toEqual([...EXPECTED_CHANNELS].sort());
    expect([...mockHandlers.keys()].sort()).toEqual([...EXPECTED_CHANNELS].sort());
  });

  test('handles undefined payloads gracefully across handlers without throwing TypeError', async () => {
    registerLibraryIpc(makeContext());

    expect(await mockHandlers.get('manga:countLocalChapters')(null, undefined)).toMatchObject({ ok: false, count: 0 });
    expect(await mockHandlers.get('manga:computeFavoriteChapterSync')(null, undefined)).toMatchObject({ ok: false });
    expect(await mockHandlers.get('manga:listLocalMangaLibrary')(null, undefined)).toMatchObject({ ok: false, items: [] });
    expect(await mockHandlers.get('manga:loadOfflineFromAbsolutePath')(null, undefined)).toMatchObject({ ok: false });
    expect(await mockHandlers.get('manga:loadOfflineFromDisk')(null, undefined)).toMatchObject({ ok: false });
    expect(await mockHandlers.get('manga:listChapterImageFiles')(null, undefined)).toMatchObject({ ok: false, files: [] });
    expect(await mockHandlers.get('manga:filterChaptersWithLocalImages')(null, undefined)).toMatchObject({ ok: false, chapters: [] });
    expect(await mockHandlers.get('manga:readLocalChapterImage')(null, undefined)).toMatchObject({ ok: false });
    expect(await mockHandlers.get('manga:checkChapterSubfolders')(null, undefined)).toMatchObject({ ok: false, affected: [] });
  });

  test('blocks mid-path folderBasename traversal and returns BMP data URL with image/bmp MIME', async () => {
    registerLibraryIpc(makeContext());

    const traversalRes = await mockHandlers.get('manga:readLocalChapterImage')(null, {
      chapterTitle: 'Secret',
      folderBasename: 'Ch 1/../../outside',
      fileName: 'secret.png',
    });
    expect(traversalRes.ok).toBe(false);

    const bmpRes = await mockHandlers.get('manga:readLocalChapterImage')(null, {
      chapterTitle: 'Ch 1',
      folderBasename: 'Ch 1',
      fileName: 'page.bmp',
    });
    expect(bmpRes.ok).toBe(true);
    expect(bmpRes.dataUrl.startsWith('data:image/bmp;base64,')).toBe(true);
  });
});
