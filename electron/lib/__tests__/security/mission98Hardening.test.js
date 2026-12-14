'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const atomicSettingsMod = require('../../shared/atomicSettings');
const persistentStoreMod = require('../../shared/persistentStore');
const diagnosticLoggerMod = require('../../shared/diagnosticLogger');
const pdfToPngMod = require('../../shared/pdfToPng');
const removeEmptyDirMod = require('../../download/removeEmptyChapterDir');

describe('Mission 98 Hardening', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm98-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('shared/atomicSettings', () => {
    test('rejects control chars before .trim(), rejects symlinked parent dir, and uses CSPRNG temp names', () => {
      const outsideDir = path.join(tmpDir, 'outside-settings');
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, 'settings.json'), '{"secret":1}', 'utf8');

      // Control chars before .trim()
      const ctrlFile = path.join(tmpDir, 'bad-ctrl', 'settings.json');
      const ctrlStore = atomicSettingsMod.createSettingsStore(() => `${ctrlFile}\r\n`);
      expect(ctrlStore.readSettings()).toEqual({});
      expect(ctrlStore.writeSettings({ a: 1 })).toEqual({});
      expect(fs.existsSync(ctrlFile)).toBe(false);

      // Symlinked parent directory
      const symParent = path.join(tmpDir, 'sym-parent');
      fs.symlinkSync(outsideDir, symParent);
      const symStore = atomicSettingsMod.createSettingsStore(() => path.join(symParent, 'settings.json'));
      expect(symStore.readSettings()).toEqual({});
      expect(() => symStore.writeSettings({ secret: 999 })).toThrow();
      expect(fs.readFileSync(path.join(outsideDir, 'settings.json'), 'utf8')).toBe('{"secret":1}');

      const src = fs.readFileSync(path.join(__dirname, '../../shared/atomicSettings.js'), 'utf8');
      expect(src).toMatch(/crypto\.randomBytes/);
    });
  });

  describe('shared/persistentStore', () => {
    test('rejects control chars before .trim(), rejects symlinked storeDir & symlink remove, and uses CSPRNG temp names', () => {
      const outsideDir = path.join(tmpDir, 'outside-store');
      fs.mkdirSync(outsideDir, { recursive: true });
      const outsideTarget = path.join(outsideDir, persistentStoreMod.STORE_KEY_FILES.mangaFavorites);
      fs.writeFileSync(outsideTarget, '["outside"]', 'utf8');

      // Control chars before .trim()
      const ctrlDir = path.join(tmpDir, 'ctrl-store');
      const ctrlStore = persistentStoreMod.createPersistentStore(() => `${ctrlDir}\r\n`);
      expect(ctrlStore.get('mangaFavorites')).toBeNull();
      expect(ctrlStore.set('mangaFavorites', '[]').ok).toBe(false);
      expect(fs.existsSync(ctrlDir)).toBe(false);

      // Symlinked storeDir
      const symStoreDir = path.join(tmpDir, 'sym-store-dir');
      fs.symlinkSync(outsideDir, symStoreDir);
      const symDirStore = persistentStoreMod.createPersistentStore(() => symStoreDir);
      expect(symDirStore.get('mangaFavorites')).toBeNull();
      expect(symDirStore.set('mangaFavorites', '["hijacked"]').ok).toBe(false);
      expect(symDirStore.remove('mangaFavorites').ok).toBe(false);
      expect(fs.readFileSync(outsideTarget, 'utf8')).toBe('["outside"]');

      // Regular storeDir with symlinked leaf file must refuse remove()
      const realStoreDir = path.join(tmpDir, 'real-store');
      fs.mkdirSync(realStoreDir, { recursive: true });
      const symLeaf = path.join(realStoreDir, persistentStoreMod.STORE_KEY_FILES.mangaFavorites);
      fs.symlinkSync(outsideTarget, symLeaf);
      const realStore = persistentStoreMod.createPersistentStore(() => realStoreDir);
      expect(realStore.remove('mangaFavorites').ok).toBe(false);
      expect(fs.lstatSync(symLeaf).isSymbolicLink()).toBe(true);

      const src = fs.readFileSync(path.join(__dirname, '../../shared/persistentStore.js'), 'utf8');
      expect(src).toMatch(/crypto\.randomBytes/);
    });
  });

  describe('shared/diagnosticLogger', () => {
    test('exports MAX_READ_BYTES, rejects whitespace/control-char dirs, and blocks symlinked dirs & log files', () => {
      expect(diagnosticLoggerMod.MAX_READ_BYTES).toBe(10 * 1024 * 1024);

      const wsLogger = diagnosticLoggerMod.createDiagnosticLogger(() => '   ');
      expect(wsLogger.getLogsDir()).toBe('');
      expect(wsLogger.write('info', 'hello')).toBe(false);

      const ctrlLogger = diagnosticLoggerMod.createDiagnosticLogger(() => `${path.join(tmpDir, 'ctrl')}\r\n`);
      expect(ctrlLogger.getLogsDir()).toBe('');
      expect(ctrlLogger.write('info', 'hello')).toBe(false);

      const outsideDir = path.join(tmpDir, 'outside-logs');
      fs.mkdirSync(outsideDir, { recursive: true });
      const outsideTarget = path.join(outsideDir, 'app-2026-11-28.log');
      fs.writeFileSync(outsideTarget, 'ORIGINAL\n', 'utf8');

      // Symlinked logsDir
      const symLogsDir = path.join(tmpDir, 'sym-logs');
      fs.symlinkSync(outsideDir, symLogsDir);
      const symDirLogger = diagnosticLoggerMod.createDiagnosticLogger(() => symLogsDir, {
        now: () => new Date('2026-11-28T00:00:00.000Z'),
      });
      expect(symDirLogger.write('info', 'attack')).toBe(false);
      expect(symDirLogger.listLogFiles()).toEqual([]);
      expect(fs.readFileSync(outsideTarget, 'utf8')).toBe('ORIGINAL\n');

      // Regular logsDir with symlinked app-YYYY-MM-DD.log pointing outside must NEVER write to or list the symlink
      const realLogsDir = path.join(tmpDir, 'real-logs');
      fs.mkdirSync(realLogsDir, { recursive: true });
      const symLogFile = path.join(realLogsDir, 'app-2026-11-28.log');
      fs.symlinkSync(outsideTarget, symLogFile);
      const realLogger = diagnosticLoggerMod.createDiagnosticLogger(() => realLogsDir, {
        now: () => new Date('2026-11-28T00:00:00.000Z'),
      });
      realLogger.write('info', 'forged');
      expect(realLogger.listLogFiles().some((f) => f.name === 'app-2026-11-28.log')).toBe(false);
      expect(fs.readFileSync(outsideTarget, 'utf8')).toBe('ORIGINAL\n');
    });
  });

  describe('shared/pdfToPng', () => {
    test('exports MAX_PAGES_PER_CALL, rejects control chars before .trim(), and blocks symlinked outputFolder', async () => {
      expect(pdfToPngMod.MAX_PAGES_PER_CALL).toBe(2000);

      const realPdf = path.join(tmpDir, 'sample.pdf');
      fs.writeFileSync(realPdf, '%PDF-1.4\n', 'utf8');

      await expect(pdfToPngMod.pdfToPng(`${realPdf}\r\n`)).rejects.toThrow('INVALID_PDF_INPUT');

      await expect(
        pdfToPngMod.pdfToPng(realPdf, { outputFolder: `${path.join(tmpDir, 'out')}\r\n` })
      ).rejects.toThrow('INVALID_OUTPUT_FOLDER');

      const outsideDir = path.join(tmpDir, 'outside-pdf-out');
      fs.mkdirSync(outsideDir, { recursive: true });
      const symOut = path.join(tmpDir, 'sym-pdf-out');
      fs.symlinkSync(outsideDir, symOut);

      await expect(
        pdfToPngMod.pdfToPng(realPdf, { outputFolder: symOut })
      ).rejects.toThrow(/symlink/i);
    });
  });

  describe('download/removeEmptyChapterDir', () => {
    test('rejects control chars before .trim() and refuses directories with symlinked or subdir junk names', () => {
      const chDirCtrl = path.join(tmpDir, 'ctrl-chap');
      fs.mkdirSync(chDirCtrl, { recursive: true });
      expect(removeEmptyDirMod.removeEmptyChapterDir(`${chDirCtrl}\r\n`)).toBe(false);
      expect(fs.existsSync(chDirCtrl)).toBe(true);

      // Subdirectory named ._backup must NOT be recursively deleted!
      const chWithSubdir = path.join(tmpDir, 'subdir-junk');
      const sneakySubdir = path.join(chWithSubdir, '._backup');
      fs.mkdirSync(sneakySubdir, { recursive: true });
      fs.writeFileSync(path.join(sneakySubdir, 'important.txt'), 'keep');
      expect(removeEmptyDirMod.removeEmptyChapterDir(chWithSubdir)).toBe(false);
      expect(fs.existsSync(path.join(sneakySubdir, 'important.txt'))).toBe(true);

      // Symlink named .DS_Store must NOT be treated as disposable junk
      const outsideFile = path.join(tmpDir, 'outside-secret.txt');
      fs.writeFileSync(outsideFile, 'keep');
      const chWithSym = path.join(tmpDir, 'sym-junk');
      fs.mkdirSync(chWithSym, { recursive: true });
      fs.symlinkSync(outsideFile, path.join(chWithSym, '.DS_Store'));
      expect(removeEmptyDirMod.removeEmptyChapterDir(chWithSym)).toBe(false);
      expect(fs.existsSync(outsideFile)).toBe(true);

      // Regular empty dir + regular .DS_Store still removes cleanly
      const chClean = path.join(tmpDir, 'clean-junk');
      fs.mkdirSync(chClean, { recursive: true });
      fs.writeFileSync(path.join(chClean, '.DS_Store'), 'junk');
      expect(removeEmptyDirMod.removeEmptyChapterDir(chClean)).toBe(true);
      expect(fs.existsSync(chClean)).toBe(false);
    });
  });
});
