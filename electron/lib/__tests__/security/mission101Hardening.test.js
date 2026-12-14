'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const NcnnBatchRunner = require('../../upscale/NcnnBatchRunner');
const { UpscaleEngine } = require('../../upscale/UpscaleEngine');
const { optimizeUpscaledImage } = require('../../upscale/imageOptimizer');
const {
  isSubPath,
  createSafeTrash,
  trashSourceImagesDir,
} = require('../../workflow/adapters/adapterHelpers');
const { createExportAdapters } = require('../../workflow/adapters/exportAdapters');

describe('Mission 101 Hardening', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm101-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('upscale/NcnnBatchRunner', () => {
    test('uses CSPRNG & mkdtempSync staging (not Math.random) and permits ..-prefixed entries inside baseDir', async () => {
      const src = fs.readFileSync(path.join(__dirname, '../../upscale/NcnnBatchRunner.js'), 'utf8');
      expect(src).toMatch(/crypto\.randomBytes/);
      expect(src).not.toMatch(/Math\.random/);
      expect(src).toMatch(/fs\.mkdtempSync/);
      expect(src).toMatch(/rel\s*!==\s*['"]\.\.['"]\s*&&\s*!rel\.startsWith\(`?\.\./);

      const runner = new NcnnBatchRunner();
      const outsideDir = path.join(tmpDir, 'outside-ncnn');
      fs.mkdirSync(outsideDir, { recursive: true });
      const symOutDir = path.join(tmpDir, 'sym-ncnn-out');
      fs.symlinkSync(outsideDir, symOutDir);

      const srcOut = path.join(tmpDir, 'page.png');
      fs.writeFileSync(srcOut, 'img');
      const fin = await runner.finalizeOutputFile(srcOut, path.join(symOutDir, 'page.png'));
      expect(fin.success).toBe(false);
    });
  });

  describe('upscale/UpscaleEngine', () => {
    test('upscaleBatch rejects symlinked input and symlinked output parent dir', async () => {
      const base = path.join(tmpDir, 'ue');
      const outsideDir = path.join(tmpDir, 'outside-ue');
      fs.mkdirSync(base, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      const realImg = path.join(base, 'real.png');
      fs.writeFileSync(realImg, 'img');
      const outsideImg = path.join(outsideDir, 'ext.png');
      fs.writeFileSync(outsideImg, 'ext');

      const symImg = path.join(base, 'sym.png');
      fs.symlinkSync(outsideImg, symImg);

      const symOutDir = path.join(base, 'sym-out');
      fs.symlinkSync(outsideDir, symOutDir);

      const engine = new UpscaleEngine(tmpDir, tmpDir);
      const res = await engine.upscaleBatch({
        images: [
          { input: symImg, output: path.join(base, 'out1.png') },
          { input: realImg, output: path.join(symOutDir, 'out2.png') },
        ],
        engineId: 'waifu2x',
        modelId: 'waifu2x-cunet',
        useBatchRunner: false,
      });
      expect(res.completed).toBe(0);
      expect(res.failed).toBe(2);
      expect(res.results.every((r) => !r.success && /symlink/i.test(r.error || ''))).toBe(true);
    });
  });

  describe('upscale/imageOptimizer', () => {
    test('uses CSPRNG temp names without Math.random or duplicate strict directive and rejects symlinks', async () => {
      const src = fs.readFileSync(path.join(__dirname, '../../upscale/imageOptimizer.js'), 'utf8');
      expect(src).toMatch(/crypto\.randomBytes/);
      expect(src).not.toMatch(/Math\.random/);
      expect((src.match(/'use strict';/g) || []).length).toBe(1);

      const outsideDir = path.join(tmpDir, 'outside-opt');
      fs.mkdirSync(outsideDir, { recursive: true });
      const realIn = path.join(tmpDir, 'in.png');
      fs.writeFileSync(realIn, 'png');
      const symDir = path.join(tmpDir, 'sym-opt-dir');
      fs.symlinkSync(outsideDir, symDir);

      const res = await optimizeUpscaledImage(realIn, path.join(symDir, 'out.png'), { enabled: false });
      expect(res.success).toBe(false);
    });
  });

  describe('workflow/adapters/adapterHelpers', () => {
    test('permits ..-prefixed child in isSubPath and rejects control chars and symlink targets in trash helpers', async () => {
      const parent = path.join(tmpDir, 'manga-dir');
      fs.mkdirSync(parent, { recursive: true });
      expect(isSubPath(parent, path.join(parent, '..book.cbz'))).toBe(true);
      expect(isSubPath(parent, path.join(tmpDir, 'escape.cbz'))).toBe(false);

      const outsideDir = path.join(tmpDir, 'outside-trash');
      fs.mkdirSync(outsideDir, { recursive: true });
      const keepFile = path.join(outsideDir, 'keep.txt');
      fs.writeFileSync(keepFile, 'KEEP');

      const symFolder = path.join(tmpDir, 'sym-trash-folder');
      fs.symlinkSync(outsideDir, symFolder);

      const safeTrash = createSafeTrash({});
      await expect(safeTrash(`${parent}\r\n`)).rejects.toThrow();
      await expect(safeTrash(symFolder)).rejects.toThrow(/symlink/i);
      expect(fs.existsSync(keepFile)).toBe(true);

      await expect(trashSourceImagesDir(`${parent}\r\n`, [], safeTrash)).rejects.toThrow();
      await expect(trashSourceImagesDir(symFolder, [], safeTrash)).rejects.toThrow(/symlink/i);
    });
  });

  describe('workflow/adapters/exportAdapters', () => {
    test('uses CSPRNG temp CBZ paths and blocks control chars & symlinked dirs/files across all export adapters', async () => {
      const src = fs.readFileSync(
        path.join(__dirname, '../../workflow/adapters/exportAdapters.js'),
        'utf8'
      );
      expect(src).toMatch(/crypto\.randomBytes/);

      const adapters = createExportAdapters({
        ipc_context: {},
        safeTrashFolderOrFile: jest.fn(async () => true),
      });

      const realImgDir = path.join(tmpDir, 'real-imgs');
      const outsideDir = path.join(tmpDir, 'outside-exp');
      fs.mkdirSync(realImgDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(realImgDir, '001.jpg'), 'img');

      const symImgDir = path.join(tmpDir, 'sym-imgs');
      fs.symlinkSync(realImgDir, symImgDir);
      const symOutDir = path.join(tmpDir, 'sym-out');
      fs.symlinkSync(outsideDir, symOutDir);

      // Control chars before .trim()
      await expect(
        adapters.export_cbz({ data: {} }, { images_dir: `${realImgDir}\r\n` })
      ).rejects.toThrow();

      // Symlinked images_dir & outputDir rejected cleanly
      await expect(
        adapters.export_cbz({ data: { outputDir: symOutDir } }, { images_dir: realImgDir, mangaTitle: 'M' })
      ).rejects.toThrow(/symlink/i);
      await expect(
        adapters.export_pdf({ data: { outputDir: outsideDir } }, { images_dir: symImgDir, mangaTitle: 'M' })
      ).rejects.toThrow(/symlink/i);
      await expect(
        adapters.export_epub({ data: { outputDir: symOutDir } }, { images_dir: realImgDir, mangaTitle: 'M' })
      ).rejects.toThrow(/symlink/i);
      await expect(
        adapters.export_mobi({ data: { outputDir: symOutDir } }, { images_dir: realImgDir, mangaTitle: 'M' })
      ).rejects.toThrow(/symlink/i);
      await expect(
        adapters.convert_book({ data: { outputDir: symOutDir, targetFormat: 'epub' } }, { images_dir: realImgDir })
      ).rejects.toThrow(/symlink/i);
    });
  });
});
