const { bfsScan, fetchRootItems, listSharedWithMeRoots, flatScanMyDrive, deltaScan } = require('../../gdrive/gdriveScanner');
const { createFakeDrive, sampleLibrary, folderF, cbzF } = require('./fakeDrive');

test('bfsScan collects relevant items under roots only', async () => {
  const api = createFakeDrive(sampleLibrary());
  const progress = [];
  const items = await bfsScan(api, ['ROOTFOLDER01'], { onProgress: (p) => progress.push(p) });
  expect(Object.keys(items).sort()).toEqual(['B', 'N', 'NC', 'NM', 'b1', 'm1', 'n1', 'n2', 'ncov']);
  expect(items.n1.parentId).toBe('NC');
  expect(progress.length).toBeGreaterThan(0);
  expect(progress[progress.length - 1]).toMatchObject({ itemsFound: 9 });
});

test('bfsScan batches parents', async () => {
  const files = [folderF('ROOTFOLDER01', 'R', null)];
  for (let i = 0; i < 45; i += 1) {
    files.push(folderF(`F${i}`, `S${i}`, 'ROOTFOLDER01'));
    files.push(cbzF(`c${i}`, '1.cbz', `F${i}`));
  }
  const api = createFakeDrive(files);
  const items = await bfsScan(api, ['ROOTFOLDER01'], { batchSize: 40 });
  expect(Object.keys(items)).toHaveLength(90);
  // level0: 1 query, level1: 45 folders → 2 queries
  expect(api.calls.listAll).toHaveLength(3);
});

test('bfsScan respects abort signal', async () => {
  const api = createFakeDrive(sampleLibrary());
  const ctrl = new AbortController();
  ctrl.abort();
  await expect(bfsScan(api, ['ROOTFOLDER01'], { signal: ctrl.signal })).rejects.toMatchObject({ name: 'AbortError' });
});

test('fetchRootItems skips denied roots', async () => {
  const api = createFakeDrive(sampleLibrary());
  const items = await fetchRootItems(api, ['ROOTFOLDER01', 'MISSINGFOLDER']);
  expect(Object.keys(items)).toEqual(['ROOTFOLDER01']);
});

test('listSharedWithMeRoots and flatScanMyDrive', async () => {
  const api = createFakeDrive([
    folderF('S', 'Shared', null, { sharedWithMeTime: 'x' }),
    folderF('M', 'Mine', null, { ownedByMe: true }),
    cbzF('m1', '1.cbz', 'M', { ownedByMe: true }),
  ]);
  const swm = await listSharedWithMeRoots(api);
  expect(Object.keys(swm)).toEqual(['S']);
  expect(swm.S.sharedWithMe).toBe(true);
  const mine = await flatScanMyDrive(api);
  expect(Object.keys(mine).sort()).toEqual(['M', 'm1']);
});

test('deltaScan finds new files in known folders and descends into new folders', async () => {
  const api = createFakeDrive(sampleLibrary());
  const later = '2026-06-01T00:00:00.000Z';
  api.add(cbzF('n3', 'Naruto T03.cbz', 'NC', { createdTime: later, modifiedTime: '2020-01-01T00:00:00.000Z' }), { recordChange: false });
  api.add(folderF('OP', 'One Piece', 'ROOTFOLDER01', { createdTime: later, modifiedTime: later }), { recordChange: false });
  api.add(folderF('OPC', 'One Piece (CBZ)', 'OP'), { recordChange: false });
  api.add(cbzF('op1', 'OP 01.cbz', 'OPC'), { recordChange: false });
  const items = await deltaScan(api, ['ROOTFOLDER01', 'N', 'NC', 'NM', 'B'], Date.parse('2026-03-01T00:00:00.000Z'));
  expect(Object.keys(items).sort()).toEqual(['OP', 'OPC', 'n3', 'op1']);
});

test('bfsScan follows folder shortcuts into target folders', async () => {
  const FOLDER = 'application/vnd.google-apps.folder';
  const SHORTCUT = 'application/vnd.google-apps.shortcut';
  const api = createFakeDrive([
    folderF('ROOT', 'Shared', null),
    {
      id: 'SC_DANDADAN',
      name: 'Dandadan',
      mimeType: SHORTCUT,
      parents: ['ROOT'],
      shortcutDetails: { targetId: 'TARGET_DD', targetMimeType: FOLDER },
    },
    folderF('TARGET_DD', 'Dandadan (Real)', null),
    cbzF('dd1', 'Dandadan 01.cbz', 'TARGET_DD'),
  ]);
  const items = await bfsScan(api, ['ROOT']);
  expect(items.TARGET_DD).toMatchObject({ name: 'Dandadan', mimeType: FOLDER, parentId: 'ROOT' });
  expect(items.dd1).toMatchObject({ name: 'Dandadan 01.cbz', parentId: 'TARGET_DD' });
});

