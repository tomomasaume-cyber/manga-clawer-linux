const fs = require('fs');
const os = require('os');
const path = require('path');

const mockHandlers = new Map();
const mockListeners = new Map();
const mockRemovedHandlers = [];
const mockRemovedListeners = [];
const mockTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mission78-test-'));
const mockExtrasDir = path.join(mockTmpRoot, 'extras-dir');

const mockShowOpenDialog = jest.fn(async () => ({ canceled: true, filePaths: [] }));
const mockShowSaveDialog = jest.fn(async () => ({ canceled: true, filePath: '' }));
const mockShellOpenPath = jest.fn(async () => '');
const mockShellOpenExternal = jest.fn(async () => {});

const mockAuthStatus = jest.fn(() => ({ connected: true, hasCredentials: true, email: 'u@e.com', clientId: 'cid' }));
const mockAuthSaveCredentials = jest.fn();
const mockListFolders = jest.fn(async () => []);
const mockRemoveReadCacheFile = jest.fn((p) => ({ ok: true, removedPath: p }));
const mockImportPack = jest.fn();
const mockSaveMetadataSettings = jest.fn((v) => v);
const mockSetManualMetadata = jest.fn(async (_id, v) => ({ ok: true, saved: v }));
const mockEnqueueDownloads = jest.fn((jobs) => jobs);

const mockConnectorsLoad = jest.fn(async () => ({ ok: true }));
const mockTestConnector = jest.fn(async () => ({ ok: true, steps: {} }));
const mockDownloadChapter = jest.fn(async () => ({ ok: true }));
const mockDownloadImageWithRetry = jest.fn(async () => ({ ok: true }));
const mockSaveBulkSession = jest.fn((_ud, siteId, sess) => ({ ok: true, siteId, sess }));

const mockDeleteFilesUnderRoots = jest.fn(async () => ({ deleted: [], errors: [] }));
const mockIsBinaryAvailable = jest.fn(() => false);
const mockResolveBinaryPath = jest.fn(() => null);
const mockDownloadEngine = jest.fn(async () => ({ ok: true }));
const mockBatchCompressImages = jest.fn(async () => ({ completed: 0, failed: 0, total: 0 }));

const mockInstallFromZip = jest.fn(async () => ({ installed: true }));
const mockDownloadAndInstall = jest.fn(async () => ({ installed: true }));

const mockCookieSet = jest.fn((siteId, cookieValue) => ({ ok: true, siteId, cookieValue }));
const mockCookieDelete = jest.fn((siteId) => ({ ok: true, siteId }));
const mockCookieSetSendEnabled = jest.fn((siteId, enabled) => ({ ok: true, siteId, enabled }));
const mockOpenLoginPopupAndGetCookies = jest.fn(async () => ({ cookies: [], loginDetected: false }));

jest.mock('electron', () => ({
  app: {
    getPath: jest.fn(() => mockTmpRoot),
    getAppPath: jest.fn(() => mockTmpRoot),
    isPackaged: false,
    on: jest.fn(),
  },
  dialog: {
    showOpenDialog: (...args) => mockShowOpenDialog(...args),
    showSaveDialog: (...args) => mockShowSaveDialog(...args),
  },
  shell: {
    openPath: (...args) => mockShellOpenPath(...args),
    openExternal: (...args) => mockShellOpenExternal(...args),
  },
  safeStorage: {
    isEncryptionAvailable: jest.fn(() => false),
  },
  ipcMain: {
    handle: jest.fn((channel, fn) => {
      mockHandlers.set(channel, fn);
    }),
    removeHandler: jest.fn((channel) => {
      mockRemovedHandlers.push(channel);
      mockHandlers.delete(channel);
    }),
    on: jest.fn((channel, fn) => {
      mockListeners.set(channel, fn);
    }),
    removeAllListeners: jest.fn((channel) => {
      mockRemovedListeners.push(channel);
      mockListeners.delete(channel);
    }),
  },
}));

