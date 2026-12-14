'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');
const { frameFromInput } = require('./frame');
const { normalizeActions } = require('./actionRegistry');
const { executeChain } = require('./executeChain');
const { encodeFrame } = require('./encodeOutput');
const { resolvePageNumber } = require('./pageNumber');

const MAX_CONCURRENCY = 32;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DARWIN_SYSTEM_SYMLINK_PARENTS = new Set(['/var', '/tmp', '/etc']);

async function hasUnsafeParentDir(targetPath) {
  let cur = path.dirname(path.resolve(targetPath));
  while (true) {
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    if (process.platform === 'darwin' && DARWIN_SYSTEM_SYMLINK_PARENTS.has(cur)) {
      cur = parent;
      continue;
    }
    try {
      const st = await fs.promises.lstat(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return true;
    } catch (err) {
      if (err && err.code !== 'ENOENT') return true;
    }
    cur = parent;
  }
}

async function assertNotSymlinkTarget(targetPath) {
  try {
    const st = await fs.promises.lstat(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error('Refusing atomic write over symlink');
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') throw err;
  }
}

function samePath(a, b) {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'linux' ? ra === rb : ra.toLowerCase() === rb.toLowerCase();
}

function isContainedOrSamePath(baseDir, targetPath) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function buildOutputName(absolutePath, suffix, ext) {
  const { name } = path.parse(absolutePath);
  return suffix ? `${name}-${suffix}${ext}` : `${name}${ext}`;
}

function resolveTargetDir(file, output) {
  if (output.inPlace || !output.outputDir) return path.dirname(file.absolutePath);
  const relDir = path.dirname(file.relativePath || path.basename(file.absolutePath));
  const targetDir = relDir === '.' ? output.outputDir : path.join(output.outputDir, relDir);
  if (!isContainedOrSamePath(output.outputDir, targetDir)) {
    throw new Error('INVALID_OUTPUT_PATH');
  }
  return targetDir;
}

function resolveConcurrency(concurrency, total, cpuCount = os.cpus().length || 1) {
  const rawCpu = Number(cpuCount);
  const safeCpu = Number.isFinite(rawCpu) && rawCpu > 0 ? Math.min(MAX_CONCURRENCY, Math.trunc(rawCpu)) : 1;
  let target;
  if (concurrency === 'max' || concurrency === 0) {
    target = safeCpu;
  } else if (Number.isInteger(Number(concurrency)) && Number(concurrency) > 0) {
    target = Math.min(MAX_CONCURRENCY, Number(concurrency));
  } else {
    // Tự động: tối ưu CPU đa nhân như XnConvert, chừa 1 core cho UI/OS nếu > 2 cores, kẹp 1..16
    target = safeCpu <= 2 ? safeCpu : Math.min(16, safeCpu - 1);
  }
  return Math.max(1, Math.min(target, total || 1));
}

async function safeRename(tmp, targetPath, retries = 3) {
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      await fs.promises.rename(tmp, targetPath);
      return;
    } catch (err) {
      const code = err?.code;
      const isLockError = code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
      if (!isLockError || attempt === retries - 1) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, (attempt + 1) * 50));
    }
  }
}

