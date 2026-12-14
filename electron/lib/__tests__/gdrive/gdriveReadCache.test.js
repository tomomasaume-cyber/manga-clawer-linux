const fs = require('fs');
const os = require('os');
const path = require('path');
const { createReadCache, isPathInsideDir, parseCacheFileName } = require('../../gdrive/gdriveReadCache');

const mkdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gdrc-'));

function fakeDownload(sizes = {}) {
  const fn = jest.fn(async (fileId, dest) => {
    await new Promise((r) => setTimeout(r, 5));
    fs.writeFileSync(dest, Buffer.alloc(sizes[fileId] || 10));
    return dest;
  });
  return fn;
}

test('miss downloads, hit reuses', async () => {
  const dir = mkdir();
  const download = fakeDownload();
  const cache = createReadCache({ dir, maxBytes: 1000, download });
  const p1 = await cache.ensure({ fileId: 'a', name: 'A.cbz', size: 10 });
  const p2 = await cache.ensure({ fileId: 'a', name: 'A.cbz', size: 10 });
  expect(p1).toBe(p2);
  expect(fs.existsSync(p1)).toBe(true);
  expect(download).toHaveBeenCalledTimes(1);
});

test('size mismatch on disk triggers re-download', async () => {
  const dir = mkdir();
  const download = fakeDownload({ a: 10 });
  const cache = createReadCache({ dir, maxBytes: 1000, download });
  const p = await cache.ensure({ fileId: 'a', name: 'A.cbz', size: 10 });
  fs.writeFileSync(p, 'x');
  await cache.ensure({ fileId: 'a', name: 'A.cbz', size: 10 });
  expect(download).toHaveBeenCalledTimes(2);
});

test('concurrent ensure is single-flight', async () => {
  const dir = mkdir();
  const download = fakeDownload();
  const cache = createReadCache({ dir, maxBytes: 1000, download });
  await Promise.all([cache.ensure({ fileId: 'a', size: 10 }), cache.ensure({ fileId: 'a', size: 10 })]);
  expect(download).toHaveBeenCalledTimes(1);
});

test('evicts least recently used, never the file just ensured', async () => {
  const dir = mkdir();
  const download = fakeDownload({ a: 40, b: 40, c: 40 });
  const cache = createReadCache({ dir, maxBytes: 100, download });
  const pa = await cache.ensure({ fileId: 'a', size: 40 });
  const old = new Date(Date.now() - 100000);
  fs.utimesSync(pa, old, old);
  const pb = await cache.ensure({ fileId: 'b', size: 40 });
  const pc = await cache.ensure({ fileId: 'c', size: 40 });
  expect(fs.existsSync(pa)).toBe(false);
  expect(fs.existsSync(pb)).toBe(true);
  expect(fs.existsSync(pc)).toBe(true);
  expect(cache.usage().bytes).toBe(80);
});

test('clear removes everything', async () => {
  const dir = mkdir();
  const cache = createReadCache({ dir, maxBytes: 1000, download: fakeDownload() });
  await cache.ensure({ fileId: 'a', size: 10 });
  cache.clear();
  expect(cache.usage()).toEqual({ bytes: 0, files: 0 });
});

test('rejects unsafe file ids', async () => {
  const cache = createReadCache({ dir: mkdir(), maxBytes: 1000, download: fakeDownload() });
  await expect(cache.ensure({ fileId: '../x', size: 1 })).rejects.toThrow(/fileId/);
});

test('I5: replaced volume (new md5) is re-downloaded and old copy removed', async () => {
  const dir = mkdir();
  const download = fakeDownload({ a: 10 });
  const cache = createReadCache({ dir, maxBytes: 1000, download });
  const p1 = await cache.ensure({ fileId: 'a', size: 10, md5: 'v1' });
  const p2 = await cache.ensure({ fileId: 'a', size: 10, md5: 'v2' });
  expect(p1).not.toBe(p2);
  expect(download).toHaveBeenCalledTimes(2);
  expect(fs.existsSync(p1)).toBe(false);
});

test('preserves supported ebook/archive extensions (.mobi, .pdf, .epub, .zip, .cbr) and includes them in usage/evict/clear', async () => {
  const dir = mkdir();
  const download = fakeDownload({ m1: 30, p1: 30, e1: 30 });
  const cache = createReadCache({ dir, maxBytes: 100, download });
  const pm = await cache.ensure({ fileId: 'm1', name: 'Naruto T01.mobi', size: 30 });
  const pp = await cache.ensure({ fileId: 'p1', name: 'Vol 02.PDF', size: 30 });
  expect(pm.endsWith('.mobi')).toBe(true);
  expect(pp.endsWith('.pdf')).toBe(true);
  expect(cache.usage()).toEqual({ bytes: 60, files: 2 });

  const old = new Date(Date.now() - 100000);
  fs.utimesSync(pm, old, old);
  const pe = await cache.ensure({ fileId: 'e1', name: 'Book.epub', size: 30 });
  expect(pe.endsWith('.epub')).toBe(true);
  expect(cache.usage()).toEqual({ bytes: 90, files: 3 });

  cache.clear();
  expect(cache.usage()).toEqual({ bytes: 0, files: 0 });
});

