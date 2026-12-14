'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const archiver = require('archiver');
const PDFDocument = require('pdfkit');

const { createIndexStore } = require('../../gdrive/gdriveIndexStore');
const { LibraryScanCache } = require('../../library/libraryScanCache');
const cbzSessionService = require('../../reader/cbzSessionService');
const pdfSessionService = require('../../reader/pdfSessionService');
const { extractCbzWithEncoding } = require('../../reader/extractCbzWithEncoding');

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489000000' +
    '0d49444154789c63f8cfc0f01f0001050102b39b8b3a0000000049454e44ae426082',
  'hex',
);

const VM_MODULES_ENABLED =
  String(process.env.NODE_OPTIONS || '').includes('--experimental-vm-modules') ||
  (Array.isArray(process.execArgv) &&
    process.execArgv.some((a) => String(a).includes('experimental-vm-modules')));

async function createZip(zipPath, entries) {
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(zipPath);
    const archive = archiver('zip', { zlib: { level: 0 } });
    out.on('close', resolve);
    out.on('error', reject);
    archive.on('error', reject);
    archive.pipe(out);
    for (const [name, buf] of Object.entries(entries)) {
      archive.append(Buffer.isBuffer(buf) ? buf : Buffer.from(buf), { name });
    }
    archive.finalize();
  });
}

async function createPdf(pdfPath) {
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(pdfPath);
    const doc = new PDFDocument({ size: [200, 200], margin: 0 });
    out.on('finish', resolve);
    out.on('error', reject);
    doc.pipe(out);
    doc.fontSize(24).text('Page 1', 20, 40);
    doc.end();
  });
}