async function writeAtomic(targetPath, buffer) {
  if (typeof targetPath !== 'string' || CONTROL_CHAR_RE.test(targetPath) || !targetPath.trim()) {
    throw new Error('Refusing atomic write into unsafe or symlinked path');
  }
  const cleanTarget = targetPath.trim();
  if (await hasUnsafeParentDir(cleanTarget)) {
    throw new Error('Refusing atomic write into unsafe or symlinked path');
  }
  const targetDir = path.dirname(cleanTarget);
  try {
    const preDir = await fs.promises.lstat(targetDir);
    if (preDir.isSymbolicLink() || !preDir.isDirectory()) {
      throw new Error('Refusing atomic write into symlinked or non-directory folder');
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') throw err;
  }
  await fs.promises.mkdir(targetDir, { recursive: true });
  const postDir = await fs.promises.lstat(targetDir);
  if (!postDir || postDir.isSymbolicLink() || !postDir.isDirectory()) {
    throw new Error('Refusing atomic write into symlinked or non-directory folder');
  }
  await assertNotSymlinkTarget(cleanTarget);
  const tmp = `${cleanTarget}.tmp-${crypto.randomUUID()}`;
  try {
    await fs.promises.writeFile(tmp, buffer, { flag: 'wx', mode: 0o600 });
    await assertNotSymlinkTarget(cleanTarget);
    await safeRename(tmp, cleanTarget);
  } catch (err) {
    await fs.promises.rm(tmp, { force: true, recursive: true }).catch(() => {});
    throw err;
  }
}

async function processFile(file, ctx, fileIndex) {
  if (
    !file ||
    typeof file !== 'object' ||
    typeof file.absolutePath !== 'string' ||
    CONTROL_CHAR_RE.test(file.absolutePath) ||
    !file.absolutePath.trim()
  ) {
    throw new Error('INVALID_FILE_ENTRY');
  }
  if (await hasUnsafeParentDir(file.absolutePath)) {
    throw new Error('UNSUPPORTED_FILE');
  }
  const st = await fs.promises.lstat(file.absolutePath);
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    throw new Error('UNSUPPORTED_FILE');
  }
  const input = await fs.promises.readFile(file.absolutePath);
  const originalSize = input.length;
  const baseFrame = await frameFromInput(input);
  const pageNumber = resolvePageNumber(file.absolutePath, fileIndex);
  const fileOverrides = Object.prototype.hasOwnProperty.call(ctx.overrides, file.absolutePath)
    ? ctx.overrides[file.absolutePath]
    : {};
  const { frames } = await executeChain({
    baseFrame,
    actions: ctx.actions,
    fileOverrides,
    isCancelled: ctx.isCancelled,
    context: { pageNumber, filePath: file.absolutePath, fileIndex },
  });
  const srcExt = path.extname(file.absolutePath);
  const targetDir = resolveTargetDir(file, ctx.output);
  const encoded = [];
  const isSingleOutput = frames.length === 1;
  let fileOptimizedBytes = 0;
  for (const frame of frames) {
    const sizeBudget = isSingleOutput ? originalSize : Math.round(originalSize * 0.7);
    const encResult = await encodeFrame(frame, ctx.output, srcExt, sizeBudget);
    fileOptimizedBytes += (encResult.optimizedBytes || encResult.buffer.length);
    const target = path.join(targetDir, buildOutputName(file.absolutePath, frame.suffix, encResult.ext));
    if (!ctx.output.inPlace && !isContainedOrSamePath(ctx.output.outputDir, target)) {
      throw new Error('INVALID_OUTPUT_PATH');
    }
    encoded.push({ buffer: encResult.buffer, target });
  }
  if (ctx.isCancelled()) throw new Error('CANCELLED');

  const written = [];
  for (const item of encoded) {
    await writeAtomic(item.target, item.buffer);
    written.push(item.target);
  }
  if (ctx.output.inPlace && !written.some((p) => samePath(p, file.absolutePath))) {
    try {
      const rmStat = await fs.promises.lstat(file.absolutePath);
      if (rmStat && !rmStat.isSymbolicLink() && rmStat.isFile()) {
        await fs.promises.rm(file.absolutePath, { force: true });
      }
    } catch {}
  }
  return { written, originalBytes: originalSize, optimizedBytes: fileOptimizedBytes };
}

function clampQuality(val, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1, Math.min(100, Math.round(n)));
}

