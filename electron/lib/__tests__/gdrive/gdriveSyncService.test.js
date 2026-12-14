const { createSyncService } = require('../../gdrive/gdriveSyncService');
const { fetchRootItems } = require('../../gdrive/gdriveScanner');
const { emptyState, INDEXER_VERSION } = require('../../gdrive/gdriveIndexStore');
const { createFakeDrive, sampleLibrary, cbzF, folderF } = require('./fakeDrive');

function memStore() {
  let saved = null;
  return {
    load: () => (saved ? JSON.parse(JSON.stringify(saved)) : emptyState()),
    save: (s) => { saved = JSON.parse(JSON.stringify(s)); },
    get saved() { return saved; },
  };
}

function setup() {
  const api = createFakeDrive(sampleLibrary());
  const store = memStore();
  let clock = Date.parse('2026-05-01T00:00:00.000Z');
  const events = [];
  const svc = createSyncService({ api, store, now: () => clock, emit: (ch, p) => events.push([ch, p]) });
  return { api, store, svc, events, tick: (ms) => { clock += ms; } };
}

test('addSource parses root folder links and dedupes', () => {
  const { svc } = setup();
  expect(svc.addSource({ type: 'root', input: 'https://drive.google.com/drive/folders/ROOTFOLDER01' })).toMatchObject({ ok: true });
  expect(svc.addSource({ type: 'root', input: 'ROOTFOLDER01' })).toMatchObject({ ok: false, error: 'duplicate' });
  expect(svc.addSource({ type: 'root', input: 'bad id' })).toMatchObject({ ok: false, error: 'invalid' });
  expect(svc.addSource({ type: 'sharedWithMe' })).toMatchObject({ ok: true });
  expect(svc.getState().sources.map((s) => s.id)).toEqual(['root:ROOTFOLDER01', 'sharedWithMe']);
});

test('first full scan builds series without producing updates', async () => {
  const { svc, store } = setup();
  svc.addSource({ type: 'root', input: 'ROOTFOLDER01' });
  await svc.sync({ full: true });
  const view = svc.buildView();
  expect(view.series.map((s) => s.title)).toEqual(['Bleach', 'Naruto']);
  const naruto = view.series.find((s) => s.id === 'N');
  expect(naruto.formats).toEqual(['cbz', 'mobi']);
  expect(naruto.volumes.map((v) => v.name)).toEqual(['Naruto T01.cbz', 'Naruto T01.mobi', 'Naruto T02.cbz']);
  expect(naruto.sourceIds).toEqual(['root:ROOTFOLDER01']);
  expect(view.updates).toEqual([]);
  expect(store.saved.drive.changesPageToken).toBe('T1');
});

test('incremental sync applies changes and records updates', async () => {
  const { svc, api, tick } = setup();
  svc.addSource({ type: 'root', input: 'ROOTFOLDER01' });
  await svc.sync({ full: true });
  tick(60_000);
  api.add(cbzF('n3', 'Naruto T03.cbz', 'NC', { modifiedTime: '2026-05-01T00:00:30.000Z', createdTime: '2026-05-01T00:00:30.000Z' }));
  api.add(cbzF('x1', 'unrelated.cbz', 'OUT'));
  api.remove('b1');
  await svc.sync();
  const view = svc.buildView();
  expect(view.series.map((s) => s.title)).toEqual(['Naruto']);
  expect(view.updates.map((u) => [u.fileId, u.kind])).toEqual([['n3', 'added']]);
  expect(view.series[0].newCount).toBe(1);
  expect(svc.getState().drive.items.x1).toBeUndefined();
});

test('invalid changes token falls back to full scan', async () => {
  const { svc, store } = setup();
  svc.addSource({ type: 'root', input: 'ROOTFOLDER01' });
  await svc.sync({ full: true });
  svc.getState().drive.changesPageToken = 'BAD';
  await svc.sync();
  expect(store.saved.drive.changesPageToken).not.toBe('BAD');
});

test('concurrent sync calls are single-flight', async () => {
  const { svc, api } = setup();
  svc.addSource({ type: 'root', input: 'ROOTFOLDER01' });
  await Promise.all([svc.sync({ full: true }), svc.sync({ full: true })]);
  const rootQueries = api.calls.listAll.filter((q) => q.includes("'ROOTFOLDER01' in parents"));
  expect(rootQueries).toHaveLength(1);
});

