const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const mockHandlers = new Map();
const mockRemovedChannels = [];
const mockTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mission77-test-'));

const mockShowSaveDialog = jest.fn(async () => ({
  canceled: false,
  filePath: path.join(mockTmpRoot, 'dialog-out.cbz'),
}));
const mockShowOpenDialog = jest.fn(async () => ({ canceled: true, filePaths: [] }));
const mockShellOpenPath = jest.fn(async () => '');
const mockShellShowItemInFolder = jest.fn();

const mockFetchRemoteImageAsDataUrl = jest.fn(async (url) => `data:image/png;base64,remote:${url}`);
const mockLoadTextEpubFromFilePath = jest.fn(async () => ({
  ok: true,
  extractDir: path.join(mockTmpRoot, 'allowed-temp', 'epub-default'),
}));
const mockReadSpineItem = jest.fn(async (extractDir, href) => ({ ok: true, extractDir, href }));
const mockLoadTextPdfFromFilePath = jest.fn(async () => ({ ok: true, pageCount: 3 }));
const mockReadPdfPage = jest.fn(async (p, pageIndex) => ({ ok: true, path: p, pageIndex }));
const mockDetectEbookContentType = jest.fn(async () => ({ ok: true, contentType: 'epub' }));
const mockClearReadCache = jest.fn(async () => {});
const mockGetReadCacheSummary = jest.fn(async () => ({ bytes: 0 }));
const mockListArchivesInDirectory = jest.fn(async () => ({ ok: true, files: [] }));

const mockImportKindleCompiler = jest.fn(async (p) => ({ ok: true, path: p }));
const mockConvertSingleBook = jest.fn(async (args) => ({ ok: true, args }));
const mockBatchConvertBooks = jest.fn(async (args) => [args]);
const mockExportChaptersToCbz = jest.fn(async () => ['/tmp/out.cbz']);

const mockSaveSettings = jest.fn();
const mockLoadSettings = jest.fn(() => ({ providers: {}, apiKeys: {}, activeModel: '' }));
const mockResetSettings = jest.fn(() => ({}));
const mockTestConnection = jest.fn(async () => ({ success: true }));
const mockCreateProvider = jest.fn(() => ({ testConnection: mockTestConnection }));
const mockFetchAvailableModels = jest.fn(async () => ({ success: true, models: [] }));
const mockAxiosGet = jest.fn(async () => ({ status: 200, data: { data: [{ id: 'local-1' }] } }));
const mockAxiosFn = jest.fn();
mockAxiosFn.get = mockAxiosGet;

const mockTypeset = jest.fn(async (_buf, _layers, opts) => ({
  __capturedOpts: opts,
  toBuffer: true,
  length: 8,
  slice: () => Buffer.from('out'),
}));
const mockArchiverFile = jest.fn();
const mockArchiverFinalize = jest.fn(async () => {});
let mockPipeDest = null;

jest.mock('electron', () => ({
  app: {
    getPath: jest.fn(() => mockTmpRoot),
  },
  dialog: {
    showSaveDialog: (...args) => mockShowSaveDialog(...args),
    showOpenDialog: (...args) => mockShowOpenDialog(...args),
  },
  shell: {
    openPath: (...args) => mockShellOpenPath(...args),
    showItemInFolder: (...args) => mockShellShowItemInFolder(...args),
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

jest.mock('../../shared/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
  createLogger: jest.fn(() => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  })),
}));

jest.mock('../../export/image/fetchRemoteImageForUi', () => ({
  fetchRemoteImageAsDataUrl: (...args) => mockFetchRemoteImageAsDataUrl(...args),
}));

jest.mock('../../reader/loaders/loadTextEpub', () => ({
  loadTextEpubFromFilePath: (...args) => mockLoadTextEpubFromFilePath(...args),
  readSpineItem: (...args) => mockReadSpineItem(...args),
}));

jest.mock('../../reader/loaders/loadTextPdf', () => ({
  loadTextPdfFromFilePath: (...args) => mockLoadTextPdfFromFilePath(...args),
  readPdfPage: (...args) => mockReadPdfPage(...args),
}));

jest.mock('../../reader/detectEbookContentType', () => ({
  detectEbookContentType: (...args) => mockDetectEbookContentType(...args),
}));

