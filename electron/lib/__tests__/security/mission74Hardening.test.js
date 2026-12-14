'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const mockHandlers = new Map();
const mockShowOpenDialog = jest.fn(async () => ({ canceled: true, filePaths: [] }));
const mockShowSaveDialog = jest.fn(async () => ({ canceled: true, filePath: '' }));
const mockTrashItem = jest.fn(async () => {});

jest.mock('electron', () => ({
  ipcMain: {
    handle: jest.fn((ch, fn) => mockHandlers.set(ch, fn)),
    removeHandler: jest.fn((ch) => mockHandlers.delete(ch)),
  },
  dialog: {
    showOpenDialog: (...args) => mockShowOpenDialog(...args),
    showSaveDialog: (...args) => mockShowSaveDialog(...args),
  },
  shell: {
    trashItem: (...args) => mockTrashItem(...args),
  },
}));

const ipcGuards = require('../../../ipc/ipcGuards');
const exportHelpers = require('../../../ipc/export/helpers');
const { registerRenameIpc } = require('../../../ipc/export/renameIpc');
const { registerKindleIpc } = require('../../../ipc/kindle');
const { registerImagePipelineIpc } = require('../../../ipc/imagePipeline');

const mockApplyRenamePlan = jest.fn(async (opts) => opts);
const mockApplyUndoOps = jest.fn(async (opts) => opts);
jest.mock('../../export/rename', () => ({
  scanRenameTree: jest.fn(() => ({ ok: true, entries: [] })),
  buildRenamePlan: jest.fn(() => ({ ok: true, ops: [], unchangedCount: 0, blocked: [] })),
  applyRenamePlan: (...args) => mockApplyRenamePlan(...args),
  applyUndoOps: (...args) => mockApplyUndoOps(...args),
  requestCancelRename: jest.fn(),
  resetRenameCancel: jest.fn(),
}));

const mockKindleSend = jest.fn(async () => ({ ok: true }));
const mockKindleSendFile = jest.fn(async () => ({ ok: true }));
jest.mock('../../export/kindle/SendToKindleService', () => ({
  createSendToKindleService: () => ({
    isLoggedIn: jest.fn(async () => false),
    getAccountLabel: jest.fn(async () => null),
    login: jest.fn(async () => false),
    logout: jest.fn(async () => {}),
    send: (...args) => mockKindleSend(...args),
    sendFile: (...args) => mockKindleSendFile(...args),
  }),
}));

