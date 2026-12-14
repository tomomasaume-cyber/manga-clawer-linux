const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDownloadQueue, safeFileName } = require('../../gdrive/gdriveDownloadQueue');

const mkdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gddq-'));

function deferredDownload() {
  const pending = [];
  const fn = jest.fn((fileId, dest, { signal } = {}) => new Promise((resolve, reject) => {
    const entry = {
      fileId,
      resolve: () => { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, 'x'); resolve(dest); },
      reject,
    };
    if (signal) signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); });
    pending.push(entry);
  }));
  fn.pending = pending;
  return fn;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

test('safeFileName strips forbidden characters', () => {
  expect(safeFileName('a/b:c*?"<>|.cbz')).toBe('a_b_c______.cbz');
  expect(safeFileName('  ..  ')).toBe('_');
});

test('respects concurrency and completes jobs', async () => {
  const dir = mkdir();
  const download = deferredDownload();
  const events = [];
  const q = createDownloadQueue({ download, concurrency: 2, emit: (_c, p) => events.push(p) });
  q.enqueue([1, 2, 3].map((i) => ({ fileId: `f${i}`, name: `${i}.cbz`, size: 1, destPath: path.join(dir, `${i}.cbz`) })));
  await flush();
  expect(download).toHaveBeenCalledTimes(2);
  download.pending[0].resolve();
  await flush();
  await flush();
  expect(download).toHaveBeenCalledTimes(3);
  download.pending[1].resolve();
  download.pending[2].resolve();
  await flush();
  await flush();
  expect(q.list().map((j) => j.status)).toEqual(['done', 'done', 'done']);
  expect(events.some((e) => e.status === 'done')).toBe(true);
});

test('skips files already present with the same size', async () => {
  const dir = mkdir();
  fs.writeFileSync(path.join(dir, 'a.cbz'), 'x');
  const download = deferredDownload();
  const q = createDownloadQueue({ download, concurrency: 2, emit: () => {} });
  q.enqueue([{ fileId: 'a', name: 'a.cbz', size: 1, destPath: path.join(dir, 'a.cbz') }]);
  await flush();
  expect(download).not.toHaveBeenCalled();
  expect(q.list()[0].status).toBe('skipped');
});

test('cancel aborts running and queued jobs', async () => {
  const dir = mkdir();
  const download = deferredDownload();
  const q = createDownloadQueue({ download, concurrency: 1, emit: () => {} });
  q.enqueue([1, 2].map((i) => ({ fileId: `f${i}`, name: `${i}.cbz`, size: 1, destPath: path.join(dir, `${i}.cbz`) })));
  await flush();
  q.cancel('all');
  await flush();
  await flush();
  expect(q.list().map((j) => j.status)).toEqual(['cancelled', 'cancelled']);
  expect(download).toHaveBeenCalledTimes(1);
});

test('denied errors are reported as denied', async () => {
  const dir = mkdir();
  const download = jest.fn(async () => { const e = new Error('no'); e.code = 'GDRIVE_DENIED'; throw e; });
  const onDenied = jest.fn();
  const q = createDownloadQueue({ download, concurrency: 1, emit: () => {}, onDenied });
  q.enqueue([{ fileId: 'a', seriesId: 'S', name: 'a.cbz', size: 1, destPath: path.join(dir, 'a.cbz') }]);
  await flush();
  await flush();
  expect(q.list()[0].status).toBe('denied');
  expect(q.list()[0].errorCode).toBe('GDRIVE_DENIED');
  expect(onDenied).toHaveBeenCalledWith('S');
});

test.each(['GDRIVE_QUOTA_EXCEEDED', 'GDRIVE_DOWNLOAD_DISABLED', 'GDRIVE_ABUSE_FLAGGED'])(
  '%s errors are reported as error with errorCode without calling onDenied',
  async (code) => {
    const dir = mkdir();
    const download = jest.fn(async () => { const e = new Error('blocked'); e.code = code; throw e; });
    const onDenied = jest.fn();
    const q = createDownloadQueue({ download, concurrency: 1, emit: () => {}, onDenied });
    q.enqueue([{ fileId: 'a', seriesId: 'S', name: 'a.cbz', size: 1, destPath: path.join(dir, 'a.cbz') }]);
    await flush();
    await flush();
    expect(q.list()[0].status).toBe('error');
    expect(q.list()[0].errorCode).toBe(code);
    expect(onDenied).not.toHaveBeenCalled();
  },
);

test('does not enqueue duplicates of active jobs', async () => {
  const dir = mkdir();
  const download = deferredDownload();
  const q = createDownloadQueue({ download, concurrency: 1, emit: () => {} });
  const job = { fileId: 'a', name: 'a.cbz', size: 1, destPath: path.join(dir, 'a.cbz') };
  q.enqueue([job]);
  q.enqueue([job]);
  expect(q.list()).toHaveLength(1);
});

test('safeFileName handles reserved names, trailing dots and long names', () => {
  expect(safeFileName('CON.cbz')).toBe('_CON.cbz');
  expect(safeFileName('Vol 1. ')).toBe('Vol 1');
  const long = `${'あ'.repeat(120)}.cbz`;
  const out = safeFileName(long);
  expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(200);
  expect(out.endsWith('.cbz')).toBe(true);
});