jest.mock('../../reader/listArchivesInDirectory', () => ({
  listArchivesInDirectory: (...args) => mockListArchivesInDirectory(...args),
}));

jest.mock('../../reader/cache/readCacheSummary', () => ({
  getReadCacheSummary: (...args) => mockGetReadCacheSummary(...args),
  clearReadCache: (...args) => mockClearReadCache(...args),
}));

jest.mock('../../export/tools/kindleGenManager', () => ({
  getKindleCompilerStatus: jest.fn(() => ({ installed: false })),
  repairKindleCompilerIfZip: jest.fn(async () => {}),
  downloadKindleCompiler: jest.fn(async () => ({ ok: true })),
  importKindleCompiler: (...args) => mockImportKindleCompiler(...args),
}));

jest.mock('../../export/converter/formatConverter', () => ({
  convertSingleBook: (...args) => mockConvertSingleBook(...args),
  batchConvertBooks: (...args) => mockBatchConvertBooks(...args),
}));

jest.mock('../../export/exportCbz', () => {
  const actual = jest.requireActual('../../export/exportCbz');
  return {
    ...actual,
    exportChaptersToCbz: (...args) => mockExportChaptersToCbz(...args),
  };
});

jest.mock('../../translate/TranslateSettings', () => ({
  loadSettings: (...args) => mockLoadSettings(...args),
  saveSettings: (...args) => mockSaveSettings(...args),
  resetSettings: (...args) => mockResetSettings(...args),
  SOURCE_LANGUAGES: ['auto', 'ja'],
  TARGET_LANGUAGES: ['vi', 'en'],
}));

jest.mock('../../translate/providers/index', () => ({
  PROVIDER_INFO: {},
  createProvider: (...args) => mockCreateProvider(...args),
  formatProviderError: (err) => String(err?.message || err),
}));

jest.mock('../../translate/services/modelDiscoveryService', () => ({
  fetchAvailableModels: (...args) => mockFetchAvailableModels(...args),
}));

jest.mock('axios', () => mockAxiosFn);

jest.mock('archiver', () => jest.fn(() => ({
  on: jest.fn(),
  pipe: jest.fn((dest) => {
    mockPipeDest = dest;
  }),
  file: (...args) => mockArchiverFile(...args),
  abort: jest.fn(),
  finalize: jest.fn(async () => {
    await mockArchiverFinalize();
    if (mockPipeDest && typeof mockPipeDest.end === 'function') {
      mockPipeDest.end();
    }
  }),
})));

jest.mock('../../translate/pipeline/TypesettingStep', () => jest.fn().mockImplementation(() => ({
  typeset: async (...args) => {
    await mockTypeset(...args);
    return Buffer.from('typeset-ok');
  },
})));

const { registerLibraryIpc } = require('../../../ipc/library');
const { registerExportAndFilesIpc } = require('../../../ipc/translate/exportAndFilesIpc');
const { registerReaderIpc } = require('../../../ipc/reader');
const { registerEbookIpc } = require('../../../ipc/export/ebookIpc');
const { registerProvidersIpc } = require('../../../ipc/translate/providersIpc');

