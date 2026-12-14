const fs = require('fs');
const os = require('os');
const path = require('path');
const archiver = require('archiver');

const mockTrashItem = jest.fn(async () => {});
jest.mock(
  'electron',
  () => ({
    shell: { trashItem: mockTrashItem },
    app: { getPath: () => require('os').tmpdir() },
  }),
  { virtual: true }
);

const scanner = require('../../export/image/duplicateImageScanner');
const { splitCbz } = require('../../export/splitCbz');
const { combineCbz } = require('../../export/combineCbz');

async function createMinimalCbz(filePath, entries) {
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(filePath);
    const archive = archiver('zip');
    out.on('close', resolve);
    out.on('error', reject);
    archive.on('error', reject);
    archive.pipe(out);
    for (const [name, content] of Object.entries(entries)) {
      archive.append(Buffer.from(content), { name });
    }
    archive.finalize();
  });
}

describe('Mission 34: duplicateImageScanner hardening', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dup-hardening-'));
    mockTrashItem.mockReset();
    mockTrashItem.mockImplementation(async () => {});
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('expandScanBuckets rejects empty or whitespace rootPath without falling back to cwd', () => {
    expect(scanner.expandScanBuckets('')).toEqual([]);
    expect(scanner.expandScanBuckets('   ')).toEqual([]);
    expect(scanner.expandScanBuckets(null)).toEqual([]);
  });

  it('isPathUnderAllowedRoots rejects empty roots and empty filePath', () => {
    const sample = path.join(process.cwd(), 'package.json');
    expect(scanner.isPathUnderAllowedRoots(sample, [''])).toBe(false);
    expect(scanner.isPathUnderAllowedRoots(sample, ['   '])).toBe(false);
    expect(scanner.isPathUnderAllowedRoots('', [tmpRoot])).toBe(false);
    expect(scanner.isPathUnderAllowedRoots('   ', [tmpRoot])).toBe(false);
  });

  it('deleteFilesUnderRoots rejects empty allowedRoots even if target is under process.cwd()', async () => {
    const inCwd = path.join(process.cwd(), 'package.json');
    const res = await scanner.deleteFilesUnderRoots([inCwd], ['', '   ']);
    expect(res.deleted).toEqual([]);
    expect(res.errors).toHaveLength(1);
    expect(mockTrashItem).not.toHaveBeenCalled();
  });

  it('deleteFilesUnderRoots rejects deleting the allowed root directory itself before trashItem', async () => {
    const scanDir = path.join(tmpRoot, 'scan-dir');
    fs.mkdirSync(scanDir, { recursive: true });
    const innerFile = path.join(scanDir, 'inside.jpg');
    fs.writeFileSync(innerFile, 'jpg');

    const res = await scanner.deleteFilesUnderRoots([scanDir], [scanDir]);
    expect(res.deleted).toEqual([]);
    expect(res.errors).toHaveLength(1);
    expect(fs.existsSync(scanDir)).toBe(true);
    expect(fs.existsSync(innerFile)).toBe(true);
    expect(mockTrashItem).not.toHaveBeenCalled();
  });

  it('deleteFilesUnderRoots blocks symlink inside root pointing outside allowedRoots', async () => {
    const scanDir = path.join(tmpRoot, 'scan-dir');
    const outsideDir = path.join(tmpRoot, 'outside-dir');
    fs.mkdirSync(scanDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const outsideSecret = path.join(outsideDir, 'secret.jpg');
    fs.writeFileSync(outsideSecret, 'secret');

    const escapingFileLink = path.join(scanDir, 'escape.jpg');
    fs.symlinkSync(outsideSecret, escapingFileLink);

    const escapingDirLink = path.join(scanDir, 'escape-dir');
    fs.symlinkSync(outsideDir, escapingDirLink);
    const viaDirLink = path.join(escapingDirLink, 'secret.jpg');

    const res = await scanner.deleteFilesUnderRoots([escapingFileLink, viaDirLink], [scanDir]);
    expect(res.deleted).toEqual([]);
    expect(res.errors).toHaveLength(2);
    expect(fs.existsSync(outsideSecret)).toBe(true);
    expect(mockTrashItem).not.toHaveBeenCalled();
  });

  it('deleteFilesUnderRoots still permits explicit regular-file root allowlist', async () => {
    const singleFile = path.join(tmpRoot, 'single.png');
    fs.writeFileSync(singleFile, 'img');
    mockTrashItem.mockImplementation(async (p) => {
      fs.unlinkSync(p);
    });

    const res = await scanner.deleteFilesUnderRoots([singleFile], [singleFile]);
    expect(res.errors).toEqual([]);
    expect(res.deleted).toEqual([path.resolve(singleFile)]);
    expect(fs.existsSync(singleFile)).toBe(false);
    expect(mockTrashItem).toHaveBeenCalledTimes(1);
  });
});

