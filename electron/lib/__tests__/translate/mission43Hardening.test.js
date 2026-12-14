'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const axios = require('axios');
jest.mock('axios');

const DirectDownloader = require('../../extras/DirectDownloader');
const { ExtrasManager } = require('../../extras/ExtrasManager');
const GeminiProvider = require('../../translate/providers/GeminiProvider');
const OpenAICompatibleProvider = require('../../translate/providers/OpenAICompatibleProvider');
const DeepLProvider = require('../../translate/providers/DeepLProvider');
const NcnnBatchRunner = require('../../upscale/NcnnBatchRunner');

describe('Mission 43 — ExtrasManager, Translate Providers & NcnnBatchRunner Hardening', () => {
  const tempDirs = [];

  function makeDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
    while (tempDirs.length) {
      const dir = tempDirs.pop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('ExtrasManager', () => {
    test('rejects traversal and directory targets in getUpscaleBinaryPath, blocks root in deleteExtras, and cleans temp zip on failed download', async () => {
      const extrasDir = makeDir('m43-extras-');
      const upscaleDir = path.join(extrasDir, 'upscale');
      const ext = process.platform === 'win32' ? '.exe' : '';
      fs.mkdirSync(path.join(upscaleDir, `dir-bin${ext}`), { recursive: true });
      fs.writeFileSync(path.join(extrasDir, `secret${ext}`), 'outside');

      const mgr = new ExtrasManager(extrasDir);
      expect(mgr.getUpscaleBinaryPath('../secret')).toBeNull();
      expect(mgr.getUpscaleBinaryPath('a/b')).toBeNull();
      expect(mgr.getUpscaleBinaryPath('dir-bin')).toBeNull();

      const rootMgr = new ExtrasManager('/');
      expect(() => rootMgr.deleteExtras()).toThrow();

      let createdTmpPath = null;
      jest.spyOn(DirectDownloader, 'downloadDirectFile').mockImplementation(async (_url, dest) => {
        createdTmpPath = dest;
        fs.writeFileSync(dest, 'partial-zip');
        throw new Error('network error');
      });

      await expect(mgr.downloadAndInstall('https://github.com/a/b/releases/download/v1/extras.zip')).rejects.toThrow('network error');
      expect(createdTmpPath).toBeTruthy();
      expect(fs.existsSync(createdTmpPath)).toBe(false);
    });
  });

  describe('GeminiProvider', () => {
    test('guards empty/null inputs, redacts ?key= on errors, encodes model/key, and survives malformed fallback JSON', async () => {
      const provider = new GeminiProvider({ apiKey: 'AIza+Test/Key=' });

      expect(await provider.translate([], 'ja', 'vi')).toEqual([]);
      expect(await provider.translate(null, 'ja', 'vi')).toEqual([]);
      expect(axios.post).not.toHaveBeenCalled();

      await expect(provider.ocr(null, 'ja')).rejects.toThrow();
      expect(axios.post).not.toHaveBeenCalled();

      // Malformed JSON containing brackets triggers fallback without SyntaxError
      axios.post.mockResolvedValueOnce({
        data: {
          candidates: [{ content: { parts: [{ text: 'Here is [broken json {not valid' }] } }],
        },
      });
      const res = await provider.translate([{ index: 0, text: 'Hello' }], 'en', 'vi');
      expect(res).toEqual([{ index: 0, translatedText: 'Hello' }]);
      expect(axios.post.mock.calls[0][0]).toContain(`key=${encodeURIComponent('AIza+Test/Key=')}`);

      // Error message & config.url redaction on fatal failure
      const leakErr = new Error('Request failed: https://generativelanguage.googleapis.com/v1beta/models/x:generateContent?key=AIzaSuperSecret');
      leakErr.response = { status: 400 };
      leakErr.config = { url: 'https://generativelanguage.googleapis.com/v1beta/models/x:generateContent?key=AIzaSuperSecret' };
      axios.post.mockRejectedValueOnce(leakErr);

      try {
        await provider._postWithRetry({}, {}, 1);
        throw new Error('should have thrown');
      } catch (caught) {
        expect(caught.message).not.toContain('AIzaSuperSecret');
        expect(caught.config.url).not.toContain('AIzaSuperSecret');
      }
    });
  });

  describe('OpenAICompatibleProvider', () => {
    test('strictly checks hostname for requiresApiKey, validates endpoints, and survives malformed JSON fallback', async () => {
      const spoofed = new OpenAICompatibleProvider({ endpoint: 'https://evil.com/localhost/v1' });
      expect(spoofed.requiresApiKey).toBe(true);

      const fileEp = new OpenAICompatibleProvider({ endpoint: 'file:///etc/passwd' });
      const fileConn = await fileEp.testConnection();
      expect(fileConn.success).toBe(false);
      await expect(fileEp.translate([{ index: 0, text: 'hi' }], 'en', 'vi')).rejects.toThrow();
      expect(axios.get).not.toHaveBeenCalled();
      expect(axios.post).not.toHaveBeenCalled();

      const metaEp = new OpenAICompatibleProvider({ endpoint: 'http://169.254.169.254/v1' });
      const metaConn = await metaEp.testConnection();
      expect(metaConn.success).toBe(false);
      expect(axios.get).not.toHaveBeenCalled();

      const localEp = new OpenAICompatibleProvider({ endpoint: 'http://127.0.0.1:11434/v1' });
      expect(localEp.requiresApiKey).toBe(false);
      axios.post.mockResolvedValueOnce({
        data: { choices: [{ message: { content: '{ truncated json' } }] },
      });
      const res = await localEp.translate([{ index: 0, text: 'hello' }], 'en', 'en');
      expect(res).toEqual([{ index: 0, translatedText: 'hello' }]);
    });
  });

  describe('DeepLProvider', () => {
    test('supports array keys, guards null/empty regions, and handles character_limit: 0 without NaN%', async () => {
      const provider = new DeepLProvider({ apiKey: ['key1:fx', ' key2:fx '] });
      expect(provider._parseKeys()).toEqual(['key1:fx', 'key2:fx']);

      expect(await provider.translate([], 'ja', 'vi')).toEqual([]);
      expect(await provider.translate(null, 'ja', 'vi')).toEqual([]);
      expect(axios.post).not.toHaveBeenCalled();

      axios.get.mockResolvedValueOnce({
        data: { character_count: 100, character_limit: 0 },
      });
      const conn = await provider.testConnection();
      expect(conn.success).toBe(true);
      expect(conn.message).not.toContain('NaN');
      expect(conn.message).not.toContain('Infinity');
    });
  });

  describe('NcnnBatchRunner', () => {
    test('guards null opts / directory binaryPath, handles atomic same-path finalize, and bounds stdio', async () => {
      const runner = new NcnnBatchRunner();
      const dir = makeDir('m43-ncnn-');

      const nullOptsRes = await runner.upscaleBatch([{ absolutePath: 'a.png' }], null);
      expect(nullOptsRes.success).toBe(false);
      expect(nullOptsRes.processedCount).toBe(0);

      const dirBinRes = await runner.upscaleBatch([{ absolutePath: 'a.png' }], { binaryPath: dir, outputDir: dir });
      expect(dirBinRes.success).toBe(false);

      const imgPath = path.join(dir, 'sample.png');
      fs.writeFileSync(imgPath, Buffer.from('same-file-bytes'));
      const sameFin = await runner.finalizeOutputFile(imgPath, path.join(dir, '.', 'sample.png'), { enabled: false });
      expect(sameFin.success).toBe(true);
      expect(fs.readFileSync(imgPath).toString()).toBe('same-file-bytes');

      expect(typeof NcnnBatchRunner.appendBoundedStdio).toBe('function');
      const capped = NcnnBatchRunner.appendBoundedStdio('A'.repeat(100), 'B'.repeat(50), 80);
      expect(capped.length).toBe(80);
      expect(capped.endsWith('B'.repeat(50))).toBe(true);
    });
  });
});
