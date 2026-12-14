'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { createDriveApi } = require('../../gdrive/gdriveApi');
const { createSyncService } = require('../../gdrive/gdriveSyncService');
const { createMetadataService } = require('../../gdrive/gdriveMetadataService');
const { DEFAULT_SHEET_URL } = require('../../gdrive/gdriveMetadataProviders');
const { emptyState } = require('../../gdrive/gdriveIndexStore');
const { bfsScan, flatScanMyDrive, deltaScan } = require('../../gdrive/gdriveScanner');
const {
  FOLDER_MIME,
  parseFolderId,
  normalizeDriveFile,
  detectSeries,
  assignSources,
  applyChanges,
  escapeQueryValue,
  buildParentsQuery,
  buildSingleParentQuery,
} = require('../../gdrive/gdriveIndexer');

const tmpDirs = [];

function makeTmpDir(prefix = 'm82-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function bytesStreamResponse(status, buf) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => (k.toLowerCase() === 'content-length' ? String(buf.length) : null) },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(buf));
        controller.close();
      },
    }),
    text: async () => '',
  };
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

afterEach(() => {
  while (tmpDirs.length) {
    const dir = tmpDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup */
    }
  }
});

describe('Mission 82 — gdriveApi hardening', () => {
  test('rejects control chars before trimming in IDs, CRLF tokens, and invalid corpora', async () => {
    const fetchImpl = jest.fn();
    const apiBadToken = createDriveApi({
      auth: { getValidToken: async () => 'tok\r\nX-Evil: 1' },
      fetchImpl,
      sleep: async () => {},
    });
    await expect(apiBadToken.listQuery('q')).rejects.toMatchObject({ code: 'GDRIVE_AUTH_FAILED' });

    const api = createDriveApi({
      auth: { getValidToken: async () => 'tok_ok' },
      fetchImpl,
      sleep: async () => {},
    });
    await expect(api.getFile('id1\r\n')).rejects.toMatchObject({ code: 'GDRIVE_INVALID_ID' });
    await expect(api.listFolders('root\n')).rejects.toMatchObject({ code: 'GDRIVE_INVALID_ID' });
    await expect(api.listQuery('q', { corpora: 'allDrives&evil=1' })).rejects.toMatchObject({ code: 'GDRIVE_INVALID_PARAM' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('breaks repeated pagination tokens and enforces maxPages in listAll and listChanges', async () => {
    let loopCount = 0;
    const fetchLoop = jest.fn(async () => {
      loopCount += 1;
      if (loopCount > 20) return jsonResponse(200, { files: [{ id: 'f1' }], nextPageToken: null });
      return jsonResponse(200, { files: [{ id: 'f1' }], nextPageToken: 'SAME' });
    });
    const apiLoop = createDriveApi({
      auth: { getValidToken: async () => 'tok' },
      fetchImpl: fetchLoop,
      sleep: async () => {},
    });
    await expect(apiLoop.listAll('q')).rejects.toMatchObject({ code: 'GDRIVE_PAGINATION_LIMIT' });

    let n = 0;
    const fetchMany = jest.fn(async () => {
      n += 1;
      return jsonResponse(200, {
        changes: [{ fileId: `c${n}` }],
        nextPageToken: n >= 10 ? null : `P${n + 1}`,
      });
    });
    const apiCap = createDriveApi({
      auth: { getValidToken: async () => 'tok' },
      fetchImpl: fetchMany,
      sleep: async () => {},
      maxPages: 2,
    });
    await expect(apiCap.listChanges('P1')).rejects.toMatchObject({ code: 'GDRIVE_PAGINATION_LIMIT' });
  });

  test('downloadToFile rejects control chars, relative paths, and symlink targets without fetching', async () => {
    const dir = makeTmpDir('m82-api-sym-');
    const fetchImpl = jest.fn();
    const api = createDriveApi({
      auth: { getValidToken: async () => 'tok' },
      fetchImpl,
      sleep: async () => {},
    });

    await expect(api.downloadToFile('id1', 'relative/out.cbz')).rejects.toMatchObject({ code: 'GDRIVE_INVALID_PATH' });
    await expect(api.downloadToFile('id1', path.join(dir, 'bad\0.cbz'))).rejects.toMatchObject({ code: 'GDRIVE_INVALID_PATH' });

    const outside = path.join(dir, 'outside.cbz');
    fs.writeFileSync(outside, 'keep');

    const linkDest = path.join(dir, 'link-dest.cbz');
    fs.symlinkSync(outside, linkDest);
    await expect(api.downloadToFile('id1', linkDest)).rejects.toMatchObject({ code: 'GDRIVE_UNSAFE_PATH' });

    const linkPart = path.join(dir, 'b.cbz.part');
    fs.symlinkSync(outside, linkPart);
    await expect(api.downloadToFile('id1', path.join(dir, 'b.cbz'))).rejects.toMatchObject({ code: 'GDRIVE_UNSAFE_PATH' });

    const realSub = path.join(dir, 'real-sub');
    fs.mkdirSync(realSub);
    const linkSub = path.join(dir, 'link-sub');
    fs.symlinkSync(realSub, linkSub);
    await expect(api.downloadToFile('id1', path.join(linkSub, 'c.cbz'))).rejects.toMatchObject({ code: 'GDRIVE_UNSAFE_PATH' });

    expect(fs.readFileSync(outside, 'utf8')).toBe('keep');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('downloadToFile aborts and cleans up when streamed bytes exceed expectedSize or maxDownloadBytes', async () => {
    const dir = makeTmpDir('m82-api-cap-');
    const bigBuf = Buffer.alloc(64, 'a');
    const api = createDriveApi({
      auth: { getValidToken: async () => 'tok' },
      fetchImpl: async () => bytesStreamResponse(200, bigBuf),
      sleep: async () => {},
      maxDownloadBytes: 16,
    });
    const dest = path.join(dir, 'too-big.cbz');
    await expect(api.downloadToFile('id1', dest)).rejects.toMatchObject({ code: 'GDRIVE_DOWNLOAD_TOO_LARGE' });
    expect(fs.existsSync(dest)).toBe(false);
    expect(fs.existsSync(`${dest}.part`)).toBe(false);

    const dest2 = path.join(dir, 'over-expected.cbz');
    const apiExpected = createDriveApi({
      auth: { getValidToken: async () => 'tok' },
      fetchImpl: async () => bytesStreamResponse(200, Buffer.alloc(32, 'b')),
      sleep: async () => {},
    });
    await expect(apiExpected.downloadToFile('id1', dest2, { expectedSize: 8 })).rejects.toMatchObject({
      code: 'GDRIVE_SIZE_MISMATCH',
    });
    expect(fs.existsSync(`${dest2}.part`)).toBe(false);
  });
});

describe('Mission 82 — gdriveSyncService hardening', () => {
  function memStore(initState = emptyState()) {
    let saved = JSON.parse(JSON.stringify(initState));
    return {
      load: () => JSON.parse(JSON.stringify(saved)),
      save: (s) => { saved = JSON.parse(JSON.stringify(s)); },
      peek: () => saved,
    };
  }

  test('sanitizes source labels and enforces maxSources limit', () => {
    const svc = createSyncService({
      api: {},
      store: memStore(),
      maxSources: 2,
      emit: () => {},
    });
    const r1 = svc.addSource({ type: 'root', input: 'ROOTFOLDER01', label: 'A\r\nB'.padEnd(250, 'x') });
    expect(r1.ok).toBe(true);
    expect(r1.source.label).not.toMatch(/[\r\n]/);
    expect(r1.source.label.length).toBeLessThanOrEqual(200);

    const batch = svc.addSources([
      { type: 'root', input: 'ROOTFOLDER02', label: 'S2' },
      { type: 'root', input: 'ROOTFOLDER03', label: 'S3' },
    ]);
    expect(batch.added).toHaveLength(1);
    expect(batch.skipped).toBe(1);
    expect(svc.addSource({ type: 'root', input: 'ROOTFOLDER04' })).toMatchObject({ ok: false, error: 'limit_reached' });
  });

  test('setAccess validates state and key; buildExportPayload and removeSource ignore prototype keys', () => {
    const svc = createSyncService({ api: {}, store: memStore(), emit: () => {} });
    svc.setAccess('S1', 'admin');
    svc.setAccess('__proto__', 'ok');
    svc.setAccess('S1\n', 'ok');
    expect(svc.getState().access.S1).toBeUndefined();
    expect({}.polluted).toBeUndefined();

    expect(() => svc.buildExportPayload({ sourceIds: ['catalog:toString'], name: 'N' })).not.toThrow();
    expect(() => svc.removeSource('root:__proto__')).not.toThrow();
    expect(() => svc.addUpdates(null)).not.toThrow();
    expect(() => svc.addUpdates([null, { bad: true }])).not.toThrow();
  });

  test('importCatalog rejects prototype-polluting item IDs and strips nested unsafe keys', () => {
    const svc = createSyncService({ api: {}, store: memStore(), now: () => 1000, emit: () => {} });
    const badItems = JSON.parse('{"ROOT":{"name":"Root","mimeType":"application/vnd.google-apps.folder","parentId":null},"__proto__":{"name":"Bad","mimeType":"application/vnd.google-apps.folder"}}');
    expect(() => svc.importCatalog({
      manifest: { format: 1, catalogId: 'cat_bad', name: 'Bad Pack', version: 1 },
      index: { items: badItems },
    })).toThrow(/Invalid catalog item/i);

    const nestedPolluted = JSON.parse('{"ROOT":{"name":"Root","mimeType":"application/vnd.google-apps.folder","parentId":null,"__proto__":{"polluted":true},"constructor":{"bad":1}}}');
    const res = svc.importCatalog({
      manifest: { format: 1, catalogId: 'cat_safe', name: 'Safe Pack', version: 1 },
      index: { items: nestedPolluted },
    });
    expect(res.ok).toBe(true);
    const storedRoot = svc.getState().catalogs.cat_safe.items.ROOT;
    expect(Object.prototype.hasOwnProperty.call(storedRoot, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(storedRoot, 'constructor')).toBe(false);
    expect({}.polluted).toBeUndefined();
  });
});

describe('Mission 82 — gdriveMetadataService hardening', () => {
  function setupMeta(customSettings = null) {
    const state = emptyState();
    if (customSettings) state.metadataSettings = customSettings;
    state.drive.items = {
      ROOT: { name: 'Root', mimeType: FOLDER_MIME, parentId: null, size: 0 },
      S1: { name: 'Series One', mimeType: FOLDER_MIME, parentId: 'ROOT', size: 0 },
      v1: { name: '01.cbz', mimeType: 'application/zip', parentId: 'S1', size: 10 },
    };
    state.sources = [{ id: 'root:ROOT', type: 'root', rootFolderId: 'ROOT', label: 'Root', scannedAt: 1 }];
    const store = {
      load: () => state,
      save: () => {},
    };
    const sync = createSyncService({ api: {}, store, now: () => 1000, emit: () => {} });
    const meta = createMetadataService({ sync, now: () => 2000, emit: () => {} });
    return { meta, state };
  }

  test('saveSettings rejects unsafe sheetUrl schemes/hosts/control chars; getSettings sanitizes tainted stored URL', () => {
    const { meta } = setupMeta({ sheetUrl: 'file:///etc/passwd', useSheet: true, useOnline: false });
    expect(meta.getSettings().sheetUrl).toBe(DEFAULT_SHEET_URL);

    expect(() => meta.saveSettings({ sheetUrl: 'javascript:alert(1)' })).toThrow();
    expect(() => meta.saveSettings({ sheetUrl: 'file:///etc/passwd' })).toThrow();
    expect(() => meta.saveSettings({ sheetUrl: 'http://127.0.0.1/spreadsheets/d/123456789012' })).toThrow();
    expect(() => meta.saveSettings({ sheetUrl: 'https://evil.example/spreadsheets/d/123456789012' })).toThrow();
    expect(() => meta.saveSettings({ sheetUrl: 'https://docs.google.com/spreadsheets/d/1tD42IQu_DUp2BMWJ6-S-uHIVBpFSbmM4xS0cV2sJ0SM/edit\r\n' })).toThrow();

    const valid = 'https://docs.google.com/spreadsheets/d/1tD42IQu_DUp2BMWJ6-S-uHIVBpFSbmM4xS0cV2sJ0SM/edit?gid=0';
    expect(meta.saveSettings({ sheetUrl: valid }).sheetUrl).toBe(valid);
  });

  test('rejects control-char or oversized seriesId and strips prototype keys from manual patch', async () => {
    const { meta, state } = setupMeta();
    expect(meta.setManualMetadata('S1\r\n', { title: 'X' })).toEqual({ ok: false, error: 'invalid seriesId' });
    expect(meta.deleteMetadata('a'.repeat(513))).toEqual({ ok: false, error: 'invalid seriesId' });
    await expect(meta.fetchSingle('S1\0')).resolves.toEqual({ ok: false, error: 'invalid seriesId' });

    const patch = JSON.parse('{"title":"Good","__proto__":{"polluted":true},"constructor":{"bad":1}}');
    const res = meta.setManualMetadata('S1', patch);
    expect(res.ok).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(state.metadata.S1, '__proto__')).toBe(false);
    expect({}.polluted).toBeUndefined();
  });

  test('fetchBatch handles seriesIds with prototype collision names safely', async () => {
    const { meta, state } = setupMeta();
    state.drive.items.toString = { name: 'Edge Case', mimeType: FOLDER_MIME, parentId: 'ROOT', size: 0 };
    state.drive.items.v2 = { name: '01.cbz', mimeType: 'application/zip', parentId: 'toString', size: 10 };

    const res = await meta.fetchBatch({
      seriesIds: ['toString', '__proto__', 'S1\n'],
      useSheet: false,
      useOnline: false,
    });
    expect(res.ok).toBe(true);
    expect(res.total).toBe(0);
  });
});

describe('Mission 82 — gdriveScanner hardening', () => {
  test('bfsScan sanitizes checkpoint unsafe keys and clamps negative level against MAX_BFS_DEPTH bypass', async () => {
    const api = {
      listAll: jest.fn(async () => []),
    };
    const items = {};
    await bfsScan(api, ['ROOT1'], {
      checkpoint: {
        frontier: ['__proto__', 'constructor', 'VALID\r\n', 'VALID_NODE'],
        visited: ['__proto__', 'VALID_NODE'],
        next: ['toString'],
        level: -100,
      },
      items,
    });
    expect(api.listAll).toHaveBeenCalledTimes(1);
    expect(api.listAll.mock.calls[0][0]).toContain("'VALID_NODE' in parents");
  });

  test('bfsScan and flatScanMyDrive enforce maxItems cap', async () => {
    const fakeFiles = [];
    for (let i = 0; i < 10; i += 1) {
      fakeFiles.push({
        id: `file_${i}`,
        name: `v${i}.cbz`,
        mimeType: 'application/zip',
        parents: ['ROOT1'],
        ownedByMe: true,
      });
    }
    const api = {
      listAll: jest.fn(async (_q, opts = {}) => {
        if (opts.onPage) opts.onPage(fakeFiles);
        return fakeFiles;
      }),
    };
    const bfsItems = await bfsScan(api, ['ROOT1'], { maxItems: 3 });
    expect(Object.keys(bfsItems)).toHaveLength(3);

    const flatItems = await flatScanMyDrive(api, { maxItems: 4 });
    expect(Object.keys(flatItems)).toHaveLength(4);
  });

  test('deltaScan ignores unsafe folder IDs and clamps batchSize', async () => {
    const queries = [];
    const api = {
      listAll: jest.fn(async (q) => {
        queries.push(q);
        return [];
      }),
    };
    await deltaScan(api, ['__proto__', 'BAD\nID', 'FOLDER1'], null, { batchSize: -5 });
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("'FOLDER1' in parents");
  });
});

describe('Mission 82 — gdriveIndexer hardening', () => {
  test('parseFolderId rejects control chars, oversized strings, and non-Google domains', () => {
    expect(parseFolderId('1AbCdEfGhIjK\r\n')).toBeNull();
    expect(parseFolderId('a'.repeat(2049))).toBeNull();
    expect(parseFolderId('https://evil.example/drive/folders/1AbCdEfGhIjK')).toBeNull();
    expect(parseFolderId('javascript://drive.google.com/?id=1AbCdEfGhIjK')).toBeNull();
    expect(parseFolderId('https://drive.google.com/drive/folders/1AbCdEfGhIjK?usp=sharing')).toBe('1AbCdEfGhIjK');
  });

  test('escapeQueryValue strips control chars; query builders reject empty parent inputs', () => {
    expect(escapeQueryValue("a\r\n'b\\c\0")).toBe("a\\'b\\\\c");
    expect(() => buildParentsQuery([])).toThrow();
    expect(() => buildSingleParentQuery('')).toThrow();
    expect(() => buildSingleParentQuery('\r\n')).toThrow();
  });

  test('detectSeries, applyChanges, and normalizeDriveFile ignore prototype pollution keys and invalid primitives', () => {
    const items = JSON.parse(
      '{"__proto__":{"name":"Evil","mimeType":"application/vnd.google-apps.folder"},"R":{"name":"Lib","mimeType":"application/vnd.google-apps.folder","parentId":null},"S":{"name":"Manga","mimeType":"application/vnd.google-apps.folder","parentId":"R"},"f1":{"name":"01.cbz","mimeType":"application/zip","parentId":"S"},"badParent":{"name":"bad.cbz","mimeType":"application/zip","parentId":"toString"}}'
    );
    const series = detectSeries(items);
    expect(series.map((s) => s.id)).toEqual(['S']);
    expect(assignSources(series, items, [{ id: 'src', type: 'root', rootFolderId: 'R' }])).toHaveLength(1);

    const changed = applyChanges(items, [
      { fileId: '__proto__', removed: false, file: { id: '__proto__', name: 'x.cbz', mimeType: 'application/zip' } },
      { fileId: 'toString', removed: false, file: { id: 'toString', name: 'x.cbz', mimeType: 'application/zip' } },
    ]);
    expect(Object.prototype.hasOwnProperty.call(changed, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(changed, 'toString')).toBe(false);

    const norm = normalizeDriveFile({
      name: 'v1.cbz',
      mimeType: 'application/zip\r\nX: 1',
      parents: ['__proto__'],
      size: -10,
      md5Checksum: 'abc\n',
    });
    expect(norm.parentId).toBeNull();
    expect(norm.size).toBe(0);
    expect(norm.mimeType).not.toMatch(/[\r\n]/);
    expect(norm.md5).toBe('abc');
    expect(normalizeDriveFile(null)).toMatchObject({ name: '', size: 0, parentId: null });
  });
});
