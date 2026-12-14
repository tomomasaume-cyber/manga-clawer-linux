'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');
const sharp = require('sharp');
const archiver = require('archiver');

const { loadZipFromFilePath } = require('../../reader/loaders/loadZipForOfflineRead');
const { loadMobiFromFilePath } = require('../../reader/loaders/loadMobiForOfflineRead');
const {
  loadOfflineMangaFromDisk,
  loadOfflineMangaFromAbsolutePath,
  loadOfflineMangaAtResolvedDir,
  completedPagesMatchDisk,
} = require('../../reader/loaders/loadOfflineMangaFromDisk');
const {
  loadTextEpubFromFilePath,
  readSpineItem,
} = require('../../reader/loaders/loadTextEpub');
const {
  loadTextPdfFromFilePath,
  readPdfPage,
} = require('../../reader/loaders/loadTextPdf');

async function createZipFile(filePath, entries) {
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

describe('Mission 92 — Remaining Offline Reader Loaders Hardening', () => {
  let validPngBuf;
  let tmpDirs = [];

  function makeTmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  beforeAll(async () => {
    validPngBuf = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 20, g: 70, b: 110 } },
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

  describe('loadZipForOfflineRead hardening', () => {
    test('rejects control chars before trim and symlink zipPath or tempRoot without creating temp dirs', async () => {
      const root = makeTmpDir('m92-zip-');
      const realZip = path.join(root, 'manga.zip');
      const symZip = path.join(root, 'sym-manga.zip');
      const tempRoot = path.join(root, 'tmp');
      const symTempRoot = path.join(root, 'sym-tmp');

      fs.mkdirSync(tempRoot, { recursive: true });
      await createZipFile(realZip, { '001.png': validPngBuf });
      fs.symlinkSync(realZip, symZip);
      fs.symlinkSync(tempRoot, symTempRoot);

      const mkdirSpy = jest.spyOn(fs.promises, 'mkdir');
      expect((await loadZipFromFilePath(`${realZip}\n`, { tempRoot })).ok).toBe(false);
      expect((await loadZipFromFilePath(realZip, { tempRoot: `${tempRoot}\r` })).ok).toBe(false);
      expect((await loadZipFromFilePath(symZip, { tempRoot })).ok).toBe(false);
      expect((await loadZipFromFilePath(realZip, { tempRoot: symTempRoot })).ok).toBe(false);
      expect(mkdirSpy).not.toHaveBeenCalled();
      expect(fs.readdirSync(tempRoot)).toEqual([]);
    });
  });

  describe('loadMobiForOfflineRead hardening', () => {
    test('rejects control chars before trim and symlink mobiPath or tempRoot before mkdir/execFile', async () => {
      const root = makeTmpDir('m92-mobi-');
      const realMobi = path.join(root, 'book.mobi');
      const symMobi = path.join(root, 'sym-book.mobi');
      const tempRoot = path.join(root, 'tmp');
      const symTempRoot = path.join(root, 'sym-tmp');

      fs.mkdirSync(tempRoot, { recursive: true });
      fs.writeFileSync(realMobi, 'BOOKMOBI', 'utf8');
      fs.symlinkSync(realMobi, symMobi);
      fs.symlinkSync(tempRoot, symTempRoot);

      const mkdirSpy = jest.spyOn(fs.promises, 'mkdir');
      const execSpy = jest.spyOn(childProcess, 'execFile');

      expect((await loadMobiFromFilePath(`${realMobi}\n`, { tempRoot })).ok).toBe(false);
      expect((await loadMobiFromFilePath(realMobi, { tempRoot: `${tempRoot}\r` })).ok).toBe(false);
      expect((await loadMobiFromFilePath(symMobi, { tempRoot })).ok).toBe(false);
      expect((await loadMobiFromFilePath(realMobi, { tempRoot: symTempRoot })).ok).toBe(false);
      expect(mkdirSpy).not.toHaveBeenCalled();
      expect(execSpy).not.toHaveBeenCalled();
    });
  });

  describe('loadOfflineMangaFromDisk hardening', () => {
    test('rejects control chars, symlink mangaDir, symlink page files, and symlink/oversized download_db.json', () => {
      const root = makeTmpDir('m92-disk-');
      const realManga = path.join(root, 'MangaOne');
      const symManga = path.join(root, 'SymManga');
      const chDir = path.join(realManga, 'Ch 1');
      const outside = makeTmpDir('m92-disk-outside-');
      const outsideImg = path.join(outside, 'secret.png');
      const outsideDb = path.join(outside, 'secret_db.json');

      fs.mkdirSync(chDir, { recursive: true });
      fs.writeFileSync(path.join(chDir, '001.png'), validPngBuf);
      fs.writeFileSync(outsideImg, validPngBuf);
      fs.writeFileSync(
        outsideDb,
        JSON.stringify({
          mangaTitle: 'SymlinkedTitle',
          chapters: {
            'Ch 1': {
              status: 'completed',
              expectedFileCount: 1,
              pages: [{ index: 0, status: 'completed', fileName: '001.png' }],
            },
          },
        }),
        'utf8'
      );
      fs.symlinkSync(realManga, symManga);

      expect(loadOfflineMangaFromAbsolutePath(`${realManga}\n`).ok).toBe(false);
      expect(loadOfflineMangaFromDisk(`${root}\r`, 'MangaOne').ok).toBe(false);
      expect(loadOfflineMangaFromDisk(root, 'MangaOne\n').ok).toBe(false);
      expect(loadOfflineMangaFromAbsolutePath(symManga).ok).toBe(false);

      // completedPagesMatchDisk must refuse symlinked image files
      fs.symlinkSync(outsideImg, path.join(chDir, '002.png'));
      expect(
        completedPagesMatchDisk(chDir, {
          pages: [{ index: 1, status: 'completed', fileName: '002.png' }],
        })
      ).toBe(false);
      fs.unlinkSync(path.join(chDir, '002.png'));

      // Symlinked download_db.json must be ignored (not loaded as SymlinkedTitle)
      const dbPath = path.join(realManga, 'download_db.json');
      fs.symlinkSync(outsideDb, dbPath);
      const symDbRes = loadOfflineMangaAtResolvedDir(realManga, 'FallbackTitle');
      expect(symDbRes.ok).toBe(true);
      expect(symDbRes.manga.title).toBe('FallbackTitle');
      fs.unlinkSync(dbPath);

      // Oversized download_db.json (> 20 MiB sparse) must not be read into memory
      fs.writeFileSync(dbPath, '{}', 'utf8');
      fs.truncateSync(dbPath, 21 * 1024 * 1024);
      const readSpy = jest.spyOn(fs, 'readFileSync');
      const bigDbRes = loadOfflineMangaAtResolvedDir(realManga, 'FallbackTitle');
      expect(bigDbRes.ok).toBe(true);
      expect(readSpy).not.toHaveBeenCalledWith(dbPath, 'utf8');
    });
  });

  describe('loadTextEpub hardening', () => {
    test('rejects control chars, symlink archive/tempRoot, and symlink/control-char readSpineItem inputs', async () => {
      const root = makeTmpDir('m92-textepub-');
      const realEpub = path.join(root, 'novel.epub');
      const symEpub = path.join(root, 'sym-novel.epub');
      const tempRoot = path.join(root, 'tmp');
      const symTempRoot = path.join(root, 'sym-tmp');
      const extractDir = path.join(root, 'extract');
      const symExtractDir = path.join(root, 'sym-extract');

      fs.mkdirSync(tempRoot, { recursive: true });
      fs.mkdirSync(path.join(extractDir, 'OEBPS'), { recursive: true });
      fs.writeFileSync(path.join(extractDir, 'OEBPS', 'ch1.xhtml'), '<html><body>Hi</body></html>', 'utf8');
      await createZipFile(realEpub, {
        'META-INF/container.xml': '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
        'OEBPS/content.opf': '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0"><metadata/><manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>',
        'OEBPS/ch1.xhtml': '<html><body>Hi</body></html>',
      });
      fs.symlinkSync(realEpub, symEpub);
      fs.symlinkSync(tempRoot, symTempRoot);
      fs.symlinkSync(extractDir, symExtractDir);

      const mkdirSpy = jest.spyOn(fs.promises, 'mkdir');
      expect((await loadTextEpubFromFilePath(`${realEpub}\n`, { tempRoot })).ok).toBe(false);
      expect((await loadTextEpubFromFilePath(realEpub, { tempRoot: `${tempRoot}\r` })).ok).toBe(false);
      expect((await loadTextEpubFromFilePath(symEpub, { tempRoot })).ok).toBe(false);
      expect((await loadTextEpubFromFilePath(realEpub, { tempRoot: symTempRoot })).ok).toBe(false);
      expect(mkdirSpy).not.toHaveBeenCalled();

      expect((await readSpineItem(`${extractDir}\n`, 'OEBPS/ch1.xhtml')).ok).toBe(false);
      expect((await readSpineItem(extractDir, 'OEBPS/ch1.xhtml\n')).ok).toBe(false);
      expect((await readSpineItem(symExtractDir, 'OEBPS/ch1.xhtml')).ok).toBe(false);
    });
  });

  describe('loadTextPdf hardening', () => {
    test('rejects control chars before trim and symlink pdf paths immediately', async () => {
      const root = makeTmpDir('m92-textpdf-');
      const realPdf = path.join(root, 'novel.pdf');
      const symPdf = path.join(root, 'sym-novel.pdf');

      fs.writeFileSync(realPdf, '%PDF-1.4\n', 'utf8');
      fs.symlinkSync(realPdf, symPdf);

      const metaCtrl = await loadTextPdfFromFilePath(`${realPdf}\n`);
      expect(metaCtrl.ok).toBe(false);
      expect(metaCtrl.error).toBe('PDF path is empty.');

      const pageCtrl = await readPdfPage(`${realPdf}\r`, 0);
      expect(pageCtrl.ok).toBe(false);
      expect(pageCtrl.error).toBe('PDF path is empty.');

      const metaSym = await loadTextPdfFromFilePath(symPdf);
      expect(metaSym.ok).toBe(false);
      expect(metaSym.error).toMatch(/symlink/i);

      const pageSym = await readPdfPage(symPdf, 0);
      expect(pageSym.ok).toBe(false);
      expect(pageSym.error).toMatch(/symlink/i);
    });
  });
});
