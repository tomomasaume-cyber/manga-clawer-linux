'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const archiver = require('archiver');

const { fetchRemoteImageAsDataUrl } = require('../../export/image/fetchRemoteImageForUi');
const { extractImagesFromBook } = require('../../export/converter/extractors');
const { convertSingleBook, batchConvertBooks } = require('../../export/converter/formatConverter');
const { exportChaptersToCbz } = require('../../export/exportCbz');

const comixService = require('../../platform/connectors/services/comixService');
const dtveBookService = require('../../platform/connectors/services/dtveBookService');
const gocTruyenTranhService = require('../../platform/connectors/services/gocTruyenTranhService');

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

async function createSymlinkZip(zipPath, linkEntryName, linkTarget) {
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(zipPath);
    const archive = archiver('zip');
    out.on('close', resolve);
    out.on('error', reject);
    archive.on('error', reject);
    archive.pipe(out);
    archive.append(TINY_PNG, { name: '01.png' });
    archive.symlink(linkEntryName, linkTarget);
    archive.finalize();
  });
}

describe('Mission 35: fetchRemoteImageForUi hardening', () => {
  let tmpRoot;
  const originalFetch = global.fetch;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fetch-ui-hardening-'));
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('blocks non-image local files (.txt, .json, .env, .svg) and returns null', async () => {
    const txtPath = path.join(tmpRoot, 'secret.txt');
    const jsonPath = path.join(tmpRoot, 'config.json');
    const svgPath = path.join(tmpRoot, 'vector.svg');
    fs.writeFileSync(txtPath, 'SECRET_TOKEN=12345');
    fs.writeFileSync(jsonPath, '{"secret":true}');
    fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');

    expect(await fetchRemoteImageAsDataUrl(txtPath)).toBeNull();
    expect(await fetchRemoteImageAsDataUrl(`file://${jsonPath}`)).toBeNull();
    expect(await fetchRemoteImageAsDataUrl(svgPath)).toBeNull();
  });

  it('allows valid local raster images (.png, .webp, .avif) and blocks files over 25 MB', async () => {
    const okPng = path.join(tmpRoot, 'cover.png');
    const okAvif = path.join(tmpRoot, 'cover.avif');
    const bigPng = path.join(tmpRoot, 'huge.png');
    fs.writeFileSync(okPng, TINY_PNG);
    fs.writeFileSync(okAvif, Buffer.from('fake-avif'));
    fs.writeFileSync(bigPng, TINY_PNG);

    expect(await fetchRemoteImageAsDataUrl(okPng)).toMatch(/^data:image\/png;base64,/);
    expect(await fetchRemoteImageAsDataUrl(okAvif)).toMatch(/^data:image\/avif;base64,/);

    const origStatSync = fs.statSync.bind(fs);
    jest.spyOn(fs, 'statSync').mockImplementation((p, ...rest) => {
      if (path.resolve(String(p)) === path.resolve(bigPng)) {
        return { isFile: () => true, size: 26 * 1024 * 1024 };
      }
      return origStatSync(p, ...rest);
    });

    expect(await fetchRemoteImageAsDataUrl(bigPng)).toBeNull();
  });

  it('blocks SSRF targets (localhost, private IPv4, link-local, loopback/mapped IPv6) before fetch', async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      headers: new Map([['content-type', 'image/png']]),
      arrayBuffer: async () => TINY_PNG,
    }));

    const blockedUrls = [
      'http://127.0.0.1/a.png',
      'http://localhost:8080/a.png',
      'http://sub.localhost/a.png',
      'http://169.254.169.254/latest/meta-data',
      'http://10.0.0.5/a.png',
      'http://172.16.0.1/a.png',
      'http://192.168.1.10/a.png',
      'http://[::1]/a.png',
      'http://[::ffff:127.0.0.1]/a.png',
      'http://[fe80::1]/a.png',
      'http://2130706433/a.png',
    ];

    for (const url of blockedUrls) {
      expect(await fetchRemoteImageAsDataUrl(url)).toBeNull();
    }
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('does not leak Comix/DTV/GTT session headers to lookalike attacker domains', async () => {
    const comixSpy = jest
      .spyOn(comixService, 'getComixImageFetchHeaders')
      .mockReturnValue({ Cookie: 'comix_secret=1' });
    const dtvSpy = jest
      .spyOn(dtveBookService, 'getDtvEbookImageFetchHeaders')
      .mockReturnValue({ Cookie: 'dtv_secret=1' });
    const gttSpy = jest
      .spyOn(gocTruyenTranhService, 'getImageFetchHeadersForRemoteUi')
      .mockReturnValue({ Cookie: 'gtt_secret=1' });

    const seenCalls = [];
    global.fetch = jest.fn(async (url, init) => {
      seenCalls.push({ url, headers: init?.headers || {}, signal: init?.signal });
      return {
        ok: true,
        headers: new Map([['content-type', 'image/jpeg']]),
        arrayBuffer: async () => TINY_PNG,
      };
    });

    await fetchRemoteImageAsDataUrl('https://comix.to.evil.com/cover.jpg');
    await fetchRemoteImageAsDataUrl('https://dtv-ebook.com.vn.evil.com/cover.jpg');
    await fetchRemoteImageAsDataUrl('https://goctruyentranh.evil.com/cover.jpg');

    expect(comixSpy).not.toHaveBeenCalled();
    expect(dtvSpy).not.toHaveBeenCalled();
    expect(gttSpy).not.toHaveBeenCalled();
    expect(seenCalls).toHaveLength(3);
    for (const call of seenCalls) {
      expect(call.headers.Cookie).toBeUndefined();
      expect(call.signal).toBeDefined();
    }

    await fetchRemoteImageAsDataUrl('https://static.comix.to/cover.jpg');
    expect(comixSpy).toHaveBeenCalledTimes(1);
    expect(seenCalls[3].headers.Cookie).toBe('comix_secret=1');
  });

  it('rejects non-image MIME types, SVG responses, and oversized remote responses', async () => {
    global.fetch = jest.fn(async (url) => {
      if (url.includes('html')) {
        return { ok: true, headers: new Map([['content-type', 'text/html; charset=utf-8']]), arrayBuffer: async () => Buffer.from('<html>') };
      }
      if (url.includes('svg')) {
        return { ok: true, headers: new Map([['content-type', 'image/svg+xml']]), arrayBuffer: async () => Buffer.from('<svg/>') };
      }
      if (url.includes('too-big-header')) {
        return {
          ok: true,
          headers: new Map([
            ['content-type', 'image/png'],
            ['content-length', String(30 * 1024 * 1024)],
          ]),
          arrayBuffer: async () => TINY_PNG,
        };
      }
      throw new Error('network error');
    });

    expect(await fetchRemoteImageAsDataUrl('https://example.com/html.png')).toBeNull();
    expect(await fetchRemoteImageAsDataUrl('https://example.com/svg.svg')).toBeNull();
    expect(await fetchRemoteImageAsDataUrl('https://example.com/too-big-header.png')).toBeNull();
    expect(await fetchRemoteImageAsDataUrl('https://example.com/fail.png')).toBeNull();
  });

  it('blocks HTTP redirects pointing to private/loopback hosts (redirect SSRF)', async () => {
    const visited = [];
    global.fetch = jest.fn(async (url) => {
      visited.push(url);
      return {
        ok: false,
        status: 302,
        headers: new Map([['location', 'http://127.0.0.1:8080/internal-secret.png']]),
        arrayBuffer: async () => Buffer.alloc(0),
      };
    });

    expect(await fetchRemoteImageAsDataUrl('https://example.com/redirect.png')).toBeNull();
    expect(visited).toEqual(['https://example.com/redirect.png']);
  });
});

