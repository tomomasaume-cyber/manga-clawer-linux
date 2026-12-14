'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const mangaFire = require('../../download/connector/mangaFireImageDownload');
const pdfjsAssets = require('../../shared/pdfjsAssets');
const kindleTypes = require('../../export/kindle/kindleContentTypes');
const localChapterCount = require('../../library/localChapterCount');
const listCompletedTitles = require('../../library/listCompletedLocalChapterTitles');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Mission 72 — Backend Security & Robustness Hardening', () => {
  const tempDirs = [];

  afterEach(() => {
    jest.restoreAllMocks();
    while (tempDirs.length) {
      const dir = tempDirs.pop();
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (_) {}
    }
  });

  describe('mangaFireImageDownload hardening', () => {
    test('blocks SSRF, private/loopback/metadata/IPv4-mapped IPv6, credentials, non-http(s), and control-char URLs without calling fetch', async () => {
      const dir = makeTempDir('m72-mf-ssrf-');
      tempDirs.push(dir);
      const fetchSpy = jest.fn();

      const badUrls = [
        'file:///etc/passwd',
        'javascript:alert(1)',
        'http://127.0.0.1/img.jpg',
        'http://169.254.169.254/latest/meta-data',
        'http://localhost:8080/a.jpg',
        'http://[::1]/a.jpg',
        'http://[::ffff:7f00:1]/a.jpg',
        'http://10.0.0.1/a.jpg',
        'http://192.168.1.10/a.jpg',
        'https://user:pass@o48.mfcdn2.xyz/a.jpg',
        'https://o48.mfcdn2.xyz/a.jpg\r\n',
        '',
        null,
      ];

      for (let i = 0; i < badUrls.length; i++) {
        const res = await mangaFire.downloadMangaFireImageToFile(
          badUrls[i],
          path.join(dir, `img-${i}.jpg`),
          {},
          undefined,
          fetchSpy
        );
        expect(res.ok).toBe(false);
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    test('strips sensitive headers and CRLF headers while enforcing mangafire Referer', async () => {
      const dir = makeTempDir('m72-mf-hdr-');
      tempDirs.push(dir);
      const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
      const fetchSpy = jest.fn(async () => ({
        ok: true,
        status: 200,
        headers: { get: () => 'image/jpeg' },
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      }));

      const res = await mangaFire.downloadMangaFireImageToFile(
        'https://o48.mfcdn2.xyz/mf/test/page.jpg',
        path.join(dir, 'page.jpg'),
        {
          Cookie: 'session=secret',
          Authorization: 'Bearer secret',
          Origin: 'https://evil.example',
          Host: 'evil.example',
          referer: 'https://mangafire.to/evil/path',
          'X-Bad-Crlf': 'abc\r\nInjected: 1',
          'X-Safe': 'ok-value',
        },
        undefined,
        fetchSpy
      );

      expect(res.ok).toBe(true);
      const sentHeaders = fetchSpy.mock.calls[0][1].headers;
      expect(sentHeaders.Referer).toBe('https://mangafire.to/');
      expect(sentHeaders.Cookie).toBeUndefined();
      expect(sentHeaders.Authorization).toBeUndefined();
      expect(sentHeaders.Origin).toBeUndefined();
      expect(sentHeaders.Host).toBeUndefined();
      expect(sentHeaders.referer).toBeUndefined();
      expect(sentHeaders['X-Bad-Crlf']).toBeUndefined();
      expect(sentHeaders['X-Safe']).toBe('ok-value');
    });

    test('rejects HTML/SVG responses, oversized content-length, and symlink overwrite targets', async () => {
      const dir = makeTempDir('m72-mf-body-');
      const outsideDir = makeTempDir('m72-mf-outside-');
      tempDirs.push(dir, outsideDir);

      // 1. Blocked content-type
      const svgRes = await mangaFire.downloadMangaFireImageToFile(
        'https://o48.mfcdn2.xyz/mf/1.jpg',
        path.join(dir, 'svg.jpg'),
        {},
        undefined,
        async () => ({
          ok: true,
          status: 200,
          headers: { get: (h) => (h.toLowerCase() === 'content-type' ? 'image/svg+xml' : null) },
          arrayBuffer: async () => Buffer.from('not checked').buffer,
        })
      );
      expect(svgRes.ok).toBe(false);

      // 2. Leading-whitespace SVG payload without SVG content-type
      const rawSvg = Buffer.from('   \n  <svg onload=alert(1)></svg>');
      const paddedSvgRes = await mangaFire.downloadMangaFireImageToFile(
        'https://o48.mfcdn2.xyz/mf/2.jpg',
        path.join(dir, 'padded.jpg'),
        {},
        undefined,
        async () => ({
          ok: true,
          status: 200,
          arrayBuffer: async () => rawSvg.buffer.slice(rawSvg.byteOffset, rawSvg.byteOffset + rawSvg.byteLength),
        })
      );
      expect(paddedSvgRes.ok).toBe(false);

      // 3. Oversized content-length
      const bigRes = await mangaFire.downloadMangaFireImageToFile(
        'https://o48.mfcdn2.xyz/mf/3.jpg',
        path.join(dir, 'big.jpg'),
        {},
        undefined,
        async () => ({
          ok: true,
          status: 200,
          headers: { get: (h) => (h.toLowerCase() === 'content-length' ? String(60 * 1024 * 1024) : null) },
          arrayBuffer: async () => Buffer.alloc(10).buffer,
        })
      );
      expect(bigRes.ok).toBe(false);

      // 4. Symlink target protection & NUL file_path protection
      const secretFile = path.join(outsideDir, 'keep.txt');
      fs.writeFileSync(secretFile, 'do-not-overwrite');
      const symlinkOut = path.join(dir, 'link.jpg');
      fs.symlinkSync(secretFile, symlinkOut);
      const validJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

      const symRes = await mangaFire.downloadMangaFireImageToFile(
        'https://o48.mfcdn2.xyz/mf/4.jpg',
        symlinkOut,
        {},
        undefined,
        async () => ({
          ok: true,
          status: 200,
          arrayBuffer: async () => validJpg.buffer.slice(validJpg.byteOffset, validJpg.byteOffset + validJpg.byteLength),
        })
      );
      expect(symRes.ok).toBe(false);
      expect(fs.readFileSync(secretFile, 'utf8')).toBe('do-not-overwrite');

      const nulRes = await mangaFire.downloadMangaFireImageToFile(
        'https://o48.mfcdn2.xyz/mf/5.jpg',
        path.join(dir, 'bad\0.jpg'),
        {},
        undefined,
        async () => ({ ok: true, status: 200, arrayBuffer: async () => validJpg.buffer })
      );
      expect(nulRes.ok).toBe(false);
    });
  });

  describe('pdfjsAssets hardening', () => {
    test('pdfjsAssetDir rejects traversal, slashes, absolute paths, NUL bytes, and non-strings', () => {
      expect(() => pdfjsAssets.pdfjsAssetDir('../secret')).toThrow();
      expect(() => pdfjsAssets.pdfjsAssetDir('cmaps/../../etc')).toThrow();
      expect(() => pdfjsAssets.pdfjsAssetDir('/etc/passwd')).toThrow();
      expect(() => pdfjsAssets.pdfjsAssetDir('cmaps\\sub')).toThrow();
      expect(() => pdfjsAssets.pdfjsAssetDir('cmaps\0x')).toThrow();
      expect(() => pdfjsAssets.pdfjsAssetDir('')).toThrow();
      expect(() => pdfjsAssets.pdfjsAssetDir(null)).toThrow();
    });

    test('toPdfjsFactoryUrl rejects control chars and returns empty string for null/empty', () => {
      expect(pdfjsAssets.toPdfjsFactoryUrl('')).toBe('');
      expect(pdfjsAssets.toPdfjsFactoryUrl(null)).toBe('');
      expect(() => pdfjsAssets.toPdfjsFactoryUrl('/tmp/cmaps\0')).toThrow();
      expect(() => pdfjsAssets.toPdfjsFactoryUrl('/tmp/cmaps\r\n')).toThrow();
    });
  });

  describe('kindleContentTypes hardening', () => {
    test('CONTENT_TYPES is frozen with null prototype and blocks Object.prototype keys', () => {
      expect(Object.isFrozen(kindleTypes.CONTENT_TYPES)).toBe(true);
      expect(Object.getPrototypeOf(kindleTypes.CONTENT_TYPES)).toBeNull();

      expect(kindleTypes.contentTypeForFile('evil.constructor')).toBeNull();
      expect(kindleTypes.isSupportedFile('evil.constructor')).toBe(false);
      expect(kindleTypes.contentTypeForFile('evil.toString')).toBeNull();
      expect(kindleTypes.contentTypeForFile('evil.valueOf')).toBeNull();
    });

    test('rejects dotfiles, NUL bytes, control chars, and overly long paths', () => {
      expect(kindleTypes.extensionOf('/tmp/.pdf')).toBe('');
      expect(kindleTypes.contentTypeForFile('/tmp/.pdf')).toBeNull();
      expect(kindleTypes.isSupportedFile('.epub')).toBe(false);
      expect(kindleTypes.extensionOf('book\0.pdf')).toBe('');
      expect(kindleTypes.extensionOf('book.pdf\n')).toBe('');
      expect(kindleTypes.extensionOf('a'.repeat(5000) + '.pdf')).toBe('');
      expect(kindleTypes.extensionOf('/dir/manga.cbz')).toBe('cbz');
      expect(kindleTypes.contentTypeForFile('/dir/manga.PDF')).toBe('application/pdf');
    });
  });

  describe('localChapterCount hardening', () => {
    test('returns 0 for empty/null/NUL paths instead of scanning process.cwd()', () => {
      expect(localChapterCount.countCompletedChaptersAtPath('')).toBe(0);
      expect(localChapterCount.countCompletedChaptersAtPath('   ')).toBe(0);
      expect(localChapterCount.countCompletedChaptersAtPath(null)).toBe(0);
      expect(localChapterCount.countCompletedChaptersAtPath('/tmp/bad\0path')).toBe(0);
      expect(localChapterCount.countCompletedChaptersOnDisk('/tmp', '')).toBe(0);
      expect(localChapterCount.countCompletedChaptersOnDisk('/tmp\0x', 'Manga')).toBe(0);
    });

    test('blocks symlinked mangaDir, symlinked download_db.json, and handles malformed JSON safely', () => {
      const baseDir = makeTempDir('m72-cnt-base-');
      const outsideDir = makeTempDir('m72-cnt-out-');
      tempDirs.push(baseDir, outsideDir);

      // Symlinked mangaDir pointing outside
      fs.writeFileSync(
        path.join(outsideDir, 'download_db.json'),
        JSON.stringify({ chapters: { 'Ch 1': { status: 'completed' }, 'Ch 2': { status: 'completed' } } })
      );
      fs.symlinkSync(outsideDir, path.join(baseDir, 'SymManga'));
      expect(localChapterCount.countCompletedChaptersOnDisk(baseDir, 'SymManga')).toBe(0);

      // Real mangaDir with symlinked download_db.json and null JSON
      const mangaDir = path.join(baseDir, 'RealManga');
      fs.mkdirSync(mangaDir, { recursive: true });
      fs.symlinkSync(path.join(outsideDir, 'download_db.json'), path.join(mangaDir, 'download_db.json'));
      expect(localChapterCount.countCompletedChaptersAtPath(mangaDir)).toBe(0);

      fs.unlinkSync(path.join(mangaDir, 'download_db.json'));
      fs.writeFileSync(path.join(mangaDir, 'download_db.json'), 'null');
      expect(localChapterCount.countCompletedChaptersAtPath(mangaDir)).toBe(0);
    });
  });

  describe('listCompletedLocalChapterTitles hardening', () => {
    test('blocks NUL bytes, symlinked baseSaveDir/mangaDir/download_db.json, and prototype-pollution/control-char titles', () => {
      const baseDir = makeTempDir('m72-list-base-');
      const outsideDir = makeTempDir('m72-list-out-');
      tempDirs.push(baseDir, outsideDir);

      expect(listCompletedTitles.listCompletedLocalChapterTitles('', 'Title')).toEqual([]);
      expect(listCompletedTitles.listCompletedLocalChapterTitles(baseDir, '')).toEqual([]);
      expect(listCompletedTitles.listCompletedLocalChapterTitles(`${baseDir}\0`, 'Title')).toEqual([]);

      const outsideDb = path.join(outsideDir, 'download_db.json');
      fs.writeFileSync(
        outsideDb,
        JSON.stringify({ chapters: { 'Leaked Chapter': { status: 'completed' } } })
      );

      // Symlinked download_db.json inside mangaDir must NOT be read
      const mangaDir = path.join(baseDir, 'SafeManga');
      fs.mkdirSync(mangaDir, { recursive: true });
      fs.symlinkSync(outsideDb, path.join(mangaDir, 'download_db.json'));
      expect(listCompletedTitles.listCompletedLocalChapterTitles(baseDir, 'SafeManga')).toEqual([]);

      // Symlinked mangaDir escaping baseDir
      fs.symlinkSync(outsideDir, path.join(baseDir, 'EscapedManga'));
      expect(listCompletedTitles.listCompletedLocalChapterTitles(baseDir, 'EscapedManga')).toEqual([]);

      // Control chars and prototype keys filtered out; null JSON safe
      fs.unlinkSync(path.join(mangaDir, 'download_db.json'));
      fs.writeFileSync(
        path.join(mangaDir, 'download_db.json'),
        '{"chapters":{"__proto__":{"status":"completed"},"constructor":{"status":"completed"},"Ch 1\\r\\n[INJECT]":{"status":"completed"},"Chapter 1":{"status":"completed"},"Chapter 1 ":{"status":"completed"}}}'
      );
      expect(listCompletedTitles.listCompletedLocalChapterTitles(baseDir, 'SafeManga')).toEqual([
        'Chapter 1',
      ]);

      fs.writeFileSync(path.join(mangaDir, 'download_db.json'), 'null');
      expect(listCompletedTitles.listCompletedLocalChapterTitles(baseDir, 'SafeManga')).toEqual([]);
    });
  });
});
