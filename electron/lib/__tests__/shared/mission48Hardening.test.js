'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  resolveMangaDir,
  resolveChapterDir,
} = require('../../download/connector/connectorPathUtils');
const AutoProcessor = require('../../translate/AutoProcessor');
const { listArchivesInDirectory } = require('../../reader/listArchivesInDirectory');
const { detectEbookContentType } = require('../../reader/detectEbookContentType');
const {
  redactSensitiveText,
  redactSensitiveObject,
  createDiagnosticLogger,
} = require('../../shared/diagnosticLogger');

describe('Mission 48 hardening', () => {
  const tempDirs = [];

  function makeTempDir(prefix = 'm48-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('connectorPathUtils', () => {
    test('resolveChapterDir prevents volume parameter path traversal across POSIX and Windows separators', () => {
      const mangaDir = path.resolve('/base/downloads', 'One Piece');

      const posixEscape = resolveChapterDir(
        '/base/downloads',
        'One Piece',
        'Chapter 1',
        { mode: 'numbered' },
        '/../../../etc/evil',
      );
      const relPosix = path.relative(mangaDir, path.resolve(posixEscape));
      expect(relPosix).toBeTruthy();
      expect(relPosix.startsWith('..')).toBe(false);
      expect(path.isAbsolute(relPosix)).toBe(false);

      const winEscape = resolveChapterDir(
        '/base/downloads',
        'One Piece',
        'Chapter 1',
        { mode: 'numbered' },
        '..\\..\\evil',
      );
      const relWin = path.relative(mangaDir, path.resolve(winEscape));
      expect(relWin).toBeTruthy();
      expect(relWin.startsWith('..')).toBe(false);
      expect(winEscape).not.toContain('..');
    });

    test('resolveMangaDir neutralizes dot and dot-dot directory traversal segments', () => {
      const base = path.resolve('/base/downloads');
      const dotRes = resolveMangaDir(base, '.');
      const dotDotRes = resolveMangaDir(base, '..');

      expect(path.resolve(dotRes)).not.toBe(path.dirname(base));
      expect(path.resolve(dotDotRes)).not.toBe(path.dirname(base));
      expect(path.relative(base, path.resolve(dotRes)).startsWith('..')).toBe(false);
      expect(path.relative(base, path.resolve(dotDotRes)).startsWith('..')).toBe(false);
    });
  });

  describe('AutoProcessor', () => {
    test('computeDestinationPath rejects files outside inputDir instead of escaping outputDir', () => {
      expect(() =>
        AutoProcessor.computeDestinationPath('/tmp/manga', '/tmp/out', '/etc/passwd'),
      ).toThrow(/ngoài thư mục đầu vào|outside/i);
    });

    test('process validates inputDir is a directory, handles null settings, and writes atomically', async () => {
      const base = makeTempDir('m48-autoproc-');
      const inputDir = path.join(base, 'in');
      const outDir = path.join(base, 'out');
      const regularFile = path.join(base, 'file.txt');
      fs.mkdirSync(inputDir, { recursive: true });
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(regularFile, 'not a dir');
      fs.writeFileSync(path.join(inputDir, '01.jpg'), 'raw-img');

      const mockPipeline = {
        translatePage: jest.fn(async () => ({ finalImage: Buffer.from('translated-img') })),
        cancel: jest.fn(),
      };
      const processor = new AutoProcessor(mockPipeline);

      await expect(processor.process(regularFile, outDir, null, () => {})).rejects.toThrow(/thư mục/i);

      const res = await processor.process(inputDir, outDir, null, () => {});
      expect(res.status).toBe('completed');
      expect(res.stats.success).toBe(1);
      const outFiles = fs.readdirSync(path.join(outDir, 'in'));
      expect(outFiles).toEqual(['01.jpg']);
    });

    test('scanImagesRecursive skips symlinked directories to prevent cycles', () => {
      const base = makeTempDir('m48-symlink-');
      const inputDir = path.join(base, 'manga');
      const outsideDir = path.join(base, 'outside');
      fs.mkdirSync(inputDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(inputDir, '01.jpg'), 'img1');
      fs.writeFileSync(path.join(outsideDir, '02.jpg'), 'img2');
      fs.symlinkSync(outsideDir, path.join(inputDir, 'link-outside'), 'dir');

      const found = AutoProcessor.scanImagesRecursive(inputDir);
      expect(found).toEqual([path.join(inputDir, '01.jpg')]);
    });
  });

  describe('listArchivesInDirectory', () => {
    test('rejects empty, whitespace, and null paths instead of scanning process.cwd()', async () => {
      await expect(listArchivesInDirectory('')).resolves.toMatchObject({ ok: false, files: [] });
      await expect(listArchivesInDirectory(null)).resolves.toMatchObject({ ok: false, files: [] });
      await expect(listArchivesInDirectory('   ')).resolves.toMatchObject({ ok: false, files: [] });
    });

    test('does not follow symlinked directories pointing outside target root', async () => {
      const base = makeTempDir('m48-archives-');
      const scanDir = path.join(base, 'scan');
      const outsideDir = path.join(base, 'outside');
      fs.mkdirSync(scanDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      fs.writeFileSync(path.join(outsideDir, 'leaked.cbz'), 'zip');
      fs.symlinkSync(outsideDir, path.join(scanDir, 'linked'), 'dir');

      const res = await listArchivesInDirectory(scanDir);
      expect(res.ok).toBe(true);
      expect(res.files).toEqual([]);
    });
  });

  describe('detectEbookContentType', () => {
    test('rejects empty, whitespace, and null paths with "Path is empty."', async () => {
      await expect(detectEbookContentType('')).resolves.toEqual({ ok: false, error: 'Path is empty.' });
      await expect(detectEbookContentType(null)).resolves.toEqual({ ok: false, error: 'Path is empty.' });
      await expect(detectEbookContentType('   ')).resolves.toEqual({ ok: false, error: 'Path is empty.' });
    });

    test('rejects 0-byte empty epub/pdf files and ignores Object.prototype spine ids', async () => {
      const base = makeTempDir('m48-ebook-');
      const emptyPdf = path.join(base, 'empty.pdf');
      const emptyEpub = path.join(base, 'empty.epub');
      fs.writeFileSync(emptyPdf, '');
      fs.writeFileSync(emptyEpub, '');

      await expect(detectEbookContentType(emptyPdf)).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/empty/i) });
      await expect(detectEbookContentType(emptyEpub)).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/empty/i) });

      const dummyEpub = path.join(base, 'proto.epub');
      fs.writeFileSync(dummyEpub, 'PK-nonempty');

      let res;
      await jest.isolateModulesAsync(async () => {
        jest.doMock('epub2', () => ({
          EPub: {
            createAsync: jest.fn(async () => ({
              manifest: {},
              spine: { contents: [{ id: 'toString' }, { id: 'constructor' }] },
            })),
          },
        }));
        const { detectEbookContentType: isolatedDetect } = require('../../reader/detectEbookContentType');
        res = await isolatedDetect(dummyEpub);
      });
      expect(res).toEqual({ ok: true, contentType: 'text' });
    });
  });

  describe('diagnosticLogger', () => {
    test('handles null options across createDiagnosticLogger, readRecentLogs, and buildDiagnosticBundle', () => {
      const logsDir = makeTempDir('m48-logs-');
      const logger = createDiagnosticLogger(() => logsDir, null);
      expect(logger.write('info', 'ready')).toBe(true);
      expect(logger.readRecentLogs(null)).toContain('ready');
      expect(() => logger.buildDiagnosticBundle(null)).not.toThrow();
    });

    test('prevents CR/LF log forging and redacts Google ya29 and AWS AKIA tokens', () => {
      const logsDir = makeTempDir('m48-log-inj-');
      const logger = createDiagnosticLogger(() => logsDir, { now: () => new Date('2026-11-27T08:00:00.000Z') });

      logger.write('info\n[FAKE]', 'hello\r\n2026-01-01 [ERROR] forged line');
      const lines = logger.readRecentLogs().trim().split('\n');
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toMatch(/[\r\n]/);

      const redacted = redactSensitiveText(
        'oauth=ya29.a0AfH6SMBxSecretGoogleOAuthToken12345 aws=AKIAIOSFODNN7EXAMPLE',
      );
      expect(redacted).not.toContain('a0AfH6SMBxSecretGoogleOAuthToken12345');
      expect(redacted).not.toContain('AKIAIOSFODNN7EXAMPLE');
      expect(redacted).toContain('[REDACTED]');
    });

    test('redactSensitiveObject caps deep nesting and skips prototype-polluting keys', () => {
      let deep = { secret: 'hidden' };
      for (let i = 0; i < 45; i += 1) {
        deep = { nested: deep };
      }
      expect(() => redactSensitiveObject(deep)).not.toThrow();

      const parsed = JSON.parse('{"__proto__":{"polluted":true},"ok":1}');
      const sanitized = redactSensitiveObject(parsed);
      expect(Object.prototype.hasOwnProperty.call(sanitized, '__proto__')).toBe(false);
      expect(sanitized.ok).toBe(1);
      expect({}.polluted).toBeUndefined();
    });
  });
});