describe('Mission 34: splitCbz hardening', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'splitcbz-hardening-'));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('rejects null opts, empty paths, and non-positive maxBytes cleanly', async () => {
    expect(await splitCbz(null)).toMatchObject({ ok: false });
    expect(await splitCbz({ inputFile: '', outputDir: tmpRoot, maxBytes: 1024 })).toMatchObject({ ok: false });
    const dummy = path.join(tmpRoot, 'in.cbz');
    await createMinimalCbz(dummy, { 'ch1/01.png': 'abc' });
    expect(await splitCbz({ inputFile: dummy, outputDir: '', maxBytes: 1024 })).toMatchObject({ ok: false });
    expect(await splitCbz({ inputFile: dummy, outputDir: tmpRoot, maxBytes: 0 })).toMatchObject({ ok: false });
    expect(await splitCbz({ inputFile: dummy, outputDir: tmpRoot, maxBytes: -5 })).toMatchObject({ ok: false });
    expect(await splitCbz({ inputFile: dummy, outputDir: tmpRoot, maxBytes: Number.NaN })).toMatchObject({ ok: false });
  });

  it('rejects outputBaseName containing path traversal or separators', async () => {
    const dummy = path.join(tmpRoot, 'in.cbz');
    const outDir = path.join(tmpRoot, 'out');
    await createMinimalCbz(dummy, { 'ch1/01.png': 'abc' });

    for (const badName of ['../evil', 'nested/name', 'nested\\name', '..', '.']) {
      const res = await splitCbz({
        inputFile: dummy,
        outputDir: outDir,
        maxBytes: 1024 * 1024,
        outputBaseName: badName,
      });
      expect(res.ok).toBe(false);
    }
  });

  it('writes split parts atomically via temporary .part file + rename and leaves no .part leftovers', async () => {
    const dummy = path.join(tmpRoot, 'story.cbz');
    const outDir = path.join(tmpRoot, 'out');
    await createMinimalCbz(dummy, {
      'ch1/01.png': 'a'.repeat(100),
      'ch2/01.png': 'b'.repeat(100),
    });

    const renameSpy = jest.spyOn(fs, 'renameSync');
    try {
      const res = await splitCbz({
        inputFile: dummy,
        outputDir: outDir,
        maxBytes: 50,
        outputBaseName: 'SafeStory',
      });
      expect(res.ok).toBe(true);
      expect(renameSpy).toHaveBeenCalled();
      expect(renameSpy.mock.calls.some(([src]) => String(src).includes('.part-'))).toBe(true);
      const outEntries = fs.readdirSync(outDir);
      expect(outEntries.some((f) => f.includes('.part-'))).toBe(false);
      expect(outEntries.filter((f) => f.endsWith('.cbz')).length).toBeGreaterThanOrEqual(1);
    } finally {
      renameSpy.mockRestore();
    }
  });
});

describe('Mission 34: combineCbz hardening', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'combinecbz-hardening-'));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('returns { ok: false, error } without TypeError on empty inputFiles or invalid opts', async () => {
    expect(await combineCbz(null)).toMatchObject({ ok: false });
    expect(await combineCbz({ inputFiles: [], outputDir: tmpRoot })).toMatchObject({ ok: false });
    expect(await combineCbz({ inputFiles: [''], outputDir: tmpRoot })).toMatchObject({ ok: false });

    const dummy = path.join(tmpRoot, 'a.cbz');
    await createMinimalCbz(dummy, { '01.png': 'abc' });
    expect(await combineCbz({ inputFiles: [dummy], outputDir: '' })).toMatchObject({ ok: false });
  });

  it('rejects outputFileName containing path traversal or separators', async () => {
    const dummy = path.join(tmpRoot, 'a.cbz');
    const outDir = path.join(tmpRoot, 'out');
    await createMinimalCbz(dummy, { '01.png': 'abc' });

    for (const badName of ['../evil.cbz', 'sub/out.cbz', 'sub\\out.cbz', '..', '.']) {
      const res = await combineCbz({
        inputFiles: [dummy],
        outputDir: outDir,
        outputFileName: badName,
      });
      expect(res.ok).toBe(false);
    }
  });

  it('writes combined archive atomically via temporary .part file + rename and leaves no .part leftovers', async () => {
    const a = path.join(tmpRoot, 'vol1.cbz');
    const b = path.join(tmpRoot, 'vol2.cbz');
    const outDir = path.join(tmpRoot, 'out');
    await createMinimalCbz(a, { '01.png': 'hello' });
    await createMinimalCbz(b, { '02.png': 'world' });

    const renameSpy = jest.spyOn(fs, 'renameSync');
    try {
      const res = await combineCbz({
        inputFiles: [a, b],
        outputDir: outDir,
        outputFileName: 'CombinedVol',
      });
      expect(res.ok).toBe(true);
      expect(fs.existsSync(res.outputFile)).toBe(true);
      expect(renameSpy).toHaveBeenCalled();
      expect(renameSpy.mock.calls.some(([src]) => String(src).includes('.part-'))).toBe(true);
      const outEntries = fs.readdirSync(outDir);
      expect(outEntries.some((f) => f.includes('.part-'))).toBe(false);
    } finally {
      renameSpy.mockRestore();
    }
  });
});
