const fs = require('fs');
const os = require('os');
const path = require('path');

const renameApply = require('../../export/rename/renameApply');
const autoNormalize = require('../../export/rename/autoNormalize');
const pdfGenerator = require('../../export/pdfGenerator');
const exportMobiCore = require('../../export/mobi/exportMobiCore');
const mangaPackHelper = require('../../export/mangaPackHelper');

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64'
);

describe('Mission 64 Hardening', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm64-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('renameApply', () => {
    test('exports MAX_RENAME_OPS, handles null helpers, and rejects NUL / relative / control-char ops', async () => {
      expect(renameApply.MAX_RENAME_OPS).toBe(20_000);
      expect(renameApply.getPathDepth(null)).toBe(0);
      expect(renameApply.rewritePathPrefix(null, '/a', '/b')).toBe('');

      await expect(
        renameApply.applyRenamePlan({ ops: [{ fromAbs: `${tmpDir}/a\0`, toAbs: `${tmpDir}/b` }] })
      ).resolves.toMatchObject({ ok: false });
      await expect(
        renameApply.applyRenamePlan({ ops: [{ fromAbs: 'relative/a', toAbs: `${tmpDir}/b` }] })
      ).resolves.toMatchObject({ ok: false });
      await expect(
        renameApply.applyRenamePlan({ ops: [{ fromAbs: `${tmpDir}/a`, toAbs: `${tmpDir}/bad\nname` }] })
      ).resolves.toMatchObject({ ok: false });

      const oversized = Array.from({ length: 20_001 }, (_, i) => ({
        fromAbs: `${tmpDir}/a_${i}`,
        toAbs: `${tmpDir}/b_${i}`,
      }));
      await expect(renameApply.applyRenamePlan({ ops: oversized })).resolves.toMatchObject({ ok: false });
    });
  });

  describe('autoNormalize', () => {
    test('exports MAX_NORMALIZE_ENTRIES and isSafeEntryName, handles null inputs, and blocks traversal replacements', () => {
      expect(autoNormalize.MAX_NORMALIZE_ENTRIES).toBe(20_000);
      expect(typeof autoNormalize.isSafeEntryName).toBe('function');
      expect(autoNormalize.planAutoNormalize(null)).toEqual([]);
      expect(autoNormalize.parseToken(null)).toBeNull();

      const entries = [
        {
          name: 'BAD_1',
          absPath: path.join(tmpDir, 'BAD_1'),
          relPath: 'BAD_1',
          parentRel: '',
          kind: 'dir',
          ext: '',
        },
        {
          name: 'Chapter 1',
          absPath: path.join(tmpDir, 'Chapter 1'),
          relPath: 'Chapter 1',
          parentRel: '',
          kind: 'dir',
          ext: '',
        },
        {
          name: 'Chapter 10',
          absPath: path.join(tmpDir, 'Chapter 10'),
          relPath: 'Chapter 10',
          parentRel: '',
          kind: 'dir',
          ext: '',
        },
      ];

      for (const dangerousReplace of ['../evil', 'sub/evil', 'bad\0name', '.']) {
        const ops = autoNormalize.planAutoNormalize({
          entries: [entries[0]],
          find: 'BAD_1',
          replace: dangerousReplace,
        });
        expect(ops).toEqual([]);
      }

      const safeOps = autoNormalize.planAutoNormalize({ entries: entries.slice(1) });
      expect(safeOps.some((o) => path.basename(o.toAbs) === 'Chapter 01')).toBe(true);
    });
  });

  describe('pdfGenerator', () => {
    test('exports MAX_PDF_IMAGES, validates paths & counts, guards null onProgress/items, and unlinks symlinks', async () => {
      expect(pdfGenerator.MAX_PDF_IMAGES).toBe(10_000);

      await expect(
        pdfGenerator.generatePdf({ images: [{ path: '/tmp/a.png' }], outputPath: `${tmpDir}/out\0.pdf` })
      ).rejects.toThrow(/Output path/i);

      const tooMany = Array.from({ length: 10_001 }, () => ({ path: '/tmp/a.png' }));
      await expect(
        pdfGenerator.generatePdf({ images: tooMany, outputPath: path.join(tmpDir, 'many.pdf') })
      ).rejects.toThrow(/Too many images/i);

      const pngPath = path.join(tmpDir, 'p1.png');
      fs.writeFileSync(pngPath, TINY_PNG);
      const keepOutside = path.join(tmpDir, 'keep.txt');
      fs.writeFileSync(keepOutside, 'KEEP');
      const outPdf = path.join(tmpDir, 'out.pdf');
      try {
        fs.symlinkSync(keepOutside, outPdf);
      } catch {}

      await pdfGenerator.generatePdf({
        images: [null, { path: pngPath, title: 'Ch\0 1' }],
        outputPath: outPdf,
        onProgress: null,
        metadata: { title: 'My\nBook', creator: 'Me\r\n' },
      });

      expect(fs.readFileSync(keepOutside, 'utf8')).toBe('KEEP');
      expect(fs.existsSync(outPdf)).toBe(true);
    });
  });

  describe('exportMobiCore', () => {
    test('exports constants & runCompiler and rejects invalid / NUL paths safely', async () => {
      expect(exportMobiCore.MAX_COMPILER_LOG_CHARS).toBe(32_768);
      expect(exportMobiCore.COMPILER_TIMEOUT_MS).toBe(10 * 60 * 1000);
      expect(typeof exportMobiCore.runCompiler).toBe('function');

      await expect(
        exportMobiCore.runCompiler(null, '/tmp/in.epub', '/tmp/out.mobi', null)
      ).rejects.toThrow(/Invalid compilerInfo/i);
      await expect(
        exportMobiCore.runCompiler({ type: 'ebook-convert', path: '/bin/echo' }, '/tmp/in\0.epub', '/tmp/out.mobi', null)
      ).rejects.toThrow(/Invalid epubPath/i);

      await expect(
        exportMobiCore.buildMobiFromImages({ images: ['/tmp/a.jpg'], outputPath: `${tmpDir}/a\0.mobi` })
      ).resolves.toMatchObject({ ok: false });
      await expect(
        exportMobiCore.exportMobiCore({ images: ['/tmp/a.jpg'], outputDir: `${tmpDir}\0bad` })
      ).resolves.toMatchObject({ ok: false });
    });
  });

  describe('mangaPackHelper', () => {
    test('exports bounds & isPathWithinDir, handles ..-prefixed filenames, and ignores NUL chapter paths', async () => {
      expect(mangaPackHelper.MAX_CHAPTERS).toBe(5_000);
      expect(mangaPackHelper.MAX_PACK_IMAGES).toBe(20_000);
      expect(typeof mangaPackHelper.isPathWithinDir).toBe('function');

      expect(mangaPackHelper.isPathWithinDir(null, '/tmp/a')).toBe(false);
      expect(mangaPackHelper.isPathWithinDir(tmpDir, `${tmpDir}/a\0`)).toBe(false);
      expect(mangaPackHelper.isPathWithinDir(tmpDir, path.join(tmpDir, '..cover.jpg'))).toBe(true);
      expect(mangaPackHelper.isPathWithinDir(tmpDir, path.join(tmpDir, '../escape'))).toBe(false);

      const res = await mangaPackHelper.prepareChaptersForPackaging({
        sourceDir: `${tmpDir}\0`,
        chapters: [{ title: 'Ch 1', path: `${tmpDir}/ch1\0` }],
      });
      expect(res.preparedChapters).toEqual([]);
      expect(res.allImages).toEqual([]);
      if (res.tempRoot) fs.rmSync(res.tempRoot, { recursive: true, force: true });
    });
  });
});
