'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const AdmZip = require('adm-zip');
const archiver = require('archiver');
const extractMod = require('../../reader/extractCbzWithEncoding');
const { loadZipFromFilePath } = require('../../reader/loaders/loadZipForOfflineRead');
const { loadCbzFromFilePath } = require('../../reader/loaders/loadCbzForOfflineRead');

function createRawZipSingleEntry(zipPath, fileName, content = 'payload') {
  const fnBuf = Buffer.from(fileName, 'utf8');
  const dataBuf = Buffer.from(content, 'utf8');

  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt32LE(dataBuf.length, 18);
  lfh.writeUInt32LE(dataBuf.length, 22);
  lfh.writeUInt16LE(fnBuf.length, 26);
  const lfhRecord = Buffer.concat([lfh, fnBuf, dataBuf]);

  const cdh = Buffer.alloc(46);
  cdh.writeUInt32LE(0x02014b50, 0);
  cdh.writeUInt16LE(20, 4);
  cdh.writeUInt16LE(20, 6);
  cdh.writeUInt32LE(dataBuf.length, 20);
  cdh.writeUInt32LE(dataBuf.length, 24);
  cdh.writeUInt16LE(fnBuf.length, 28);
  const cdhRecord = Buffer.concat([cdh, fnBuf]);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdhRecord.length, 12);
  eocd.writeUInt32LE(lfhRecord.length, 16);

  fs.writeFileSync(zipPath, Buffer.concat([lfhRecord, cdhRecord, eocd]));
}

describe('extractCbzWithEncoding hardening', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cbz-extract-hardening-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('extracts valid nested chapters and invokes onProgress', async () => {
    const zip = new AdmZip();
    zip.addFile('Ch 01/001.png', Buffer.from('img1'));
    zip.addFile('Ch 01/002.png', Buffer.from('img2'));
    const zipPath = path.join(tmpDir, 'valid.cbz');
    zip.writeZip(zipPath);

    const outDir = path.join(tmpDir, 'out-valid');
    fs.mkdirSync(outDir, { recursive: true });
    const progressCalls = [];
    await extractMod.extractCbzWithEncoding(zipPath, outDir, {
      onProgress: (extracted, total) => progressCalls.push([extracted, total]),
    });

    expect(fs.readFileSync(path.join(outDir, 'Ch 01', '001.png'), 'utf8')).toBe('img1');
    expect(fs.readFileSync(path.join(outDir, 'Ch 01', '002.png'), 'utf8')).toBe('img2');
    expect(progressCalls.length).toBeGreaterThanOrEqual(2);
  });

  it('resolveSafeArchiveEntryPath validates safe paths and blocks traversal/absolute/NUL', () => {
    const destDir = path.join(tmpDir, 'root');
    expect(extractMod.resolveSafeArchiveEntryPath(destDir, 'Ch 01/001.png')).toBe(
      path.resolve(destDir, 'Ch 01/001.png')
    );
    expect(extractMod.resolveSafeArchiveEntryPath(destDir, '__MACOSX/._file.png')).toBe(
      path.resolve(destDir, '__MACOSX/._file.png')
    );
    expect(extractMod.resolveSafeArchiveEntryPath(destDir, '.')).toBeNull();
    expect(extractMod.resolveSafeArchiveEntryPath(destDir, './')).toBeNull();

    for (const bad of [
      '../escaped.txt',
      'a/../../../escaped.txt',
      'a\\..\\..\\escaped.txt',
      '/etc/passwd',
      'C:/Windows/evil.txt',
      'a\0b.png',
      '',
    ]) {
      expect(() => extractMod.resolveSafeArchiveEntryPath(destDir, bad)).toThrow(/Out of bound|invalid/i);
    }
  });

  it('rejects ZipSlip traversal, absolute paths, and NUL bytes without writing outside destDir', async () => {
    const evilEntries = [
      { entry: '../escaped.txt', outsideCheck: path.join(tmpDir, 'escaped.txt') },
      { entry: 'a/../../../escaped.txt', outsideCheck: path.join(tmpDir, 'escaped.txt') },
      { entry: 'a\\..\\..\\escaped.txt', outsideCheck: path.join(tmpDir, 'escaped.txt') },
      { entry: '/etc/passwd', outsideCheck: null },
      { entry: 'C:/Windows/evil.txt', outsideCheck: null },
      { entry: 'a\0b.png', outsideCheck: null },
    ];

    for (let i = 0; i < evilEntries.length; i += 1) {
      const { entry, outsideCheck } = evilEntries[i];
      const zipPath = path.join(tmpDir, `evil-${i}.cbz`);
      const nestedOut = path.join(tmpDir, 'sub', `out-${i}`);
      fs.mkdirSync(nestedOut, { recursive: true });
      createRawZipSingleEntry(zipPath, entry, 'HACKED');

      await expect(extractMod.extractCbzWithEncoding(zipPath, nestedOut)).rejects.toThrow(
        /Out of bound|invalid/i
      );
      if (outsideCheck) {
        expect(fs.existsSync(outsideCheck)).toBe(false);
        expect(fs.existsSync(path.join(tmpDir, 'sub', 'escaped.txt'))).toBe(false);
      }
    }
  });

  it('rejects POSIX symlink entries inside CBZ archives without creating symlinks on disk', async () => {
    const zipPath = path.join(tmpDir, 'symlink.cbz');
    const outDir = path.join(tmpDir, 'out-symlink');
    fs.mkdirSync(outDir, { recursive: true });

    await new Promise((resolve, reject) => {
      const output = fs.createWriteStream(zipPath);
      const archive = archiver('zip', { zlib: { level: 1 } });
      output.on('close', resolve);
      archive.on('error', reject);
      archive.pipe(output);
      archive.symlink('escape-link', '../../host-secret.txt');
      archive.finalize();
    });

    await expect(extractMod.extractCbzWithEncoding(zipPath, outDir)).rejects.toThrow(/symlink/i);
    expect(fs.existsSync(path.join(outDir, 'escape-link'))).toBe(false);
  });

  it('rejects corrupt non-ZIP archives cleanly without hanging', async () => {
    const corruptPath = path.join(tmpDir, 'corrupt.cbz');
    const outDir = path.join(tmpDir, 'out-corrupt');
    fs.writeFileSync(corruptPath, 'definitely not a zip file');
    await expect(extractMod.extractCbzWithEncoding(corruptPath, outDir)).rejects.toThrow();
  });
});