describe('Mission 35: extractors hardening', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'extractors-hardening-'));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('rejects empty sourcePath or empty tempExtractDir without falling back to cwd', async () => {
    const res1 = await extractImagesFromBook('', path.join(tmpRoot, 'out'));
    expect(res1.ok).toBe(false);

    const validCbz = path.join(tmpRoot, 'ok.cbz');
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(validCbz);
      const archive = archiver('zip');
      out.on('close', resolve);
      archive.on('error', reject);
      archive.pipe(out);
      archive.append(TINY_PNG, { name: '01.png' });
      archive.finalize();
    });

    const res2 = await extractImagesFromBook(validCbz, '');
    expect(res2.ok).toBe(false);
    const res3 = await extractImagesFromBook(validCbz, '   ');
    expect(res3.ok).toBe(false);
  });

  it('blocks ZIP/CBZ archives containing escaping symlink entries via safeExtractZip', async () => {
    const outsideTarget = path.join(tmpRoot, 'outside-secret.png');
    fs.writeFileSync(outsideTarget, TINY_PNG);

    const maliciousCbz = path.join(tmpRoot, 'symlink-escape.cbz');
    await createSymlinkZip(maliciousCbz, 'escape.png', '../outside-secret.png');

    const extractDir = path.join(tmpRoot, 'extracted');
    const res = await extractImagesFromBook(maliciousCbz, extractDir);
    expect(res.ok).toBe(false);
    expect(String(res.error || '')).toMatch(/Out of bound|symlink/i);
  });
});