jest.mock('../../gdrive/gdriveCredentialStore', () => ({
  createCredentialStore: jest.fn(() => ({})),
}));
jest.mock('../../gdrive/gdriveAuth', () => ({
  GDriveAuth: jest.fn().mockImplementation(() => ({
    status: (...args) => mockAuthStatus(...args),
    saveCredentials: (...args) => mockAuthSaveCredentials(...args),
    authorize: jest.fn(async () => ({ ok: true })),
    cancelAuthorization: jest.fn(),
    disconnect: jest.fn(),
  })),
}));
jest.mock('../../gdrive/gdriveApi', () => ({
  createDriveApi: jest.fn(() => ({
    downloadToFile: jest.fn(),
    listFolders: (...args) => mockListFolders(...args),
  })),
}));
jest.mock('../../gdrive/gdriveIndexStore', () => ({
  createIndexStore: jest.fn(() => ({})),
}));
jest.mock('../../gdrive/gdriveSyncService', () => ({
  createSyncService: jest.fn(() => ({
    isRunning: jest.fn(() => false),
    flush: jest.fn(),
    buildView: jest.fn(() => ({ series: [] })),
    allSeries: jest.fn(() => []),
    findSeries: jest.fn(() => ({ id: 's1', title: 'Series 1', volumes: [{ fileId: 'f1', name: 'v1.cbz' }] })),
    addSources: jest.fn((items) => ({ ok: true, added: items })),
    buildExportPayload: jest.fn(() => ({ payload: { manifest: {} }, coverSeriesIds: [] })),
    importCatalog: jest.fn(() => ({ ok: true, needsConfirm: false })),
  })),
}));
jest.mock('../../gdrive/gdriveReadCache', () => ({
  createReadCache: jest.fn(() => ({
    dir: mockTmpRoot,
    usage: jest.fn(() => ({ bytes: 0, files: 0 })),
    maxBytes: jest.fn(() => 1024),
    listEntries: jest.fn(() => []),
    clear: jest.fn(() => ({ removedPaths: [] })),
    removeFile: (...args) => mockRemoveReadCacheFile(...args),
  })),
  isPathInsideDir: jest.fn(() => false),
}));
jest.mock('../../gdrive/gdriveDownloadQueue', () => ({
  createDownloadQueue: jest.fn(() => ({
    list: jest.fn(() => []),
    enqueue: (...args) => mockEnqueueDownloads(...args),
    cancel: jest.fn(),
  })),
  safeFileName: jest.fn((v) => String(v || 'file').replace(/[^a-zA-Z0-9._-]/g, '_')),
}));
jest.mock('../../gdrive/gdriveCatalogPack', () => ({
  exportPack: jest.fn(async () => {}),
  importPack: (...args) => mockImportPack(...args),
  ID_RE: /^[A-Za-z0-9_-]{1,128}$/,
}));
jest.mock('../../gdrive/gdriveCoverProtocol', () => ({
  coverFilePathToUrl: jest.fn((_dir, p) => `gdrive-cover://${p}`),
}));
jest.mock('../../gdrive/gdriveMetadataService', () => ({
  createMetadataService: jest.fn(() => ({
    getStatus: jest.fn(() => ({})),
    getSettings: jest.fn(() => ({})),
    saveSettings: (...args) => mockSaveMetadataSettings(...args),
    fetchBatch: jest.fn(async () => ({ ok: true })),
    fetchSingle: jest.fn(async () => ({ ok: true })),
    cancel: jest.fn(),
    setManualMetadata: (...args) => mockSetManualMetadata(...args),
    deleteMetadata: jest.fn(async () => ({ ok: true })),
  })),
}));

jest.mock('../../platform/connectors', () => ({
  listConnectors: jest.fn(() => []),
  detectSiteIdFromUrl: jest.fn(() => null),
  get: jest.fn(() => null),
  load: (...args) => mockConnectorsLoad(...args),
  clampLatestUpdatesListingPage: jest.fn((p) => Number(p) || 1),
  fetchLatestUpdates: jest.fn(async () => ({ ok: true, results: [] })),
  fetchBulkScan: jest.fn(async () => ({ ok: true, items: [] })),
  downloadChapter: (...args) => mockDownloadChapter(...args),
  testConnector: (...args) => mockTestConnector(...args),
}));
jest.mock('../../platform/cookies/cookieManager', () => ({
  getEffectiveCookie: jest.fn(() => ''),
  set: (...args) => mockCookieSet(...args),
  delete: (...args) => mockCookieDelete(...args),
  getStatus: jest.fn(() => ({})),
  setCookieSendEnabled: (...args) => mockCookieSetSendEnabled(...args),
}));
jest.mock('../../platform/cookies/cookieExtractor', () => ({
  openLoginPopupAndGetCookies: (...args) => mockOpenLoginPopupAndGetCookies(...args),
}));
jest.mock('../../download/bandwidthLimiter', () => ({
  globalBandwidthLimiter: {
    getLimitKBps: jest.fn(() => 0),
    setLimitKBps: jest.fn((v) => Number(v) || 0),
    getSpeedBytesPerSec: jest.fn(() => 0),
  },
}));
jest.mock('../../download/bulkScanSessionStore', () => ({
  readAll: jest.fn(() => ({})),
  saveSession: (...args) => mockSaveBulkSession(...args),
}));
jest.mock('../../download/connector/connectorDownloadUtils', () => ({
  downloadImageWithRetry: (...args) => mockDownloadImageWithRetry(...args),
}));

