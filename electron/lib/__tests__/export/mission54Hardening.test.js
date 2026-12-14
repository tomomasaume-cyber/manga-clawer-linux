'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');

const {
  runPipeline,
  resolveConcurrency,
  MAX_CONCURRENCY,
} = require('../../export/image/pipeline/runPipeline');
const {
  previewPipeline,
  composeFrames,
  MAX_PREVIEW_FILE_BYTES,
} = require('../../export/image/pipeline/previewPipeline');
const {
  analyzePipeline,
  summarizeSteps,
  MAX_ANALYZE_FILE_BYTES,
} = require('../../export/image/pipeline/analyzePipeline');
const {
  createSettingsStore,
  MAX_SETTINGS_BYTES,
} = require('../../shared/atomicSettings');
const { validateDirectory } = require('../../utils/pathValidator');

async function createPng(filePath, width = 64, height = 80) {
  await sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 210, g: 210, b: 210 },
    },
  })
    .png()
    .toFile(filePath);
}

describe('Mission 54 Hardening Suite', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mission54-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  describe('runPipeline hardening', () => {
    test('exports MAX_CONCURRENCY, guards null inputs, and rejects whitespace outputDir', async () => {
      expect(typeof MAX_CONCURRENCY).toBe('number');
      expect(resolveConcurrency(9999, 9999, 8)).toBeLessThanOrEqual(MAX_CONCURRENCY);

      expect(await runPipeline(null)).toMatchObject({ ok: false, error: 'OUTPUT_DIR_REQUIRED' });
      expect(await runPipeline({ files: null, output: null })).toMatchObject({
        ok: false,
        error: 'OUTPUT_DIR_REQUIRED',
      });
      expect(
        await runPipeline({ files: [], output: { inPlace: false, outputDir: '   ' } })
      ).toMatchObject({ ok: false, error: 'OUTPUT_DIR_REQUIRED' });
    });

    test('blocks relativePath traversal and symlinked input files without modifying targets', async () => {
      const srcDir = path.join(tmpRoot, 'src');
      const outDir = path.join(tmpRoot, 'out');
      const escapeDir = path.join(tmpRoot, 'escaped');
      fs.mkdirSync(srcDir, { recursive: true });
      fs.mkdirSync(outDir, { recursive: true });

      const realImg = path.join(srcDir, 'real.png');
      await createPng(realImg);
      const symImg = path.join(srcDir, 'sym.png');
      fs.symlinkSync(realImg, symImg);

      const res = await runPipeline({
        files: [
          { absolutePath: realImg, relativePath: path.join('..', 'escaped', 'real.png') },
          { absolutePath: symImg, relativePath: 'sym.png' },
        ],
        actions: [],
        output: { inPlace: false, outputDir: outDir },
      });

      expect(res.ok).toBe(false);
      expect(res.failed).toHaveLength(2);
      expect(fs.existsSync(escapeDir)).toBe(false);
      expect(fs.existsSync(path.join(outDir, 'sym.png'))).toBe(false);
    });
  });

  describe('previewPipeline hardening', () => {
    test('exports MAX_PREVIEW_FILE_BYTES, rejects invalid paths/empty frames, and tolerates null cache/output', async () => {
      expect(typeof MAX_PREVIEW_FILE_BYTES).toBe('number');

      await expect(previewPipeline(null)).rejects.toThrow('INVALID_FILE_PATH');
      await expect(previewPipeline({ filePath: '   ' })).rejects.toThrow('INVALID_FILE_PATH');
      await expect(composeFrames([])).rejects.toThrow('NO_FRAMES');

      const img = path.join(tmpRoot, 'preview.png');
      await createPng(img);

      const okRes = await previewPipeline({
        filePath: img,
        actions: null,
        cache: null,
        output: null,
        maxSize: NaN,
      });
      expect(okRes.ok).toBe(true);
      expect(okRes.dataUrl.startsWith('data:image/jpeg;base64,')).toBe(true);

      const symImg = path.join(tmpRoot, 'sym-preview.png');
      fs.symlinkSync(img, symImg);
      await expect(previewPipeline({ filePath: symImg })).rejects.toThrow('UNSUPPORTED_FILE');
    });
  });

  describe('analyzePipeline hardening', () => {
    test('exports MAX_ANALYZE_FILE_BYTES, guards null inputs, and rejects symlinked files', async () => {
      expect(typeof MAX_ANALYZE_FILE_BYTES).toBe('number');
      expect(summarizeSteps(null, null)).toEqual({
        skewAngle: null,
        hasBorder: false,
        isDoublePage: false,
      });

      expect(await analyzePipeline(null)).toEqual({ ok: true, results: [], cancelled: false });
      expect(
        await analyzePipeline({
          files: null,
          actions: null,
          onProgress: null,
          isCancelled: null,
        })
      ).toEqual({ ok: true, results: [], cancelled: false });

      const realImg = path.join(tmpRoot, 'a.png');
      await createPng(realImg);
      const symImg = path.join(tmpRoot, 'sym-a.png');
      fs.symlinkSync(realImg, symImg);

      const res = await analyzePipeline({
        files: [{ absolutePath: symImg, relativePath: 'sym-a.png' }],
        actions: [{ id: 'c1', type: 'crop' }],
      });
      expect(res.ok).toBe(true);
      expect(res.results).toHaveLength(1);
      expect(res.results[0].ok).toBe(false);
    });
  });

  describe('atomicSettings hardening', () => {
    test('exports MAX_SETTINGS_BYTES, tolerates throwing/whitespace paths, and strips prototype keys', () => {
      expect(typeof MAX_SETTINGS_BYTES).toBe('number');

      const throwing = createSettingsStore(() => {
        throw new Error('path error');
      });
      expect(throwing.readSettings()).toEqual({});
      expect(throwing.writeSettings({ a: 1 })).toEqual({});

      const ws = createSettingsStore(() => '   ');
      expect(ws.readSettings()).toEqual({});
      expect(ws.writeSettings({ a: 1 })).toEqual({});

      const settingsFile = path.join(tmpRoot, 'settings.json');
      fs.writeFileSync(
        settingsFile,
        '{"__proto__":{"polluted":true},"constructor":{"bad":1},"safe":42}',
        'utf8'
      );
      const store = createSettingsStore(() => settingsFile);
      const read = store.readSettings();
      expect(Object.prototype.hasOwnProperty.call(read, '__proto__')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(read, 'constructor')).toBe(false);
      expect(read.safe).toBe(42);
    });

    test('readSettings/writeSettings reject symlinks and enforce MAX_SETTINGS_BYTES', () => {
      const target = path.join(tmpRoot, 'outside.json');
      fs.writeFileSync(target, '{"secret":1}', 'utf8');
      const symSettings = path.join(tmpRoot, 'sym-settings.json');
      fs.symlinkSync(target, symSettings);

      const symStore = createSettingsStore(() => symSettings);
      expect(symStore.readSettings()).toEqual({});
      expect(() => symStore.writeSettings({ secret: 999 })).toThrow();
      expect(fs.readFileSync(target, 'utf8')).toBe('{"secret":1}');

      const bigFile = path.join(tmpRoot, 'big-settings.json');
      const bigStore = createSettingsStore(() => bigFile);
      expect(() => bigStore.writeSettings({ blob: 'x'.repeat(MAX_SETTINGS_BYTES + 10) })).toThrow();
    });
  });

  describe('pathValidator hardening', () => {
    test('rejects control chars, broken symlinks, and /Volumes/.. traversal', () => {
      expect(validateDirectory('/tmp/foo\0bar')).toMatchObject({ ok: false, reason: 'invalid_path' });
      expect(validateDirectory('/tmp/foo\nbar')).toMatchObject({ ok: false, reason: 'invalid_path' });
      expect(validateDirectory('/Volumes/../tmp')).toMatchObject({ ok: false, reason: 'invalid_path' });

      const brokenSym = path.join(tmpRoot, 'broken-link');
      fs.symlinkSync(path.join(tmpRoot, 'missing-target'), brokenSym);
      const symRes = validateDirectory(brokenSym);
      expect(symRes.ok).toBe(false);
      expect(symRes.canCreate).toBe(false);
      expect(symRes.reason).toBe('not_directory');
    });
  });
});
