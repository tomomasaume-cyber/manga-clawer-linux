'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const mockHandlers = new Map();
const mockShowOpenDialog = jest.fn(async () => ({ canceled: true, filePaths: [] }));
const mockShowSaveDialog = jest.fn(async () => ({ canceled: true, filePath: '' }));
const mockShellOpenPath = jest.fn(async () => '');
const mockTrashItem = jest.fn(async () => {});

const mockTmpRoot = os.tmpdir();

jest.mock('electron', () => ({
  app: {
    getPath: jest.fn(() => mockTmpRoot),
  },
  ipcMain: {
    handle: jest.fn((ch, fn) => mockHandlers.set(ch, fn)),
    removeHandler: jest.fn((ch) => mockHandlers.delete(ch)),
  },
  dialog: {
    showOpenDialog: (...args) => mockShowOpenDialog(...args),
    showSaveDialog: (...args) => mockShowSaveDialog(...args),
  },
  shell: {
    openPath: (...args) => mockShellOpenPath(...args),
    trashItem: (...args) => mockTrashItem(...args),
  },
}));

const mockAutoProcess = jest.fn(async () => {});
const mockScanImagesRecursive = jest.fn(() => ['a.jpg']);
jest.mock('../../translate/AutoProcessor', () => {
  const Ctor = jest.fn().mockImplementation(() => ({
    isProcessing: false,
    stats: null,
    process: (...args) => mockAutoProcess(...args),
    cancel: jest.fn(),
  }));
  Ctor.scanImagesRecursive = (...args) => mockScanImagesRecursive(...args);
  return Ctor;
});

jest.mock('../../translate/TranslateSettings', () => ({
  loadSettings: jest.fn(() => ({ autoProcessing: {} })),
}));

jest.mock('../../translate/StudioSession', () => ({
  listProjects: jest.fn(() => []),
  createProject: jest.fn(),
  switchProject: jest.fn(),
  renameProject: jest.fn(),
  deleteProject: jest.fn(),
  saveSession: jest.fn(),
  loadSession: jest.fn(),
  clearSession: jest.fn(),
  hasSession: jest.fn(),
  deletePageBlobs: jest.fn(),
}));

const mockExportPdf = jest.fn(async () => []);
jest.mock('../../export/exportPdf', () => ({
  exportChaptersToPdf: (...args) => mockExportPdf(...args),
}));

const mockExportCbz = jest.fn(async () => []);
jest.mock('../../export/exportCbz', () => ({
  exportChaptersToCbz: (...args) => mockExportCbz(...args),
  estimateSizeSplitCbzExport: jest.fn(() => ({ ok: true })),
}));

const mockCombineCbz = jest.fn(async () => ({ ok: true }));
jest.mock('../../export/combineCbz', () => ({
  combineCbz: (...args) => mockCombineCbz(...args),
}));

const mockSplitCbz = jest.fn(async () => ({ ok: true }));
jest.mock('../../export/splitCbz', () => ({
  splitCbz: (...args) => mockSplitCbz(...args),
}));

const mockConvertImages = jest.fn(async (opts) => opts);
jest.mock('../../export/image/convertFolderImages', () => ({
  scanImageFolder: jest.fn(async () => ({ ok: true, images: [], skipped: [] })),
  convertFolderImages: (...args) => mockConvertImages(...args),
  requestCancelConvertFolderImages: jest.fn(),
  resetConvertFolderImagesCancel: jest.fn(),
}));

const mockSplitDouble = jest.fn(async (opts) => opts);
jest.mock('../../export/image/splitDoublePage', () => ({
  scanForSplit: jest.fn(async (opts) => opts),
  splitDoublePages: (...args) => mockSplitDouble(...args),
  requestCancelSplitDoublePages: jest.fn(),
}));

const mockPreviewDeskew = jest.fn(async (p, angle) => ({ ok: true, p, angle }));
jest.mock('../../export/image/deskewImage', () => ({
  scanForDeskew: jest.fn(async () => ({ ok: true, images: [] })),
  deskewBatch: jest.fn(async () => ({ ok: true })),
  previewDeskew: (...args) => mockPreviewDeskew(...args),
  requestCancelDeskew: jest.fn(),
}));

