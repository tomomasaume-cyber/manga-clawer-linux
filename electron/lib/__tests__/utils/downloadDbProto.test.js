'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { loadOrCreate } = require('../../platform/storage/downloadDb');

describe('DownloadDatabase prototype-key safety', () => {
  let tmpRoot;

  beforeAll(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-db-proto-'));
  });

  afterAll(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test.each(['__proto__', 'constructor', 'toString']) (
    'persists and checks completion cleanly for chapter title %s without prototype pollution',
    (chapterTitle) => {
      const mangaDir = path.join(tmpRoot, `manga-${chapterTitle}`);
      const chapterDir = path.join(mangaDir, chapterTitle);
      fs.mkdirSync(chapterDir, { recursive: true });
      const fileName = '001.jpg';
      fs.writeFileSync(path.join(chapterDir, fileName), Buffer.from('img-bytes'));

      const db1 = loadOrCreate(mangaDir, 'Test', 'https://example.com', 'test');
      db1.initChapter(chapterTitle, 'https://example.com/ch1', 1, [
        { index: 0, fileName, status: 'pending' },
      ]);
      db1.markPageCompleted(chapterTitle, 0, 9);
      db1.markChapterCompleted(chapterTitle);

      expect(({}).status).toBeUndefined();
      expect(db1.hasChapter(chapterTitle)).toBe(true);
      expect(db1.isChapterComplete(chapterTitle, chapterDir)).toBe(true);

      const db2 = loadOrCreate(mangaDir, 'Test', 'https://example.com', 'test');
      expect(db2.hasChapter(chapterTitle)).toBe(true);
      expect(db2.isChapterComplete(chapterTitle, chapterDir)).toBe(true);
    }
  );
});
