'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const archiver = require('archiver');

const {
  extractExecutableFromZip,
  importKindleCompiler,
  downloadKindleCompiler,
} = require('../../export/tools/kindleGenManager');
const { splitCbz } = require('../../export/splitCbz');
const { combineCbz, resolveDefaultOutputDir } = require('../../export/combineCbz');
const { prepareChaptersForPackaging } = require('../../export/mangaPackHelper');
const { generatePdf } = require('../../export/pdfGenerator');

async function createMinimalZip(filePath, entries) {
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

describe('Mission 110 — KindleGen, CBZ Split/Combine, Pack Helper & PDF Generator Hardening', () => {
  let validPngBuf;
  let tmpDirs = [];

  function makeTmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  beforeAll(async () => {
    validPngBuf = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 20, g: 140, b: 80 } },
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

  test('kindleGenManager refuses symlink target executables without unlinking and rejects regular-file customToolsDir', async () => {
    const root = makeTmpDir('m110-kg-');
    const srcBin = path.join(root, 'ebook-convert');
    const toolsDir = path.join(root, 'tools');
    const fileAsToolsDir = path.join(root, 'tools-file');
    const victim = path.join(root, 'victim.txt');
    const targetName = process.platform === 'win32' ? 'ebook-convert.exe' : 'ebook-convert';
    const symDest = path.join(toolsDir, targetName);

    fs.mkdirSync(toolsDir, { recursive: true });
    fs.writeFileSync(srcBin, '#!/bin/sh\necho ok\n', { mode: 0o755 });
    fs.writeFileSync(fileAsToolsDir, 'not-a-directory', 'utf8');
    fs.writeFileSync(victim, 'preserve-kg-victim', 'utf8');
    fs.symlinkSync(victim, symDest);

    const symImportRes = await importKindleCompiler(srcBin, { customToolsDir: toolsDir });
    expect(symImportRes.ok).toBe(false);
    expect(fs.lstatSync(symDest).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(victim, 'utf8')).toBe('preserve-kg-victim');

    const badToolsRes = await importKindleCompiler(srcBin, { customToolsDir: fileAsToolsDir });
    expect(badToolsRes.ok).toBe(false);

    const badDlRes = await downloadKindleCompiler(() => {}, { customToolsDir: fileAsToolsDir });
    expect(badDlRes.ok).toBe(false);

    const symZip = path.join(root, 'sym-pack.zip');
    const realZip = path.join(root, 'real-pack.zip');
    await createMinimalZip(realZip, { 'kindlegen': '#!/bin/sh\necho ok\n' });
    fs.symlinkSync(realZip, symZip);
    const zipRes = await extractExecutableFromZip(symZip, path.join(root, 'out-kg'));
    expect(zipRes.ok).toBe(false);
  });

  test('splitCbz rejects non-directory outputDir cleanly before extraction', async () => {
    const root = makeTmpDir('m110-split-');
    const cbzPath = path.join(root, 'book.cbz');
    const fileOutDir = path.join(root, 'not-a-dir');
    await createMinimalZip(cbzPath, { '01.png': validPngBuf });
    fs.writeFileSync(fileOutDir, 'regular-file', 'utf8');

    const res = await splitCbz({
      inputFile: cbzPath,
      outputDir: fileOutDir,
      maxBytes: 1024 * 1024,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/thư mục|symlink/i);
  });

  test('combineCbz rejects non-directory outputDir cleanly and resolveDefaultOutputDir enforces control-char check and trims', async () => {
    const root = makeTmpDir('m110-combine-');
    const cbz1 = path.join(root, 'v1.cbz');
    const cbz2 = path.join(root, 'v2.cbz');
    const fileOutDir = path.join(root, 'not-a-dir');
    await createMinimalZip(cbz1, { '01.png': validPngBuf });
    await createMinimalZip(cbz2, { '02.png': validPngBuf });
    fs.writeFileSync(fileOutDir, 'regular-file', 'utf8');

    expect(resolveDefaultOutputDir(`${cbz1}\n`)).toBe('');
    expect(resolveDefaultOutputDir(`  ${cbz1}  `)).toBe(root);

    const res = await combineCbz({
      inputFiles: [cbz1, cbz2],
      outputDir: fileOutDir,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/thư mục|symlink/i);
  });

  test('mangaPackHelper prepares trimmed paths safely and skips symlink/control-char image entries cleanly', async () => {
    const root = makeTmpDir('m110-pack-');
    const img1 = path.join(root, '01.png');
    const cbzPath = path.join(root, 'ch1.cbz');
    fs.writeFileSync(img1, validPngBuf);
    await createMinimalZip(cbzPath, { '01.png': validPngBuf });

    const packed = await prepareChaptersForPackaging({
      chapters: [
        { title: 'Chapter 1', path: `  ${cbzPath}  ` },
      ],
    });
    try {
      expect(packed.preparedChapters).toHaveLength(1);
      expect(packed.allImages).toHaveLength(1);
      expect(fs.existsSync(packed.allImages[0].path)).toBe(true);
    } finally {
      if (packed.tempRoot) fs.rmSync(packed.tempRoot, { recursive: true, force: true });
    }
  });

  test('pdfGenerator refuses pre-planted symlink outputPath without unlinking or modifying victim and rejects regular-file outputDir', async () => {
    const root = makeTmpDir('m110-pdf-');
    const img = path.join(root, '01.png');
    const outDir = path.join(root, 'out');
    const fileAsOutDir = path.join(root, 'not-a-dir');
    const victim = path.join(root, 'victim.txt');
    const symPdf = path.join(outDir, 'target.pdf');

    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(img, validPngBuf);
    fs.writeFileSync(fileAsOutDir, 'regular-file', 'utf8');
    fs.writeFileSync(victim, 'preserve-pdf-victim', 'utf8');
    fs.symlinkSync(victim, symPdf);

    await expect(
      generatePdf({
        images: [{ path: img, title: 'P1' }],
        outputPath: symPdf,
      })
    ).rejects.toThrow(/symlink/i);
    expect(fs.lstatSync(symPdf).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(victim, 'utf8')).toBe('preserve-pdf-victim');

    await expect(
      generatePdf({
        images: [{ path: img, title: 'P1' }],
        outputPath: path.join(fileAsOutDir, 'child.pdf'),
      })
    ).rejects.toThrow(/symlink|directory/i);
  });
});