const mockPreviewCrop = jest.fn(async () => ({ ok: true }));
jest.mock('../../export/image/cropImage', () => ({
  scanForCrop: jest.fn(async () => ({ ok: true, images: [] })),
  cropBatch: jest.fn(async () => ({ ok: true })),
  previewCrop: (...args) => mockPreviewCrop(...args),
  requestCancelCrop: jest.fn(),
}));

const { registerModelsIpc } = require('../../../ipc/translate/modelsIpc');
const { registerSessionAndAutoIpc } = require('../../../ipc/translate/sessionAndAutoIpc');
const { registerPdfIpc } = require('../../../ipc/export/pdfIpc');
const { registerCbzIpc } = require('../../../ipc/export/cbzIpc');
const { registerImageToolsIpc } = require('../../../ipc/export/imageToolsIpc');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Mission 75 — Translate & Export IPC Hardening', () => {
  const tempDirs = [];

  beforeEach(() => {
    mockHandlers.clear();
    mockShowOpenDialog.mockReset().mockResolvedValue({ canceled: true, filePaths: [] });
    mockShowSaveDialog.mockReset().mockResolvedValue({ canceled: true, filePath: '' });
    mockShellOpenPath.mockReset().mockResolvedValue('');
    mockTrashItem.mockReset().mockResolvedValue();
    mockAutoProcess.mockClear();
    mockScanImagesRecursive.mockClear();
    mockExportPdf.mockReset().mockResolvedValue([]);
    mockExportCbz.mockReset().mockResolvedValue([]);
    mockCombineCbz.mockReset().mockResolvedValue({ ok: true });
    mockSplitCbz.mockReset().mockResolvedValue({ ok: true });
    mockConvertImages.mockClear();
    mockSplitDouble.mockClear();
    mockPreviewDeskew.mockClear();
    mockPreviewCrop.mockClear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    while (tempDirs.length) {
      const d = tempDirs.pop();
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch (_) {}
    }
  });

  describe('modelsIpc hardening', () => {
    test('blocks traversal/NUL modelIds and targetFilenames, symlink model imports, and symlink openModelFolder escapes', async () => {
      const modelDir = makeTempDir('m75-models-');
      const outside = makeTempDir('m75-models-out-');
      tempDirs.push(modelDir, outside);

      const outsideFile = path.join(outside, 'evil.onnx');
      fs.writeFileSync(outsideFile, 'onnx');
      const symOnnx = path.join(modelDir, 'sym.onnx');
      fs.symlinkSync(outsideFile, symOnnx);
      fs.symlinkSync(outside, path.join(modelDir, 'sym-model'));

      const mm = {
        modelDir,
        listRegisteredModels: jest.fn(() => []),
        downloadModel: jest.fn(async () => {}),
        cancelDownload: jest.fn(),
        deleteModel: jest.fn(async () => {}),
        getModelInfo: jest.fn(() => ({ id: 'det', name: 'Det' })),
        importModelFile: jest.fn(async () => ({})),
      };

      registerModelsIpc({
        getModelManager: () => mm,
        getMainWindow: () => null,
        getWebContents: () => null,
      });

      expect(await mockHandlers.get('translate:downloadModel')({}, { modelId: '../evil' })).toMatchObject({ success: false });
      expect(await mockHandlers.get('translate:cancelModelDownload')({}, { modelId: 'a/b' })).toMatchObject({ success: false });
      expect(await mockHandlers.get('translate:deleteModel')({}, { modelId: 'det\0x' })).toMatchObject({ success: false });
      expect(mm.downloadModel).not.toHaveBeenCalled();
      expect(mm.cancelDownload).not.toHaveBeenCalled();
      expect(mm.deleteModel).not.toHaveBeenCalled();

      // Traversal targetFilename blocked
      expect(
        await mockHandlers.get('translate:importModelFile')({}, { modelId: 'det', targetFilename: '../../evil.onnx' })
      ).toMatchObject({ success: false });

      // Symlinked file selected from dialog blocked
      mockShowOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [symOnnx] });
      expect(
        await mockHandlers.get('translate:importModelFile')({}, { modelId: 'det', targetFilename: 'det.onnx' })
      ).toMatchObject({ success: false });
      expect(mm.importModelFile).not.toHaveBeenCalled();

      // Symlinked model folder escape blocked
      expect(
        await mockHandlers.get('translate:openModelFolder')({}, { modelId: 'sym-model' })
      ).toMatchObject({ success: false });
      expect(mockShellOpenPath).not.toHaveBeenCalled();
    });
  });

  describe('sessionAndAutoIpc hardening', () => {
    test('blocks relative/NUL/symlink folder scanning & auto-processing, root outputDir, and strips __proto__ options', async () => {
      const dir = makeTempDir('m75-auto-');
      const outside = makeTempDir('m75-auto-out-');
      tempDirs.push(dir, outside);

      const inDir = path.join(dir, 'in');
      const outDir = path.join(dir, 'out');
      fs.mkdirSync(inDir);
      fs.mkdirSync(outDir);
      const symDir = path.join(dir, 'sym');
      fs.symlinkSync(outside, symDir);

      let activeAuto = null;
      registerSessionAndAutoIpc({
        getPipeline: () => ({}),
        getMainWindow: () => null,
        getWebContents: () => null,
        getAutoProcessor: () => activeAuto,
        setAutoProcessor: (p) => {
          activeAuto = p;
        },
      });

      // Scan rejects relative / NUL / symlink
      expect(await mockHandlers.get('translate:scanFolderImages')({}, { folderPath: './rel' })).toEqual({ images: [], count: 0 });
      expect(await mockHandlers.get('translate:scanFolderImages')({}, { folderPath: `${inDir}\0` })).toEqual({ images: [], count: 0 });
      expect(await mockHandlers.get('translate:scanFolderImages')({}, { folderPath: symDir })).toEqual({ images: [], count: 0 });
      expect(mockScanImagesRecursive).not.toHaveBeenCalled();

      // startAutoProcess blocks relative / root / symlink
      expect(await mockHandlers.get('translate:startAutoProcess')({}, { inputDir: './in', outputDir: outDir })).toMatchObject({ success: false });
      expect(await mockHandlers.get('translate:startAutoProcess')({}, { inputDir: inDir, outputDir: '/' })).toMatchObject({ success: false });
      expect(await mockHandlers.get('translate:startAutoProcess')({}, { inputDir: symDir, outputDir: outDir })).toMatchObject({ success: false });

      // Valid dirs + polluted options JSON strips __proto__
      const pollutedOptions = JSON.parse('{"__proto__":{"polluted":"yes"},"quality":90,"autoProcessing":{"constructor":"bad","keep":true}}');
      const okRes = await mockHandlers.get('translate:startAutoProcess')({}, {
        inputDir: inDir,
        outputDir: outDir,
        options: pollutedOptions,
      });
      expect(okRes.success).toBe(true);
      const passedSettings = mockAutoProcess.mock.calls[0][2];
      expect(Object.prototype.hasOwnProperty.call(passedSettings, '__proto__')).toBe(false);
      expect({}.polluted).toBeUndefined();
      expect(passedSettings.quality).toBe(90);
      expect(passedSettings.autoProcessing.keep).toBe(true);
    });
  });

  describe('pdfIpc hardening', () => {
    test('rejects relative/NUL/symlink paths and clamps rotateThreshold', async () => {
      const dir = makeTempDir('m75-pdf-');
      const outside = makeTempDir('m75-pdf-out-');
      tempDirs.push(dir, outside);
      const symManga = path.join(dir, 'sym-manga');
      fs.symlinkSync(outside, symManga);

      registerPdfIpc({
        getMainWindow: () => null,
        getChapterFolderSettings: () => ({}),
        materializeIfSession: async () => ({ ok: true, materialized: false, cleanup: async () => {} }),
      });

      expect(
        await mockHandlers.get('manga:exportpdf')({}, {
          absoluteMangaDir: './rel-manga',
          mode: 'singleVolume',
          chapters: [{ title: 'Ch 1' }],
        })
      ).toMatchObject({ ok: false });

      expect(
        await mockHandlers.get('manga:exportPdfFromDir')({}, {
          mangaDir: symManga,
          mode: 'singleVolume',
          chapters: [{ title: 'Ch 1' }],
        })
      ).toMatchObject({ ok: false });

      await mockHandlers.get('manga:exportpdf')({}, {
        absoluteMangaDir: dir,
        outputDir: dir,
        mode: 'sizeSplit',
        rotateThreshold: 999,
        chapters: [{ title: 'Ch 1' }],
      });
      expect(mockExportPdf.mock.calls[0][0].rotateThreshold).toBe(5);
    });
  });

  describe('cbzIpc hardening', () => {
    test('blocks traversal output names, symlinks, non-cbz files, and excessive combine inputs', async () => {
      const dir = makeTempDir('m75-cbz-');
      const outside = makeTempDir('m75-cbz-out-');
      tempDirs.push(dir, outside);

      const c1 = path.join(dir, 'a.cbz');
      const c2 = path.join(dir, 'b.cbz');
      const extCbz = path.join(outside, 'secret.cbz');
      const symCbz = path.join(dir, 'sym.cbz');
      const exeFile = path.join(dir, 'bad.exe');
      fs.writeFileSync(c1, '1');
      fs.writeFileSync(c2, '2');
      fs.writeFileSync(extCbz, 's');
      fs.writeFileSync(exeFile, 'x');
      fs.symlinkSync(extCbz, symCbz);

      registerCbzIpc({
        getMainWindow: () => null,
        getChapterFolderSettings: () => ({}),
        materializeIfSession: async () => ({ ok: true, materialized: false, cleanup: async () => {} }),
      });

      expect(await mockHandlers.get('manga:combineCbz')({}, { inputFiles: [c1, symCbz], outputDir: dir })).toMatchObject({ ok: false });
      expect(await mockHandlers.get('manga:combineCbz')({}, { inputFiles: [c1, exeFile], outputDir: dir })).toMatchObject({ ok: false });
      expect(
        await mockHandlers.get('manga:combineCbz')({}, { inputFiles: [c1, c2], outputDir: dir, outputFileName: '../evil.cbz' })
      ).toMatchObject({ ok: false });
      expect(
        await mockHandlers.get('manga:combineCbz')({}, { inputFiles: new Array(505).fill(c1), outputDir: dir })
      ).toMatchObject({ ok: false });

      expect(await mockHandlers.get('manga:splitCbz')({}, { inputFile: symCbz, outputDir: dir })).toMatchObject({ ok: false });
      expect(
        await mockHandlers.get('manga:splitCbz')({}, { inputFile: c1, outputDir: dir, outputBaseName: 'sub/evil' })
      ).toMatchObject({ ok: false });
      expect(mockCombineCbz).not.toHaveBeenCalled();
      expect(mockSplitCbz).not.toHaveBeenCalled();
    });
  });

  describe('imageToolsIpc hardening', () => {
    test('validates paths/formats, protects trashItem against root/symlinks, and clamps split/deskew params', async () => {
      const dir = makeTempDir('m75-img-');
      const outside = makeTempDir('m75-img-out-');
      tempDirs.push(dir, outside);

      const secret = path.join(outside, 'keep.png');
      const symImg = path.join(dir, 'sym.png');
      fs.writeFileSync(secret, 'x');
      fs.symlinkSync(secret, symImg);

      registerImageToolsIpc({ getMainWindow: () => null });

      const badConv = await mockHandlers.get('manga:convertImages')({}, { sourceDir: './rel' });
      expect(badConv.ok).toBe(false);

      const resConv = await mockHandlers.get('manga:convertImages')({}, {
        sourceDir: dir,
        outputDir: dir,
        targetFormat: 'exe',
      });
      expect(resConv.targetFormat).toBe('png');
      await resConv.trashItem('/');
      await resConv.trashItem(symImg);
      expect(mockTrashItem).not.toHaveBeenCalled();

      const resSplit = await mockHandlers.get('manga:splitDoublePages')({}, {
        sourceDir: dir,
        outputDir: dir,
        minWidth: 10,
        ratioThreshold: 100,
        maxDepth: 500,
        outputFormat: 'svg',
      });
      expect(resSplit.minWidth).toBe(100);
      expect(resSplit.ratioThreshold).toBe(10);
      expect(resSplit.maxDepth).toBe(16);
      expect(resSplit.outputFormat).toBe('original');

      expect(await mockHandlers.get('manga:previewDeskew')({}, { imagePath: './rel.png', angle: 120 })).toMatchObject({ ok: false });
      const prevOk = await mockHandlers.get('manga:previewDeskew')({}, { imagePath: path.join(dir, 'p.png'), angle: 120 });
      expect(prevOk.angle).toBe(45);
      expect(await mockHandlers.get('manga:previewCrop')({}, { imagePath: `${dir}/p\0.png` })).toMatchObject({ ok: false });
      expect(mockPreviewCrop).not.toHaveBeenCalled();
    });
  });
});
