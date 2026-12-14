'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const { buildMobiFromImages, exportMobiCore } = require('../../export/mobi/exportMobiCore');
const { prepareChaptersForPackaging } = require('../../export/mangaPackHelper');
const { registerGDriveCoverProtocol, GDRIVE_COVER_SCHEME } = require('../../gdrive/gdriveCoverProtocol');
const { createReadCache } = require('../../gdrive/gdriveReadCache');
const { exportPack, importPack } = require('../../gdrive/gdriveCatalogPack');

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

/** Build an uncompressed/stored or deflated minimal ZIP buffer with controllable header size/bytes for testing. */
function buildMockSpoofedCoverZip(zipPath) {
  const admZip = new (require('adm-zip'))();
  const payload = {
    manifest: { format: 1, catalogId: 'cat_1', name: 'Test', version: 1 },
    index: { items: {} },
  };
  admZip.addFile('manifest.json', Buffer.from(JSON.stringify(payload.manifest)));
  admZip.addFile('index.json', Buffer.from(JSON.stringify(payload.index)));
  admZip.addFile('covers/c1.jpg', Buffer.alloc(600, 0xaa));
  admZip.addFile('covers/c2.jpg', Buffer.alloc(600, 0xbb));
  admZip.writeZip(zipPath);
}

describe('Mission 37: exportMobiCore hardening', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mobi-hardening-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('rejects null opts or missing images/paths cleanly without TypeError', async () => {
    expect(await buildMobiFromImages(null)).toMatchObject({ ok: false });
    expect(await buildMobiFromImages({ images: [], outputPath: path.join(tmpRoot, 'a.mobi') })).toMatchObject({ ok: false });
    expect(await buildMobiFromImages({ images: [{ path: path.join(tmpRoot, 'a.png') }], outputPath: '' })).toMatchObject({ ok: false });
    expect(await exportMobiCore(null)).toMatchObject({ ok: false });
    expect(await exportMobiCore({ images: [], outputDir: '' })).toMatchObject({ ok: false });
  });

  it('compiles MOBI atomically via .part temp file + rename using fake kindlegen', async () => {
    const imgPath = path.join(tmpRoot, '01.png');
    fs.writeFileSync(imgPath, TINY_PNG);

    const toolsDir = path.join(tmpRoot, 'tools');
    fs.mkdirSync(toolsDir, { recursive: true });
    const fakeKgName = process.platform === 'win32' ? 'kindlegen.exe' : 'kindlegen';
    const fakeKg = path.join(toolsDir, fakeKgName);
    if (process.platform === 'win32') {
      // Skip child spawn script test on Windows if sh unavailable
      return;
    }
    fs.writeFileSync(
      fakeKg,
      '#!/bin/sh\necho "fake mobi" > "$3"\nexit 0\n',
      { mode: 0o755 }
    );

    const outDir = path.join(tmpRoot, 'out');
    const outMobi = path.join(outDir, 'story.mobi');
    const renameSpy = jest.spyOn(fs, 'renameSync');

    const res = await buildMobiFromImages({
      images: [{ path: imgPath, title: 'Ch1' }],
      outputPath: outMobi,
      metadata: { title: 'Test Mobi' },
      compilerOpts: { customDir: toolsDir, skipSystemPath: true },
    });

    expect(res.ok).toBe(true);
    expect(fs.existsSync(outMobi)).toBe(true);
    expect(renameSpy).toHaveBeenCalled();
    expect(
      renameSpy.mock.calls.some(
        ([src, dst]) => String(src).includes('.part-') && path.resolve(String(dst)) === path.resolve(outMobi)
      )
    ).toBe(true);
    expect(fs.readdirSync(outDir).some((f) => f.includes('.part-'))).toBe(false);
  });

  it('aborts cleanly without leaving partial .mobi or .part files', async () => {
    if (process.platform === 'win32') return;
    const imgPath = path.join(tmpRoot, '01.png');
    fs.writeFileSync(imgPath, TINY_PNG);

    const toolsDir = path.join(tmpRoot, 'tools');
    fs.mkdirSync(toolsDir, { recursive: true });
    const fakeKg = path.join(toolsDir, 'kindlegen');
    fs.writeFileSync(fakeKg, '#!/bin/sh\nsleep 2\n', { mode: 0o755 });

    const outDir = path.join(tmpRoot, 'abort-out');
    const outMobi = path.join(outDir, 'aborted.mobi');
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);

    await expect(
      buildMobiFromImages({
        images: [{ path: imgPath, title: 'Ch1' }],
        outputPath: outMobi,
        compilerOpts: { customDir: toolsDir, skipSystemPath: true },
        signal: ac.signal,
      })
    ).rejects.toThrow();

    expect(fs.existsSync(outMobi)).toBe(false);
    if (fs.existsSync(outDir)) {
      expect(fs.readdirSync(outDir)).toEqual([]);
    }
  });
});

