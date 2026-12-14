'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const mockCreatedWorkers = [];
const mockWorkerState = { behavior: 'ok' };

jest.mock('worker_threads', () => {
  const { EventEmitter } = require('events');
  class FakeWorker extends EventEmitter {
    constructor() {
      super();
      this.terminated = false;
      mockCreatedWorkers.push(this);
    }
    postMessage(msg) {
      if (mockWorkerState.behavior === 'error') {
        setImmediate(() => {
          this.emit('error', new Error('worker crashed'));
        });
        return;
      }
      if (mockWorkerState.behavior === 'exit') {
        setImmediate(() => {
          this.emit('exit', 137);
        });
        return;
      }
      setImmediate(() => {
        this.emit('message', {
          id: msg.id,
          ok: true,
          jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
        });
      });
    }
    terminate() {
      this.terminated = true;
    }
  }
  return { Worker: FakeWorker };
});

const drmPool = require('../../download/drmHeavyWorkerPool');
const { buildRenamePlan } = require('../../export/rename/renamePlan');
const {
  applyChanges,
  ancestors,
  buildParentsQuery,
  buildSingleParentQuery,
} = require('../../gdrive/gdriveIndexer');
const {
  ensureChapterPdfRenderedAsPngPages,
  META_BASENAME,
} = require('../../library/ensureChapterPdfRenderedAsPngPages');
const { listCbzInDirectory } = require('../../library/listCbzInDirectory');

