'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

let mockUserDataDir = '';

jest.mock('electron', () => ({
  app: {
    getPath: () => mockUserDataDir,
  },
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => true }),
  },
}), { virtual: true });

const cookieManager = require('../../platform/cookies/cookieManager');
const brandingStorage = require('../../platform/storage/brandingStorage');
const { DownloadDatabase } = require('../../platform/storage/downloadDb');
const { createSettingsStore } = require('../../shared/atomicSettings');
const { createPersistentStore } = require('../../shared/persistentStore');

describe('Mission 135 — Core Platform & Shared Storage Hardening', () => {
  let tmpDirs = [];

  function makeTmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    mockUserDataDir = '';
    jest.restoreAllMocks();
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tmpDirs = [];
  });

  test('cookieManager rejects userDataPath inside a symlinked ancestor directory', () => {
    const root = makeTmpDir('m135-cookie-');
    const outsideDir = path.join(root, 'outside');
    const outsideSub = path.join(outsideDir, 'ud');
    const symParent = path.join(root, 'sym-parent');
    fs.mkdirSync(outsideSub, { recursive: true });
    fs.writeFileSync(path.join(outsideSub, 'site-cookies.json'), JSON.stringify({ testSite: 'a=1' }), 'utf8');
    fs.symlinkSync(outsideDir, symParent);

    expect(() => cookieManager.init(path.join(symParent, 'ud'))).toThrow(/symlink|directory/i);
  });

  test('brandingStorage rejects symlinked ancestor userData dir and writes temp files with wx+0600', () => {
    const root = makeTmpDir('m135-brand-');
    const outsideDir = path.join(root, 'outside');
    const symParent = path.join(root, 'sym-parent');
    const safeUserData = path.join(root, 'safe-ud');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(safeUserData, { recursive: true });
    fs.symlinkSync(outsideDir, symParent);

    mockUserDataDir = path.join(symParent, 'ud');
    expect(() => brandingStorage.getBrandingConfig()).toThrow(/symlink/i);
    expect(fs.existsSync(path.join(outsideDir, 'ud'))).toBe(false);

    mockUserDataDir = safeUserData;
    const writeSpy = jest.spyOn(fs, 'writeFileSync');
    const cfg = brandingStorage.saveBrandingConfig({ appName: 'SafeApp', iconType: 'app' });
    expect(cfg.appName).toBe('SafeApp');
    expect(writeSpy).toHaveBeenCalledWith(
      expect.stringMatching(/\.tmp-/),
      expect.any(String),
      expect.objectContaining({ encoding: 'utf8', mode: 0o600, flag: 'wx' }),
    );
  });

  test('downloadDb rejects symlinked ancestor dirs in readFromDisk/save and writes temp file with wx+0600', () => {
    const root = makeTmpDir('m135-db-');
    const outsideDir = path.join(root, 'outside');
    const outsideManga = path.join(outsideDir, 'manga');
    const symParent = path.join(root, 'sym-parent');
    const safeManga = path.join(root, 'safe-manga');
    fs.mkdirSync(outsideManga, { recursive: true });
    fs.mkdirSync(safeManga, { recursive: true });
    fs.writeFileSync(
      path.join(outsideManga, 'download_db.json'),
      JSON.stringify({ mangaTitle: 'Leaked', chapters: {} }),
      'utf8',
    );
    fs.symlinkSync(outsideDir, symParent);

    const dbRead = new DownloadDatabase(path.join(symParent, 'manga'));
    dbRead.readFromDisk();
    expect(dbRead.record.mangaTitle).toBe('');

    const dbBlockedSave = new DownloadDatabase(path.join(symParent, 'new-manga'));
    dbBlockedSave.record.mangaTitle = 'Blocked';
    dbBlockedSave.save();
    expect(fs.existsSync(path.join(outsideDir, 'new-manga'))).toBe(false);

    const writeSpy = jest.spyOn(fs, 'writeFileSync');
    const dbSafe = new DownloadDatabase(safeManga);
    dbSafe.record.mangaTitle = 'SafeTitle';
    dbSafe.save();
    expect(writeSpy).toHaveBeenCalledWith(
      expect.stringMatching(/\.tmp$/),
      expect.any(String),
      expect.objectContaining({ encoding: 'utf8', mode: 0o600, flag: 'wx' }),
    );
  });

  test('atomicSettings rejects symlinked ancestor dirs in read/write and writes temp file with wx+0600', () => {
    const root = makeTmpDir('m135-settings-');
    const outsideDir = path.join(root, 'outside');
    const outsideSub = path.join(outsideDir, 'sub');
    const symParent = path.join(root, 'sym-parent');
    const safeSettings = path.join(root, 'safe', 'settings.json');
    fs.mkdirSync(outsideSub, { recursive: true });
    fs.writeFileSync(path.join(outsideSub, 'settings.json'), JSON.stringify({ secret: 'leaked' }), 'utf8');
    fs.symlinkSync(outsideDir, symParent);

    const storeRead = createSettingsStore(() => path.join(symParent, 'sub', 'settings.json'));
    expect(storeRead.readSettings()).toEqual({});

    const storeWrite = createSettingsStore(() => path.join(symParent, 'brandnew', 'settings.json'));
    expect(() => storeWrite.writeSettings({ a: 1 })).toThrow(/symlink|directory/i);
    expect(fs.existsSync(path.join(outsideDir, 'brandnew'))).toBe(false);

    const writeSpy = jest.spyOn(fs, 'writeFileSync');
    const safeStore = createSettingsStore(() => safeSettings);
    expect(safeStore.writeSettings({ ok: true })).toEqual({ ok: true });
    expect(writeSpy).toHaveBeenCalledWith(
      expect.stringMatching(/\.tmp$/),
      expect.any(String),
      expect.objectContaining({ encoding: 'utf8', mode: 0o600, flag: 'wx' }),
    );
  });

  test('persistentStore rejects symlinked ancestor dirs in get/set and writes temp file with wx+0600', () => {
    const root = makeTmpDir('m135-pstore-');
    const outsideDir = path.join(root, 'outside');
    const outsideSub = path.join(outsideDir, 'sub');
    const symParent = path.join(root, 'sym-parent');
    const safeDir = path.join(root, 'safe-pstore');
    fs.mkdirSync(outsideSub, { recursive: true });
    fs.mkdirSync(safeDir, { recursive: true });
    fs.writeFileSync(path.join(outsideSub, 'mangaFavorites.json'), JSON.stringify([{ title: 'leaked' }]), 'utf8');
    fs.symlinkSync(outsideDir, symParent);

    const storeSym = createPersistentStore(() => path.join(symParent, 'sub'));
    expect(storeSym.get('mangaFavorites')).toBeNull();
    const storeSymWrite = createPersistentStore(() => path.join(symParent, 'brandnew'));
    expect(storeSymWrite.set('mangaFavorites', '[]').ok).toBe(false);
    expect(fs.existsSync(path.join(outsideDir, 'brandnew'))).toBe(false);

    const writeSpy = jest.spyOn(fs, 'writeFileSync');
    const storeSafe = createPersistentStore(() => safeDir);
    expect(storeSafe.set('mangaFavorites', '[{"id":"1"}]')).toEqual({ ok: true });
    expect(writeSpy).toHaveBeenCalledWith(
      expect.stringMatching(/\.tmp$/),
      expect.any(String),
      expect.objectContaining({ encoding: 'utf8', mode: 0o600, flag: 'wx' }),
    );
  });
});
