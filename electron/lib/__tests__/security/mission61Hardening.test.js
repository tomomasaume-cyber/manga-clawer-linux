const fs = require('fs');
const os = require('os');
const path = require('path');
const archiver = require('archiver');

let mockElectronUserData = os.tmpdir();
jest.mock('electron', () => ({
  app: {
    getPath: () => mockElectronUserData,
  },
}));

const downloadDbMod = require('../../platform/storage/downloadDb');
const binaryDownloader = require('../../upscale/BinaryDownloader');
const catalogPack = require('../../gdrive/gdriveCatalogPack');
const readCache = require('../../gdrive/gdriveReadCache');
const projectStore = require('../../translate/session/projectStore');

function createZipBuffer(buildFn) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const archive = archiver('zip', { zlib: { level: 1 } });
    archive.on('data', (c) => chunks.push(c));
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    archive.on('error', reject);
    buildFn(archive);
    archive.finalize();
  });
}

describe('Mission 61 Hardening', () => {
  describe('downloadDb', () => {
    let tmpDir;
    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm61-db-'));
    });
    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('exports MAX_DB_BYTES and resolveSafePagePath, validates mangaDir and blocks traversal filenames', () => {
      expect(downloadDbMod.MAX_DB_BYTES).toBe(50 * 1024 * 1024);
      expect(typeof downloadDbMod.resolveSafePagePath).toBe('function');
      expect(() => new downloadDbMod.DownloadDatabase('')).toThrow(/Invalid mangaDir/i);
      expect(() => new downloadDbMod.DownloadDatabase(`${tmpDir}\0bad`)).toThrow(/Invalid mangaDir/i);

      const chDir = path.join(tmpDir, 'ch1');
      fs.mkdirSync(chDir, { recursive: true });
      const outside = path.join(tmpDir, 'outside.jpg');
      fs.writeFileSync(outside, 'secret');

      expect(downloadDbMod.resolveSafePagePath(chDir, '../outside.jpg')).toBeNull();
      expect(downloadDbMod.resolveSafePagePath(chDir, '/etc/passwd')).toBeNull();
      expect(downloadDbMod.resolveSafePagePath(chDir, '01.jpg')).toBe(path.resolve(chDir, '01.jpg'));

      const db = new downloadDbMod.DownloadDatabase(tmpDir);
      db.initChapter('ch1', 'https://example.com/ch1', 1, [
        { index: 0, fileName: '../outside.jpg', status: 'completed', fileSize: 6 },
      ]);
      db.markChapterCompleted('ch1');

      expect(db.isChapterComplete('ch1', chDir)).toBe(false);
      expect(db.getMissingPages('ch1', chDir)).toHaveLength(1);
    });

    test('ignores invalid chapterTitles, avoids prototype pollution, and saves without leaving tmp files', () => {
      const db = new downloadDbMod.DownloadDatabase(tmpDir);
      db.initChapter(null, 'https://example.com/null', 1, [{ index: 0, fileName: '1.jpg', status: 'pending' }]);
      db.initChapter('bad\0ch', 'https://example.com/nul', 1, [{ index: 0, fileName: '1.jpg', status: 'pending' }]);
      expect(db.hasChapter(null)).toBe(false);
      expect(db.hasChapter('bad\0ch')).toBe(false);

      db.initChapter('ch1', 'https://example.com/1', 1, [{ index: 0, fileName: '1.jpg', status: 'pending' }]);
      expect(db.hasChapter('ch1')).toBe(true);
      const files = fs.readdirSync(tmpDir);
      expect(files).toContain('download_db.json');
      expect(files.some((f) => f.endsWith('.tmp'))).toBe(false);
    });
  });

  describe('BinaryDownloader', () => {
    let tmpDir;
    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm61-bin-'));
    });
    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('exports caps and rejects credentials, control chars, and non-443 ports in isAllowedGithubUrl', () => {
      expect(binaryDownloader.MAX_DOWNLOAD_BYTES).toBe(300 * 1024 * 1024);
      expect(binaryDownloader.MAX_WALK_DEPTH).toBe(10);

      expect(binaryDownloader.isAllowedGithubUrl('https://github.com/nihui/waifu2x-ncnn-vulkan')).toBe(true);
      expect(binaryDownloader.isAllowedGithubUrl('https://user:pass@github.com/a')).toBe(false);
      expect(binaryDownloader.isAllowedGithubUrl('https://github.com:8443/a')).toBe(false);
      expect(binaryDownloader.isAllowedGithubUrl('https://github.com/a\r\nb')).toBe(false);
      expect(binaryDownloader.isAllowedGithubUrl(null)).toBe(false);
    });

    test('findBinaryInDir handles invalid dirs and skips symlinks; downloadEngine guards null options & destRoot', async () => {
      expect(binaryDownloader.findBinaryInDir(null, 'waifu2x')).toBeNull();
      expect(binaryDownloader.findBinaryInDir(path.join(tmpDir, 'missing'), 'waifu2x')).toBeNull();

      const outsideBin = path.join(tmpDir, 'outside-bin');
      fs.writeFileSync(outsideBin, 'x');
      const scanDir = path.join(tmpDir, 'scan');
      fs.mkdirSync(scanDir, { recursive: true });
      try {
        fs.symlinkSync(outsideBin, path.join(scanDir, 'waifu2x-ncnn-vulkan'));
      } catch {}
      expect(binaryDownloader.findBinaryInDir(scanDir, 'waifu2x-ncnn-vulkan')).toBeNull();

      const res = await binaryDownloader.downloadEngine('waifu2x', { destRoot: `${tmpDir}\0bad` });
      expect(res.ok).toBe(false);
      const nullOptRes = await binaryDownloader.downloadEngine('unknown-engine', null);
      expect(nullOptRes.ok).toBe(false);
    });
  });

  describe('gdriveCatalogPack', () => {
    let tmpDir;
    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm61-pack-'));
    });
    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('exports bounds and rejects forbidden prototype keys in validateCatalog / importPack', async () => {
      expect(catalogPack.MAX_ENTRIES).toBe(20_000);
      expect(catalogPack.MAX_COVER_BYTES).toBe(2 * 1024 * 1024);
      expect(catalogPack.MAX_JSON_BYTES).toBe(50 * 1024 * 1024);

      const baseManifest = {
        format: 1,
        catalogId: 'cat_1',
        name: 'Pack',
        exportedBy: 'u',
        exportedAt: 1,
        version: 1,
      };
      expect(() =>
        catalogPack.validateCatalog({
          manifest: baseManifest,
          index: { items: { constructor: { name: 'x', mimeType: 'text/plain' } } },
        })
      ).toThrow(/Invalid catalog item/i);

      await expect(catalogPack.exportPack('', { manifest: baseManifest, index: { items: {} } })).rejects.toThrow(
        /Invalid destPath/i
      );

      const badCoverZip = path.join(tmpDir, 'proto.mangadrive');
      fs.writeFileSync(
        badCoverZip,
        await createZipBuffer((a) => {
          a.append(JSON.stringify(baseManifest), { name: 'manifest.json' });
          a.append(JSON.stringify({ items: {} }), { name: 'index.json' });
          a.append('x', { name: 'covers/constructor.jpg' });
        })
      );
      await expect(catalogPack.importPack(badCoverZip)).rejects.toThrow(/Invalid cover entry/i);

      await expect(catalogPack.importPack(badCoverZip, { maxEntries: 1 })).rejects.toThrow(/entry count|entries/i);
    });
  });

  describe('gdriveReadCache', () => {
    let tmpDir;
    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm61-rc-'));
    });
    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('validates dir, fileId, removeFile, skips symlinks in usage/listEntries, and guards setMaxBytes', async () => {
      expect(() => readCache.createReadCache({})).toThrow(/Invalid cache dir/i);
      expect(() => readCache.createReadCache({ dir: `${tmpDir}\0` })).toThrow(/Invalid cache dir/i);

      const cache = readCache.createReadCache({
        dir: tmpDir,
        maxBytes: 1000,
        download: async () => {},
      });

      await expect(cache.ensure(null)).rejects.toThrow(/Invalid fileId/i);
      await expect(cache.ensure({ fileId: 'constructor' })).rejects.toThrow(/Invalid fileId/i);
      expect(cache.removeFile(`${tmpDir}\0`)).toEqual({ ok: false, error: 'invalid-path' });

      const outsideFile = path.join(os.tmpdir(), `m61-outside-${Date.now()}.cbz`);
      fs.writeFileSync(outsideFile, Buffer.alloc(200, 1));
      try {
        fs.symlinkSync(outsideFile, path.join(tmpDir, 'abc-v1.cbz'));
        expect(cache.usage()).toEqual({ bytes: 0, files: 0 });
        expect(cache.listEntries()).toEqual([]);
      } finally {
        fs.rmSync(outsideFile, { force: true });
      }

      cache.setMaxBytes(NaN);
      expect(cache.maxBytes()).toBe(readCache.DEFAULT_MAX_BYTES);
    });
  });

  describe('translate/session/projectStore', () => {
    let tmpDir;
    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm61-proj-'));
      mockElectronUserData = tmpDir;
    });
    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('exports project caps, sanitizes names on create/rename, and validates writeProjectsIndex', () => {
      expect(projectStore.MAX_PROJECTS).toBe(500);
      expect(projectStore.MAX_PROJECT_NAME_LENGTH).toBe(120);

      expect(() => projectStore.writeProjectsIndex(null)).toThrow(/Invalid projects index/i);

      const created = projectStore.createProject({ name: `Hi\x00\n${'B'.repeat(200)}` });
      expect(created.success).toBe(true);
      expect(created.project.name.length).toBe(120);
      expect(created.project.name).not.toMatch(/[\x00-\x1f]/);

      const renamedInvalid = projectStore.renameProject({ projectId: created.project.id, name: '\x00\r\n' });
      expect(renamedInvalid.success).toBe(false);

      const renamedOk = projectStore.renameProject({
        projectId: created.project.id,
        name: `New\x07${'C'.repeat(200)}`,
      });
      expect(renamedOk.success).toBe(true);
      expect(renamedOk.project.name.length).toBe(120);
    });
  });
});