jest.mock('../../export/image/duplicateImageScanner', () => ({
  listImportedImages: jest.fn(async () => ({ ok: true, files: [] })),
  scanDuplicateImages: jest.fn(async () => ({ ok: true, buckets: [] })),
  cancelScan: jest.fn(),
  deleteFilesUnderRoots: (...args) => mockDeleteFilesUnderRoots(...args),
}));
jest.mock('../../upscale/BinaryManager', () => ({
  BinaryManager: jest.fn().mockImplementation(() => ({
    isBinaryAvailable: (...args) => mockIsBinaryAvailable(...args),
    resolveBinaryPath: (...args) => mockResolveBinaryPath(...args),
  })),
}));
jest.mock('../../upscale/BinaryDownloader', () => ({
  downloadEngine: (...args) => mockDownloadEngine(...args),
  getPlatformDir: jest.fn(() => 'darwin-arm64'),
}));
jest.mock('../../export/image/compressImage', () => ({
  scanCompressibleImages: jest.fn(async () => ({ ok: true, images: [] })),
  batchCompressImages: (...args) => mockBatchCompressImages(...args),
  resetCompressCancel: jest.fn(),
  requestCancelCompress: jest.fn(),
}));
jest.mock('../../extras/ExtrasManager', () => ({
  defaultExtrasManager: {
    getStatus: jest.fn(() => ({ installed: false })),
    getExtrasDir: jest.fn(() => mockExtrasDir),
    installFromZip: (...args) => mockInstallFromZip(...args),
    downloadAndInstall: (...args) => mockDownloadAndInstall(...args),
    deleteExtras: jest.fn(() => ({ installed: false })),
  },
}));

const { registerGDriveIpc } = require('../../../ipc/gdrive');
const { registerDownloadIpc } = require('../../../ipc/download');
const { registerToolsIpc } = require('../../../ipc/tools');
const { registerExtrasIpc } = require('../../../ipc/extras');
const { registerCookiesIpc } = require('../../../ipc/cookies');

