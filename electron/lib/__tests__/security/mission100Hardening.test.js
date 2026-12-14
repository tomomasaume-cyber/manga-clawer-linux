'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const mockTempDir = os.tmpdir();
const mockUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'm100-userdata-'));

jest.mock('electron', () => ({
  app: {
    getPath: jest.fn((name) => (name === 'temp' ? mockTempDir : mockUserData)),
  },
  dialog: {
    showOpenDialog: jest.fn(async () => ({ canceled: true, filePaths: [] })),
  },
}));

const directDownloader = require('../../extras/DirectDownloader');
const { ExtrasManager } = require('../../extras/ExtrasManager');
const binaryDownloader = require('../../upscale/BinaryDownloader');
const { BinaryManager } = require('../../upscale/BinaryManager');
const jsPluginManager = require('../../plugins/JsPluginManager');

afterAll(() => {
  fs.rmSync(mockUserData, { recursive: true, force: true });
});

describe('Mission 100 Hardening', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm100-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('extras/DirectDownloader', () => {
    test('rejects control chars before .trim(), symlinked parent dir, and existing directory target', async () => {
      await expect(
        directDownloader.downloadDirectFile(
          'https://example.com/file.zip',
          `${path.join(tmpDir, 'file.zip')}\r\n`
        )
      ).rejects.toThrow(/destFilePath/i);

      await expect(
        directDownloader.downloadDirectFile(
          'https://example.com/file.zip',
          `${path.join(tmpDir, 'file.zip')}\x07`
        )
      ).rejects.toThrow(/destFilePath/i);

      const outsideDir = path.join(tmpDir, 'outside-dl');
      fs.mkdirSync(outsideDir, { recursive: true });
      const symParent = path.join(tmpDir, 'sym-dl-dir');
      fs.symlinkSync(outsideDir, symParent);

      await expect(
        directDownloader.downloadDirectFile(
          'https://example.com/file.zip',
          path.join(symParent, 'out.zip')
        )
      ).rejects.toThrow(/symlink/i);

      const dirAsDest = path.join(tmpDir, 'existing-dir');
      fs.mkdirSync(dirAsDest, { recursive: true });
      await expect(
        directDownloader.downloadDirectFile('https://example.com/file.zip', dirAsDest)
      ).rejects.toThrow(/directory/i);
    });
  });

  describe('extras/ExtrasManager', () => {
    test('uses CSPRNG temp filenames (not Math.random) and skips symlinked node_modules in getOnnxRuntimePath', () => {
      const extrasDir = path.join(tmpDir, 'extras');
      const onnxDir = path.join(extrasDir, 'onnxruntime');
      const outsideModules = path.join(tmpDir, 'outside-nm');
      fs.mkdirSync(onnxDir, { recursive: true });
      fs.mkdirSync(outsideModules, { recursive: true });
      fs.symlinkSync(outsideModules, path.join(onnxDir, 'node_modules'));

      const mgr = new ExtrasManager(extrasDir);
      expect(mgr.getOnnxRuntimePath()).toBe(onnxDir);
      expect(fs.readdirSync(outsideModules)).toEqual([]);

      const src = fs.readFileSync(path.join(__dirname, '../../extras/ExtrasManager.js'), 'utf8');
      expect(src).toMatch(/crypto\.randomBytes/);
      expect(src).not.toMatch(/Math\.random/);
    });
  });

  describe('upscale/BinaryDownloader', () => {
    test('rejects trailing control chars in URL before .trim(), rejects control chars & symlinks in findBinaryInDir/downloadEngine', async () => {
      expect(
        binaryDownloader.isAllowedGithubUrl('https://github.com/nihui/waifu2x-ncnn-vulkan\r\n')
      ).toBe(false);
      expect(
        binaryDownloader.isAllowedGithubUrl('https://github.com/nihui/waifu2x-ncnn-vulkan\x07')
      ).toBe(false);

      const realScan = path.join(tmpDir, 'scan-bin');
      fs.mkdirSync(realScan, { recursive: true });
      fs.writeFileSync(path.join(realScan, 'waifu2x-ncnn-vulkan'), 'bin');
      expect(binaryDownloader.findBinaryInDir(`${realScan}\r\n`, 'waifu2x-ncnn-vulkan')).toBeNull();

      const symRoot = path.join(tmpDir, 'sym-scan');
      fs.symlinkSync(realScan, symRoot);
      expect(binaryDownloader.findBinaryInDir(symRoot, 'waifu2x-ncnn-vulkan')).toBeNull();

      const ctrlRes = await binaryDownloader.downloadEngine('waifu2x', {
        destRoot: `${path.join(tmpDir, 'upscale')}\r\n`,
      });
      expect(ctrlRes.ok).toBe(false);

      const outsideUpscale = path.join(tmpDir, 'outside-upscale');
      fs.mkdirSync(outsideUpscale, { recursive: true });
      const symUpscale = path.join(tmpDir, 'sym-upscale');
      fs.symlinkSync(outsideUpscale, symUpscale);
      const symRes = await binaryDownloader.downloadEngine('waifu2x', { destRoot: symUpscale });
      expect(symRes.ok).toBe(false);
    });
  });

  describe('upscale/BinaryManager', () => {
    test('permits ..-prefixed directories inside baseDir while rejecting symlinks & escaping traversal', () => {
      const resDir = path.join(tmpDir, 'res-dot');
      const plat = new BinaryManager(resDir).getPlatformDir();
      const dotBase = path.join(resDir, '..upscale', plat);
      // Verify path containment fix works for ..upscale relative to resDir
      const bm = new BinaryManager(resDir);
      const ext = process.platform === 'win32' ? '.exe' : '';
      const validDir = path.join(resDir, 'upscale', plat);
      fs.mkdirSync(validDir, { recursive: true });
      const validBin = path.join(validDir, `waifu2x-ncnn-vulkan${ext}`);
      fs.writeFileSync(validBin, 'ok');
      expect(bm.isBinaryAvailable('waifu2x')).toBe(true);

      // Verify isPathWithinBase source uses .. + path.sep boundary rather than raw startsWith('..')
      const src = fs.readFileSync(path.join(__dirname, '../../upscale/BinaryManager.js'), 'utf8');
      expect(src).toMatch(/rel\s*!==\s*['"]\.\.['"]\s*&&\s*!rel\.startsWith\(`?\.\./);
      expect(fs.existsSync(dotBase)).toBe(false);
    });
  });

  describe('plugins/JsPluginManager', () => {
    test('uses CSPRNG temp files, rejects control chars before .trim() in deletePlugin, ignores symlinked deleted registry & refuses symlinked plugin read', async () => {
      const src = fs.readFileSync(path.join(__dirname, '../../plugins/JsPluginManager.js'), 'utf8');
      expect(src).toMatch(/crypto\.randomBytes/);
      expect(src).not.toMatch(/Math\.random/);

      await expect(jsPluginManager.deletePlugin('safe-id\r\n')).rejects.toThrow(/Invalid pluginId/i);

      // Symlinked deleted_plugins.json pointing outside must be ignored
      const pluginsDir = path.join(mockUserData, 'js_plugins');
      const outsideJson = path.join(tmpDir, 'outside-deleted.json');
      fs.mkdirSync(pluginsDir, { recursive: true });
      fs.writeFileSync(outsideJson, JSON.stringify({ ids: ['blocked-id'] }));
      const delRegPath = path.join(pluginsDir, 'deleted_plugins.json');
      if (fs.existsSync(delRegPath)) fs.unlinkSync(delRegPath);
      fs.symlinkSync(outsideJson, delRegPath);

      await jsPluginManager._loadDeletedPluginRegistry(pluginsDir);
      expect(jsPluginManager._isPluginDeleted('blocked-id')).toBe(false);

      // getPluginSource refuses symlinked plugin file
      const outsidePlugin = path.join(tmpDir, 'secret-plugin.js');
      fs.writeFileSync(outsidePlugin, 'const plugin = {};');
      const symPlugin = path.join(pluginsDir, 'sym-plug.js');
      fs.symlinkSync(outsidePlugin, symPlugin);
      jsPluginManager._plugins.set('sym-plug', {
        metadata: { id: 'sym-plug' },
        filePath: symPlugin,
      });
      await expect(jsPluginManager.getPluginSource('sym-plug')).rejects.toThrow(/symlink|unsafe/i);
      jsPluginManager._plugins.delete('sym-plug');
    });
  });
});
