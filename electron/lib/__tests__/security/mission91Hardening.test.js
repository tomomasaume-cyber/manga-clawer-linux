'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const archiver = require('archiver');

const {
  extractCbzWithEncoding,
  resolveSafeArchiveEntryPath,
} = require('../../reader/extractCbzWithEncoding');
const {
  loadCbzFromFilePath,
  loadCbzFromFilePathStreaming,
} = require('../../reader/loaders/loadCbzForOfflineRead');
const { loadEpubFromFilePath } = require('../../reader/loaders/loadEpubForOfflineRead');
const {
  loadPdfFromFilePath,
  loadPdfFromFilePathStreaming,
} = require('../../reader/loaders/loadPdfForOfflineRead');
const {
  loadRarFromFilePath,
  assertSafeRarEntryName,
} = require('../../reader/loaders/loadRarForOfflineRead');

async function createArchiveFile(filePath, entries) {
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

describe('Mission 91 — Archive Extraction & Offline Reader Loaders Hardening', () => {
  let validPngBuf;
  let tmpDirs = [];

  function makeTmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  beforeAll(async () => {
    validPngBuf = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 25, g: 55, b: 85 } },
    })
      .png()
      .toBuffer();
  });

  afterEach(() => {
    jest.dontMock('node-unrar-js');
    jest.restoreAllMocks();
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tmpDirs = [];
  });

  describe('extractCbzWithEncoding hardening', () => {
    test('rejects control chars in entry names, zipPath, destDir, and refuses symlink/directory inputs or symlink destDir', async () => {
      const root = makeTmpDir('m91-cbzext-');
      const realZip = path.join(root, 'book.cbz');
      const symZip = path.join(root, 'sym-book.cbz');
      const dirAsZip = path.join(root, 'dir-as.cbz');
      const realDest = path.join(root, 'dest');
      const symDest = path.join(root, 'sym-dest');

      fs.mkdirSync(dirAsZip, { recursive: true });
      fs.mkdirSync(realDest, { recursive: true });
      await createArchiveFile(realZip, { 'Ch01/01.png': validPngBuf });
      fs.symlinkSync(realZip, symZip);
      fs.symlinkSync(realDest, symDest);

      expect(() => resolveSafeArchiveEntryPath(realDest, 'a\nb.png')).toThrow();
      expect(() => resolveSafeArchiveEntryPath(realDest, 'a\rb.png')).toThrow();
      expect(() => resolveSafeArchiveEntryPath(realDest, 'a\x1fb.png')).toThrow();

      await expect(extractCbzWithEncoding(`${realZip}\n`, realDest)).rejects.toThrow();
      await expect(extractCbzWithEncoding(realZip, `${realDest}\r`)).rejects.toThrow();
      await expect(extractCbzWithEncoding(symZip, path.join(root, 'o1'))).rejects.toThrow();
      await expect(extractCbzWithEncoding(dirAsZip, path.join(root, 'o2'))).rejects.toThrow();
      await expect(extractCbzWithEncoding(realZip, symDest)).rejects.toThrow();
    });
  });

  describe('loadCbzForOfflineRead hardening', () => {
    test('rejects control chars before trim and symlink cbzPath or tempRoot', async () => {
      const root = makeTmpDir('m91-cbzload-');
      const realCbz = path.join(root, 'manga.cbz');
      const symCbz = path.join(root, 'sym-manga.cbz');
      const tempRoot = path.join(root, 'tmp');
      const symTempRoot = path.join(root, 'sym-tmp');

      fs.mkdirSync(tempRoot, { recursive: true });
      await createArchiveFile(realCbz, { '001.png': validPngBuf });
      fs.symlinkSync(realCbz, symCbz);
      fs.symlinkSync(tempRoot, symTempRoot);

      expect((await loadCbzFromFilePath(`${realCbz}\n`, { tempRoot })).ok).toBe(false);
      expect((await loadCbzFromFilePath(realCbz, { tempRoot: `${tempRoot}\r` })).ok).toBe(false);
      expect((await loadCbzFromFilePath(symCbz, { tempRoot })).ok).toBe(false);
      expect((await loadCbzFromFilePath(realCbz, { tempRoot: symTempRoot })).ok).toBe(false);
      expect(fs.readdirSync(tempRoot)).toEqual([]);

      expect((await loadCbzFromFilePathStreaming(`${realCbz}\n`)).ok).toBe(false);
      expect((await loadCbzFromFilePathStreaming(symCbz)).ok).toBe(false);
    });
  });

  describe('loadEpubForOfflineRead hardening', () => {
    test('rejects control chars, symlink epubPath/tempRoot, and encoded control-char OPF resource refs', async () => {
      const root = makeTmpDir('m91-epubload-');
      const realEpub = path.join(root, 'book.epub');
      const symEpub = path.join(root, 'sym-book.epub');
      const ctrlRefEpub = path.join(root, 'ctrl-ref.epub');
      const tempRoot = path.join(root, 'tmp');
      const symTempRoot = path.join(root, 'sym-tmp');

      fs.mkdirSync(tempRoot, { recursive: true });
      const okOpf = '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0"><metadata/><manifest><item id="i1" href="img.png" media-type="image/png"/></manifest><spine><itemref idref="i1"/></spine></package>';
      await createArchiveFile(realEpub, {
        'META-INF/container.xml': '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
        'OEBPS/content.opf': okOpf,
        'OEBPS/img.png': validPngBuf,
      });

      const ctrlOpf = '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0"><metadata/><manifest><item id="i1" href="images/01%0a.png" media-type="image/png"/></manifest><spine><itemref idref="i1"/></spine></package>';
      await createArchiveFile(ctrlRefEpub, {
        'META-INF/container.xml': '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
        'OEBPS/content.opf': ctrlOpf,
        'OEBPS/images/01\n.png': validPngBuf,
      });

      fs.symlinkSync(realEpub, symEpub);
      fs.symlinkSync(tempRoot, symTempRoot);

      expect((await loadEpubFromFilePath(`${realEpub}\n`, { tempRoot })).ok).toBe(false);
      expect((await loadEpubFromFilePath(realEpub, { tempRoot: `${tempRoot}\n` })).ok).toBe(false);
      expect((await loadEpubFromFilePath(symEpub, { tempRoot })).ok).toBe(false);
      expect((await loadEpubFromFilePath(realEpub, { tempRoot: symTempRoot })).ok).toBe(false);
      expect((await loadEpubFromFilePath(ctrlRefEpub, { tempRoot })).ok).toBe(false);
      expect(fs.readdirSync(tempRoot)).toEqual([]);
    });
  });

  describe('loadPdfForOfflineRead hardening', () => {
    test('rejects control chars before trim and symlink pdfPath or tempRoot', async () => {
      const root = makeTmpDir('m91-pdfload-');
      const realPdf = path.join(root, 'book.pdf');
      const symPdf = path.join(root, 'sym-book.pdf');
      const tempRoot = path.join(root, 'tmp');
      const symTempRoot = path.join(root, 'sym-tmp');

      fs.mkdirSync(tempRoot, { recursive: true });
      fs.writeFileSync(realPdf, '%PDF-1.4\n', 'utf8');
      fs.symlinkSync(realPdf, symPdf);
      fs.symlinkSync(tempRoot, symTempRoot);

      const mkdirSpy = jest.spyOn(fs.promises, 'mkdir');
      expect((await loadPdfFromFilePath(`${realPdf}\n`, { tempRoot })).ok).toBe(false);
      expect((await loadPdfFromFilePath(realPdf, { tempRoot: `${tempRoot}\r` })).ok).toBe(false);
      expect((await loadPdfFromFilePath(symPdf, { tempRoot })).ok).toBe(false);
      expect((await loadPdfFromFilePath(realPdf, { tempRoot: symTempRoot })).ok).toBe(false);
      expect(mkdirSpy).not.toHaveBeenCalled();
      expect(fs.readdirSync(tempRoot)).toEqual([]);

      expect((await loadPdfFromFilePathStreaming(`${realPdf}\n`)).ok).toBe(false);
      expect((await loadPdfFromFilePathStreaming(symPdf)).ok).toBe(false);
    });
  });

  describe('loadRarForOfflineRead hardening', () => {
    test('rejects control chars, symlink rarPath/tempRoot, and symlink RAR headers before extraction', async () => {
      const root = makeTmpDir('m91-rarload-');
      const realRar = path.join(root, 'book.cbr');
      const symRar = path.join(root, 'sym-book.cbr');
      const tempRoot = path.join(root, 'tmp');
      const symTempRoot = path.join(root, 'sym-tmp');

      fs.mkdirSync(tempRoot, { recursive: true });
      fs.writeFileSync(realRar, 'Rar!', 'utf8');
      fs.symlinkSync(realRar, symRar);
      fs.symlinkSync(tempRoot, symTempRoot);

      expect(() => assertSafeRarEntryName(`${tempRoot}\n`, '01.jpg')).toThrow();
      expect(() => assertSafeRarEntryName(tempRoot, '01\n.jpg')).toThrow();
      expect(() => assertSafeRarEntryName(tempRoot, '01\x1f.jpg')).toThrow();

      expect((await loadRarFromFilePath(`${realRar}\n`, { tempRoot })).ok).toBe(false);
      expect((await loadRarFromFilePath(realRar, { tempRoot: `${tempRoot}\r` })).ok).toBe(false);
      expect((await loadRarFromFilePath(symRar, { tempRoot })).ok).toBe(false);
      expect((await loadRarFromFilePath(realRar, { tempRoot: symTempRoot })).ok).toBe(false);

      const extractSpy = jest.fn();
      jest.resetModules();
      jest.doMock('node-unrar-js', () => ({
        createExtractorFromFile: jest.fn(async () => ({
          getFileList: () => ({
            fileHeaders: [
              {
                name: 'escape-link',
                flags: { encrypted: false, symlink: true },
                fileAttributes: 0o120777 << 16,
                unpSize: 16,
              },
            ],
          }),
          extract: extractSpy,
        })),
      }));
      const { loadRarFromFilePath: mockedLoadRar } = require('../../reader/loaders/loadRarForOfflineRead');
      const symEntryRes = await mockedLoadRar(realRar, { tempRoot });
      expect(symEntryRes.ok).toBe(false);
      expect(extractSpy).not.toHaveBeenCalled();
      expect(fs.readdirSync(tempRoot)).toEqual([]);
      jest.dontMock('node-unrar-js');
      jest.resetModules();
    });
  });
});
