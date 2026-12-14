const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDriveApi } = require('../../gdrive/gdriveApi');

const auth = { getValidToken: async () => 'tok' };
const noSleep = async () => {};

function jsonResponse(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => headers[k.toLowerCase()] || null },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function bytesResponse(status, buf) {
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

test('listAll follows nextPageToken and sends auth header', async () => {
  const calls = [];
  const fetchImpl = jest.fn(async (url, opts) => {
    calls.push({ url, opts });
    if (!url.includes('pageToken=')) return jsonResponse(200, { files: [{ id: 'a' }], nextPageToken: 'P2' });
    return jsonResponse(200, { files: [{ id: 'b' }] });
  });
  const api = createDriveApi({ auth, fetchImpl, sleep: noSleep });
  const pages = [];
  const files = await api.listAll("name contains '.cbz'", { onPage: (p) => pages.push(p.length) });
  expect(files.map((f) => f.id)).toEqual(['a', 'b']);
  expect(pages).toEqual([1, 1]);
  expect(calls[0].opts.headers.Authorization).toBe('Bearer tok');
  expect(calls[0].url).toContain('supportsAllDrives=true');
});

test('retries 429 then succeeds', async () => {
  let n = 0;
  const fetchImpl = jest.fn(async () => {
    n += 1;
    return n === 1 ? jsonResponse(429, { error: { code: 429 } }) : jsonResponse(200, { files: [] });
  });
  const sleep = jest.fn(noSleep);
  const api = createDriveApi({ auth, fetchImpl, sleep });
  await api.listQuery('x');
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  expect(sleep).toHaveBeenCalledTimes(1);
});

test('retries 403 rateLimitExceeded', async () => {
  let n = 0;
  const fetchImpl = jest.fn(async () => {
    n += 1;
    return n === 1
      ? jsonResponse(403, { error: { code: 403, errors: [{ reason: 'userRateLimitExceeded' }] } })
      : jsonResponse(200, { files: [] });
  });
  const api = createDriveApi({ auth, fetchImpl, sleep: noSleep });
  await api.listQuery('x');
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});

test('getFileAccess maps 404/403 to denied', async () => {
  const fetchImpl = jest.fn(async () => jsonResponse(404, { error: { code: 404, message: 'nf' } }));
  const api = createDriveApi({ auth, fetchImpl, sleep: noSleep });
  await expect(api.getFileAccess('x')).resolves.toBe('denied');
  const ok = createDriveApi({ auth, fetchImpl: async () => jsonResponse(200, { id: 'x' }), sleep: noSleep });
  await expect(ok.getFileAccess('x')).resolves.toBe('ok');
});

test('listChanges loops pages and returns newStartPageToken', async () => {
  const fetchImpl = jest.fn(async (url) => {
    if (url.includes('pageToken=T1')) return jsonResponse(200, { changes: [{ fileId: 'a' }], nextPageToken: 'T2' });
    return jsonResponse(200, { changes: [{ fileId: 'b', removed: true }], newStartPageToken: 'T3' });
  });
  const api = createDriveApi({ auth, fetchImpl, sleep: noSleep });
  const res = await api.listChanges('T1');
  expect(res.changes.map((c) => c.fileId)).toEqual(['a', 'b']);
  expect(res.newStartPageToken).toBe('T3');
});

test('listChanges with invalid token throws GDRIVE_INVALID_TOKEN', async () => {
  const fetchImpl = jest.fn(async () => jsonResponse(400, { error: { code: 400, message: 'Invalid Value' } }));
  const api = createDriveApi({ auth, fetchImpl, sleep: noSleep });
  await expect(api.listChanges('bad')).rejects.toMatchObject({ code: 'GDRIVE_INVALID_TOKEN' });
});

describe('downloadToFile', () => {
  const content = Buffer.from('hello cbz content');
  const md5 = crypto.createHash('md5').update(content).digest('hex');
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gddl-'));
  });

  test('writes file atomically and verifies md5', async () => {
    const fetchImpl = jest.fn(async () => bytesResponse(200, content));
    const api = createDriveApi({ auth, fetchImpl, sleep: noSleep });
    const dest = path.join(dir, 'a.cbz');
    const progress = [];
    await api.downloadToFile('id1', dest, { expectedSize: content.length, expectedMd5: md5, onProgress: (p) => progress.push(p) });
    expect(fs.readFileSync(dest)).toEqual(content);
    expect(fs.existsSync(`${dest}.part`)).toBe(false);
    expect(progress[progress.length - 1]).toBe(1);
  });

  test('md5 mismatch throws and leaves no final file', async () => {
    const fetchImpl = jest.fn(async () => bytesResponse(200, content));
    const api = createDriveApi({ auth, fetchImpl, sleep: noSleep });
    const dest = path.join(dir, 'b.cbz');
    await expect(api.downloadToFile('id1', dest, { expectedMd5: 'deadbeef' })).rejects.toThrow(/md5/i);
    expect(fs.existsSync(dest)).toBe(false);
  });

  test('resumes with Range header when .part exists', async () => {
    const dest = path.join(dir, 'c.cbz');
    fs.writeFileSync(`${dest}.part`, content.subarray(0, 5));
    const fetchImpl = jest.fn(async (_url, opts) => {
      expect(opts.headers.Range).toBe('bytes=5-');
      return bytesResponse(206, content.subarray(5));
    });
    const api = createDriveApi({ auth, fetchImpl, sleep: noSleep });
    await api.downloadToFile('id1', dest, { expectedSize: content.length, expectedMd5: md5 });
    expect(fs.readFileSync(dest)).toEqual(content);
  });

  test('403 maps to GDRIVE_DENIED', async () => {
    const fetchImpl = jest.fn(async () => jsonResponse(403, { error: { code: 403, errors: [{ reason: 'forbidden' }] } }));
    const api = createDriveApi({ auth, fetchImpl, sleep: noSleep });
    await expect(api.downloadToFile('id1', path.join(dir, 'd.cbz'))).rejects.toMatchObject({ code: 'GDRIVE_DENIED' });
  });
});

