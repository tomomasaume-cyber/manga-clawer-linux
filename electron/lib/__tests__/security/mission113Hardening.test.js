'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const mockHandlers = new Map();
let mockUserDataDir = '';

jest.mock('electron', () => ({
  app: {
    getPath: jest.fn(() => mockUserDataDir),
  },
  ipcMain: {
    handle: jest.fn((channel, fn) => {
      mockHandlers.set(channel, fn);
    }),
    removeHandler: jest.fn((channel) => {
      mockHandlers.delete(channel);
    }),
  },
  dialog: {
    showOpenDialog: jest.fn(async () => ({ canceled: true, filePaths: [] })),
    showSaveDialog: jest.fn(async () => ({ canceled: true })),
  },
  shell: {
    openPath: jest.fn(async () => ''),
    showItemInFolder: jest.fn(),
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s) => Buffer.from(s),
    decryptString: (b) => b.toString('utf8'),
  },
}), { virtual: true });

const ipcGuards = require('../../../ipc/ipcGuards');
const { saveSession } = require('../../translate/session/sessionPersistence');
const { createProject } = require('../../translate/session/projectStore');
const { registerExportAndFilesIpc } = require('../../../ipc/translate/exportAndFilesIpc');
const { registerExportIpc } = require('../../../ipc/export');
const { registerGDriveIpc } = require('../../../ipc/gdrive');
const { exportPack } = require('../../gdrive/gdriveCatalogPack');

describe('Mission 113 — Session Persistence, IPC Guards & IPC File Export Hardening', () => {
  let tmpDirs = [];

  function makeTmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    jest.restoreAllMocks();
    mockHandlers.clear();
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tmpDirs = [];
    mockUserDataDir = '';
  });

  test('ipcGuards writeTextAtomic and writeTextAtomicAsync trim space-padded valid paths instead of resolving under cwd', async () => {
    const root = makeTmpDir('m113-guards-');
    const syncTarget = path.join(root, 'nested', 'sync.txt');
    const asyncTarget = path.join(root, 'nested', 'async.txt');

    ipcGuards.writeTextAtomic(`  ${syncTarget}  `, 'hello-sync');
    expect(fs.existsSync(syncTarget)).toBe(true);
    expect(fs.readFileSync(syncTarget, 'utf8')).toBe('hello-sync');

    await ipcGuards.writeTextAtomicAsync(`  ${asyncTarget}  `, 'hello-async');
    expect(fs.existsSync(asyncTarget)).toBe(true);
    expect(fs.readFileSync(asyncTarget, 'utf8')).toBe('hello-async');
  });

  test('sessionPersistence saveSession rejects regular-file projDir or blobsDir cleanly', () => {
    const root = makeTmpDir('m113-sess-');
    mockUserDataDir = root;
    const created = createProject({ name: 'Mission113' });
    expect(created.success).toBe(true);
    const projectId = created.project.id;
    const projDir = path.join(root, 'manga-studio-session', 'projects', projectId);
    const blobsDir = path.join(projDir, 'blobs');

    fs.rmSync(blobsDir, { recursive: true, force: true });
    fs.writeFileSync(blobsDir, 'not-a-directory', 'utf8');

    const res = saveSession({ name: 'Mission113', pages: [] }, projectId);
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/symlink|non-directory|directory/i);
  });

  test('exportAndFilesIpc translate:exportCbz does not create empty corrupt outputFile when zero valid images exist and rejects regular-file output dir', async () => {
    const root = makeTmpDir('m113-extfiles-');
    registerExportAndFilesIpc({
      getModelManager: () => null,
      getMainWindow: () => null,
    });
    const exportCbzHandler = mockHandlers.get('translate:exportCbz');
    expect(typeof exportCbzHandler).toBe('function');

    const existingCbz = path.join(root, 'existing.cbz');
    fs.writeFileSync(existingCbz, 'keep-existing-cbz', 'utf8');

    const emptyRes = await exportCbzHandler({}, {
      imagePaths: [path.join(root, 'missing.png')],
      outputFile: existingCbz,
      title: 'Test',
    });
    expect(emptyRes.success).toBe(false);
    expect(fs.readFileSync(existingCbz, 'utf8')).toBe('keep-existing-cbz');

    const fileOutDir = path.join(root, 'file-out-dir');
    fs.writeFileSync(fileOutDir, 'regular-file', 'utf8');
    const badDirRes = await exportCbzHandler({}, {
      imagePaths: [path.join(root, 'missing.png')],
      outputFile: path.join(fileOutDir, 'out.cbz'),
      title: 'Test',
    });
    expect(badDirRes.success).toBe(false);
  });

  test('ebookIpc ebook:packManga rejects regular-file outputDir cleanly', async () => {
    const root = makeTmpDir('m113-ebook-');
    registerExportIpc({
      getMainWindow: () => null,
      getChapterFolderSettings: () => ({}),
      materializeIfSession: async () => ({ ok: true, materialized: false }),
    });
    const packManga = mockHandlers.get('ebook:packManga');
    expect(typeof packManga).toBe('function');

    const chDir = path.join(root, 'ch1');
    fs.mkdirSync(chDir, { recursive: true });
    fs.writeFileSync(path.join(chDir, '01.png'), 'png', 'utf8');
    const fileOutDir = path.join(root, 'not-a-dir');
    fs.writeFileSync(fileOutDir, 'regular-file', 'utf8');

    const res = await packManga({}, {
      chapters: [{ title: 'Ch1', path: chDir }],
      format: 'cbz',
      outputDir: fileOutDir,
      outputBaseName: 'OutBook',
    });
    expect(res.ok).toBe(false);
  });

  test('gdrive:importCatalog refuses writing covers if target cover directory is a regular file', async () => {
    const root = makeTmpDir('m113-gdrive-');
    mockUserDataDir = path.join(root, 'userData');
    fs.mkdirSync(mockUserDataDir, { recursive: true });

    const packPath = path.join(root, 'cat.mangadrive');
    const tinyJpg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    await exportPack(packPath, {
      manifest: { format: 1, version: 1, catalogId: 'cat_113', name: 'Cat 113' },
      index: { items: {} },
      metadata: {},
      covers: { series_1: tinyJpg },
    });

    // Register IPC so default gdrive dir uses mockUserDataDir
    registerGDriveIpc({ getMainWindow: () => null });
    const importHandler = mockHandlers.get('gdrive:importCatalog');
    expect(typeof importHandler).toBe('function');

    // Pre-plant a regular file at covers/catalog-cat_113 BEFORE importing covers
    const coversDir = path.join(mockUserDataDir, 'gdrive-library', 'covers');
    const coverFile = path.join(coversDir, 'catalog-cat_113');
    fs.mkdirSync(coversDir, { recursive: true });
    fs.writeFileSync(coverFile, 'regular-file', 'utf8');

    const res = await importHandler({}, { filePath: packPath, force: true });
    expect(res.ok).toBe(false);
    expect(fs.readFileSync(coverFile, 'utf8')).toBe('regular-file');
  });
});