describe('RAR, ZIP, and CBZ offline loaders hardening', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loader-hardening-'));
  });

  afterEach(() => {
    jest.dontMock('node-unrar-js');
    jest.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns empty-path errors cleanly for loadZipFromFilePath, loadCbzFromFilePath, and loadRarFromFilePath', async () => {
    const rarMod = require('../../reader/loaders/loadRarForOfflineRead');
    for (const empty of ['', '   ', null, undefined]) {
      const zRes = await loadZipFromFilePath(empty, { tempRoot: tmpDir });
      expect(zRes.ok).toBe(false);
      expect(zRes.error).toMatch(/trống/i);

      const cRes = await loadCbzFromFilePath(empty, { tempRoot: tmpDir });
      expect(cRes.ok).toBe(false);
      expect(cRes.error).toMatch(/trống/i);

      const rRes = await rarMod.loadRarFromFilePath(empty, { tempRoot: tmpDir });
      expect(rRes.ok).toBe(false);
      expect(rRes.error).toMatch(/trống/i);
    }
  });

  it('blocks malicious RAR entry paths before calling extractor.extract() and cleans temp outDir', async () => {
    const rarFile = path.join(tmpDir, 'malicious.cbr');
    fs.writeFileSync(rarFile, 'dummy-rar');
    const tempRoot = path.join(tmpDir, 'rar-temp');
    fs.mkdirSync(tempRoot, { recursive: true });

    const extractSpy = jest.fn();
    jest.resetModules();
    jest.doMock('node-unrar-js', () => ({
      createExtractorFromFile: jest.fn(async () => ({
        getFileList: () => ({
          fileHeaders: [{ name: '../../evil.jpg', flags: { encrypted: false } }],
        }),
        extract: extractSpy,
      })),
    }));
    const rarLoader = require('../../reader/loaders/loadRarForOfflineRead');

    expect(() => rarLoader.assertSafeRarEntryName(tempRoot, '../../evil.jpg')).toThrow();
    expect(() => rarLoader.assertSafeRarEntryName(tempRoot, '/tmp/evil.jpg')).toThrow();
    expect(() => rarLoader.assertSafeRarEntryName(tempRoot, 'C:\\evil.jpg')).toThrow();

    const res = await rarLoader.loadRarFromFilePath(rarFile, { tempRoot });
    expect(res.ok).toBe(false);
    expect(extractSpy).not.toHaveBeenCalled();
    expect(fs.readdirSync(tempRoot)).toEqual([]);
  });

  it('cleans up temp extract dir when loadCbzFromFilePath or loadZipFromFilePath encounters ZipSlip', async () => {
    const tempRoot = path.join(tmpDir, 'extract-temp');
    fs.mkdirSync(tempRoot, { recursive: true });

    const badCbz = path.join(tmpDir, 'bad.cbz');
    createRawZipSingleEntry(badCbz, 'a/../../escape.jpg', 'img');
    const cbzRes = await loadCbzFromFilePath(badCbz, { tempRoot });
    expect(cbzRes.ok).toBe(false);
    expect(fs.readdirSync(tempRoot)).toEqual([]);
    expect(fs.existsSync(path.join(tmpDir, 'escape.jpg'))).toBe(false);

    const badZip = path.join(tmpDir, 'bad.zip');
    createRawZipSingleEntry(badZip, 'a/../../escape2.jpg', 'img');
    const zipRes = await loadZipFromFilePath(badZip, { tempRoot });
    expect(zipRes.ok).toBe(false);
    expect(fs.readdirSync(tempRoot)).toEqual([]);
    expect(fs.existsSync(path.join(tmpDir, 'escape2.jpg'))).toBe(false);
  });
});
