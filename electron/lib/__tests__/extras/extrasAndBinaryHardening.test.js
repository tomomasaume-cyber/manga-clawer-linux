'use strict';

const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const archiver = require('archiver');
const { safeExtractZip } = require('../../extras/safeExtractZip');
const { downloadDirectFile } = require('../../extras/DirectDownloader');
const BinaryDownloader = require('../../upscale/BinaryDownloader');

function createArchive(zipPath, entriesFn) {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(zipPath);
    const archive = archiver('zip', { zlib: { level: 1 } });
    output.on('close', resolve);
    archive.on('error', reject);
    archive.pipe(output);
    entriesFn(archive);
    archive.finalize();
  });
}

describe('safeExtractZip symlink & entry traversal hardening', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-extract-hardening-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('rejects POSIX symlink targets pointing outside targetDir (relative traversal & absolute)', async () => {
    const secretFile = path.join(tempDir, 'host-secret.txt');
    fs.writeFileSync(secretFile, 'TOP_SECRET');

    const zipRel = path.join(tempDir, 'rel-symlink.zip');
    const outRel = path.join(tempDir, 'out-rel');
    await createArchive(zipRel, (archive) => {
      archive.symlink('escape-link', '../../host-secret.txt');
    });
    await expect(safeExtractZip(zipRel, { dir: outRel })).rejects.toThrow(/Out of bound|symlink/i);
    expect(fs.existsSync(path.join(outRel, 'escape-link'))).toBe(false);

    const zipAbs = path.join(tempDir, 'abs-symlink.zip');
    const outAbs = path.join(tempDir, 'out-abs');
    await createArchive(zipAbs, (archive) => {
      archive.symlink('abs-link', '/etc/passwd');
    });
    await expect(safeExtractZip(zipAbs, { dir: outAbs })).rejects.toThrow(/Out of bound|symlink/i);
    expect(fs.existsSync(path.join(outAbs, 'abs-link'))).toBe(false);
  });

  it('rejects win32 deferred symlink fallback targets pointing outside targetDir without copying outside secrets', async () => {
    const secretFile = path.join(tempDir, 'host-secret.txt');
    fs.writeFileSync(secretFile, 'WIN32_SECRET');

    const zipPath = path.join(tempDir, 'win-escape-symlink.zip');
    const outDir = path.join(tempDir, 'out-win');
    await createArchive(zipPath, (archive) => {
      archive.symlink('nested/steal.txt', '../../host-secret.txt');
    });

    const origPlatform = process.platform;
    try {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      await expect(safeExtractZip(zipPath, { dir: outDir })).rejects.toThrow(/Out of bound|symlink/i);
      expect(fs.existsSync(path.join(outDir, 'nested', 'steal.txt'))).toBe(false);
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform });
    }
  });
});

