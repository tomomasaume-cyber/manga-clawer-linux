'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

let mockUserData = os.tmpdir();
const mockCreateFromBuffer = jest.fn((buf) => ({
  isEmpty: () => !buf || buf.length === 0,
  toPNG: () => buf,
}));
const mockCreateFromPath = jest.fn((p) => ({
  isEmpty: () => !fs.existsSync(p),
  mockPath: p,
}));

jest.mock('electron', () => ({
  app: {
    getPath: () => mockUserData,
  },
  ipcMain: {
    handle: jest.fn(),
  },
  nativeImage: {
    createFromBuffer: (...args) => mockCreateFromBuffer(...args),
    createFromPath: (...args) => mockCreateFromPath(...args),
    createEmpty: jest.fn(() => ({ isEmpty: () => true })),
  },
}));

const projectStore = require('../../translate/session/projectStore');
const sessionPersistence = require('../../translate/session/sessionPersistence');
const paths = require('../../translate/session/paths');
const downloadDbMod = require('../../platform/storage/downloadDb');
const brandingStorage = require('../../platform/storage/brandingStorage');
const cookieManager = require('../../platform/cookies/cookieManager');

describe('Mission 93 Hardening', () => {
  describe('translate/session/projectStore', () => {
    let tmpDir;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm93-proj-'));
      mockUserData = tmpDir;
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('exports size cap constants for index, legacy session, and legacy blobs', () => {
      expect(projectStore.MAX_INDEX_FILE_BYTES).toBe(10 * 1024 * 1024);
      expect(projectStore.MAX_LEGACY_SESSION_BYTES).toBe(50 * 1024 * 1024);
      expect(projectStore.MAX_LEGACY_BLOB_BYTES).toBe(50 * 1024 * 1024);
    });

    test('refuses symlinked projects.json on read and refuses overwriting symlinked projects.json on write', () => {
      const outsideIndex = path.join(tmpDir, 'outside-projects.json');
      const outsidePayload = JSON.stringify({
        activeProjectId: 'leaked',
        projects: [{ id: 'leaked', name: 'Leaked Project' }],
      });
      fs.writeFileSync(outsideIndex, outsidePayload, 'utf8');

      const projectsDir = paths.getProjectsDir();
      fs.mkdirSync(projectsDir, { recursive: true });
      const indexFile = paths.getProjectsIndexFile();
      fs.symlinkSync(outsideIndex, indexFile);

      const readRes = projectStore.readProjectsIndex();
      expect(readRes.activeProjectId).not.toBe('leaked');
      expect(readRes.projects.some((p) => p.id === 'leaked')).toBe(false);

      expect(() =>
        projectStore.writeProjectsIndex({
          activeProjectId: 'default',
          projects: [{ id: 'default', name: 'OverwriteAttempt' }],
        })
      ).toThrow(/symbolic link|symlink/i);
      expect(fs.readFileSync(outsideIndex, 'utf8')).toBe(outsidePayload);
    });

    test('refuses reading oversized projects.json (> MAX_INDEX_FILE_BYTES)', () => {
      const projectsDir = paths.getProjectsDir();
      fs.mkdirSync(projectsDir, { recursive: true });
      const indexFile = paths.getProjectsIndexFile();
      fs.writeFileSync(
        indexFile,
        JSON.stringify({
          activeProjectId: 'oversized',
          projects: [{ id: 'oversized', name: 'Oversized' }],
        }),
        'utf8'
      );

      const realLstat = fs.lstatSync;
      const lstatSpy = jest.spyOn(fs, 'lstatSync').mockImplementation((target, ...rest) => {
        const st = realLstat.call(fs, target, ...rest);
        if (path.resolve(String(target)) === path.resolve(indexFile)) {
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
            size: projectStore.MAX_INDEX_FILE_BYTES + 1,
            isFile: () => true,
            isSymbolicLink: () => false,
          });
        }
        return st;
      });

      try {
        const res = projectStore.readProjectsIndex();
        expect(res.activeProjectId).not.toBe('oversized');
        expect(res.projects.some((p) => p.id === 'oversized')).toBe(false);
      } finally {
        lstatSpy.mockRestore();
      }
    });

    test('legacy migration ignores symlinked session/blobs, blocks symlink targets, and sanitizes projName', () => {
      const sessionDir = paths.getSessionDir();
      const legacyBlobsDir = path.join(sessionDir, 'blobs');
      fs.mkdirSync(legacyBlobsDir, { recursive: true });

      const outsideBlob = path.join(tmpDir, 'outside.bin');
      fs.writeFileSync(outsideBlob, 'SECRET_BLOB');
      fs.symlinkSync(outsideBlob, path.join(legacyBlobsDir, 'linked.bin'));
      fs.writeFileSync(path.join(legacyBlobsDir, 'regular.bin'), 'OK_BLOB');

      const preDefaultBlobs = paths.getProjectBlobsDir('default');
      fs.mkdirSync(preDefaultBlobs, { recursive: true });
      const clobberTarget = path.join(tmpDir, 'do-not-clobber.txt');
      fs.writeFileSync(clobberTarget, 'ORIGINAL');
      fs.symlinkSync(clobberTarget, path.join(preDefaultBlobs, 'regular.bin'));

      fs.writeFileSync(
        path.join(sessionDir, 'session.json'),
        JSON.stringify({
          pages: [{ id: 'p1', filename: `Evil\x00\r\n${'N'.repeat(200)}.png` }],
        }),
        'utf8'
      );

      const index = projectStore.readProjectsIndex();
      expect(index.projects[0].name.length).toBeLessThanOrEqual(projectStore.MAX_PROJECT_NAME_LENGTH);
      expect(index.projects[0].name).not.toMatch(/[\u0000-\u001f\u007f]/);
      expect(fs.existsSync(path.join(preDefaultBlobs, 'linked.bin'))).toBe(false);
      expect(fs.readFileSync(clobberTarget, 'utf8')).toBe('ORIGINAL');

      // Also verify symlinked legacy session.json is ignored completely
      const tmpDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'm93-proj2-'));
      try {
        mockUserData = tmpDir2;
        const outsideSession = path.join(tmpDir2, 'outside-legacy.json');
        fs.writeFileSync(
          outsideSession,
          JSON.stringify({ pages: [{ id: 'x', filename: 'leaked-legacy.png' }] }),
          'utf8'
        );
        fs.mkdirSync(paths.getSessionDir(), { recursive: true });
        fs.symlinkSync(outsideSession, path.join(paths.getSessionDir(), 'session.json'));

        const idx2 = projectStore.readProjectsIndex();
        expect(idx2.projects[0].pageCount).toBe(0);
        expect(idx2.projects[0].name).toBe('Dự án mặc định');
      } finally {
        fs.rmSync(tmpDir2, { recursive: true, force: true });
      }
    });

    test('renameProject refuses reading or overwriting a symlinked project session.json', () => {
      const created = projectStore.createProject({ name: 'Rename Target' });
      expect(created.success).toBe(true);
      const pid = created.project.id;

      const sessionFile = paths.getProjectSessionFile(pid);
      fs.unlinkSync(sessionFile);

      const outsideSession = path.join(tmpDir, 'outside-session.json');
      const original = JSON.stringify({ id: pid, name: 'Untouched Outside' });
      fs.writeFileSync(outsideSession, original, 'utf8');
      fs.symlinkSync(outsideSession, sessionFile);

      const res = projectStore.renameProject({ projectId: pid, name: 'Updated Name' });
      expect(res.success).toBe(true);
      expect(fs.lstatSync(sessionFile).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(outsideSession, 'utf8')).toBe(original);
    });
  });

  describe('translate/session/sessionPersistence', () => {
    let tmpDir;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm93-sess-'));
      mockUserData = tmpDir;
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('resolveSafeCoverThumb rejects SVG, HTML, javascript, file, and control-char URLs while keeping safe PNG data URLs', () => {
      const goodPng = `data:image/png;base64,${Buffer.from('png').toString('base64')}`;
      expect(sessionPersistence.resolveSafeCoverThumb({ dataUrl: goodPng })).toBe(goodPng);

      const unsafe = [
        { coverThumb: 'data:image/svg+xml;base64,PHN2Zy8+' },
        { dataUrl: 'data:image/svg+xml;base64,PHN2Zy8+' },
        { coverThumb: 'data:text/html,<script>alert(1)</script>' },
        { coverThumb: 'javascript:alert(1)' },
        { dataUrl: 'javascript:alert(1)' },
        { coverThumb: 'file:///etc/passwd' },
        { coverThumb: 'https://example.com/a.jpg\r\n' },
      ];
      for (const page of unsafe) {
        expect(sessionPersistence.resolveSafeCoverThumb(page)).toBeNull();
      }
    });

    test('saveSession sanitizes project name metadata and refuses symlinked session.json or blobs dir', () => {
      const created = projectStore.createProject({ name: 'InitName' });
      const pid = created.project.id;

      const longControlName = `Title\x00\r\n${'X'.repeat(200)}`;
      const savedOk = sessionPersistence.saveSession(
        {
          name: longControlName,
          pages: [{ id: 'p1', filename: '01.png' }],
        },
        pid
      );
      expect(savedOk.success).toBe(true);
      const raw = JSON.parse(fs.readFileSync(paths.getProjectSessionFile(pid), 'utf8'));
      expect(raw.name).not.toMatch(/[\u0000-\u001f\u007f]/);
      expect(raw.name.length).toBe(120);

      // Symlinked session.json blocks loadSession/hasSession/saveSession
      const sessionFile = paths.getProjectSessionFile(pid);
      fs.unlinkSync(sessionFile);
      const outsideFile = path.join(tmpDir, 'outside-sess.json');
      const outsideContent = JSON.stringify({ id: pid, pages: [{ id: 'leaked' }] });
      fs.writeFileSync(outsideFile, outsideContent, 'utf8');
      fs.symlinkSync(outsideFile, sessionFile);

      expect(sessionPersistence.hasSession(pid)).toEqual({ hasSession: false });
      expect(sessionPersistence.loadSession(pid).success).toBe(false);
      expect(sessionPersistence.saveSession({ pages: [] }, pid).success).toBe(false);
      expect(fs.readFileSync(outsideFile, 'utf8')).toBe(outsideContent);
    });

    test('deletePageBlobs, clearSession, and deleteProject refuse to follow symlinks', () => {
      const sampleBase64 = Buffer.from('protected-blob').toString('base64');
      const sampleDataUrl = `data:image/png;base64,${sampleBase64}`;
      const page = { id: 'p1', cleanDataUrl: sampleDataUrl };
      const { hashContent } = require('../../translate/session/blobStore');
      const hash = hashContent(sampleBase64);

      const p1 = projectStore.createProject({ name: 'P1' }).project.id;
      const blobsDir = paths.getProjectBlobsDir(p1);
      fs.mkdirSync(blobsDir, { recursive: true });

      const outsideBlob = path.join(tmpDir, 'outside-blob.bin');
      fs.writeFileSync(outsideBlob, 'KEEP_BLOB');
      fs.symlinkSync(outsideBlob, path.join(blobsDir, `${hash}.bin`));
      sessionPersistence.deletePageBlobs(page, [], p1);
      expect(fs.readFileSync(outsideBlob, 'utf8')).toBe('KEEP_BLOB');

      // Symlinked blobs directory blocks clearSession
      const p2 = projectStore.createProject({ name: 'P2' }).project.id;
      const p2Blobs = paths.getProjectBlobsDir(p2);
      fs.rmSync(p2Blobs, { recursive: true, force: true });
      const outsideDir = path.join(tmpDir, 'outside-blobs-dir');
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, 'keep.txt'), 'SAFE');
      fs.symlinkSync(outsideDir, p2Blobs);

      expect(sessionPersistence.clearSession(p2).success).toBe(false);
      expect(fs.existsSync(path.join(outsideDir, 'keep.txt'))).toBe(true);

      // Symlinked project directory blocks deleteProject
      const p3 = projectStore.createProject({ name: 'P3' }).project.id;
      const p3Dir = paths.getProjectDir(p3);
      fs.rmSync(p3Dir, { recursive: true, force: true });
      const outsideProjDir = path.join(tmpDir, 'outside-proj-dir');
      fs.mkdirSync(outsideProjDir, { recursive: true });
      fs.writeFileSync(path.join(outsideProjDir, 'keep.txt'), 'SAFE_PROJ');
      fs.symlinkSync(outsideProjDir, p3Dir);

      expect(sessionPersistence.deleteProject({ projectId: p3 }).success).toBe(false);
      expect(fs.existsSync(path.join(outsideProjDir, 'keep.txt'))).toBe(true);
    });
  });

  describe('platform/storage/downloadDb', () => {
    let tmpDir;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm93-ddb-'));
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('rejects control chars before trim on paths and chapter titles while preserving prototype-key chapters', () => {
      expect(() => new downloadDbMod.DownloadDatabase(`${tmpDir}\r\n`)).toThrow(/Invalid mangaDir/i);
      expect(() => new downloadDbMod.DownloadDatabase(`${tmpDir}\x07`)).toThrow(/Invalid mangaDir/i);

      const chDir = path.join(tmpDir, 'ch1');
      expect(downloadDbMod.resolveSafePagePath(`${chDir}\r\n`, '001.jpg')).toBeNull();
      expect(downloadDbMod.resolveSafePagePath(chDir, '001.jpg\r\n')).toBeNull();
      expect(downloadDbMod.resolveSafePagePath(chDir, '001\x07.jpg')).toBeNull();

      const db = new downloadDbMod.DownloadDatabase(tmpDir);
      db.initChapter('Ch 1\r\n', 'https://example.com/1', 1, [{ index: 0, fileName: '001.jpg', status: 'pending' }]);
      expect(db.hasChapter('Ch 1\r\n')).toBe(false);

      db.initChapter('__proto__', 'https://example.com/p', 1, [{ index: 0, fileName: '001.jpg', status: 'pending' }]);
      expect(db.hasChapter('__proto__')).toBe(true);
      expect(({}).url).toBeUndefined();
    });

    test('refuses reading or overwriting symlinked download_db.json and refuses symlinked page/chapter targets', () => {
      const mangaDir = path.join(tmpDir, 'Manga');
      fs.mkdirSync(mangaDir, { recursive: true });
      const outsideDb = path.join(tmpDir, 'outside-db.json');
      const outsideContent = JSON.stringify({
        mangaTitle: 'Leaked',
        chapters: { 'Ch 1': { url: 'u', status: 'completed', pages: [] } },
      });
      fs.writeFileSync(outsideDb, outsideContent, 'utf8');
      fs.symlinkSync(outsideDb, path.join(mangaDir, 'download_db.json'));

      const db = downloadDbMod.loadOrCreate(mangaDir, 'SafeTitle', 'https://example.com', 'test');
      expect(db.record.mangaTitle).toBe('SafeTitle');
      expect(db.hasChapter('Ch 1')).toBe(false);

      db.initChapter('Ch Safe', 'https://example.com/safe', 0, []);
      expect(fs.readFileSync(outsideDb, 'utf8')).toBe(outsideContent);

      // Symlinked page file and symlinked chapterDir must fail completion checks
      const mangaDir2 = path.join(tmpDir, 'Manga2');
      const chDir = path.join(mangaDir2, 'Ch1');
      fs.mkdirSync(chDir, { recursive: true });
      const externalImg = path.join(tmpDir, 'ext.jpg');
      fs.writeFileSync(externalImg, 'imgdata');
      fs.symlinkSync(externalImg, path.join(chDir, '001.jpg'));

      const db2 = new downloadDbMod.DownloadDatabase(mangaDir2);
      db2.initChapter('Ch1', 'https://example.com/ch1', 1, [
        { index: 0, fileName: '001.jpg', status: 'completed' },
      ]);
      db2.markChapterCompleted('Ch1');
      expect(db2.isChapterComplete('Ch1', chDir)).toBe(false);
      expect(db2.getMissingPages('Ch1', chDir)).toHaveLength(1);

      const chLink = path.join(mangaDir2, 'ChLink');
      fs.symlinkSync(chDir, chLink);
      fs.writeFileSync(path.join(chDir, '002.jpg'), 'imgdata2');
      db2.initChapter('ChLink', 'https://example.com/chl', 1, [
        { index: 0, fileName: '002.jpg', status: 'completed' },
      ]);
      db2.markChapterCompleted('ChLink');
      expect(db2.isChapterComplete('ChLink', chLink)).toBe(false);
    });
  });

  describe('platform/storage/brandingStorage', () => {
    let tmpDir;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm93-brand-'));
      mockUserData = tmpDir;
      mockCreateFromBuffer.mockClear();
      mockCreateFromPath.mockClear();
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('exports MAX_CONFIG_BYTES and ignores symlinked branding.json / custom_icon.png on read and reset', () => {
      expect(brandingStorage.MAX_CONFIG_BYTES).toBe(64 * 1024);

      const brandingDir = path.join(tmpDir, 'branding');
      fs.mkdirSync(brandingDir, { recursive: true });

      const outsideCfg = path.join(tmpDir, 'outside-branding.json');
      const outsideCfgRaw = JSON.stringify({ appName: 'Leaked App', iconType: 'custom' });
      fs.writeFileSync(outsideCfg, outsideCfgRaw, 'utf8');
      fs.symlinkSync(outsideCfg, path.join(brandingDir, 'branding.json'));

      const outsideIcon = path.join(tmpDir, 'outside-icon.png');
      fs.writeFileSync(outsideIcon, 'OUTSIDE_PNG');
      fs.symlinkSync(outsideIcon, path.join(brandingDir, 'custom_icon.png'));

      const cfg = brandingStorage.getBrandingConfig();
      expect(cfg.appName).toBe(brandingStorage.DEFAULT_APP_NAME);
      expect(cfg.iconType).toBe('app');
      expect(cfg.customIconPath).toBeNull();
      expect(cfg.customIconDataUrl).toBeNull();

      brandingStorage.resetBrandingConfig();
      expect(fs.readFileSync(outsideCfg, 'utf8')).toBe(outsideCfgRaw);
      expect(fs.readFileSync(outsideIcon, 'utf8')).toBe('OUTSIDE_PNG');
    });

    test('refuses overwriting symlinked branding.json or custom_icon.png and blocks symlinked customIconPath in resolveNativeIcon', () => {
      const brandingDir = path.join(tmpDir, 'branding');
      fs.mkdirSync(brandingDir, { recursive: true });

      const outsideTarget = path.join(tmpDir, 'outside-target.json');
      fs.writeFileSync(outsideTarget, 'ORIGINAL_TARGET', 'utf8');
      fs.symlinkSync(outsideTarget, path.join(brandingDir, 'branding.json'));

      expect(() =>
        brandingStorage.saveBrandingConfig({ appName: 'Overwrite', iconType: 'electron' })
      ).toThrow(/symbolic link|symlink/i);
      expect(fs.readFileSync(outsideTarget, 'utf8')).toBe('ORIGINAL_TARGET');

      const outsideIcon = path.join(tmpDir, 'outside-custom.png');
      fs.writeFileSync(outsideIcon, 'REAL_ICON');
      const symlinkIconPath = path.join(brandingDir, 'custom_icon.png');
      fs.symlinkSync(outsideIcon, symlinkIconPath);

      brandingStorage.resolveNativeIcon({
        iconType: 'custom',
        customIconPath: symlinkIconPath,
      });
      brandingStorage.resolveNativeIcon({
        iconType: 'custom',
        customIconPath: `${symlinkIconPath}\r\n`,
      });
      expect(mockCreateFromPath).not.toHaveBeenCalledWith(symlinkIconPath);
      expect(mockCreateFromPath).not.toHaveBeenCalledWith(`${symlinkIconPath}\r\n`);
    });
  });

  describe('platform/cookies/cookieManager', () => {
    let tmpDir;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm93-cookie-'));
      cookieManager._reset();
    });

    afterEach(() => {
      cookieManager._reset();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('exports MAX_COOKIE_FILE_BYTES and validates userDataPath control chars & symlinks on init', () => {
      expect(cookieManager.MAX_COOKIE_FILE_BYTES).toBe(2 * 1024 * 1024);

      expect(() => cookieManager.init(`${tmpDir}\r\n`)).toThrow(/Invalid userDataPath/i);
      expect(() => cookieManager.init(`${tmpDir}\x07`)).toThrow(/Invalid userDataPath/i);

      const symDir = path.join(tmpDir, 'sym-user-data');
      const realDir = path.join(tmpDir, 'real-user-data');
      fs.mkdirSync(realDir, { recursive: true });
      fs.symlinkSync(realDir, symDir);
      expect(() => cookieManager.init(symDir)).toThrow(/symbolic link|Invalid userDataPath/i);

      const dir2 = path.join(tmpDir, 'u2');
      fs.mkdirSync(dir2, { recursive: true });
      const outsideCookies = path.join(tmpDir, 'outside-cookies.json');
      fs.writeFileSync(outsideCookies, JSON.stringify({ otakusic: 'secret=1' }), 'utf8');
      fs.symlinkSync(outsideCookies, path.join(dir2, 'site-cookies.json'));

      expect(() => cookieManager.init(dir2)).toThrow(/symbolic link|symlink/i);
      expect(cookieManager.get('otakusic')).toBe('');
    });

    test('rejects non-newline control chars in cookie values / siteId and blocks writing to symlinked site-cookies.json', () => {
      cookieManager.init(tmpDir);
      cookieManager.setRegistry({
        get: (id) => (id === 'otakusic' ? { id } : null),
        listConnectors: () => [{ id: 'otakusic' }],
      });

      expect(cookieManager.set('otakusic', 'a=1\x07b=2').ok).toBe(false);
      expect(cookieManager.set('otakusic', 'a=1\x1bb=2').ok).toBe(false);
      expect(cookieManager.set('otakusic', 'a=1\x7fb=2').ok).toBe(false);
      expect(cookieManager.set('otakusic\r\n', 'a=1').ok).toBe(false);
      expect(cookieManager.setCookieSendEnabled('otakusic\r\n', false).ok).toBe(false);

      expect(cookieManager.set('otakusic', 'a=1\nb=2').ok).toBe(true);
      expect(cookieManager.get('otakusic')).toBe('a=1; b=2');

      // Replace site-cookies.json with symlink and confirm state rollback + intact target
      const cookieFile = path.join(tmpDir, 'site-cookies.json');
      fs.unlinkSync(cookieFile);
      const outsideTarget = path.join(tmpDir, 'outside-target.json');
      fs.writeFileSync(outsideTarget, 'ORIGINAL_COOKIE_FILE', 'utf8');
      fs.symlinkSync(outsideTarget, cookieFile);

      const setRes = cookieManager.set('otakusic', 'new=val');
      expect(setRes.ok).toBe(false);
      expect(cookieManager.get('otakusic')).toBe('a=1; b=2');

      const toggleRes = cookieManager.setCookieSendEnabled('otakusic', false);
      expect(toggleRes.ok).toBe(false);
      expect(cookieManager.isCookieSendEnabled('otakusic')).toBe(true);

      const delRes = cookieManager.delete('otakusic');
      expect(delRes.ok).toBe(false);
      expect(cookieManager.get('otakusic')).toBe('a=1; b=2');
      expect(fs.readFileSync(outsideTarget, 'utf8')).toBe('ORIGINAL_COOKIE_FILE');
    });
  });
});