afterAll(() => {
  fs.rmSync(mockTmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  mockHandlers.clear();
  mockListeners.clear();
  mockRemovedHandlers.length = 0;
  mockRemovedListeners.length = 0;
  jest.clearAllMocks();
});

describe('Mission 78 — gdrive.js security hardening', () => {
  const gdRoot = path.join(mockTmpRoot, 'gd-root');
  const gdOutside = path.join(mockTmpRoot, 'gd-outside');

  beforeAll(() => {
    fs.mkdirSync(gdRoot, { recursive: true });
    fs.mkdirSync(gdOutside, { recursive: true });
    fs.writeFileSync(path.join(gdOutside, 'secret.dat'), 'SECRET');
    fs.writeFileSync(path.join(gdRoot, 'real-pack.mangadrive'), 'PACK');
    fs.symlinkSync(path.join(gdOutside, 'secret.dat'), path.join(gdRoot, 'sym-cache.cbz'));
    fs.symlinkSync(path.join(gdOutside, 'secret.dat'), path.join(gdRoot, 'sym-pack.mangadrive'));
    fs.symlinkSync(gdOutside, path.join(gdRoot, 'sym-dir'));
  });

  function setupGDrive() {
    registerGDriveIpc({
      getMainWindow: () => ({ isDestroyed: () => false, webContents: { isDestroyed: () => false, send: jest.fn() } }),
    });
  }

  test('saveCredentials rejects control chars & >2048 chars; listFolders validates folderId', async () => {
    setupGDrive();
    const saveCreds = mockHandlers.get('gdrive:saveCredentials');
    const listFolders = mockHandlers.get('gdrive:listFolders');

    expect((await saveCreds(null, { clientId: 'abc\r\n', clientSecret: 'sec' })).ok).toBe(false);
    expect((await saveCreds(null, { clientId: 'a'.repeat(2049), clientSecret: 'sec' })).ok).toBe(false);
    expect(mockAuthSaveCredentials).not.toHaveBeenCalled();

    expect((await listFolders(null, { folderId: '../../etc' })).ok).toBe(false);
    expect((await listFolders(null, { folderId: 'folder id\n' })).ok).toBe(false);
    expect(mockListFolders).not.toHaveBeenCalled();

    expect((await listFolders(null, { folderId: 'sharedWithMe' })).ok).toBe(true);
    expect((await listFolders(null, { folderId: '1AbC_dEf-123' })).ok).toBe(true);
  });

  test('download, addSources, exportCatalog, importCatalog, deleteReadCacheFile enforce path/symlink/cap guards', async () => {
    setupGDrive();
    const download = mockHandlers.get('gdrive:download');
    const addSources = mockHandlers.get('gdrive:addSources');
    const deleteCache = mockHandlers.get('gdrive:deleteReadCacheFile');
    const importCatalog = mockHandlers.get('gdrive:importCatalog');

    expect((await download(null, { seriesId: 's1', saveDir: 'relative/dir' })).ok).toBe(false);
    expect((await download(null, { seriesId: 's1', saveDir: path.join(gdRoot, 'sym-dir') })).ok).toBe(false);
    expect((await download(null, { seriesId: 's1', saveDir: gdRoot, fileIds: new Array(10001).fill('f1') })).ok).toBe(false);
    expect(mockEnqueueDownloads).not.toHaveBeenCalled();

    expect((await addSources(null, { items: new Array(201).fill({ type: 'root', input: 'x' }) })).ok).toBe(false);

    expect((await deleteCache(null, { filePath: 'rel.cbz' })).ok).toBe(false);
    expect((await deleteCache(null, { filePath: path.join(gdRoot, 'sym-cache.cbz') })).ok).toBe(false);
    expect(mockRemoveReadCacheFile).not.toHaveBeenCalled();

    mockShowOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [path.join(gdRoot, 'sym-pack.mangadrive')] });
    expect((await importCatalog(null, {})).ok).toBe(false);
    expect(mockImportPack).not.toHaveBeenCalled();
  });

  test('saveMetadataSettings & saveSeriesMetadata strip __proto__ / constructor / prototype', async () => {
    setupGDrive();
    const saveSettings = mockHandlers.get('gdrive:saveMetadataSettings');
    const saveMeta = mockHandlers.get('gdrive:saveSeriesMetadata');

    const dirty = JSON.parse('{"autoFetch":true,"__proto__":{"polluted":true},"constructor":{"bad":1},"nested":{"prototype":{"x":1},"ok":2}}');
    await saveSettings(null, dirty);
    const settingsArg = mockSaveMetadataSettings.mock.calls[0][0];
    expect(Object.prototype.hasOwnProperty.call(settingsArg, 'constructor')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(settingsArg.nested, 'prototype')).toBe(false);
    expect(settingsArg.nested.ok).toBe(2);

    await saveMeta(null, { seriesId: 's1', metadata: dirty });
    const patchArg = mockSetManualMetadata.mock.calls[0][1];
    expect(Object.prototype.hasOwnProperty.call(patchArg, 'constructor')).toBe(false);
  });
});