afterAll(() => {
  fs.rmSync(mockTmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  mockHandlers.clear();
  mockRemovedChannels.length = 0;
  jest.clearAllMocks();
});

describe('Mission 77 — library.js security hardening', () => {
  const libRoot = path.join(mockTmpRoot, 'lib-root');
  const chDir = path.join(libRoot, 'SeriesA', 'Ch 1');
  const outsideDir = path.join(mockTmpRoot, 'lib-outside');

  beforeAll(() => {
    fs.mkdirSync(chDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(chDir, '001.png'), Buffer.from('PNG_OK'));
    fs.writeFileSync(path.join(chDir, 'notes.txt'), Buffer.from('SECRET_TEXT'));
    fs.writeFileSync(path.join(outsideDir, 'secret.png'), Buffer.from('OUTSIDE_SECRET'));
    fs.mkdirSync(path.join(outsideDir, 'pdf_escape'), { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'pdf_escape', '001.png'), Buffer.from('OUTSIDE_PDF'));
    fs.symlinkSync(path.join(outsideDir, 'secret.png'), path.join(chDir, 'link.png'));
    fs.symlinkSync(path.join(outsideDir, 'pdf_escape'), path.join(chDir, '_pdf_pages'));
  });

  function setupLibrary() {
    registerLibraryIpc({
      resolveMangaRootForRead: () => path.join(libRoot, 'SeriesA'),
      getChapterFolderSettings: () => ({}),
    });
  }

  test('manga:readLocalChapterImage rejects symlinks, symlinked _pdf_pages, non-image extensions, and control chars', async () => {
    setupLibrary();
    const readImg = mockHandlers.get('manga:readLocalChapterImage');

    const okRes = await readImg(null, { chapterTitle: 'Ch 1', folderBasename: 'Ch 1', fileName: '001.png' });
    expect(okRes.ok).toBe(true);

    const symlinkFileRes = await readImg(null, { chapterTitle: 'Ch 1', folderBasename: 'Ch 1', fileName: 'link.png' });
    expect(symlinkFileRes.ok).toBe(false);

    const symlinkDirRes = await readImg(null, { chapterTitle: 'Ch 1', folderBasename: 'Ch 1', fileName: '_pdf_pages/001.png' });
    expect(symlinkDirRes.ok).toBe(false);

    const nonImgRes = await readImg(null, { chapterTitle: 'Ch 1', folderBasename: 'Ch 1', fileName: 'notes.txt' });
    expect(nonImgRes.ok).toBe(false);

    const crlfRes = await readImg(null, { chapterTitle: 'Ch 1', folderBasename: 'Ch 1', fileName: '001.png\r\n' });
    expect(crlfRes.ok).toBe(false);
  });

  test('manga:fetchRemoteImageAsDataUrl blocks SSRF URLs and allows public HTTPS URLs', async () => {
    setupLibrary();
    const fetchImg = mockHandlers.get('manga:fetchRemoteImageAsDataUrl');

    const blocked = [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'http://user:pass@example.com/a.png',
      'https://example.com/a.png\r\n',
      'http://127.0.0.1/a.png',
      'http://localhost:8080/a.png',
      'http://[::1]/a.png',
      'http://10.0.0.1/a.png',
      'http://192.168.1.5/a.png',
      'http://169.254.169.254/latest/meta-data',
      'http://[::ffff:169.254.169.254]/a.png',
    ];
    for (const url of blocked) {
      expect(await fetchImg(null, url)).toBeNull();
    }
    expect(mockFetchRemoteImageAsDataUrl).not.toHaveBeenCalled();

    const okUrl = 'https://cdn.example.com/page1.jpg';
    const res = await fetchImg(null, okUrl);
    expect(res).toContain(okUrl);
    expect(mockFetchRemoteImageAsDataUrl).toHaveBeenCalledWith(okUrl);
  });

  test('library path handlers reject relative paths, control chars, and oversized chapter arrays', async () => {
    setupLibrary();
    expect((await mockHandlers.get('manga:listLocalMangaLibrary')(null, { baseSaveDir: 'relative/dir' })).ok).toBe(false);
    expect((await mockHandlers.get('manga:countLocalChapters')(null, { baseSaveDir: 'relative/dir', mangaTitle: 'A' })).ok).toBe(false);
    expect((await mockHandlers.get('manga:loadOfflineFromDisk')(null, { baseSaveDir: `${libRoot}\n`, mangaTitle: 'A' })).ok).toBe(false);
    expect((await mockHandlers.get('manga:loadOfflineFromAbsolutePath')(null, { absoluteMangaDir: 'relative/dir' })).ok).toBe(false);
    expect((await mockHandlers.get('manga:checkChapterSubfolders')(null, { baseSaveDir: 'rel', mangaTitle: 'A', chapters: [] })).ok).toBe(false);

    const hugeChapters = new Array(10001).fill({ folderBasename: 'Ch 1' });
    expect((await mockHandlers.get('manga:filterChaptersWithLocalImages')(null, {
      absoluteMangaDir: path.join(libRoot, 'SeriesA'),
      chapters: hugeChapters,
    })).ok).toBe(false);
    expect((await mockHandlers.get('manga:checkChapterSubfolders')(null, {
      baseSaveDir: libRoot,
      mangaTitle: 'SeriesA',
      chapters: hugeChapters,
    })).ok).toBe(false);
  });
});

describe('Mission 77 — exportAndFilesIpc.js security hardening', () => {
  const expRoot = path.join(mockTmpRoot, 'exp-root');
  const expOutside = path.join(mockTmpRoot, 'exp-outside');

  beforeAll(() => {
    fs.mkdirSync(expRoot, { recursive: true });
    fs.mkdirSync(expOutside, { recursive: true });
    fs.writeFileSync(path.join(expRoot, 'valid.png'), Buffer.from('PNG_DATA'));
    fs.writeFileSync(path.join(expRoot, 'secret.json'), Buffer.from('{"token":"abc"}'));
    fs.writeFileSync(path.join(expOutside, 'outside.png'), Buffer.from('OUT_PNG'));
    fs.symlinkSync(path.join(expOutside, 'outside.png'), path.join(expRoot, 'link.png'));
    fs.symlinkSync(expOutside, path.join(expRoot, 'link_dir'));
  });

  function setupExport() {
    registerExportAndFilesIpc({
      getModelManager: () => ({ getTotalDiskUsage: () => 0, modelDir: expRoot }),
      getMainWindow: () => ({ isDestroyed: () => false }),
    });
  }

  test('translate:readImageDataUrl rejects non-images, symlinks, relative paths, and control chars', async () => {
    setupExport();
    const readUrl = mockHandlers.get('translate:readImageDataUrl');

    expect((await readUrl(null, { filePath: path.join(expRoot, 'valid.png') })).ok).toBe(true);
    expect((await readUrl(null, { filePath: path.join(expRoot, 'secret.json') })).ok).toBe(false);
    expect((await readUrl(null, { filePath: path.join(expRoot, 'link.png') })).ok).toBe(false);
    expect((await readUrl(null, { filePath: 'relative/valid.png' })).ok).toBe(false);
    expect((await readUrl(null, { filePath: `${path.join(expRoot, 'valid.png')}\r\n` })).ok).toBe(false);
  });

  test('translate:openFolder rejects symlinks, relative paths, and control chars without calling shell', async () => {
    setupExport();
    const openFolder = mockHandlers.get('translate:openFolder');

    expect((await openFolder(null, { folderPath: path.join(expRoot, 'link_dir') })).success).toBe(false);
    expect((await openFolder(null, { filePath: path.join(expRoot, 'link.png') })).success).toBe(false);
    expect((await openFolder(null, { folderPath: 'relative/path' })).success).toBe(false);
    expect((await openFolder(null, { folderPath: `${expRoot}\n` })).success).toBe(false);
    expect(mockShellOpenPath).not.toHaveBeenCalled();
    expect(mockShellShowItemInFolder).not.toHaveBeenCalled();
  });

  test('listImagesInDir & listImagesInDirRecursive reject symlink roots and skip symlink entries', async () => {
    setupExport();
    const listFlat = mockHandlers.get('translate:listImagesInDir');
    const listRec = mockHandlers.get('translate:listImagesInDirRecursive');

    expect((await listFlat(null, { dirPath: path.join(expRoot, 'link_dir') })).ok).toBe(false);
    expect((await listRec(null, { dirPath: path.join(expRoot, 'link_dir') })).ok).toBe(false);

    const flatRes = await listFlat(null, { dirPath: expRoot });
    expect(flatRes.ok).toBe(true);
    expect(flatRes.files).toEqual([path.join(expRoot, 'valid.png')]);

    const recRes = await listRec(null, { dirPath: expRoot });
    expect(recRes.ok).toBe(true);
    expect(recRes.files).toEqual([path.join(expRoot, 'valid.png')]);
  });

  test('exportEditedPage & exportEditedChapter reject SVG data URLs, symlinks, >1000 pages, and strip __proto__', async () => {
    setupExport();
    const exportPage = mockHandlers.get('translate:exportEditedPage');
    const exportChapter = mockHandlers.get('translate:exportEditedChapter');

    const svgRes = await exportPage(null, {
      imagePath: path.join(expRoot, 'valid.png'),
      renderedDataUrl: 'data:image/svg+xml;base64,PHN2Zy8+',
      options: { outputDir: expRoot },
    });
    expect(svgRes.success).toBe(false);

    const symlinkWriteRes = await exportPage(null, {
      imagePath: path.join(expRoot, 'valid.png'),
      renderedDataUrl: 'data:image/png;base64,AAAA',
      options: { savePath: path.join(expRoot, 'link.png') },
    });
    expect(symlinkWriteRes.success).toBe(false);

    const protoOpts = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"bad":1},"quality":85}');
    const pageOk = await exportPage(null, {
      imagePath: path.join(expRoot, 'valid.png'),
      options: { ...protoOpts, outputDir: expRoot },
    });
    expect(pageOk.success).toBe(true);
    const passedOpts = mockTypeset.mock.calls[0][2];
    expect(Object.prototype.hasOwnProperty.call(passedOpts, 'constructor')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(passedOpts, 'polluted')).toBe(false);

    const tooManyPages = new Array(1001).fill({ imagePath: path.join(expRoot, 'valid.png') });
    const chapLimitRes = await exportChapter(null, { pages: tooManyPages, outputDir: expRoot });
    expect(chapLimitRes.success).toBe(false);
  });

  test('translate:exportCbz rejects symlink output, caps >1000 images, sanitizes title, and skips non-images', async () => {
    setupExport();
    const exportCbz = mockHandlers.get('translate:exportCbz');

    expect((await exportCbz(null, {
      imagePaths: [path.join(expRoot, 'valid.png')],
      outputFile: path.join(expRoot, 'link.png'),
    })).success).toBe(false);

    expect((await exportCbz(null, {
      imagePaths: new Array(1001).fill(path.join(expRoot, 'valid.png')),
      outputFile: path.join(expRoot, 'out.cbz'),
    })).success).toBe(false);

    const dialogRes = await exportCbz(null, {
      imagePaths: [
        path.join(expRoot, 'valid.png'),
        path.join(expRoot, 'link.png'),
        path.join(expRoot, 'secret.json'),
      ],
      title: '../../bad:chapter*name\r\n',
    });
    expect(dialogRes.success).toBe(true);
    expect(mockShowSaveDialog.mock.calls[0][1].defaultPath).not.toContain('..');
    expect(mockShowSaveDialog.mock.calls[0][1].defaultPath).not.toMatch(/[\r\n:*]/);
    expect(mockArchiverFile).toHaveBeenCalledTimes(1);
    expect(mockArchiverFile.mock.calls[0][0]).toBe(path.join(expRoot, 'valid.png'));
  });
});

