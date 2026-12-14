const fs = require('fs');
const os = require('os');
const path = require('path');

const mockHandlers = new Map();
const mockRemovedChannels = [];
const mockShowOpenDialog = jest.fn(async () => ({ canceled: true, filePaths: [] }));
const mockTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-ipc-test-'));
const mockLoadTextEpubFromFilePath = jest.fn();
const mockClearReadCache = jest.fn(async () => {});
const mockGetReadCacheSummary = jest.fn(async () => ({ bytes: 0 }));

jest.mock('electron', () => ({
  app: {
    getPath: jest.fn(() => mockTmpRoot),
  },
  dialog: {
    showOpenDialog: (...args) => mockShowOpenDialog(...args),
  },
  shell: {
    openPath: jest.fn(),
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

jest.mock('../../reader/loaders/loadTextEpub', () => ({
  loadTextEpubFromFilePath: (...args) => mockLoadTextEpubFromFilePath(...args),
  readSpineItem: jest.fn(async (extractDir, href) => ({ ok: true, extractDir, href })),
}));

jest.mock('../../reader/cache/readCacheSummary', () => ({
  getReadCacheSummary: (...args) => mockGetReadCacheSummary(...args),
  clearReadCache: (...args) => mockClearReadCache(...args),
}));

const { findFirstImageInDirectory } = require('../../reader/findFirstImageInDirectory');
const { registerReaderIpc } = require('../../../ipc/reader');

const EXPECTED_CHANNELS = [
  'manga:listCbzInDirectory',
  'manga:findFirstImageInDirectory',
  'manga:loadCbzFromAbsolutePath',
  'manga:pickAndLoadCbz',
  'manga:releaseCbzTempDir',
  'manga:pickAndLoadArchive',
  'manga:loadArchiveFromAbsolutePath',
  'manga:listArchivesInDirectory',
  'ebook:detectContentType',
  'ebook:loadTextEpub',
  'ebook:readSpineItem',
  'ebook:loadTextPdf',
  'ebook:readPdfPage',
  'ebook:releaseEbook',
  'cache:getSummary',
  'cache:clear',
];

describe('findFirstImageInDirectory', () => {
  const scanRoot = path.join(mockTmpRoot, 'cover-scan');

  afterAll(() => {
    fs.rmSync(mockTmpRoot, { recursive: true, force: true });
  });

  test('picks Chapter 1 page instead of LIFO Chapter 20 page in pre-order natural DFS', () => {
    const ch1 = path.join(scanRoot, 'natural', 'Chapter 1');
    const ch2 = path.join(scanRoot, 'natural', 'Chapter 2');
    const ch20 = path.join(scanRoot, 'natural', 'Chapter 20');
    fs.mkdirSync(ch1, { recursive: true });
    fs.mkdirSync(ch2, { recursive: true });
    fs.mkdirSync(ch20, { recursive: true });

    fs.writeFileSync(path.join(ch1, '001.jpg'), '1');
    fs.writeFileSync(path.join(ch2, '001.jpg'), '2');
    fs.writeFileSync(path.join(ch20, '001.jpg'), '20');

    const res = findFirstImageInDirectory(path.join(scanRoot, 'natural'));
    expect(res).toEqual({
      ok: true,
      path: path.join(ch1, '001.jpg'),
    });
  });

  test('prioritizes explicit cover filename over earlier numbered page', () => {
    const dir = path.join(scanRoot, 'cover-priority');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '001.jpg'), '1');
    fs.writeFileSync(path.join(dir, 'cover.png'), 'cover');

    const res = findFirstImageInDirectory(dir);
    expect(res).toEqual({
      ok: true,
      path: path.join(dir, 'cover.png'),
    });
  });
});

describe('registerReaderIpc hardening', () => {
  const allowedRoot = path.join(mockTmpRoot, 'allowed-temp');
  const outsideVictim = path.join(mockTmpRoot, 'outside-victim');

  beforeEach(() => {
    mockHandlers.clear();
    mockRemovedChannels.length = 0;
    mockShowOpenDialog.mockClear();
    mockLoadTextEpubFromFilePath.mockReset();
    mockClearReadCache.mockClear();
    fs.mkdirSync(allowedRoot, { recursive: true });
    fs.mkdirSync(outsideVictim, { recursive: true });
    fs.writeFileSync(path.join(outsideVictim, 'keep.txt'), 'safe');
  });

  function makeContext({ destroyed = false } = {}) {
    let cbzTemp = null;
    let cbzSid = null;
    let pdfSid = null;
    return {
      getMainWindow: () => ({ isDestroyed: () => destroyed }),
      closeActiveReaderSessions: jest.fn(),
      getCbzTempDir: () => cbzTemp,
      setCbzTempDir: (v) => { cbzTemp = v; },
      setCbzSessionId: (v) => { cbzSid = v; },
      getCbzSessionId: () => cbzSid,
      setPdfSessionId: (v) => { pdfSid = v; },
      getPdfSessionId: () => pdfSid,
      getCbzTempRoot: () => allowedRoot,
      isAllowedCbzTempPath: (p) => path.resolve(String(p || '')).startsWith(path.resolve(allowedRoot) + path.sep),
      sendLog: jest.fn(),
      sendCbzLoadProgress: jest.fn(),
    };
  }

  test('calls removeHandler before registering all 16 reader IPC channels', () => {
    registerReaderIpc(makeContext());
    expect(mockRemovedChannels.sort()).toEqual([...EXPECTED_CHANNELS].sort());
    expect([...mockHandlers.keys()].sort()).toEqual([...EXPECTED_CHANNELS].sort());
  });

  test('handles undefined payloads safely across handlers without crashing', async () => {
    registerReaderIpc(makeContext());
    expect(await mockHandlers.get('manga:findFirstImageInDirectory')(null, undefined)).toMatchObject({ ok: false });
    expect(await mockHandlers.get('manga:loadCbzFromAbsolutePath')(null, undefined)).toMatchObject({ ok: false });
    expect(await mockHandlers.get('manga:loadArchiveFromAbsolutePath')(null, undefined)).toMatchObject({ ok: false });
    expect(await mockHandlers.get('manga:releaseCbzTempDir')(null, undefined)).toMatchObject({ ok: false });
    expect(await mockHandlers.get('ebook:detectContentType')(null, undefined)).toMatchObject({ ok: false });
    expect(await mockHandlers.get('ebook:loadTextEpub')(null, undefined)).toMatchObject({ ok: false });
    expect(await mockHandlers.get('ebook:readSpineItem')(null, undefined)).toMatchObject({ ok: false });
    expect(await mockHandlers.get('ebook:loadTextPdf')(null, undefined)).toMatchObject({ ok: false });
    expect(await mockHandlers.get('ebook:readPdfPage')(null, undefined)).toMatchObject({ ok: false });
    expect(await mockHandlers.get('ebook:releaseEbook')(null, undefined)).toMatchObject({ ok: false });
  });

  test('omits destroyed mainWindow when calling dialog.showOpenDialog', async () => {
    registerReaderIpc(makeContext({ destroyed: true }));

    await mockHandlers.get('manga:pickAndLoadCbz')(null);
    expect(mockShowOpenDialog).toHaveBeenCalledTimes(1);
    expect(mockShowOpenDialog.mock.calls[0]).toHaveLength(1);

    await mockHandlers.get('manga:pickAndLoadArchive')(null);
    expect(mockShowOpenDialog).toHaveBeenCalledTimes(2);
    expect(mockShowOpenDialog.mock.calls[1]).toHaveLength(1);
  });

  test('cleans up replaced EPUB extractDir, guards ebook:releaseEbook with temp containment, and clears ebook cache on cache:clear', async () => {
    registerReaderIpc(makeContext());

    const extract1 = path.join(allowedRoot, 'epub-1');
    const extract2 = path.join(allowedRoot, 'epub-2');
    fs.mkdirSync(extract1, { recursive: true });
    fs.mkdirSync(extract2, { recursive: true });

    mockLoadTextEpubFromFilePath
      .mockResolvedValueOnce({ ok: true, extractDir: extract1 })
      .mockResolvedValueOnce({ ok: true, extractDir: extract2 })
      .mockResolvedValueOnce({ ok: true, extractDir: outsideVictim });

    await mockHandlers.get('ebook:loadTextEpub')(null, { absolutePath: '/books/novel.epub' });
    expect(fs.existsSync(extract1)).toBe(true);

    // Reloading same EPUB cleans up old extract1
    await mockHandlers.get('ebook:loadTextEpub')(null, { absolutePath: '/books/novel.epub' });
    expect(fs.existsSync(extract1)).toBe(false);
    expect(fs.existsSync(extract2)).toBe(true);

    // cache:clear removes cache entry so readSpineItem asks user to reload
    await mockHandlers.get('cache:clear')(null, {});
    expect(mockClearReadCache).toHaveBeenCalledTimes(1);
    const readAfterClear = await mockHandlers.get('ebook:readSpineItem')(null, {
      absolutePath: '/books/novel.epub',
      spineItemHref: 'ch1.xhtml',
    });
    expect(readAfterClear.ok).toBe(false);

    // Attempting releaseEbook on a non-temp path must NEVER delete outsideVictim
    await mockHandlers.get('ebook:loadTextEpub')(null, { absolutePath: '/books/unsafe.epub' });
    await mockHandlers.get('ebook:releaseEbook')(null, { absolutePath: '/books/unsafe.epub' });
    expect(fs.existsSync(path.join(outsideVictim, 'keep.txt'))).toBe(true);
  });
});