describe('DirectDownloader hardening', () => {
  let server;
  let port;
  let tempDir;

  beforeAll((done) => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-hardening-'));
    server = http.createServer((req, res) => {
      if (req.url === '/to-file-scheme') {
        res.writeHead(302, { Location: 'file:///etc/passwd' });
        res.end();
      } else if (req.url === '/dir/start') {
        res.writeHead(302, { Location: 'sub/payload.zip' });
        res.end();
      } else if (req.url === '/dir/sub/payload.zip') {
        const buf = Buffer.from('ok-zip');
        res.writeHead(200, { 'Content-Length': buf.length });
        res.end(buf);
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
    server.close(() => {
      fs.rmSync(tempDir, { recursive: true, force: true });
      done();
    });
  });

  it('rejects non-HTTP(S) URLs and redirects cleanly', async () => {
    for (const bad of ['file:///etc/passwd', 'ftp://example.com/a.zip', 'javascript:alert(1)']) {
      await expect(downloadDirectFile(bad, path.join(tempDir, 'x.zip'))).rejects.toThrow();
    }
    await expect(
      downloadDirectFile(`http://localhost:${port}/to-file-scheme`, path.join(tempDir, 'redir-bad.zip'))
    ).rejects.toThrow(/protocol/i);
  });

  it('resolves relative redirect Location without leading slash and cleans up abort listener after redirects', async () => {
    const controller = new AbortController();
    const addSpy = jest.spyOn(controller.signal, 'addEventListener');
    const removeSpy = jest.spyOn(controller.signal, 'removeEventListener');
    const dest = path.join(tempDir, 'rel-redir.zip');

    const res = await downloadDirectFile(
      `http://localhost:${port}/dir/start`,
      dest,
      () => {},
      controller.signal
    );
    expect(res.destFilePath).toBe(dest);
    expect(fs.readFileSync(dest, 'utf8')).toBe('ok-zip');
    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(removeSpy).toHaveBeenCalledTimes(1);

    addSpy.mockRestore();
    removeSpy.mockRestore();
  });

  it('handles mid-stream response error cleanly and removes partial file', async () => {
    const dest = path.join(tempDir, 'mid-err.zip');
    const reqSpy = jest.spyOn(http, 'get').mockImplementationOnce((_url, _opts, cb) => {
      const req = new EventEmitter();
      req.setTimeout = jest.fn();
      req.destroy = jest.fn();
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = { 'content-length': '100' };
      res.pipe = () => {
        res.emit('error', new Error('mid stream boom'));
      };
      res.resume = jest.fn();
      process.nextTick(() => cb(res));
      return req;
    });

    await expect(downloadDirectFile(`http://localhost:${port}/dir/sub/payload.zip`, dest)).rejects.toThrow(
      'mid stream boom'
    );
    reqSpy.mockRestore();
    expect(fs.existsSync(dest)).toBe(false);
  });
});

describe('BinaryDownloader hardening', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bd-hardening-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('fails on unsupported platform before creating platform subdirectory', async () => {
    const res = await BinaryDownloader.downloadEngine('waifu2x', {
      destRoot: tempDir,
      platform: 'unsupported-os',
      onLog: () => {},
    });
    expect(res.ok).toBe(false);
    expect(fs.existsSync(path.join(tempDir, 'unsupported-os'))).toBe(false);
  });

  it('rejects non-HTTPS or untrusted GitHub URLs and excessive redirects in httpsGet', async () => {
    await expect(BinaryDownloader.httpsGet('http://github.com/nihui/waifu2x.zip')).rejects.toThrow();
    await expect(BinaryDownloader.httpsGet('https://evil.example/evil.zip')).rejects.toThrow();

    const getSpy = jest.spyOn(https, 'get').mockImplementation((_url, _opts, cb) => {
      const req = new EventEmitter();
      req.setTimeout = jest.fn();
      req.destroy = jest.fn();
      const res = new EventEmitter();
      res.statusCode = 302;
      res.headers = { location: 'https://github.com/nihui/waifu2x-ncnn-vulkan/releases' };
      res.resume = jest.fn();
      process.nextTick(() => cb(res));
      return req;
    });

    await expect(
      BinaryDownloader.httpsGet('https://api.github.com/repos/nihui/waifu2x-ncnn-vulkan/releases')
    ).rejects.toThrow(/redirect/i);
    getSpy.mockRestore();
  });

  it('rejects traversal release asset filenames without writing outside .tmp', async () => {
    const releasePayload = Buffer.from(
      JSON.stringify([
        {
          assets: [
            {
              name: '../../evil-macos.zip',
              size: 100,
              browser_download_url:
                'https://github.com/nihui/waifu2x-ncnn-vulkan/releases/download/1/windows-evil.zip',
            },
            {
              name: '../../windows-evil.zip',
              size: 100,
              browser_download_url:
                'https://github.com/nihui/waifu2x-ncnn-vulkan/releases/download/1/windows-evil.zip',
            },
          ],
        },
      ])
    );

    const getSpy = jest.spyOn(https, 'get').mockImplementation((_url, _opts, cb) => {
      const req = new EventEmitter();
      req.setTimeout = jest.fn();
      req.destroy = jest.fn();
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = {};
      res.resume = jest.fn();
      process.nextTick(() => {
        cb(res);
        res.emit('data', releasePayload);
        res.emit('end');
      });
      return req;
    });

    const res = await BinaryDownloader.downloadEngine('waifu2x', {
      destRoot: tempDir,
      platform: 'win-x64',
      force: true,
      onLog: () => {},
    });
    getSpy.mockRestore();

    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/Invalid release asset filename/i);
    expect(fs.existsSync(path.join(tempDir, 'windows-evil.zip'))).toBe(false);
  });
});
