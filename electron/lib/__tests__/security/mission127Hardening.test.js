'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const archiver = require('archiver');

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const tempRoots = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function createMinimalZip(zipPath, entries = { '01.png': TINY_PNG }) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(zipPath);
    const archive = archiver('zip');
    out.on('close', () => resolve());
    out.on('error', reject);
    archive.on('error', reject);
    archive.pipe(out);
    for (const [name, content] of Object.entries(entries)) {
      archive.append(content, { name });
    }
    archive.finalize();
  });
}

afterEach(() => {
  jest.restoreAllMocks();
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup */
    }
  }
});

describe('Mission 127 Hardening', () => {
  test('extras/DirectDownloader rejects nested symlinked parent directories before network download', async () => {
    const root = makeTempDir('m127-dl-root-');
    const outside = makeTempDir('m127-dl-out-');
    const nested = path.join(outside, 'nested');
    fs.mkdirSync(nested, { recursive: true });
    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    let hitServer = false;
    const server = http.createServer((_req, res) => {
      hitServer = true;
      res.writeHead(200);
      res.end('ok');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      const { downloadDirectFile } = require('../../extras/DirectDownloader');
      await expect(
        downloadDirectFile(
          `http://127.0.0.1:${port}/pkg.zip`,
          path.join(symParent, 'nested', 'missing-sub', 'pkg.zip'),
        ),
      ).rejects.toThrow(/symlink/i);
      expect(hitServer).toBe(false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('extras/ExtrasManager rejects nested symlinked extrasDir and zipPath ancestors', async () => {
    const root = makeTempDir('m127-em-root-');
    const outside = makeTempDir('m127-em-out-');
    const outsideExtras = path.join(outside, 'nested', 'extras');
    fs.mkdirSync(path.join(outsideExtras, 'upscale'), { recursive: true });
    fs.writeFileSync(path.join(outsideExtras, 'manifest.json'), JSON.stringify({ version: '2.0.0' }));
    const binName = process.platform === 'win32' ? 'realesrgan-ncnn-vulkan.exe' : 'realesrgan-ncnn-vulkan';
    fs.writeFileSync(path.join(outsideExtras, 'upscale', binName), 'bin');
    const victimFile = path.join(outsideExtras, 'keep.txt');
    fs.writeFileSync(victimFile, 'keep');

    const realZip = path.join(root, 'valid.zip');
    await createMinimalZip(realZip, { 'manifest.json': Buffer.from('{"version":"1.0"}') });

    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);
    const symZipDir = path.join(root, 'zip-parent');
    fs.mkdirSync(path.join(outside, 'zips'), { recursive: true });
    fs.copyFileSync(realZip, path.join(outside, 'zips', 'pkg.zip'));
    fs.symlinkSync(path.join(outside, 'zips'), symZipDir);

    const { ExtrasManager } = require('../../extras/ExtrasManager');
    const nestedExtrasManager = new ExtrasManager(path.join(symParent, 'nested', 'extras'));
    expect(nestedExtrasManager.getStatus().installed).toBe(false);
    expect(nestedExtrasManager.getUpscaleBinaryPath('realesrgan-ncnn-vulkan')).toBeNull();
    expect(() => nestedExtrasManager.deleteExtras()).toThrow(/symlink/i);
    expect(fs.existsSync(victimFile)).toBe(true);

    const cleanManager = new ExtrasManager(path.join(root, 'clean-extras'));
    await expect(cleanManager.installFromZip(path.join(symZipDir, 'pkg.zip'))).rejects.toThrow(/symlink/i);

    const symTargetManager = new ExtrasManager(path.join(symParent, 'new-nested', 'extras'));
    await expect(symTargetManager.installFromZip(realZip)).rejects.toThrow(/symlink/i);
    expect(fs.existsSync(path.join(outside, 'new-nested', 'extras'))).toBe(false);
  });

  test('extras/safeExtractZip rejects nested symlinked target dir and zipPath ancestors without creating nested dirs', async () => {
    const root = makeTempDir('m127-zip-root-');
    const outside = makeTempDir('m127-zip-out-');
    fs.mkdirSync(path.join(outside, 'zips'), { recursive: true });
    const zipInReal = path.join(root, 'sample.zip');
    await createMinimalZip(zipInReal, { 'hello.txt': Buffer.from('hi') });
    fs.copyFileSync(zipInReal, path.join(outside, 'zips', 'sample.zip'));

    const symOutParent = path.join(root, 'sym-out');
    fs.symlinkSync(outside, symOutParent);
    const symZipParent = path.join(root, 'sym-zip');
    fs.symlinkSync(path.join(outside, 'zips'), symZipParent);

    const { safeExtractZip } = require('../../extras/safeExtractZip');
    const nestedTarget = path.join(symOutParent, 'created-through-sym', 'dest');
    await expect(safeExtractZip(zipInReal, { dir: nestedTarget })).rejects.toThrow(/symlink/i);
    expect(fs.existsSync(path.join(outside, 'created-through-sym'))).toBe(false);

    await expect(
      safeExtractZip(path.join(symZipParent, 'sample.zip'), { dir: path.join(root, 'safe-dest') }),
    ).rejects.toThrow(/symlink/i);
  });

  test('export/converter/formatConverter blocks nested symlinked inputPath and outputDir ancestors', async () => {
    const root = makeTempDir('m127-fc-root-');
    const outside = makeTempDir('m127-fc-out-');
    const chInOutside = path.join(outside, 'book');
    fs.mkdirSync(chInOutside, { recursive: true });
    fs.writeFileSync(path.join(chInOutside, '01.png'), TINY_PNG);

    const realBookDir = path.join(root, 'real-book');
    fs.mkdirSync(realBookDir, { recursive: true });
    fs.writeFileSync(path.join(realBookDir, '01.png'), TINY_PNG);

    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const { convertSingleBook } = require('../../export/converter/formatConverter');
    const inRes = await convertSingleBook({
      inputPath: path.join(symParent, 'book'),
      targetFormat: 'cbz',
      outputDir: path.join(root, 'out-ok'),
    });
    expect(inRes.ok).toBe(false);

    const outRes = await convertSingleBook({
      inputPath: realBookDir,
      targetFormat: 'cbz',
      outputDir: path.join(symParent, 'nested', 'out'),
    });
    expect(outRes.ok).toBe(false);
    expect(fs.existsSync(path.join(outside, 'nested'))).toBe(false);
  });

  test('export/converter/extractors enforces ancestor symlink guard and verifies entries via lstatSync', async () => {
    const root = makeTempDir('m127-ex-root-');
    const outside = makeTempDir('m127-ex-out-');
    const secretDir = path.join(outside, 'book');
    fs.mkdirSync(secretDir, { recursive: true });
    fs.writeFileSync(path.join(secretDir, '01.png'), TINY_PNG);

    const realBookDir = path.join(root, 'book');
    fs.mkdirSync(realBookDir, { recursive: true });
    fs.writeFileSync(path.join(realBookDir, '01.png'), TINY_PNG);
    const secretImg = path.join(outside, 'secret.png');
    fs.writeFileSync(secretImg, TINY_PNG);
    fs.symlinkSync(secretImg, path.join(realBookDir, '02.png'));

    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const { findImagesRecursively, extractImagesFromBook } = require('../../export/converter/extractors');
    expect(findImagesRecursively(path.join(symParent, 'book'))).toEqual([]);

    const realReaddirSync = fs.readdirSync.bind(fs);
    jest.spyOn(fs, 'readdirSync').mockImplementation((target, opts) => {
      if (path.resolve(String(target)) === path.resolve(realBookDir) && opts && opts.withFileTypes) {
        return [
          { name: '01.png', isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false },
          { name: '02.png', isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false },
        ];
      }
      return realReaddirSync(target, opts);
    });
    expect(findImagesRecursively(realBookDir).map((i) => i.name)).toEqual(['01.png']);

    const symTempDir = path.join(symParent, 'nested-temp', 'extract');
    const cbzPath = path.join(root, 'book.cbz');
    await createMinimalZip(cbzPath, { '01.png': TINY_PNG });
    const res = await extractImagesFromBook(cbzPath, symTempDir);
    expect(res.ok).toBe(false);
    expect(fs.existsSync(path.join(outside, 'nested-temp'))).toBe(false);
  });
});
