'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const archiver = require('archiver');
const { loadEpubFromFilePath } = require('../../reader/loaders/loadEpubForOfflineRead');
const { loadPdfFromFilePath } = require('../../reader/loaders/loadPdfForOfflineRead');
const { loadTextPdfFromFilePath, readPdfPage } = require('../../reader/loaders/loadTextPdf');

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108020000009001'
    + '2e00000000c4944415478016360f8cfc00000000200016e0221800000000049454e44ae426082',
  'hex'
);

function buildRawEpub(epubPath, filesMap) {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(epubPath);
    const archive = archiver('zip', { zlib: { level: 0 } });
    archive.on('error', reject);
    output.on('close', resolve);
    archive.pipe(output);
    archive.append(
      '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
      { name: 'META-INF/container.xml' }
    );
    for (const [entryName, content] of Object.entries(filesMap)) {
      archive.append(content, { name: entryName });
    }
    archive.finalize();
  });
}

describe('loadEpubForOfflineRead security hardening', () => {
  let tempRoot;
  let hostSecret;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'epub-sec-loader-'));
    hostSecret = path.join(tempRoot, 'secret-host.jpg');
    fs.writeFileSync(hostSecret, TINY_PNG);
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('blocks OPF manifest href traversal escaping extractDir', async () => {
    const extractBase = path.join(tempRoot, 'work');
    fs.mkdirSync(extractBase, { recursive: true });
    const epubPath = path.join(extractBase, 'evil-manifest.epub');

    const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0">
  <metadata/>
  <manifest>
    <item id="p1" href="../../../../secret-host.jpg" media-type="image/jpeg"/>
  </manifest>
  <spine><itemref idref="p1"/></spine>
</package>`;
    await buildRawEpub(epubPath, { 'OEBPS/content.opf': opf });

    const res = await loadEpubFromFilePath(epubPath, { tempRoot: extractBase });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/No images found|OPF manifest is empty/i);
  });

  it('blocks XHTML <img src> traversal and absolute path exfiltration', async () => {
    const extractBase = path.join(tempRoot, 'work');
    fs.mkdirSync(extractBase, { recursive: true });
    const epubPath = path.join(extractBase, 'evil-img.epub');

    const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0">
  <metadata/>
  <manifest>
    <item id="x1" href="page1.xhtml" media-type="application/xhtml+xml"/>
    <item id="x2" href="page2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="x1"/><itemref idref="x2"/></spine>
</package>`;
    await buildRawEpub(epubPath, {
      'OEBPS/content.opf': opf,
      'OEBPS/page1.xhtml': '<html><body><img src="../../../../secret-host.jpg"/></body></html>',
      'OEBPS/page2.xhtml': '<html><body><img src="/etc/passwd"/></body></html>',
    });

    const res = await loadEpubFromFilePath(epubPath, { tempRoot: extractBase });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/No images found|OPF manifest is empty/i);
  });

  it('returns empty-path error without resolving cwd', async () => {
    for (const bad of ['', '   ', null, undefined]) {
      const res = await loadEpubFromFilePath(bad, { tempRoot });
      expect(res.ok).toBe(false);
      expect(res.error).toBe('EPUB path is empty.');
    }
  });
});

describe('loadPdfForOfflineRead & loadTextPdf hardening', () => {
  let tempRoot;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-sec-loader-'));
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('returns empty-path error for loadPdfFromFilePath', async () => {
    for (const bad of ['', '   ', null, undefined]) {
      const res = await loadPdfFromFilePath(bad, { tempRoot });
      expect(res.ok).toBe(false);
      expect(res.error).toBe('Đường dẫn PDF trống.');
    }
  });

  it('returns clean empty error and rejects invalid pageIndex in loadTextPdf', async () => {
    for (const bad of ['', '   ', null, undefined]) {
      const metaRes = await loadTextPdfFromFilePath(bad);
      expect(metaRes.ok).toBe(false);
      expect(metaRes.error).toMatch(/empty/i);

      const pageRes = await readPdfPage(bad, 0);
      expect(pageRes.ok).toBe(false);
      expect(pageRes.error).toMatch(/empty/i);
    }

    const dummyPdf = path.join(tempRoot, 'sample.pdf');
    fs.writeFileSync(dummyPdf, '%PDF-1.4\n');
    for (const badIndex of [NaN, -1, 1.5, 'abc', null, undefined]) {
      const res = await readPdfPage(dummyPdf, badIndex);
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/out of range/i);
    }
  });
});
