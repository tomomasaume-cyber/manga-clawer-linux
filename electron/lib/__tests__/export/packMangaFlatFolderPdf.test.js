'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const archiver = require('archiver');
const sharp = require('sharp');

const mockHandlers = new Map();

jest.mock('electron', () => ({
  ipcMain: {
    handle: jest.fn((channel, fn) => {
      mockHandlers.set(channel, fn);
    }),
    removeHandler: jest.fn((channel) => {
      mockHandlers.delete(channel);
    }),
  },
  dialog: {
    showOpenDialog: jest.fn(),
    showSaveDialog: jest.fn(),
  },
  shell: {
    openPath: jest.fn(),
    showItemInFolder: jest.fn(),
  },
}));

const { registerExportIpc } = require('../../../ipc/export');

async function createSampleImage(imgPath) {
  const dir = path.dirname(imgPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const buf = await sharp({
    create: { width: 400, height: 600, channels: 3, background: { r: 220, g: 220, b: 220 } },
  })
    .jpeg()
    .toBuffer();
  fs.writeFileSync(imgPath, buf);
}

async function createCbzWithImage(cbzPath) {
  const buf = await sharp({
    create: { width: 400, height: 600, channels: 3, background: { r: 100, g: 150, b: 220 } },
  })
    .jpeg()
    .toBuffer();
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(cbzPath);
    const archive = archiver('zip', { zlib: { level: 1 } });
    out.on('close', resolve);
    archive.on('error', reject);
    archive.pipe(out);
    archive.append(buf, { name: '001.jpg' });
    archive.finalize();
  });
}