describe('Mission 77 — reader.js security hardening', () => {
  const readerRoot = path.join(mockTmpRoot, 'reader-root');
  const readerOutside = path.join(mockTmpRoot, 'reader-outside');

  beforeAll(() => {
    fs.mkdirSync(readerRoot, { recursive: true });
    fs.mkdirSync(readerOutside, { recursive: true });
    fs.writeFileSync(path.join(readerOutside, 'real.cbz'), Buffer.from('CBZ'));
    fs.writeFileSync(path.join(readerOutside, 'real.epub'), Buffer.from('EPUB'));
    fs.symlinkSync(path.join(readerOutside, 'real.cbz'), path.join(readerRoot, 'sym.cbz'));
    fs.symlinkSync(path.join(readerOutside, 'real.epub'), path.join(readerRoot, 'sym.epub'));
    fs.symlinkSync(readerOutside, path.join(mockTmpRoot, 'allowed-temp-sym'));
  });

  function setupReader() {
    const allowedRoot = path.join(mockTmpRoot, 'allowed-temp');
    fs.mkdirSync(allowedRoot, { recursive: true });
    registerReaderIpc({
      getMainWindow: () => ({ isDestroyed: () => false }),
      closeActiveReaderSessions: jest.fn(),
      getCbzTempDir: () => null,
      setCbzTempDir: jest.fn(),
      setCbzSessionId: jest.fn(),
      getCbzSessionId: () => null,
      setPdfSessionId: jest.fn(),
      getPdfSessionId: () => null,
      getCbzTempRoot: () => allowedRoot,
      isAllowedCbzTempPath: (p) => path.resolve(String(p || '')).startsWith(path.resolve(mockTmpRoot) + path.sep),
      sendLog: jest.fn(),
      sendCbzLoadProgress: jest.fn(),
    });
  }

  test('reader path handlers reject relative paths, control chars, and existing symlinks', async () => {
    setupReader();
    expect((await mockHandlers.get('manga:loadCbzFromAbsolutePath')(null, { absoluteCbzPath: 'rel.cbz' })).ok).toBe(false);
    expect((await mockHandlers.get('manga:loadCbzFromAbsolutePath')(null, { absoluteCbzPath: path.join(readerRoot, 'sym.cbz') })).ok).toBe(false);
    expect((await mockHandlers.get('manga:loadArchiveFromAbsolutePath')(null, { absolutePath: path.join(readerRoot, 'sym.cbz') })).ok).toBe(false);
    expect((await mockHandlers.get('ebook:detectContentType')(null, { absolutePath: 'rel.epub' })).ok).toBe(false);
    expect((await mockHandlers.get('ebook:detectContentType')(null, { absolutePath: path.join(readerRoot, 'sym.epub') })).ok).toBe(false);
    expect((await mockHandlers.get('ebook:loadTextEpub')(null, { absolutePath: `${path.join(readerOutside, 'real.epub')}\n` })).ok).toBe(false);
    expect((await mockHandlers.get('ebook:loadTextPdf')(null, { absolutePath: path.join(readerRoot, 'sym.epub') })).ok).toBe(false);
    expect((await mockHandlers.get('manga:listArchivesInDirectory')(null, { dir: 'rel-dir' })).ok).toBe(false);
  });

  test('ebook:readSpineItem rejects traversal, absolute href, control chars, and URL schemes', async () => {
    setupReader();
    await mockHandlers.get('ebook:loadTextEpub')(null, { absolutePath: '/books/mock.epub' });

    const badHrefs = ['../secret.xhtml', '..\\secret.xhtml', '/etc/passwd', 'file:///etc/passwd', 'http://evil.com/x', 'ch1.xhtml\r\n'];
    for (const spineItemHref of badHrefs) {
      const res = await mockHandlers.get('ebook:readSpineItem')(null, {
        absolutePath: '/books/mock.epub',
        spineItemHref,
      });
      expect(res.ok).toBe(false);
    }
    expect(mockReadSpineItem).not.toHaveBeenCalled();

    const goodRes = await mockHandlers.get('ebook:readSpineItem')(null, {
      absolutePath: '/books/mock.epub',
      spineItemHref: 'OEBPS/ch1.xhtml',
    });
    expect(goodRes.ok).toBe(true);
  });

  test('ebook:readPdfPage rejects invalid pageIndex and manga:releaseCbzTempDir refuses symlinks', async () => {
    setupReader();
    expect((await mockHandlers.get('ebook:readPdfPage')(null, { absolutePath: '/books/doc.pdf', pageIndex: -1 })).ok).toBe(false);
    expect((await mockHandlers.get('ebook:readPdfPage')(null, { absolutePath: '/books/doc.pdf', pageIndex: 1.5 })).ok).toBe(false);
    expect((await mockHandlers.get('ebook:readPdfPage')(null, { absolutePath: '/books/doc.pdf', pageIndex: NaN })).ok).toBe(false);
    expect(mockReadPdfPage).not.toHaveBeenCalled();

    const relRes = await mockHandlers.get('manga:releaseCbzTempDir')(null, {
      dir: path.join(mockTmpRoot, 'allowed-temp-sym'),
    });
    expect(relRes.ok).toBe(false);
    expect(fs.existsSync(readerOutside)).toBe(true);
  });

  test('cache:getSummary and cache:clear filter hiddenAbsolutePaths safely', async () => {
    setupReader();
    await mockHandlers.get('cache:getSummary')(null, {
      hiddenAbsolutePaths: ['relative/path', '/abs/valid.cbz', '/bad/line\nbreak', 123],
    });
    expect(mockGetReadCacheSummary).toHaveBeenCalledWith(expect.objectContaining({
      hiddenAbsolutePaths: ['/abs/valid.cbz'],
    }));
  });
});

