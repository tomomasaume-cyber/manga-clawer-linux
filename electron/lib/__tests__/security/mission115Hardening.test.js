'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

let mockUserDataDir = '';
jest.mock('electron', () => ({
  app: {
    getPath: jest.fn(() => mockUserDataDir),
  },
  nativeImage: {
    createFromPath: jest.fn(() => ({ isEmpty: () => true })),
  },
}), { virtual: true });

const atomicSettingsMod = require('../../shared/atomicSettings');
const persistentStoreMod = require('../../shared/persistentStore');
const brandingStorage = require('../../platform/storage/brandingStorage');
const downloadDbMod = require('../../platform/storage/downloadDb');
const connectorDownloadUtils = require('../../download/connector/connectorDownloadUtils');

describe('Mission 115 — Shared Storage, Branding, DownloadDB & Connector Download Utils Hardening', () => {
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
    mockUserDataDir = '';
  });

  test('connectorDownloadUtils refuses control chars and symlink targets without overwriting victim, and trims padded valid filePaths', async () => {
    const root = makeTmpDir('m115-cdu-');
    const victim = path.join(root, 'victim.txt');
    const symImg = path.join(root, 'sym.png');
    const fileOutDir = path.join(root, 'not-a-dir');
    const paddedImg = path.join(root, 'padded', 'page.png');

    fs.writeFileSync(victim, 'preserve-cdu-victim', 'utf8');
    fs.symlinkSync(victim, symImg);
    fs.writeFileSync(fileOutDir, 'regular-file', 'utf8');

    const ctrlRes = await connectorDownloadUtils.downloadImageToFile('data:image/png;base64,iVBORw0KGgo=', `${paddedImg}\n`, {});
    expect(ctrlRes.ok).toBe(false);

    const symRes = await connectorDownloadUtils.downloadImageToFile('data:image/png;base64,iVBORw0KGgo=', symImg, {});
    expect(symRes.ok).toBe(false);
    expect(fs.lstatSync(symImg).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(victim, 'utf8')).toBe('preserve-cdu-victim');

    const dirRes = await connectorDownloadUtils.downloadImageToFile('data:image/png;base64,iVBORw0KGgo=', path.join(fileOutDir, 'p.png'), {});
    expect(dirRes.ok).toBe(false);

    const okRes = await connectorDownloadUtils.downloadImageToFile('data:image/png;base64,iVBORw0KGgo=', `${paddedImg}   `, {});
    expect(okRes.ok).toBe(true);
    expect(fs.existsSync(paddedImg)).toBe(true);
  });

  test('brandingStorage getBrandingDir rejects symlinked or regular-file branding directory cleanly', () => {
    const root = makeTmpDir('m115-brand-');
    mockUserDataDir = root;
    const outsideDir = path.join(root, 'outside');
    const brandingPath = path.join(root, 'branding');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.symlinkSync(outsideDir, brandingPath);

    expect(() => brandingStorage.getBrandingDir()).toThrow(/symlink|directory|branding/i);
    expect(() => brandingStorage.saveBrandingConfig({ appName: 'Hijack' })).toThrow(/symlink|directory|branding/i);
    expect(fs.existsSync(path.join(outsideDir, 'branding.json'))).toBe(false);

    fs.unlinkSync(brandingPath);
    fs.writeFileSync(brandingPath, 'not-a-dir', 'utf8');
    expect(() => brandingStorage.getBrandingDir()).toThrow();
    expect(() => brandingStorage.saveBrandingConfig({ appName: 'Hijack2' })).toThrow();
  });

  test('downloadDb trims space-padded valid mangaDir and ignores regular-file mangaDir cleanly', () => {
    const root = makeTmpDir('m115-db-');
    const mangaDir = path.join(root, 'MangaA');
    fs.mkdirSync(mangaDir, { recursive: true });

    const db = new downloadDbMod.DownloadDatabase(`${mangaDir}   `);
    db.save();
    expect(fs.existsSync(path.join(mangaDir, 'download_db.json'))).toBe(true);

    const fileDir = path.join(root, 'not-a-dir');
    fs.writeFileSync(fileDir, 'regular-file', 'utf8');
    const badDb = new downloadDbMod.DownloadDatabase(fileDir);
    expect(() => badDb.save()).not.toThrow();
    expect(fs.readFileSync(fileDir, 'utf8')).toBe('regular-file');
  });

  test('atomicSettings and persistentStore reject regular-file parent directories before temp write', () => {
    const root = makeTmpDir('m115-stores-');
    const fileAsDir = path.join(root, 'not-a-dir');
    fs.writeFileSync(fileAsDir, 'regular-file', 'utf8');

    const settingsStore = atomicSettingsMod.createSettingsStore(() => path.join(fileAsDir, 'settings.json'));
    expect(() => settingsStore.writeSettings({ theme: 'dark' })).toThrow(/symlink|directory/i);

    const persistStore = persistentStoreMod.createPersistentStore(() => fileAsDir);
    const res = persistStore.set('mangaFavorites', '[]');
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/symlink|directory/i);
  });
});
