'use strict';

/**
 * Download queue for saving .cbz volumes into the user's Save To folder.
 */

const fs = require('fs');
const path = require('path');

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CONTROL_CHAR_GLOBAL_RE = /[\x00-\x1f\x7f]/g;
const SAFE_FILE_ID_RE = /^[A-Za-z0-9._-]+$/;
const MD5_RE = /^[a-fA-F0-9]{32}$/;
const MAX_FILE_ID_LENGTH = 256;
const MAX_QUEUE_JOBS = 10000;

function safeFileName(name) {
  let cleaned = String(name || '')
    .replace(/[\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/[<>:"/\\|?*\x00-\x1F\x7F]/g, '_')
    .trim()
    .replace(/^\.+$/, '')
    .replace(/[. ]+$/, '');
  if (WINDOWS_RESERVED.test(cleaned)) cleaned = `_${cleaned}`;
  if (Buffer.byteLength(cleaned, 'utf8') > 200) {
    const ext = (cleaned.match(/\.[A-Za-z0-9]{1,8}$/) || [''])[0];
    let stem = cleaned.slice(0, cleaned.length - ext.length);
    while (Buffer.byteLength(stem + ext, 'utf8') > 200) stem = stem.slice(0, -1);
    cleaned = stem + ext;
  }
  return cleaned || '_';
}

function isSymlinkOnDisk(fsImpl, p) {
  if (!fsImpl || typeof fsImpl.lstatSync !== 'function') return false;
  try {
    return fsImpl.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

let jobCounter = 0;

function createDownloadQueue(opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const {
    download,
    concurrency = 2,
    maxJobs = MAX_QUEUE_JOBS,
    emit = () => {},
    onDenied = () => {},
    fsImpl = fs,
  } = safeOpts;
  const rawConc = Number(concurrency);
  const safeConcurrency = Number.isFinite(rawConc) ? Math.min(10, Math.max(1, Math.floor(rawConc))) : 2;
  const rawMaxJobs = Number(maxJobs);
  const safeMaxJobs = Number.isFinite(rawMaxJobs)
    ? Math.min(MAX_QUEUE_JOBS, Math.max(1, Math.floor(rawMaxJobs)))
    : MAX_QUEUE_JOBS;
  const jobs = [];
  let active = 0;
  let paused = false;

  const publicJob = (j) => ({
    jobId: j.jobId,
    fileId: j.fileId,
    seriesId: j.seriesId || null,
    name: j.name,
    destPath: j.destPath,
    status: j.status,
    progress: j.progress,
    error: j.error || null,
    errorCode: j.errorCode || null,
  });

  function update(job, patch) {
    Object.assign(job, patch);
    emit('gdrive:downloadProgress', publicJob(job));
  }

  function pump() {
    while (!paused && active < safeConcurrency) {
      const job = jobs.find((j) => j.status === 'queued');
      if (!job) return;
      run(job);
    }
  }

  async function run(job) {
    active += 1;
    const controller = new AbortController();
    job.controller = controller;
    update(job, { status: 'running', progress: 0 });
    try {
      if (isSymlinkOnDisk(fsImpl, job.destPath) || isSymlinkOnDisk(fsImpl, path.dirname(job.destPath))) {
        const unsafeErr = new Error('Refusing to download into symlinked path');
        unsafeErr.code = 'GDRIVE_UNSAFE_PATH';
        throw unsafeErr;
      }
      await download(job.fileId, job.destPath, {
        expectedSize: job.size,
        expectedMd5: job.md5,
        signal: controller.signal,
        onProgress: (p) => {
          if (job.status !== 'running') return;
          update(job, { progress: p });
        },
      });
      if (job.status === 'cancelled' || controller.signal.aborted) {
        update(job, { status: 'cancelled' });
      } else {
        update(job, { status: 'done', progress: 1 });
      }
    } catch (e) {
      if (job.status === 'cancelled' || (e && e.name === 'AbortError')) {
        update(job, { status: 'cancelled' });
      } else if (e && e.code === 'GDRIVE_DENIED') {
        update(job, { status: 'denied', error: e.message, errorCode: e.code });
        if (job.seriesId) onDenied(job.seriesId);
      } else {
        update(job, { status: 'error', error: String((e && e.message) || e), errorCode: (e && e.code) || null });
      }
    } finally {
      active -= 1;
      job.controller = null;
      pump();
    }
  }

  function alreadyPresent(job) {
    try {
      const statFn = typeof fsImpl.lstatSync === 'function' ? fsImpl.lstatSync : fsImpl.statSync;
      const st = statFn.call(fsImpl, job.destPath);
      if (!st) return false;
      if (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) return false;
      if (typeof st.isFile === 'function' && !st.isFile()) return false;
      return !job.size || st.size === Number(job.size);
    } catch {
      return false;
    }
  }

  function enqueue(items) {
    const added = [];
    for (const it of Array.isArray(items) ? items : []) {
      if (jobs.length >= safeMaxJobs) break;
      if (!it || typeof it !== 'object') continue;
      if (typeof it.fileId !== 'string' || CONTROL_CHAR_RE.test(it.fileId)) continue;
      if (typeof it.destPath !== 'string' || CONTROL_CHAR_RE.test(it.destPath)) continue;
      const fileId = it.fileId.trim();
      const rawDestPath = it.destPath.trim();
      if (
        !fileId
        || fileId.length > MAX_FILE_ID_LENGTH
        || fileId === '.'
        || fileId === '..'
        || !SAFE_FILE_ID_RE.test(fileId)
      ) continue;
      if (!rawDestPath || !path.isAbsolute(rawDestPath)) continue;
      const destPath = path.resolve(rawDestPath);
      if (isSymlinkOnDisk(fsImpl, destPath) || isSymlinkOnDisk(fsImpl, path.dirname(destPath))) continue;
      const dup = jobs.find((j) => j.fileId === fileId && j.destPath === destPath && (j.status === 'queued' || j.status === 'running'));
      if (dup) continue;
      const rawSize = Number(it.size);
      const size = Number.isFinite(rawSize) && rawSize > 0 ? Math.floor(rawSize) : 0;
      const rawMd5 = typeof it.md5 === 'string' && !CONTROL_CHAR_RE.test(it.md5) ? it.md5.trim() : '';
      const md5 = MD5_RE.test(rawMd5) ? rawMd5.toLowerCase() : null;
      const seriesId = typeof it.seriesId === 'string' && !CONTROL_CHAR_RE.test(it.seriesId) && it.seriesId.trim()
        ? it.seriesId.trim()
        : null;
      const name = typeof it.name === 'string' ? it.name.replace(CONTROL_CHAR_GLOBAL_RE, '') : '';
      jobCounter += 1;
      const job = {
        jobId: `dl${Date.now().toString(36)}${jobCounter}`,
        fileId,
        seriesId,
        name,
        size,
        md5,
        destPath,
        status: 'queued',
        progress: 0,
      };
      jobs.push(job);
      if (alreadyPresent(job)) update(job, { status: 'skipped', progress: 1 });
      added.push(publicJob(job));
    }
    pump();
    return added;
  }

  function cancel(jobId) {
    for (const j of jobs) {
      if (jobId !== 'all' && j.jobId !== jobId) continue;
      if (j.status === 'queued') update(j, { status: 'cancelled' });
      else if (j.status === 'running') {
        j.status = 'cancelled';
        if (j.controller) j.controller.abort();
      }
    }
  }

  function clearFinished() {
    for (let i = jobs.length - 1; i >= 0; i -= 1) {
      if (!['queued', 'running'].includes(jobs[i].status)) jobs.splice(i, 1);
    }
  }

  return {
    enqueue,
    cancel,
    clearFinished,
    pause() { paused = true; },
    resume() { paused = false; pump(); },
    list: () => jobs.map(publicJob),
  };
}

module.exports = { createDownloadQueue, safeFileName, MAX_QUEUE_JOBS };