describe('Mission 78 — download.js security hardening', () => {
  const dlRoot = path.join(mockTmpRoot, 'dl-root');
  const dlOutside = path.join(mockTmpRoot, 'dl-outside');

  beforeAll(() => {
    fs.mkdirSync(dlRoot, { recursive: true });
    fs.mkdirSync(dlOutside, { recursive: true });
    fs.symlinkSync(dlOutside, path.join(dlRoot, 'sym-dir'));
  });

  function setupDownload() {
    registerDownloadIpc({
      setAbortRequested: jest.fn(),
      isAbortRequested: () => false,
      sendLog: jest.fn(),
      sendDownloadProgress: jest.fn(),
      getChapterFolderSettings: () => ({}),
    });
  }

  test('manga:load blocks SSRF URLs and invalid siteId while allowing public HTTPS URLs', async () => {
    setupDownload();
    const load = mockHandlers.get('manga:load');

    const blocked = [
      'file:///etc/passwd',
      'http://127.0.0.1/manga',
      'http://localhost/manga',
      'http://169.254.169.254/latest/meta-data',
      'http://[::ffff:169.254.169.254]/manga',
      'http://user:pass@example.com/manga',
      'https://example.com/manga\r\n',
    ];
    for (const url of blocked) {
      expect((await load(null, { url })).ok).toBe(false);
    }
    expect((await load(null, { site: '__proto__', url: 'https://example.com/manga/1' })).ok).toBe(false);
    expect(mockConnectorsLoad).not.toHaveBeenCalled();

    expect((await load(null, { site: 'mangadex', url: 'https://example.com/manga/1' })).ok).toBe(true);
  });

  test('downloadMangadexCovers & downloadChapter enforce SSRF, path/symlink, and array bounds', async () => {
    setupDownload();
    const dlCovers = mockHandlers.get('manga:downloadMangadexCovers');
    const dlChap = mockHandlers.get('manga:downloadChapter');

    expect((await dlCovers(null, {
      directory: path.join(dlRoot, 'sym-dir'),
      mangaTitle: 'T',
      covers: [{ id: '1', urlOriginal: 'https://uploads.mangadex.org/1.jpg' }],
    })).ok).toBe(false);

    const coverRes = await dlCovers(null, {
      directory: dlRoot,
      mangaTitle: 'T',
      covers: [
        { id: '1', urlOriginal: 'http://127.0.0.1/evil.jpg' },
        { id: '2', urlOriginal: 'file:///etc/passwd' },
      ],
    });
    expect(coverRes.successCount).toBe(0);
    expect(mockDownloadImageWithRetry).not.toHaveBeenCalled();

    expect((await dlChap(null, {
      site: 'mangadex',
      chapterUrl: 'http://169.254.169.254/latest/meta-data',
      baseSaveDir: dlRoot,
    })).ok).toBe(false);
    expect((await dlChap(null, {
      site: 'mangadex',
      chapterUrl: 'https://mangadex.org/chapter/1',
      baseSaveDir: path.join(dlRoot, 'sym-dir'),
    })).ok).toBe(false);
    expect(mockDownloadChapter).not.toHaveBeenCalled();

    await dlChap(null, {
      site: 'mangadex',
      chapterUrl: 'https://mangadex.org/chapter/1',
      baseSaveDir: dlRoot,
      prefetchChapterUrls: ['https://mangadex.org/chapter/2', 'http://127.0.0.1/bad', 'file:///etc/passwd'],
    });
    expect(mockDownloadChapter.mock.calls[0][1].prefetchChapterUrls).toEqual(['https://mangadex.org/chapter/2']);
  });

  test('app:testConnector & bulkScan:saveSession validate siteId, activeDomain, and strip __proto__', async () => {
    setupDownload();
    const testConn = mockHandlers.get('app:testConnector');
    const saveBulk = mockHandlers.get('bulkScan:saveSession');

    expect((await testConn(null, { siteId: '__proto__' })).ok).toBe(false);
    expect((await testConn(null, { siteId: 'siteA', activeDomain: '127.0.0.1' })).ok).toBe(false);
    expect((await testConn(null, { siteId: 'siteA', activeDomain: 'http://169.254.169.254' })).ok).toBe(false);
    expect(mockTestConnector).not.toHaveBeenCalled();

    expect((await saveBulk(null, { siteId: '../bad', session: {} })).ok).toBe(false);
    const dirtySess = JSON.parse('{"page":2,"__proto__":{"polluted":true},"constructor":{"bad":1}}');
    await saveBulk(null, { siteId: 'mangadex', session: dirtySess });
    const passedSess = mockSaveBulkSession.mock.calls[0][2];
    expect(Object.prototype.hasOwnProperty.call(passedSess, 'constructor')).toBe(false);
    expect(passedSess.page).toBe(2);
  });
});

