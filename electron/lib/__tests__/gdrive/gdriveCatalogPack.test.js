const fs = require('fs');
const os = require('os');
const path = require('path');
const archiver = require('archiver');
const {
  buildCatalogPayload,
  validateCatalog,
  exportPack,
  importPack,
} = require('../../gdrive/gdriveCatalogPack');
const { detectSeries } = require('../../gdrive/gdriveIndexer');

const FOLDER = 'application/vnd.google-apps.folder';
const T = '2026-01-01T00:00:00.000Z';
const items = {
  R: { name: 'Manga', mimeType: FOLDER, parentId: 'TOP', ownedByMe: true, sharedWithMe: false },
  N: { name: 'Naruto', mimeType: FOLDER, parentId: 'R', ownedByMe: true, sharedWithMe: true },
  NC: { name: 'Naruto (CBZ)', mimeType: FOLDER, parentId: 'N' },
  n1: { name: 'Naruto T01.cbz', mimeType: 'application/zip', parentId: 'NC', size: 10, md5: 'a', modifiedTime: T, createdTime: T },
  cov: { name: 'cover.jpg', mimeType: 'image/jpeg', parentId: 'N', size: 5 },
  junk: { name: 'other.jpg', mimeType: 'image/jpeg', parentId: 'R' },
};
const mkdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gdcat-'));

function payload() {
  return buildCatalogPayload({
    series: detectSeries(items), items, name: 'Manga của Hoàng', exportedBy: 'Hoàng',
    catalogId: 'cat_abc123', version: 3, now: 1700000000000,
  });
}

test('payload keeps only series-related items and no private fields', () => {
  const p = payload();
  expect(p.manifest).toEqual({
    format: 1, catalogId: 'cat_abc123', name: 'Manga của Hoàng', exportedBy: 'Hoàng',
    exportedAt: 1700000000000, version: 3, seriesCount: 1, fileCount: 1,
  });
  expect(Object.keys(p.index.items).sort()).toEqual(['N', 'NC', 'cov', 'n1']);
  expect(p.index.items.N.parentId).toBeNull();
  const json = JSON.stringify(p);
  expect(json).not.toMatch(/ownedByMe|sharedWithMe|token|secret|email/i);
  // payload must still round-trip through detectSeries
  const s = detectSeries(p.index.items);
  expect(s[0]).toMatchObject({ id: 'N', title: 'Naruto', coverFileId: 'cov' });
});

test('validateCatalog rejects bad input', () => {
  const p = payload();
  expect(() => validateCatalog(p)).not.toThrow();
  expect(() => validateCatalog({ ...p, manifest: { ...p.manifest, format: 2 } })).toThrow(/format/);
  expect(() => validateCatalog({ ...p, manifest: { ...p.manifest, catalogId: '../x' } })).toThrow(/catalogId/);
  expect(() => validateCatalog({ ...p, index: { items: [] } })).toThrow(/items/);
  expect(() => validateCatalog({ ...p, index: { items: { a: { name: 5 } } } })).toThrow(/item/);
  expect(() => validateCatalog(null)).toThrow();
});

test('export → import round-trip with covers', async () => {
  const dir = mkdir();
  const coverPath = path.join(dir, 'cov.jpg');
  fs.writeFileSync(coverPath, Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]));
  const dest = path.join(dir, 'out.mangadrive');
  await exportPack(dest, payload(), { N: coverPath });
  const res = await importPack(dest);
  expect(res.manifest.catalogId).toBe('cat_abc123');
  expect(Object.keys(res.index.items)).toHaveLength(4);
  expect(res.covers.N).toEqual(Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]));
});

function writeZip(dest, entries) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(dest);
    const zip = archiver('zip');
    out.on('close', resolve);
    zip.on('error', reject);
    zip.pipe(out);
    for (const [name, data] of entries) zip.append(data, { name });
    zip.finalize();
  });
}

