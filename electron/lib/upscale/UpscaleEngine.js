'use strict';

/**
 * UpscaleEngine — Core orchestrator for AI image upscale.
 *
 * Spawns NCNN-Vulkan CLI binaries (waifu2x, realesrgan, realcugan)
 * to upscale images with GPU acceleration via Vulkan API.
 *
 * Usage:
 *   const engine = new UpscaleEngine(resourcesPath, userDataPath);
 *   const result = await engine.upscaleImage({ input, output, engineId, modelId, scale, denoise });
 *   const results = await engine.upscaleBatch({ images, outputDir, engineId, modelId, scale, denoise, onProgress });
 *   engine.cancel();
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const { BinaryManager } = require('./BinaryManager');
const { getEngineConfig, getModelConfig } = require('./engineConfigs');
const NcnnBatchRunner = require('./NcnnBatchRunner');
const imageOptimizer = require('./imageOptimizer');

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SAFE_GPU_ID_RE = /^-?\d+(?:,-?\d+)*$/;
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

function isUnsafeParentSymlink(dirPath) {
  if (hasUnsafeParentDir(dirPath)) return true;
  if (!isSymlinkPath(dirPath)) return false;
  if (process.platform === 'darwin' || os.type() === 'Darwin') {
    const resolved = path.resolve(dirPath);
    if (resolved === '/tmp' || resolved === '/var' || resolved === '/etc') return false;
  }
  return true;
}

function isRegularNonSymlinkFile(p) {
  try {
    if (hasUnsafeParentDir(p)) return false;
    const st = fs.lstatSync(p);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function ensureSafeDirSync(dirPath, errMsg = 'Refusing to process symlinked or non-directory path') {
  if (isUnsafeParentSymlink(dirPath)) {
    throw new Error(errMsg);
  }
  let st = null;
  try {
    st = fs.lstatSync(dirPath);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  if (st) {
    if (st.isSymbolicLink()) {
      if (!fs.statSync(dirPath).isDirectory()) throw new Error(errMsg);
    } else if (!st.isDirectory()) {
      throw new Error(errMsg);
    }
    return;
  }
  fs.mkdirSync(dirPath, { recursive: true });
  if (isUnsafeParentSymlink(dirPath)) {
    throw new Error(errMsg);
  }
  const created = fs.lstatSync(dirPath);
  if (!created.isSymbolicLink() && !created.isDirectory()) {
    throw new Error(errMsg);
  }
}

class UpscaleEngine {
  /**
   * @param {string} resourcesPath — process.resourcesPath (packaged) or project resources/ (dev)
   * @param {string} userDataPath — app.getPath('userData') for model storage
   */
  constructor(resourcesPath, userDataPath) {
    this._binaryManager = new BinaryManager(resourcesPath, userDataPath);
    this._userDataPath = userDataPath || '';
    this._cancelled = false;
    this._childProcess = null;
    this._preparedEngines = new Set();
    this._ncnnBatchRunner = new NcnnBatchRunner(this._binaryManager);
  }

  /**
   * Get hardware acceleration metadata for current OS/architecture.
   * @returns {{ platform: string, arch: string, isAppleSilicon: boolean, hasCoreML: boolean, activeEngine: string, label: string, availableEngines: Array<{ id: string, label: string }> }}
   */
  getHardwareAccelerationInfo() {
    const isMacArm = process.platform === 'darwin' && process.arch === 'arm64';
    const availableEngines = [
      { id: 'ncnn', label: 'GPU Vulkan / Metal (NCNN Batch)' },
    ];

    return {
      platform: process.platform,
      arch: process.arch,
      isAppleSilicon: isMacArm,
      hasCoreML: false,
      activeEngine: 'ncnn',
      label: 'GPU Vulkan / Metal (NCNN Batch)',
      availableEngines,
    };
  }

  isCancelled() {
    return this._cancelled;
  }

  cancel() {
    this._cancelled = true;
    if (this._childProcess && !this._childProcess.killed) {
      try {
        this._childProcess.kill('SIGTERM');
      } catch {
        // Process may already be dead
      }
    }
    this._ncnnBatchRunner?.cancel();
  }

  /**
   * Reset cancel state for a new run.
   */
  reset() {
    this._cancelled = false;
    this._childProcess = null;
  }

  /**
   * Ensure binary has executable permissions & quarantine attribute removed once per engine.
   * @param {string} engineId
   */
  prepareBinary(engineId) {
    if (!engineId || this._preparedEngines.has(engineId)) return;
    this._binaryManager.ensureExecutable(engineId);
    this._binaryManager.removeQuarantine(engineId);
    this._preparedEngines.add(engineId);
  }

  /**
   * Parse percentage from NCNN carriage-return chunk.
   * @param {string} chunk
   * @returns {number|null} 0-100 or null if no percentage found
   */
  parseProgressChunk(chunk) {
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
   * Resolve the model directory/name argument for the engine CLI.
   * @param {string} engineId
   * @param {string} modelId
   * @returns {{ modelArg: string, modelFlag: string }|null}
   */
  resolveModelArg(engineId, modelId) {
    const model = getModelConfig(modelId);
    if (!model || model.engineId !== engineId) return null;

    if (engineId === 'realesrgan') {
      // realesrgan uses -n <modelName> and -m <modelDir>
      return {
        modelFlag: '-n',
        modelArg: model.modelName,
      };
    }

    // waifu2x and realcugan use -m <modelDirPath>
    const binaryPath = this._binaryManager.resolveBinaryPath(engineId);
    if (!binaryPath) return null;
    const binaryDir = path.dirname(binaryPath);
    const modelDir = path.join(binaryDir, model.modelDirName);

    return {
      modelFlag: '-m',
      modelArg: modelDir,
    };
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
   * Format a user-friendly error message from stderr and exit code,
   * filtering out NCNN benign device capability probe logs.
   * @param {string} stderrData
   * @param {number|null} code
   * @returns {string}
   */
  formatErrorMessage(stderrData, code) {
    const rawLines = (stderrData || '')
      .split(/[\r\n]+/)
      .map((l) => l.trim())
      .filter((l) => {
        if (!l) return false;
        // Filter out NCNN progress percentage lines (e.g. " 25.00%")
        if (/^\d+(\.\d+)?%$/.test(l)) return false;
        // Filter out NCNN Vulkan device diagnostic lines (e.g. "[0 NVIDIA GeForce GTX 1050] queueC=2[8]...")
        if (/^\[\d+\s+[^\]]+\]\s+(queue[A-Z]|fp16|subgroup|int8|bf16|ops)/i.test(l)) return false;
        if (/^\[\d+\s+[^\]]+\]\s*$/i.test(l)) return false;
        return true;
      });
    const uniqueLines = Array.from(new Set(rawLines));
    const cleanStderr = uniqueLines.join('; ');

    let mainError = '';
    if (cleanStderr) {
      mainError = cleanStderr;
    } else {
      // Process crashed or exited without explicit error output on stderr (e.g. GPU out of VRAM, Access Violation)
      if (code === 3221225477 || code === -1073741819) {
        mainError = 'Tiến trình bị sập (Access Violation 0xC0000005) — thường do card đồ họa bị tràn bộ nhớ VRAM hoặc lỗi driver Vulkan.';
      } else if (code === 3221225781 || code === -1073741515) {
        mainError = 'Thiếu thư viện hệ thống (0xC0000135) — thiếu Visual C++ Redistributable hoặc vcomp140.dll.';
      } else if (code !== undefined && code !== null) {
        mainError = `Tiến trình kết thúc với mã lỗi ${code}`;
      } else {
        mainError = 'Tiến trình kết thúc bất thường';
      }
    }

    const hint = ' [Gợi ý: Thử giảm Tile Size (100px/200px), đổi sang GPU khác/CPU trong cài đặt, hoặc chọn model nhẹ hơn như UpRGB/Real-CUGAN SE]';
    return `${mainError}${hint}`;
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
   * Build CLI arguments for the given engine/model/options.
   * @param {Object} opts
   * @returns {string[]}
   */
  buildArgs(opts) {
    if (!opts || typeof opts !== 'object') return [];
    const { engineId, modelId, input, output, scale = 2, denoise = -1, tileSize = 0, gpuId = 'auto' } = opts;
    if (
      typeof input !== 'string'
      || CONTROL_CHAR_RE.test(input)
      || !input.trim()
      || typeof output !== 'string'
      || CONTROL_CHAR_RE.test(output)
      || !output.trim()
      || typeof engineId !== 'string'
      || CONTROL_CHAR_RE.test(engineId)
      || (typeof modelId === 'string' && CONTROL_CHAR_RE.test(modelId))
    ) {
      return [];
    }
    const args = [];
    const engine = getEngineConfig(engineId);
    if (!engine) return args;

    const parsedScale = Number(scale);
    const safeScale = Number.isFinite(parsedScale) ? Math.min(16, Math.max(1, Math.floor(parsedScale))) : 2;
    const parsedDenoise = Number(denoise);
    const safeDenoise = Number.isFinite(parsedDenoise) ? Math.min(3, Math.max(-1, Math.floor(parsedDenoise))) : -1;

    // Normalize paths on Windows
    const normInput = process.platform === 'win32' ? path.normalize(input) : input;
    const normOutput = process.platform === 'win32' ? path.normalize(output) : output;

    // Input / Output
    args.push('-i', normInput, '-o', normOutput);

    // Scale
    args.push('-s', String(safeScale));

    // Engine-specific model & denoise
    if (engineId === 'realesrgan') {
      const model = getModelConfig(modelId);
      if (model?.modelName) {
        args.push('-n', model.modelName);
      }
      // realesrgan: -m is model dir (where .param/.bin live)
      const binaryPath = this._binaryManager.resolveBinaryPath(engineId);
      if (binaryPath) {
        const modelDir = path.join(path.dirname(binaryPath), 'models');
        args.push('-m', process.platform === 'win32' ? path.normalize(modelDir) : modelDir);
      }
    } else if (engineId === 'waifu2x') {
      const model = getModelConfig(modelId);
      if (model?.modelDirName) {
        const binaryPath = this._binaryManager.resolveBinaryPath(engineId);
        if (binaryPath) {
          const modelDir = path.join(path.dirname(binaryPath), model.modelDirName);
          args.push('-m', process.platform === 'win32' ? path.normalize(modelDir) : modelDir);
        }
      }
      // Denoise level
      if (engine.supportsDenoise) {
        args.push('-n', String(safeDenoise));
      }
    } else if (engineId === 'realcugan') {
      const model = getModelConfig(modelId);
      if (model?.modelDirName) {
        const binaryPath = this._binaryManager.resolveBinaryPath(engineId);
        if (binaryPath) {
          const modelDir = path.join(path.dirname(binaryPath), model.modelDirName);
          args.push('-m', process.platform === 'win32' ? path.normalize(modelDir) : modelDir);
        }
      }
      // Denoise level
      if (engine.supportsDenoise) {
        let effectiveDenoise = safeDenoise;
        if (modelId === 'realcugan-nose') {
          effectiveDenoise = 0;
        } else if (modelId === 'realcugan-pro' || safeScale > 2) {
          // realcugan-pro and realcugan-se (3x/4x) only support noise levels -1, 0, and 3
          if (safeDenoise === 1 || safeDenoise === 2) {
            effectiveDenoise = -1; // Fallback to conservative
          }
        }
        args.push('-n', String(effectiveDenoise));
      }
    }

    // Safe tile size calculation to prevent Vulkan OOM / black tiles on large resolutions
    const rawTile = this.getEffectiveTileSize(tileSize, engineId, safeScale);
    const effectiveTile = Number.isFinite(rawTile) ? Math.min(4096, Math.max(0, Math.floor(rawTile))) : 0;
    if (effectiveTile > 0) {
      args.push('-t', String(effectiveTile));
    }

    // Single proc thread: cuts VRAM usage in half on low-VRAM GPUs (waifu2x/cugan/esrgan default to 1:2:2)
    args.push('-j', '1:1:2');

    // GPU id: only pass -g if explicitly specified (not 'auto' and not empty) and numeric
    if (gpuId !== undefined && gpuId !== null && gpuId !== 'auto' && String(gpuId).trim() !== '') {
      const g = String(gpuId).trim();
      if (SAFE_GPU_ID_RE.test(g)) {
        args.push('-g', g);
      }
    }

    return args;
  }

  /**
   * Upscale a single image.
   * @param {Object} opts
   * @returns {Promise<{ success: boolean, outputPath: string, error?: string }>}
   */
  async upscaleImage(opts) {
    if (this._cancelled) {
      return { success: false, outputPath: '', error: 'Cancelled' };
    }
    if (!opts || typeof opts !== 'object') {
      return { success: false, outputPath: '', error: 'Missing upscale options' };
    }

    const { engineId, input: rawInput, output: rawOutput, onFileProgress } = opts;
    if (
      typeof rawInput !== 'string'
      || CONTROL_CHAR_RE.test(rawInput)
      || !rawInput.trim()
      || typeof rawOutput !== 'string'
      || CONTROL_CHAR_RE.test(rawOutput)
      || !rawOutput.trim()
    ) {
      return { success: false, outputPath: '', error: 'Invalid input or output path' };
    }
    const input = rawInput.trim();
    const output = rawOutput.trim();

    // Resolve binary
    const binaryPath = this._binaryManager.resolveBinaryPath(engineId);
    if (!binaryPath) {
      return { success: false, outputPath: '', error: `Unknown engine: ${engineId}` };
    }
    if (!this._binaryManager.isBinaryAvailable(engineId)) {
      return { success: false, outputPath: '', error: `Binary not found: ${binaryPath}` };
    }
    if (
      isSymlinkPath(input)
      || hasUnsafeParentDir(input)
      || isSymlinkPath(output)
      || isUnsafeParentSymlink(path.dirname(output))
      || hasUnsafeParentDir(output)
    ) {
      return { success: false, outputPath: '', error: 'Refusing to process symlinked path' };
    }

    // Ensure executable permission & remove quarantine (macOS) — cached once per engine
    this.prepareBinary(engineId);

    // Ensure output directory exists and is a non-symlink directory
    const outputDir = path.dirname(output);
    try {
      ensureSafeDirSync(outputDir, 'Refusing to process symlinked or non-directory path');
    } catch (dirErr) {
      return { success: false, outputPath: '', error: dirErr.message };
    }

    // Build CLI args
    const args = this.buildArgs({ ...opts, input, output });

    return new Promise((resolve) => {
      const child = spawn(binaryPath, args, {
        cwd: path.dirname(binaryPath),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      this._childProcess = child;
      let stderrData = '';
      let lastPercent = -1;
      let lastEmitTime = 0;

      child.stderr.on('data', (chunk) => {
        const str = chunk.toString();
        stderrData = NcnnBatchRunner.appendBoundedStdio(stderrData, str);
        const percent = this.parseProgressChunk(str);
        if (percent !== null && percent !== lastPercent) {
          lastPercent = percent;
          const now = Date.now();
          if (now - lastEmitTime >= 80 || percent === 100) {
            lastEmitTime = now;
            try {
              onFileProgress?.(percent);
            } catch {}
          }
        }
      });

      child.stdout.on('data', () => {
        // NCNN binaries output progress to stderr, stdout is usually empty
      });

      child.on('error', (err) => {
        this._childProcess = null;
        resolve({ success: false, outputPath: output, error: err.message });
      });

      child.on('close', async (code) => {
        this._childProcess = null;
        if (this._cancelled) {
          resolve({ success: false, outputPath: output, error: 'Cancelled' });
        } else if (code === 0) {
          // Still extract and cache any discovered GPUs from successful runs
          const gpus = this.extractDiscoveredGpus(stderrData);
          if (gpus.length > 0) {
            UpscaleEngine.discoveredGpus = gpus;
          }
          if (!isRegularNonSymlinkFile(output)) {
            const errorMsg = this.formatErrorMessage(stderrData, code) || 'Không thể tạo tệp ảnh đầu ra (lỗi định dạng ảnh gốc hoặc giải mã)';
            resolve({ success: false, outputPath: output, error: errorMsg });
          } else {
            if (opts.compress?.enabled) {
              try {
                const optResult = await imageOptimizer.optimizeUpscaledImage(output, output, opts.compress);
                if (optResult.success || optResult.fallbackCopied) {
                  resolve({
                    success: true,
                    outputPath: output,
                    outputSize: optResult.optimizedBytes,
                    savedPercent: optResult.savedPercent,
                  });
                  return;
                }
              } catch {}
            }
            resolve({ success: true, outputPath: output });
          }
        } else {
          const gpus = this.extractDiscoveredGpus(stderrData);
          if (gpus.length > 0) {
            UpscaleEngine.discoveredGpus = gpus;
          }
          const errorMsg = this.formatErrorMessage(stderrData, code);
          resolve({
            success: false,
            outputPath: output,
            error: errorMsg.length > 600 ? `${errorMsg.slice(0, 600)}...` : errorMsg,
          });
        }
      });
    });
  }

  /**
   * Upscale a batch of images.
   * @param {Object} opts
   * @param {Array<{input: string, output: string}>} opts.images — input/output pairs
   * @param {string} opts.engineId
   * @param {string} opts.modelId
   * @param {number} opts.scale
   * @param {number} opts.denoise
   * @param {number} opts.tileSize
   * @param {string|number} [opts.gpuId='auto']
   * @param {Function} opts.onProgress — (data: { current, total, currentFile, percent, filePercent, status, error, inputPath, outputPath }) => void
   * @returns {Promise<{ completed: number, failed: number, results: Array }>}
   */
  async upscaleBatch(opts) {
    const safeOpts = opts && typeof opts === 'object' ? opts : {};
    const {
      engineId,
      modelId,
      scale,
      denoise,
      tileSize,
      gpuId = 'auto',
      engineMode = 'auto',
      outputFormat = 'original',
      compress = null,
      skipExisting = false,
      useBatchRunner = true,
    } = safeOpts;
    const images = Array.isArray(safeOpts.images) ? safeOpts.images : [];
    const onProgress = typeof safeOpts.onProgress === 'function' ? safeOpts.onProgress : () => {};

    this.reset();
    if (engineId) {
      this.prepareBinary(engineId);
    }
    const total = images.length;
    const results = [];
    let completed = 0;
    let failed = 0;

    // Check which images are already completed vs pending
    const pendingImages = [];
    for (let i = 0; i < images.length; i++) {
      const entry = images[i];
      if (
        !entry
        || typeof entry !== 'object'
        || typeof entry.input !== 'string'
        || CONTROL_CHAR_RE.test(entry.input)
        || !entry.input.trim()
        || typeof entry.output !== 'string'
        || CONTROL_CHAR_RE.test(entry.output)
        || !entry.output.trim()
      ) {
        failed++;
        results.push({ success: false, error: 'Invalid image entry' });
        continue;
      }
      const input = entry.input.trim();
      const output = entry.output.trim();
      if (
        isSymlinkPath(input)
        || hasUnsafeParentDir(input)
        || isSymlinkPath(output)
        || isUnsafeParentSymlink(path.dirname(output))
        || hasUnsafeParentDir(output)
      ) {
        failed++;
        results.push({ success: false, error: 'Refusing to process symlinked path' });
        continue;
      }
      const fileName = path.basename(input);

      if (skipExisting && !isSymlinkPath(output) && fs.existsSync(output)) {
        try {
          let isDir = false;
          try {
            isDir = fs.lstatSync(output).isDirectory();
          } catch {}
          if (!isDir) {
            const stat = fs.statSync(output);
            if (stat && stat.size > 0) {
              completed++;
              results.push({ success: true, skipped: true, input, output, fileName });
              onProgress({
                current: completed,
                total,
                currentFile: fileName,
                inputPath: input,
                outputPath: output,
                percent: Math.round((completed / total) * 100),
                filePercent: 100,
                status: 'skipped',
              });
              continue;
            }
          }
        } catch {}
      }

      pendingImages.push({
        input,
        output,
        fileName,
        absolutePath: input,
        originalIndex: i,
      });
    }

    if (pendingImages.length === 0) {
      return { completed, failed, total, cancelled: this._cancelled, results };
    }

    // Attempt high-speed batch runner if enabled and multiple files (or single file batch)
    if (useBatchRunner && pendingImages.length >= 1) {
      const targetOutputDir = path.dirname(pendingImages[0].output);
      const binaryPath = this._binaryManager.resolveBinaryPath(engineId);
      const hasNcnnBinary = Boolean(binaryPath) && !isSymlinkPath(binaryPath) && fs.existsSync(binaryPath);

      // High-speed NCNN batch directory runner (loads model once, multi-threaded pipelines)
      if (hasNcnnBinary) {
        try {
          let modelDir = null;
          let modelName = null;
          const model = getModelConfig(modelId);
          if (engineId === 'realesrgan') {
            modelName = model?.modelName;
            modelDir = path.join(path.dirname(binaryPath), 'models');
          } else if (model?.modelDirName) {
            modelDir = path.join(path.dirname(binaryPath), model.modelDirName);
          }

          const ncnnResult = await this._ncnnBatchRunner.upscaleBatch(pendingImages, {
            binaryPath,
            engineId,
            modelId,
            modelDir,
            modelName,
            scale,
            denoise,
            tileSize,
            gpuId,
            outputFormat,
            compress,
            outputDir: targetOutputDir,
            onProgress: (p) => {
              const currentCompleted = completed + (p.current || 0);
              const overallPercent = Math.min(100, Math.round((currentCompleted / total) * 100));
              onProgress({
                ...p,
                current: currentCompleted,
                total,
                percent: overallPercent,
                filePercent: p.filePercent !== undefined ? p.filePercent : 100,
                status: p.status || 'processing',
              });
            },
          });

          if (ncnnResult.success) {
            completed += ncnnResult.processedCount;
            for (const item of pendingImages) {
              results.push({ success: true, input: item.input, output: item.output, fileName: item.fileName });
            }
            return { completed, failed, total, cancelled: this._cancelled, results };
          }
        } catch {
          // Fall back to per-image loop
        }
      }
    }

    // 3. Fallback per-image loop
    for (let i = 0; i < pendingImages.length; i++) {
      if (this._cancelled) break;

      const { input, output, fileName } = pendingImages[i];
      const curIndex = completed + i;

      onProgress({
        current: curIndex + 1,
        total,
        currentFile: fileName,
        inputPath: input,
        outputPath: output,
        percent: Math.round((curIndex / total) * 100),
        filePercent: 0,
        status: 'processing',
      });

      const result = await this.upscaleImage({
        engineId,
        modelId,
        input,
        output,
        scale,
        denoise,
        tileSize,
        gpuId,
        compress,
        onFileProgress: (filePercent) => {
          onProgress({
            current: curIndex + 1,
            total,
            currentFile: fileName,
            inputPath: input,
            outputPath: output,
            percent: Math.min(100, Math.round(((curIndex + (filePercent / 100)) / total) * 100)),
            filePercent,
            status: 'processing',
          });
        },
      });

      results.push({ ...result, input, fileName });
      if (result.success) {
        completed++;
      } else {
        failed++;
      }

      onProgress({
        current: curIndex + 1,
        total,
        currentFile: fileName,
        inputPath: input,
        outputPath: output,
        percent: Math.round(((curIndex + 1) / total) * 100),
        filePercent: 100,
        status: result.success ? 'done' : 'error',
        error: result.error,
      });
    }

    return { completed, failed, total, cancelled: this._cancelled, results };
  }
}

module.exports = { UpscaleEngine };