describe('Mission 77 — ebookIpc.js security hardening', () => {
  const ebRoot = path.join(mockTmpRoot, 'eb-root');
  const ebOutside = path.join(mockTmpRoot, 'eb-outside');

  beforeAll(() => {
    fs.mkdirSync(ebRoot, { recursive: true });
    fs.mkdirSync(ebOutside, { recursive: true });
    fs.writeFileSync(path.join(ebRoot, 'book.epub'), Buffer.from('EPUB'));
    fs.writeFileSync(path.join(ebOutside, 'tool.bin'), Buffer.from('BIN'));
    fs.writeFileSync(path.join(ebOutside, 'hide.cbz'), Buffer.from('CBZ'));
    fs.symlinkSync(path.join(ebOutside, 'tool.bin'), path.join(ebRoot, 'sym-tool.bin'));
    fs.symlinkSync(path.join(ebOutside, 'hide.cbz'), path.join(ebRoot, 'sym-hide.cbz'));
    fs.symlinkSync(ebOutside, path.join(ebRoot, 'sym-dir'));
  });

  function setupEbook() {
    registerEbookIpc({
      getMainWindow: () => ({ isDestroyed: () => false }),
    });
  }

  test('ebook:importKindleGen rejects relative paths, control chars, and symlinks', async () => {
    setupEbook();
    const imp = mockHandlers.get('ebook:importKindleGen');
    expect((await imp(null, { filePath: 'relative/kindlegen' })).ok).toBe(false);
    expect((await imp(null, { filePath: `${path.join(ebRoot, 'book.epub')}\0` })).ok).toBe(false);
    expect((await imp(null, { filePath: path.join(ebRoot, 'sym-tool.bin') })).ok).toBe(false);
    expect(mockImportKindleCompiler).not.toHaveBeenCalled();
  });

  test('ebook:convertBook & batchConvert validate formats, paths, batch cap, and strip __proto__', async () => {
    setupEbook();
    const conv = mockHandlers.get('ebook:convertBook');
    const batch = mockHandlers.get('ebook:batchConvert');

    expect((await conv(null, {
      inputPath: path.join(ebRoot, 'book.epub'),
      targetFormat: 'exe',
      outputDir: ebRoot,
    })).ok).toBe(false);

    expect((await conv(null, {
      inputPath: path.join(ebRoot, 'sym-hide.cbz'),
      targetFormat: 'epub',
      outputDir: ebRoot,
    })).ok).toBe(false);

    const protoOpts = JSON.parse('{"__proto__":{"x":1},"constructor":{"y":2},"margin":10}');
    const convOk = await conv(null, {
      inputPath: path.join(ebRoot, 'book.epub'),
      targetFormat: 'pdf',
      outputDir: ebRoot,
      options: protoOpts,
    });
    expect(convOk.ok).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(mockConvertSingleBook.mock.calls[0][0].options, 'constructor')).toBe(false);

    expect((await batch(null, {
      inputPaths: new Array(501).fill(path.join(ebRoot, 'book.epub')),
      targetFormat: 'epub',
      inPlace: true,
    })).ok).toBe(false);
    expect(mockBatchConvertBooks).not.toHaveBeenCalled();
  });

  test('ebook:scanMangaDir rejects symlink dir & excludes symlink files; packManga validates formats & caps chapters', async () => {
    setupEbook();
    const scan = mockHandlers.get('ebook:scanMangaDir');
    const pack = mockHandlers.get('ebook:packManga');

    expect((await scan(null, { dir: path.join(ebRoot, 'sym-dir') })).ok).toBe(false);
    expect((await scan(null, { dir: 'rel-dir' })).ok).toBe(false);

    const realScanDir = path.join(ebRoot, 'real-books');
    fs.mkdirSync(realScanDir, { recursive: true });
    fs.writeFileSync(path.join(realScanDir, 'vol1.cbz'), Buffer.from('CBZ'));
    fs.symlinkSync(path.join(ebOutside, 'hide.cbz'), path.join(realScanDir, 'sym-vol2.cbz'));
    const scanOk = await scan(null, { dir: realScanDir });
    expect(scanOk.ok).toBe(true);
    expect(scanOk.chapters.map((c) => c.folderBasename)).toEqual(['vol1.cbz']);

    expect((await pack(null, {
      sourceDir: ebRoot,
      chapters: [{ title: 'c1', folderBasename: 'c1' }],
      targetFormat: 'html',
      outputDir: ebRoot,
    })).ok).toBe(false);

    expect((await pack(null, {
      sourceDir: ebRoot,
      chapters: new Array(10001).fill({ title: 'c1', folderBasename: 'c1' }),
      targetFormat: 'cbz',
      outputDir: ebRoot,
    })).ok).toBe(false);
  });
});