test('markSeriesSeen clears badge; markUpdatesSeen all', async () => {
  const { svc, api, tick } = setup();
  svc.addSource({ type: 'root', input: 'ROOTFOLDER01' });
  await svc.sync({ full: true });
  tick(1000);
  api.add(cbzF('n3', 'Naruto T03.cbz', 'NC'));
  api.add(cbzF('b2', 'Bleach v2.cbz', 'B'));
  await svc.sync();
  svc.markSeriesSeen('N');
  let view = svc.buildView();
  expect(view.series.find((s) => s.id === 'N').newCount).toBe(0);
  expect(view.series.find((s) => s.id === 'B').newCount).toBe(1);
  svc.markUpdatesSeen('all');
  view = svc.buildView();
  expect(view.updates.every((u) => u.seen)).toBe(true);
});

test('removing a source hides its series', async () => {
  const { svc } = setup();
  svc.addSource({ type: 'root', input: 'ROOTFOLDER01' });
  await svc.sync({ full: true });
  svc.removeSource('root:ROOTFOLDER01');
  expect(svc.buildView().series).toEqual([]);
});

test('access state with ttl', async () => {
  const { svc, tick } = setup();
  svc.addSource({ type: 'root', input: 'ROOTFOLDER01' });
  await svc.sync({ full: true });
  await svc.checkAccess('N');
  expect(svc.buildView().series.find((s) => s.id === 'N').access).toBe('ok');
  tick(25 * 3600 * 1000);
  expect(svc.buildView().series.find((s) => s.id === 'N').access).toBe('unknown');
  svc.setAccess('B', 'denied');
  expect(svc.buildView().series.find((s) => s.id === 'B').access).toBe('denied');
});

test('cancel aborts a running scan', async () => {
  const { svc } = setup();
  svc.addSource({ type: 'root', input: 'ROOTFOLDER01' });
  const p = svc.sync({ full: true });
  svc.cancel();
  await expect(p).resolves.toMatchObject({ ok: false, cancelled: true });
});

test('sync without sources is a no-op', async () => {
  const { svc } = setup();
  await expect(svc.sync()).resolves.toMatchObject({ ok: true });
  expect(svc.buildView().series).toEqual([]);
});

test('sharedWithMe source picks up shared folders', async () => {
  const api = createFakeDrive([
    folderF('SHAREDROOT01', 'Shared Manga', null, { sharedWithMeTime: 'x' }),
    folderF('K', 'Kingdom', 'SHAREDROOT01'),
    cbzF('k1', 'Kingdom 01.cbz', 'K'),
  ]);
  const svc = createSyncService({ api, store: memStore(), now: () => 1, emit: () => {} });
  svc.addSource({ type: 'sharedWithMe' });
  await svc.sync({ full: true });
  expect(svc.buildView().series.map((s) => s.title)).toEqual(['Kingdom']);
});

test('full scan propagates GDRIVE_INSUFFICIENT_SCOPE from getStartPageToken and sets status.errorCode', async () => {
  const scopeErr = Object.assign(new Error('Request had insufficient authentication scopes.'), {
    code: 'GDRIVE_INSUFFICIENT_SCOPE',
    status: 403,
  });
  const api = createFakeDrive(sampleLibrary());
  api.getStartPageToken = async () => { throw scopeErr; };
  const svc = createSyncService({ api, store: memStore(), now: () => 1, emit: () => {} });
  svc.addSource({ type: 'root', input: 'ROOTFOLDER01' });
  const res = await svc.sync({ full: true });
  expect(res).toMatchObject({ ok: false, code: 'GDRIVE_INSUFFICIENT_SCOPE' });
  expect(svc.buildView().status.errorCode).toBe('GDRIVE_INSUFFICIENT_SCOPE');
});

test('fetchRootItems rethrows GDRIVE_INSUFFICIENT_SCOPE instead of skipping root', async () => {
  const scopeErr = Object.assign(new Error('Request had insufficient authentication scopes.'), {
    code: 'GDRIVE_INSUFFICIENT_SCOPE',
    status: 403,
  });
  const api = { getFile: async () => { throw scopeErr; } };
  await expect(fetchRootItems(api, ['ROOTFOLDER01'])).rejects.toMatchObject({ code: 'GDRIVE_INSUFFICIENT_SCOPE' });
});