async function runPipeline(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const files = Array.isArray(opts.files) ? opts.files : [];
  const rawOutput = opts.output && typeof opts.output === 'object' ? opts.output : {};
  const progressFn = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const cancelledFn = typeof opts.isCancelled === 'function' ? opts.isCancelled : () => false;
  const safeOverrides = opts.overrides && typeof opts.overrides === 'object' ? opts.overrides : {};

  if (typeof rawOutput.outputDir === 'string' && CONTROL_CHAR_RE.test(rawOutput.outputDir)) {
    return { ok: false, error: 'INVALID_OUTPUT_DIR', done: 0, failed: [], outputs: [], cancelled: false };
  }
  const format = typeof rawOutput.format === 'string' && rawOutput.format.trim() ? rawOutput.format : 'original';
  const defaultQuality = format === 'original' ? 100 : 90;
  const out = {
    format,
    quality: clampQuality(rawOutput.quality, defaultQuality),
    resizePercent: rawOutput.resizePercent ?? null,
    inPlace: Boolean(rawOutput.inPlace),
    outputDir: typeof rawOutput.outputDir === 'string' ? rawOutput.outputDir.trim() : '',
  };
  if (!out.inPlace && !out.outputDir) {
    return { ok: false, error: 'OUTPUT_DIR_REQUIRED', done: 0, failed: [], outputs: [], cancelled: false };
  }
  if (!out.inPlace) {
    if (await hasUnsafeParentDir(out.outputDir)) {
      return { ok: false, error: 'INVALID_OUTPUT_DIR', done: 0, failed: [], outputs: [], cancelled: false };
    }
    try {
      const outStat = await fs.promises.lstat(out.outputDir);
      if (outStat.isSymbolicLink() || !outStat.isDirectory()) {
        return { ok: false, error: 'INVALID_OUTPUT_DIR', done: 0, failed: [], outputs: [], cancelled: false };
      }
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        return { ok: false, error: 'INVALID_OUTPUT_DIR', done: 0, failed: [], outputs: [], cancelled: false };
      }
    }
  }

  const ctx = { actions: normalizeActions(opts.actions), overrides: safeOverrides, output: out, isCancelled: cancelledFn };
  const total = files.length;
  const failed = [];
  const outputs = [];
  let done = 0;
  let completed = 0;
  let next = 0;
  let totalOriginalBytes = 0;
  let totalOptimizedBytes = 0;

  async function worker() {
    while (!cancelledFn()) {
      const index = next++;
      if (index >= total) return;
      const file = files[index];
      const filePath = file && typeof file === 'object' && typeof file.absolutePath === 'string' ? file.absolutePath : '';
      const label = (file && file.relativePath) || (filePath ? path.basename(filePath) : `item-${index}`);
      progressFn({
        phase: 'run',
        current: completed,
        total,
        file: label,
        absolutePath: filePath,
        status: 'processing',
      });
      try {
        const fileRes = await processFile(file, ctx, index);
        outputs.push(...fileRes.written);
        totalOriginalBytes += fileRes.originalBytes;
        totalOptimizedBytes += fileRes.optimizedBytes;
        done += 1;
        completed += 1;
        const fileSavedBytes = Math.max(0, fileRes.originalBytes - fileRes.optimizedBytes);
        const fileSavedPercent = fileRes.originalBytes > 0 ? Math.round((fileSavedBytes / fileRes.originalBytes) * 100) : 0;
        progressFn({
          phase: 'run',
          current: completed,
          total,
          file: label,
          absolutePath: filePath,
          status: 'done',
          originalBytes: fileRes.originalBytes,
          optimizedBytes: fileRes.optimizedBytes,
          savedBytes: fileSavedBytes,
          savedPercent: fileSavedPercent,
          totalOriginalBytes,
          totalOptimizedBytes,
        });
      } catch (err) {
        if (String(err?.message) === 'CANCELLED') return;
        const message = String(err?.message || err);
        failed.push({ path: filePath, error: message });
        completed += 1;
        progressFn({ phase: 'run', current: completed, total, file: label, absolutePath: filePath, status: 'failed', error: message });
      }
    }
  }

  const workers = resolveConcurrency(opts.concurrency ?? rawOutput.concurrency, total);

  // Tối ưu hoá luồng xử lý: gán 1 thread/image cho libvips để tránh lock contention giữa các worker song song
  let prevConcurrency;
  try {
    prevConcurrency = sharp.concurrency();
    sharp.concurrency(1);
    sharp.cache({ files: 0, memory: 512, items: 200 });
  } catch {}

  try {
    await Promise.all(Array.from({ length: workers }, worker));
  } finally {
    try {
      if (typeof prevConcurrency === 'number') sharp.concurrency(prevConcurrency);
    } catch {}
  }
  const totalSavedBytes = Math.max(0, totalOriginalBytes - totalOptimizedBytes);
  const totalSavedPercent = totalOriginalBytes > 0 ? Math.round((totalSavedBytes / totalOriginalBytes) * 100) : 0;
  return {
    ok: failed.length === 0,
    done,
    failed,
    outputs,
    cancelled: Boolean(cancelledFn()),
    totalOriginalBytes,
    totalOptimizedBytes,
    savedBytes: totalSavedBytes,
    savedPercent: totalSavedPercent,
  };
}

module.exports = {
  runPipeline,
  writeAtomic,
  safeRename,
  buildOutputName,
  samePath,
  resolveTargetDir,
  resolveConcurrency,
  MAX_CONCURRENCY,
};
