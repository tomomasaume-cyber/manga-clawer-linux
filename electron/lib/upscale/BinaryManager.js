'use strict';

/**
 * BinaryManager — Resolves NCNN-Vulkan binary paths based on OS/arch.
 *
 * Binaries are bundled in extraResources:
 *   {resourcesPath}/upscale/{platform-dir}/{binary-name}[.exe]
 *
 * Platform dirs: win-x64, mac-x64, mac-arm64, linux-x64
 */
const path = require('path');
const fs = require('fs');
const { getEngineConfig } = require('./engineConfigs');

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SAFE_BINARY_NAME_RE = /^[A-Za-z0-9._-]+$/;

function isSafeBinaryName(name) {
  return typeof name === 'string' && SAFE_BINARY_NAME_RE.test(name) && name !== '.' && name !== '..';
}

function isPathWithinBase(baseDir, candidatePath) {
  if (typeof baseDir !== 'string' || !baseDir || typeof candidatePath !== 'string' || !candidatePath) return false;
  const resolvedBase = path.resolve(baseDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedBase, resolvedCandidate);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function hasSymlinkWithinBase(baseDir, filePath) {
  const resolvedBase = path.resolve(baseDir);
  let current = path.resolve(filePath);
  while (current !== resolvedBase) {
    let st;
    try {
      st = fs.lstatSync(current);
    } catch {
      return true;
    }
    if (st.isSymbolicLink()) return true;
    const parent = path.dirname(current);
    if (parent === current) return true;
    current = parent;
  }
  try {
    return fs.lstatSync(resolvedBase).isSymbolicLink();
  } catch {
    return true;
  }
}

function isExistingFile(filePath, baseDir = null) {
  if (typeof filePath !== 'string' || !filePath || CONTROL_CHAR_RE.test(filePath)) return false;
  if (baseDir && !isPathWithinBase(baseDir, filePath)) return false;
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    if (baseDir && hasSymlinkWithinBase(baseDir, filePath)) return false;
    return true;
  } catch {
    return false;
  }
}

class BinaryManager {
  /**
   * @param {string} resourcesPath — process.resourcesPath in packaged app,
   *   or path to project root's resources/ in dev mode
   * @param {string} [userDataPath] — app.getPath('userData') for dynamic download fallback
   */
  constructor(resourcesPath, userDataPath) {
    if (typeof resourcesPath === 'string' && CONTROL_CHAR_RE.test(resourcesPath)) {
      throw new Error('Invalid resourcesPath');
    }
    if (typeof userDataPath === 'string' && CONTROL_CHAR_RE.test(userDataPath)) {
      throw new Error('Invalid userDataPath');
    }
    this._resourcesPath = typeof resourcesPath === 'string' ? resourcesPath.trim() : '';
    this._userDataPath = typeof userDataPath === 'string' ? userDataPath.trim() : '';
  }

  /**
   * Determine platform directory name for current OS/arch.
   * @returns {string} e.g. 'win-x64', 'mac-x64', 'mac-arm64'
   */
  getPlatformDir() {
    const platform = process.platform;
    const arch = process.arch;
    if (platform === 'win32') return 'win-x64';
    if (platform === 'darwin') return arch === 'arm64' ? 'mac-arm64' : 'mac-x64';
    // Linux: linux-x64 (NCNN-Vulkan bản 'ubuntu')
    return `${platform}-${arch}`;
  }

  _findExistingBinary(engineId) {
    if (typeof engineId !== 'string' || !engineId || CONTROL_CHAR_RE.test(engineId)) {
      return { cfg: null, found: null, fallback: null };
    }
    const cfg = getEngineConfig(engineId);
    if (!cfg || !isSafeBinaryName(cfg.binaryName)) {
      return { cfg: null, found: null, fallback: null };
    }

    try {
      const { defaultExtrasManager } = require('../extras/ExtrasManager');
      const extrasPath = defaultExtrasManager.getUpscaleBinaryPath(cfg.binaryName);
      if (typeof extrasPath === 'string' && path.isAbsolute(extrasPath) && isExistingFile(extrasPath)) {
        return { cfg, found: extrasPath, fallback: extrasPath };
      }
    } catch {}

    const dir = this.getPlatformDir();
    const ext = process.platform === 'win32' ? '.exe' : '';
    const binaryFile = `${cfg.binaryName}${ext}`;

    const candidates = [
      { candidate: path.join(this._resourcesPath, 'upscale', dir, binaryFile), base: this._resourcesPath || null },
      { candidate: path.join(this._resourcesPath, 'resources', 'upscale', dir, binaryFile), base: this._resourcesPath || null },
    ];

    if (this._userDataPath) {
      candidates.push(
        { candidate: path.join(this._userDataPath, 'upscale', dir, binaryFile), base: this._userDataPath },
        { candidate: path.join(this._userDataPath, 'resources', 'upscale', dir, binaryFile), base: this._userDataPath },
      );
    }

    for (const { candidate, base } of candidates) {
      if (isExistingFile(candidate, base)) {
        return { cfg, found: candidate, fallback: candidates[0].candidate };
      }
    }

    return { cfg, found: null, fallback: candidates[0].candidate };
  }

  /**
   * Resolve full path to engine binary.
   * @param {string} engineId — 'waifu2x' | 'realesrgan' | 'realcugan'
   * @returns {string|null} absolute path, or null if engine unknown
   */
  resolveBinaryPath(engineId) {
    const { cfg, found, fallback } = this._findExistingBinary(engineId);
    if (!cfg) return null;
    return found || fallback;
  }

  /**
   * Check if engine binary exists on disk.
   * @param {string} engineId
   * @returns {boolean}
   */
  isBinaryAvailable(engineId) {
    return Boolean(this._findExistingBinary(engineId).found);
  }

  /**
   * Ensure binary has execute permission (macOS/Linux).
   * No-op on Windows.
   * @param {string} engineId
   * @returns {boolean} true if successful
   */
  ensureExecutable(engineId) {
    if (process.platform === 'win32') return true;
    const p = this._findExistingBinary(engineId).found;
    if (!p || !isExistingFile(p)) return false;
    try {
      fs.chmodSync(p, 0o755);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Remove macOS quarantine attribute (Gatekeeper).
   * @param {string} engineId
   * @returns {boolean}
   */
  removeQuarantine(engineId) {
    if (process.platform !== 'darwin') return true;
    const p = this._findExistingBinary(engineId).found;
    if (!p || !isExistingFile(p)) return false;
    try {
      const { execFileSync } = require('child_process');
      try {
        execFileSync('xattr', ['-d', 'com.apple.quarantine', '--', p], { stdio: 'ignore', timeout: 5000 });
      } catch {
        /* quarantine attribute absent or not removable */
      }
      return true;
    } catch {
      return false;
    }
  }
}

module.exports = { BinaryManager };
