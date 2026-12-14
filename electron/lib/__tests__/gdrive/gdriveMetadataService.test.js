const { createSyncService } = require('../../gdrive/gdriveSyncService');
const { createMetadataService } = require('../../gdrive/gdriveMetadataService');
const { emptyState } = require('../../gdrive/gdriveIndexStore');
const { createFakeDrive, cbzF, folderF } = require('./fakeDrive');

function memStore() {
  let saved = null;
  return {
    load: () => (saved ? JSON.parse(JSON.stringify(saved)) : emptyState()),
    save: (s) => { saved = JSON.parse(JSON.stringify(s)); },
    peek: () => saved,
  };
}

function makeFixture() {
  const entries = [
    folderF('ROOTFOLDER01', 'Library', null),
    folderF('SERIES_SHEET_01', 'One Piece', 'ROOTFOLDER01'),
    cbzF('op1', 'OP 01.cbz', 'SERIES_SHEET_01'),
    folderF('SERIES_MD_0001', 'Berserk', 'ROOTFOLDER01'),
    cbzF('bk1', 'Berserk 01.cbz', 'SERIES_MD_0001'),
    folderF('SERIES_MAN_001', 'Vagabond', 'ROOTFOLDER01'),
    cbzF('vg1', 'Vagabond 01.cbz', 'SERIES_MAN_001'),
  ];
  return entries;
}

test('batch fetch prioritizes Sheet, falls back to online, skips existing, and protects manual entries', async () => {
  const store = memStore();
  const events = [];
  const svc = createSyncService({ api: createFakeDrive(makeFixture()), store, now: () => 1000, emit: () => {} });
  svc.addSource({ type: 'root', input: 'ROOTFOLDER01', label: 'Library' });
  await svc.sync({ full: true });

  const metaSvc = createMetadataService({
    sync: svc,
    auth: { status: () => ({ connected: false }) },
    sleep: async () => {},
    now: () => 2000,
    emit: (ch, p) => events.push({ ch, p }),
    fetchImpl: async (url) => {
      if (url.includes('docs.google.com/spreadsheets')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'text/csv' },
          text: async () => 'Title,Author,Rating,Status\nOne Piece,Eiichiro Oda,9.2,Đang ra',
        };
      }
      if (url.includes('api.mangadex.org/manga?')) {
        return {
          ok: true,
          json: async () => ({
            data: [{
              id: 'md-berserk',
              attributes: { title: { en: 'Berserk' }, altTitles: [], description: {}, status: 'ongoing', year: 1989, tags: [] },
              relationships: [{ type: 'author', attributes: { name: 'Kentaro Miura' } }],
            }],
          }),
        };
      }
      if (url.includes('api.mangadex.org/statistics')) {
        return { ok: true, json: async () => ({ statistics: { 'md-berserk': { rating: { bayesian: 9.4 } } } }) };
      }
      return { ok: false, json: async () => ({}) };
    },
  });

  // Pre-seed manual metadata for SERIES_MAN_001
  metaSvc.setManualMetadata('SERIES_MAN_001', { title: 'Vagabond Custom', author: 'Takehiko Inoue', rating: 9.9 });

  const res = await metaSvc.fetchBatch({ overwriteExisting: true });
  expect(res).toMatchObject({ ok: true, total: 3, processed: 3, matchedSheet: 1, matchedOnline: 1, skipped: 1, failed: 0 });

  const view = svc.buildView();
  expect(view.series.find((s) => s.id === 'SERIES_SHEET_01').metadata).toMatchObject({ author: 'Eiichiro Oda', rating: 9.2, source: 'sheet', manual: false });
  expect(view.series.find((s) => s.id === 'SERIES_MD_0001').metadata).toMatchObject({ author: 'Kentaro Miura', rating: 9.4, source: 'mangadex', manual: false });
  expect(view.series.find((s) => s.id === 'SERIES_MAN_001').metadata).toMatchObject({ title: 'Vagabond Custom', rating: 9.9, source: 'manual', manual: true });
  expect(events.some((e) => e.ch === 'gdrive:metadataProgress')).toBe(true);
});

