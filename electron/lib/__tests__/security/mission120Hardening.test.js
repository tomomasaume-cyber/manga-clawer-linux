'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const mockHandlers = new Map();
const mockTrashItem = jest.fn(async () => {});

jest.mock(
  'electron',
  () => ({
    app: {
      getPath: jest.fn(() => require('os').tmpdir()),
    },
    dialog: {
      showOpenDialog: jest.fn(async () => ({ canceled: true, filePaths: [] })),
      showSaveDialog: jest.fn(async () => ({ canceled: true, filePath: '' })),
    },
    shell: {
      trashItem: (...args) => mockTrashItem(...args),
      openPath: jest.fn(async () => ''),
    },
    ipcMain: {
      handle: jest.fn((channel, fn) => {
        mockHandlers.set(channel, fn);
      }),
      removeHandler: jest.fn((channel) => {
        mockHandlers.delete(channel);
      }),
    },
  }),
  { virtual: true }
);

const {
  ensureChapterPdfRenderedAsPngPages,
  CHAPTER_PDF_RASTER_SUBDIR,
} = require('../../library/ensureChapterPdfRenderedAsPngPages');
const pdfToPngMod = require('../../shared/pdfToPng');
const convertImagesMod = require('../../export/image/convertFolderImages');
const exportPdfMod = require('../../export/exportPdf');
const exportCbzMod = require('../../export/exportCbz');
const combineCbzMod = require('../../export/combineCbz');
const { registerImageToolsIpc } = require('../../../ipc/export/imageToolsIpc');
const { registerPdfIpc } = require('../../../ipc/export/pdfIpc');
const { registerCbzIpc } = require('../../../ipc/export/cbzIpc');
const { registerSessionAndAutoIpc } = require('../../../ipc/translate/sessionAndAutoIpc');

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108020000009001'
    + '2e00000000c4944415478016360f8cfc00000000200016e0221800000000049454e44ae426082',
  'hex'
);