const mockRunPipeline = jest.fn(async () => ({ ok: true, done: 0, failed: [], outputs: [] }));
const mockPreviewPipeline = jest.fn(async () => ({ ok: true }));
jest.mock('../../export/image/pipeline/runPipeline', () => ({
  runPipeline: (...args) => mockRunPipeline(...args),
}));
jest.mock('../../export/image/pipeline/previewPipeline', () => ({
  previewPipeline: (...args) => mockPreviewPipeline(...args),
}));

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Mission 74 — Electron IPC Security & Robustness Hardening', () => {
  const tempDirs = [];

  beforeEach(() => {
    mockHandlers.clear();
    mockShowOpenDialog.mockReset().mockResolvedValue({ canceled: true, filePaths: [] });
    mockShowSaveDialog.mockReset().mockResolvedValue({ canceled: true, filePath: '' });
    mockTrashItem.mockReset().mockResolvedValue();
    mockApplyRenamePlan.mockClear();
    mockApplyUndoOps.mockClear();
    mockKindleSend.mockClear();
    mockKindleSendFile.mockClear();
    mockRunPipeline.mockClear();
    mockPreviewPipeline.mockClear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    while (tempDirs.length) {
      const dir = tempDirs.pop();
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (_) {}
    }
  });

  describe('ipcGuards hardening', () => {
    test('writeTextAtomic & writeTextAtomicAsync reject NUL paths, non-string content, symlinks, and directories', async () => {
      const dir = makeTempDir('m74-guards-');
      const outside = makeTempDir('m74-guards-out-');
      tempDirs.push(dir, outside);

      const secret = path.join(outside, 'secret.txt');
      fs.writeFileSync(secret, 'keep-me');
      const linkTarget = path.join(dir, 'link.json');
      fs.symlinkSync(secret, linkTarget);
      const subDir = path.join(dir, 'folder');
      fs.mkdirSync(subDir);

      expect(() => ipcGuards.writeTextAtomic(path.join(dir, 'bad\0.txt'), 'hi')).toThrow();
      expect(() => ipcGuards.writeTextAtomic(linkTarget, 'pwn')).toThrow(/symlink/i);
      expect(() => ipcGuards.writeTextAtomic(subDir, 'pwn')).toThrow();
      expect(() => ipcGuards.writeTextAtomic(path.join(dir, 'ok.txt'), { bad: true })).toThrow();

      await expect(ipcGuards.writeTextAtomicAsync(path.join(dir, 'bad\0.txt'), 'hi')).rejects.toThrow();
      await expect(ipcGuards.writeTextAtomicAsync(linkTarget, 'pwn')).rejects.toThrow(/symlink/i);
      await expect(ipcGuards.writeTextAtomicAsync(subDir, 'pwn')).rejects.toThrow();
      await expect(ipcGuards.writeTextAtomicAsync(path.join(dir, 'ok.txt'), 123)).rejects.toThrow();

      expect(fs.readFileSync(secret, 'utf8')).toBe('keep-me');
    });

    test('showOpenDialogSafe/showSaveDialogSafe drop destroyed window and resolveLiveWindow handles throwing getter', async () => {
      expect(
        ipcGuards.resolveLiveWindow(() => {
          throw new Error('window disposed');
        })
      ).toBeNull();

      const destroyedWin = { isDestroyed: () => true };
      const dialog = {
        showOpenDialog: jest.fn(async () => ({ canceled: true })),
        showSaveDialog: jest.fn(async () => ({ canceled: true })),
      };
      await ipcGuards.showOpenDialogSafe(dialog, destroyedWin, { properties: ['openFile'] });
      await ipcGuards.showSaveDialogSafe(dialog, destroyedWin, { defaultPath: 'a.json' });
      expect(dialog.showOpenDialog).toHaveBeenCalledWith({ properties: ['openFile'] });
      expect(dialog.showSaveDialog).toHaveBeenCalledWith({ defaultPath: 'a.json' });
    });
  });

  describe('export/helpers hardening', () => {
    test('normalizeChapterInputs strips unsafe folderBasename and control chars, and extractBasenameCrossPlatform rejects .. and control chars', () => {
      const normalized = exportHelpers.normalizeChapterInputs([
        { title: 'Ch 1\r\n[INJ]', folderBasename: '../secret' },
        { title: 'Ch 2', folderBasename: 'a/b' },
        { title: 'Ch 3', folderBasename: 'safe_ch_3' },
      ]);
      expect(normalized).toEqual([
        { title: 'Ch 1 [INJ]' },
        { title: 'Ch 2' },
        { title: 'Ch 3', folderBasename: 'safe_ch_3' },
      ]);

      expect(exportHelpers.extractBasenameCrossPlatform('..')).toBe('');
      expect(exportHelpers.extractBasenameCrossPlatform('/foo/bar/..')).toBe('');
      expect(exportHelpers.extractBasenameCrossPlatform('/foo/bar/.')).toBe('');
      expect(exportHelpers.extractBasenameCrossPlatform('/foo/bad\0dir')).toBe('');
      expect(exportHelpers.extractBasenameCrossPlatform('/foo/bad\ndir')).toBe('');
      expect(exportHelpers.clampMaxMb(undefined, Infinity)).toBe(200);
    });

    test('diagnoseInvalidMangaDir rejects symlinked targetDir and NUL paths safely', () => {
      const dir = makeTempDir('m74-diag-');
      const outside = makeTempDir('m74-diag-out-');
      tempDirs.push(dir, outside);
      const linkDir = path.join(dir, 'sym-manga');
      fs.symlinkSync(outside, linkDir);

      expect(exportHelpers.diagnoseInvalidMangaDir(`${dir}\0bad`, '')).toMatch(/không thể đọc|hợp lệ/i);
      expect(exportHelpers.diagnoseInvalidMangaDir(linkDir, '')).toMatch(/không thể đọc|hợp lệ/i);
    });
  });

  describe('export/renameIpc hardening', () => {
    test('rejects relative/NUL rootDir in renameScan, blocks cross-dir/root/symlink ops in renameApply & renameUndo', async () => {
      const dir = makeTempDir('m74-ren-');
      const otherDir = makeTempDir('m74-ren-other-');
      tempDirs.push(dir, otherDir);

      registerRenameIpc({ getMainWindow: () => null });

      const scanBad = await mockHandlers.get('manga:renameScan')({}, { rootDir: './rel' });
      expect(scanBad.ok).toBe(false);

      const f1 = path.join(dir, 'a.jpg');
      fs.writeFileSync(f1, 'a');
      const symlinkFile = path.join(dir, 'sym.jpg');
      fs.symlinkSync(f1, symlinkFile);

      await mockHandlers.get('manga:renameApply')({}, {
        ops: [
          { fromAbs: f1, toAbs: path.join(otherDir, 'b.jpg'), kind: 'file' }, // cross-directory move blocked
          { fromAbs: symlinkFile, toAbs: path.join(dir, 'sym2.jpg'), kind: 'file' }, // symlink blocked
          { fromAbs: '/', toAbs: '/tmp', kind: 'folder' }, // fs root blocked
          { fromAbs: 'relative/a.jpg', toAbs: 'relative/b.jpg', kind: 'file' }, // relative blocked
          { fromAbs: symlinkFile, opType: 'delete', kind: 'file' }, // symlink delete blocked
          { fromAbs: f1, toAbs: path.join(dir, 'c.jpg'), kind: 'file' }, // valid same-dir rename
        ],
      });

      expect(mockApplyRenamePlan).toHaveBeenCalledTimes(1);
      const passedOps = mockApplyRenamePlan.mock.calls[0][0].ops;
      expect(passedOps).toEqual([{ fromAbs: f1, toAbs: path.join(dir, 'c.jpg'), kind: 'file' }]);

      // trashItem callback guard refuses fs root and symlinks directly
      const trashFn = mockApplyRenamePlan.mock.calls[0][0].trashItem;
      await trashFn('/');
      await trashFn(symlinkFile);
      expect(mockTrashItem).not.toHaveBeenCalled();

      // renameUndo blocks cross-directory / relative / root ops
      await mockHandlers.get('manga:renameUndo')({}, {
        undoOps: [
          { fromAbs: path.join(dir, 'c.jpg'), toAbs: path.join(otherDir, 'a.jpg'), kind: 'file' },
          { fromAbs: 'rel/c.jpg', toAbs: 'rel/a.jpg', kind: 'file' },
          { fromAbs: '/', toAbs: '/a', kind: 'folder' },
          { fromAbs: path.join(dir, 'c.jpg'), toAbs: path.join(dir, 'a.jpg'), kind: 'file' },
        ],
      });
      const passedUndo = mockApplyUndoOps.mock.calls[0][0].undoOps;
      expect(passedUndo).toEqual([
        { fromAbs: path.join(dir, 'c.jpg'), toAbs: path.join(dir, 'a.jpg'), kind: 'file' },
      ]);
    });
  });

  describe('kindle IPC hardening', () => {
    test('statFiles uses lstat (blocks symlinks & dirs) and caps count; send/sendFile/getChapterSizes reject invalid inputs', async () => {
      const dir = makeTempDir('m74-kdl-');
      const outside = makeTempDir('m74-kdl-out-');
      tempDirs.push(dir, outside);

      const secret = path.join(outside, 'secret.epub');
      fs.writeFileSync(secret, '1234567890');
      const linkEpub = path.join(dir, 'link.epub');
      fs.symlinkSync(secret, linkEpub);
      const realEpub = path.join(dir, 'real.epub');
      fs.writeFileSync(realEpub, '1234');
      const exeFile = path.join(dir, 'bad.exe');
      fs.writeFileSync(exeFile, 'mz');

      registerKindleIpc({
        getMainWindow: () => null,
        getChapterFolderSettings: () => ({}),
      });

      const statRes = await mockHandlers.get('kindle:statFiles')({}, {
        paths: [realEpub, linkEpub, dir, './rel.epub', path.join(dir, 'bad\0.epub')],
      });
      expect(statRes.ok).toBe(true);
      expect(statRes.files).toEqual([
        { filePath: realEpub, name: 'real.epub', sizeBytes: 4 },
        { filePath: linkEpub, name: 'link.epub', sizeBytes: 0, missing: true },
        { filePath: dir, name: path.basename(dir), sizeBytes: 0, missing: true },
      ]);

      // Relative / NUL manga dir rejected
      expect(await mockHandlers.get('kindle:getChapterSizes')({}, { absoluteMangaDir: './rel' })).toMatchObject({ ok: false });
      expect(await mockHandlers.get('kindle:getChapterSizes')({}, { absoluteMangaDir: `${dir}\0x` })).toMatchObject({ ok: false });

      // kindle:send normalizes unsafe format to 'epub' and rejects relative dir
      expect(await mockHandlers.get('kindle:send')({}, { absoluteMangaDir: './rel' })).toMatchObject({ ok: false });
      await mockHandlers.get('kindle:send')({}, {
        absoluteMangaDir: dir,
        mangaTitle: 'M',
        format: 'exe',
      });
      expect(mockKindleSend.mock.calls[0][0].format).toBe('epub');

      // kindle:sendFile blocks unsupported extension, symlink, and relative path
      expect(await mockHandlers.get('kindle:sendFile')({}, { filePath: exeFile })).toMatchObject({ ok: false });
      expect(await mockHandlers.get('kindle:sendFile')({}, { filePath: linkEpub })).toMatchObject({ ok: false });
      expect(await mockHandlers.get('kindle:sendFile')({}, { filePath: './rel.epub' })).toMatchObject({ ok: false });
      expect(mockKindleSendFile).not.toHaveBeenCalled();
    });
  });

  describe('imagePipeline IPC hardening', () => {
    test('exportTemplate/importTemplate reject arrays, symlinks, oversized payloads, and unsafe filenames; run/preview clamp and validate paths', async () => {
      const dir = makeTempDir('m74-pipe-');
      const outside = makeTempDir('m74-pipe-out-');
      tempDirs.push(dir, outside);

      registerImagePipelineIpc({ getMainWindow: () => null });

      // Array template rejected
      const expArr = await mockHandlers.get('imagePipeline:exportTemplate')({}, { template: [] });
      expect(expArr.ok).toBe(false);

      // Oversized template rejected (> 2MB)
      const hugeTemplate = { name: 'CON', data: 'x'.repeat(2 * 1024 * 1024 + 50) };
      const expHuge = await mockHandlers.get('imagePipeline:exportTemplate')({}, { template: hugeTemplate });
      expect(expHuge.ok).toBe(false);

      // Reserved Windows device name sanitized in save dialog defaultPath
      await mockHandlers.get('imagePipeline:exportTemplate')({}, { template: { name: 'CON', steps: [] } });
      expect(mockShowSaveDialog.mock.calls[0][0].defaultPath).toBe('template.json');

      // importTemplate blocks symlinked file
      const secretTpl = path.join(outside, 'secret.json');
      fs.writeFileSync(secretTpl, '{"secret":1}');
      const symTpl = path.join(dir, 'sym.json');
      fs.symlinkSync(secretTpl, symTpl);
      mockShowOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [symTpl] });
      const impSym = await mockHandlers.get('imagePipeline:importTemplate')({});
      expect(impSym.ok).toBe(false);

      // importTemplate blocks oversized file (> 2MB)
      const bigTpl = path.join(dir, 'big.json');
      fs.writeFileSync(bigTpl, 'a'.repeat(2 * 1024 * 1024 + 50));
      mockShowOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [bigTpl] });
      const impBig = await mockHandlers.get('imagePipeline:importTemplate')({});
      expect(impBig.ok).toBe(false);

      // preview rejects relative & NUL filePath
      expect(await mockHandlers.get('imagePipeline:preview')({}, { filePath: './rel.jpg' })).toMatchObject({ ok: false });
      expect(await mockHandlers.get('imagePipeline:preview')({}, { filePath: `${dir}/a\0.jpg` })).toMatchObject({ ok: false });
      expect(mockPreviewPipeline).not.toHaveBeenCalled();

      // run rejects relative outputDir and clamps concurrency [1, 16]
      expect(
        await mockHandlers.get('imagePipeline:run')({}, { output: { inPlace: false, outputDir: './rel-out' } })
      ).toMatchObject({ ok: false });

      await mockHandlers.get('imagePipeline:run')({}, {
        files: [path.join(dir, 'p1.jpg'), './rel.jpg'],
        concurrency: 9999,
        output: { inPlace: true },
      });
      expect(mockRunPipeline.mock.calls[0][0].concurrency).toBe(16);
      expect(mockRunPipeline.mock.calls[0][0].files).toEqual([path.join(dir, 'p1.jpg')]);
    });
  });
});
