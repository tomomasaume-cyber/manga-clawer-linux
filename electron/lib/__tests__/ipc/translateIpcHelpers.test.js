'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  createWindowHelpers,
  decodeFileUriToPath,
  parseImageBuffer,
  bufferToImageDataUrl,
  resolveTranslatedChapterSaveDir,
} = require('../../../ipc/translate/helpers');

describe('translate IPC helpers', () => {
  const tempDirs = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  test('decodeFileUriToPath handles POSIX, Windows drive-letter URIs, and plain paths', () => {
    expect(decodeFileUriToPath('file:///Users/admin/My%20Manga/01.png')).toBe(
      '/Users/admin/My Manga/01.png'
    );
    // Regression: strip leading slash before Windows drive letters
    expect(decodeFileUriToPath('file:///C:/Users/My%20Manga/01.png')).toBe(
      'C:/Users/My Manga/01.png'
    );
    expect(decodeFileUriToPath('file:///d:\\Manga\\page%201.jpg')).toBe('d:\\Manga\\page 1.jpg');
    expect(decodeFileUriToPath('/tmp/plain.png')).toBe('/tmp/plain.png');
  });

  test('parseImageBuffer reads imagePath, file:// URIs, data URLs (incl. svg+xml/webp), and raw base64', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-ipc-helpers-'));
    tempDirs.push(dir);
    const imgPath = path.join(dir, 'sample image.png');
    const sampleBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    fs.writeFileSync(imgPath, sampleBytes);

    expect(parseImageBuffer(imgPath, null)).toEqual(sampleBytes);
    expect(parseImageBuffer(null, `file://${encodeURI(imgPath)}`)).toEqual(sampleBytes);

    const pngB64 = sampleBytes.toString('base64');
    expect(parseImageBuffer(null, `data:image/png;base64,${pngB64}`)).toEqual(sampleBytes);
    expect(parseImageBuffer(null, `data:image/webp;base64,${pngB64}`)).toEqual(sampleBytes);
    expect(parseImageBuffer(null, `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`).toString()).toBe('<svg/>');
    expect(parseImageBuffer(null, pngB64)).toEqual(sampleBytes);

    expect(() => parseImageBuffer('/nonexistent/file.png', null)).toThrow(/không tồn tại/i);
    expect(() => parseImageBuffer(null, null)).toThrow(/No image provided/);
  });

  test('bufferToImageDataUrl detects PNG, WebP, and JPEG fallback cleanly', () => {
    expect(bufferToImageDataUrl(null)).toBeNull();
    expect(bufferToImageDataUrl(Buffer.alloc(0))).toBeNull();

    const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
    expect(bufferToImageDataUrl(pngBuf)).toBe(`data:image/png;base64,${pngBuf.toString('base64')}`);

    const webpBuf = Buffer.concat([
      Buffer.from('RIFF'),
      Buffer.from([0, 0, 0, 0]),
      Buffer.from('WEBP'),
      Buffer.from([1, 2, 3]),
    ]);
    expect(bufferToImageDataUrl(webpBuf)).toBe(`data:image/webp;base64,${webpBuf.toString('base64')}`);

    const jpgBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    expect(bufferToImageDataUrl(jpgBuf)).toBe(`data:image/jpeg;base64,${jpgBuf.toString('base64')}`);
  });

  test('resolveTranslatedChapterSaveDir avoids TypeError when imagePaths is undefined (imageItems-only mode)', () => {
    expect(resolveTranslatedChapterSaveDir('/custom/out', ['/a/b/1.png'], [])).toBe('/custom/out');
    expect(resolveTranslatedChapterSaveDir(null, ['/a/b/1.png'], [])).toBe(
      path.join('/a/b', '_translated')
    );
    // Regression: must not throw TypeError when imagePaths is undefined or empty
    expect(resolveTranslatedChapterSaveDir(null, undefined, [])).toBeNull();
    expect(resolveTranslatedChapterSaveDir(null, [], [])).toBeNull();
    expect(resolveTranslatedChapterSaveDir(null, undefined, [{ path: '/manga/ch1/01.jpg' }])).toBe(
      path.join('/manga/ch1', '_translated')
    );
    // Relative placeholder filename like 'image.png' should not resolve to '._translated'
    expect(resolveTranslatedChapterSaveDir(null, undefined, [{ path: 'image.png' }])).toBeNull();
  });

  test('createWindowHelpers resolves live main window and falls back safely from sender', () => {
    const winWc = { id: 'win-wc', isDestroyed: () => false };
    const win = { isDestroyed: () => false, webContents: winWc };
    const senderAlive = { id: 'sender-wc', isDestroyed: () => false };
    const senderDead = { id: 'dead-wc', isDestroyed: () => true };

    const helpers = createWindowHelpers({ getMainWindow: () => win });
    expect(helpers.getMainWindow()).toBe(win);
    expect(helpers.getWebContents(senderAlive)).toBe(senderAlive);
    expect(helpers.getWebContents(senderDead)).toBe(winWc);

    const staticHelpers = createWindowHelpers({ mainWindow: win });
    expect(staticHelpers.getMainWindow()).toBe(win);

    const emptyHelpers = createWindowHelpers({});
    expect(emptyHelpers.getMainWindow()).toBeNull();
    expect(emptyHelpers.getWebContents(senderDead)).toBeNull();
  });
});