test('batch fetch continues online lookup when Google Sheet fails, supports single fetch and cancel', async () => {
  const store = memStore();
  const svc = createSyncService({ api: createFakeDrive(makeFixture()), store, now: () => 1000, emit: () => {} });
  svc.addSource({ type: 'root', input: 'ROOTFOLDER01', label: 'Library' });
  await svc.sync({ full: true });

  const metaSvc = createMetadataService({
    sync: svc,
    auth: { status: () => ({ connected: false }) },
    sleep: async () => {},
    now: () => 3000,
    fetchImpl: async (url) => {
      if (url.includes('docs.google.com/spreadsheets')) {
        return { ok: true, status: 200, headers: { get: () => 'text/html' }, text: async () => '<!doctype html>Login' };
      }
      if (url.includes('api.mangadex.org/manga?')) {
        return {
          ok: true,
          json: async () => ({
            data: [{
              id: 'md-op',
              attributes: { title: { en: 'One Piece' }, altTitles: [], description: {}, status: 'ongoing', year: 1997, tags: [] },
              relationships: [{ type: 'author', attributes: { name: 'Oda' } }],
            }],
          }),
        };
      }
      if (url.includes('api.mangadex.org/statistics')) {
        return { ok: true, json: async () => ({ statistics: {} }) };
      }
      return { ok: false, json: async () => ({}) };
    },
  });

  const single = await metaSvc.fetchSingle('SERIES_SHEET_01', { useSheet: true, useOnline: true });
  expect(single.ok).toBe(true);
  expect(single.sheetError).toMatchObject({ code: 'SHEET_AUTH_REQUIRED' });
  expect(single.metadata).toMatchObject({ title: 'One Piece', author: 'Oda', source: 'mangadex' });

  // Second batch skips already-fetched SERIES_SHEET_01 when overwriteExisting=false
  const second = await metaSvc.fetchBatch({ overwriteExisting: false });
  expect(second.skipped).toBeGreaterThanOrEqual(1);

  metaSvc.deleteMetadata('SERIES_SHEET_01');
  expect(svc.buildView().series.find((s) => s.id === 'SERIES_SHEET_01').metadata).toBeNull();
});

test('batch fetch supports cancellation mid-run', async () => {
  const store = memStore();
  const svc = createSyncService({ api: createFakeDrive(makeFixture()), store, now: () => 1000, emit: () => {} });
  svc.addSource({ type: 'root', input: 'ROOTFOLDER01', label: 'Library' });
  await svc.sync({ full: true });

  let metaSvc;
  metaSvc = createMetadataService({
    sync: svc,
    auth: { status: () => ({ connected: false }) },
    sleep: async () => {},
    fetchImpl: async (url) => {
      if (url.includes('api.mangadex.org/manga?')) {
        metaSvc.cancel();
        return { ok: true, json: async () => ({ data: [] }) };
      }
      return { ok: false, json: async () => ({}) };
    },
  });

  const res = await metaSvc.fetchBatch({ useSheet: false, useOnline: true });
  expect(res.cancelled).toBe(true);
  expect(metaSvc.isRunning()).toBe(false);
});

test('hybrid lookup combines Sheet Vietnamese description with MangaDex metadata and preserves full Sheet for local-only series', async () => {
  const store = memStore();
  const fixture = [
    folderF('ROOTFOLDER01', 'Library', null),
    folderF('SERIES_CONAN01', 'Detective Conan', 'ROOTFOLDER01'),
    cbzF('c1', 'Conan 01.cbz', 'SERIES_CONAN01'),
    folderF('SERIES_HESMAN1', 'Du\u0303ng Si\u0303 HESMAN', 'ROOTFOLDER01'),
    cbzF('h1', 'Hesman 01.cbz', 'SERIES_HESMAN1'),
  ];
  const svc = createSyncService({ api: createFakeDrive(fixture), store, now: () => 1000, emit: () => {} });
  svc.addSource({ type: 'root', input: 'ROOTFOLDER01', label: 'Library' });
  await svc.sync({ full: true });

  const metaSvc = createMetadataService({
    sync: svc,
    auth: { status: () => ({ connected: false }) },
    sleep: async () => {},
    now: () => 5000,
    fetchImpl: async (url) => {
      if (url.includes('docs.google.com/spreadsheets')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'text/csv' },
          text: async () => [
            'Tên / Nội dung,Số tập,Tác giả,Rate,Trạng thái,Thể loại',
            '"Detective Conan\nGiới thiệu Conan bản Sheet",105+,Gosho Sheet,8.5,Đang ra,Trinh thám',
            '"Dũng Sĩ HESMAN\nRobot bảo vệ Trái Đất (bản Việt)",160,Nguyễn Hùng Lân,9.5,Hoàn thành,"Sci-Fi, Mecha"',
          ].join('\n'),
        };
      }
      if (url.includes('api.mangadex.org/manga?')) {
        if (url.includes('Conan')) {
          return {
            ok: true,
            json: async () => ({
              data: [{
                id: 'md-conan',
                attributes: {
                  title: { en: 'Detective Conan' },
                  altTitles: [{ ja: 'Meitantei Conan' }],
                  description: { en: 'English synopsis' },
                  status: 'ongoing',
                  year: 1994,
                  tags: [{ attributes: { name: { en: 'Mystery' } } }],
                },
                relationships: [{ type: 'author', attributes: { name: 'Gosho Aoyama' } }],
              }],
            }),
          };
        }
        return { ok: true, json: async () => ({ data: [] }) };
      }
      if (url.includes('api.mangadex.org/statistics')) {
        return { ok: true, json: async () => ({ statistics: { 'md-conan': { rating: { bayesian: 9.3 } } } }) };
      }
      return { ok: false, json: async () => ({}) };
    },
  });

  const conan = await metaSvc.fetchSingle('SERIES_CONAN01', { useSheet: true, useOnline: true });
  expect(conan.ok).toBe(true);
  expect(conan.metadata).toMatchObject({
    title: 'Detective Conan',
    description: 'Giới thiệu Conan bản Sheet',
    volumeCount: '105+',
    author: 'Gosho Aoyama',
    rating: 9.3,
    genres: ['Mystery'],
    source: 'sheet+mangadex',
  });

  const hesman = await metaSvc.fetchSingle('SERIES_HESMAN1', { useSheet: true, useOnline: true });
  expect(hesman.ok).toBe(true);
  expect(hesman.metadata).toMatchObject({
    title: 'Dũng Sĩ HESMAN',
    description: 'Robot bảo vệ Trái Đất (bản Việt)',
    volumeCount: '160',
    author: 'Nguyễn Hùng Lân',
    rating: 9.5,
    status: 'completed',
    genres: ['Sci-Fi', 'Mecha'],
    source: 'sheet',
  });
});

