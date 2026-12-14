'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { createIndexStore } = require('../../gdrive/gdriveIndexStore');
const { createReadCache } = require('../../gdrive/gdriveReadCache');
const { createCredentialStore } = require('../../gdrive/gdriveCredentialStore');
const { LibraryScanCache } = require('../../library/libraryScanCache');

describe('Mission 116 Hardening', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm116-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.resetModules();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('platform/cookies/cookieManager', () => {
    test('rejects space-padded symlink userDataPath and regular-file userDataPath in init()', () => {
      const outsideDir = path.join(tmpDir, 'outside-cookie-dir');
      fs.mkdirSync(outsideDir, { recursive: true });
      const symDir = path.join(tmpDir, 'sym-cookie-dir');
      fs.symlinkSync(outsideDir, symDir);

      jest.resetModules();
      const cookieManager1 = require('../../platform/cookies/cookieManager');
      expect(() => cookieManager1.init(`  ${symDir}  `)).toThrow(/symbolic link/i);

      const regFile = path.join(tmpDir, 'reg-cookie-path');
      fs.writeFileSync(regFile, 'not-a-dir', 'utf8');
      jest.resetModules();
      const cookieManager2 = require('../../platform/cookies/cookieManager');
      expect(() => cookieManager2.init(regFile)).toThrow(/symbolic link|non-directory/i);
    });

    test('refuses race-planted symlink at site-cookies.json immediately before renameSync without leaving temp files', () => {
      const cookieDir = path.join(tmpDir, 'cookie-dir');
      fs.mkdirSync(cookieDir, { recursive: true });
      const outsideFile = path.join(tmpDir, 'outside-cookie.json');
      fs.writeFileSync(outsideFile, 'keep-outside-cookie', 'utf8');

      jest.resetModules();
      const cookieManager = require('../../platform/cookies/cookieManager');
      cookieManager.setRegistry({ get: (id) => (id === 'mangadex' ? { id } : null) });
      cookieManager.init(cookieDir);
      jest.spyOn(console, 'error').mockImplementation(() => {});

      const cookiePath = path.join(cookieDir, 'site-cookies.json');
      const origWrite = fs.writeFileSync;
      jest.spyOn(fs, 'writeFileSync').mockImplementation((p, data, opts) => {
        origWrite.call(fs, p, data, opts);
        if (typeof p === 'string' && p.startsWith(`${cookiePath}.tmp-`) && !fs.existsSync(cookiePath)) {
          fs.symlinkSync(outsideFile, cookiePath);
        }
      });

      const res = cookieManager.set('mangadex', 'session=abc');
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/symbolic link/i);
      expect(cookieManager.get('mangadex')).toBe('');
      expect(fs.readFileSync(outsideFile, 'utf8')).toBe('keep-outside-cookie');
      const leftover = fs.readdirSync(cookieDir).filter((n) => n.includes('.tmp-'));
      expect(leftover).toEqual([]);
    });
  });

  describe('gdrive/gdriveIndexStore', () => {
    test('refuses regular-file dir and race-planted symlink at index.json.gz before renameSync', () => {
      const regFile = path.join(tmpDir, 'reg-idx-dir');
      fs.writeFileSync(regFile, 'not-a-dir', 'utf8');
      const badStore = createIndexStore({ dir: regFile });
      expect(() => badStore.save({ schema: 1, sources: [] })).toThrow(/symlink|non-directory/i);

      const storeDir = path.join(tmpDir, 'idx-dir');
      fs.mkdirSync(storeDir, { recursive: true });
      const outsideFile = path.join(tmpDir, 'outside-index.gz');
      fs.writeFileSync(outsideFile, 'keep-outside-idx', 'utf8');
      const indexFile = path.join(storeDir, 'index.json.gz');

      const store = createIndexStore({ dir: storeDir });
      const origWrite = fs.writeFileSync;
      jest.spyOn(fs, 'writeFileSync').mockImplementation((p, data, opts) => {
        origWrite.call(fs, p, data, opts);
        if (typeof p === 'string' && p.startsWith(`${indexFile}.part-`) && !fs.existsSync(indexFile)) {
          fs.symlinkSync(outsideFile, indexFile);
        }
      });

      expect(() => store.save({ schema: 1, sources: ['s1'] })).toThrow(/symlink/i);
      expect(fs.readFileSync(outsideFile, 'utf8')).toBe('keep-outside-idx');
      const leftover = fs.readdirSync(storeDir).filter((n) => n.includes('.part-'));
      expect(leftover).toEqual([]);
    });
  });

  describe('gdrive/gdriveReadCache', () => {
    test('rejects regular-file cache dir and post-download symlink planted at target', async () => {
      const regFile = path.join(tmpDir, 'reg-cache-dir');
      fs.writeFileSync(regFile, 'not-a-dir', 'utf8');
      const badCache = createReadCache({ dir: regFile, download: async () => {} });
      await expect(badCache.ensure({ fileId: 'f1', name: 'A.cbz', size: 5 })).rejects.toThrow(/symlink|invalid/i);

      const cacheDir = path.join(tmpDir, 'rc-dir');
      fs.mkdirSync(cacheDir, { recursive: true });
      const oldVersion = path.join(cacheDir, 'f1-old-A.cbz');
      fs.writeFileSync(oldVersion, 'keep-old-version', 'utf8');
      const outsideFile = path.join(tmpDir, 'outside-rc.cbz');
      fs.writeFileSync(outsideFile, 'keep-outside-rc', 'utf8');

      const raceCache = createReadCache({
        dir: cacheDir,
        download: async (_fileId, dest) => {
          fs.symlinkSync(outsideFile, dest);
        },
      });
      await expect(raceCache.ensure({ fileId: 'f1', name: 'A.cbz', size: 5 })).rejects.toThrow(/symlink|non-file/i);
      expect(fs.existsSync(oldVersion)).toBe(true);
      expect(fs.readFileSync(outsideFile, 'utf8')).toBe('keep-outside-rc');
    });
  });

  describe('gdrive/gdriveCredentialStore', () => {
    test('refuses regular-file parent dir and race-planted symlink before renameSync', () => {
      const regParent = path.join(tmpDir, 'reg-cred-parent');
      fs.writeFileSync(regParent, 'not-a-dir', 'utf8');
      const badStore = createCredentialStore({
        filePath: path.join(regParent, 'creds.bin'),
        logger: { warn: () => {} },
      });
      expect(() => badStore.set('refreshToken', 'secret')).toThrow(/symlink|non-directory/i);

      const credDir = path.join(tmpDir, 'cred-dir');
      fs.mkdirSync(credDir, { recursive: true });
      const credFile = path.join(credDir, 'creds.bin');
      const outsideFile = path.join(tmpDir, 'outside-cred.bin');
      fs.writeFileSync(outsideFile, 'keep-outside-cred', 'utf8');

      const store = createCredentialStore({ filePath: credFile, logger: { warn: () => {} } });
      const origWrite = fs.writeFileSync;
      jest.spyOn(fs, 'writeFileSync').mockImplementation((p, data, opts) => {
        origWrite.call(fs, p, data, opts);
        if (typeof p === 'string' && p.startsWith(`${credFile}.part-`) && !fs.existsSync(credFile)) {
          fs.symlinkSync(outsideFile, credFile);
        }
      });

      expect(() => store.set('refreshToken', 'secret')).toThrow(/symlink/i);
      expect(fs.readFileSync(outsideFile, 'utf8')).toBe('keep-outside-cred');
      const leftover = fs.readdirSync(credDir).filter((n) => n.includes('.part-'));
      expect(leftover).toEqual([]);
    });
  });

  describe('library/libraryScanCache', () => {
    test('aborts flushNow cleanly on regular-file dir or race-planted symlink without orphan temp files', () => {
      const mangaDir = path.join(tmpDir, 'manga-a');
      fs.mkdirSync(mangaDir, { recursive: true });

      const regParent = path.join(tmpDir, 'reg-scan-parent');
      fs.writeFileSync(regParent, 'not-a-dir', 'utf8');
      const badCache = new LibraryScanCache({ filePath: path.join(regParent, 'scan.json') });
      badCache.set(mangaDir, 100, 200, { title: 'A' });
      expect(() => badCache.flushNow()).not.toThrow();
      expect(fs.readFileSync(regParent, 'utf8')).toBe('not-a-dir');

      const cacheDir = path.join(tmpDir, 'scan-dir');
      fs.mkdirSync(cacheDir, { recursive: true });
      const cacheFile = path.join(cacheDir, 'scan.json');
      const outsideFile = path.join(tmpDir, 'outside-scan.json');
      fs.writeFileSync(outsideFile, 'keep-outside-scan', 'utf8');

      const cache = new LibraryScanCache({ filePath: cacheFile });
      cache.set(mangaDir, 100, 200, { title: 'A' });

      const origWrite = fs.writeFileSync;
      jest.spyOn(fs, 'writeFileSync').mockImplementation((p, data, opts) => {
        origWrite.call(fs, p, data, opts);
        if (typeof p === 'string' && p.startsWith(`${cacheFile}.tmp.`) && !fs.existsSync(cacheFile)) {
          fs.symlinkSync(outsideFile, cacheFile);
        }
      });

      expect(() => cache.flushNow()).not.toThrow();
      expect(fs.readFileSync(outsideFile, 'utf8')).toBe('keep-outside-scan');
      expect(fs.lstatSync(cacheFile).isSymbolicLink()).toBe(true);
      const leftover = fs.readdirSync(cacheDir).filter((n) => n.includes('.tmp.'));
      expect(leftover).toEqual([]);
    });
  });
});
