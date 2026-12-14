'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

let mockUserDataDir = '';

jest.mock('electron', () => ({
  app: {
    getPath: () => mockUserDataDir,
  },
}), { virtual: true });

const { createDiagnosticLogger } = require('../../shared/diagnosticLogger');
const AutoProcessor = require('../../translate/AutoProcessor');
const TranslateSettings = require('../../translate/TranslateSettings');
const blobStore = require('../../translate/session/blobStore');
const sessionPaths = require('../../translate/session/paths');

const PNG_1X1_DATA_URL =
  'data:image/png;base64,' +
  Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489000000' +
      '0d49444154789c63f8cfc0f01f0001050102b39b8b3a0000000049454e44ae426082',
    'hex',
  ).toString('base64');

describe('Mission 136 — Diagnostic Logger, Translate & Session Storage Hardening', () => {
  let tmpDirs = [];

  function makeTmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    mockUserDataDir = '';
    jest.restoreAllMocks();
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tmpDirs = [];
  });

  test('diagnosticLogger refuses logsDir inside a symlinked ancestor directory without creating outside files', () => {
    const root = makeTmpDir('m136-diag-');
    const outsideDir = path.join(root, 'outside');
    const outsideLogs = path.join(outsideDir, 'existing-logs');
    const symParent = path.join(root, 'sym-parent');
    fs.mkdirSync(outsideLogs, { recursive: true });
    fs.writeFileSync(path.join(outsideLogs, 'app-2026-01-01.log'), '2026-01-01 [INFO] leaked\n', 'utf8');
    fs.symlinkSync(outsideDir, symParent);

    const loggerRead = createDiagnosticLogger(path.join(symParent, 'existing-logs'));
    expect(loggerRead.listLogFiles()).toEqual([]);

    const loggerWrite = createDiagnosticLogger(path.join(symParent, 'new-logs'));
    expect(loggerWrite.write('info', 'hello')).toBe(false);
    expect(fs.existsSync(path.join(outsideDir, 'new-logs'))).toBe(false);
  });

  test('AutoProcessor rejects symlinked ancestor dirs in scan/process and writes output image with wx+0600', async () => {
    const root = makeTmpDir('m136-auto-');
    const realIn = path.join(root, 'real-in');
    const symIn = path.join(root, 'sym-in');
    const outsideOut = path.join(root, 'outside-out');
    const symOutParent = path.join(root, 'sym-out');
    const safeOut = path.join(root, 'safe-out');
    fs.mkdirSync(path.join(realIn, 'sub'), { recursive: true });
    fs.mkdirSync(outsideOut, { recursive: true });
    fs.mkdirSync(safeOut, { recursive: true });
    const imgBuf = Buffer.from('fake-img-bytes');
    fs.writeFileSync(path.join(realIn, 'sub', '001.png'), imgBuf);
    fs.symlinkSync(realIn, symIn);
    fs.symlinkSync(outsideOut, symOutParent);

    expect(AutoProcessor.scanImagesRecursive(path.join(symIn, 'sub'))).toEqual([]);

    const proc = new AutoProcessor({ translatePage: async (buf) => ({ finalImage: buf }) });
    await expect(proc.process(path.join(symIn, 'sub'), safeOut, {})).rejects.toThrow(/symlink|hợp lệ/i);
    await expect(proc.process(realIn, path.join(symOutParent, 'nested'), {})).rejects.toThrow(/symlink|hợp lệ/i);
    expect(fs.existsSync(path.join(outsideOut, 'nested'))).toBe(false);

    const writeSpy = jest.spyOn(fs, 'writeFileSync');
    const res = await proc.process(realIn, safeOut, {});
    expect(res.status).toBe('completed');
    expect(writeSpy).toHaveBeenCalledWith(
      expect.stringMatching(/\.part-/),
      expect.any(Buffer),
      expect.objectContaining({ mode: 0o600, flag: 'wx' }),
    );
  });

  test('TranslateSettings rejects symlinked ancestor userData dir in load/save and writes temp file with wx+0600', () => {
    const root = makeTmpDir('m136-tset-');
    const outsideDir = path.join(root, 'outside');
    const outsideSub = path.join(outsideDir, 'sub');
    const symParent = path.join(root, 'sym-parent');
    const safeDir = path.join(root, 'safe-ud');
    fs.mkdirSync(outsideSub, { recursive: true });
    fs.mkdirSync(safeDir, { recursive: true });
    fs.writeFileSync(
      path.join(outsideSub, 'translate-settings.json'),
      JSON.stringify({ targetLanguage: 'ja' }),
      'utf8',
    );
    fs.symlinkSync(outsideDir, symParent);

    mockUserDataDir = path.join(symParent, 'sub');
    expect(TranslateSettings.loadSettings().targetLanguage).toBe('vi');

    mockUserDataDir = path.join(symParent, 'newdir');
    expect(() => TranslateSettings.saveSettings({ targetLanguage: 'en' })).toThrow(/symlink/i);
    expect(fs.existsSync(path.join(outsideDir, 'newdir'))).toBe(false);

    mockUserDataDir = safeDir;
    const writeSpy = jest.spyOn(fs, 'writeFileSync');
    TranslateSettings.saveSettings({ targetLanguage: 'en' });
    expect(writeSpy).toHaveBeenCalledWith(
      expect.stringMatching(/\.tmp-/),
      expect.any(String),
      expect.objectContaining({ encoding: 'utf-8', mode: 0o600, flag: 'wx' }),
    );
  });

  test('blobStore rejects symlinked ancestor blobsDir in store/resolve and writes blob temp files with wx+0600', () => {
    const root = makeTmpDir('m136-blob-');
    const outsideDir = path.join(root, 'outside');
    const symParent = path.join(root, 'sym-parent');
    const safeBlobs = path.join(root, 'safe-blobs');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(safeBlobs, { recursive: true });
    fs.symlinkSync(outsideDir, symParent);

    expect(blobStore.storeBlobFromDataUrl(PNG_1X1_DATA_URL, path.join(symParent, 'nested-blobs'))).toBeNull();
    expect(fs.existsSync(path.join(outsideDir, 'nested-blobs'))).toBe(false);

    const writeSpy = jest.spyOn(fs, 'writeFileSync');
    const ref = blobStore.storeBlobFromDataUrl(PNG_1X1_DATA_URL, safeBlobs);
    expect(ref).toMatch(/^blob:\/\/[a-f0-9]{64}$/);
    expect(writeSpy).toHaveBeenCalledWith(
      expect.stringMatching(/\.part-/),
      expect.any(Buffer),
      expect.objectContaining({ mode: 0o600, flag: 'wx' }),
    );
    expect(blobStore.resolveBlobRef(ref, safeBlobs)).toMatch(/^data:image\/png;base64,/);

    const outsideBlobs = path.join(outsideDir, 'real-blobs');
    fs.mkdirSync(outsideBlobs, { recursive: true });
    const outsideRef = blobStore.storeBlobFromDataUrl(PNG_1X1_DATA_URL, outsideBlobs);
    expect(blobStore.resolveBlobRef(outsideRef, path.join(symParent, 'real-blobs'))).toBeNull();
  });

  test('session/paths rejects symlinked ancestor dirs in ensureSafeDirSync/writeJsonAtomic and writes temp file with wx+0600', () => {
    const root = makeTmpDir('m136-paths-');
    const outsideDir = path.join(root, 'outside');
    const symParent = path.join(root, 'sym-parent');
    const safeDir = path.join(root, 'safe-session');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(safeDir, { recursive: true });
    fs.symlinkSync(outsideDir, symParent);

    expect(() => sessionPaths.ensureSafeDirSync(path.join(symParent, 'nested'))).toThrow(/symlink/i);
    expect(() => sessionPaths.writeJsonAtomic(path.join(symParent, 'nested', 's.json'), { ok: true })).toThrow(/symlink/i);
    expect(fs.existsSync(path.join(outsideDir, 'nested'))).toBe(false);

    const writeSpy = jest.spyOn(fs, 'writeFileSync');
    sessionPaths.writeJsonAtomic(path.join(safeDir, 's.json'), { ok: true });
    expect(writeSpy).toHaveBeenCalledWith(
      expect.stringMatching(/\.tmp$/),
      expect.any(String),
      expect.objectContaining({ encoding: 'utf-8', mode: 0o600, flag: 'wx' }),
    );
  });
});