test('addSources adds multiple unique sources with single save and skips duplicates/invalid', () => {
  const api = createFakeDrive(sampleLibrary());
  let saveCount = 0;
  let saved = null;
  const store = {
    load: () => (saved ? JSON.parse(JSON.stringify(saved)) : emptyState()),
    save: (s) => {
      saveCount += 1;
      saved = JSON.parse(JSON.stringify(s));
    },
  };
  const svc = createSyncService({ api, store, now: () => 1, emit: () => {} });
  const res = svc.addSources([
    { type: 'root', input: 'ROOTFOLDER01', label: 'Manga A' },
    { type: 'root', input: 'ROOTFOLDER02', label: 'Manga B' },
    { type: 'root', input: 'ROOTFOLDER01', label: 'Dup' },
    { type: 'root', input: 'bad' },
  ]);
  expect(res.ok).toBe(true);
  expect(res.added.map((s) => [s.id, s.label])).toEqual([
    ['root:ROOTFOLDER01', 'Manga A'],
    ['root:ROOTFOLDER02', 'Manga B'],
  ]);
  expect(res.skipped).toBe(2);
  expect(saveCount).toBe(1);

  const dupRes = svc.addSources([{ type: 'root', input: 'ROOTFOLDER01', label: 'Dup' }]);
  expect(dupRes).toEqual({ ok: true, added: [], skipped: 1 });
  expect(saveCount).toBe(1);
});

test('incremental sync auto-rescans without flooding updates when indexerVersion is behind INDEXER_VERSION', async () => {
  expect(INDEXER_VERSION).toBeGreaterThanOrEqual(2);
  const api = createFakeDrive(sampleLibrary());
  const preUpgradeState = emptyState();
  preUpgradeState.sources = [{ id: 'root:ROOTFOLDER01', type: 'root', rootFolderId: 'ROOTFOLDER01', label: 'Manga', scannedAt: 100 }];
  preUpgradeState.drive = {
    items: {
      N: { name: 'Naruto', mimeType: 'application/vnd.google-apps.folder', parentId: 'ROOTFOLDER01' },
      NC: { name: 'Naruto (CBZ)', mimeType: 'application/vnd.google-apps.folder', parentId: 'N' },
      n1: { name: 'Naruto T01.cbz', mimeType: 'application/zip', parentId: 'NC', size: 100, md5: 'md5-n1' },
    },
    changesPageToken: 'T1',
    lastSyncAt: 100,
    lastFullScanAt: 100,
    indexerVersion: 0,
  };
  let saved = JSON.parse(JSON.stringify(preUpgradeState));
  const store = {
    load: () => JSON.parse(JSON.stringify(saved)),
    save: (s) => { saved = JSON.parse(JSON.stringify(s)); },
  };
  const svc = createSyncService({ api, store, now: () => 200, emit: () => {} });
  expect(svc.buildView().status.needsRescan).toBe(true);

  await svc.sync(false);
  const viewAfter = svc.buildView();
  expect(viewAfter.status.needsRescan).toBe(false);
  expect(saved.drive.indexerVersion).toBe(INDEXER_VERSION);
  expect(viewAfter.updates).toEqual([]);
  const naruto = viewAfter.series.find((s) => s.id === 'N');
  expect(naruto.formats).toEqual(['cbz', 'mobi']);

  const listChangesBefore = api.calls.listChanges.length;
  const fullRootCallsBefore = api.calls.listAll.filter((q) => q.startsWith("('ROOTFOLDER01' in parents) and trashed = false and (")).length;
  await svc.sync(false);
  expect(api.calls.listChanges.length).toBe(listChangesBefore + 1);
  expect(api.calls.listAll.filter((q) => q.startsWith("('ROOTFOLDER01' in parents) and trashed = false and (")).length).toBe(fullRootCallsBefore);
});

