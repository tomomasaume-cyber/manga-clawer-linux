/**
 * Pools worker_threads workers for DRM image transforms so the main process event loop stays free.
 */

'use strict';

const path = require('path');
const { Worker } = require('worker_threads');
const os = require('os');

const WORKER_SCRIPT = path.join(__dirname, '..', 'reader', 'workers', 'drmHeavyWorker.js');
/** Keep modest: each worker pulls full images into RAM. */
const POOL_SIZE = Math.min(
  Math.max((os.cpus && os.cpus().length) || 4, 2),
  6
);

let workersInitialized = false;
/** @type {Array<Worker|null>} */
let workers = [];

let rr = 0;
let taskSeq = 1;
const TASK_TIMEOUT_MS = 60_000;
/** @type {Map<number, {resolve: (b: Buffer) => void, reject: (e: Error) => void, workerIndex: number, timer: NodeJS.Timeout}>} */
const pending = new Map();

function rejectWorkerTasks(workerIndex, err) {
  for (const [id, entry] of pending.entries()) {
    if (entry.workerIndex !== workerIndex) continue;
    pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    entry.reject(err);
  }
}

function onWorkerMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const entry = pending.get(msg.id);
  if (!entry) return;
  pending.delete(msg.id);
  if (entry.timer) clearTimeout(entry.timer);
  if (msg.ok) {
    entry.resolve(Buffer.from(msg.jpeg));
  } else {
    entry.reject(new Error(msg.error || 'DRM worker failure'));
  }
}

function spawnWorker(index) {
  const w = new Worker(WORKER_SCRIPT);
  w.on('message', onWorkerMessage);
  w.on('error', (err) => {
    // eslint-disable-next-line no-console
    console.error(`[drmHeavyWorkerPool] worker ${index} error`, err);
    if (workers[index] === w) workers[index] = null;
    rejectWorkerTasks(index, err instanceof Error ? err : new Error(String(err)));
  });
  w.on('exit', (code) => {
    if (workers[index] === w) workers[index] = null;
    rejectWorkerTasks(index, new Error(`DRM worker ${index} exited with code ${code}`));
  });
  return w;
}

function ensureWorkers() {
  if (workersInitialized) return;
  workersInitialized = true;
  workers = Array.from({ length: POOL_SIZE }, (_, i) => spawnWorker(i));
}

function pickWorker() {
  ensureWorkers();
  const idx = rr++ % POOL_SIZE;
  if (!workers[idx]) {
    workers[idx] = spawnWorker(idx);
  }
  return { worker: workers[idx], workerIndex: idx };
}

/**
 * @param {number} id
 * @param {Worker} worker
 * @param {number} workerIndex
 * @param {Record<string, unknown>} payload cloned to worker — include id
 */
function postTask(id, worker, workerIndex, payload) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!pending.has(id)) return;
      pending.delete(id);
      reject(new Error(`DRM worker task ${id} timed out after ${TASK_TIMEOUT_MS}ms`));
    }, TASK_TIMEOUT_MS);
    timer.unref?.();

    pending.set(id, { resolve, reject, workerIndex, timer });
    try {
      worker.postMessage({ id, ...payload });
    } catch (err) {
      if (pending.delete(id)) {
        clearTimeout(timer);
      }
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function isBinaryInput(buf) {
  return Buffer.isBuffer(buf) || buf instanceof Uint8Array;
}

/**
 * XOR-strip DRM (Cuu Truyện / Minotruyen). `drmPlain` is already decrypted.
 * @param {Buffer} imageBuffer
 * @param {string} drmPlain
 * @returns {Promise<Buffer>}
 */
function runStripDescramble(imageBuffer, drmPlain) {
  if (!isBinaryInput(imageBuffer)) {
    return Promise.reject(new TypeError('Expected Buffer or Uint8Array for imageBuffer'));
  }
  ensureWorkers();
  const id = taskSeq++;
  const { worker, workerIndex } = pickWorker();
  return postTask(id, worker, workerIndex, {
    kind: 'strip',
    image: imageBuffer,
    drmPlain,
  });
}

/**
 * ComicDays grid scramble.
 * @param {Buffer} scrambledBuf
 * @returns {Promise<Buffer>}
 */
function runComicDaysGrid(scrambledBuf) {
  if (!isBinaryInput(scrambledBuf)) {
    return Promise.reject(new TypeError('Expected Buffer or Uint8Array for scrambledBuf'));
  }
  ensureWorkers();
  const id = taskSeq++;
  const { worker, workerIndex } = pickWorker();
  return postTask(id, worker, workerIndex, {
    kind: 'comicDaysGrid',
    image: scrambledBuf,
  });
}

function shutdown() {
  for (const [id, entry] of pending.entries()) {
    pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    entry.reject(new Error('DRM worker pool shutdown'));
  }
  for (const w of workers) {
    if (w && typeof w.terminate === 'function') {
      try {
        w.terminate();
      } catch {}
    }
  }
  workers = [];
  workersInitialized = false;
  rr = 0;
}

module.exports = {
  WORKER_SCRIPT,
  POOL_SIZE,
  ensureWorkers,
  runStripDescramble,
  runComicDaysGrid,
  shutdown,
};