describe('Mission 35: formatConverter hardening', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'converter-hardening-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('handles null or non-object params in convertSingleBook and batchConvertBooks cleanly', async () => {
    expect(await convertSingleBook(null)).toMatchObject({ ok: false });
    expect(await convertSingleBook(undefined)).toMatchObject({ ok: false });
    expect(await batchConvertBooks(null)).toEqual([]);
    expect(await batchConvertBooks({ inputPaths: null })).toEqual([]);
  });

  it('writes CBZ output atomically via temp .part file + rename and leaves no .part leftovers', async () => {
    const imgDir = path.join(tmpRoot, 'SourceBook');
    const outDir = path.join(tmpRoot, 'out');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, '01.png'), TINY_PNG);

    const renameSpy = jest.spyOn(fs, 'renameSync');
    const res = await convertSingleBook({
      inputPath: imgDir,
      targetFormat: 'cbz',
      outputDir: outDir,
    });

    expect(res.ok).toBe(true);
    expect(fs.existsSync(res.outputPath)).toBe(true);
    expect(renameSpy).toHaveBeenCalled();
    expect(renameSpy.mock.calls.some(([src]) => String(src).includes('.part-'))).toBe(true);
    expect(fs.readdirSync(outDir).some((f) => f.includes('.part-'))).toBe(false);
  });

  it('aborting convertSingleBook leaves no partial .cbz or .part files in outputDir', async () => {
    const imgDir = path.join(tmpRoot, 'AbortBook');
    const outDir = path.join(tmpRoot, 'abort-out');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, '01.png'), TINY_PNG);

    const ac = new AbortController();
    ac.abort();

    await expect(
      convertSingleBook({
        inputPath: imgDir,
        targetFormat: 'cbz',
        outputDir: outDir,
        signal: ac.signal,
      })
    ).rejects.toThrow();

    if (fs.existsSync(outDir)) {
      expect(fs.readdirSync(outDir)).toEqual([]);
    }
  });
});

describe('Mission 35: exportCbz hardening', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'exportcbz-hardening-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('rejects null/invalid opts with clean validation error', async () => {
    await expect(exportChaptersToCbz(null)).rejects.toThrow(/hợp lệ/i);
  });

  it('writes singleVolume CBZ atomically via .part file + rename and creates missing parent directory', async () => {
    const mangaDir = path.join(tmpRoot, 'Manga');
    const chDir = path.join(mangaDir, 'Ch1');
    fs.mkdirSync(chDir, { recursive: true });
    fs.writeFileSync(path.join(chDir, '01.png'), TINY_PNG);

    const outFile = path.join(tmpRoot, 'nested-out', 'vol1.cbz');
    const renameSpy = jest.spyOn(fs, 'renameSync');

    const files = await exportChaptersToCbz({
      mode: 'singleVolume',
      baseSaveDir: tmpRoot,
      mangaTitle: 'Manga',
      chapters: [{ title: 'Ch1', folderBasename: 'Ch1' }],
      outputFile: outFile,
      chapterFolderFormat: {},
      absoluteMangaDir: mangaDir,
      generateToc: true,
    });

    expect(files).toEqual([outFile]);
    expect(fs.existsSync(outFile)).toBe(true);
    expect(renameSpy).toHaveBeenCalled();
    expect(renameSpy.mock.calls.some(([src]) => String(src).includes('.part-'))).toBe(true);
    expect(fs.readdirSync(path.dirname(outFile)).some((f) => f.includes('.part-'))).toBe(false);
  });
});