test('removeSource with purge=false keeps local cache, while purge=true cleans exclusive items, metadata, access, updates, and orphaned cover IDs', async () => {
  const lib = [
    ...sampleLibrary(),
    folderF('ROOTFOLDER02', 'Second Root', null),
    folderF('OP', 'One Piece', 'ROOTFOLDER02'),
    cbzF('op1', 'OP 01.cbz', 'OP'),
    { id: 'op_cov', name: 'cover.jpg', mimeType: 'image/jpeg', parents: ['OP'], size: 120 },
  ];
  const api = createFakeDrive(lib);
  const store = memStore();
  const svc = createSyncService({ api, store, now: () => 5000, emit: () => {} });

  svc.addSource({ type: 'root', input: 'ROOTFOLDER01', label: 'Root 1' });
  svc.addSource({ type: 'root', input: 'ROOTFOLDER02', label: 'Root 2' });
  await svc.sync({ full: true });

  const state = svc.getState();
  state.metadata = {
    N: { title: 'Naruto', source: 'sheet' },
    B: { title: 'Bleach', source: 'sheet' },
    OP: { title: 'One Piece', source: 'sheet' },
  };
  svc.setAccess('N', 'ok');
  svc.setAccess('OP', 'denied');
  svc.addUpdates([
    { id: 'u-n', seriesId: 'N', seriesTitle: 'Naruto', fileId: 'n1', name: 'N1', kind: 'added', detectedAt: 1, seen: false },
    { id: 'u-op', seriesId: 'OP', seriesTitle: 'One Piece', fileId: 'op1', name: 'OP1', kind: 'added', detectedAt: 2, seen: false },
  ]);

  // 1) purge=true on Root 2 leaves Root 1 data intact while purging OP's exclusive data
  const resPartial = svc.removeSource('root:ROOTFOLDER02', { purge: true });
  expect(resPartial).toMatchObject({
    ok: true,
    purged: true,
    purgedSeriesCount: 1,
  });
  expect(resPartial.orphanedCoverFileIds).toEqual(['op_cov']);
  expect(state.drive.items.OP).toBeUndefined();
  expect(state.drive.items.op1).toBeUndefined();
  expect(state.drive.items.N).toBeDefined();
  expect(state.metadata.OP).toBeUndefined();
  expect(state.access.OP).toBeUndefined();
  expect(state.updates.map((u) => u.seriesId)).toEqual(['N']);
  expect(state.metadata.N).toBeDefined();
  expect(state.access.N).toBeDefined();

  // 2) purge=true on last Drive source clears drive.items + scan watermarks and remaining metadata/updates
  const resFinal = svc.removeSource('root:ROOTFOLDER01', { purge: true });
  expect(resFinal).toMatchObject({
    ok: true,
    purged: true,
    purgedSeriesCount: 2,
  });
  expect(Object.keys(state.drive.items)).toHaveLength(0);
  expect(state.drive.lastFullScanAt).toBe(0);
  expect(state.drive.lastSyncAt).toBe(0);
  expect(state.drive.changesPageToken).toBeNull();
  expect(state.metadata).toEqual({});
  expect(state.access).toEqual({});
  expect(state.updates).toEqual([]);
});

test('removeSource keeps data when purge=false (default) and catalog purge preserves Drive-backed series', async () => {
  const { svc } = setup();
  svc.addSource({ type: 'root', input: 'ROOTFOLDER01' });
  await svc.sync({ full: true });
  const state = svc.getState();
  state.metadata = { N: { title: 'Naruto', source: 'sheet' } };
  svc.setAccess('N', 'ok');

  // Import a catalog containing both Naruto (shared with Root 1) and Ghost (catalog-only)
  svc.importCatalog({
    manifest: { format: 1, catalogId: 'cat_shared', name: 'Pack', version: 1 },
    index: {
      items: {
        CAT_ROOT: { name: 'Pack Root', mimeType: 'application/vnd.google-apps.folder', parentId: null, size: 0 },
        N: { name: 'Naruto', mimeType: 'application/vnd.google-apps.folder', parentId: 'CAT_ROOT', size: 0 },
        n1: { name: 'Naruto T01.cbz', mimeType: 'application/zip', parentId: 'N', size: 100 },
        GH: { name: 'Ghost', mimeType: 'application/vnd.google-apps.folder', parentId: 'CAT_ROOT', size: 0 },
        gh1: { name: 'Ghost 01.cbz', mimeType: 'application/zip', parentId: 'GH', size: 100 },
      },
    },
    metadata: {
      GH: { title: 'Ghost', source: 'sheet' },
    },
  });

  // Purging the catalog removes GH metadata but preserves N (still backed by Root 1)
  const catRes = svc.removeSource('catalog:cat_shared', { purge: true });
  expect(catRes).toMatchObject({ ok: true, removedCatalogId: 'cat_shared', purged: true, purgedSeriesCount: 1 });
  expect(state.metadata.GH).toBeUndefined();
  expect(state.metadata.N).toBeDefined();

  // Default remove (purge=false) on Root 1 hides series but preserves drive.items and metadata
  const hideRes = svc.removeSource('root:ROOTFOLDER01');
  expect(hideRes).toMatchObject({ ok: true, purged: false, purgedSeriesCount: 0 });
  expect(svc.buildView().series).toEqual([]);
  expect(Object.keys(state.drive.items).length).toBeGreaterThan(0);
  expect(state.metadata.N).toBeDefined();
});

