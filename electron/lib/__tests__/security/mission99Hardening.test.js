'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const archiver = require('archiver');

const { createCredentialStore } = require('../../gdrive/gdriveCredentialStore');
const { createIndexStore } = require('../../gdrive/gdriveIndexStore');
const { createReadCache } = require('../../gdrive/gdriveReadCache');
const { exportPack, importPack } = require('../../gdrive/gdriveCatalogPack');
const { safeExtractZip } = require('../../extras/safeExtractZip');

function buildZipFile(outPath, builder) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(outPath);
    const archive = archiver('zip', { zlib: { level: 9 } });
    out.on('close', () => resolve(outPath));
    out.on('error', reject);
    archive.on('error', reject);
    archive.pipe(out);
    builder(archive);
    archive.finalize();
  });
}

describe('Mission 99 Hardening', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm99-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('gdrive/gdriveCredentialStore', () => {
    test('uses CSPRNG temp filenames (not Math.random) while preserving symlink & round-trip guards', () => {
      const credFile = path.join(tmpDir, 'creds.bin');
      const store = createCredentialStore({ filePath: credFile, logger: { warn: () => {} } });
      store.set('refreshToken', 'secret-refresh-token');
      expect(store.get('refreshToken')).toBe('secret-refresh-token');

      const src = fs.readFileSync(path.join(__dirname, '../../gdrive/gdriveCredentialStore.js'), 'utf8');
      expect(src).toMatch(/crypto\.randomBytes/);
      expect(src).not.toMatch(/Math\.random/);
    });
  });

  describe('gdrive/gdriveIndexStore', () => {
    test('uses CSPRNG temp filenames (not Math.random) while preserving save/load', () => {
      const storeDir = path.join(tmpDir, 'idx');
      const store = createIndexStore({ dir: storeDir });
      store.save({ schema: 1, sources: ['s1'] });
      expect(store.load().sources).toEqual(['s1']);

      const src = fs.readFileSync(path.join(__dirname, '../../gdrive/gdriveIndexStore.js'), 'utf8');
      expect(src).toMatch(/crypto\.randomBytes/);
      expect(src).not.toMatch(/Math\.random/);
    });
  });

  describe('gdrive/gdriveReadCache', () => {
    test('rejects control chars before .trim(), symlinked dir, and symlinked cache targets', async () => {
      expect(() => createReadCache({ dir: `${path.join(tmpDir, 'c')}\r\n` })).toThrow(/Invalid cache dir/i);
      expect(() => createReadCache({ dir: `${path.join(tmpDir, 'c')}\x07` })).toThrow(/Invalid cache dir/i);

      const outsideDir = path.join(tmpDir, 'outside-rc');
      fs.mkdirSync(outsideDir, { recursive: true });
      const outsideCbz = path.join(outsideDir, 'outside.cbz');
      fs.writeFileSync(outsideCbz, 'keep-outside');

      const symDir = path.join(tmpDir, 'sym-rc');
      fs.symlinkSync(outsideDir, symDir);
      const symCache = createReadCache({
        dir: symDir,
        download: async (_id, dest) => fs.writeFileSync(dest, 'hijacked'),
      });
      await expect(symCache.ensure({ fileId: 'f1', name: 'A.cbz', size: 8 })).rejects.toThrow(/symlink/i);
      expect(symCache.listEntries()).toEqual([]);
      expect(symCache.usage()).toEqual({ bytes: 0, files: 0 });
      expect(symCache.removeFile(path.join(symDir, 'outside.cbz'))).toEqual({
        ok: false,
        error: 'invalid-path',
      });
      expect(fs.readFileSync(outsideCbz, 'utf8')).toBe('keep-outside');

      // Real dir with pre-existing symlinked cache file
      const realDir = path.join(tmpDir, 'real-rc');
      fs.mkdirSync(realDir, { recursive: true });
      const realCache = createReadCache({
        dir: realDir,
        download: async () => {
          throw new Error('should-not-download');
        },
      });
      const expectedLen = fs.statSync(outsideCbz).size;
      const symTarget = path.join(realDir, `f2-${expectedLen}.cbz`);
      fs.symlinkSync(outsideCbz, symTarget);
      await expect(
        realCache.ensure({ fileId: 'f2', name: 'A.cbz', size: expectedLen })
      ).rejects.toThrow(/symlink/i);
      expect(realCache.removeFile(symTarget)).toEqual({ ok: false, error: 'invalid-path' });
      expect(realCache.removeFile(`${symTarget}\r\n`)).toEqual({
        ok: false,
        error: 'invalid-path',
      });
      expect(fs.lstatSync(symTarget).isSymbolicLink()).toBe(true);
    });
  });

  describe('gdrive/gdriveCatalogPack', () => {
    test('rejects control chars before .trim() and blocks symlinked dest/dir/src paths', async () => {
      const payload = {
        manifest: {
          format: 1,
          catalogId: 'cat1',
          name: 'Test',
          exportedBy: 'u',
          exportedAt: 1,
          version: 1,
        },
        index: { items: {} },
      };

      await expect(
        exportPack(`${path.join(tmpDir, 'pack.mangadrive')}\r\n`, payload)
      ).rejects.toThrow(/Invalid destPath/i);
      await expect(
        importPack(`${path.join(tmpDir, 'pack.mangadrive')}\r\n`)
      ).rejects.toThrow(/Invalid srcPath/i);

      const outsideDir = path.join(tmpDir, 'outside-pack');
      fs.mkdirSync(outsideDir, { recursive: true });
      const outsidePack = path.join(outsideDir, 'target.mangadrive');
      fs.writeFileSync(outsidePack, 'DO_NOT_OVERWRITE');

      const symDir = path.join(tmpDir, 'sym-pack-dir');
      fs.symlinkSync(outsideDir, symDir);
      await expect(exportPack(path.join(symDir, 'new.mangadrive'), payload)).rejects.toThrow(
        /symlink/i
      );

      const realDir = path.join(tmpDir, 'real-pack-dir');
      fs.mkdirSync(realDir, { recursive: true });
      const symDest = path.join(realDir, 'sym-dest.mangadrive');
      fs.symlinkSync(outsidePack, symDest);
      await expect(exportPack(symDest, payload)).rejects.toThrow(/symlink/i);
      expect(fs.readFileSync(outsidePack, 'utf8')).toBe('DO_NOT_OVERWRITE');

      const realPack = path.join(realDir, 'valid.mangadrive');
      await exportPack(realPack, payload);
      const symSrc = path.join(realDir, 'sym-src.mangadrive');
      fs.symlinkSync(realPack, symSrc);
      await expect(importPack(symSrc)).rejects.toThrow(/Invalid srcPath/i);
    });
  });

  describe('extras/safeExtractZip', () => {
    test('rejects control chars before .trim() and blocks symlinked zipPath and opts.dir', async () => {
      const zipPath = path.join(tmpDir, 'ok.zip');
      await buildZipFile(zipPath, (archive) => {
        archive.append('hello', { name: 'hello.txt' });
      });

      const outDir = path.join(tmpDir, 'extract-out');
      await expect(safeExtractZip(`${zipPath}\r\n`, { dir: outDir })).rejects.toThrow(/zipPath/i);
      await expect(safeExtractZip(zipPath, { dir: `${outDir}\r\n` })).rejects.toThrow(/opts\.dir/i);

      const outsideDir = path.join(tmpDir, 'outside-extract');
      fs.mkdirSync(outsideDir, { recursive: true });
      const symOut = path.join(tmpDir, 'sym-extract-out');
      fs.symlinkSync(outsideDir, symOut);
      await expect(safeExtractZip(zipPath, { dir: symOut })).rejects.toThrow(/symlink/i);
      expect(fs.readdirSync(outsideDir)).toEqual([]);

      const symZip = path.join(tmpDir, 'sym.zip');
      fs.symlinkSync(zipPath, symZip);
      await expect(safeExtractZip(symZip, { dir: outDir })).rejects.toThrow(/symlink|regular/i);
    });
  });
});
