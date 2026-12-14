'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  clampMaxBytes,
  clampMaxMb,
  createWindowProgressSender,
  normalizeChapterInputs,
  extractBasenameCrossPlatform,
  diagnoseInvalidMangaDir,
} = require('../../../ipc/export/helpers');

describe('export IPC helpers', () => {
  const tempDirs = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  test('clampMaxBytes & clampMaxMb clamp [1, 4096] and fall back safely on invalid/NaN input', () => {
    const MB = 1024 * 1024;
    expect(clampMaxMb(50)).toBe(50);
    expect(clampMaxBytes(50)).toBe(50 * MB);

    // Lower & upper bounds
    expect(clampMaxBytes(0)).toBe(1 * MB);
    expect(clampMaxBytes(-10)).toBe(1 * MB);
    expect(clampMaxBytes(0.2)).toBe(1 * MB);
    expect(clampMaxBytes(99999)).toBe(4096 * MB);

    // Invalid / NaN / empty values fall back to defaultMb (regression for ebook:packManga)
    expect(clampMaxBytes(undefined)).toBe(200 * MB);
    expect(clampMaxBytes(null)).toBe(200 * MB);
    expect(clampMaxBytes('')).toBe(200 * MB);
    expect(clampMaxBytes('not-a-number')).toBe(200 * MB);
    expect(clampMaxBytes(NaN, 150)).toBe(150 * MB);
    expect(clampMaxBytes(Infinity, 100)).toBe(100 * MB);
  });

  test('createWindowProgressSender resolves getMainWindow dynamically per call and skips destroyed windows', () => {
    const win1Send = jest.fn();
    const win2Send = jest.fn();
    let currentWin = {
      isDestroyed: () => false,
      webContents: { send: win1Send },
    };

    const sendProgress = createWindowProgressSender(
      { getMainWindow: () => currentWin },
      'ebook:packProgress'
    );

    sendProgress({ done: 1, total: 3 });
    expect(win1Send).toHaveBeenCalledWith('ebook:packProgress', { done: 1, total: 3 });

    // Window 1 destroyed
    currentWin = {
      isDestroyed: () => true,
      webContents: { send: win1Send },
    };
    sendProgress({ done: 2, total: 3 });
    expect(win1Send).toHaveBeenCalledTimes(1);

    // Window 2 recreated mid-run -> receives subsequent progress
    currentWin = {
      isDestroyed: () => false,
      webContents: { send: win2Send },
    };
    sendProgress({ done: 3, total: 3 });
    expect(win2Send).toHaveBeenCalledWith('ebook:packProgress', { done: 3, total: 3 });

    // Null / missing webContents safe no-op
    currentWin = null;
    expect(() => sendProgress({ done: 4, total: 4 })).not.toThrow();
    currentWin = { isDestroyed: () => false };
    expect(() => sendProgress({ done: 5, total: 5 })).not.toThrow();
  });

  test('normalizeChapterInputs trims titles, strips empty entries, and optionally preserves folderBasename', () => {
    expect(normalizeChapterInputs(null)).toEqual([]);
    expect(normalizeChapterInputs('bad')).toEqual([]);

    expect(
      normalizeChapterInputs([
        { title: '  Chapter 1  ', folderBasename: '  ch_01  ' },
        { title: '   ', folderBasename: 'ch_empty' },
        { title: 'Chapter 2' },
        null,
      ])
    ).toEqual([
      { title: 'Chapter 1', folderBasename: 'ch_01' },
      { title: 'Chapter 2' },
    ]);

    expect(
      normalizeChapterInputs(
        [{ title: ' Chapter 1 ', folderBasename: 'ch_01' }],
        { includeFolderBasename: false }
      )
    ).toEqual([{ title: 'Chapter 1' }]);
  });

  test('extractBasenameCrossPlatform handles POSIX, Windows, and mixed slashes', () => {
    expect(extractBasenameCrossPlatform('/Users/admin/Manga/One Piece/')).toBe('One Piece');
    expect(extractBasenameCrossPlatform('C:\\Manga\\Naruto\\')).toBe('Naruto');
    expect(extractBasenameCrossPlatform('C:\\Manga/Mixed\\Bleach//')).toBe('Bleach');
    expect(extractBasenameCrossPlatform('')).toBe('');
    expect(extractBasenameCrossPlatform('///')).toBe('');
  });

  test('diagnoseInvalidMangaDir classifies empty, multi-manga, unsupported files, and imageless subdirs', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-invalid-dir-'));
    tempDirs.push(root);

    const emptyDir = path.join(root, 'empty');
    fs.mkdirSync(emptyDir);
    expect(diagnoseInvalidMangaDir(emptyDir, '')).toContain('hoàn toàn trống');

    const multiDir = path.join(root, 'multi');
    fs.mkdirSync(path.join(multiDir, 'SeriesA'), { recursive: true });
    fs.mkdirSync(path.join(multiDir, 'SeriesB'), { recursive: true });
    expect(diagnoseInvalidMangaDir(multiDir, 'Thư mục chứa nhiều bộ truyện')).toContain('"SeriesA"');

    const looseDir = path.join(root, 'loose');
    fs.mkdirSync(looseDir);
    fs.writeFileSync(path.join(looseDir, 'notes.txt'), 'hi');
    expect(diagnoseInvalidMangaDir(looseDir, '')).toContain('.txt');

    const emptySubDir = path.join(root, 'empty-sub');
    fs.mkdirSync(path.join(emptySubDir, 'Ch01'), { recursive: true });
    fs.writeFileSync(path.join(emptySubDir, 'Ch01', 'readme.txt'), 'no image');
    expect(diagnoseInvalidMangaDir(emptySubDir, '')).toContain('"Ch01"');
  });
});