test('import ignores unexpected entries', async () => {
  const dir = mkdir();
  const dest = path.join(dir, 'odd.mangadrive');
  const p = payload();
  await writeZip(dest, [
    ['manifest.json', JSON.stringify(p.manifest)],
    ['index.json', JSON.stringify(p.index)],
    ['readme.txt', 'x'],
    ['covers/bad name.jpg', 'x'],
    ['covers/N.png', 'x'],
  ]);
  const res = await importPack(dest);
  expect(Object.keys(res.covers)).toEqual([]);
});

test('import rejects archives with path traversal entries', async () => {
  const dir = mkdir();
  const dest = path.join(dir, 'evil.mangadrive');
  const p = payload();
  await writeZip(dest, [
    ['manifest.json', JSON.stringify(p.manifest)],
    ['index.json', JSON.stringify(p.index)],
    ['covers/../../evil.jpg', 'x'],
  ]);
  await expect(importPack(dest)).rejects.toThrow();
  expect(fs.existsSync(path.join(dir, '..', 'evil.jpg'))).toBe(false);
});

test('import rejects archive without manifest', async () => {
  const dir = mkdir();
  const dest = path.join(dir, 'empty.mangadrive');
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(dest);
    const zip = archiver('zip');
    out.on('close', resolve);
    zip.on('error', reject);
    zip.pipe(out);
    zip.append('{}', { name: 'index.json' });
    zip.finalize();
  });
  await expect(importPack(dest)).rejects.toThrow(/manifest/);
});

test('import caps the number of cover entries', async () => {
  const { importPack: imp } = require('../../gdrive/gdriveCatalogPack');
  const dir = mkdir();
  const dest = path.join(dir, 'many.mangadrive');
  const p = payload();
  const entries = [['manifest.json', JSON.stringify(p.manifest)], ['index.json', JSON.stringify(p.index)]];
  for (let i = 0; i < 12; i += 1) entries.push([`covers/s${i}.jpg`, 'x']);
  await writeZip(dest, entries);
  const res = await imp(dest, { maxCovers: 5 });
  expect(Object.keys(res.covers)).toHaveLength(5);
});

test('export → import round-trip preserves metadata.json when provided and strips unsafe URLs', async () => {
  const dir = mkdir();
  const dest = path.join(dir, 'with-meta.mangadrive');
  const p = buildCatalogPayload({
    series: detectSeries(items),
    items,
    metadata: {
      N: {
        title: 'Naruto',
        author: 'Masashi Kishimoto',
        rating: 8.6,
        status: 'completed',
        genres: ['Action', 'Shonen'],
        externalUrl: 'https://mangadex.org/title/naruto',
        coverUrl: 'javascript:alert(1)',
        source: 'sheet',
        manual: false,
      },
    },
    name: 'Meta Lib',
    exportedBy: 'H',
    catalogId: 'cat_meta1',
    version: 1,
    now: 1700000000000,
  });
  expect(p.manifest.metadataCount).toBe(1);
  expect(p.metadata.N.coverUrl).toBe('');
  await exportPack(dest, p, {});
  const imported = await importPack(dest);
  expect(imported.manifest.metadataCount).toBe(1);
  expect(imported.metadata.N).toMatchObject({
    title: 'Naruto',
    author: 'Masashi Kishimoto',
    rating: 8.6,
    status: 'completed',
    genres: ['Action', 'Shonen'],
  });
});

test('exportPack aborts cleanly on AbortSignal and removes partial temp file', async () => {
  const dir = mkdir();
  const dest = path.join(dir, 'aborted.mangadrive');
  const ctrl = new AbortController();
  ctrl.abort();
  await expect(exportPack(dest, payload(), {}, { signal: ctrl.signal })).rejects.toMatchObject({ name: 'AbortError' });
  expect(fs.existsSync(dest)).toBe(false);
  expect(fs.existsSync(`${dest}.tmp`)).toBe(false);
});