describe('Mission 77 — providersIpc.js security hardening', () => {
  function setupProviders() {
    registerProvidersIpc({
      getWebContents: () => null,
      disposePipeline: jest.fn(),
    });
  }

  test('translate:detectLocalEngines blocks SSRF customEndpoint and allows loopback with maxRedirects: 0', async () => {
    setupProviders();
    const detect = mockHandlers.get('translate:detectLocalEngines');

    const blocked = [
      'file:///etc/passwd',
      'http://169.254.169.254/latest/meta-data',
      'https://evil.example.com',
      'http://user:pass@127.0.0.1:8080',
      'http://127.0.0.1:8080/v1\r\n',
    ];
    for (const endpoint of blocked) {
      await detect(null, { endpoint });
    }
    const calledUrls = mockAxiosGet.mock.calls.map((c) => c[0]);
    expect(calledUrls.some((u) => !u.includes('11434') && !u.includes('1234'))).toBe(false);

    await detect(null, { endpoint: 'http://127.0.0.1:8080/v1' });
    const customCall = mockAxiosGet.mock.calls.find((c) => c[0] === 'http://127.0.0.1:8080/v1/models');
    expect(customCall).toBeDefined();
    expect(customCall[1]).toEqual(expect.objectContaining({ maxRedirects: 0 }));
  });

  test('testProvider & testProviderConnection reject prototype-pollution IDs and SSRF endpoints', async () => {
    setupProviders();
    const testProv = mockHandlers.get('translate:testProvider');
    const testConn = mockHandlers.get('translate:testProviderConnection');

    for (const badId of ['__proto__', 'constructor', 'prototype', 'bad id\r\n']) {
      expect((await testProv(null, { provider: badId })).success).toBe(false);
      expect((await testConn(null, { id: badId, baseUrl: 'http://127.0.0.1:11434/v1' })).success).toBe(false);
    }

    for (const badUrl of ['file:///etc/passwd', 'http://169.254.169.254/latest/meta-data', 'http://user:pw@api.openai.com']) {
      expect((await testProv(null, { provider: 'openai', endpoint: badUrl })).success).toBe(false);
      expect((await testConn(null, { id: 'custom1', baseUrl: badUrl })).success).toBe(false);
    }
    expect(mockCreateProvider).not.toHaveBeenCalled();
  });

  test('saveSettings rejects non-objects and strips prototype-pollution keys', async () => {
    setupProviders();
    const save = mockHandlers.get('translate:saveSettings');

    expect((await save(null, null)).success).toBe(false);
    expect((await save(null, ['not-an-object'])).success).toBe(false);
    expect(mockSaveSettings).not.toHaveBeenCalled();

    const dirty = JSON.parse('{"activeModel":"qwen2.5:7b","__proto__":{"polluted":true},"nested":{"constructor":{"x":1},"ok":1}}');
    expect((await save(null, dirty)).success).toBe(true);
    const savedArg = mockSaveSettings.mock.calls[0][0];
    expect(Object.prototype.hasOwnProperty.call(savedArg, 'polluted')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(savedArg.nested, 'constructor')).toBe(false);
    expect(savedArg.nested.ok).toBe(1);
  });

  test('pullOllamaModel & cancelOllamaPull validate modelName and abort on >1MB stream buffer', async () => {
    setupProviders();
    const pull = mockHandlers.get('translate:pullOllamaModel');
    const cancel = mockHandlers.get('translate:cancelOllamaPull');

    for (const badName of ['../evil', 'qwen2.5:7b\r\n', 'model with spaces', 'a'.repeat(129)]) {
      expect((await pull(null, { modelName: badName })).success).toBe(false);
      expect((await cancel(null, { modelName: badName })).success).toBe(false);
    }

    const stream = new EventEmitter();
    stream.destroy = jest.fn();
    mockAxiosFn.mockResolvedValueOnce({ data: stream });

    const pullPromise = pull(null, { modelName: 'qwen2.5:7b' });
    await new Promise((r) => setImmediate(r));
    stream.emit('data', Buffer.alloc(1024 * 1024 + 32, 'a'));
    const pullRes = await pullPromise;
    expect(pullRes.success).toBe(false);
    expect(stream.destroy).toHaveBeenCalled();
  });
});
