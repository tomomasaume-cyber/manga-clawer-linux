'use strict';

/**
 * Check if sharp is available and try to install if missing (Windows only)
 */

const { execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');

let sharpChecked = false;
let sharpAvailable = false;
let installInFlight = null;

function resetSharpCache() {
  sharpChecked = false;
  sharpAvailable = false;
}

function defaultRequireSharp() {
  return require('sharp');
}

function defaultResolveSharp() {
  return require.resolve('sharp');
}

function defaultGetUserDataDir() {
  return require('electron').app.getPath('userData');
}

function defaultRunNpmInstall(args, options) {
  const npmBin = options && options.platform === 'win32' ? 'npm.cmd' : 'npm';
  return execFileSync(npmBin, args, {
    cwd: options.cwd,
    stdio: 'pipe',
    timeout: 120000,
    windowsHide: true,
    shell: options && options.platform === 'win32',
  });
}

function isValidAppRoot(appRoot) {
  if (typeof appRoot !== 'string' || !appRoot.trim() || appRoot.includes('\0')) {
    return false;
  }
  const normalized = path.resolve(appRoot);
  if (normalized.toLowerCase().includes('.asar')) {
    return false;
  }
  try {
    const pkgStat = fs.lstatSync(path.join(normalized, 'package.json'));
    return pkgStat.isFile() && !pkgStat.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Check if sharp module is available
 * @returns {boolean}
 */
function isSharpAvailable(requireSharp = defaultRequireSharp) {
  if (sharpChecked) return sharpAvailable;

  try {
    const sharp = requireSharp();
    if (typeof sharp !== 'function') {
      sharpAvailable = false;
      sharpChecked = true;
      return false;
    }
    if (typeof sharp.cache === 'function') {
      sharp.cache(false);
    }
    sharpAvailable = true;
    sharpChecked = true;
    return true;
  } catch {
    sharpAvailable = false;
    sharpChecked = true;
    return false;
  }
}

function hasUnsafeParentDir(targetPath) {
  let cur = path.dirname(path.resolve(targetPath));
  while (true) {
    try {
      const st = fs.lstatSync(cur);
      return st.isSymbolicLink() || !st.isDirectory();
    } catch (err) {
      if (err && err.code !== 'ENOENT') return true;
      const parent = path.dirname(cur);
      if (parent === cur) return false;
      cur = parent;
    }
  }
}

async function runWindowsSharpInstall(options = {}) {
  const platform = options.platform !== undefined ? options.platform : process.platform;
  const requireSharp = typeof options.requireSharp === 'function' ? options.requireSharp : defaultRequireSharp;
  const resolveSharp = typeof options.resolveSharp === 'function' ? options.resolveSharp : defaultResolveSharp;
  const getUserDataDir = typeof options.getUserDataDir === 'function' ? options.getUserDataDir : defaultGetUserDataDir;
  const runNpmInstall = typeof options.runNpmInstall === 'function' ? options.runNpmInstall : defaultRunNpmInstall;
  const appRoot = options.appRoot !== undefined ? options.appRoot : path.join(__dirname, '../../..');

  // Only on Windows
  if (platform !== 'win32') return false;

  // Already available
  if (isSharpAvailable(requireSharp)) return true;

  // Validate appRoot (refuse .asar or missing package.json)
  if (!isValidAppRoot(appRoot)) {
    return false;
  }

  let userDataDir;
  try {
    userDataDir = getUserDataDir();
  } catch {
    return false;
  }

  if (
    typeof userDataDir !== 'string' ||
    /[\u0000-\u001f\u007f]/.test(userDataDir) ||
    !userDataDir.trim()
  ) {
    return false;
  }

  const resolvedUserDataDir = path.resolve(userDataDir.trim());
  if (hasUnsafeParentDir(resolvedUserDataDir)) {
    return false;
  }
  try {
    const dirSt = fs.lstatSync(resolvedUserDataDir);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
      return false;
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') return false;
  }

  // Check if we already tried (don't retry every time) and reject symlinks
  const flagFile = path.join(resolvedUserDataDir, '.sharp-install-attempted');
  try {
    const st = fs.lstatSync(flagFile);
    if (st.isSymbolicLink() || st.isFile() || st.isDirectory()) {
      console.log('[Sharp] Already attempted install or unsafe flag entry, skipping');
      return false;
    }
  } catch {
    // Flag does not exist yet
  }

  console.log('[Sharp] Not found on Windows, attempting auto-install...');

  try {
    fs.mkdirSync(resolvedUserDataDir, { recursive: true });
    const postDirSt = fs.lstatSync(resolvedUserDataDir);
    if (postDirSt.isSymbolicLink() || !postDirSt.isDirectory()) {
      return false;
    }
    // Atomic exclusive creation prevents race & symlink overwrite
    fs.writeFileSync(flagFile, new Date().toISOString(), { flag: 'wx', mode: 0o600 });

    console.log('[Sharp] Running: npm install --no-audit --no-fund sharp');
    runNpmInstall(['install', '--no-audit', '--no-fund', 'sharp'], {
      cwd: path.resolve(appRoot),
      platform,
    });

    console.log('[Sharp] Install completed, checking availability...');

    try {
      const resolved = resolveSharp();
      if (resolved && require.cache) {
        delete require.cache[resolved];
      }
    } catch {
      // Ignore resolve errors; still reset availability cache below
    } finally {
      resetSharpCache();
    }

    if (isSharpAvailable(requireSharp)) {
      console.log('[Sharp] Successfully installed and loaded');
      return true;
    }
    console.log('[Sharp] Install completed but module still not available');
    return false;
  } catch (e) {
    console.error('[Sharp] Auto-install failed:', e && e.message ? e.message : String(e));
    return false;
  }
}

/**
 * Try to install sharp for Windows (one-time auto-fix)
 * Only runs on Windows when sharp is missing
 */
async function tryInstallSharpForWindows(options = {}) {
  const hasCustomOptions = options && typeof options === 'object' && Object.keys(options).length > 0;
  if (!hasCustomOptions && installInFlight) {
    return installInFlight;
  }
  const job = runWindowsSharpInstall(options);
  if (!hasCustomOptions) {
    installInFlight = job.finally(() => {
      installInFlight = null;
    });
    return installInFlight;
  }
  return job;
}

/**
 * Get sharp module or null if not available
 * @returns {object|null}
 */
function getSharp() {
  if (!isSharpAvailable()) return null;
  try {
    const s = require('sharp');
    if (typeof s !== 'function') {
      sharpAvailable = false;
      return null;
    }
    if (typeof s.cache === 'function') {
      s.cache(false);
    }
    return s;
  } catch {
    sharpAvailable = false;
    return null;
  }
}

module.exports = {
  isSharpAvailable,
  tryInstallSharpForWindows,
  getSharp,
  resetSharpCache,
};