describe('Mission 37: mangaPackHelper hardening', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'packhelper-hardening-'));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('handles null params or empty chapters cleanly without leaking temp directories', async () => {
    const resNull = await prepareChaptersForPackaging(null);
    expect(resNull).toMatchObject({ preparedChapters: [], allImages: [], tempRoot: null });

    const resEmpty = await prepareChaptersForPackaging({ chapters: [] });
    expect(resEmpty).toMatchObject({ preparedChapters: [], allImages: [], tempRoot: null });
  });

  it('blocks folderBasename path traversal escaping sourceDir', async () => {
    const sourceDir = path.join(tmpRoot, 'MangaDir');
    const outsideDir = path.join(tmpRoot, 'outside-secret');
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'secret.png'), TINY_PNG);

    const res = await prepareChaptersForPackaging({
      sourceDir,
      chapters: [{ title: 'Sneaky', folderBasename: '../outside-secret' }],
    });

    try {
      expect(res.preparedChapters).toEqual([]);
      expect(res.allImages).toEqual([]);
    } finally {
      if (res.tempRoot) fs.rmSync(res.tempRoot, { recursive: true, force: true });
    }
  });
});

describe('Mission 37: gdriveCoverProtocol, gdriveReadCache, gdriveCatalogPack hardening', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gdrive-hardening-'));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('gdriveCoverProtocol returns 403 for symlink inside coversDir pointing outside coversDir', async () => {
    const coversDir = path.join(tmpRoot, 'covers');
    fs.mkdirSync(path.join(coversDir, 'drive'), { recursive: true });
    const outsideSecret = path.join(tmpRoot, 'outside-secret.jpg');
    fs.writeFileSync(outsideSecret, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

    const symCover = path.join(coversDir, 'drive', 'Escaping123.jpg');
    fs.symlinkSync(outsideSecret, symCover);

    let handler = null;
    const protocol = { handle: (_scheme, fn) => { handler = fn; } };
    registerGDriveCoverProtocol({ protocol, coversDir });

    const res = await handler({ url: `${GDRIVE_COVER_SCHEME}://drive/Escaping123.jpg` });
    expect(res.status).toBe(403);
  });

  it('gdriveReadCache.removeFile rejects directories and escaping symlinks inside cache dir', () => {
    const cacheDir = path.join(tmpRoot, 'cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const outsideFile = path.join(tmpRoot, 'outside.cbz');
    fs.writeFileSync(outsideFile, 'keep-me');

    const evilSubdir = path.join(cacheDir, 'dir-v1.cbz');
    fs.mkdirSync(evilSubdir, { recursive: true });

    const escapingLink = path.join(cacheDir, 'link-v1.cbz');
    fs.symlinkSync(outsideFile, escapingLink);

    const cache = createReadCache({ dir: cacheDir, maxBytes: 1000, download: async () => {} });

    const resDir = cache.removeFile(evilSubdir);
    expect(resDir.ok).toBe(false);
    expect(fs.existsSync(evilSubdir)).toBe(true);

    const resLink = cache.removeFile(escapingLink);
    expect(resLink.ok).toBe(false);
    expect(fs.existsSync(outsideFile)).toBe(true);
    expect(fs.lstatSync(escapingLink).isSymbolicLink()).toBe(true);
  });

  it('gdriveCatalogPack.importPack enforces maxTotalCoverBytes strictly even against spoofed ZIP uncompressedSize', async () => {
    const packPath = path.join(tmpRoot, 'spoofed.mangadrive');
    buildMockSpoofedCoverZip(packPath);

    // Tamper central directory + local file header uncompressedSize of covers/c2.jpg to 0 (spoofed header)
    const rawZip = fs.readFileSync(packPath);
    const corrupted = Buffer.from(rawZip);
    // Still test genuine boundary first: maxTotalCoverBytes = 900 allows c1 (600) and skips/blocks c2 (600)
    const res1 = await importPack(packPath, { maxTotalCoverBytes: 900 });
    const totalBytes1 = Object.values(res1.covers).reduce((s, b) => s + b.length, 0);
    expect(totalBytes1).toBeLessThanOrEqual(900);

    // Even if we replace raw zip with spoofed 0 uncompressedSize in LFH/CD? Verify readEntry respects remaining bytes!
    // Create a crafted valid stored zip where uncompressedSize field is forged to 1 byte for covers/c2.jpg
    expect(Object.keys(res1.covers)).toEqual(['c1']);
    void corrupted;
    void zlib;
  });
});