describe('ebook:scanMangaDir -> ebook:packManga for flat image folder & PDF chapterSplit', () => {
  let tmpRoot;
  let scanMangaDir;
  let packManga;

  beforeAll(() => {
    const mockContext = {
      getMainWindow: () => null,
      getChapterFolderSettings: () => ({}),
      materializeIfSession: async () => ({ ok: true, materialized: false }),
    };
    registerExportIpc(mockContext);
    scanMangaDir = mockHandlers.get('ebook:scanMangaDir');
    packManga = mockHandlers.get('ebook:packManga');
  });

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'flat-pack-pdf-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  test('packs a flat folder containing images directly into PDF (chapterSplit + pdfSeamless) without "Không có ảnh"', async () => {
    const flatChapterDir = path.join(tmpRoot, 'Oan gia chung nhà chap 136.7');
    await createSampleImage(path.join(flatChapterDir, '001.jpg'));
    await createSampleImage(path.join(flatChapterDir, '002.jpg'));

    const scanRes = await scanMangaDir(null, flatChapterDir);
    expect(scanRes.ok).toBe(true);
    expect(scanRes.chapters).toHaveLength(1);

    const outDir = path.join(tmpRoot, 'out_pdf');
    fs.mkdirSync(outDir, { recursive: true });

    const packRes = await packManga(null, {
      sourceDir: flatChapterDir,
      chapters: scanRes.chapters,
      targetFormat: 'pdf',
      outputDir: outDir,
      outputBaseName: '',
      options: {
        packMode: 'chapterSplit',
        pdfSeamless: true,
        rotateDoublePage: false,
      },
    });

    expect(packRes.error).toBeUndefined();
    expect(packRes.ok).toBe(true);
    expect(packRes.files).toHaveLength(1);
    expect(fs.existsSync(packRes.files[0])).toBe(true);
    expect(packRes.files[0].endsWith('.pdf')).toBe(true);
  });

  test('packs a flat folder containing images directly into CBZ (singleVolume)', async () => {
    const flatChapterDir = path.join(tmpRoot, 'OneShot');
    await createSampleImage(path.join(flatChapterDir, '001.jpg'));

    const scanRes = await scanMangaDir(null, flatChapterDir);
    expect(scanRes.ok).toBe(true);

    const outDir = path.join(tmpRoot, 'out_cbz');
    fs.mkdirSync(outDir, { recursive: true });

    const packRes = await packManga(null, {
      sourceDir: flatChapterDir,
      chapters: scanRes.chapters,
      targetFormat: 'cbz',
      outputDir: outDir,
      outputBaseName: '',
      options: { packMode: 'singleVolume', rotateDoublePage: false },
    });

    expect(packRes.error).toBeUndefined();
    expect(packRes.ok).toBe(true);
    expect(packRes.files).toHaveLength(1);
    expect(fs.existsSync(packRes.files[0])).toBe(true);
  });

  test('packs multi-chapter folder to separate PDFs when packMode is chapterSplit', async () => {
    const mangaDir = path.join(tmpRoot, 'MultiChapManga');
    await createSampleImage(path.join(mangaDir, 'Chap 1', '001.jpg'));
    await createSampleImage(path.join(mangaDir, 'Chap 2', '001.jpg'));

    const scanRes = await scanMangaDir(null, mangaDir);
    expect(scanRes.ok).toBe(true);
    expect(scanRes.chapters).toHaveLength(2);

    const outDir = path.join(tmpRoot, 'out_split');
    fs.mkdirSync(outDir, { recursive: true });

    const packRes = await packManga(null, {
      sourceDir: mangaDir,
      chapters: scanRes.chapters,
      targetFormat: 'pdf',
      outputDir: outDir,
      outputBaseName: 'MultiChapManga',
      options: { packMode: 'chapterSplit', pdfSeamless: true },
    });

    expect(packRes.error).toBeUndefined();
    expect(packRes.ok).toBe(true);
    expect(packRes.files).toHaveLength(2);
    for (const f of packRes.files) {
      expect(fs.existsSync(f)).toBe(true);
    }
  });

  test('packs mixed archive chapter and flat directory without staging collision', async () => {
    const mixedDir = path.join(tmpRoot, 'MixedManga');
    await createSampleImage(path.join(mixedDir, '001.jpg'));
    await createCbzWithImage(path.join(mixedDir, 'Chap 2.cbz'));

    const outDir = path.join(tmpRoot, 'out_mixed');
    fs.mkdirSync(outDir, { recursive: true });

    const packRes = await packManga(null, {
      sourceDir: mixedDir,
      chapters: [
        { title: 'Chap 1', folderBasename: '.', path: mixedDir },
        { title: 'Chap 2', folderBasename: 'Chap 2.cbz', path: path.join(mixedDir, 'Chap 2.cbz'), isSingleFile: true },
      ],
      targetFormat: 'pdf',
      outputDir: outDir,
      outputBaseName: 'MixedManga',
      options: { packMode: 'singleVolume' },
    });

    expect(packRes.error).toBeUndefined();
    expect(packRes.ok).toBe(true);
    expect(packRes.files).toHaveLength(1);
    expect(fs.existsSync(packRes.files[0])).toBe(true);
  });

  test('does not fail hasUnsafeParentDir when filesystem root lstatSync throws EPERM (Windows drive root / SUBST / virtual drive)', async () => {
    const flatDir = path.join(tmpRoot, 'DriveRootTest');
    await createSampleImage(path.join(flatDir, '001.jpg'));
    const outDir = path.join(tmpRoot, 'out_root_lstat');
    fs.mkdirSync(outDir, { recursive: true });

    const origLstatSync = fs.lstatSync.bind(fs);
    const fsRoot = path.parse(path.resolve(flatDir)).root;
    jest.spyOn(fs, 'lstatSync').mockImplementation((target, opts) => {
      if (target === fsRoot) {
        const err = new Error(`EPERM: operation not permitted, lstat '${fsRoot}'`);
        err.code = 'EPERM';
        throw err;
      }
      return origLstatSync(target, opts);
    });

    const packRes = await packManga(null, {
      sourceDir: flatDir,
      chapters: [{ title: 'DriveRootTest', folderBasename: '.', path: flatDir }],
      targetFormat: 'pdf',
      outputDir: outDir,
      outputBaseName: '',
      options: { packMode: 'chapterSplit', pdfSeamless: true },
    });

    expect(packRes.error).toBeUndefined();
    expect(packRes.ok).toBe(true);
    expect(packRes.files).toHaveLength(1);

    const cbzRes = await packManga(null, {
      sourceDir: flatDir,
      chapters: [{ title: 'DriveRootTest', folderBasename: '.', path: flatDir }],
      targetFormat: 'cbz',
      outputDir: outDir,
      outputBaseName: 'DriveRootTestCbz',
      options: { packMode: 'singleVolume' },
    });

    expect(cbzRes.error).toBeUndefined();
    expect(cbzRes.ok).toBe(true);
    expect(cbzRes.files).toHaveLength(1);
  });

  test('validateDirectory does not misclassify UNC share paths as missing drive letters on win32', () => {
    const { validateDirectory } = require('../../../lib/utils/pathValidator');
    const origPlatform = process.platform;
    const origExistsSync = fs.existsSync.bind(fs);
    const origStatSync = fs.statSync.bind(fs);
    const origAccessSync = fs.accessSync.bind(fs);
    const uncPath = '\\\\NAS\\Manga\\Oan gia chap 136.7';

    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      jest.spyOn(fs, 'existsSync').mockImplementation((p) => {
        if (p === uncPath) return true;
        return origExistsSync(p);
      });
      jest.spyOn(fs, 'statSync').mockImplementation((p, opts) => {
        if (p === uncPath) return { isDirectory: () => true };
        return origStatSync(p, opts);
      });
      jest.spyOn(fs, 'accessSync').mockImplementation((p, mode) => {
        if (p === uncPath) return undefined;
        return origAccessSync(p, mode);
      });

      const res = validateDirectory(uncPath);
      expect(res.ok).toBe(true);
      expect(res.reason).toBeUndefined();
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
    }
  });
});
