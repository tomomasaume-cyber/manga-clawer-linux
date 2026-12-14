'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const archiver = require('archiver');
const PDFDocument = require('pdfkit');

const { loadCbzFromFilePath, loadCbzFromFilePathStreaming } = require('../../reader/loaders/loadCbzForOfflineRead');
const { loadZipFromFilePath } = require('../../reader/loaders/loadZipForOfflineRead');
const { loadRarFromFilePath } = require('../../reader/loaders/loadRarForOfflineRead');
const { loadEpubFromFilePath } = require('../../reader/loaders/loadEpubForOfflineRead');
const { loadPdfFromFilePath, loadPdfFromFilePathStreaming } = require('../../reader/loaders/loadPdfForOfflineRead');

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489000000' +
    '0d49444154789c63f8cfc0f01f0001050102b39b8b3a0000000049454e44ae426082',
  'hex',
);

async function createZip(filePath, entries) {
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

async function createPdf(filePath) {
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(filePath);
    const doc = new PDFDocument({ size: [200, 200], margin: 0 });
    out.on('finish', resolve);
    out.on('error', reject);
    doc.pipe(out);
    doc.fontSize(20).text('Page 1', 20, 40);
    doc.end();
  });
}

function createSampleEpubEntries() {
  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0">
  <metadata/>
  <manifest>
    <item id="p1" href="p1.xhtml" media-type="application/xhtml+xml"/>
    <item id="img1" href="001.png" media-type="image/png"/>
  </manifest>
  <spine><itemref idref="p1"/></spine>
</package>`;
  const xhtml = `<html><body><img src="001.png"/></body></html>`;
  return {
    'META-INF/container.xml':
      '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    'OEBPS/content.opf': opf,
    'OEBPS/p1.xhtml': xhtml,
    'OEBPS/001.png': PNG_1X1,
  };
}

describe('Mission 133 — Offline Archive & Document Loaders Hardening', () => {
  let tmpDirs = [];

  function makeTmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    jest.restoreAllMocks();
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tmpDirs = [];
  });

  test('loadCbzForOfflineRead rejects symlinked parent dirs on cbzPath and tempRoot before mkdir', async () => {
    const root = makeTmpDir('m133-cbz-');
    const realArchives = path.join(root, 'archives');
    const symArchives = path.join(root, 'sym-archives');
    const outsideTemp = path.join(root, 'outside-temp');
    const symTempParent = path.join(root, 'sym-temp');
    const safeTemp = path.join(root, 'safe-temp');
    fs.mkdirSync(realArchives, { recursive: true });
    fs.mkdirSync(outsideTemp, { recursive: true });
    fs.mkdirSync(safeTemp, { recursive: true });
    fs.symlinkSync(realArchives, symArchives);
    fs.symlinkSync(outsideTemp, symTempParent);

    const cbzPath = path.join(realArchives, 'manga.cbz');
    await createZip(cbzPath, { '001.png': PNG_1X1 });

    expect((await loadCbzFromFilePath(path.join(symArchives, 'manga.cbz'), { tempRoot: safeTemp })).ok).toBe(false);
    expect((await loadCbzFromFilePathStreaming(path.join(symArchives, 'manga.cbz'))).ok).toBe(false);
    expect((await loadCbzFromFilePath(cbzPath, { tempRoot: path.join(symTempParent, 'nested') })).ok).toBe(false);
    expect(fs.existsSync(path.join(outsideTemp, 'nested'))).toBe(false);
  });

  test('loadZipForOfflineRead rejects symlinked parent dirs on zipPath and tempRoot before mkdir', async () => {
    const root = makeTmpDir('m133-zip-');
    const realArchives = path.join(root, 'archives');
    const symArchives = path.join(root, 'sym-archives');
    const outsideTemp = path.join(root, 'outside-temp');
    const symTempParent = path.join(root, 'sym-temp');
    const safeTemp = path.join(root, 'safe-temp');
    fs.mkdirSync(realArchives, { recursive: true });
    fs.mkdirSync(outsideTemp, { recursive: true });
    fs.mkdirSync(safeTemp, { recursive: true });
    fs.symlinkSync(realArchives, symArchives);
    fs.symlinkSync(outsideTemp, symTempParent);

    const zipPath = path.join(realArchives, 'manga.zip');
    await createZip(zipPath, { '001.png': PNG_1X1 });

    expect((await loadZipFromFilePath(path.join(symArchives, 'manga.zip'), { tempRoot: safeTemp })).ok).toBe(false);
    expect((await loadZipFromFilePath(zipPath, { tempRoot: path.join(symTempParent, 'nested') })).ok).toBe(false);
    expect(fs.existsSync(path.join(outsideTemp, 'nested'))).toBe(false);
  });

  test('loadRarForOfflineRead rejects symlinked parent dirs on rarPath and tempRoot before mkdir', async () => {
    const root = makeTmpDir('m133-rar-');
    const realArchives = path.join(root, 'archives');
    const symArchives = path.join(root, 'sym-archives');
    const outsideTemp = path.join(root, 'outside-temp');
    const symTempParent = path.join(root, 'sym-temp');
    const safeTemp = path.join(root, 'safe-temp');
    fs.mkdirSync(realArchives, { recursive: true });
    fs.mkdirSync(outsideTemp, { recursive: true });
    fs.mkdirSync(safeTemp, { recursive: true });
    fs.symlinkSync(realArchives, symArchives);
    fs.symlinkSync(outsideTemp, symTempParent);

    const rarPath = path.join(realArchives, 'manga.cbr');
    fs.writeFileSync(rarPath, 'Rar!\x1a\x07\x00', 'utf8');

    const mkdirSpy = jest.spyOn(fs.promises, 'mkdir');
    expect((await loadRarFromFilePath(path.join(symArchives, 'manga.cbr'), { tempRoot: safeTemp })).ok).toBe(false);
    expect((await loadRarFromFilePath(rarPath, { tempRoot: path.join(symTempParent, 'nested') })).ok).toBe(false);
    expect(mkdirSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(outsideTemp, 'nested'))).toBe(false);
  });

  test('loadEpubForOfflineRead rejects symlinked parent dirs and uses COPYFILE_EXCL when staging images', async () => {
    const root = makeTmpDir('m133-epub-');
    const realArchives = path.join(root, 'archives');
    const symArchives = path.join(root, 'sym-archives');
    const outsideTemp = path.join(root, 'outside-temp');
    const symTempParent = path.join(root, 'sym-temp');
    const safeTemp = path.join(root, 'safe-temp');
    fs.mkdirSync(realArchives, { recursive: true });
    fs.mkdirSync(outsideTemp, { recursive: true });
    fs.mkdirSync(safeTemp, { recursive: true });
    fs.symlinkSync(realArchives, symArchives);
    fs.symlinkSync(outsideTemp, symTempParent);

    const epubPath = path.join(realArchives, 'book.epub');
    await createZip(epubPath, createSampleEpubEntries());

    expect((await loadEpubFromFilePath(path.join(symArchives, 'book.epub'), { tempRoot: safeTemp })).ok).toBe(false);
    expect((await loadEpubFromFilePath(epubPath, { tempRoot: path.join(symTempParent, 'nested') })).ok).toBe(false);
    expect(fs.existsSync(path.join(outsideTemp, 'nested'))).toBe(false);

    const copySpy = jest.spyOn(fs.promises, 'copyFile');
    const okRes = await loadEpubFromFilePath(epubPath, { tempRoot: safeTemp });
    expect(okRes.ok).toBe(true);
    expect(copySpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      fs.constants.COPYFILE_EXCL,
    );
  });

  test('loadPdfForOfflineRead rejects symlinked parent dirs on pdfPath and tempRoot before mkdir', async () => {
    const root = makeTmpDir('m133-pdf-');
    const realArchives = path.join(root, 'archives');
    const symArchives = path.join(root, 'sym-archives');
    const outsideTemp = path.join(root, 'outside-temp');
    const symTempParent = path.join(root, 'sym-temp');
    const safeTemp = path.join(root, 'safe-temp');
    fs.mkdirSync(realArchives, { recursive: true });
    fs.mkdirSync(outsideTemp, { recursive: true });
    fs.mkdirSync(safeTemp, { recursive: true });
    fs.symlinkSync(realArchives, symArchives);
    fs.symlinkSync(outsideTemp, symTempParent);

    const pdfPath = path.join(realArchives, 'book.pdf');
    await createPdf(pdfPath);

    const mkdirSpy = jest.spyOn(fs.promises, 'mkdir');
    expect((await loadPdfFromFilePath(path.join(symArchives, 'book.pdf'), { tempRoot: safeTemp })).ok).toBe(false);
    expect((await loadPdfFromFilePathStreaming(path.join(symArchives, 'book.pdf'))).ok).toBe(false);
    expect((await loadPdfFromFilePath(pdfPath, { tempRoot: path.join(symTempParent, 'nested') })).ok).toBe(false);
    expect(mkdirSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(outsideTemp, 'nested'))).toBe(false);
  });
});
