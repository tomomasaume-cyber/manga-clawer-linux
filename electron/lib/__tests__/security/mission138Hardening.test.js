'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { createTriggerAdapters } = require('../../workflow/adapters/triggerAdapters');
const ortLoader = require('../../translate/pipeline/ortLoader');
const { pdfToPng } = require('../../shared/pdfToPng');
const { downloadImageToFile } = require('../../download/connector/connectorDownloadUtils');
const { downloadMangaFireImageToFile } = require('../../download/connector/mangaFireImageDownload');

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489000000' +
    '0d49444154789c63f8cfc0f01f0001050102b39b8b3a0000000049454e44ae426082',
  'hex',
);

describe('Mission 138 — Triggers, ORT Loader, PDF Renderer & Connector Downloads Hardening', () => {
  let tmpDirs = [];

  function makeTmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    jest.restoreAllMocks();
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tmpDirs = [];
  });

  test('triggerAdapters reject symlinked ancestor dirs in folder_trigger and manga_crawler', async () => {
    const root = makeTmpDir('m138-trig-');
    const realDir = path.join(root, 'real');
    const symDir = path.join(root, 'sym');
    const outsideOut = path.join(root, 'outside-out');
    const symOutParent = path.join(root, 'sym-out');
    fs.mkdirSync(path.join(realDir, 'manga'), { recursive: true });
    fs.mkdirSync(outsideOut, { recursive: true });
    fs.symlinkSync(realDir, symDir);
    fs.symlinkSync(outsideOut, symOutParent);

    const adapters = createTriggerAdapters({});

    await expect(
      adapters.folder_trigger({ data: { folderPath: path.join(symDir, 'manga') } }, {}),
    ).rejects.toThrow(/symlink|hợp lệ/i);

    await expect(
      adapters.manga_crawler(
        {
          data: {
            defaultUrl: 'https://example.com/manga',
            mangaTitle: 'Test',
            outputBaseDir: path.join(symOutParent, 'nested'),
            cachedChapters: [{ title: 'Ch 1', url: 'https://example.com/ch1' }],
          },
        },
        {},
      ),
    ).rejects.toThrow(/symlink/i);
    expect(fs.existsSync(path.join(outsideOut, 'nested'))).toBe(false);
  });

  test('ortLoader rejects onnxruntime directories accessed through a symlinked ancestor directory', () => {
    const root = makeTmpDir('m138-ort-');
    const outsideDir = path.join(root, 'outside');
    const onnxDir = path.join(outsideDir, 'onnxruntime-node');
    const symParent = path.join(root, 'sym-parent');
    fs.mkdirSync(onnxDir, { recursive: true });
    fs.writeFileSync(path.join(onnxDir, 'package.json'), JSON.stringify({ name: 'onnxruntime-node', main: 'index.js' }), 'utf8');
    fs.writeFileSync(path.join(onnxDir, 'index.js'), 'module.exports = {};', 'utf8');
    fs.symlinkSync(outsideDir, symParent);

    expect(ortLoader._validateOnnxDir(onnxDir)).toBe(fs.realpathSync(onnxDir));
    expect(ortLoader._validateOnnxDir(path.join(symParent, 'onnxruntime-node'))).toBeNull();
  });

  test('pdfToPng rejects symlinked ancestor dirs on pdfPath (pre-readFile) and outputFolder (pre-mkdir)', async () => {
    const root = makeTmpDir('m138-pdfpng-');
    const realDir = path.join(root, 'pdfs');
    const symDir = path.join(root, 'sym-pdfs');
    const outsideOut = path.join(root, 'outside-out');
    const symOutParent = path.join(root, 'sym-out');
    fs.mkdirSync(realDir, { recursive: true });
    fs.mkdirSync(outsideOut, { recursive: true });
    fs.symlinkSync(realDir, symDir);
    fs.symlinkSync(outsideOut, symOutParent);

    const fakePdf = path.join(realDir, 'doc.pdf');
    fs.writeFileSync(fakePdf, '%PDF-1.4\n', 'utf8');

    const readSpy = jest.spyOn(fs.promises, 'readFile');
    await expect(pdfToPng(path.join(symDir, 'doc.pdf'), { returnMetadataOnly: true })).rejects.toThrow(/UNSUPPORTED_PDF_FILE|symlink/i);
    expect(readSpy).not.toHaveBeenCalled();

    const mkdirSpy = jest.spyOn(fs.promises, 'mkdir');
    await expect(
      pdfToPng(Buffer.from('%PDF-1.4\n'), { outputFolder: path.join(symOutParent, 'pages') }),
    ).rejects.toThrow(/symlink|output folder/i);
    expect(mkdirSpy).not.toHaveBeenCalled();
  });

  test('connectorDownloadUtils rejects symlinked ancestor dirs and writes temp files with wx+0600', async () => {
    const root = makeTmpDir('m138-conndl-');
    const outsideDir = path.join(root, 'outside');
    const symParent = path.join(root, 'sym-parent');
    const safeDir = path.join(root, 'safe');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(safeDir, { recursive: true });
    fs.symlinkSync(outsideDir, symParent);

    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      headers: { get: () => null },
      arrayBuffer: async () => Uint8Array.from(PNG_1X1).buffer,
    });

    const symRes = await downloadImageToFile('https://example.com/1.png', path.join(symParent, 'nested', '1.png'));
    expect(symRes.ok).toBe(false);
    expect(fs.existsSync(path.join(outsideDir, 'nested'))).toBe(false);

    const writeSpy = jest.spyOn(fs, 'writeFileSync');
    const okRes = await downloadImageToFile('https://example.com/1.png', path.join(safeDir, '1.png'));
    expect(okRes.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalled();
    expect(writeSpy).toHaveBeenCalledWith(
      expect.stringMatching(/\.part-/),
      expect.any(Buffer),
      expect.objectContaining({ mode: 0o600, flag: 'wx' }),
    );
  });

  test('mangaFireImageDownload rejects symlinked ancestor dirs and writes temp file with wx+0600', async () => {
    const root = makeTmpDir('m138-mf-');
    const outsideDir = path.join(root, 'outside');
    const symParent = path.join(root, 'sym-parent');
    const safeDir = path.join(root, 'safe');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(safeDir, { recursive: true });
    fs.symlinkSync(outsideDir, symParent);

    const fakeFetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'image/png' : null) },
      arrayBuffer: async () => Uint8Array.from(PNG_1X1).buffer,
    }));

    const symRes = await downloadMangaFireImageToFile(
      'https://cdn.mangafire.to/p/1.png',
      path.join(symParent, 'nested', '1.png'),
      {},
      undefined,
      fakeFetch,
    );
    expect(symRes.ok).toBe(false);
    expect(fs.existsSync(path.join(outsideDir, 'nested'))).toBe(false);

    const writeSpy = jest.spyOn(fs, 'writeFileSync');
    const okRes = await downloadMangaFireImageToFile(
      'https://cdn.mangafire.to/p/1.png',
      path.join(safeDir, '1.png'),
      {},
      undefined,
      fakeFetch,
    );
    expect(okRes.ok).toBe(true);
    expect(writeSpy).toHaveBeenCalledWith(
      expect.stringMatching(/\.tmp\./),
      expect.any(Buffer),
      expect.objectContaining({ flag: 'wx', mode: 0o600 }),
    );
  });
});
