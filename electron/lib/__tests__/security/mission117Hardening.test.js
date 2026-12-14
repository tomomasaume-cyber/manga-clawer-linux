'use strict';

const fs = require('fs');
const fsp = require('fs').promises;
const http = require('http');
const os = require('os');
const path = require('path');

const { downloadDirectFile } = require('../../extras/DirectDownloader');
const { optimizeUpscaledImage } = require('../../upscale/imageOptimizer');
const { createDiagnosticLogger } = require('../../shared/diagnosticLogger');
const { applyRenamePlan } = require('../../export/rename/renameApply');

describe('Mission 117 Hardening', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm117-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.resetModules();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('extras/DirectDownloader', () => {
    let server;
    let port;

    beforeAll((done) => {
      server = http.createServer((_req, res) => {
        const body = Buffer.from('payload-bytes');
        res.writeHead(200, { 'Content-Length': body.length });
        res.end(body);
      });
      server.listen(0, () => {
        port = server.address().port;
        done();
      });
    });

    afterAll((done) => {
      server.close(done);
    });

    test('refuses pre-existing symlink destination without unlinking it and refuses regular-file parent dir', async () => {
      const regParent = path.join(tmpDir, 'reg-dd-parent');
      fs.writeFileSync(regParent, 'not-a-dir', 'utf8');
      await expect(
        downloadDirectFile(`http://127.0.0.1:${port}/a.zip`, path.join(regParent, 'out.zip'))
      ).rejects.toThrow(/symlink|non-directory/i);

      const outsideFile = path.join(tmpDir, 'outside-dd.txt');
      fs.writeFileSync(outsideFile, 'keep-outside-dd', 'utf8');
      const symDest = path.join(tmpDir, 'sym-dest.zip');
      fs.symlinkSync(outsideFile, symDest);

      await expect(downloadDirectFile(`http://127.0.0.1:${port}/a.zip`, symDest)).rejects.toThrow(/symlink/i);
      expect(fs.lstatSync(symDest).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(outsideFile, 'utf8')).toBe('keep-outside-dd');
    });
  });

  describe('upscale/imageOptimizer', () => {
    test('rejects space-padded symlink paths and regular-file destDir without copying or leaking', async () => {
      const outsideSrc = path.join(tmpDir, 'outside-img.png');
      fs.writeFileSync(outsideSrc, 'secret-img');
      const symSrc = path.join(tmpDir, 'sym-src.png');
      fs.symlinkSync(outsideSrc, symSrc);
      const validDest = path.join(tmpDir, 'out-clean.png');

      const resPaddedSym = await optimizeUpscaledImage(`  ${symSrc}  `, validDest, { enabled: false });
      expect(resPaddedSym.success).toBe(false);
      expect(resPaddedSym.error).toMatch(/symlink/i);
      expect(fs.existsSync(validDest)).toBe(false);

      const realSrc = path.join(tmpDir, 'real-src.png');
      fs.writeFileSync(realSrc, 'real-bytes');
      const regDestDir = path.join(tmpDir, 'reg-opt-dir');
      fs.writeFileSync(regDestDir, 'not-a-dir');

      const resRegDir = await optimizeUpscaledImage(realSrc, path.join(regDestDir, 'out.png'), { enabled: false });
      expect(resRegDir.success).toBe(false);
      expect(resRegDir.error).toMatch(/symlink|non-directory/i);
    });
  });

  describe('shared/diagnosticLogger', () => {
    test('ensureLogsDir returns empty string cleanly on regular-file logsDir and write sets mode 0600', () => {
      const regLogsDir = path.join(tmpDir, 'reg-logs-dir');
      fs.writeFileSync(regLogsDir, 'not-a-dir', 'utf8');
      const badLogger = createDiagnosticLogger(() => regLogsDir);
      expect(() => badLogger.ensureLogsDir()).not.toThrow();
      expect(badLogger.ensureLogsDir()).toBe('');

      const appendSpy = jest.spyOn(fs, 'appendFileSync');
      const okLogsDir = path.join(tmpDir, 'ok-logs');
      const okLogger = createDiagnosticLogger(() => okLogsDir, { now: () => new Date('2026-11-28T10:00:00Z') });
      expect(okLogger.write('info', 'hello')).toBe(true);
      expect(appendSpy).toHaveBeenCalledWith(
        path.join(okLogsDir, 'app-2026-11-28.log'),
        expect.any(String),
        expect.objectContaining({ encoding: 'utf8', mode: 0o600 })
      );
    });
  });

  describe('plugins/JsPluginManager', () => {
    test('refuses race-planted symlink before atomic rename and refuses unlinking symlinked plugin in deletePlugin', async () => {
      jest.resetModules();
      jest.doMock('electron', () => ({
        app: { getPath: () => tmpDir },
        dialog: { showOpenDialog: jest.fn() },
      }));
      const manager = require('../../plugins/JsPluginManager');
      await manager.initialize({});

      const pluginsDir = path.join(tmpDir, 'js_plugins');
      fs.mkdirSync(pluginsDir, { recursive: true });
      const outsidePlugin = path.join(tmpDir, 'outside-plugin.js');
      fs.writeFileSync(outsidePlugin, 'keep-outside-plugin', 'utf8');

      // 1. deletePlugin must not unlink a symlinked orphan plugin file
      const symPlugin = path.join(pluginsDir, 'sym-plug.js');
      fs.symlinkSync(outsidePlugin, symPlugin);
      await manager.deletePlugin('sym-plug');
      expect(fs.lstatSync(symPlugin).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(outsidePlugin, 'utf8')).toBe('keep-outside-plugin');

      // 2. _writeFileAtomic must abort before renameSync if target becomes symlink
      const raceTarget = path.join(pluginsDir, 'race-plug.js');
      const origWriteFile = fsp.writeFile;
      jest.spyOn(fsp, 'writeFile').mockImplementation(async (p, data, opts) => {
        await origWriteFile.call(fsp, p, data, opts);
        if (typeof p === 'string' && p.startsWith(`${raceTarget}.tmp-`) && !fs.existsSync(raceTarget)) {
          fs.symlinkSync(outsidePlugin, raceTarget);
        }
      });

      await expect(manager._writeFileAtomic(raceTarget, '// plugin code')).rejects.toThrow(/symlink/i);
      expect(fs.readFileSync(outsidePlugin, 'utf8')).toBe('keep-outside-plugin');
      const leftover = fs.readdirSync(pluginsDir).filter((n) => n.includes('.tmp-'));
      expect(leftover).toEqual([]);
      jest.dontMock('electron');
    });
  });

  describe('export/rename/renameApply', () => {
    test('rejects space-padded symlink paths, symlinked parent dirs, and race-planted Phase A symlink source', async () => {
      const outsideDir = path.join(tmpDir, 'outside-ren');
      fs.mkdirSync(outsideDir, { recursive: true });
      const outsideFile = path.join(outsideDir, 'target.txt');
      fs.writeFileSync(outsideFile, 'keep', 'utf8');

      const symFile = path.join(tmpDir, 'sym-file.txt');
      fs.symlinkSync(outsideFile, symFile);

      // Space-padded symlink must be caught
      const resPadded = await applyRenamePlan({
        ops: [{ fromAbs: `  ${symFile}  `, toAbs: path.join(tmpDir, 'renamed.txt') }],
      });
      expect(resPadded.ok).toBe(false);
      expect(resPadded.error).toMatch(/symlink/i);

      // Symlinked parent directory must be refused
      const symParent = path.join(tmpDir, 'sym-parent');
      fs.symlinkSync(outsideDir, symParent);
      const resSymParent = await applyRenamePlan({
        ops: [
          {
            fromAbs: path.join(symParent, 'target.txt'),
            toAbs: path.join(symParent, 'target-renamed.txt'),
          },
        ],
      });
      expect(resSymParent.ok).toBe(false);
      expect(resSymParent.error).toMatch(/symlink/i);
      expect(fs.existsSync(outsideFile)).toBe(true);

      // Delete op via symlinked parent must be refused
      const trashSpy = jest.fn();
      const resSymDelete = await applyRenamePlan({
        ops: [{ opType: 'delete', fromAbs: path.join(symParent, 'target.txt') }],
        trashItem: trashSpy,
      });
      expect(resSymDelete.ok).toBe(false);
      expect(resSymDelete.error).toMatch(/symlink/i);
      expect(trashSpy).not.toHaveBeenCalled();

      // Race: op2 replaced with symlink while op1 executes Phase A
      const raceDir = path.join(tmpDir, 'race-ren');
      fs.mkdirSync(raceDir, { recursive: true });
      const file1 = path.join(raceDir, '1.txt');
      const file2 = path.join(raceDir, '2.txt');
      fs.writeFileSync(file1, 'one', 'utf8');
      fs.writeFileSync(file2, 'two', 'utf8');

      const origRename = fsp.rename;
      jest.spyOn(fsp, 'rename').mockImplementation(async (fromP, toP) => {
        await origRename.call(fsp, fromP, toP);
        if (fromP === file1 && fs.existsSync(file2) && !fs.lstatSync(file2).isSymbolicLink()) {
          fs.unlinkSync(file2);
          fs.symlinkSync(outsideFile, file2);
        }
      });

      const resRace = await applyRenamePlan({
        ops: [
          { fromAbs: file1, toAbs: path.join(raceDir, '1-out.txt') },
          { fromAbs: file2, toAbs: path.join(raceDir, '2-out.txt') },
        ],
      });
      expect(resRace.ok).toBe(false);
      expect(resRace.error).toMatch(/symlink/i);
      // Rollback restored file1 back to file1
      expect(fs.existsSync(file1)).toBe(true);
    });
  });
});
