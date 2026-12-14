'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const archiver = require('archiver');

const {
  resolveTargetDir,
  scanForSplit,
  splitImageWithSharp,
  splitDoublePages,
} = require('../../export/image/splitDoublePage');
const {
  rotateImage90Clockwise,
  processImageForDoublePageRotation,
  createTempProcessingDir,
} = require('../../export/image/rotateDoublePage');
const { combineCbz } = require('../../export/combineCbz');
const { splitCbz } = require('../../export/splitCbz');
const { applyRenamePlan } = require('../../export/rename/renameApply');

async function createMinimalCbz(filePath, entries) {
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(filePath);
    const archive = archiver('zip');
    out.on('close', resolve);
    out.on('error', reject);
    archive.on('error', reject);
    archive.pipe(out);
    for (const [name, content] of Object.entries(entries)) {
      archive.append(Buffer.isBuffer(content) ? content : Buffer.from(content), { name });
    }
    archive.finalize();
  });
}

describe('Mission 89 — Export Split/Rotate, CBZ Combine/Split & Rename Apply Hardening', () => {
  let portraitPngBuf;
  let spreadPngBuf;
  let tmpDirs = [];

  function makeTmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  beforeAll(async () => {
    portraitPngBuf = await sharp({
      create: { width: 16, height: 24, channels: 3, background: { r: 30, g: 60, b: 90 } },
    })
      .png()
      .toBuffer();

    spreadPngBuf = await sharp({
      create: { width: 200, height: 100, channels: 3, background: { r: 200, g: 180, b: 140 } },
    })
      .png()
      .toBuffer();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tmpDirs = [];
  });

  describe('splitDoublePage hardening', () => {
    test('resolveTargetDir blocks path escape and rejects control chars', () => {
      const root = makeTmpDir('m89-sdp-rel-');
      const srcDir = path.join(root, 'src');
      const outDir = path.join(root, 'out');

      expect(() =>
        resolveTargetDir({
          sourceDir: srcDir,
          absolutePath: path.join(root, 'outside.png'),
          inPlace: false,
          outputDir: outDir,
          isFilesMode: false,
        })
      ).toThrow();

      expect(() =>
        resolveTargetDir({
          sourceDir: srcDir,
          absolutePath: path.join(srcDir, 'a.png'),
          inPlace: false,
          outputDir: `${outDir}\n`,
          isFilesMode: false,
        })
      ).toThrow();
    });

    test('scanForSplit rejects control-char/symlink sourceDir and skips symlinked images', async () => {
      const root = makeTmpDir('m89-sdp-scan-');
      const srcDir = path.join(root, 'src');
      const outside = makeTmpDir('m89-sdp-outside-');
      fs.mkdirSync(srcDir, { recursive: true });

      const realImg = path.join(srcDir, 'real.png');
      const outsideImg = path.join(outside, 'secret.png');
      const linkImg = path.join(srcDir, 'link.png');
      const linkDir = path.join(root, 'src-link');

      fs.writeFileSync(realImg, portraitPngBuf);
      fs.writeFileSync(outsideImg, portraitPngBuf);
      fs.symlinkSync(outsideImg, linkImg);
      fs.symlinkSync(srcDir, linkDir);

      expect((await scanForSplit({ sourceDir: `${srcDir}\n` })).ok).toBe(false);
      expect((await scanForSplit({ sourceDir: linkDir })).ok).toBe(false);

      const folderRes = await scanForSplit({ sourceDir: srcDir });
      expect(folderRes.ok).toBe(true);
      expect(folderRes.images.map((i) => i.relativePath)).toEqual(['real.png']);

      const filesRes = await scanForSplit({ sourceFiles: [realImg, linkImg] });
      expect(filesRes.ok).toBe(true);
      expect(filesRes.images.map((i) => i.relativePath)).toEqual(['real.png']);
    });

    test('splitImageWithSharp rejects control chars, symlink IO targets, and handles NaN config safely', async () => {
      const root = makeTmpDir('m89-sdp-sharp-');
      const src = path.join(root, 'spread.png');
      const outA = path.join(root, 'a.png');
      const outB = path.join(root, 'b.png');
      const linkIn = path.join(root, 'in-link.png');
      const linkOut = path.join(root, 'out-link.png');
      const victim = path.join(root, 'victim.txt');

      fs.writeFileSync(src, spreadPngBuf);
      fs.writeFileSync(victim, 'preserve-target', 'utf8');
      fs.symlinkSync(src, linkIn);
      fs.symlinkSync(victim, linkOut);

      await expect(splitImageWithSharp(`${src}\n`, outA, outB, 'ltr', 'png')).rejects.toThrow();
      await expect(splitImageWithSharp(linkIn, outA, outB, 'ltr', 'png')).rejects.toThrow();
      await expect(splitImageWithSharp(src, linkOut, outB, 'ltr', 'png')).rejects.toThrow();
      expect(fs.readFileSync(victim, 'utf8')).toBe('preserve-target');

      // NaN values in customConfig must fall back safely without throwing or writing NaN geometry
      const res = await splitImageWithSharp(src, outA, outB, 'ltr', 'png', {
        topRatio: Number.NaN,
        bottomRatio: Number.NaN,
        rotation: Number.NaN,
      });
      expect(res.width).toBe(200);
      expect(res.height).toBe(100);
      expect(fs.existsSync(outA)).toBe(true);
      expect(fs.existsSync(outB)).toBe(true);
    });

    test('splitDoublePages rejects control-char/symlink outputDir and refuses overwriting symlink destination', async () => {
      const root = makeTmpDir('m89-sdp-batch-');
      const srcDir = path.join(root, 'src');
      const outDir = path.join(root, 'out');
      const realOut = path.join(root, 'real-out');
      const linkOutDir = path.join(root, 'link-out');
      const victim = path.join(root, 'victim.txt');

      fs.mkdirSync(srcDir, { recursive: true });
      fs.mkdirSync(outDir, { recursive: true });
      fs.mkdirSync(realOut, { recursive: true });
      fs.writeFileSync(path.join(srcDir, 'single.png'), portraitPngBuf);
      fs.writeFileSync(victim, 'intact-copy-target', 'utf8');
      fs.symlinkSync(realOut, linkOutDir);
      fs.symlinkSync(victim, path.join(outDir, 'single.png'));

      expect((await splitDoublePages({ sourceDir: srcDir, outputDir: `${outDir}\r` })).ok).toBe(false);
      expect((await splitDoublePages({ sourceDir: srcDir, outputDir: linkOutDir })).ok).toBe(false);

      const res = await splitDoublePages({ sourceDir: srcDir, outputDir: outDir });
      expect(res.ok).toBe(false);
      expect(res.failed).toBe(1);
      expect(fs.readFileSync(victim, 'utf8')).toBe('intact-copy-target');
    });
  });

  describe('rotateDoublePage hardening', () => {
    test('rotateImage90Clockwise and processImageForDoublePageRotation reject control chars and symlink input/output', async () => {
      const root = makeTmpDir('m89-rot-');
      const spread = path.join(root, 'spread.png');
      const portrait = path.join(root, 'portrait.png');
      const note = path.join(root, 'note.txt');
      const victim = path.join(root, 'victim.txt');
      const linkIn = path.join(root, 'link-in.png');
      const linkOut = path.join(root, 'link-out.png');
      const linkNoteOut = path.join(root, 'link-note.txt');

      fs.writeFileSync(spread, spreadPngBuf);
      fs.writeFileSync(portrait, portraitPngBuf);
      fs.writeFileSync(note, 'hello', 'utf8');
      fs.writeFileSync(victim, 'untouched', 'utf8');
      fs.symlinkSync(spread, linkIn);
      fs.symlinkSync(victim, linkOut);
      fs.symlinkSync(victim, linkNoteOut);

      await expect(rotateImage90Clockwise(`${spread}\n`, path.join(root, 'o1.png'))).rejects.toThrow();
      await expect(rotateImage90Clockwise(linkIn, path.join(root, 'o2.png'))).rejects.toThrow();
      await expect(rotateImage90Clockwise(spread, linkOut)).rejects.toThrow();
      expect(fs.readFileSync(victim, 'utf8')).toBe('untouched');

      // Must refuse symlink output in rotation path, portrait copy path, and non-image copy path
      await expect(processImageForDoublePageRotation(linkIn, path.join(root, 'o3.png'))).rejects.toThrow();
      await expect(processImageForDoublePageRotation(spread, linkOut, { threshold: 1.2 })).rejects.toThrow();
      await expect(processImageForDoublePageRotation(portrait, linkOut, { threshold: 1.2 })).rejects.toThrow();
      await expect(processImageForDoublePageRotation(note, linkNoteOut, { threshold: 1.2 })).rejects.toThrow();
      expect(fs.readFileSync(victim, 'utf8')).toBe('untouched');
    });

    test('createTempProcessingDir rejects traversal and unsafe prefixes', () => {
      expect(() => createTempProcessingDir('../evil')).toThrow();
      expect(() => createTempProcessingDir('nested/dir')).toThrow();
      expect(() => createTempProcessingDir('bad\nprefix')).toThrow();
    });
  });

  describe('combineCbz hardening', () => {
    test('rejects control chars before trim, symlink inputs/dirs, directories, and symlink output targets', async () => {
      const root = makeTmpDir('m89-combine-');
      const realCbz1 = path.join(root, 'vol1.cbz');
      const realCbz2 = path.join(root, 'vol2.cbz');
      const dirAsCbz = path.join(root, 'folder.cbz');
      const outDir = path.join(root, 'out');
      const realOut = path.join(root, 'real-out');
      const linkOutDir = path.join(root, 'link-out');
      const linkInputCbz = path.join(root, 'link-in.cbz');
      const victim = path.join(root, 'victim.txt');

      fs.mkdirSync(dirAsCbz, { recursive: true });
      fs.mkdirSync(outDir, { recursive: true });
      fs.mkdirSync(realOut, { recursive: true });
      await createMinimalCbz(realCbz1, { '01.png': portraitPngBuf });
      await createMinimalCbz(realCbz2, { '02.png': portraitPngBuf });
      fs.writeFileSync(victim, 'do-not-touch', 'utf8');
      fs.symlinkSync(realCbz1, linkInputCbz);
      fs.symlinkSync(realOut, linkOutDir);
      const linkOutCbz = path.join(outDir, 'Merged.cbz');
      fs.symlinkSync(victim, linkOutCbz);

      expect((await combineCbz({ inputFiles: [`${realCbz1}\n`], outputDir: outDir })).ok).toBe(false);
      expect((await combineCbz({ inputFiles: [realCbz1], outputDir: `${outDir}\r` })).ok).toBe(false);
      expect((await combineCbz({ inputFiles: [realCbz1], outputDir: outDir, outputFileName: 'bad\nname' })).ok).toBe(false);
      expect((await combineCbz({ inputFiles: [realCbz1, linkInputCbz], outputDir: outDir })).ok).toBe(false);
      expect((await combineCbz({ inputFiles: [realCbz1, dirAsCbz], outputDir: outDir })).ok).toBe(false);
      expect((await combineCbz({ inputFiles: [realCbz1, realCbz2], outputDir: linkOutDir })).ok).toBe(false);

      const symOutRes = await combineCbz({
        inputFiles: [realCbz1, realCbz2],
        outputDir: outDir,
        outputFileName: 'Merged',
      });
      expect(symOutRes.ok).toBe(false);
      expect(fs.lstatSync(linkOutCbz).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(victim, 'utf8')).toBe('do-not-touch');
    });
  });

  describe('splitCbz hardening', () => {
    test('rejects control chars before trim, symlink inputs/dirs, directories, and symlink output parts', async () => {
      const root = makeTmpDir('m89-splitcbz-');
      const realCbz = path.join(root, 'book.cbz');
      const dirAsCbz = path.join(root, 'folder.cbz');
      const outDir = path.join(root, 'out');
      const realOut = path.join(root, 'real-out');
      const linkOutDir = path.join(root, 'link-out');
      const linkInputCbz = path.join(root, 'link-book.cbz');
      const victim = path.join(root, 'victim.txt');

      fs.mkdirSync(dirAsCbz, { recursive: true });
      fs.mkdirSync(outDir, { recursive: true });
      fs.mkdirSync(realOut, { recursive: true });
      await createMinimalCbz(realCbz, { '01.png': portraitPngBuf });
      fs.writeFileSync(victim, 'still-safe', 'utf8');
      fs.symlinkSync(realCbz, linkInputCbz);
      fs.symlinkSync(realOut, linkOutDir);
      const partLink = path.join(outDir, 'SafeBook - Part 01.cbz');
      fs.symlinkSync(victim, partLink);

      expect((await splitCbz({ inputFile: `${realCbz}\n`, outputDir: outDir, maxBytes: 1024 * 1024 })).ok).toBe(false);
      expect((await splitCbz({ inputFile: realCbz, outputDir: `${outDir}\n`, maxBytes: 1024 * 1024 })).ok).toBe(false);
      expect((await splitCbz({ inputFile: realCbz, outputDir: outDir, maxBytes: 1024 * 1024, outputBaseName: 'bad\nbase' })).ok).toBe(false);
      expect((await splitCbz({ inputFile: linkInputCbz, outputDir: outDir, maxBytes: 1024 * 1024 })).ok).toBe(false);
      expect((await splitCbz({ inputFile: dirAsCbz, outputDir: outDir, maxBytes: 1024 * 1024 })).ok).toBe(false);
      expect((await splitCbz({ inputFile: realCbz, outputDir: linkOutDir, maxBytes: 1024 * 1024 })).ok).toBe(false);

      const symPartRes = await splitCbz({
        inputFile: realCbz,
        outputDir: outDir,
        maxBytes: 1024 * 1024,
        outputBaseName: 'SafeBook',
      });
      expect(symPartRes.ok).toBe(false);
      expect(fs.lstatSync(partLink).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(victim, 'utf8')).toBe('still-safe');
    });
  });

  describe('renameApply hardening', () => {
    test('rejects control chars in fromAbs/toAbs before trim and blocks .. segments', async () => {
      const root = makeTmpDir('m89-rename-val-');
      const a = path.join(root, 'a.txt');
      fs.writeFileSync(a, 'x', 'utf8');

      const resCtrlFrom = await applyRenamePlan({
        ops: [{ fromAbs: `${a}\n`, toAbs: path.join(root, 'b.txt') }],
      });
      expect(resCtrlFrom.ok).toBe(false);

      const resCtrlTo = await applyRenamePlan({
        ops: [{ fromAbs: a, toAbs: `${path.join(root, 'b.txt')}\r` }],
      });
      expect(resCtrlTo.ok).toBe(false);

      const resDotDot = await applyRenamePlan({
        ops: [{ fromAbs: a, toAbs: `${root}/../outside.txt` }],
      });
      expect(resDotDot.ok).toBe(false);
      expect(fs.existsSync(a)).toBe(true);
    });

    test('refuses deleting symlinks, renaming symlinks, or overwriting symlink destinations', async () => {
      const root = makeTmpDir('m89-rename-sym-');
      const realFile = path.join(root, 'real.txt');
      const victim = path.join(root, 'victim.txt');
      const symFrom = path.join(root, 'sym-from.txt');
      const symTo = path.join(root, 'sym-to.txt');
      const trashSpy = jest.fn(async () => {});

      fs.writeFileSync(realFile, 'real-content', 'utf8');
      fs.writeFileSync(victim, 'victim-content', 'utf8');
      fs.symlinkSync(victim, symFrom);
      fs.symlinkSync(victim, symTo);

      // Delete symlink op must fail without calling trashItem
      const delRes = await applyRenamePlan({
        ops: [{ opType: 'delete', fromAbs: symFrom }],
        trashItem: trashSpy,
      });
      expect(delRes.ok).toBe(false);
      expect(trashSpy).not.toHaveBeenCalled();
      expect(fs.lstatSync(symFrom).isSymbolicLink()).toBe(true);

      // Rename from symlink must fail cleanly
      const renameSymSrcRes = await applyRenamePlan({
        ops: [{ fromAbs: symFrom, toAbs: path.join(root, 'new.txt') }],
      });
      expect(renameSymSrcRes.ok).toBe(false);
      expect(fs.lstatSync(symFrom).isSymbolicLink()).toBe(true);

      // Rename onto existing symlink must fail without overwriting target or removing victim
      const renameSymDstRes = await applyRenamePlan({
        ops: [{ fromAbs: realFile, toAbs: symTo }],
      });
      expect(renameSymDstRes.ok).toBe(false);
      expect(fs.readFileSync(realFile, 'utf8')).toBe('real-content');
      expect(fs.lstatSync(symTo).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(victim, 'utf8')).toBe('victim-content');
    });
  });
});