test('parseCacheFileName extracts fileId and format including hyphenated Drive IDs', () => {
  expect(parseCacheFileName('abc123-v1.cbz')).toEqual({ fileId: 'abc123', format: 'cbz' });
  expect(parseCacheFileName('1aB-cD_eF-md5hash.EPUB')).toEqual({ fileId: '1aB-cD_eF', format: 'epub' });
  expect(parseCacheFileName('nohyphen.pdf')).toEqual({ fileId: '', format: 'pdf' });
  expect(parseCacheFileName('temp.part')).toBeNull();
});

test('listEntries returns newest-first cache items and ignores .part files', async () => {
  const dir = mkdir();
  const cache = createReadCache({ dir, maxBytes: 123456, download: fakeDownload({ a1: 25, 'b-2': 50 }) });
  expect(cache.maxBytes()).toBe(123456);

  const p1 = await cache.ensure({ fileId: 'a1', name: 'Vol 1.cbz', size: 25, md5: 'aaa' });
  const old = new Date(Date.now() - 50000);
  fs.utimesSync(p1, old, old);
  const p2 = await cache.ensure({ fileId: 'b-2', name: 'Vol 2.epub', size: 50, md5: 'bbb' });
  fs.writeFileSync(path.join(dir, 'ignored.cbz.part'), 'partial');

  const entries = cache.listEntries();
  expect(entries).toHaveLength(2);
  expect(entries[0]).toMatchObject({ fileId: 'b-2', format: 'epub', path: p2, size: 50 });
  expect(entries[1]).toMatchObject({ fileId: 'a1', format: 'cbz', path: p1, size: 25 });
});

test('removeFile deletes a single cached file inside dir and rejects unsafe paths', async () => {
  const dir = mkdir();
  const outsideDir = mkdir();
  const outsideFile = path.join(outsideDir, 'keep.cbz');
  fs.writeFileSync(outsideFile, 'keep');

  const cache = createReadCache({ dir, maxBytes: 1000, download: fakeDownload({ a1: 20, b2: 30 }) });
  const pa = await cache.ensure({ fileId: 'a1', name: 'A.cbz', size: 20 });
  const pb = await cache.ensure({ fileId: 'b2', name: 'B.pdf', size: 30 });

  expect(cache.removeFile(outsideFile)).toMatchObject({ ok: false });
  expect(fs.existsSync(outsideFile)).toBe(true);
  expect(cache.removeFile(dir)).toMatchObject({ ok: false });
  expect(cache.removeFile(path.join(dir, 'not-a-cache.txt'))).toMatchObject({ ok: false });

  const res = cache.removeFile(pa);
  expect(res).toEqual({ ok: true, removedPath: path.resolve(pa) });
  expect(fs.existsSync(pa)).toBe(false);
  expect(fs.existsSync(pb)).toBe(true);
  expect(cache.usage()).toEqual({ bytes: 30, files: 1 });
});

test('exposes resolved dir and clear() returns removedPaths including .part files', async () => {
  const dir = mkdir();
  const cache = createReadCache({ dir, maxBytes: 1000, download: fakeDownload() });
  expect(cache.dir).toBe(path.resolve(dir));

  const filePath = await cache.ensure({ fileId: 'vol1', name: 'Vol 1.cbz', size: 10 });
  const partPath = path.join(dir, 'vol2.cbz.part');
  fs.writeFileSync(partPath, 'partial');

  const res = cache.clear();
  expect(res.removedPaths).toEqual(expect.arrayContaining([filePath, partPath]));
  expect(res.removedPaths).toHaveLength(2);
  expect(fs.existsSync(filePath)).toBe(false);
  expect(fs.existsSync(partPath)).toBe(false);
  expect(cache.usage()).toEqual({ bytes: 0, files: 0 });
});

test('isPathInsideDir matches nested and exact paths while rejecting sibling prefixes and traversal', () => {
  const dir = mkdir();
  const child = path.join(dir, 'nested', 'vol1.cbz');
  const sibling = `${dir}2/vol1.cbz`;

  expect(isPathInsideDir(dir, dir)).toBe(true);
  expect(isPathInsideDir(child, dir)).toBe(true);
  expect(isPathInsideDir(path.join(dir, '..foo.cbz'), dir)).toBe(true);
  expect(isPathInsideDir(child.replace(/\//g, '\\'), dir)).toBe(true);
  expect(isPathInsideDir(sibling, dir)).toBe(false);
  expect(isPathInsideDir(path.join(dir, '..', 'other.cbz'), dir)).toBe(false);
  expect(isPathInsideDir('', dir)).toBe(false);
  expect(isPathInsideDir(child, '')).toBe(false);
});
