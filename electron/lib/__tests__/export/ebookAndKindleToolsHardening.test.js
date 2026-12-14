'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const archiver = require('archiver');

const {
  extractExecutableFromZip,
  importKindleCompiler,
} = require('../../export/tools/kindleGenManager');
const {
  writeFixedLayoutEpub,
  exportChaptersToEpub,
} = require('../../export/exportEpub');
const { generatePdf } = require('../../export/pdfGenerator');
const { exportChaptersToPdf } = require('../../export/exportPdf');

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

async function writeZipWithEntries(zipPath, buildFn) {
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(zipPath);
    const archive = archiver('zip');
    out.on('close', resolve);
    out.on('error', reject);
    archive.on('error', reject);
    archive.pipe(out);
    buildFn(archive);
    archive.finalize();
  });
}

describe('Mission 36: kindleGenManager hardening', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kg-hardening-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('extractExecutableFromZip blocks symlink traversal entries via safeExtractZip', async () => {
    const zipPath = path.join(tmpRoot, 'bad-symlink.zip');
    await writeZipWithEntries(zipPath, (archive) => {
      archive.symlink('kindlegen', '../outside-binary');
    });

    const dest = path.join(tmpRoot, 'tools', 'kindlegen');
    const res = await extractExecutableFromZip(zipPath, dest);
    expect(res.ok).toBe(false);
    expect(fs.existsSync(dest)).toBe(false);
  });

  it('extractExecutableFromZip promotes binary atomically via .part file + rename and leaves no .part leftovers', async () => {
    const zipPath = path.join(tmpRoot, 'ok-tool.zip');
    await writeZipWithEntries(zipPath, (archive) => {
      archive.append('#!/bin/sh\necho ok\n', { name: 'kindlegen' });
    });

    const toolsDir = path.join(tmpRoot, 'tools');
    const dest = path.join(toolsDir, process.platform === 'win32' ? 'kindlegen.exe' : 'kindlegen');
    const renameSpy = jest.spyOn(fs, 'renameSync');

    const res = await extractExecutableFromZip(zipPath, dest);
    expect(res.ok).toBe(true);
    expect(fs.existsSync(dest)).toBe(true);
    expect(renameSpy).toHaveBeenCalled();
    expect(renameSpy.mock.calls.some(([src]) => String(src).includes('.part-'))).toBe(true);
    expect(fs.readdirSync(toolsDir).some((f) => f.includes('.part-'))).toBe(false);
  });

  it('importKindleCompiler rejects invalid paths cleanly', async () => {
    expect(await importKindleCompiler(null, { customToolsDir: tmpRoot })).toMatchObject({ ok: false });
    expect(await importKindleCompiler('   ', { customToolsDir: tmpRoot })).toMatchObject({ ok: false });
  });

  it('importKindleCompiler rejects incompatible 32-bit Mach-O binary packaged inside a zip on macOS', async () => {
    if (process.platform !== 'darwin') return;

    const zipPath = path.join(tmpRoot, 'bad-macho32.zip');
    const badMachO = Buffer.from([0xce, 0xfa, 0xed, 0xfe, 0x07, 0x00, 0x00, 0x00]);
    await writeZipWithEntries(zipPath, (archive) => {
      archive.append(badMachO, { name: 'kindlegen' });
    });

    const toolsDir = path.join(tmpRoot, 'tools');
    const res = await importKindleCompiler(zipPath, { customToolsDir: toolsDir });
    expect(res.ok).toBe(false);
    expect(fs.existsSync(path.join(toolsDir, 'kindlegen'))).toBe(false);
  });
});

