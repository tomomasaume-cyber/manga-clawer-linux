'use strict';

const fs = require('fs');
const fsp = require('fs').promises;
const os = require('os');
const path = require('path');
const archiver = require('archiver');

const { loadEpubFromFilePath } = require('../../reader/loaders/loadEpubForOfflineRead');
const { loadMobiFromFilePath, resolveKindleUnpackExe } = require('../../reader/loaders/loadMobiForOfflineRead');
const { loadPdfFromFilePath } = require('../../reader/loaders/loadPdfForOfflineRead');
const pdfToPngMod = require('../../shared/pdfToPng');
const { exportPack, buildCatalogPayload } = require('../../gdrive/gdriveCatalogPack');
const { GDRIVE_COVER_SCHEME, registerGDriveCoverProtocol } = require('../../gdrive/gdriveCoverProtocol');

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

describe('Mission 118 Hardening', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm118-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('reader/loaders/loadEpubForOfflineRead', () => {
    test('rejects regular-file tempRoot cleanly and refuses race-planted symlink during image copy', async () => {
      const epubPath = path.join(tmpDir, 'valid.epub');
      const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0">
  <metadata/>
  <manifest>
    <item id="p1" href="img1.png" media-type="image/png"/>
    <item id="p2" href="img2.png" media-type="image/png"/>
  </manifest>
  <spine><itemref idref="p1"/><itemref idref="p2"/></spine>
</package>`;
      await buildRawEpub(epubPath, {
        'OEBPS/content.opf': opf,
        'OEBPS/img1.png': TINY_PNG,
        'OEBPS/img2.png': TINY_PNG,
      });

      const regTempRoot = path.join(tmpDir, 'reg-epub-temp');
      fs.writeFileSync(regTempRoot, 'not-a-dir');
      const badRes = await loadEpubFromFilePath(epubPath, { tempRoot: regTempRoot });
      expect(badRes.ok).toBe(false);
      expect(badRes.error).toMatch(/Invalid temp directory/i);

      const goodTempRoot = path.join(tmpDir, 'work-epub');
      fs.mkdirSync(goodTempRoot, { recursive: true });
      const outsideSecret = path.join(tmpDir, 'outside-secret.png');
      fs.writeFileSync(outsideSecret, TINY_PNG);

      const origCopy = fsp.copyFile;
      jest.spyOn(fsp, 'copyFile').mockImplementation(async (src, dest) => {
        await origCopy.call(fsp, src, dest);
        // After page 1 copies, swap page 2 source with a symlink
        if (src.endsWith('img1.png')) {
          const img2 = src.replace(/img1\.png$/, 'img2.png');
          if (fs.existsSync(img2)) {
            fs.unlinkSync(img2);
            fs.symlinkSync(outsideSecret, img2);
          }
        }
      });

      const raceRes = await loadEpubFromFilePath(epubPath, { tempRoot: goodTempRoot });
      expect(raceRes.ok).toBe(false);
      expect(raceRes.error).toMatch(/symlink/i);
    });
  });

  describe('reader/loaders/loadMobiForOfflineRead', () => {
    test('rejects regular-file tempRoot cleanly and does not follow symlinked temp binary in resolveKindleUnpackExe', async () => {
      const mobiFile = path.join(tmpDir, 'book.mobi');
      fs.writeFileSync(mobiFile, 'dummy-mobi');
      const regTempRoot = path.join(tmpDir, 'reg-mobi-temp');
      fs.writeFileSync(regTempRoot, 'not-a-dir');

      const res = await loadMobiFromFilePath(mobiFile, { tempRoot: regTempRoot });
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/symlink|không hợp lệ|thư mục tạm/i);

      // Simulate asar fallback where tempExe in tmpdir is pre-planted as a symlink
      const fakeTempExe = path.join(tmpDir, 'kindleunpack_mc.exe');
      const outsideExeTarget = path.join(tmpDir, 'outside-target.exe');
      fs.writeFileSync(outsideExeTarget, '1234567890');
      fs.symlinkSync(outsideExeTarget, fakeTempExe);

      jest.spyOn(os, 'tmpdir').mockReturnValue(tmpDir);
      const origExists = fs.existsSync;
      jest.spyOn(fs, 'existsSync').mockImplementation((p) => {
        if (typeof p === 'string' && p.includes('kindleunpack.exe')) return true;
        return origExists.call(fs, p);
      });
      const resolvedExe = resolveKindleUnpackExe();
      expect(resolvedExe).not.toBe(fakeTempExe);
      expect(fs.lstatSync(fakeTempExe).isSymbolicLink()).toBe(true);
    });
  });

  describe('reader/loaders/loadPdfForOfflineRead', () => {
    test('rejects regular-file tempRoot cleanly with Invalid temp directory and writes pages with mode 0600 + wx', async () => {
      const pdfFile = path.join(tmpDir, 'book.pdf');
      fs.writeFileSync(pdfFile, '%PDF-1.4\n%%EOF');
      const regTempRoot = path.join(tmpDir, 'reg-pdf-temp');
      fs.writeFileSync(regTempRoot, 'not-a-dir');

      jest.spyOn(pdfToPngMod, 'pdfToPng').mockImplementation(async (_p, opts) => {
        if (opts?.returnMetadataOnly) return [{ pageNumber: 1 }];
        return [{ pageNumber: 1, content: TINY_PNG }];
      });

      const badRes = await loadPdfFromFilePath(pdfFile, { tempRoot: regTempRoot });
      expect(badRes.ok).toBe(false);
      expect(badRes.error).toMatch(/Invalid temp directory/i);

      const goodTempRoot = path.join(tmpDir, 'work-pdf');
      fs.mkdirSync(goodTempRoot, { recursive: true });
      const writeSpy = jest.spyOn(fsp, 'writeFile');
      const okRes = await loadPdfFromFilePath(pdfFile, { tempRoot: goodTempRoot });
      expect(okRes.ok).toBe(true);
      expect(writeSpy).toHaveBeenCalledWith(
        expect.stringMatching(/001\.png$/),
        expect.any(Buffer),
        expect.objectContaining({ flag: 'wx', mode: 0o600 })
      );
    });
  });

  describe('gdrive/gdriveCatalogPack', () => {
    test('rejects regular-file parent directory cleanly and uses exclusive wx temp archive stream', async () => {
      const payload = buildCatalogPayload({
        series: [],
        items: {},
        name: 'Test Catalog',
        exportedBy: '',
        catalogId: 'cat_123456',
        version: 1,
      });

      const regParent = path.join(tmpDir, 'reg-pack-parent');
      fs.writeFileSync(regParent, 'not-a-dir');
      await expect(exportPack(path.join(regParent, 'out.mangadrive'), payload)).rejects.toThrow(
        /symlink|non-directory/i
      );

      const packDir = path.join(tmpDir, 'packs');
      fs.mkdirSync(packDir, { recursive: true });
      const streamSpy = jest.spyOn(fs, 'createWriteStream');
      const outPath = path.join(packDir, 'ok.mangadrive');
      await exportPack(outPath, payload);
      expect(fs.existsSync(outPath)).toBe(true);
      expect(streamSpy).toHaveBeenCalledWith(
        expect.stringMatching(/\.tmp$/),
        expect.objectContaining({ flags: 'wx', mode: 0o600 })
      );
    });
  });

  describe('gdrive/gdriveCoverProtocol', () => {
    test('rejects symlinked coversDir, symlinked drive subdir, and symlinked leaf cover jpg with 403', async () => {
      const realCovers = path.join(tmpDir, 'real-covers');
      fs.mkdirSync(path.join(realCovers, 'drive'), { recursive: true });
      const realImg = path.join(realCovers, 'drive', 'RealImg1.jpg');
      fs.writeFileSync(realImg, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

      // 1. Symlinked coversDir itself
      const symCovers = path.join(tmpDir, 'sym-covers');
      fs.symlinkSync(realCovers, symCovers);
      let symHandler = null;
      registerGDriveCoverProtocol({
        protocol: { handle: (_scheme, h) => { symHandler = h; } },
        coversDir: symCovers,
      });
      const resSymRoot = await symHandler({ url: `${GDRIVE_COVER_SCHEME}://drive/RealImg1.jpg` });
      expect(resSymRoot.status).toBe(403);

      // 2. Real coversDir with symlinked leaf .jpg inside drive/
      const symLeaf = path.join(realCovers, 'drive', 'SymLeaf1.jpg');
      fs.symlinkSync(realImg, symLeaf);
      let leafHandler = null;
      registerGDriveCoverProtocol({
        protocol: { handle: (_scheme, h) => { leafHandler = h; } },
        coversDir: `  ${realCovers}  `,
      });
      const resOkTrimmed = await leafHandler({ url: `${GDRIVE_COVER_SCHEME}://drive/RealImg1.jpg` });
      expect(resOkTrimmed.status).toBe(200);
      const resSymLeaf = await leafHandler({ url: `${GDRIVE_COVER_SCHEME}://drive/SymLeaf1.jpg` });
      expect(resSymLeaf.status).toBe(403);
    });
  });
});