describe('Mission 78 — tools.js security hardening', () => {
  const tlRoot = path.join(mockTmpRoot, 'tl-root');
  const tlOutside = path.join(mockTmpRoot, 'tl-outside');

  beforeAll(() => {
    fs.mkdirSync(tlRoot, { recursive: true });
    fs.mkdirSync(tlOutside, { recursive: true });
    fs.writeFileSync(path.join(tlRoot, 'ok.png'), Buffer.from('PNG'));
    fs.writeFileSync(path.join(tlRoot, 'secret.txt'), Buffer.from('SECRET'));
    fs.writeFileSync(path.join(tlOutside, 'out.png'), Buffer.from('OUTSIDE'));
    fs.symlinkSync(path.join(tlOutside, 'out.png'), path.join(tlRoot, 'sym.png'));
    fs.symlinkSync(tlOutside, path.join(tlRoot, 'sym-dir'));
    fs.symlinkSync(tlRoot, path.join(tlRoot, 'cycle-link'));
  });

  function setupTools() {
    registerToolsIpc({ getMainWindow: () => ({ isDestroyed: () => false }) });
  }

  test('duplicate:readPreview & fs:getFileSize reject non-images, symlinks, relative paths, and control chars', async () => {
    setupTools();
    const preview = mockHandlers.get('duplicate:readPreview');
    const fileSize = mockHandlers.get('fs:getFileSize');

    expect((await preview(null, { filePath: path.join(tlRoot, 'ok.png') })).ok).toBe(true);
    expect((await preview(null, { filePath: path.join(tlRoot, 'secret.txt') })).ok).toBe(false);
    expect((await preview(null, { filePath: path.join(tlRoot, 'sym.png') })).ok).toBe(false);
    expect((await preview(null, { filePath: 'relative.png' })).ok).toBe(false);
    expect((await preview(null, { filePath: `${path.join(tlRoot, 'ok.png')}\r\n` })).ok).toBe(false);

    expect((await fileSize(null, 'rel/a.png')).ok).toBe(false);
    expect((await fileSize(null, path.join(tlRoot, 'sym.png'))).ok).toBe(false);
    expect((await fileSize(null, tlRoot)).ok).toBe(false);
    expect((await fileSize(null, path.join(tlRoot, 'ok.png'))).ok).toBe(true);
  });

  test('fs:getFolderSize rejects symlink root and ignores symlink cycle inside folder', async () => {
    setupTools();
    const folderSize = mockHandlers.get('fs:getFolderSize');

    expect((await folderSize(null, path.join(tlRoot, 'sym-dir'))).error).toBe('invalid-path');
    expect((await folderSize(null, 'relative/dir')).error).toBe('invalid-path');

    const realRes = await folderSize(null, tlRoot);
    expect(realRes.files).toBe(2); // ok.png + secret.txt only; skips sym.png, sym-dir, cycle-link
    expect(realRes.bytes).toBe(9);
  });

  test('duplicate:deleteFiles, upscale & compress reject invalid roots/engineId/batch sizes', async () => {
    setupTools();
    const delFiles = mockHandlers.get('duplicate:deleteFiles');
    const checkBin = mockHandlers.get('upscale:checkBinary');
    const dlEngine = mockHandlers.get('upscale:downloadEngine');
    const compressStart = mockHandlers.get('compress:start');

    expect((await delFiles(null, { allowedRoots: [], paths: [path.join(tlRoot, 'ok.png')] })).ok).toBe(false);
    expect((await delFiles(null, { allowedRoots: [path.join(tlRoot, 'sym-dir')], paths: [path.join(tlRoot, 'ok.png')] })).ok).toBe(false);
    expect(mockDeleteFilesUnderRoots).not.toHaveBeenCalled();

    expect((await checkBin(null, '../evil')).ok).toBe(false);
    expect((await dlEngine(null, 'waifu2x\r\n')).ok).toBe(false);
    expect(mockIsBinaryAvailable).not.toHaveBeenCalled();
    expect(mockDownloadEngine).not.toHaveBeenCalled();

    expect((await compressStart(null, { outputDir: path.join(tlRoot, 'sym-dir') })).ok).toBe(false);
    expect((await compressStart(null, { images: new Array(10001).fill('a') })).ok).toBe(false);
    expect(mockBatchCompressImages).not.toHaveBeenCalled();
  });
});

