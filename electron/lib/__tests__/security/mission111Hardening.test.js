'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const archiver = require('archiver');

const { extractCbzWithEncoding } = require('../../reader/extractCbzWithEncoding');
const { loadZipFromFilePath } = require('../../reader/loaders/loadZipForOfflineRead');
const { loadRarFromFilePath } = require('../../reader/loaders/loadRarForOfflineRead');
const { loadCbzFromFilePath } = require('../../reader/loaders/loadCbzForOfflineRead');
const { ExtrasManager } = require('../../extras/ExtrasManager');

async function createMinimalZip(filePath, entries) {
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(filePath);
    const archive = archiver('zip', { zlib: { level: 0 } });
    out.on('close', resolve);
    out.on('error', reject);
    archive.on('error', reject);
    archive.pipe(out);
    for (const [name, content] of Object.entries(entries)) {
      archive.append(Buffer.isBuffer(content) ? content : Buffer.from(content), { name });
    }
    archive.finalize();
  });
}

describe('Mission 111 — Archive Extractors, Offline Readers & ExtrasManager Hardening', () => {
  let validPngBuf;
  let tmpDirs = [];

  function makeTmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  beforeAll(async () => {
    validPngBuf = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 70, g: 130, b: 180 } },
    })
      .png()
      .toBuffer();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tmpDirs = [];
  });

  test('extractCbzWithEncoding accepts space-padded paths, rejects regular-file destDir, and refuses symlink target files without unlinking victim', async () => {
    const root = makeTmpDir('m111-ext-');
    const cbzPath = path.join(root, 'book.cbz');
    const paddedDest = path.join(root, 'dest-padded');
    const symDestDir = path.join(root, 'dest-sym');
    const fileDestDir = path.join(root, 'not-a-dir');
    const victim = path.join(root, 'victim.txt');

    await createMinimalZip(cbzPath, { '01.png': validPngBuf });
    fs.mkdirSync(symDestDir, { recursive: true });
    fs.writeFileSync(fileDestDir, 'regular-file', 'utf8');
    fs.writeFileSync(victim, 'preserve-extract-victim', 'utf8');
    fs.symlinkSync(victim, path.join(symDestDir, '01.png'));

    await extractCbzWithEncoding(`  ${cbzPath}  `, `  ${paddedDest}  `);
    expect(fs.existsSync(path.join(paddedDest, '01.png'))).toBe(true);

    await expect(extractCbzWithEncoding(cbzPath, fileDestDir)).rejects.toThrow(/symlink|directory/i);

    await expect(extractCbzWithEncoding(cbzPath, symDestDir)).rejects.toThrow(/symlink/i);
    expect(fs.lstatSync(path.join(symDestDir, '01.png')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(victim, 'utf8')).toBe('preserve-extract-victim');
  });

  test('offline archive loaders reject regular-file tempRoot cleanly without attempting extraction', async () => {
    const root = makeTmpDir('m111-loaders-');
    const cbzPath = path.join(root, 'manga.cbz');
    const zipPath = path.join(root, 'manga.zip');
    const rarPath = path.join(root, 'manga.cbr');
    const fileTempRoot = path.join(root, 'not-a-dir');

    await createMinimalZip(cbzPath, { '01.png': validPngBuf });
    await createMinimalZip(zipPath, { '01.png': validPngBuf });
    fs.writeFileSync(rarPath, 'Rar!', 'utf8');
    fs.writeFileSync(fileTempRoot, 'regular-file', 'utf8');

    const mkdirSpy = jest.spyOn(fs.promises, 'mkdir');
    expect((await loadCbzFromFilePath(cbzPath, { tempRoot: fileTempRoot })).ok).toBe(false);
    expect((await loadZipFromFilePath(zipPath, { tempRoot: fileTempRoot })).ok).toBe(false);
    expect((await loadRarFromFilePath(rarPath, { tempRoot: fileTempRoot })).ok).toBe(false);
    expect(mkdirSpy).not.toHaveBeenCalled();
  });

  test('ExtrasManager installFromZip rejects regular-file extrasDir cleanly and getOnnxRuntimePath refuses symlinked node_modules', async () => {
    const root = makeTmpDir('m111-extras-');
    const zipPath = path.join(root, 'extras.zip');
    const fileExtrasDir = path.join(root, 'extras-file');
    const extrasDir = path.join(root, 'extras-sym-nm');
    const onnxDir = path.join(extrasDir, 'onnxruntime');
    const outsideTarget = path.join(root, 'outside-nm');

    await createMinimalZip(zipPath, { 'manifest.json': '{"version":"1.0.0"}' });
    fs.writeFileSync(fileExtrasDir, 'regular-file', 'utf8');

    const fileMgr = new ExtrasManager(fileExtrasDir);
    await expect(fileMgr.installFromZip(zipPath)).rejects.toThrow(/non-directory|symlinked/i);

    fs.mkdirSync(onnxDir, { recursive: true });
    fs.mkdirSync(outsideTarget, { recursive: true });
    fs.symlinkSync(outsideTarget, path.join(onnxDir, 'node_modules'));

    const symMgr = new ExtrasManager(extrasDir);
    expect(symMgr.getOnnxRuntimePath()).toBe(onnxDir);
    expect(fs.readdirSync(outsideTarget)).toEqual([]);
  });
});
