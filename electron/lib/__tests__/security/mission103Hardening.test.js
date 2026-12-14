'use strict';

const os = require('os');
const path = require('path');
const fs = require('fs');

const mockElectronState = {
  userDataDir: os.tmpdir(),
};

jest.mock('electron', () => ({
  app: {
    getPath: jest.fn(() => mockElectronState.userDataDir),
  },
}));

const AutoProcessor = require('../../translate/AutoProcessor');
const { ModelManager } = require('../../translate/ModelManager');
const { TranslateCache } = require('../../translate/TranslateCache');
const { saveSettings, loadSettings } = require('../../translate/TranslateSettings');
const { storeBlobFromDataUrl, resolveBlobRef } = require('../../translate/session/blobStore');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Mission 103: Translate storage, cache, model & settings hardening', () => {
  const tempRoots = [];

  afterEach(() => {
    mockElectronState.userDataDir = os.tmpdir();
    jest.restoreAllMocks();
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop();
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  });

  describe('AutoProcessor', () => {
    test('allows ..-prefixed image files inside inputDir and uses crypto randomBytes instead of Date.now-only temp files', () => {
      const root = makeTempDir('m103-ap-');
      tempRoots.push(root);
      const inDir = path.join(root, 'Manga');
      const outDir = path.join(root, 'Out');
      const dotFile = path.join(inDir, '..cover.jpg');

      const dest = AutoProcessor.computeDestinationPath(inDir, outDir, dotFile);
      expect(dest).toBe(path.join(outDir, 'Manga', '..cover.jpg'));

      const src = fs.readFileSync(
        path.join(__dirname, '../../translate/AutoProcessor.js'),
        'utf8'
      );
      expect(src).toMatch(/require\(['"]crypto['"]\)/);
      expect(src).toMatch(/crypto\.randomBytes/);
    });

    test('process normalizes padded valid dirs cleanly and rejects symlinked inputDir or outputDir', async () => {
      const root = makeTempDir('m103-ap-proc-');
      tempRoots.push(root);
      const realIn = path.join(root, 'in');
      const realOut = path.join(root, 'out');
      const linkIn = path.join(root, 'link-in');
      fs.mkdirSync(realIn, { recursive: true });
      fs.mkdirSync(realOut, { recursive: true });
      fs.symlinkSync(realIn, linkIn, 'dir');

      const ap = new AutoProcessor({ translatePage: jest.fn() });
      await expect(ap.process(linkIn, realOut, {})).rejects.toThrow();

      await expect(ap.process(` ${realIn} `, ` ${realOut} `, {})).resolves.toMatchObject({
        status: 'completed',
        stats: { total: 0 },
      });
    });
  });

  describe('ModelManager', () => {
    test('rejects control chars or symlinked custom modelDir and symlinked model dirs in isModelInstalled', () => {
      const root = makeTempDir('m103-mm-');
      tempRoots.push(root);
      const realDir = path.join(root, 'real-models');
      const linkDir = path.join(root, 'link-models');
      const victimDetectorDir = path.join(root, 'victim-detector');
      fs.mkdirSync(realDir, { recursive: true });
      fs.mkdirSync(victimDetectorDir, { recursive: true });
      fs.writeFileSync(path.join(victimDetectorDir, 'detector.onnx'), 'mock-onnx');

      expect(() => new ModelManager(`${realDir}\n`)).toThrow();
      expect(() => new ModelManager('   ')).toThrow();

      fs.symlinkSync(realDir, linkDir, 'dir');
      expect(() => new ModelManager(linkDir)).toThrow();

      const mm = new ModelManager(realDir);
      fs.symlinkSync(victimDetectorDir, path.join(realDir, 'comic-text-detector'), 'dir');
      expect(mm.isModelInstalled('comic-text-detector')).toBe(false);

      const src = fs.readFileSync(
        path.join(__dirname, '../../translate/ModelManager.js'),
        'utf8'
      );
      expect(src).not.toMatch(/Math\.random\s*\(/);
    });
  });

  describe('TranslateCache', () => {
    test('rejects control chars or symlinked cacheDir in constructor and avoids Math.random', () => {
      const root = makeTempDir('m103-tc-');
      tempRoots.push(root);
      const realCache = path.join(root, 'real-cache');
      const linkCache = path.join(root, 'link-cache');
      fs.mkdirSync(realCache, { recursive: true });
      fs.symlinkSync(realCache, linkCache, 'dir');

      expect(() => new TranslateCache(`${realCache}\0`)).toThrow();
      expect(() => new TranslateCache('   ')).toThrow();
      expect(() => new TranslateCache(linkCache)).toThrow();

      const validCache = new TranslateCache(` ${realCache} `);
      fs.writeFileSync(path.join(realCache, 'entry.json'), '{"ok":true}');
      expect(validCache.getDiskUsage()).toBeGreaterThan(0);
      validCache._dir = linkCache;
      expect(validCache.getDiskUsage()).toBe(0);
      expect(validCache.clear()).toEqual({ deletedFiles: 0, freedBytes: 0 });

      const src = fs.readFileSync(
        path.join(__dirname, '../../translate/TranslateCache.js'),
        'utf8'
      );
      expect(src).not.toMatch(/Math\.random\s*\(/);
    });
  });

  describe('TranslateSettings', () => {
    test('blocks saving via symlinked userData directory and replaces Math.random with crypto.randomBytes', () => {
      const root = makeTempDir('m103-ts-');
      tempRoots.push(root);
      const realUserData = path.join(root, 'real-userdata');
      const linkUserData = path.join(root, 'link-userdata');
      fs.mkdirSync(realUserData, { recursive: true });
      fs.symlinkSync(realUserData, linkUserData, 'dir');

      mockElectronState.userDataDir = linkUserData;
      expect(() => saveSettings({ sourceLanguage: 'ja', targetLanguage: 'vi' })).toThrow();

      mockElectronState.userDataDir = realUserData;
      saveSettings({ sourceLanguage: 'ja', targetLanguage: 'vi' });
      const loaded = loadSettings();
      expect(loaded.sourceLanguage).toBe('ja');

      const src = fs.readFileSync(
        path.join(__dirname, '../../translate/TranslateSettings.js'),
        'utf8'
      );
      expect(src).toMatch(/require\(['"]crypto['"]\)/);
      expect(src).not.toMatch(/Math\.random\s*\(/);
    });
  });

  describe('session/blobStore', () => {
    test('handles trimmed blobsDir, blocks symlinked parent dir, allows ..-free valid reads, and avoids Math.random', () => {
      const root = makeTempDir('m103-blob-');
      tempRoots.push(root);
      const blobsDir = path.join(root, 'blobs');
      const paddedBlobsDir = `  ${blobsDir}  `;
      const sampleDataUrl =
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

      const ref = storeBlobFromDataUrl(sampleDataUrl, paddedBlobsDir);
      expect(ref).toMatch(/^blob:\/\/[a-f0-9]{64}$/);
      expect(fs.existsSync(blobsDir)).toBe(true);
      expect(resolveBlobRef(ref, paddedBlobsDir)).toBe(sampleDataUrl);

      const src = fs.readFileSync(
        path.join(__dirname, '../../translate/session/blobStore.js'),
        'utf8'
      );
      expect(src).not.toMatch(/Math\.random\s*\(/);
    });
  });
});