describe('review fixes — api', () => {
  test('I7: incompleteSearch triggers a corpora=user retry merged by id', async () => {
    const fetchImpl = jest.fn(async (url) => {
      if (url.includes('corpora=allDrives')) return jsonResponse(200, { files: [{ id: 'a' }], incompleteSearch: true });
      return jsonResponse(200, { files: [{ id: 'a' }, { id: 'b' }] });
    });
    const api = createDriveApi({ auth, fetchImpl, sleep: noSleep });
    const files = await api.listAll('q');
    expect(files.map((f) => f.id).sort()).toEqual(['a', 'b']);
  });

  test('I6: network errors are retried', async () => {
    let n = 0;
    const fetchImpl = jest.fn(async () => {
      n += 1;
      if (n === 1) throw new TypeError('fetch failed');
      return jsonResponse(200, { files: [] });
    });
    const api = createDriveApi({ auth, fetchImpl, sleep: noSleep });
    await api.listQuery('x');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  test('I6: stale .part from another version is discarded', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gddl2-'));
    const content = Buffer.from('new version content');
    const md5 = crypto.createHash('md5').update(content).digest('hex');
    const dest = path.join(dir, 'x.cbz');
    fs.writeFileSync(`${dest}.part`, Buffer.from('old'));
    fs.writeFileSync(`${dest}.part.meta`, JSON.stringify({ md5: 'oldmd5', size: 99 }));
    const fetchImpl = jest.fn(async (_url, opts) => {
      expect(opts.headers.Range).toBeUndefined();
      return bytesResponse(200, content);
    });
    const api = createDriveApi({ auth, fetchImpl, sleep: noSleep });
    await api.downloadToFile('id', dest, { expectedSize: content.length, expectedMd5: md5 });
    expect(fs.readFileSync(dest)).toEqual(content);
    expect(fs.existsSync(`${dest}.part.meta`)).toBe(false);
  });

  test('I6: 416 on resume restarts from scratch', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gddl3-'));
    const content = Buffer.from('abc');
    const dest = path.join(dir, 'y.jpg');
    fs.writeFileSync(`${dest}.part`, Buffer.from('abcdef'));
    const fetchImpl = jest.fn(async (_url, opts) => (opts.headers.Range ? jsonResponse(416, {}) : bytesResponse(200, content)));
    const api = createDriveApi({ auth, fetchImpl, sleep: noSleep });
    await api.downloadToFile('id', dest);
    expect(fs.readFileSync(dest)).toEqual(content);
  });
});

