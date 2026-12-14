'use strict';

/**
 * NcnnBatchRunner — High-throughput batch processor for NCNN-Vulkan engines.
 *
 * Runs realcugan-ncnn-vulkan, realesrgan-ncnn-vulkan, and waifu2x-ncnn-vulkan
 * in native directory mode (-i <dir> -o <dir> -v).
 * Initializes GPU & VRAM once per batch, eliminating per-image process spawn latency.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const imageOptimizer = require('./imageOptimizer');

const MAX_STDIO_CHARS = 64 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SAFE_MODEL_NAME_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_GPU_ID_RE = /^-?\d+(?:,-?\d+)*$/;
const SAFE_EXT_RE = /^\.[A-Za-z0-9]{1,8}$/;
const VALID_OUTPUT_FORMATS = new Set(['png', 'jpg', 'jpeg', 'webp', 'original']);
const DARWIN_SYSTEM_SYMLINK_PARENTS = new Set(['/var', '/tmp', '/etc']);

function isSymlinkPath(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function hasUnsafeParentDir(targetPath) {
  let cur = path.dirname(path.resolve(targetPath));
  while (true) {
    if (!((process.platform === 'darwin' || os.type() === 'Darwin') && DARWIN_SYSTEM_SYMLINK_PARENTS.has(cur))) {
      try {
        const st = fs.lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) return true;
      } catch (err) {
        if (!err || err.code !== 'ENOENT') return true;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

function ensureSafeDirSync(dirPath, errMsg = 'Refusing to use symlinked or non-directory path') {
  if (hasUnsafeParentDir(dirPath)) {
    throw new Error(errMsg);
  }
  let st = null;
  try {
    st = fs.lstatSync(dirPath);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(errMsg);
    }
    return;
  }
  fs.mkdirSync(dirPath, { recursive: true });
  const created = fs.lstatSync(dirPath);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error(errMsg);
  }
}

function isRegularNonSymlinkFile(p) {
  if (typeof p !== 'string' || !p || CONTROL_CHAR_RE.test(p)) return false;
  if (hasUnsafeParentDir(p)) return false;
  try {
    const st = fs.lstatSync(p);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function assertSafeDirPath(p, label) {
  if (typeof p !== 'string' || CONTROL_CHAR_RE.test(p) || !p.trim()) {
    throw new Error(`Invalid ${label}`);
  }
  return p.trim();
}

function isPathInsideDir(baseDir, candidatePath) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedBase, resolvedCandidate);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function appendBoundedStdio(existing, chunk, maxChars = MAX_STDIO_CHARS) {
  const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Math.floor(Number(maxChars)) : MAX_STDIO_CHARS;
  const combined = `${existing || ''}${chunk || ''}`;
  return combined.length > limit ? combined.slice(combined.length - limit) : combined;
}

function isSameFilePath(a, b) {
  const ra = path.resolve(String(a || ''));
  const rb = path.resolve(String(b || ''));
  if (process.platform === 'win32' || process.platform === 'darwin') {
    return ra.toLowerCase() === rb.toLowerCase();
  }
  return ra === rb;
}

async function copyFileAtomic(srcPath, destPath) {
  if (
    typeof srcPath !== 'string'
    || CONTROL_CHAR_RE.test(srcPath)
    || typeof destPath !== 'string'
    || CONTROL_CHAR_RE.test(destPath)
  ) {
    throw new Error('Invalid copy path');
  }
  if (
    isSymlinkPath(srcPath)
    || hasUnsafeParentDir(srcPath)
    || isSymlinkPath(destPath)
    || isSymlinkPath(path.dirname(destPath))
    || hasUnsafeParentDir(destPath)
  ) {
    throw new Error('Refusing to copy through symlink');
  }
  if (isSameFilePath(srcPath, destPath)) return;
  const tmpPath = `${destPath}.part-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    await fs.promises.copyFile(srcPath, tmpPath);
    if (isSymlinkPath(destPath) || isSymlinkPath(path.dirname(destPath)) || hasUnsafeParentDir(destPath)) {
      throw new Error('Refusing to copy through symlink');
    }
    await fs.promises.rename(tmpPath, destPath);
  } catch (err) {
    try { await fs.promises.rm(tmpPath, { force: true }); } catch {}
    throw err;
  }
}

class NcnnBatchRunner {
  constructor(binaryManager = null) {
    this._binaryManager = binaryManager;
    this._cancelled = false;
    this._childProcess = null;
    this._activeStagingDirs = new Set();
  }

  /**
   * Cancel ongoing batch execution.
   */
  cancel() {
    this._cancelled = true;
    if (this._childProcess && !this._childProcess.killed) {
      try {
        this._childProcess.kill('SIGTERM');
      } catch {}
    }
    // Clean up active staging directories
    for (const dir of this._activeStagingDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
    this._activeStagingDirs.clear();
  }

  /**
   * Determine safe tile size to prevent Vulkan OOM and black-tile output.
   * Auto tile size (0) can over-allocate VRAM on Windows with shared memory.
   * Enforces safe bounds based on engine and scale factor.
   * @param {number|string} tileSize
   * @param {string} engineId
   * @param {number} scale
   * @returns {number}
   */
  getEffectiveTileSize(tileSize, engineId, scale) {
    const explicitTile = parseInt(tileSize, 10);
    if (Number.isFinite(explicitTile) && explicitTile > 0) {
      return explicitTile;
    }

    // Auto tile size calculation:
    // Scale 3x/4x increases intermediate tensor dimensions exponentially.
    // Real-CUGAN UNet: 200px prevents Vulkan device lost / black images across all scales.
    const numScale = parseInt(scale, 10) || 2;
    if (engineId === 'realcugan') {
      return 200;
    }
    if (engineId === 'realesrgan') {
      return 256;
    }
    // waifu2x (cunet / uprgb)
    return numScale >= 3 ? 200 : 256;
  }

  /**
   * Extract discovered GPUs from NCNN stderr diagnostic lines.
   * @param {string} stderrData
   * @returns {Array<{ id: number, name: string }>}
   */
  extractDiscoveredGpus(stderrData) {
    if (!stderrData) return [];
    const gpus = [];
    const matches = stderrData.matchAll(/\[(\d+)\s+([^\]]+)\]/g);
    for (const m of matches) {
      const id = parseInt(m[1], 10);
      const name = m[2].trim();
      if (!gpus.some((g) => g.id === id)) {
        gpus.push({ id, name });
      }
    }
    return gpus;
  }

  /**
   * Build CLI arguments for NCNN batch directory execution.
   * @param {Object} opts
   * @returns {string[]}
   */
  buildBatchArgs(opts) {
    if (!opts || typeof opts !== 'object') {
      throw new Error('Invalid batch options');
    }
    const {
      engineId,
      modelId,
      modelDir,
      modelName,
      inputDir,
      outputDir,
      scale = 2,
      denoise = -1,
      tileSize = 0,
      gpuId = 'auto',
      outputFormat = 'png',
    } = opts;

    const cleanInputDir = assertSafeDirPath(inputDir, 'inputDir');
    const cleanOutputDir = assertSafeDirPath(outputDir, 'outputDir');
    const cleanModelDir = modelDir ? assertSafeDirPath(modelDir, 'modelDir') : '';
    if (modelName) {
      if (typeof modelName !== 'string' || modelName.startsWith('-') || !SAFE_MODEL_NAME_RE.test(modelName)) {
        throw new Error('Invalid modelName');
      }
    }
    const parsedScale = Number(scale);
    const safeScale = Number.isFinite(parsedScale) ? Math.min(16, Math.max(1, Math.floor(parsedScale))) : 2;
    const parsedDenoise = Number(denoise);
    const safeDenoise = Number.isFinite(parsedDenoise) ? Math.min(3, Math.max(-1, Math.floor(parsedDenoise))) : -1;
    const fmt = String(outputFormat || 'png').toLowerCase();
    if (!VALID_OUTPUT_FORMATS.has(fmt)) {
      throw new Error('Invalid outputFormat');
    }

    const args = ['-v'];

    const normInput = process.platform === 'win32' ? path.normalize(cleanInputDir) : cleanInputDir;
    const normOutput = process.platform === 'win32' ? path.normalize(cleanOutputDir) : cleanOutputDir;

    args.push('-i', normInput, '-o', normOutput);
    args.push('-s', String(safeScale));

    if (engineId === 'realesrgan') {
      if (modelName) {
        args.push('-n', modelName);
      }
      if (cleanModelDir) {
        args.push('-m', process.platform === 'win32' ? path.normalize(cleanModelDir) : cleanModelDir);
      }
    } else if (engineId === 'waifu2x') {
      if (cleanModelDir) {
        args.push('-m', process.platform === 'win32' ? path.normalize(cleanModelDir) : cleanModelDir);
      }
      args.push('-n', String(safeDenoise));
    } else if (engineId === 'realcugan') {
      if (cleanModelDir) {
        args.push('-m', process.platform === 'win32' ? path.normalize(cleanModelDir) : cleanModelDir);
      }
      let effectiveDenoise = safeDenoise;
      if (modelId === 'realcugan-nose') {
        effectiveDenoise = 0;
      } else if (modelId === 'realcugan-pro' || safeScale > 2) {
        if (safeDenoise === 1 || safeDenoise === 2) {
          effectiveDenoise = -1;
        }
      }
      args.push('-n', String(effectiveDenoise));
    }

    const effectiveTile = this.getEffectiveTileSize(tileSize, engineId, safeScale);
    if (effectiveTile > 0) {
      args.push('-t', String(effectiveTile));
    }

    // Sequential single-image GPU pipeline (1:1:1) for seamless, consecutive image-by-image progress
    args.push('-j', '1:1:1');

    if (gpuId !== undefined && gpuId !== null && gpuId !== 'auto' && String(gpuId).trim() !== '') {
      const g = String(gpuId).trim();
      if (!SAFE_GPU_ID_RE.test(g)) {
        throw new Error('Invalid gpuId');
      }
      args.push('-g', g);
    }

    if (fmt && fmt !== 'original') {
      args.push('-f', fmt === 'jpeg' ? 'jpg' : fmt);
    }

    return args;
  }

  /**
   * Parse completed file events from verbose NCNN stderr output.
   * Matches lines like:
   * /path/to/in/page_1.png -> /path/to/out/page_1.png done
   * @param {string} chunk
   * @returns {Array<{ inputFile: string, outputFile: string }>}
   */
  parseStderrEvents(chunk) {
    if (!chunk) return [];
    const events = [];
    const regex = /([^\r\n]+?)\s*->\s*([^\r\n]+?)\s+done/g;
    let match;
    while ((match = regex.exec(chunk)) !== null) {
      events.push({
        inputFile: match[1].trim(),
        outputFile: match[2].trim(),
      });
    }
    return events;
  }

  /**
   * Parse percentage within tile chunk.
   * @param {string} chunk
   * @returns {number|null}
   */
  parseTilePercent(chunk) {
    if (!chunk) return null;
    const matches = Array.from(String(chunk).matchAll(/(?:^|[\r\n])\s*(\d+(?:\.\d+)?)%/g));
    if (matches.length > 0) {
      const last = matches[matches.length - 1];
      const val = Math.min(100, Math.round(parseFloat(last[1])));
      return Number.isFinite(val) ? val : null;
    }
    return null;
  }

  /**
   * Finalize an upscaled output file:
   * Applies Caesium Engine compression if enabled, otherwise copies file.
   *
   * @param {string} srcOut
   * @param {string} targetDest
   * @param {Object} [compressOptions]
   * @returns {Promise<Object>}
   */
  async finalizeOutputFile(srcOut, targetDest, compressOptions = {}) {
    if (
      typeof srcOut !== 'string'
      || CONTROL_CHAR_RE.test(srcOut)
      || !srcOut.trim()
      || typeof targetDest !== 'string'
      || CONTROL_CHAR_RE.test(targetDest)
      || !targetDest.trim()
    ) {
      return {
        success: false,
        error: 'Invalid output path',
        originalBytes: 0,
        optimizedBytes: 0,
        savedBytes: 0,
        savedPercent: 0,
      };
    }
    const targetDir = path.dirname(targetDest);
    if (
      isSymlinkPath(srcOut)
      || hasUnsafeParentDir(srcOut)
      || isSymlinkPath(targetDest)
      || isSymlinkPath(targetDir)
      || hasUnsafeParentDir(targetDest)
    ) {
      return {
        success: false,
        error: 'Refusing to write through symlink',
        originalBytes: 0,
        optimizedBytes: 0,
        savedBytes: 0,
        savedPercent: 0,
      };
    }
    if (!fs.existsSync(targetDir)) {
      await fs.promises.mkdir(targetDir, { recursive: true });
    }
    if (isSymlinkPath(targetDir) || hasUnsafeParentDir(targetDest)) {
      return {
        success: false,
        error: 'Refusing to write through symlink',
        originalBytes: 0,
        optimizedBytes: 0,
        savedBytes: 0,
        savedPercent: 0,
      };
    }

    // Safety guard: detect if NCNN generated a corrupt all-black image (Vulkan OOM/device lost)
    try {
      const sharp = require('sharp');
      const inputBuffer = await fs.promises.readFile(srcOut);
      const stats = await sharp(inputBuffer).stats();
      // Check RGB color channels only (ignoring alpha channel if present)
      const colorChannels = stats.channels.slice(0, 3);
      const isBlack = colorChannels.length > 0 && colorChannels.every((c) => c.mean < 0.5 && c.max < 5.0);
      if (isBlack) {
        console.warn(`[NcnnBatchRunner] Detected corrupt all-black output from NCNN: ${srcOut}`);
        return {
          success: false,
          isBlackImage: true,
          error: 'Tệp ảnh đầu ra bị đen hoàn toàn (GPU tràn VRAM hoặc lỗi Vulkan).',
          originalBytes: 0,
          optimizedBytes: 0,
          savedBytes: 0,
          savedPercent: 0,
        };
      }
    } catch {}

    if (compressOptions?.enabled) {
      try {
        const result = await imageOptimizer.optimizeUpscaledImage(srcOut, targetDest, compressOptions);
        return result;
      } catch (err) {
        console.error('[NcnnBatchRunner] optimizeUpscaledImage error, falling back to copy:', err);
        await copyFileAtomic(srcOut, targetDest);
        let outSize = 0;
        try {
          outSize = (await fs.promises.stat(targetDest)).size;
        } catch {}
        return {
          success: false,
          fallbackCopied: true,
          error: err.message,
          originalBytes: outSize,
          optimizedBytes: outSize,
          savedBytes: 0,
          savedPercent: 0,
        };
      }
    }

    await copyFileAtomic(srcOut, targetDest);
    let outSize = 0;
    try {
      outSize = (await fs.promises.stat(targetDest)).size;
    } catch {}
    return {
      success: true,
      originalBytes: outSize,
      optimizedBytes: outSize,
      savedBytes: 0,
      savedPercent: 0,
    };
  }

  /**
   * Run upscale batch through NCNN with directory batching.
   * @param {Array<{ absolutePath: string, fileName?: string }>} images
   * @param {Object} opts
   * @returns {Promise<{ success: boolean, processedCount: number, error?: string }>}
   */
  async upscaleBatch(images, opts) {
    if (!images || images.length === 0) {
      return { success: true, processedCount: 0 };
    }
    if (!opts || typeof opts !== 'object') {
      return { success: false, processedCount: 0, error: 'Missing upscale options' };
    }

    this._cancelled = false;
    const {
      binaryPath,
      engineId,
      modelId,
      modelDir,
      modelName,
      scale = 2,
      denoise = -1,
      tileSize = 0,
      gpuId = 'auto',
      outputDir,
      outputFormat = 'original',
      compress = null,
      onProgress,
    } = opts;

    if (!isRegularNonSymlinkFile(binaryPath)) {
      return { success: false, processedCount: 0, error: `Binary not found: ${binaryPath}` };
    }
    if (typeof outputDir !== 'string' || CONTROL_CHAR_RE.test(outputDir) || !outputDir.trim()) {
      return { success: false, processedCount: 0, error: 'Invalid output directory' };
    }
    const cleanOutputDir = outputDir.trim();
    if (isSymlinkPath(cleanOutputDir)) {
      return { success: false, processedCount: 0, error: 'Invalid output directory' };
    }

    const batchStagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'manga_crawler_ncnn_batch-'));
    const stagingIn = path.join(batchStagingRoot, 'in');
    const stagingOut = path.join(batchStagingRoot, 'out');

    this._activeStagingDirs.add(batchStagingRoot);

    try {
      ensureSafeDirSync(stagingIn, 'Invalid staging input directory');
      ensureSafeDirSync(stagingOut, 'Invalid staging output directory');
      ensureSafeDirSync(cleanOutputDir, 'Refusing to write into symlinked or non-directory output directory');

      // Map staged filenames to real filenames
      const fileMap = new Map();
      for (let i = 0; i < images.length; i++) {
        const src = images[i] && images[i].absolutePath;
        if (!isRegularNonSymlinkFile(src)) {
          return { success: false, processedCount: 0, error: `Invalid input image path: ${src}` };
        }
        const rawExt = path.extname(src);
        const ext = SAFE_EXT_RE.test(rawExt) ? rawExt : '.png';
        const stageName = `img_${String(i).padStart(5, '0')}${ext}`;
        const stagePath = path.join(stagingIn, stageName);

        // Symlink or copy
        try {
          fs.linkSync(src, stagePath);
        } catch {
          fs.copyFileSync(src, stagePath);
        }

        const safeFileName = path.basename(String((images[i] && images[i].fileName) || path.basename(src)));
        fileMap.set(stageName, {
          sourcePath: src,
          targetOutput: images[i].output,
          targetFileName: safeFileName,
          stageBase: `img_${String(i).padStart(5, '0')}`,
        });
      }

      const args = this.buildBatchArgs({
        engineId,
        modelId,
        modelDir,
        modelName,
        inputDir: stagingIn,
        outputDir: stagingOut,
        scale,
        denoise,
        tileSize,
        gpuId,
        outputFormat,
      });

      return await new Promise((resolve) => {
        const child = spawn(binaryPath, args, {
          cwd: path.dirname(binaryPath),
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });

        this._childProcess = child;
        let stdoutData = '';
        let stderrData = '';
        let processedCount = 0;
        let lastTilePercent = 0;
        let childClosed = false;
        let blackImagesDetected = 0;
        const emittedFiles = new Set();
        const inFlightFiles = new Set();
        const readyEntries = new Set();
        const prevFileSizes = new Map();
        let finalizeQueue = Promise.resolve();

        const processCompletedEntry = async (entry, srcOut) => {
          try {
            const entryBase = entry.slice(0, entry.lastIndexOf('.')) || entry;
            let mapped = null;
            for (const [sName, info] of fileMap.entries()) {
              if (info.stageBase === entryBase || sName === entry) {
                mapped = info;
                break;
              }
            }

            if (!mapped) {
              inFlightFiles.delete(entry);
              return;
            }

            if (!isPathInsideDir(stagingOut, srcOut)) {
              inFlightFiles.delete(entry);
              return;
            }
            let targetDest = mapped.targetOutput;
            if (!targetDest) {
              const outExt = path.extname(entry);
              const originalExt = path.extname(mapped.targetFileName);
              const baseFileName = path.basename(mapped.targetFileName);
              const nameWithoutExt = originalExt ? baseFileName.slice(0, -originalExt.length) : baseFileName;
              targetDest = path.join(outputDir, `${nameWithoutExt}${outExt}`);
              if (!isPathInsideDir(outputDir, targetDest)) {
                inFlightFiles.delete(entry);
                return;
              }
            }

            const optResult = await this.finalizeOutputFile(srcOut, targetDest, compress);
            emittedFiles.add(entry);
            inFlightFiles.delete(entry);

            if (optResult?.isBlackImage) {
              blackImagesDetected++;
              // Fallback: Copy original source file so output folder never has missing/corrupted files
              try {
                await copyFileAtomic(mapped.sourcePath, targetDest);
              } catch {}
              processedCount++;
              onProgress?.({
                current: Math.min(processedCount, images.length),
                total: images.length,
                inputPath: mapped.sourcePath,
                outputPath: targetDest,
                currentFile: mapped.targetFileName,
                percent: Math.min(100, Math.round((processedCount / images.length) * 100)),
                filePercent: 100,
                status: 'error',
                error: 'Ảnh đầu ra bị đen (GPU tràn VRAM hoặc lỗi Vulkan). Đã giữ lại ảnh gốc làm dự phòng.',
                engineType: 'ncnn',
              });
              return;
            }

            processedCount++;

            const current = Math.min(processedCount, images.length);
            const percent = Math.min(100, Math.round((current / images.length) * 100));

            onProgress?.({
              current,
              total: images.length,
              inputPath: mapped.sourcePath,
              outputPath: targetDest,
              outputSize: optResult.optimizedBytes,
              savedPercent: optResult.savedPercent,
              currentFile: mapped.targetFileName,
              percent,
              filePercent: 100,
              status: 'done',
              engineType: 'ncnn',
            });

            // Immediately signal next image as processing if there is a next one
            if (current < images.length) {
              const nextImg = images[current];
              const nextInput = nextImg?.input || nextImg?.absolutePath;
              onProgress?.({
                current: current + 1,
                total: images.length,
                inputPath: nextInput,
                outputPath: nextImg?.output || '',
                currentFile: nextImg?.fileName || path.basename(nextInput || ''),
                percent,
                filePercent: 0,
                status: 'processing',
                engineType: 'ncnn',
              });
            }
          } catch (err) {
            console.error('[NcnnBatchRunner] processCompletedEntry error:', err);
            inFlightFiles.delete(entry);
          }
        };

        const queueProcessEntry = (entry, srcOut) => {
          if (emittedFiles.has(entry) || inFlightFiles.has(entry)) return;
          inFlightFiles.add(entry);

          finalizeQueue = finalizeQueue.then(async () => {
            try {
              await processCompletedEntry(entry, srcOut);
            } catch (err) {
              console.error('[NcnnBatchRunner] queueProcessEntry error:', err);
            }
          });
        };

        const checkCompletedFiles = () => {
          try {
            if (!fs.existsSync(stagingOut)) return;
            const entries = fs.readdirSync(stagingOut);
            entries.sort(); // Natural numerical order: img_00000, img_00001...

            for (const entry of entries) {
              if (emittedFiles.has(entry) || inFlightFiles.has(entry)) continue;
              const srcOut = path.join(stagingOut, entry);
              let currentSize = 0;
              try {
                const stat = fs.lstatSync(srcOut);
                if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0) continue; // File is still being created/flushed
                currentSize = stat.size;
              } catch {
                continue;
              }

              // Stability check across polls
              const prev = prevFileSizes.get(entry);
              const isStable = prev === currentSize;
              prevFileSizes.set(entry, currentSize);

              if (childClosed || readyEntries.has(entry) || isStable) {
                queueProcessEntry(entry, srcOut);
              }
            }
          } catch {}
        };

        // Poll staging output directory every 40ms to bypass C stdio 4KB block-buffering
        const pollTimer = setInterval(checkCompletedFiles, 40);

        // Immediately signal image 1 as processing
        if (images.length > 0) {
          const firstImg = images[0];
          const firstInput = firstImg?.input || firstImg?.absolutePath;
          onProgress?.({
            current: 1,
            total: images.length,
            inputPath: firstInput,
            outputPath: firstImg?.output || '',
            currentFile: firstImg?.fileName || path.basename(firstInput || ''),
            percent: 0,
            filePercent: 0,
            status: 'processing',
            engineType: 'ncnn',
          });
        }

        const handleChunk = (chunk, isStderr = false) => {
          const str = chunk.toString();
          if (isStderr) {
            stderrData = appendBoundedStdio(stderrData, str);
          } else {
            stdoutData = appendBoundedStdio(stdoutData, str);
          }

          // Parse file completion events from stdout or stderr
          const events = this.parseStderrEvents(str);
          if (events.length > 0) {
            for (const ev of events) {
              const entryName = path.basename(ev.outputFile);
              const safeSrcOut = path.join(stagingOut, entryName);
              if (isPathInsideDir(stagingOut, safeSrcOut)) {
                readyEntries.add(entryName);
                queueProcessEntry(entryName, safeSrcOut);
              }
            }
          } else {
            // Check files on disk
            checkCompletedFiles();

            // Check tile percentage inside active image
            const p = this.parseTilePercent(str);
            if (p !== null && p !== lastTilePercent) {
              lastTilePercent = p;
              const current = Math.min(processedCount, images.length);
              const activeImg = images[Math.min(current, images.length - 1)];
              const activeInput = activeImg?.input || activeImg?.absolutePath;
              const basePercent = (current / images.length) * 100;
              const subPercent = (p / 100) * (100 / images.length);
              onProgress?.({
                current: current + 1,
                total: images.length,
                inputPath: activeInput,
                outputPath: activeImg?.output || '',
                currentFile: activeImg?.fileName || path.basename(activeInput || ''),
                percent: Math.min(100, Math.round(basePercent + subPercent)),
                filePercent: p,
                status: 'processing',
                engineType: 'ncnn',
              });
            }
          }
        };

        child.stdout.on('data', (chunk) => handleChunk(chunk, false));
        child.stderr.on('data', (chunk) => handleChunk(chunk, true));

        child.on('error', (err) => {
          clearInterval(pollTimer);
          this._childProcess = null;
          resolve({ success: false, processedCount, error: err.message });
        });

        child.on('close', async (code) => {
          clearInterval(pollTimer);
          this._childProcess = null;
          childClosed = true;
          if (this._cancelled) {
            resolve({ success: false, processedCount, error: 'Cancelled' });
            return;
          }

          // Cache discovered GPUs from NCNN diagnostic output
          const gpus = this.extractDiscoveredGpus(stderrData);
          if (gpus.length > 0) {
            try {
              const { UpscaleEngine } = require('./UpscaleEngine');
              UpscaleEngine.discoveredGpus = gpus;
            } catch {}
          }

          if (code === 0) {
            // Ensure all output files are moved and reported
            checkCompletedFiles();
            await finalizeQueue;
            let waitIters = 0;
            while (inFlightFiles.size > 0 && waitIters < 1500) {
              waitIters += 1;
              await new Promise((r) => setTimeout(r, 20));
            }

            if (blackImagesDetected > 0) {
              resolve({
                success: true,
                hasBlackImages: true,
                blackImagesDetected,
                processedCount: processedCount > 0 ? processedCount : images.length,
                warning: `Phát hiện ${blackImagesDetected} ảnh bị đen (GPU tràn VRAM hoặc lỗi Vulkan). Đã tự động sao chép ảnh gốc làm dự phòng.`,
              });
              return;
            }

            resolve({
              success: true,
              processedCount: processedCount > 0 ? processedCount : images.length,
            });
          } else {
            resolve({
              success: false,
              processedCount,
              error: `NCNN batch failed with exit code ${code}: ${stderrData.slice(0, 400)}`,
            });
          }
        });
      });
    } catch (err) {
      return { success: false, processedCount: 0, error: err.message };
    } finally {
      // Cleanup staging
      try {
        fs.rmSync(batchStagingRoot, { recursive: true, force: true });
      } catch {}
      this._activeStagingDirs.delete(batchStagingRoot);
    }
  }
}

NcnnBatchRunner.MAX_STDIO_CHARS = MAX_STDIO_CHARS;
NcnnBatchRunner.appendBoundedStdio = appendBoundedStdio;

module.exports = NcnnBatchRunner;
