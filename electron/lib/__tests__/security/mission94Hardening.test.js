'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

jest.mock('electron', () => ({
  app: {
    getPath: jest.fn(() => require('os').tmpdir()),
  },
}));

const prepareKindleFilesMod = require('../../export/kindle/prepareKindleFiles');
const { createSendToKindleService, makeTempDir, cleanupDir } = require('../../export/kindle/SendToKindleService');
const kindleUploadMod = require('../../export/kindle/KindleUploadClient');
const kindleGenManager = require('../../export/tools/kindleGenManager');
const mangaPackHelper = require('../../export/mangaPackHelper');

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

describe('Mission 94 Hardening', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm94-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('export/kindle/prepareKindleFiles', () => {
    test('exports MAX_KINDLE_CHAPTERS, rejects control chars & symlink dirs, filters unsafe folderBasename, and blocks symlink rename target', async () => {
      expect(prepareKindleFilesMod.MAX_KINDLE_CHAPTERS).toBe(5000);

      const mangaDir = path.join(tmpDir, 'manga');
      const outDir = path.join(tmpDir, 'out');
      fs.mkdirSync(mangaDir, { recursive: true });
      fs.mkdirSync(outDir, { recursive: true });

      const fakePdf = jest.fn().mockImplementation(async (opts) => {
        const part = path.join(outDir, 'Manga - Part 01.pdf');
        fs.writeFileSync(part, 'pdf');
        return [part];
      });

      // Control chars before .trim()
      expect(
        await prepareKindleFilesMod.prepareKindleFiles(
          {
            absoluteMangaDir: `${mangaDir}\r\n`,
            mangaTitle: 'M',
            chapters: [{ title: 'C1', folderBasename: 'c1' }],
            outputDir: outDir,
          },
          { exportChaptersToPdf: fakePdf }
        )
      ).toMatchObject({ ok: false });

      expect(
        await prepareKindleFilesMod.prepareKindleFiles(
          {
            absoluteMangaDir: mangaDir,
            mangaTitle: 'M',
            chapters: [{ title: 'C1', folderBasename: 'c1' }],
            outputDir: `${outDir}\x07`,
          },
          { exportChaptersToPdf: fakePdf }
        )
      ).toMatchObject({ ok: false });

      // Symlinked dirs rejected
      const symManga = path.join(tmpDir, 'sym-manga');
      const symOut = path.join(tmpDir, 'sym-out');
      fs.symlinkSync(mangaDir, symManga);
      fs.symlinkSync(outDir, symOut);

      expect(
        await prepareKindleFilesMod.prepareKindleFiles(
          {
            absoluteMangaDir: symManga,
            mangaTitle: 'M',
            chapters: [{ title: 'C1' }],
            outputDir: outDir,
          },
          { exportChaptersToPdf: fakePdf }
        )
      ).toMatchObject({ ok: false });

      expect(
        await prepareKindleFilesMod.prepareKindleFiles(
          {
            absoluteMangaDir: mangaDir,
            mangaTitle: 'M',
            chapters: [{ title: 'C1' }],
            outputDir: symOut,
          },
          { exportChaptersToPdf: fakePdf }
        )
      ).toMatchObject({ ok: false });

      // Exceeds MAX_KINDLE_CHAPTERS
      const tooMany = Array.from({ length: 5001 }, (_, i) => ({ title: `Ch ${i}` }));
      expect(
        await prepareKindleFilesMod.prepareKindleFiles(
          {
            absoluteMangaDir: mangaDir,
            mangaTitle: 'M',
            chapters: tooMany,
            outputDir: outDir,
          },
          { exportChaptersToPdf: fakePdf }
        )
      ).toMatchObject({ ok: false });
      expect(fakePdf).not.toHaveBeenCalled();

      // Strips unsafe folderBasename and refuses renaming over pre-existing symlink cleanPath
      const outsideTarget = path.join(tmpDir, 'outside.pdf');
      fs.writeFileSync(outsideTarget, 'ORIGINAL_OUTSIDE');
      const symlinkClean = path.join(outDir, 'SafeTitle.pdf');
      fs.symlinkSync(outsideTarget, symlinkClean);

      const resOk = await prepareKindleFilesMod.prepareKindleFiles(
        {
          absoluteMangaDir: mangaDir,
          mangaTitle: 'SafeTitle',
          chapters: [
            { title: 'Ch 1', folderBasename: '../secret' },
            { title: 'Ch 2', folderBasename: 'sub/ch2' },
            { title: 'Ch 3', folderBasename: 'ch3\r\n' },
            { title: 'Ch 4', folderBasename: 'valid_ch4' },
          ],
          outputDir: outDir,
          format: 'pdf',
        },
        { exportChaptersToPdf: fakePdf }
      );
      expect(resOk.ok).toBe(true);
      const passedChapters = fakePdf.mock.calls[0][0].chapters;
      expect(passedChapters[0].folderBasename).toBeUndefined();
      expect(passedChapters[1].folderBasename).toBeUndefined();
      expect(passedChapters[2].folderBasename).toBeUndefined();
      expect(passedChapters[3].folderBasename).toBe('valid_ch4');
      expect(fs.lstatSync(symlinkClean).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(outsideTarget, 'utf8')).toBe('ORIGINAL_OUTSIDE');
      expect(path.basename(resOk.files[0])).toBe('Manga - Part 01.pdf');
    });
  });

  describe('export/kindle/SendToKindleService', () => {
    test('blocks control chars and symlinks in makeTempDir, cleanupDir, send, and sendFile', async () => {
      const realRoot = path.join(tmpDir, 'real-root');
      fs.mkdirSync(realRoot, { recursive: true });
      const symRoot = path.join(tmpDir, 'sym-root');
      fs.symlinkSync(realRoot, symRoot);

      expect(() => makeTempDir(`${realRoot}\r\n`)).toThrow(/Invalid tempRoot/i);
      expect(() => makeTempDir(`${realRoot}\x07`)).toThrow(/Invalid tempRoot/i);
      expect(() => makeTempDir(symRoot)).toThrow(/symbolic link|Invalid tempRoot/i);

      // cleanupDir must NOT traverse and delete inside a symlinked directory
      const keepFile = path.join(realRoot, 'important.txt');
      fs.writeFileSync(keepFile, 'KEEP_ME');
      cleanupDir(symRoot);
      expect(fs.existsSync(keepFile)).toBe(true);

      const auth = { isLoggedIn: async () => true, login: async () => true };
      const uploadFile = jest.fn().mockResolvedValue({ ok: true });
      const outsidePdf = path.join(tmpDir, 'outside.pdf');
      fs.writeFileSync(outsidePdf, '%PDF-1.4\n123');
      const linkPdf = path.join(tmpDir, 'linked.pdf');
      fs.symlinkSync(outsidePdf, linkPdf);

      const svc = createSendToKindleService({
        auth,
        uploadClient: { uploadFile },
        prepareKindleFiles: async () => ({ ok: true, files: [linkPdf] }),
        tempRoot: tmpDir,
      });

      const sendRes = await svc.send({
        absoluteMangaDir: tmpDir,
        mangaTitle: 'T',
        chapters: [{ title: 'C1' }],
      });
      expect(sendRes.ok).toBe(false);
      expect(uploadFile).not.toHaveBeenCalled();

      // sendFile rejects control chars before .trim() and symlinked pdf
      expect((await svc.sendFile({ filePath: `${outsidePdf}\r\n` })).ok).toBe(false);
      expect((await svc.sendFile({ filePath: `${outsidePdf}\x07` })).ok).toBe(false);
      expect((await svc.sendFile({ filePath: linkPdf })).ok).toBe(false);
      expect(uploadFile).not.toHaveBeenCalled();
    });
  });

  describe('export/kindle/KindleUploadClient', () => {
    test('exports isBlockedPrivateHost blocking loopback, private, link-local, metadata, shorthand/octal/hex IPv4, and IPv6 ranges', () => {
      expect(typeof kindleUploadMod.isBlockedPrivateHost).toBe('function');
      const blocked = [
        'localhost',
        'sub.localhost',
        '127.0.0.1',
        '127.1',
        '0177.0.0.1',
        '0x7f.0.0.1',
        '10.0.0.1',
        '169.254.169.254',
        '172.16.0.1',
        '192.168.1.1',
        '0.0.0.0',
        '::1',
        '[::1]',
        'fc00::1',
        'fe80::1',
        '::ffff:127.0.0.1',
        'metadata.google.internal',
      ];
      for (const h of blocked) {
        expect(kindleUploadMod.isBlockedPrivateHost(h)).toBe(true);
      }
      expect(kindleUploadMod.isBlockedPrivateHost('s3.amazonaws.com')).toBe(false);
    });

    test('rejects control chars & symlinked files in makeDefaultPutFile/uploadFile and blocks SSRF uploadUrl / bad CSRF', async () => {
      const realPdf = path.join(tmpDir, 'book.pdf');
      fs.writeFileSync(realPdf, '%PDF-1.4\n123');
      const symPdf = path.join(tmpDir, 'sym-book.pdf');
      fs.symlinkSync(realPdf, symPdf);

      const putFile = kindleUploadMod.makeDefaultPutFile();
      await expect(
        putFile('https://s3.amazonaws.com/put', { filePath: `${realPdf}\r\n`, contentType: 'application/pdf', size: 10 })
      ).rejects.toThrow(/Invalid filePath/i);
      await expect(
        putFile('https://s3.amazonaws.com/put', { filePath: symPdf, contentType: 'application/pdf', size: 10 })
      ).rejects.toThrow(/Invalid filePath/i);

      const putSpy = jest.fn();
      const auth = {
        getCsrfToken: jest.fn().mockResolvedValue('csrf-ok'),
        fetch: jest.fn(),
      };
      const client = kindleUploadMod.createUploadClient({ auth, putFile: putSpy });

      await expect(client.uploadFile({ filePath: `${realPdf}\r\n` })).rejects.toMatchObject({
        code: 'UNSUPPORTED_FORMAT',
      });
      await expect(client.uploadFile({ filePath: symPdf })).rejects.toMatchObject({
        code: 'UNSUPPORTED_FORMAT',
      });
      expect(auth.getCsrfToken).not.toHaveBeenCalled();

      // CSRF with control chars rejected
      auth.getCsrfToken.mockResolvedValueOnce('bad-csrf\r\nX-Test: 1');
      await expect(client.uploadFile({ filePath: realPdf })).rejects.toBeInstanceOf(
        require('../../export/kindle/KindleAuthSession').SessionExpiredError
      );

      // SSRF uploadUrl rejected before putFile
      for (const ssrfUrl of [
        'https://127.0.0.1/put',
        'https://169.254.169.254/latest',
        'https://[::1]/put',
        'https://localhost/put',
      ]) {
        auth.getCsrfToken.mockResolvedValueOnce('csrf-ok');
        auth.fetch.mockResolvedValueOnce({
          status: 200,
          ok: true,
          json: async () => ({ uploadUrl: ssrfUrl, stkToken: 'tok' }),
        });
        await expect(client.uploadFile({ filePath: realPdf })).rejects.toThrow(/uploadUrl/i);
      }
      expect(putSpy).not.toHaveBeenCalled();
    });
  });

  describe('export/tools/kindleGenManager', () => {
    test('exports isBlockedPrivateHost and rejects control chars before trim and symlinked toolsDir / binaries', async () => {
      expect(typeof kindleGenManager.isBlockedPrivateHost).toBe('function');
      expect(kindleGenManager.isBlockedPrivateHost('127.0.0.1')).toBe(true);
      expect(kindleGenManager.isBlockedPrivateHost('archive.org')).toBe(false);

      // Control chars before .trim()
      expect(kindleGenManager.detectKindleCompiler({ customDir: `${tmpDir}\r\n`, skipSystemPath: true }).available).toBe(false);
      expect(kindleGenManager.detectKindleCompiler({ customDir: `${tmpDir}\x07`, skipSystemPath: true }).available).toBe(false);
      expect(await kindleGenManager.repairKindleCompilerIfZip(`${tmpDir}\r\n`)).toBe(false);

      const srcBin = path.join(tmpDir, 'src-kg');
      fs.writeFileSync(srcBin, '#!/bin/sh\necho hi\n', { mode: 0o755 });
      expect((await kindleGenManager.importKindleCompiler(`${srcBin}\r\n`, { customToolsDir: tmpDir })).ok).toBe(false);
      expect((await kindleGenManager.importKindleCompiler(srcBin, { customToolsDir: `${tmpDir}\r\n` })).ok).toBe(false);

      // Symlinked binary inside toolsDir ignored + untouched by macOS cleanup
      const toolsDir = path.join(tmpDir, 'tools');
      fs.mkdirSync(toolsDir, { recursive: true });
      const outsideExe = path.join(tmpDir, 'outside-exe');
      fs.writeFileSync(outsideExe, 'not-an-executable-header', { mode: 0o755 });
      const symKg = path.join(toolsDir, process.platform === 'win32' ? 'kindlegen.exe' : 'kindlegen');
      fs.symlinkSync(outsideExe, symKg);

      const det = kindleGenManager.detectKindleCompiler({ customDir: toolsDir, skipSystemPath: true });
      expect(det.available).toBe(false);
      expect(fs.lstatSync(symKg).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(outsideExe, 'utf8')).toBe('not-an-executable-header');

      // Symlinked toolsDir rejected
      const symTools = path.join(tmpDir, 'sym-tools');
      fs.symlinkSync(toolsDir, symTools);
      expect(kindleGenManager.detectKindleCompiler({ customDir: symTools, skipSystemPath: true }).available).toBe(false);
      expect(await kindleGenManager.repairKindleCompilerIfZip(symTools)).toBe(false);
      expect((await kindleGenManager.importKindleCompiler(srcBin, { customToolsDir: symTools })).ok).toBe(false);

      // Symlinked source rejected on importKindleCompiler
      const symSrc = path.join(tmpDir, 'sym-src-kg');
      fs.symlinkSync(srcBin, symSrc);
      expect((await kindleGenManager.importKindleCompiler(symSrc, { customToolsDir: toolsDir })).ok).toBe(false);

      // Oversized source rejected on importKindleCompiler
      const realLstat = fs.lstatSync;
      const lstatSpy = jest.spyOn(fs, 'lstatSync').mockImplementation((target, ...rest) => {
        const st = realLstat.call(fs, target, ...rest);
        if (path.resolve(String(target)) === path.resolve(srcBin)) {
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
            size: kindleGenManager.MAX_DOWNLOAD_BYTES + 1,
            isFile: () => true,
            isSymbolicLink: () => false,
          });
        }
        return st;
      });
      try {
        expect((await kindleGenManager.importKindleCompiler(srcBin, { customToolsDir: toolsDir })).ok).toBe(false);
      } finally {
        lstatSpy.mockRestore();
      }
    });

    test('downloadKindleCompiler rejects private HTTPS redirects and embedded credentials', async () => {
      const origFetch = global.fetch;
      const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        for (const badRedirect of [
          'https://127.0.0.1/kg.zip',
          'https://169.254.169.254/kg.zip',
          'https://user:pass@archive.org/kg.zip',
        ]) {
          const getReaderSpy = jest.fn(() => ({ read: async () => ({ done: true }) }));
          global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            status: 200,
            url: badRedirect,
            headers: new Map(),
            body: { getReader: getReaderSpy },
          });
          const res = await kindleGenManager.downloadKindleCompiler(() => {}, { customToolsDir: tmpDir });
          expect(res.ok).toBe(false);
          expect(getReaderSpy).not.toHaveBeenCalled();
        }
      } finally {
        global.fetch = origFetch;
        if (origPlatformDesc) {
          Object.defineProperty(process, 'platform', origPlatformDesc);
        }
      }
    });
  });

  describe('export/mangaPackHelper', () => {
    test('exports MAX_SINGLE_IMAGE_BYTES, rejects control chars, skips symlinks and oversized images', async () => {
      expect(mangaPackHelper.MAX_SINGLE_IMAGE_BYTES).toBe(100 * 1024 * 1024);

      expect(mangaPackHelper.isPathWithinDir(`${tmpDir}\r\n`, path.join(tmpDir, 'a'))).toBe(false);
      expect(mangaPackHelper.isPathWithinDir(tmpDir, `${path.join(tmpDir, 'a')}\r\n`)).toBe(false);

      const sourceDir = path.join(tmpDir, 'source');
      const outsideDir = path.join(tmpDir, 'outside');
      fs.mkdirSync(sourceDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      const outsideImg = path.join(outsideDir, 'secret.png');
      fs.writeFileSync(outsideImg, TINY_PNG);
      const validImg = path.join(sourceDir, 'ok.png');
      fs.writeFileSync(validImg, TINY_PNG);
      const symImg = path.join(sourceDir, 'sym.png');
      fs.symlinkSync(outsideImg, symImg);

      const symChDir = path.join(sourceDir, 'SymChapter');
      fs.symlinkSync(outsideDir, symChDir);

      // Symlinked sourceDir returns empty
      const symSource = path.join(tmpDir, 'sym-source');
      fs.symlinkSync(sourceDir, symSource);
      const resSymSrc = await mangaPackHelper.prepareChaptersForPackaging({
        sourceDir: symSource,
        chapters: [{ title: 'OK', folderBasename: 'ok.png' }],
      });
      expect(resSymSrc.preparedChapters).toEqual([]);
      if (resSymSrc.tempRoot) fs.rmSync(resSymSrc.tempRoot, { recursive: true, force: true });

      // Control chars, symlink image, and symlink chapter dir are all skipped while valid single image succeeds
      const resMixed = await mangaPackHelper.prepareChaptersForPackaging({
        sourceDir,
        chapters: [
          { title: 'CtrlFolder', folderBasename: 'ok.png\r\n' },
          { title: 'CtrlPath', path: `${validImg}\r\n` },
          { title: 'SymImg', folderBasename: 'sym.png' },
          { title: 'SymDir', folderBasename: 'SymChapter' },
          { title: 'ValidImg', folderBasename: 'ok.png' },
        ],
      });
      try {
        expect(resMixed.preparedChapters).toHaveLength(1);
        expect(resMixed.preparedChapters[0].title).toBe('ValidImg');
        expect(resMixed.allImages).toHaveLength(1);
      } finally {
        if (resMixed.tempRoot) fs.rmSync(resMixed.tempRoot, { recursive: true, force: true });
      }

      // Oversized single image (> MAX_SINGLE_IMAGE_BYTES) skipped
      const realLstat = fs.lstatSync;
      const lstatSpy = jest.spyOn(fs, 'lstatSync').mockImplementation((target, ...rest) => {
        const st = realLstat.call(fs, target, ...rest);
        if (path.resolve(String(target)) === path.resolve(validImg)) {
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
            size: mangaPackHelper.MAX_SINGLE_IMAGE_BYTES + 1,
            isFile: () => true,
            isDirectory: () => false,
            isSymbolicLink: () => false,
          });
        }
        return st;
      });
      let resTooBig;
      try {
        resTooBig = await mangaPackHelper.prepareChaptersForPackaging({
          sourceDir,
          chapters: [{ title: 'Huge', folderBasename: 'ok.png' }],
        });
        expect(resTooBig.preparedChapters).toEqual([]);
        expect(resTooBig.allImages).toEqual([]);
      } finally {
        lstatSpy.mockRestore();
        if (resTooBig?.tempRoot) fs.rmSync(resTooBig.tempRoot, { recursive: true, force: true });
      }
    });
  });
});
