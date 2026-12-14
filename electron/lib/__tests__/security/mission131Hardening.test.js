'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const tempRoots = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  jest.restoreAllMocks();
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup */
    }
  }
});

describe('Mission 131 Hardening', () => {
  test('export/kindle/SendToKindleService rejects nested symlinked tempRoot and filePath ancestors', async () => {
    const root = makeTempDir('m131-stk-root-');
    const outside = makeTempDir('m131-stk-out-');
    const nestedOutside = path.join(outside, 'nested');
    fs.mkdirSync(nestedOutside, { recursive: true });
    const secretBook = path.join(nestedOutside, 'secret.epub');
    fs.writeFileSync(secretBook, 'epub-data');
    const victimFile = path.join(nestedOutside, 'victim.txt');
    fs.writeFileSync(victimFile, 'keep');

    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const { createSendToKindleService, makeTempDir: mkTmp, cleanupDir } = require('../../export/kindle/SendToKindleService');
    expect(() => mkTmp(path.join(symParent, 'nested', 'tmp'))).toThrow(/symlink/i);
    cleanupDir(path.join(symParent, 'nested'));
    expect(fs.existsSync(victimFile)).toBe(true);

    const uploadMock = jest.fn(async () => ({ ok: true }));
    const svc = createSendToKindleService({
      auth: { isLoggedIn: async () => true },
      uploadClient: { uploadFile: uploadMock },
    });
    const res = await svc.sendFile({ filePath: path.join(symParent, 'nested', 'secret.epub') });
    expect(res.ok).toBe(false);
    expect(uploadMock).not.toHaveBeenCalled();
  });

  test('gdrive/gdriveApi downloadToFile rejects nested symlinked ancestors before mkdir or network fetch', async () => {
    const root = makeTempDir('m131-gapi-root-');
    const outside = makeTempDir('m131-gapi-out-');
    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const fetchMock = jest.fn();
    const { createDriveApi } = require('../../gdrive/gdriveApi');
    const api = createDriveApi({ auth: { getValidToken: async () => 'tok' }, fetch: fetchMock });

    await expect(
      api.downloadToFile('file123', path.join(symParent, 'nested-dir', 'book.cbz')),
    ).rejects.toThrow(/symlink/i);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(outside, 'nested-dir'))).toBe(false);
  });

  test('gdrive/gdriveCatalogPack rejects nested symlinked ancestors in exportPack and importPack', async () => {
    const root = makeTempDir('m131-gcp-root-');
    const outside = makeTempDir('m131-gcp-out-');
    fs.mkdirSync(path.join(outside, 'nested'), { recursive: true });
    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const { exportPack, importPack } = require('../../gdrive/gdriveCatalogPack');
    const payload = {
      manifest: { format: 1, catalogId: 'cat_1', name: 'Test', version: 1 },
      index: { items: {} },
    };

    await expect(
      exportPack(path.join(symParent, 'nested', 'out.mangadrive'), payload),
    ).rejects.toThrow(/symlink/i);
    expect(fs.existsSync(path.join(outside, 'nested', 'out.mangadrive'))).toBe(false);

    const validPack = path.join(root, 'real.mangadrive');
    await exportPack(validPack, payload);
    fs.copyFileSync(validPack, path.join(outside, 'nested', 'packed.mangadrive'));

    await expect(
      importPack(path.join(symParent, 'nested', 'packed.mangadrive')),
    ).rejects.toThrow(/symlink/i);
  });

  test('gdrive/gdriveCredentialStore rejects nested symlinked store directory ancestors without creating dirs', () => {
    const root = makeTempDir('m131-gcs-root-');
    const outside = makeTempDir('m131-gcs-out-');
    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const { createCredentialStore } = require('../../gdrive/gdriveCredentialStore');
    const store = createCredentialStore({
      filePath: path.join(symParent, 'nested-creds', 'creds.dat'),
      safeStorage: { isEncryptionAvailable: () => false },
      logger: { warn: jest.fn() },
    });

    expect(() => store.set('client_id', 'abc')).toThrow(/symlink/i);
    expect(fs.existsSync(path.join(outside, 'nested-creds'))).toBe(false);
  });

  test('gdrive/gdriveReadCache rejects nested symlinked cache directory ancestors before creating cache dir', async () => {
    const root = makeTempDir('m131-grc-root-');
    const outside = makeTempDir('m131-grc-out-');
    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const dlMock = jest.fn();
    const { createReadCache } = require('../../gdrive/gdriveReadCache');
    const cache = createReadCache({
      dir: path.join(symParent, 'nested-cache', 'files'),
      download: dlMock,
    });

    await expect(
      cache.ensure({ fileId: 'file_1', name: 'vol1.cbz', size: 10 }),
    ).rejects.toThrow(/symlink/i);
    expect(dlMock).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(outside, 'nested-cache'))).toBe(false);
  });
});