describe('Mission 120 Hardening', () => {
  let tmpDir;

  beforeEach(() => {
    mockHandlers.clear();
    mockTrashItem.mockClear();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm120-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('library/ensureChapterPdfRenderedAsPngPages', () => {
    test('returns clean error if raster_dir becomes regular file and aborts atomic write on pre-rename symlink race', async () => {
      const chapDir1 = path.join(tmpDir, 'chap-reg-raster');
      fs.mkdirSync(chapDir1, { recursive: true });
      fs.writeFileSync(path.join(chapDir1, 'doc.pdf'), '%PDF-1.4\n%%EOF');
      const rasterPath = path.join(chapDir1, CHAPTER_PDF_RASTER_SUBDIR);

      jest.spyOn(pdfToPngMod, 'pdfToPng').mockImplementation(async (_pdf, opts) => {
        if (opts?.returnMetadataOnly) {
          fs.writeFileSync(rasterPath, 'not-a-dir');
          return [{ pageNumber: 1 }];
        }
        return [{ pageNumber: 1, content: TINY_PNG }];
      });

      const resReg = await ensureChapterPdfRenderedAsPngPages(chapDir1);
      expect(resReg.ok).toBe(false);
      expect(resReg.error).toBeTruthy();

      const chapDir2 = path.join(tmpDir, 'chap-race-sym');
      fs.mkdirSync(chapDir2, { recursive: true });
      fs.writeFileSync(path.join(chapDir2, 'doc.pdf'), '%PDF-1.4\n%%EOF');
      const outsidePng = path.join(tmpDir, 'outside.png');
      fs.writeFileSync(outsidePng, 'keep-outside-png', 'utf8');
      const targetPng = path.join(chapDir2, CHAPTER_PDF_RASTER_SUBDIR, '001.png');

      jest.restoreAllMocks();
      jest.spyOn(pdfToPngMod, 'pdfToPng').mockImplementation(async (_pdf, opts) => {
        if (opts?.returnMetadataOnly) return [{ pageNumber: 1 }];
        return [{ pageNumber: 1, content: TINY_PNG }];
      });
      const origWrite = fs.writeFileSync;
      jest.spyOn(fs, 'writeFileSync').mockImplementation((p, data, opts) => {
        origWrite.call(fs, p, data, opts);
        if (typeof p === 'string' && p.startsWith(`${targetPng}.part-`) && !fs.existsSync(targetPng)) {
          fs.symlinkSync(outsidePng, targetPng);
        }
      });

      await expect(ensureChapterPdfRenderedAsPngPages(chapDir2)).rejects.toThrow(/symlink/i);
      expect(fs.readFileSync(outsidePng, 'utf8')).toBe('keep-outside-png');
      const leftover = fs.readdirSync(path.dirname(targetPng)).filter((n) => n.includes('.part-'));
      expect(leftover).toEqual([]);
    });
  });

  describe('ipc/export/imageToolsIpc', () => {
    test('rejects symlinked sourceDir and blocks symlinked parent in trashItem callback', async () => {
      const outsideDir = path.join(tmpDir, 'outside-img-tools');
      fs.mkdirSync(outsideDir, { recursive: true });
      const symDir = path.join(tmpDir, 'sym-img-dir');
      fs.symlinkSync(outsideDir, symDir);
      const victim = path.join(outsideDir, 'a.png');
      fs.writeFileSync(victim, TINY_PNG);

      const convertSpy = jest.spyOn(convertImagesMod, 'convertFolderImages').mockImplementation(async (opts) => {
        await opts.trashItem(path.join(symDir, 'a.png'));
        return { ok: true, converted: 0, skipped: 0, failed: 0, cancelled: false, errors: [], warnings: [] };
      });

      registerImageToolsIpc({ getMainWindow: () => null });

      const scanRes = await mockHandlers.get('manga:scanImageFolder')({}, { sourceDir: symDir });
      expect(scanRes.ok).toBe(false);

      const convRes = await mockHandlers.get('manga:convertImages')(
        {},
        { sourceDir: symDir, sameAsSource: true, targetFormat: 'png', moveOriginalsToTrash: true }
      );
      expect(convRes.ok).toBe(false);
      expect(convertSpy).not.toHaveBeenCalled();
    });
  });

  describe('ipc/export/pdfIpc', () => {
    test('rejects symlinked outputDir upfront before calling exportChaptersToPdf', async () => {
      const realDir = path.join(tmpDir, 'real-pdf-base');
      fs.mkdirSync(realDir, { recursive: true });
      const outsideOut = path.join(tmpDir, 'outside-pdf-out');
      fs.mkdirSync(outsideOut, { recursive: true });
      const symOut = path.join(tmpDir, 'sym-pdf-out');
      fs.symlinkSync(outsideOut, symOut);

      const pdfSpy = jest.spyOn(exportPdfMod, 'exportChaptersToPdf').mockResolvedValue([]);
      registerPdfIpc({
        getMainWindow: () => null,
        materializeIfSession: async () => ({ ok: true, materialized: false, cleanup: async () => {} }),
      });

      const res = await mockHandlers.get('manga:exportpdf')(
        {},
        {
          baseSaveDir: realDir,
          mangaTitle: 'Test',
          mode: 'singleVolume',
          outputDir: symOut,
          chapters: [{ title: 'Ch 1' }],
        }
      );
      expect(res.ok).toBe(false);
      expect(pdfSpy).not.toHaveBeenCalled();
    });
  });

  describe('ipc/export/cbzIpc', () => {
    test('rejects missing inputFiles in manga:combineCbz and symlinked outputDir in manga:exportCbz', async () => {
      const realDir = path.join(tmpDir, 'real-cbz-base');
      fs.mkdirSync(realDir, { recursive: true });
      const outsideOut = path.join(tmpDir, 'outside-cbz-out');
      fs.mkdirSync(outsideOut, { recursive: true });
      const symOut = path.join(tmpDir, 'sym-cbz-out');
      fs.symlinkSync(outsideOut, symOut);

      const cbzSpy = jest.spyOn(exportCbzMod, 'exportChaptersToCbz').mockResolvedValue([]);
      const combineSpy = jest.spyOn(combineCbzMod, 'combineCbz').mockResolvedValue({ ok: true });

      registerCbzIpc({
        getMainWindow: () => null,
        materializeIfSession: async () => ({ ok: true, materialized: false, cleanup: async () => {} }),
      });

      const combineRes = await mockHandlers.get('manga:combineCbz')(
        {},
        {
          inputFiles: [path.join(realDir, 'missing1.cbz'), path.join(realDir, 'missing2.cbz')],
          outputDir: realDir,
        }
      );
      expect(combineRes.ok).toBe(false);
      expect(combineSpy).not.toHaveBeenCalled();

      const exportRes = await mockHandlers.get('manga:exportCbz')(
        {},
        {
          baseSaveDir: realDir,
          mangaTitle: 'Test',
          mode: 'singleVolume',
          outputDir: symOut,
          chapters: [{ title: 'Ch 1' }],
        }
      );
      expect(exportRes.ok).toBe(false);
      expect(cbzSpy).not.toHaveBeenCalled();
    });
  });

  describe('ipc/translate/sessionAndAutoIpc', () => {
    test('rejects outputDir under symlinked parent directory in translate:startAutoProcess', async () => {
      const inDir = path.join(tmpDir, 'auto-in');
      fs.mkdirSync(inDir, { recursive: true });
      const outsideDir = path.join(tmpDir, 'outside-auto');
      fs.mkdirSync(outsideDir, { recursive: true });
      const symParent = path.join(tmpDir, 'sym-auto-parent');
      fs.symlinkSync(outsideDir, symParent);

      registerSessionAndAutoIpc({
        getPipeline: () => ({}),
        getMainWindow: () => null,
        getWebContents: () => null,
        getAutoProcessor: () => null,
        setAutoProcessor: () => {},
      });

      const res = await mockHandlers.get('translate:startAutoProcess')(
        {},
        { inputDir: inDir, outputDir: path.join(symParent, 'new-subdir') }
      );
      expect(res.success).toBe(false);
    });
  });
});