test('bfsScan auto-falls back to single-parent queries for public anyoneWithLink folders when compound OR queries return empty', async () => {
  const files = [folderF('ROOT_PUB', 'Truyện Tranh', null)];
  for (let i = 0; i < 5; i += 1) {
    files.push(folderF(`M${i}`, `Manga ${i}`, 'ROOT_PUB'));
    files.push(folderF(`S${i}`, 'Season 1 (Trọn Bộ)', `M${i}`));
    files.push(cbzF(`V${i}`, `Manga ${i} Vol 1.pdf`, `S${i}`));
  }
  const baseApi = createFakeDrive(files);
  const queries = [];
  const api = {
    ...baseApi,
    async listAll(q, opts) {
      queries.push(q);
      // Simulate Google Drive v3 anyoneWithLink quirk: compound OR / NOT queries return []
      if (q.includes(' in parents or ') || q.includes('not mimeType contains')) {
        return [];
      }
      return baseApi.listAll(q, opts);
    },
  };
  const items = await bfsScan(api, ['ROOT_PUB'], { batchSize: 40, concurrency: 3 });
  expect(Object.keys(items)).toHaveLength(15);
  for (let i = 0; i < 5; i += 1) {
    expect(items[`M${i}`]).toBeDefined();
    expect(items[`S${i}`]).toBeDefined();
    expect(items[`V${i}`]).toMatchObject({ name: `Manga ${i} Vol 1.pdf`, parentId: `S${i}` });
  }
  // Level 0 root used clean single-parent query
  expect(queries[0]).toBe("'ROOT_PUB' in parents and trashed = false");
});

test('bfsScan queries multiple roots individually at level 0 instead of merging in one OR clause', async () => {
  const files = [
    folderF('R1', 'Root 1', null),
    folderF('R2', 'Root 2', null),
    cbzF('c1', 'One.cbz', 'R1'),
    cbzF('c2', 'Two.cbz', 'R2'),
  ];
  const api = createFakeDrive(files);
  const items = await bfsScan(api, ['R1', 'R2']);
  expect(Object.keys(items).sort()).toEqual(['c1', 'c2']);
  expect(api.calls.listAll).toEqual([
    "'R1' in parents and trashed = false",
    "'R2' in parents and trashed = false",
  ]);
});

test('bfsScan saves checkpoint on abort and resumes without re-querying completed folders', async () => {
  const files = [folderF('ROOT_CP', 'Root CP', null)];
  for (let i = 0; i < 6; i += 1) {
    files.push(folderF(`M${i}`, `Series ${i}`, 'ROOT_CP'));
    files.push(cbzF(`V${i}`, `Series ${i} Vol 1.cbz`, `M${i}`));
  }
  const baseApi = createFakeDrive(files);
  const ctrl = new AbortController();
  let folderQueries = 0;
  let lastCheckpoint = null;
  const queriedIds = [];
  const api = {
    ...baseApi,
    async listAll(q, opts) {
      const m = q.match(/'([^']+)' in parents/);
      if (m) queriedIds.push(m[1]);
      if (q.includes("'M")) {
        folderQueries += 1;
        if (folderQueries === 3) ctrl.abort();
      }
      return baseApi.listAll(q, opts);
    },
  };

  const items = {};
  await expect(
    bfsScan(api, ['ROOT_CP'], {
      signal: ctrl.signal,
      batchSize: 1,
      concurrency: 1,
      items,
      onCheckpoint: (cp) => { lastCheckpoint = cp; },
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });

  expect(lastCheckpoint).toBeTruthy();
  expect(Object.keys(items)).toContain('V0');
  expect(Object.keys(items)).toContain('V1');
  expect(items.V5).toBeUndefined();

  const beforeResumeCalls = queriedIds.length;
  queriedIds.length = 0;
  expect(beforeResumeCalls).toBeGreaterThan(0);

  await bfsScan(api, ['ROOT_CP'], {
    batchSize: 1,
    concurrency: 1,
    items,
    checkpoint: lastCheckpoint,
  });

  // Resumed scan must NOT re-query ROOT_CP or already-completed M0, M1
  expect(queriedIds).not.toContain('ROOT_CP');
  expect(queriedIds).not.toContain('M0');
  expect(queriedIds).not.toContain('M1');
  for (let i = 0; i < 6; i += 1) {
    expect(items[`V${i}`]).toBeDefined();
  }
});