describe('Mission 132 — GDrive Index Store, Library Scan Cache & Reader Sessions/Extraction Hardening', () => {
  let tmpDirs = [];

  function makeTmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    cbzSessionService.closeAllSessions();
    pdfSessionService.closeAllSessions();
    jest.restoreAllMocks();
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tmpDirs = [];
  });

  test('gdriveIndexStore rejects symlinked parent dirs in load() and save() without writing outside target', () => {
    const root = makeTmpDir('m132-idx-');
    const outsideDir = path.join(root, 'outside');
    const outsideSub = path.join(outsideDir, 'nested');
    const symParent = path.join(root, 'sym-parent');
    fs.mkdirSync(outsideSub, { recursive: true });
    fs.writeFileSync(
      path.join(outsideSub, 'index.json.gz'),
      zlib.gzipSync(Buffer.from(JSON.stringify({ schema: 1, updates: [{ id: 'leaked' }] }), 'utf8')),
    );
    fs.symlinkSync(outsideDir, symParent);

    const storeThroughSymlink = createIndexStore({ dir: path.join(symParent, 'nested') });
    const loaded = storeThroughSymlink.load();
    expect(loaded.updates).toEqual([]);

    const newChildThroughSymlink = createIndexStore({ dir: path.join(symParent, 'brandnew') });
    expect(() => newChildThroughSymlink.save({ updates: [{ id: 'should-fail' }] })).toThrow(/symlink|directory/i);
    expect(fs.existsSync(path.join(outsideDir, 'brandnew'))).toBe(false);
  });

  test('libraryScanCache refuses symlinked parent directories in loadFromDisk() and flushNow()', () => {
    const root = makeTmpDir('m132-cache-');
    const outsideDir = path.join(root, 'outside');
    const outsideSub = path.join(outsideDir, 'sub');
    const symParent = path.join(root, 'sym-parent');
    fs.mkdirSync(outsideSub, { recursive: true });
    fs.writeFileSync(
      path.join(outsideSub, 'scan.json'),
      JSON.stringify({ [path.join(root, 'manga')]: { dirMtimeMs: 1, dbMtimeMs: 2, item: { title: 'leaked' } } }),
      'utf8',
    );
    fs.symlinkSync(outsideDir, symParent);

    const cacheRead = new LibraryScanCache({ filePath: path.join(symParent, 'sub', 'scan.json') });
    expect(cacheRead.get(path.join(root, 'manga'), 1, 2)).toBeNull();

    const cacheWrite = new LibraryScanCache({ filePath: path.join(symParent, 'newdir', 'scan.json') });
    cacheWrite.set(path.join(root, 'manga'), 3, 4, { title: 'blocked' });
    cacheWrite.flushNow();
    expect(fs.existsSync(path.join(outsideDir, 'newdir'))).toBe(false);
  });

  test('cbzSessionService rejects symlinked ancestor dirs in openSession/materializeChapter and uses wx+0600 temp files', async () => {
    const root = makeTmpDir('m132-cbz-');
    const realDir = path.join(root, 'real');
    const symDir = path.join(root, 'sym');
    const outsideOut = path.join(root, 'outside-out');
    const symOutParent = path.join(root, 'sym-out-parent');
    fs.mkdirSync(realDir, { recursive: true });
    fs.mkdirSync(outsideOut, { recursive: true });
    fs.symlinkSync(realDir, symDir);
    fs.symlinkSync(outsideOut, symOutParent);

    const cbzPath = path.join(realDir, 'book.cbz');
    await createZip(cbzPath, { 'Ch 01/001.png': PNG_1X1 });

    const viaSymParent = await cbzSessionService.openSession(path.join(symDir, 'book.cbz'));
    expect(viaSymParent.ok).toBe(false);

    const opened = await cbzSessionService.openSession(cbzPath);
    expect(opened.ok).toBe(true);

    const matSym = await cbzSessionService.materializeChapter(
      opened.sessionId,
      opened.chapters[0].folderBasename,
      path.join(symOutParent, 'nested'),
    );
    expect(matSym.ok).toBe(false);
    expect(fs.existsSync(path.join(outsideOut, 'nested'))).toBe(false);

    const writeSpy = jest.spyOn(fs.promises, 'writeFile');
    const okOut = path.join(root, 'safe-out');
    const matOk = await cbzSessionService.materializeChapter(
      opened.sessionId,
      opened.chapters[0].folderBasename,
      okOut,
    );
    expect(matOk.ok).toBe(true);
    expect(writeSpy).toHaveBeenCalledWith(
      expect.stringMatching(/\.part-/),
      expect.any(Buffer),
      expect.objectContaining({ flag: 'wx', mode: 0o600 }),
    );
  });

  test('pdfSessionService rejects symlinked ancestor dirs in openSession/materializeChapter and uses wx+0600 temp files', async () => {
    const root = makeTmpDir('m132-pdf-');
    const realDir = path.join(root, 'real');
    const symDir = path.join(root, 'sym');
    const outsideOut = path.join(root, 'outside-out');
    const symOutParent = path.join(root, 'sym-out-parent');
    fs.mkdirSync(realDir, { recursive: true });
    fs.mkdirSync(outsideOut, { recursive: true });
    fs.symlinkSync(realDir, symDir);
    fs.symlinkSync(outsideOut, symOutParent);

    const pdfPath = path.join(realDir, 'book.pdf');
    await createPdf(pdfPath);

    const viaSymParent = await pdfSessionService.openSession(path.join(symDir, 'book.pdf'));
    expect(viaSymParent.ok).toBe(false);

    if (VM_MODULES_ENABLED) {
      const opened = await pdfSessionService.openSession(pdfPath);
      expect(opened.ok).toBe(true);

      const matSym = await pdfSessionService.materializeChapter(
        opened.sessionId,
        pdfSessionService.PDF_PAGES_FOLDER,
        path.join(symOutParent, 'nested'),
      );
      expect(matSym.ok).toBe(false);
      expect(fs.existsSync(path.join(outsideOut, 'nested'))).toBe(false);

      const writeSpy = jest.spyOn(fs.promises, 'writeFile');
      const okOut = path.join(root, 'safe-out');
      const matOk = await pdfSessionService.materializeChapter(
        opened.sessionId,
        pdfSessionService.PDF_PAGES_FOLDER,
        okOut,
      );
      expect(matOk.ok).toBe(true);
      expect(writeSpy).toHaveBeenCalledWith(
        expect.stringMatching(/\.part-/),
        expect.any(Buffer),
        expect.objectContaining({ flag: 'wx', mode: 0o600 }),
      );
    }
  });

  test('extractCbzWithEncoding rejects symlinked parent dirs for zipPath and destDir and writes with wx+0600 staging', async () => {
    const root = makeTmpDir('m132-ext-');
    const realZipDir = path.join(root, 'zips');
    const symZipDir = path.join(root, 'sym-zips');
    const outsideDest = path.join(root, 'outside-dest');
    const symDestParent = path.join(root, 'sym-dest-parent');
    fs.mkdirSync(realZipDir, { recursive: true });
    fs.mkdirSync(outsideDest, { recursive: true });
    fs.symlinkSync(realZipDir, symZipDir);
    fs.symlinkSync(outsideDest, symDestParent);

    const cbzPath = path.join(realZipDir, 'pack.cbz');
    await createZip(cbzPath, { 'Ch01/001.png': PNG_1X1 });

    await expect(
      extractCbzWithEncoding(path.join(symZipDir, 'pack.cbz'), path.join(root, 'out-a')),
    ).rejects.toThrow(/symlink/i);

    await expect(
      extractCbzWithEncoding(cbzPath, path.join(symDestParent, 'nested')),
    ).rejects.toThrow(/symlink/i);
    expect(fs.existsSync(path.join(outsideDest, 'nested'))).toBe(false);

    const streamSpy = jest.spyOn(fs, 'createWriteStream');
    const safeOut = path.join(root, 'safe-out');
    await extractCbzWithEncoding(cbzPath, safeOut);
    expect(fs.existsSync(path.join(safeOut, 'Ch01', '001.png'))).toBe(true);
    expect(streamSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ flags: 'wx', mode: 0o600 }),
    );
  });
});