describe('Mission 36: exportEpub hardening', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'epub-hardening-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('rejects null/invalid opts in writeFixedLayoutEpub and exportChaptersToEpub cleanly', async () => {
    await expect(writeFixedLayoutEpub(null)).rejects.toThrow(/hợp lệ/i);
    await expect(exportChaptersToEpub(null)).rejects.toThrow(/hợp lệ/i);
  });

  it('writeFixedLayoutEpub creates missing parent dir and writes atomically via .part + rename', async () => {
    const imgPath = path.join(tmpRoot, '01.png');
    fs.writeFileSync(imgPath, TINY_PNG);

    const outDir = path.join(tmpRoot, 'nested-epub-dir');
    const outFile = path.join(outDir, 'vol1.epub');
    const renameSpy = jest.spyOn(fs, 'renameSync');

    const resPath = await writeFixedLayoutEpub({
      images: [{ path: imgPath, title: 'Ch1' }],
      outputPath: outFile,
      metadata: { title: 'Test EPUB' },
    });

    expect(resPath).toBe(outFile);
    expect(fs.existsSync(outFile)).toBe(true);
    expect(renameSpy).toHaveBeenCalled();
    expect(renameSpy.mock.calls.some(([src]) => String(src).includes('.part-'))).toBe(true);
    expect(fs.readdirSync(outDir).some((f) => f.includes('.part-'))).toBe(false);
  });
});

describe('Mission 36: pdfGenerator and exportPdf hardening', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-hardening-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('generatePdf writes atomically via .part + rename and leaves no .part leftovers', async () => {
    const imgPath = path.join(tmpRoot, '01.png');
    fs.writeFileSync(imgPath, TINY_PNG);

    const outDir = path.join(tmpRoot, 'out');
    const outFile = path.join(outDir, 'book.pdf');
    const renameSpy = jest.spyOn(fs, 'renameSync');

    await generatePdf({
      images: [{ path: imgPath, title: 'Ch1' }],
      outputPath: outFile,
      metadata: { title: 'Test PDF' },
    });

    expect(fs.existsSync(outFile)).toBe(true);
    expect(renameSpy).toHaveBeenCalled();
    expect(renameSpy.mock.calls.some(([src]) => String(src).includes('.part-'))).toBe(true);
    expect(fs.readdirSync(outDir).some((f) => f.includes('.part-'))).toBe(false);
  });

  it('generatePdf removes temp .part file and never leaves corrupt output .pdf when mid-generation fails', async () => {
    const img1 = path.join(tmpRoot, '01.png');
    const missingImg = path.join(tmpRoot, 'missing.png');
    fs.writeFileSync(img1, TINY_PNG);

    const outDir = path.join(tmpRoot, 'fail-out');
    const outFile = path.join(outDir, 'corrupt.pdf');

    await expect(
      generatePdf({
        images: [
          { path: img1, title: 'Ch1' },
          { path: missingImg, title: 'Ch1' },
        ],
        outputPath: outFile,
        metadata: { title: 'Broken PDF' },
      })
    ).rejects.toThrow(/not found/i);

    expect(fs.existsSync(outFile)).toBe(false);
    if (fs.existsSync(outDir)) {
      expect(fs.readdirSync(outDir)).toEqual([]);
    }
  });

  it('exportChaptersToPdf rejects null opts cleanly and writes singleVolume atomically', async () => {
    await expect(exportChaptersToPdf(null)).rejects.toThrow(/hợp lệ/i);

    const mangaDir = path.join(tmpRoot, 'Manga');
    const chDir = path.join(mangaDir, 'Ch1');
    fs.mkdirSync(chDir, { recursive: true });
    fs.writeFileSync(path.join(chDir, '01.png'), TINY_PNG);

    const outFile = path.join(tmpRoot, 'nested-pdf', 'vol.pdf');
    const res = await exportChaptersToPdf({
      mode: 'singleVolume',
      baseSaveDir: tmpRoot,
      mangaTitle: 'Manga',
      chapters: [{ title: 'Ch1', folderBasename: 'Ch1' }],
      outputFile: outFile,
      chapterFolderFormat: {},
      absoluteMangaDir: mangaDir,
    });

    expect(res).toEqual([outFile]);
    expect(fs.existsSync(outFile)).toBe(true);
  });
});
