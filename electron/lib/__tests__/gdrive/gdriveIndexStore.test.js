const fs = require('fs');
const os = require('os');
const path = require('path');
const { createIndexStore, emptyState } = require('../../gdrive/gdriveIndexStore');

const mkdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gdstore-'));

test('emptyState shape', () => {
  const s = emptyState();
  expect(s.schema).toBe(1);
  expect(s.sources).toEqual([]);
  expect(s.drive.items).toEqual({});
  expect(s.updates).toEqual([]);
  expect(s.catalogs).toEqual({});
});

test('load returns empty state when missing; save/load round-trip', () => {
  const dir = mkdir();
  const store = createIndexStore({ dir });
  expect(store.load()).toEqual(emptyState());
  const s = emptyState();
  s.sources.push({ id: 'root:x', type: 'root', rootFolderId: 'x' });
  s.drive.items.a = { name: 'a.cbz' };
  store.save(s);
  expect(fs.existsSync(path.join(dir, 'index.json.gz'))).toBe(true);
  expect(fs.existsSync(path.join(dir, 'index.json.gz.tmp'))).toBe(false);
  expect(createIndexStore({ dir }).load()).toEqual(s);
});

test('corrupt file is quarantined and empty state returned', () => {
  const dir = mkdir();
  fs.writeFileSync(path.join(dir, 'index.json.gz'), 'not gzip');
  const store = createIndexStore({ dir });
  expect(store.load()).toEqual(emptyState());
  const names = fs.readdirSync(dir);
  expect(names.some((n) => n.startsWith('index.json.gz.corrupt-'))).toBe(true);
});

test('load fills missing keys from older files', () => {
  const dir = mkdir();
  const store = createIndexStore({ dir });
  store.save({ schema: 1, sources: [] });
  const loaded = store.load();
  expect(loaded.drive.items).toEqual({});
  expect(loaded.updates).toEqual([]);
});
