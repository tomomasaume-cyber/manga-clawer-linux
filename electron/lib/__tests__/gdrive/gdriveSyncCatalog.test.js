const { createSyncService } = require('../../gdrive/gdriveSyncService');
const { emptyState } = require('../../gdrive/gdriveIndexStore');
const { validateCatalog } = require('../../gdrive/gdriveCatalogPack');
const { createFakeDrive, sampleLibrary, cbzF } = require('./fakeDrive');

function memStore() {
  let saved = null;
  return {
    load: () => (saved ? JSON.parse(JSON.stringify(saved)) : emptyState()),
    save: (s) => { saved = JSON.parse(JSON.stringify(s)); },
  };
}

async function exporterWithLibrary() {
  const api = createFakeDrive(sampleLibrary());
  const svc = createSyncService({ api, store: memStore(), now: () => 1000, emit: () => {} });
  svc.addSource({ type: 'root', input: 'ROOTFOLDER01', label: 'Manga' });
  await svc.sync({ full: true });
  return { api, svc };
}

test('buildExportPayload produces a valid catalog with incrementing version', async () => {
  const { svc } = await exporterWithLibrary();
  const a = svc.buildExportPayload({ sourceIds: ['root:ROOTFOLDER01'], name: 'Lib', exportedBy: 'H' });
  expect(() => validateCatalog(a.payload)).not.toThrow();
  expect(a.payload.manifest).toMatchObject({ name: 'Lib', version: 1, seriesCount: 2, fileCount: 4 });
  expect(a.coverSeriesIds).toEqual([{ seriesId: 'N', coverFileId: 'ncov', catalogId: null }]);
  const b = svc.buildExportPayload({ sourceIds: ['root:ROOTFOLDER01'], name: 'Lib', exportedBy: 'H' });
  expect(b.payload.manifest.catalogId).toBe(a.payload.manifest.catalogId);
  expect(b.payload.manifest.version).toBe(2);
});

test('import catalog shows series without any Drive access', async () => {
  const { svc: exporter } = await exporterWithLibrary();
  const { payload } = exporter.buildExportPayload({ sourceIds: ['root:ROOTFOLDER01'], name: 'Lib', exportedBy: 'H' });

  const importer = createSyncService({ api: createFakeDrive([]), store: memStore(), now: () => 5, emit: () => {} });
  const res = importer.importCatalog(payload);
  expect(res).toMatchObject({ ok: true, seriesCount: 2, updatesAdded: 0 });
  const view = importer.buildView();
  expect(view.series.map((s) => s.title)).toEqual(['Bleach', 'Naruto']);
  expect(view.series[0].sourceIds).toEqual([`catalog:${payload.manifest.catalogId}`]);
  expect(view.sources.find((s) => s.type === 'catalog')).toMatchObject({ label: 'Lib' });
});

test('re-import newer version yields updates; older version needs confirm', async () => {
  const { svc: exporter, api } = await exporterWithLibrary();
  const v1 = exporter.buildExportPayload({ sourceIds: ['root:ROOTFOLDER01'], name: 'Lib' }).payload;
  api.add(cbzF('n3', 'Naruto T03.cbz', 'NC'));
  await exporter.sync();
  const v2 = exporter.buildExportPayload({ sourceIds: ['root:ROOTFOLDER01'], name: 'Lib' }).payload;

  const importer = createSyncService({ api: createFakeDrive([]), store: memStore(), now: () => 5, emit: () => {} });
  importer.importCatalog(v1);
  const r2 = importer.importCatalog(v2);
  expect(r2).toMatchObject({ ok: true, updatesAdded: 1 });
  expect(importer.buildView().updates[0]).toMatchObject({ fileId: 'n3', kind: 'added' });
  expect(importer.importCatalog(v1)).toMatchObject({ ok: false, needsConfirm: true });
  expect(importer.importCatalog(v1, { force: true })).toMatchObject({ ok: true });
});

test('re-exporting a single imported catalog keeps its catalogId', async () => {
  const { svc: exporter } = await exporterWithLibrary();
  const v1 = exporter.buildExportPayload({ sourceIds: ['root:ROOTFOLDER01'], name: 'Lib' }).payload;
  const importer = createSyncService({ api: createFakeDrive([]), store: memStore(), now: () => 5, emit: () => {} });
  importer.importCatalog(v1);
  const re = importer.buildExportPayload({ sourceIds: [`catalog:${v1.manifest.catalogId}`], name: 'Lib' }).payload;
  expect(re.manifest.catalogId).toBe(v1.manifest.catalogId);
  expect(re.manifest.version).toBe(v1.manifest.version + 1);
});

test('catalog-only user with access gets delta updates on sync', async () => {
  const { svc: exporter } = await exporterWithLibrary();
  const v1 = exporter.buildExportPayload({ sourceIds: ['root:ROOTFOLDER01'], name: 'Lib' }).payload;

  const recvApi = createFakeDrive(sampleLibrary());
  let clock = Date.parse('2026-05-01T00:00:00.000Z');
  const importer = createSyncService({ api: recvApi, store: memStore(), now: () => clock, emit: () => {} });
  importer.importCatalog(v1);
  clock += 3600_000;
  recvApi.add(cbzF('n3', 'Naruto T03.cbz', 'NC', { createdTime: new Date(clock - 1000).toISOString() }), { recordChange: false });
  const res = await importer.sync();
  expect(res).toMatchObject({ ok: true });
  const view = importer.buildView();
  expect(view.series.find((s) => s.id === 'N').volumes.map((v) => v.fileId)).toContain('n3');
  expect(view.updates.map((u) => u.fileId)).toEqual(['n3']);
});

test('removeSource for catalog deletes it', async () => {
  const { svc: exporter } = await exporterWithLibrary();
  const v1 = exporter.buildExportPayload({ sourceIds: ['root:ROOTFOLDER01'], name: 'Lib' }).payload;
  const importer = createSyncService({ api: createFakeDrive([]), store: memStore(), now: () => 5, emit: () => {} });
  importer.importCatalog(v1);
  importer.removeSource(`catalog:${v1.manifest.catalogId}`);
  expect(importer.buildView().series).toEqual([]);
});

test('catalog export/import merges metadata and protects manual edits', async () => {
  const { svc: exporter } = await exporterWithLibrary();
  exporter.getState().metadata = {
    N: { title: 'Naruto', author: 'Kishimoto', rating: 8.6, status: 'completed', genres: ['Action'], source: 'sheet', manual: false, updatedAt: 100 },
  };
  const packWithMeta = exporter.buildExportPayload({ sourceIds: ['root:ROOTFOLDER01'], name: 'Lib', includeMetadata: true }).payload;
  expect(packWithMeta.metadata.N).toMatchObject({ author: 'Kishimoto', rating: 8.6 });

  const packWithoutMeta = exporter.buildExportPayload({ sourceIds: ['root:ROOTFOLDER01'], name: 'Lib', includeMetadata: false }).payload;
  expect(packWithoutMeta.metadata).toBeUndefined();

  const importer = createSyncService({ api: createFakeDrive([]), store: memStore(), now: () => 200, emit: () => {} });
  importer.getState().metadata = {
    N: { title: 'My Custom Naruto', author: 'Local Edit', rating: 9.5, source: 'manual', manual: true, updatedAt: 50 },
  };
  importer.importCatalog(packWithMeta, { force: true });
  expect(importer.buildView().series.find((s) => s.id === 'N').metadata).toMatchObject({
    title: 'My Custom Naruto',
    author: 'Local Edit',
    rating: 9.5,
    manual: true,
  });
});
