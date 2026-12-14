'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

jest.mock('electron', () => ({
  app: { getPath: jest.fn(() => require('os').tmpdir()) },
  session: { defaultSession: null },
}));

const { createDriveApi } = require('../../gdrive/gdriveApi');
const { readAll, writeAll, saveSession } = require('../../download/bulkScanSessionStore');
const { downloadMangaFireImageToFile } = require('../../download/connector/mangaFireImageDownload');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Mission 106: Reader sessions, GDrive API, Bulk Scan & MangaFire Downloader hardening', () => {
  const tempRoots = [];

  afterEach(() => {
    jest.restoreAllMocks();
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop();
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  });

  test('pdfSessionService and cbzSessionService enforce crypto.randomBytes and avoid Math.random', () => {
    const pdfSrc = fs.readFileSync(
      path.join(__dirname, '../../reader/pdfSessionService.js'),
      'utf8'
    );
    const cbzSrc = fs.readFileSync(
      path.join(__dirname, '../../reader/cbzSessionService.js'),
      'utf8'
    );

    expect(pdfSrc).toMatch(/require\(['"]crypto['"]\)/);
    expect(pdfSrc).not.toMatch(/Math\.random\s*\(/);
    expect(cbzSrc).toMatch(/require\(['"]crypto['"]\)/);
    expect(cbzSrc).not.toMatch(/Math\.random\s*\(/);
  });

  test('gdriveApi uses crypto.randomBytes instead of Math.random and guards symlinks on downloadToFile', async () => {
    const root = makeTempDir('m106-gd-');
    tempRoots.push(root);
    const realDir = path.join(root, 'real');
    const linkDir = path.join(root, 'link');
    fs.mkdirSync(realDir, { recursive: true });
    fs.symlinkSync(realDir, linkDir, 'dir');

    const client = createDriveApi({
      getAccessToken: async () => 'token',
      fetchImpl: jest.fn(),
    });

    await expect(
      client.downloadToFile('file_123', path.join(linkDir, 'book.cbz'))
    ).rejects.toThrow(/symlink/i);

    const src = fs.readFileSync(
      path.join(__dirname, '../../gdrive/gdriveApi.js'),
      'utf8'
    );
    expect(src).not.toMatch(/Math\.random\s*\(/);
  });

  test('bulkScanSessionStore blocks symlinked directories/files cleanly and uses crypto.randomBytes instead of Math.random', () => {
    const root = makeTempDir('m106-bulk-');
    tempRoots.push(root);
    const realDir = path.join(root, 'real');
    const linkDir = path.join(root, 'link');
    fs.mkdirSync(realDir, { recursive: true });
    fs.symlinkSync(realDir, linkDir, 'dir');

    expect(writeAll(linkDir, { test: { items: [{ url: 'https://example.com' }] } })).toBe(false);
    expect(readAll(linkDir)).toEqual({});
    expect(saveSession(realDir, 'site-a', { items: [{ url: 'https://example.com/1' }] }).ok).toBe(true);

    const src = fs.readFileSync(
      path.join(__dirname, '../../download/bulkScanSessionStore.js'),
      'utf8'
    );
    expect(src).toMatch(/require\(['"]crypto['"]\)/);
    expect(src).not.toMatch(/Math\.random\s*\(/);
  });

  test('mangaFireImageDownload rejects newline control chars in file_path, blocks symlink parentDir before mkdirSync, and avoids Math.random', async () => {
    const root = makeTempDir('m106-mf-');
    tempRoots.push(root);
    const realDir = path.join(root, 'real');
    const linkDir = path.join(root, 'link');
    fs.mkdirSync(realDir, { recursive: true });
    fs.symlinkSync(realDir, linkDir, 'dir');

    const fakeFetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'image/jpeg' },
      arrayBuffer: async () => Buffer.from('jpeg-bytes'),
    }));

    const resCtrl = await downloadMangaFireImageToFile(
      'https://mfcdn.example.com/p1.jpg',
      path.join(realDir, 'bad\n.jpg'),
      {},
      undefined,
      fakeFetch
    );
    expect(resCtrl.ok).toBe(false);
    expect(fakeFetch).not.toHaveBeenCalled();

    const resSymlinkParent = await downloadMangaFireImageToFile(
      'https://mfcdn.example.com/p1.jpg',
      path.join(linkDir, 'out.jpg'),
      {},
      undefined,
      fakeFetch
    );
    expect(resSymlinkParent.ok).toBe(false);

    const src = fs.readFileSync(
      path.join(__dirname, '../../download/connector/mangaFireImageDownload.js'),
      'utf8'
    );
    expect(src).toMatch(/require\(['"]crypto['"]\)/);
    expect(src).not.toMatch(/Math\.random\s*\(/);
  });
});