test('two-pass Sheet lookup matches Vietnamese Sheet row via MangaDex altTitles and pulls Column E text', async () => {
  const store = memStore();
  const fixture = [
    folderF('ROOTFOLDER01', 'Library', null),
    folderF('SERIES_CONAN_ALT', 'Detective Conan', 'ROOTFOLDER01'),
    cbzF('c1', 'Conan 01.cbz', 'SERIES_CONAN_ALT'),
  ];
  const svc = createSyncService({ api: createFakeDrive(fixture), store, now: () => 1000, emit: () => {} });
  svc.addSource({ type: 'root', input: 'ROOTFOLDER01', label: 'Library' });
  await svc.sync({ full: true });

  const metaSvc = createMetadataService({
    sync: svc,
    auth: { status: () => ({ connected: false }) },
    sleep: async () => {},
    now: () => 6000,
    fetchImpl: async (url) => {
      if (url.includes('docs.google.com/spreadsheets')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'text/csv' },
          text: async () => [
            'STT,Ảnh bìa,Tên / Nội dung,Ghi chú,Số lượng,Link tải,Trạng thái,Nguồn,Rate,Tác giả,Thể loại',
            '1,,"Thám Tử Lừng Danh Conan\nGiới thiệu tiếng Việt từ Sheet",,105 tập (đang ra),https://drive.google.com/drive/folders/OTHER_FOLDER,Đang ra,Drive,9.0,Gosho Sheet,Trinh thám',
          ].join('\n'),
        };
      }
      if (url.includes('api.mangadex.org/manga?')) {
        return {
          ok: true,
          json: async () => ({
            data: [{
              id: 'md-conan-alt',
              attributes: {
                title: { en: 'Case Closed' },
                altTitles: [{ en: 'Detective Conan' }, { vi: 'Thám Tử Lừng Danh Conan' }],
                description: { en: 'English synopsis' },
                status: 'ongoing',
                year: 1994,
                tags: [{ attributes: { name: { en: 'Mystery' } } }],
              },
              relationships: [{ type: 'author', attributes: { name: 'Gosho Aoyama' } }],
            }],
          }),
        };
      }
      if (url.includes('api.mangadex.org/statistics')) {
        return { ok: true, json: async () => ({ statistics: { 'md-conan-alt': { rating: { bayesian: 9.2 } } } }) };
      }
      return { ok: false, json: async () => ({}) };
    },
  });

  const singleRes = await metaSvc.fetchSingle('SERIES_CONAN_ALT', { useSheet: true, useOnline: true });
  expect(singleRes.ok).toBe(true);
  expect(singleRes.metadata).toMatchObject({
    title: 'Case Closed',
    volumeCount: '105 tập (đang ra)',
    description: 'Giới thiệu tiếng Việt từ Sheet',
    source: 'sheet+mangadex',
  });

  // Reset and verify batch path performs the same two-pass lookup
  metaSvc.deleteMetadata('SERIES_CONAN_ALT');
  const batchRes = await metaSvc.fetchBatch({ useSheet: true, useOnline: true, overwriteExisting: true });
  expect(batchRes.ok).toBe(true);
  expect(store.peek().metadata['SERIES_CONAN_ALT']).toMatchObject({
    volumeCount: '105 tập (đang ra)',
    description: 'Giới thiệu tiếng Việt từ Sheet',
    source: 'sheet+mangadex',
  });
});
