'use strict';

const fs = require('fs');
const fsp = require('fs').promises;
const os = require('os');
const path = require('path');

const mockHandlers = new Map();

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

const scanImagesMod = require('../../export/image/pipeline/scanImages');
const previewPipelineMod = require('../../export/image/pipeline/previewPipeline');
const runPipelineMod = require('../../export/image/pipeline/runPipeline');
const { tryInstallSharpForWindows, resetSharpCache } = require('../../shared/checkSharp');
const { listChapterImageFiles } = require('../../library/listChapterImageFiles');
const { registerImagePipelineIpc } = require('../../../ipc/imagePipeline');

describe('Mission 122 Hardening', () => {
  let tmpDir;

  beforeEach(() => {
    mockHandlers.clear();
    resetSharpCache();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm122-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('ipc/imagePipeline', () => {
    test('rejects symlinked sourceDir, symlinked preview filePath, and symlinked parent outputDir upfront', async () => {
      const outside = path.join(tmpDir, 'outside-pipe');
      fs.mkdirSync(outside, { recursive: true });
      const outsideImg = path.join(outside, 'a.png');
      fs.writeFileSync(outsideImg, 'png');
      const symDir = path.join(tmpDir, 'sym-pipe-dir');
      fs.symlinkSync(outside, symDir);
      const symImg = path.join(tmpDir, 'sym-pipe.png');
      fs.symlinkSync(outsideImg, symImg);

      const scanSpy = jest.spyOn(scanImagesMod, 'scanPipelineImages').mockResolvedValue({ ok: true, images: [] });
      const prevSpy = jest.spyOn(previewPipelineMod, 'previewPipeline').mockResolvedValue({ ok: true });
      const runSpy = jest.spyOn(runPipelineMod, 'runPipeline').mockResolvedValue({ ok: true });

      registerImagePipelineIpc({ getMainWindow: () => null });

      const scanRes = await mockHandlers.get('imagePipeline:scan')({}, { sourceDir: symDir });
      expect(scanRes.ok).toBe(false);
      expect(scanSpy).not.toHaveBeenCalled();

      const prevRes = await mockHandlers.get('imagePipeline:preview')({}, { filePath: symImg, actions: [] });
      expect(prevRes.ok).toBe(false);
      expect(prevSpy).not.toHaveBeenCalled();

      const runRes = await mockHandlers.get('imagePipeline:run')(
        {},
        { files: [], actions: [], output: { inPlace: false, outputDir: path.join(symDir, 'new-out') } }
      );
      expect(runRes.ok).toBe(false);
      expect(runSpy).not.toHaveBeenCalled();
    });
  });

  describe('shared/checkSharp', () => {
    test('refuses symlinked userDataDir without writing .sharp-install-attempted into symlink target', async () => {
      const appRoot = path.join(tmpDir, 'app-root');
      fs.mkdirSync(appRoot, { recursive: true });
      fs.writeFileSync(path.join(appRoot, 'package.json'), '{"name":"test"}');

      const outsideUserData = path.join(tmpDir, 'outside-userdata');
      fs.mkdirSync(outsideUserData, { recursive: true });
      const symUserData = path.join(tmpDir, 'sym-userdata');
      fs.symlinkSync(outsideUserData, symUserData);

      const npmSpy = jest.fn();
      const installed = await tryInstallSharpForWindows({
        platform: 'win32',
        appRoot,
        requireSharp: () => {
          throw new Error('missing sharp');
        },
        getUserDataDir: () => symUserData,
        runNpmInstall: npmSpy,
      });

      expect(installed).toBe(false);
      expect(npmSpy).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(outsideUserData, '.sharp-install-attempted'))).toBe(false);
    });
  });

  describe('shared/pdfToPng', () => {
    test('writes output PNGs with exclusive wx flag and mode 0600, and refuses regular-file outputDir', async () => {
      const outDir = path.join(tmpDir, 'pdf-out');
      fs.mkdirSync(outDir, { recursive: true });
      const regOutRace = path.join(tmpDir, 'reg-pdf-out-race');

      const writeSpy = jest.spyOn(fsp, 'writeFile');

      await jest.isolateModulesAsync(async () => {
        jest.unstable_mockModule('pdfjs-dist/legacy/build/pdf.mjs', () => ({
          GlobalWorkerOptions: { workerSrc: 'mock' },
          getDocument: () => ({
            promise: (async () => {
              if (!fs.existsSync(regOutRace)) {
                fs.writeFileSync(regOutRace, 'not-a-dir');
              }
              return {
                numPages: 1,
                getPage: async () => ({
                  getViewport: () => ({ width: 8, height: 8 }),
                  render: () => ({ promise: Promise.resolve() }),
                  cleanup: () => {},
                  rotate: 0,
                }),
                cleanup: async () => {},
                destroy: async () => {},
              };
            })(),
          }),
        }));
        jest.doMock('@napi-rs/canvas', () => ({
          createCanvas: () => ({
            getContext: () => ({}),
            toBuffer: () => Buffer.from('mock-png'),
          }),
        }));

        const { pdfToPng } = require('../../shared/pdfToPng');
        await expect(
          pdfToPng(Buffer.from('%PDF-1.4\n%%EOF'), { outputFolder: regOutRace })
        ).rejects.toThrow(/symlink|non-directory/i);

        const pages = await pdfToPng(Buffer.from('%PDF-1.4\n%%EOF'), { outputFolder: outDir });
        expect(pages).toHaveLength(1);
        expect(writeSpy).toHaveBeenCalledWith(
          expect.stringMatching(/_page_1\.png$/),
          expect.any(Buffer),
          expect.objectContaining({ flag: 'wx', mode: 0o600 })
        );
      });
    });
  });

  describe('library/listChapterImageFiles', () => {
    test('ignores symlinked image files even if readdir Dirent omits symlink flag', () => {
      const chapDir = path.join(tmpDir, 'chap-1');
      fs.mkdirSync(chapDir, { recursive: true });
      const outsideImg = path.join(tmpDir, 'outside.jpg');
      fs.writeFileSync(outsideImg, 'img');
      const symImg = path.join(chapDir, '001.jpg');
      fs.symlinkSync(outsideImg, symImg);

      const origReaddir = fs.readdirSync;
      jest.spyOn(fs, 'readdirSync').mockImplementation((p, opts) => {
        if (path.resolve(String(p)) === path.resolve(chapDir) && opts?.withFileTypes) {
          return [{
            name: '001.jpg',
            isFile: () => true,
            isSymbolicLink: () => false,
          }];
        }
        return origReaddir.call(fs, p, opts);
      });

      const res = listChapterImageFiles(chapDir);
      expect(res.ok).toBe(true);
      expect(res.files).toEqual([]);
    });
  });

  describe('reader/listArchivesInDirectory', () => {
    test('rejects archive paths inside symlinked intermediate subdirectories', async () => {
      const rootDir = path.join(tmpDir, 'arc-root');
      fs.mkdirSync(rootDir, { recursive: true });
      const outsideDir = path.join(tmpDir, 'outside-arc');
      fs.mkdirSync(outsideDir, { recursive: true });
      const outsidePdf = path.join(outsideDir, 'book.pdf');
      fs.writeFileSync(outsidePdf, '%PDF-1.4\n%%EOF');
      const symSub = path.join(rootDir, 'sym-sub');
      fs.symlinkSync(outsideDir, symSub);

      await jest.isolateModulesAsync(async () => {
        jest.doMock('fast-glob', () => jest.fn(async () => [path.join(symSub, 'book.pdf')]));
        const { listArchivesInDirectory } = require('../../reader/listArchivesInDirectory');
        const res = await listArchivesInDirectory(rootDir);
        expect(res.ok).toBe(true);
        expect(res.files).toEqual([]);
      });
    });
  });
});
