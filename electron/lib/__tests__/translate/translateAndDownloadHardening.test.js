const fs = require('fs');
const os = require('os');
const path = require('path');

const axios = require('axios');
jest.mock('axios');

const { storeBlobFromDataUrl, resolveBlobRef } = require('../../translate/session/blobStore');
const { TranslateCache } = require('../../translate/TranslateCache');
const { fetchAvailableModels } = require('../../translate/services/modelDiscoveryService');
const bulkScanSessionStore = require('../../download/bulkScanSessionStore');
const { removeEmptyChapterDir } = require('../../download/removeEmptyChapterDir');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Mission 40 — Translate & Download Storage Hardening', () => {
  let tmpDirs = [];

  afterEach(() => {
    jest.clearAllMocks();
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tmpDirs = [];
  });

  describe('blobStore hardening', () => {
    test('rejects non-image and SVG data URLs', () => {
      const blobsDir = makeTempDir('m40-blob-');
      tmpDirs.push(blobsDir);

      expect(storeBlobFromDataUrl('data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==', blobsDir)).toBeNull();
      expect(storeBlobFromDataUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', blobsDir)).toBeNull();
      expect(fs.readdirSync(blobsDir)).toEqual([]);
    });

    test('blocks symlink escaping blobsDir in resolveBlobRef', () => {
      const blobsDir = makeTempDir('m40-blob-');
      const outsideDir = makeTempDir('m40-outside-');
      tmpDirs.push(blobsDir, outsideDir);

      const outsideFile = path.join(outsideDir, 'secret.bin');
      fs.writeFileSync(outsideFile, Buffer.from('secret-bytes'));

      const fakeHash = 'a'.repeat(64);
      const linkPath = path.join(blobsDir, `${fakeHash}.bin`);
      fs.symlinkSync(outsideFile, linkPath);

      expect(resolveBlobRef(`blob://${fakeHash}`, blobsDir)).toBeNull();
    });

    test('sanitizes unsafe mime stored in .meta when resolving blob', () => {
      const blobsDir = makeTempDir('m40-blob-');
      tmpDirs.push(blobsDir);

      const ref = storeBlobFromDataUrl('data:image/png;base64,iVBORw0KGgo=', blobsDir);
      expect(ref).toMatch(/^blob:\/\/[a-f0-9]{64}$/);
      const hash = ref.slice('blob://'.length);
      fs.writeFileSync(path.join(blobsDir, `${hash}.meta`), JSON.stringify({ mime: 'text/html' }), 'utf-8');

      const resolved = resolveBlobRef(ref, blobsDir);
      expect(resolved).toMatch(/^data:image\/png;base64,/);
    });
  });

  describe('TranslateCache hardening', () => {
    test('handles null/invalid imageBuffer and settings safely without throwing', () => {
      const cacheDir = makeTempDir('m40-tcache-');
      tmpDirs.push(cacheDir);
      const cache = new TranslateCache(cacheDir);

      expect(cache.get(null, {})).toEqual({ hit: false });
      expect(cache.get(Buffer.from('abc'), null)).toEqual({ hit: false });
      expect(() => cache.set(null, {}, Buffer.from('x'), [], {})).not.toThrow();
      expect(() => cache.set(Buffer.from('abc'), null, Buffer.from('x'), [], {})).not.toThrow();

      expect(cache.getDetections(null, {})).toEqual({ hit: false });
      expect(() => cache.setDetections(null, {}, [])).not.toThrow();

      expect(cache.getOcr(null, [], {})).toEqual({ hit: false });
      expect(cache.getOcr(Buffer.from('abc'), null, null)).toEqual({ hit: false });
      expect(() => cache.setOcr(null, [], {}, [])).not.toThrow();
      expect(() => cache.setOcr(Buffer.from('abc'), null, null, [])).not.toThrow();
    });

    test('deleteImage ignores directories cleanly', () => {
      const cacheDir = makeTempDir('m40-tcache-');
      const targetDir = makeTempDir('m40-tcache-dir-');
      tmpDirs.push(cacheDir, targetDir);
      const cache = new TranslateCache(cacheDir);

      expect(cache.deleteImage(targetDir)).toBe(0);
    });
  });

  describe('modelDiscoveryService hardening', () => {
    test('handles null config gracefully without throwing', async () => {
      const res = await fetchAvailableModels(null);
      expect(res.success).toBe(false);
      expect(res.models).toEqual([]);
    });

    test('rejects invalid baseUrl protocol or cloud metadata host', async () => {
      const fileProtoRes = await fetchAvailableModels({
        id: 'custom',
        type: 'custom',
        credential: 'sk-test',
        baseUrl: 'file:///etc/passwd',
      });
      expect(fileProtoRes.success).toBe(false);
      expect(axios.get).not.toHaveBeenCalled();

      const metadataRes = await fetchAvailableModels({
        id: 'custom',
        type: 'custom',
        credential: 'sk-test',
        baseUrl: 'http://169.254.169.254/latest/meta-data',
      });
      expect(metadataRes.success).toBe(false);
      expect(axios.get).not.toHaveBeenCalled();
    });

    test('URL-encodes Gemini API key and prevents ?key= leak in error logging', async () => {
      const logger = require('../../shared/logger');
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});

      const err = new Error('Request failed for https://generativelanguage.googleapis.com/v1beta/models?key=AIzaSuperSecret&other=1');
      axios.get.mockRejectedValueOnce(err);

      const res = await fetchAvailableModels({
        id: 'gemini',
        type: 'gemini',
        credential: 'AIza+Secret/Key=',
      });

      expect(axios.get).toHaveBeenCalledWith(
        expect.stringContaining(`key=${encodeURIComponent('AIza+Secret/Key=')}`),
        expect.any(Object)
      );
      expect(res.success).toBe(false);
      expect(warnSpy).toHaveBeenCalled();
      const loggedStr = warnSpy.mock.calls.map(c => c.join(' ')).join(' ');
      expect(loggedStr).not.toContain('AIzaSuperSecret');
      expect(loggedStr).toContain('[REDACTED]');

      warnSpy.mockRestore();
    });
  });

  describe('bulkScanSessionStore hardening', () => {
    test('readAll returns empty object when userDataPath is empty', () => {
      expect(bulkScanSessionStore.readAll('')).toEqual({});
      expect(bulkScanSessionStore.readAll('   ')).toEqual({});
      expect(bulkScanSessionStore.readAll(null)).toEqual({});
    });

    test('saveSession rejects prototype-polluting siteId keys', () => {
      const dataDir = makeTempDir('m40-bulk-');
      tmpDirs.push(dataDir);

      expect(bulkScanSessionStore.saveSession(dataDir, '__proto__', { status: 'paused' })).toEqual(
        expect.objectContaining({ ok: false })
      );
      expect(bulkScanSessionStore.saveSession(dataDir, 'constructor', { status: 'paused' })).toEqual(
        expect.objectContaining({ ok: false })
      );
      expect(bulkScanSessionStore.saveSession(dataDir, 'prototype', { status: 'paused' })).toEqual(
        expect.objectContaining({ ok: false })
      );
    });
  });

  describe('removeEmptyChapterDir hardening', () => {
    test('rejects filesystem root and symlinks', () => {
      const parentDir = makeTempDir('m40-rmdir-');
      const realTargetDir = makeTempDir('m40-rmdir-target-');
      tmpDirs.push(parentDir, realTargetDir);

      const linkDir = path.join(parentDir, 'chapter-link');
      fs.symlinkSync(realTargetDir, linkDir);

      expect(removeEmptyChapterDir('/')).toBe(false);
      expect(removeEmptyChapterDir(path.parse(parentDir).root)).toBe(false);
      expect(removeEmptyChapterDir(linkDir)).toBe(false);
      expect(fs.existsSync(realTargetDir)).toBe(true);
    });
  });
});