describe('Mission 78 — extras.js security hardening', () => {
  const exRoot = path.join(mockTmpRoot, 'ex-root');
  const exOutside = path.join(mockTmpRoot, 'ex-outside');

  beforeAll(() => {
    fs.mkdirSync(exRoot, { recursive: true });
    fs.mkdirSync(exOutside, { recursive: true });
    fs.writeFileSync(path.join(exRoot, 'extras.zip'), Buffer.from('PK'));
    fs.writeFileSync(path.join(exRoot, 'bad.exe'), Buffer.from('MZ'));
    fs.writeFileSync(path.join(exOutside, 'outside.zip'), Buffer.from('PK'));
    fs.symlinkSync(path.join(exOutside, 'outside.zip'), path.join(exRoot, 'sym.zip'));
  });

  function setupExtras() {
    registerExtrasIpc({ getMainWindow: () => ({ isDestroyed: () => false }) });
  }

  test('extras:installFromZip rejects relative paths, control chars, non-zip, and symlinks; allows real zip', async () => {
    setupExtras();
    const install = mockHandlers.get('extras:installFromZip');

    expect((await install(null, { filePath: 'relative/extras.zip' })).ok).toBe(false);
    expect((await install(null, { filePath: `${path.join(exRoot, 'extras.zip')}\n` })).ok).toBe(false);
    expect((await install(null, { filePath: path.join(exRoot, 'bad.exe') })).ok).toBe(false);
    expect((await install(null, { filePath: path.join(exRoot, 'sym.zip') })).ok).toBe(false);
    expect(mockInstallFromZip).not.toHaveBeenCalled();

    expect((await install(null, { filePath: path.join(exRoot, 'extras.zip') })).ok).toBe(true);
    expect(mockInstallFromZip).toHaveBeenCalledTimes(1);
  });

  test('extras:startDownload blocks SSRF overrideUrl and allows public HTTPS or undefined', async () => {
    setupExtras();
    const start = mockHandlers.get('extras:startDownload');

    for (const bad of ['file:///etc/passwd', 'http://127.0.0.1/e.zip', 'http://169.254.169.254/e.zip', 'https://example.com/e.zip\r\n']) {
      expect((await start(null, { overrideUrl: bad })).ok).toBe(false);
    }
    expect(mockDownloadAndInstall).not.toHaveBeenCalled();

    expect((await start(null, { overrideUrl: 'https://github.com/org/repo/releases/download/v1/extras.zip' })).ok).toBe(true);
    expect((await start(null, {})).ok).toBe(true);
  });
});

describe('Mission 78 — cookies.js security hardening', () => {
  function setupCookies() {
    registerCookiesIpc({});
  }

  test('cookie:set, delete, setSendEnabled reject prototype-pollution keys and CRLF/oversized cookieValue', async () => {
    setupCookies();
    const set = mockHandlers.get('cookie:set');
    const del = mockHandlers.get('cookie:delete');
    const setSend = mockHandlers.get('cookie:setSendEnabled');

    for (const badId of ['__proto__', 'constructor', 'prototype', 'bad id\r\n', 'a'.repeat(129)]) {
      expect((await set(null, { siteId: badId, cookieValue: 'a=1' })).ok).toBe(false);
      expect((await del(null, { siteId: badId })).ok).toBe(false);
      expect((await setSend(null, { siteId: badId, enabled: true })).ok).toBe(false);
    }
    expect((await set(null, { siteId: 'siteA', cookieValue: 'a=1\r\nSet-Cookie: x=1' })).ok).toBe(false);
    expect((await set(null, { siteId: 'siteA', cookieValue: 'a'.repeat(65537) })).ok).toBe(false);
    expect(mockCookieSet).not.toHaveBeenCalled();
    expect(mockCookieDelete).not.toHaveBeenCalled();
    expect(mockCookieSetSendEnabled).not.toHaveBeenCalled();
  });

  test('cookie:extractCloudflare blocks SSRF targets and allows public HTTPS URLs', async () => {
    setupCookies();
    const extract = mockHandlers.get('cookie:extractCloudflare');

    const blocked = [
      'http://127.0.0.1/login',
      'http://localhost/login',
      'http://[::1]/login',
      'http://10.0.0.1/login',
      'http://169.254.169.254/latest/meta-data',
      'http://[::ffff:169.254.169.254]/login',
      'http://user:pass@example.com/login',
      'https://example.com/login\r\n',
    ];
    for (const targetUrl of blocked) {
      expect((await extract(null, { targetUrl })).ok).toBe(false);
    }
    expect(mockOpenLoginPopupAndGetCookies).not.toHaveBeenCalled();

    expect((await extract(null, { targetUrl: 'https://example.com/login' })).ok).toBe(true);
    expect(mockOpenLoginPopupAndGetCookies).toHaveBeenCalledWith('https://example.com/login');
  });
});