describe('insufficient authentication scopes', () => {
  test.each([
    [
      'insufficientPermissions reason',
      { error: { code: 403, message: 'Insufficient Permission', errors: [{ reason: 'insufficientPermissions' }] } },
    ],
    [
      'ACCESS_TOKEN_SCOPE_INSUFFICIENT detail',
      { error: { code: 403, message: 'Forbidden', details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }] } },
    ],
    [
      'insufficient authentication scopes message',
      { error: { code: 403, message: 'Request had insufficient authentication scopes.' } },
    ],
  ])('maps 403 (%s) to GDRIVE_INSUFFICIENT_SCOPE, disconnects auth, and does not retry', async (_label, body) => {
    const disconnect = jest.fn();
    const fetchImpl = jest.fn(async () => jsonResponse(403, body));
    const api = createDriveApi({ auth: { getValidToken: async () => 'tok', disconnect }, fetchImpl, sleep: noSleep });
    await expect(api.listQuery('q')).rejects.toMatchObject({ code: 'GDRIVE_INSUFFICIENT_SCOPE', status: 403 });
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('getFileAccess rethrows GDRIVE_INSUFFICIENT_SCOPE instead of returning denied', async () => {
    const disconnect = jest.fn();
    const fetchImpl = jest.fn(async () =>
      jsonResponse(403, { error: { code: 403, message: 'Request had insufficient authentication scopes.', errors: [{ reason: 'insufficientPermissions' }] } })
    );
    const api = createDriveApi({ auth: { getValidToken: async () => 'tok', disconnect }, fetchImpl, sleep: noSleep });
    await expect(api.getFileAccess('file1')).rejects.toMatchObject({ code: 'GDRIVE_INSUFFICIENT_SCOPE' });
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  test('regular 403 forbidden still maps to GDRIVE_DENIED without disconnecting', async () => {
    const disconnect = jest.fn();
    const fetchImpl = jest.fn(async () => jsonResponse(403, { error: { code: 403, message: 'Forbidden', errors: [{ reason: 'forbidden' }] } }));
    const api = createDriveApi({ auth: { getValidToken: async () => 'tok', disconnect }, fetchImpl, sleep: noSleep });
    await expect(api.listQuery('q')).rejects.toMatchObject({ code: 'GDRIVE_DENIED', status: 403 });
    expect(disconnect).not.toHaveBeenCalled();
  });
});

describe('listFolders', () => {
  const FOLDER_MIME = 'application/vnd.google-apps.folder';
  const SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';

  test('lists sharedWithMe folders + folder shortcuts, unwraps, dedupes, and sorts naturally', async () => {
    const urls = [];
    const fetchImpl = jest.fn(async (url) => {
      urls.push(decodeURIComponent(url));
      return jsonResponse(200, {
        files: [
          { id: '1FoldB000002', name: 'Manga 10', mimeType: FOLDER_MIME, modifiedTime: '2026-01-02T00:00:00Z', sharedWithMeTime: '2026-01-01T00:00:00Z' },
          { id: 'shortFolder1', name: 'Manga 2', mimeType: SHORTCUT_MIME, shortcutDetails: { targetId: '1FoldA000001', targetMimeType: FOLDER_MIME } },
          { id: 'shortDupB001', name: 'Dup B Shortcut', mimeType: SHORTCUT_MIME, shortcutDetails: { targetId: '1FoldB000002', targetMimeType: FOLDER_MIME } },
          { id: 'shortFile001', name: 'File Shortcut', mimeType: SHORTCUT_MIME, shortcutDetails: { targetId: '1File0000001', targetMimeType: 'application/zip' } },
        ],
      });
    });
    const api = createDriveApi({ auth, fetchImpl, sleep: noSleep });
    const folders = await api.listFolders('sharedWithMe');
    expect(urls[0]).toContain('sharedWithMe = true and trashed = false');
    expect(folders.map((f) => [f.id, f.name])).toEqual([
      ['1FoldA000001', 'Manga 2'],
      ['1FoldB000002', 'Manga 10'],
    ]);
  });

  test('lists root and explicit folderId children', async () => {
    const urls = [];
    const fetchImpl = jest.fn(async (url) => {
      urls.push(decodeURIComponent(url));
      return jsonResponse(200, { files: [] });
    });
    const api = createDriveApi({ auth, fetchImpl, sleep: noSleep });
    await api.listFolders('root');
    await api.listFolders('1AbCdEfGhIjK');
    expect(urls[0]).toContain("'root' in parents and trashed = false");
    expect(urls[1]).toContain("'1AbCdEfGhIjK' in parents and trashed = false");
  });

  test('rejects invalid folderId with GDRIVE_INVALID_ID without calling fetch', async () => {
    const fetchImpl = jest.fn();
    const api = createDriveApi({ auth, fetchImpl, sleep: noSleep });
    await expect(api.listFolders("bad'id")).rejects.toMatchObject({ code: 'GDRIVE_INVALID_ID' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('downloadToFile 403 error classification', () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gd403-'));
  });

  test.each([
    [
      'downloadQuotaExceeded reason',
      { error: { code: 403, message: 'The download quota for this file has been exceeded.', errors: [{ reason: 'downloadQuotaExceeded' }] } },
      'GDRIVE_QUOTA_EXCEEDED',
    ],
    [
      'quotaExceeded reason',
      { error: { code: 403, message: 'Quota exceeded.', errors: [{ reason: 'quotaExceeded' }] } },
      'GDRIVE_QUOTA_EXCEEDED',
    ],
    [
      'cannotDownloadFile reason',
      { error: { code: 403, message: 'Only the owner and editors can download this file.', errors: [{ reason: 'cannotDownloadFile' }] } },
      'GDRIVE_DOWNLOAD_DISABLED',
    ],
    [
      'copyRequiresWriterPermission reason',
      { error: { code: 403, message: 'Forbidden', errors: [{ reason: 'copyRequiresWriterPermission' }] } },
      'GDRIVE_DOWNLOAD_DISABLED',
    ],
    [
      'cannotDownloadAbusiveFile reason',
      { error: { code: 403, message: 'This file has been identified as malware or spam.', errors: [{ reason: 'cannotDownloadAbusiveFile' }] } },
      'GDRIVE_ABUSE_FLAGGED',
    ],
    [
      'forbidden reason',
      { error: { code: 403, message: 'Forbidden', errors: [{ reason: 'forbidden' }] } },
      'GDRIVE_DENIED',
    ],
  ])('maps 403 (%s) to %s without retrying or disconnecting auth', async (_label, body, expectedCode) => {
    const disconnect = jest.fn();
    const fetchImpl = jest.fn(async () => jsonResponse(403, body));
    const api = createDriveApi({ auth: { getValidToken: async () => 'tok', disconnect }, fetchImpl, sleep: noSleep });
    await expect(api.downloadToFile('id1', path.join(dir, 'vol.pdf'))).rejects.toMatchObject({ code: expectedCode, status: 403 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(disconnect).not.toHaveBeenCalled();
  });

  test('maps 403 raw HTML Quota exceeded response to GDRIVE_QUOTA_EXCEEDED', async () => {
    const fetchImpl = jest.fn(async () => ({
      ok: false,
      status: 403,
      headers: { get: () => 'text/html' },
      text: async () => '<html><head><title>Google Drive - Quota exceeded</title></head></html>',
      json: async () => { throw new Error('not json'); },
    }));
    const api = createDriveApi({ auth, fetchImpl, sleep: noSleep });
    await expect(api.downloadToFile('id1', path.join(dir, 'vol.pdf'))).rejects.toMatchObject({ code: 'GDRIVE_QUOTA_EXCEEDED', status: 403 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
