const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const archiver = require('archiver');

let mockBrandingUserData = os.tmpdir();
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
    getPath: () => mockBrandingUserData,
  },
  nativeImage: {
    createFromBuffer: (...args) => mockCreateFromBuffer(...args),
    createFromPath: (...args) => mockCreateFromPath(...args),
    createEmpty: jest.fn(() => ({ isEmpty: () => true })),
  },
}));

const cookieManager = require('../../platform/cookies/cookieManager');
const brandingStorage = require('../../platform/storage/brandingStorage');
const directDownloader = require('../../extras/DirectDownloader');
const fetchRemoteImage = require('../../export/image/fetchRemoteImageForUi');
const extractCbz = require('../../reader/extractCbzWithEncoding');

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

describe('Mission 60 Hardening', () => {
  describe('cookieManager', () => {
    let tmpDir;
    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm60-cookie-'));
      cookieManager._reset();
      cookieManager.init(tmpDir);
      cookieManager.setRegistry({
        get: (id) => (id === 'otakusic' ? { id } : null),
        listConnectors: () => [{ id: 'otakusic' }],
      });
    });
    afterEach(() => {
      cookieManager._reset();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('exports MAX_COOKIE_VALUE_LENGTH and validates userDataPath / cookie bounds / POSIX mode', () => {
      expect(cookieManager.MAX_COOKIE_VALUE_LENGTH).toBe(16_384);
      expect(() => cookieManager.init('')).toThrow(/userDataPath/i);
      expect(() => cookieManager.init(`${tmpDir}\0bad`)).toThrow(/userDataPath/i);

      expect(cookieManager.set('otakusic', `a=${'x'.repeat(20_000)}`).ok).toBe(false);
      expect(cookieManager.set('otakusic', 'sid=1\0bad').ok).toBe(false);
      expect(cookieManager.isCookieSendEnabled('__proto__')).toBe(true);
      expect(cookieManager.isCookieSendEnabled(null)).toBe(true);

      expect(cookieManager.set('otakusic', 'sid=clean').ok).toBe(true);
      if (process.platform !== 'win32') {
        const mode = fs.statSync(path.join(tmpDir, 'site-cookies.json')).mode & 0o777;
        expect(mode).toBe(0o600);
      }
    });
  });

  describe('brandingStorage', () => {
    let tmpDir;
    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm60-brand-'));
      mockBrandingUserData = tmpDir;
      mockCreateFromBuffer.mockClear();
      mockCreateFromPath.mockClear();
    });
    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('exports bounds, sanitizes appName, rejects oversized iconBuffer, and confines customIconPath', () => {
      expect(brandingStorage.MAX_APP_NAME_LENGTH).toBe(120);
      expect(brandingStorage.MAX_ICON_BYTES).toBe(5 * 1024 * 1024);

      const saved = brandingStorage.saveBrandingConfig({
        appName: `My\x00\x07${'A'.repeat(200)}`,
        iconType: 'app',
        iconBuffer: Buffer.alloc(brandingStorage.MAX_ICON_BYTES + 1, 1),
      });
      expect(saved.appName).toBe(`My${'A'.repeat(118)}`);
      expect(mockCreateFromBuffer).not.toHaveBeenCalled();

      brandingStorage.resolveNativeIcon({ iconType: 'custom', customIconPath: '/etc/passwd' });
      expect(mockCreateFromPath).not.toHaveBeenCalledWith('/etc/passwd');
    });
  });

  describe('DirectDownloader', () => {
    let tmpDir;
    let server;
    let port;

    beforeAll((done) => {
      server = http.createServer((req, res) => {
        if (req.url === '/large-header') {
          res.writeHead(200, { 'Content-Length': '500' });
          res.end(Buffer.alloc(500, 1));
        } else if (req.url === '/large-stream') {
          res.writeHead(200);
          res.write(Buffer.alloc(100, 1));
          res.end(Buffer.alloc(100, 2));
        } else if (req.url === '/ok') {
          res.writeHead(200, { 'Content-Length': '5' });
          res.end('hello');
        } else {
          res.writeHead(404);
          res.end();
        }
      });
      server.listen(0, () => {
        port = server.address().port;
        done();
      });
    });

    afterAll((done) => {
      server.close(done);
    });

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm60-dl-'));
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('exports limits and validates destFilePath, url control chars, and non-function onProgress', async () => {
      expect(directDownloader.MAX_DOWNLOAD_BYTES).toBe(2 * 1024 * 1024 * 1024);
      expect(directDownloader.MAX_REDIRECTS).toBe(10);
      expect(directDownloader.REQUEST_TIMEOUT_MS).toBe(60_000);

      await expect(
        directDownloader.downloadDirectFile(`http://localhost:${port}/ok`, '')
      ).rejects.toThrow(/destFilePath/i);
      await expect(
        directDownloader.downloadDirectFile(`http://localhost:${port}/ok\r\n`, path.join(tmpDir, 'a.bin'))
      ).rejects.toThrow(/Invalid URL/i);

      const okDest = path.join(tmpDir, 'ok.bin');
      const res = await directDownloader.downloadDirectFile(`http://localhost:${port}/ok`, okDest, null);
      expect(res.totalBytes).toBe(5);
    });

    test('enforces maxBytes and refuses pre-existing symlink at destFilePath', async () => {
      const destHeader = path.join(tmpDir, 'h.bin');
      await expect(
        directDownloader.downloadDirectFile(`http://localhost:${port}/large-header`, destHeader, null, null, { maxBytes: 100 })
      ).rejects.toThrow(/maximum allowed size/i);
      expect(fs.existsSync(destHeader)).toBe(false);

      const destStream = path.join(tmpDir, 's.bin');
      await expect(
        directDownloader.downloadDirectFile(`http://localhost:${port}/large-stream`, destStream, null, null, { maxBytes: 50 })
      ).rejects.toThrow(/maximum allowed size/i);
      expect(fs.existsSync(destStream)).toBe(false);

      const externalTarget = path.join(tmpDir, 'keep.txt');
      const symlinkDest = path.join(tmpDir, 'sym.bin');
      fs.writeFileSync(externalTarget, 'ORIGINAL');
      try {
        fs.symlinkSync(externalTarget, symlinkDest);
      } catch {
        return;
      }
      await expect(
        directDownloader.downloadDirectFile(`http://localhost:${port}/ok`, symlinkDest)
      ).rejects.toThrow(/symlink/i);
      expect(fs.lstatSync(symlinkDest).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(externalTarget, 'utf8')).toBe('ORIGINAL');
    });
  });

  describe('fetchRemoteImageForUi', () => {
    test('exports constants and blocks expanded IPv6, NAT64, shorthand/octal/hex IPv4, multicast, and creds', async () => {
      expect(fetchRemoteImage.MAX_REDIRECTS).toBe(5);
      expect(fetchRemoteImage.FETCH_TIMEOUT_MS).toBe(20_000);
      expect(typeof fetchRemoteImage.sanitizeImageContentType).toBe('function');

      const blockedHosts = [
        '0:0:0:0:0:0:0:1',
        '0:0:0:0:0:0:0:0',
        '0:0:0:0:0:ffff:127.0.0.1',
        '64:ff9b::127.0.0.1',
        '127.1',
        '10.1',
        '0177.0.0.1',
        '0x7f.0.0.1',
        '224.0.0.1',
        '255.255.255.255',
        'fe80::1%eth0',
      ];
      for (const h of blockedHosts) {
        expect(fetchRemoteImage.isBlockedPrivateHost(h)).toBe(true);
      }

      expect(await fetchRemoteImage.fetchRemoteImageAsDataUrl(null)).toBeNull();
      expect(await fetchRemoteImage.fetchRemoteImageAsDataUrl('https://user:pass@example.com/a.jpg')).toBeNull();
      expect(await fetchRemoteImage.fetchRemoteImageAsDataUrl('https://example.com/\r\na.jpg')).toBeNull();
      expect(await fetchRemoteImage.fetchRemoteImageAsDataUrl('/tmp/cover.jpg\0')).toBeNull();
    });
  });

  describe('extractCbzWithEncoding', () => {
    let tmpDir;
    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm60-cbz-'));
    });
    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('exports limit constants and validates zipPath / destDir / maxEntries / maxFileBytes / maxTotalBytes', async () => {
      expect(extractCbz.MAX_ENTRIES).toBe(20_000);
      expect(extractCbz.MAX_FILE_BYTES).toBe(100 * 1024 * 1024);
      expect(extractCbz.MAX_TOTAL_BYTES).toBe(2 * 1024 * 1024 * 1024);

      await expect(extractCbz.extractCbzWithEncoding('bad\0.cbz', tmpDir)).rejects.toThrow(/Invalid/i);
      await expect(extractCbz.extractCbzWithEncoding('/tmp/a.cbz', path.join(tmpDir, 'x\0y'))).rejects.toThrow(/Invalid/i);

      const multiZip = path.join(tmpDir, 'multi.cbz');
      fs.writeFileSync(
        multiZip,
        await createZipBuffer((a) => {
          a.append('1234567890', { name: '01.jpg' });
          a.append('1234567890', { name: '02.jpg' });
        })
      );

      await expect(
        extractCbz.extractCbzWithEncoding(multiZip, path.join(tmpDir, 'out-e'), { maxEntries: 1 })
      ).rejects.toThrow(/entry count|entries/i);

      await expect(
        extractCbz.extractCbzWithEncoding(multiZip, path.join(tmpDir, 'out-t'), { maxTotalBytes: 15 })
      ).rejects.toThrow(/maxTotalBytes|total/i);

      const bigZip = path.join(tmpDir, 'big.cbz');
      fs.writeFileSync(
        bigZip,
        await createZipBuffer((a) => {
          a.append('A'.repeat(60), { name: 'big.jpg' });
        })
      );
      await expect(
        extractCbz.extractCbzWithEncoding(bigZip, path.join(tmpDir, 'out-f'), { maxFileBytes: 10 })
      ).rejects.toThrow(/maxFileBytes|file/i);
    });
  });
});
