const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  ALLOWED_STORE_KEYS,
  STORE_KEY_FILES,
  createPersistentStore,
} = require('../../shared/persistentStore');

describe('persistentStore (main-process atomic file store)', () => {
  let tempDir;
  let store;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-persistent-store-'));
    store = createPersistentStore(() => tempDir);
  });

  afterEach(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('exports the 8 expected whitelisted store keys', () => {
    expect(ALLOWED_STORE_KEYS).toEqual(
      expect.arrayContaining([
        'mangaFavorites',
        'crawler:followed-manga-sync-v1',
        'mangaDownloadHistory',
        'mangaQueueSnapshot',
        'mangaReaderProgressByManga',
        'mangaReaderBookmarks_v1',
        'ebookReadingProgress_v1',
        'ebookBookmarks_v1',
        'mangaCrawlerWorkflows',
      ]),
    );
    expect(Object.keys(STORE_KEY_FILES).length).toBe(ALLOWED_STORE_KEYS.length);
  });

  test('rejects unknown keys and path traversal attempts safely', () => {
    const badKeys = ['../settings', '/etc/passwd', 'manga-crawler-theme', '', null, undefined];
    for (const key of badKeys) {
      expect(store.isAllowedKey(key)).toBe(false);
      expect(store.get(key)).toBeNull();
      expect(store.set(key, '[]')).toEqual({ ok: false, error: 'Unsupported store key' });
      expect(store.remove(key)).toEqual({ ok: false, error: 'Unsupported store key' });
    }
  });

  test('set, get, getAll, remove, and setMany round-trip cleanly without leftover .tmp files', () => {
    const favPayload = JSON.stringify([{ id: 'cuutruyen::1', title: 'One Piece' }]);
    const historyPayload = JSON.stringify([{ title: 'Naruto', ts: 123 }]);

    expect(store.set('mangaFavorites', favPayload)).toEqual({ ok: true });
    expect(store.get('mangaFavorites')).toBe(favPayload);

    expect(
      store.setMany({
        mangaDownloadHistory: historyPayload,
        'unknown-ignored': 'nope',
      }),
    ).toEqual({ ok: true, count: 1 });

    expect(store.getAll()).toEqual({
      mangaFavorites: favPayload,
      mangaDownloadHistory: historyPayload,
    });

    const files = fs.readdirSync(tempDir);
    expect(files.some((f) => f.endsWith('.tmp'))).toBe(false);
    expect(files).toContain(STORE_KEY_FILES.mangaFavorites);
    expect(files).toContain(STORE_KEY_FILES.mangaDownloadHistory);

    expect(store.remove('mangaFavorites')).toEqual({ ok: true });
    expect(store.get('mangaFavorites')).toBeNull();
    expect(store.getAll()).toEqual({
      mangaDownloadHistory: historyPayload,
    });
  });

  test('set rejects non-string values', () => {
    expect(store.set('mangaFavorites', { a: 1 })).toEqual({
      ok: false,
      error: 'Store value must be a string',
    });
    expect(store.set('mangaFavorites', 123)).toEqual({
      ok: false,
      error: 'Store value must be a string',
    });
  });

  test('quarantines corrupt JSON file on read and returns null without throwing', () => {
    const targetFile = path.join(tempDir, STORE_KEY_FILES.mangaFavorites);
    fs.writeFileSync(targetFile, '{corrupt json!!!', 'utf8');

    expect(store.get('mangaFavorites')).toBeNull();
    expect(fs.existsSync(targetFile)).toBe(false);
    const files = fs.readdirSync(tempDir);
    expect(files.some((f) => f.startsWith(`${STORE_KEY_FILES.mangaFavorites}.corrupt-`))).toBe(true);
    expect(store.getAll()).toEqual({});
  });
});