describe('Mission 51 hardening', () => {
  const tempDirs = [];

  function makeTempDir(prefix = 'm51-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    mockWorkerState.behavior = 'ok';
    mockCreatedWorkers.length = 0;
    if (typeof drmPool.shutdown === 'function') {
      drmPool.shutdown();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('drmHeavyWorkerPool', () => {
    test('rejects invalid non-Buffer inputs before spawning workers', async () => {
      await expect(drmPool.runStripDescramble(null, 'x')).rejects.toThrow(/Buffer|Uint8Array/i);
      await expect(drmPool.runComicDaysGrid('not-a-buffer')).rejects.toThrow(/Buffer|Uint8Array/i);
      expect(mockCreatedWorkers).toHaveLength(0);
    });

    test('rejects pending tasks on worker error/exit instead of hanging, and respawns cleanly', async () => {
      mockWorkerState.behavior = 'error';
      await expect(
        drmPool.runStripDescramble(Buffer.from([1, 2, 3]), 'drm'),
      ).rejects.toThrow(/worker crashed|exited/i);

      mockWorkerState.behavior = 'exit';
      await expect(
        drmPool.runComicDaysGrid(Buffer.from([1, 2, 3])),
      ).rejects.toThrow(/exited|crashed/i);

      mockWorkerState.behavior = 'ok';
      const recovered = await drmPool.runComicDaysGrid(Buffer.from([1, 2, 3]));
      expect(Buffer.isBuffer(recovered)).toBe(true);
    });
  });

  describe('renamePlan', () => {
    test('handles null input and blocks Object.prototype category names cleanly', () => {
      expect(buildRenamePlan(null)).toMatchObject({ ok: false, ops: [] });

      const protoRes = buildRenamePlan({ category: 'toString', entries: [] });
      expect(protoRes.ok).toBe(false);
      expect(protoRes.error).toMatch(/Unknown rename category/i);

      const ctorRes = buildRenamePlan({ category: 'constructor', entries: [] });
      expect(ctorRes.ok).toBe(false);
      expect(ctorRes.error).toMatch(/Unknown rename category/i);
    });

    test('blocks Windows reserved names and directory-escaping rename targets', () => {
      const entries = [
        {
          absPath: '/manga/ch01/page01.jpg',
          relPath: 'page01.jpg',
          parentRel: '',
          name: 'page01.jpg',
          kind: 'file',
          ext: '.jpg',
        },
        {
          absPath: '/manga/ch01/page02.jpg',
          relPath: 'page02.jpg',
          parentRel: '',
          name: 'page02.jpg',
          kind: 'file',
          ext: '.jpg',
        },
      ];

      const reservedPlan = buildRenamePlan({
        entries,
        category: 'findReplace',
        params: { find: 'page01', replace: 'CON' },
        existsSync: () => false,
      });
      expect(reservedPlan.ok).toBe(true);
      expect(reservedPlan.ops.some((op) => path.basename(op.toRel).toUpperCase().startsWith('CON.'))).toBe(false);
      expect(reservedPlan.blocked.some((b) => b.fromRel === 'page01.jpg')).toBe(true);

      const escapePlan = buildRenamePlan({
        entries,
        category: 'findReplace',
        params: { find: 'page02', replace: '../escaped' },
        existsSync: () => false,
      });
      expect(escapePlan.ok).toBe(true);
      expect(escapePlan.ops.some((op) => op.fromRel === 'page02.jpg')).toBe(false);
      expect(escapePlan.blocked.some((b) => b.fromRel === 'page02.jpg')).toBe(true);
    });
  });

  describe('gdriveIndexer', () => {
    test('applyChanges skips null entries and prototype-polluting IDs safely', () => {
      const next = applyChanges(
        {},
        [
          null,
          { fileId: '__proto__', file: { id: '__proto__', name: 'a.cbz', mimeType: 'application/x-cbz' } },
          { fileId: 'constructor', file: { id: 'constructor', name: 'b.cbz', mimeType: 'application/x-cbz' } },
          { fileId: 'valid_123456', file: { id: 'valid_123456', name: 'c.cbz', mimeType: 'application/x-cbz' } },
        ],
      );

      expect(Object.prototype.hasOwnProperty.call(next, '__proto__')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(next, 'constructor')).toBe(false);
      expect(next.valid_123456).toBeDefined();
      expect({}.name).toBeUndefined();
    });

    test('ancestors guards null items and inherited keys, and query builders guard null opts and invalid dates', () => {
      expect(ancestors('toString', null)).toEqual(['toString']);
      expect(ancestors('toString', {})).toEqual(['toString']);

      expect(() => buildParentsQuery(['abc'], null)).not.toThrow();
      expect(() => buildSingleParentQuery('abc', null)).not.toThrow();
      expect(() => buildSingleParentQuery('abc', { since: 'not-a-valid-date' })).not.toThrow();
      expect(buildSingleParentQuery('abc', { since: 'not-a-valid-date' })).not.toContain('modifiedTime');
    });
  });

  describe('ensureChapterPdfRenderedAsPngPages', () => {
    test('rejects regular files and symlinked PDFs safely without DoS on tampered metadata', async () => {
      const base = makeTempDir('m51-pdf-');
      const notADir = path.join(base, 'file.txt');
      fs.writeFileSync(notADir, 'hi');
      await expect(ensureChapterPdfRenderedAsPngPages(notADir)).resolves.toMatchObject({ ok: false });

      const chDir = path.join(base, 'chapter1');
      const outsideDir = path.join(base, 'outside');
      fs.mkdirSync(chDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      const outsidePdf = path.join(outsideDir, 'outside.pdf');
      fs.writeFileSync(outsidePdf, '%PDF-1.4 dummy');
      const symPdf = path.join(chDir, '01.pdf');
      fs.symlinkSync(outsidePdf, symPdf);

      const symRes = await ensureChapterPdfRenderedAsPngPages(chDir);
      expect(symRes.ok).toBe(false);

      // Tampered huge pageCount cache metadata must not loop 100M times
      fs.unlinkSync(symPdf);
      const realPdf = path.join(chDir, '01.pdf');
      fs.writeFileSync(realPdf, 'not-valid-pdf-bytes');
      const st = fs.statSync(realPdf);
      fs.writeFileSync(
        path.join(chDir, META_BASENAME),
        JSON.stringify({ pdfBase: '01.pdf', pdfMtimeMs: st.mtimeMs, pageCount: 100_000_000 }),
      );
      const start = Date.now();
      const tamperedRes = await ensureChapterPdfRenderedAsPngPages(chDir);
      expect(Date.now() - start).toBeLessThan(3000);
      expect(tamperedRes.ok).toBe(false);
    });
  });

  describe('listCbzInDirectory', () => {
    test('rejects empty, null, and whitespace paths instead of scanning process.cwd()', async () => {
      await expect(listCbzInDirectory('')).resolves.toMatchObject({ ok: false, files: [] });
      await expect(listCbzInDirectory(null)).resolves.toMatchObject({ ok: false, files: [] });
      await expect(listCbzInDirectory('   ')).resolves.toMatchObject({ ok: false, files: [] });
    });

    test('does not follow symlinked directories pointing outside target root', async () => {
      const base = makeTempDir('m51-cbz-');
      const scanDir = path.join(base, 'scan');
      const outsideDir = path.join(base, 'outside');
      fs.mkdirSync(scanDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, 'secret.cbz'), 'cbz');
      fs.symlinkSync(outsideDir, path.join(scanDir, 'link-out'), 'dir');

      const res = await listCbzInDirectory(scanDir);
      expect(res.ok).toBe(true);
      expect(res.files).toEqual([]);
    });
  });
});