test('verifyRootSource reports ok, denied, and not_folder and updates source state', async () => {
  const { svc, api } = setup();
  svc.addSource({ type: 'root', input: 'ROOTFOLDER01' });
  const okRes = await svc.verifyRootSource('root:ROOTFOLDER01');
  expect(okRes).toMatchObject({ ok: true });
  expect(okRes.source.label).toBe('Manga');
  expect(okRes.source.accessError).toBeUndefined();

  api.add(folderF('DENIEDROOT01', 'Secret Root', null));
  api.deny('DENIEDROOT01');
  svc.addSource({ type: 'root', input: 'DENIEDROOT01' });
  const deniedRes = await svc.verifyRootSource('root:DENIEDROOT01');
  expect(deniedRes).toMatchObject({ ok: false, reason: 'denied' });
  expect(svc.getState().sources.find((s) => s.id === 'root:DENIEDROOT01').accessError).toBe('denied');

  api.add(cbzF('FILEASROOT01', 'single-file.cbz', null));
  svc.addSource({ type: 'root', input: 'FILEASROOT01' });
  const notFolderRes = await svc.verifyRootSource('root:FILEASROOT01');
  expect(notFolderRes).toMatchObject({ ok: false, reason: 'not_folder' });
  expect(svc.getState().sources.find((s) => s.id === 'root:FILEASROOT01').accessError).toBe('not_folder');
});

test('sync skips BFS on denied roots, marks accessError, and emits/returns deniedSources summary', async () => {
  const { svc, api, events } = setup();
  api.add(folderF('DENIEDROOT02', 'Locked Folder', null));
  api.deny('DENIEDROOT02');
  svc.addSource({ type: 'root', input: 'ROOTFOLDER01' });
  svc.addSource({ type: 'root', input: 'DENIEDROOT02' });

  const syncRes = await svc.sync({ full: true });
  expect(syncRes).toMatchObject({
    ok: true,
    seriesCount: 2,
    newUpdates: 0,
    deniedSources: [{ id: 'root:DENIEDROOT02', reason: 'denied' }],
  });

  const deniedSrc = svc.getState().sources.find((s) => s.id === 'root:DENIEDROOT02');
  expect(deniedSrc.accessError).toBe('denied');
  const okSrc = svc.getState().sources.find((s) => s.id === 'root:ROOTFOLDER01');
  expect(okSrc.accessError).toBeUndefined();

  const doneEvents = events.filter(([ch, p]) => ch === 'gdrive:progress' && p && p.phase === 'done');
  expect(doneEvents.length).toBeGreaterThan(0);
  const lastDone = doneEvents[doneEvents.length - 1][1];
  expect(lastDone).toMatchObject({
    phase: 'done',
    seriesCount: 2,
    newUpdates: 0,
    deniedSources: [{ id: 'root:DENIEDROOT02', reason: 'denied' }],
  });
});

test('checkAccess resolves real folderId for virtual split series IDs', async () => {
  const api = createFakeDrive([
    folderF('FLATROOT01', 'Kho Tổng Hợp', null),
    cbzF('f1', 'Berserk Vol 01.cbz', 'FLATROOT01'),
    cbzF('f2', 'One Piece Vol 01.cbz', 'FLATROOT01'),
  ]);
  const checkedIds = [];
  const origCheck = api.getFileAccess;
  api.getFileAccess = async (id) => {
    checkedIds.push(id);
    return origCheck(id);
  };
  const svc = createSyncService({ api, store: memStore(), now: () => 1, emit: () => {} });
  svc.addSource({ type: 'root', input: 'FLATROOT01' });
  await svc.sync({ full: true });
  const berserk = svc.buildView().series.find((s) => s.title === 'Berserk');
  expect(berserk).toBeDefined();
  expect(berserk.id).toContain('::');
  const access = await svc.checkAccess(berserk.id);
  expect(access).toBe('ok');
  expect(checkedIds).toEqual(['FLATROOT01']);
});

