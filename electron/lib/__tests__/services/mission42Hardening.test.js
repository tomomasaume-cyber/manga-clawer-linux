'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const archiver = require('archiver');

const { BinaryManager } = require('../../upscale/BinaryManager');
const cbzSessionService = require('../../reader/cbzSessionService');
const pdfSessionService = require('../../reader/pdfSessionService');
const { createDriveApi } = require('../../gdrive/gdriveApi');
const { fetchGoogleSheetCsv, fetchGoogleSheetRows } = require('../../gdrive/metadata/sheetFetcher');

function createZip(zipPath, entries) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(zipPath);
    const archive = archiver('zip', { zlib: { level: 0 } });
    out.on('close', resolve);
    archive.on('error', reject);
    archive.pipe(out);
    for (const e of entries) {
      archive.append(e.body || Buffer.from('89504e470d0a1a0a', 'hex'), {
        name: e.name,
        mode: e.mode,
      });
    }
    archive.finalize();
  });
}

describe('Mission 42 — BinaryManager, Session Readers, GDrive API & SheetFetcher Hardening', () => {
  const tempDirs = [];

  function makeDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    cbzSessionService.closeAllSessions();
    pdfSessionService.closeAllSessions();
    while (tempDirs.length) {
      const dir = tempDirs.pop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('BinaryManager', () => {
    test('removeQuarantine does not invoke shell interpolation and isBinaryAvailable rejects directories', () => {
      const { defaultExtrasManager } = require('../../extras/ExtrasManager');
      const rootDir = makeDir('m42-bm-');
      const marker = path.join(rootDir, 'pwned-marker');
      const injectedBase = path.join(rootDir, `$(touch ${marker})`);
      const bmTmp = new BinaryManager(injectedBase);
      const binDir = path.join(injectedBase, 'upscale', bmTmp.getPlatformDir());
      fs.mkdirSync(binDir, { recursive: true });
      const ext = process.platform === 'win32' ? '.exe' : '';
      const binPath = path.join(binDir, `waifu2x-ncnn-vulkan${ext}`);
      fs.writeFileSync(binPath, 'bin');

      const spy = jest.spyOn(defaultExtrasManager, 'getUpscaleBinaryPath').mockReturnValue(null);
      try {
        expect(bmTmp.removeQuarantine('waifu2x')).toBe(true);
        expect(fs.existsSync(marker)).toBe(false);

        const dirResources = path.join(rootDir, 'dir-as-bin');
        const dirBinPath = path.join(dirResources, 'upscale', bmTmp.getPlatformDir(), `waifu2x-ncnn-vulkan${ext}`);
        fs.mkdirSync(dirBinPath, { recursive: true });
        const bmDir = new BinaryManager(dirResources);
        expect(bmDir.isBinaryAvailable('waifu2x')).toBe(false);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('cbzSessionService', () => {
    test('rejects empty/whitespace cbzPath explicitly before path.resolve', async () => {
      const r1 = await cbzSessionService.openSession('');
      const r2 = await cbzSessionService.openSession('   ');
      expect(r1).toEqual({ ok: false, error: 'Đường dẫn CBZ trống.' });
      expect(r2).toEqual({ ok: false, error: 'Đường dẫn CBZ trống.' });
    });

    test('skips mid-path .. traversal and enforces maxEntryBytes cap', async () => {
      const dir = makeDir('m42-cbz-');
      const cbzPath = path.join(dir, 'test.cbz');
      const largePng = Buffer.concat([
        Buffer.from('89504e470d0a1a0a', 'hex'),
        Buffer.alloc(2048, 0x41),
      ]);
      await createZip(cbzPath, [
        { name: 'ch1/001.png', body: largePng },
        { name: 'ch1/../../evil.png', body: Buffer.from('bad') },
      ]);

      const opened = await cbzSessionService.openSession(cbzPath);
      expect(opened.ok).toBe(true);
      expect(opened.chapters.map((c) => c.folderBasename)).toEqual(['ch1']);
      const list = cbzSessionService.listChapterFiles(opened.sessionId, 'ch1');
      expect(list.files).toEqual(['001.png']);

      const tooLarge = await cbzSessionService.readEntryBytes(opened.sessionId, 'ch1', '001.png', {
        maxEntryBytes: 512,
      });
      expect(tooLarge.ok).toBe(false);
    });
  });

  describe('pdfSessionService', () => {
    test('rejects empty pdfPath, handles null opts, and clamps scale', async () => {
      const r1 = await pdfSessionService.openSession('');
      expect(r1).toEqual({ ok: false, error: 'Đường dẫn PDF trống.' });

      const missing = path.join(makeDir('m42-pdf-'), 'missing.pdf');
      const r2 = await pdfSessionService.openSession(missing, null);
      expect(r2).toEqual({ ok: false, error: 'Không tìm thấy file PDF.' });

      expect(typeof pdfSessionService.normalizePdfSessionOptions).toBe('function');
      const clampedHigh = pdfSessionService.normalizePdfSessionOptions({ scale: 10000, pageCacheLimit: 9999 });
      expect(clampedHigh.scale).toBeLessThanOrEqual(6);
      expect(clampedHigh.pageCacheLimit).toBeLessThanOrEqual(128);

      const clampedNull = pdfSessionService.normalizePdfSessionOptions(null);
      expect(clampedNull.scale).toBe(1.5);
      expect(clampedNull.pageCacheLimit).toBe(16);
    });
  });

  describe('gdriveApi', () => {
    const auth = { getValidToken: async () => 'tok' };

    test('caps extreme Retry-After and rejects unsafe fileIds and null stream body', async () => {
      const sleeps = [];
      let attempt = 0;
      const api = createDriveApi({
        auth,
        sleep: async (ms) => { sleeps.push(ms); },
        fetchImpl: async () => {
          attempt += 1;
          if (attempt === 1) {
            return {
              ok: false,
              status: 429,
              headers: { get: (k) => (k.toLowerCase() === 'retry-after' ? '999999' : null) },
              json: async () => ({ error: { code: 429 } }),
            };
          }
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({ id: 'abc123' }),
          };
        },
      });

      const meta = await api.getFile('abc123');
      expect(meta.id).toBe('abc123');
      expect(sleeps[0]).toBeLessThanOrEqual(120_000);

      await expect(api.getFile('../secret')).rejects.toMatchObject({ code: 'GDRIVE_INVALID_ID' });
      await expect(api.getFile('id?foo=bar')).rejects.toMatchObject({ code: 'GDRIVE_INVALID_ID' });

      const destDir = makeDir('m42-gd-');
      await expect(api.downloadToFile('bad/id', path.join(destDir, 'a.cbz'))).rejects.toMatchObject({
        code: 'GDRIVE_INVALID_ID',
      });
      await expect(api.downloadToFile('abc123', '')).rejects.toThrow();

      const nullBodyApi = createDriveApi({
        auth,
        sleep: async () => {},
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          headers: { get: () => null },
          body: null,
        }),
      });
      await expect(nullBodyApi.downloadToFile('abc123', path.join(destDir, 'null.cbz'))).rejects.toMatchObject({
        code: 'GDRIVE_NETWORK',
      });
    });
  });

  describe('sheetFetcher', () => {
    test('handles null options cleanly and rejects oversized payloads', async () => {
      await expect(fetchGoogleSheetCsv(null)).rejects.toMatchObject({ code: 'SHEET_INVALID_URL' });
      await expect(fetchGoogleSheetRows(null)).rejects.toMatchObject({ code: 'SHEET_INVALID_URL' });

      const bigCsv = 'title,url\n' + 'a,'.repeat(500);
      const fetchImpl = jest.fn(async () => ({
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/csv' : String(bigCsv.length)) },
        text: async () => bigCsv,
      }));

      await expect(
        fetchGoogleSheetCsv({
          sheetUrl: 'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/edit',
          fetchImpl,
          maxBytes: 128,
        })
      ).rejects.toMatchObject({ code: 'SHEET_FETCH_FAILED' });

      await expect(
        fetchGoogleSheetRows({
          sheetUrl: 'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/edit',
          fetchImpl,
          maxBytes: 128,
        })
      ).rejects.toMatchObject({ code: 'SHEET_FETCH_FAILED' });
    });
  });
});
