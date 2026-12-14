const { createSyncService } = require('../../gdrive/gdriveSyncService');
const { emptyState } = require('../../gdrive/gdriveIndexStore');
const { createFakeDrive, sampleLibrary, cbzF, folderF } = require('./fakeDrive');

function memStore() {
  let saved = null;
  return {
    load: () => (saved ? JSON.parse(JSON.stringify(saved)) : emptyState()),
    save: (s) => { saved = JSON.parse(JSON.stringify(s)); },
    get saved() { return saved; },
  };
}

function setup(files = sampleLibrary()) {
  const api = createFakeDrive(files);
  const store = memStore();
  let clock = Date.parse('2026-05-01T00:00:00.000Z');
  const svc = createSyncService({ api, store, now: () => clock, emit: () => {} });
  return { api, store, svc, tick: (ms) => { clock += ms; }, now: () => clock };
}

test('C1: source added after first full scan is scanned on incremental sync without flooding updates', async () => {
  const files = [...sampleLibrary(), folderF('SECONDROOT01', 'Other', null), folderF('K', 'Kingdom', 'SECONDROOT01'), cbzF('k1', 'Kingdom 01.cbz', 'K')];
  const { svc, tick } = setup(files);
  svc.addSource({ type: 'root', input: 'ROOTFOLDER01' });
  await svc.sync({ full: true });
  tick(1000);
  svc.addSource({ type: 'root', input: 'SECONDROOT01' });
  await svc.sync();
  const view = svc.buildView();
  expect(view.series.map((s) => s.title).sort()).toEqual(['Bleach', 'Kingdom', 'Naruto']);
  expect(view.updates).toEqual([]);
});

test('C1: root source label is taken from the folder name', async () => {
  const { svc } = setup();
  svc.addSource({ type: 'root', input: 'ROOTFOLDER01' });
  await svc.sync({ full: true });
  expect(svc.buildView().sources[0].label).toBe('Manga');
});

test('C1: rerunIfRunning queues another sync instead of dropping it', async () => {
  const { svc, api } = setup();
  svc.addSource({ type: 'root', input: 'ROOTFOLDER01' });
  const first = svc.sync({ full: true });
  const second = svc.sync({ rerunIfRunning: true });
  await Promise.all([first, second]);
  expect(api.calls.listChanges.length).toBeGreaterThanOrEqual(1);
});

test('I1: folder moved into the library is fully scanned', async () => {
  const files = [...sampleLibrary(), folderF('MV', 'Moved Series', 'OUT'), cbzF('mv1', 'Moved 01.cbz', 'MV')];
  const { svc, api, tick } = setup(files);
  svc.addSource({ type: 'root', input: 'ROOTFOLDER01' });
  await svc.sync({ full: true });
  tick(60_000);
  api.add(folderF('MV', 'Moved Series', 'ROOTFOLDER01'));
  await svc.sync();
  const view = svc.buildView();
  const moved = view.series.find((s) => s.id === 'MV');
  expect(moved.volumes.map((v) => v.fileId)).toEqual(['mv1']);
  expect(view.updates.map((u) => u.fileId)).toEqual(['mv1']);
});

test('I1: newly shared folder is picked up on incremental sync', async () => {
  const { svc, api, tick } = setup([folderF('S1', 'Shared A', null, { sharedWithMeTime: 'x' }), cbzF('a1', 'A 01.cbz', 'S1')]);
  svc.addSource({ type: 'sharedWithMe' });
  await svc.sync({ full: true });
  tick(60_000);
  api.add(folderF('S2', 'Shared B', null, { sharedWithMeTime: 'y' }), { recordChange: false });
  api.add(cbzF('b1', 'B 01.cbz', 'S2'), { recordChange: false });
  await svc.sync();
  expect(svc.buildView().series.map((s) => s.title).sort()).toEqual(['Shared A', 'Shared B']);
});

test('I2: delta watermark is the scan start time', async () => {
  const { svc, store, now } = setup();
  svc.addSource({ type: 'root', input: 'ROOTFOLDER01' });
  const start = now();
  await svc.sync({ full: true });
  expect(store.saved.drive.lastSyncAt).toBe(start);
});

test('I3: allSeries is memoized until state changes', async () => {
  const { svc, api, tick } = setup();
  svc.addSource({ type: 'root', input: 'ROOTFOLDER01' });
  await svc.sync({ full: true });
  const a = svc.allSeries();
  expect(svc.allSeries()).toBe(a);
  tick(1000);
  api.add(cbzF('n3', 'Naruto T03.cbz', 'NC'));
  await svc.sync();
  expect(svc.allSeries()).not.toBe(a);
});

test('minor: re-exported catalog version is persisted', async () => {
  const exp = setup();
  exp.svc.addSource({ type: 'root', input: 'ROOTFOLDER01' });
  await exp.svc.sync({ full: true });
  const v1 = exp.svc.buildExportPayload({ sourceIds: ['root:ROOTFOLDER01'], name: 'L' }).payload;
  const imp = setup([]);
  imp.svc.importCatalog(v1);
  const id = `catalog:${v1.manifest.catalogId}`;
  const a = imp.svc.buildExportPayload({ sourceIds: [id], name: 'L' }).payload;
  const b = imp.svc.buildExportPayload({ sourceIds: [id], name: 'L' }).payload;
  expect(b.manifest.version).toBe(a.manifest.version + 1);
});

test('minor: future exportedAt is clamped', async () => {
  const exp = setup();
  exp.svc.addSource({ type: 'root', input: 'ROOTFOLDER01' });
  await exp.svc.sync({ full: true });
  const p = exp.svc.buildExportPayload({ sourceIds: ['root:ROOTFOLDER01'], name: 'L' }).payload;
  p.manifest.exportedAt = Date.parse('2099-01-01T00:00:00Z');
  const imp = setup([]);
  imp.svc.importCatalog(p);
  expect(imp.svc.getState().catalogs[p.manifest.catalogId].lastSyncAt).toBeLessThanOrEqual(imp.now());
});