test('cancelling scan preserves partial series + checkpoint and next sync resumes without re-scanning completed folders', async () => {
  const files = [
    folderF('ROOT_OLD_01', 'Old Root', null),
    folderF('OLD_M', 'Naruto', 'ROOT_OLD_01'),
    cbzF('old1', 'Naruto 01.cbz', 'OLD_M'),
    folderF('ROOT_NEW_01', 'New Share', null),
  ];
  for (let i = 0; i < 5; i += 1) {
    files.push(folderF(`NM${i}`, `Manga ${i}`, 'ROOT_NEW_01'));
    files.push(cbzF(`nv${i}`, `Manga ${i} 01.cbz`, `NM${i}`));
  }
  const api = createFakeDrive(files);
  const store = memStore();
  let clock = Date.parse('2026-05-01T00:00:00.000Z');
  const svc = createSyncService({ api, store, now: () => clock, emit: () => {} });

  expect(svc.addSource({ type: 'root', input: 'ROOT_OLD_01' })).toMatchObject({ ok: true });
  await svc.sync({ full: true });
  expect(svc.buildView().status.hasResumeCheckpoint).toBe(false);

  // Force single-folder-at-a-time scan by simulating anyoneWithLink behavior on NEW root
  const origListAll = api.listAll.bind(api);
  const queriesOnNew = [];
  let nmCount = 0;
  let shouldCancel = true;
  api.listAll = async (q, opts) => {
    if (shouldCancel && (q.includes(' in parents or ') || q.includes('not mimeType contains')) && q.includes("'NM")) {
      return [];
    }
    if (!q.includes('modifiedTime >')) {
      const m = q.match(/'(NM\d|ROOT_NEW_01)' in parents/);
      if (m) queriesOnNew.push(m[1]);
    }
    if (shouldCancel && /^'NM\d' in parents/.test(q)) {
      nmCount += 1;
      if (nmCount >= 3) {
        svc.cancel();
      }
    }
    return origListAll(q, opts);
  };

  clock += 5000;
  expect(svc.addSource({ type: 'root', input: 'ROOT_NEW_01' })).toMatchObject({ ok: true });
  const cancelRes = await svc.sync();
  expect(cancelRes).toMatchObject({ ok: false, cancelled: true, savedPartial: true });
  expect(store.saved.drive.scanCheckpoints.ROOT_NEW_01).toBeTruthy();
  expect(svc.buildView().status.hasResumeCheckpoint).toBe(true);
  // Already-scanned folders from ROOT_NEW_01 are persisted & visible immediately
  const titlesAfterCancel = svc.buildView().series.map((s) => s.title);
  expect(titlesAfterCancel).toContain('Naruto');
  expect(titlesAfterCancel.length).toBeGreaterThan(1);

  // Resume on next sync without re-scanning ROOT_NEW_01 itself
  shouldCancel = false;
  queriesOnNew.length = 0;
  clock += 5000;
  const resumeRes = await svc.sync();
  expect(resumeRes).toMatchObject({ ok: true, newUpdates: 0 });
  expect(queriesOnNew).not.toContain('ROOT_NEW_01');
  expect(queriesOnNew).not.toContain('NM0');
  expect(queriesOnNew).not.toContain('NM1');
  expect(queriesOnNew).toEqual(expect.arrayContaining(['NM2', 'NM3', 'NM4']));
  expect(svc.buildView().status.hasResumeCheckpoint).toBe(false);
  expect(svc.buildView().series).toHaveLength(6);

  // removeSource also cleans up any lingering checkpoint for that root
  store.saved.drive.scanCheckpoints.ROOT_OLD_01 = { frontier: ['OLD_M'], savedAt: clock };
  svc.getState().drive.scanCheckpoints.ROOT_OLD_01 = { frontier: ['OLD_M'], savedAt: clock };
  svc.removeSource('root:ROOT_OLD_01');
  expect(svc.getState().drive.scanCheckpoints.ROOT_OLD_01).toBeUndefined();
});

