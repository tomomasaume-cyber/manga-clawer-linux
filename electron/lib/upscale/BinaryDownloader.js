/**
 * BinaryDownloader — Downloads NCNN-Vulkan upscale binaries from GitHub releases.
 *
 * Works in both dev (via scripts) and packaged Electron (main process fallback),
 * downloading to resources/upscale or userData/upscale using Node's https & extract-zip.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { safeExtractZip } = require('../extras/safeExtractZip');

const MAX_REDIRECTS = 10;
const REQUEST_TIMEOUT_MS = 60000;
const MAX_DOWNLOAD_BYTES = 300 * 1024 * 1024;
const MAX_WALK_DEPTH = 10;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const DARWIN_SYSTEM_SYMLINK_PARENTS = new Set(['/var', '/tmp', '/etc']);
const ALLOWED_GITHUB_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'objects-origin.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
  'codeload.github.com',
]);

function isSymlinkSync(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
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

function isAllowedGithubUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || CONTROL_CHAR_RE.test(rawUrl)) return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      parsed.protocol === 'https:' &&
      !parsed.username &&
      !parsed.password &&
      (!parsed.port || parsed.port === '443') &&
      ALLOWED_GITHUB_HOSTS.has(parsed.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

const ENGINES = [
  {
    id: 'waifu2x',
    repo: 'nihui/waifu2x-ncnn-vulkan',
    binaryName: 'waifu2x-ncnn-vulkan',
    assets: {
      'win-x64': 'windows',
      'mac-x64': 'macos',
      'mac-arm64': 'macos',
      'linux-x64': ['linux', 'ubuntu'],
    },
  },
  {
    id: 'realesrgan',
    repo: 'xinntao/Real-ESRGAN',
    binaryName: 'realesrgan-ncnn-vulkan',
    assets: {
      'win-x64': 'windows',
      'mac-x64': 'macos',
      'mac-arm64': 'macos',
      'linux-x64': ['linux', 'ubuntu'],
    },
  },
  {
    id: 'realcugan',
    repo: 'nihui/realcugan-ncnn-vulkan',
    binaryName: 'realcugan-ncnn-vulkan',
    assets: {
      'win-x64': 'windows',
      'mac-x64': 'macos',
      'mac-arm64': 'macos',
      'linux-x64': ['linux', 'ubuntu'],
    },
  },
];

function getPlatformDir() {
  const platform = process.platform;
  const arch = process.arch;
  if (platform === 'win32') return 'win-x64';
  if (platform === 'darwin') return arch === 'arm64' ? 'mac-arm64' : 'mac-x64';
  return `${platform}-${arch}`;
}

function httpsGet(url, redirectCount = 0, maxBytes = MAX_DOWNLOAD_BYTES) {
  return new Promise((resolve, reject) => {
    if (redirectCount > MAX_REDIRECTS) {
      return reject(new Error(`Too many redirects for ${url}`));
    }
    if (!isAllowedGithubUrl(url)) {
      return reject(new Error(`Untrusted or non-HTTPS download URL: ${url}`));
    }

    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err || 'Request failed')));
    };
    const succeed = (buf) => {
      if (settled) return;
      settled = true;
      resolve(buf);
    };

    const options = { headers: { 'User-Agent': 'manga-crawler-downloader' } };
    const req = https.get(url, options, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume?.();
        const rawLocation = String(res.headers.location);
        if (/[\u0000-\u001f\u007f]/.test(rawLocation)) {
          return fail(new Error('Invalid redirect URL'));
        }
        let nextUrl;
        try {
          nextUrl = new URL(rawLocation, url).href;
        } catch {
          return fail(new Error(`Invalid redirect URL: ${rawLocation}`));
        }
        httpsGet(nextUrl, redirectCount + 1, maxBytes).then(succeed, fail);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume?.();
        return fail(new Error(`HTTP ${res.statusCode} for ${url}`));
      }
      const parsedLen = Number.parseInt(res.headers['content-length'] || '0', 10);
      if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
        res.resume?.();
        return fail(new Error(`Download exceeds maximum allowed size (${maxBytes} bytes)`));
      }
      const chunks = [];
      let receivedBytes = 0;
      res.on('data', (chunk) => {
        if (settled) return;
        receivedBytes += chunk.length;
        if (receivedBytes > maxBytes) {
          fail(new Error(`Download exceeds maximum allowed size (${maxBytes} bytes)`));
          res.destroy?.();
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => succeed(Buffer.concat(chunks)));
      res.on('error', fail);
    });
    req.on('error', fail);
    req.setTimeout?.(REQUEST_TIMEOUT_MS, () => {
      req.destroy?.();
      fail(new Error(`Request timeout for ${url}`));
    });
  });
}

async function fetchLatestRelease(repo) {
  const url = `https://api.github.com/repos/${repo}/releases`;
  const data = await httpsGet(url);
  const list = JSON.parse(data.toString());
  if (Array.isArray(list)) {
    const withAssets = list.find((r) => r.assets && r.assets.length > 0);
    if (withAssets) return withAssets;
  }
  return Array.isArray(list) ? list[0] || null : null;
}

function findBinaryInDir(dir, binaryName) {
  if (
    typeof dir !== 'string' ||
    CONTROL_CHAR_RE.test(dir) ||
    !dir.trim() ||
    typeof binaryName !== 'string' ||
    CONTROL_CHAR_RE.test(binaryName) ||
    !binaryName.trim()
  ) {
    return null;
  }
  const cleanDir = dir.trim();
  const cleanBinaryName = binaryName.trim();
  if (hasUnsafeParentDir(cleanDir)) return null;
  try {
    const rootStat = fs.lstatSync(cleanDir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
  } catch {
    return null;
  }
  const ext = cleanBinaryName.endsWith('.exe') ? '' : (process.platform === 'win32' ? '.exe' : '');
  const targetName = cleanBinaryName + ext;

  function walk(d, depth) {
    if (depth > MAX_WALK_DEPTH) return null;
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of entries) {
      if (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()) continue;
      const fullPath = path.join(d, entry.name);
      let entryStat;
      try {
        entryStat = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (entryStat.isSymbolicLink()) continue;
      if (entryStat.isDirectory()) {
        const found = walk(fullPath, depth + 1);
        if (found) return found;
      } else if (
        entryStat.isFile() &&
        (entry.name === targetName || entry.name === cleanBinaryName || entry.name === cleanBinaryName + '.exe')
      ) {
        return fullPath;
      }
    }
    return null;
  }

  return walk(cleanDir, 0);
}

/**
 * Download and install an engine binary into target upscale directory.
 *
 * @param {string} engineId — 'waifu2x' | 'realesrgan' | 'realcugan'
 * @param {Object} [options]
 * @param {string} [options.destRoot] — base upscale dir (contains win-x64, mac-arm64, etc.)
 * @param {string} [options.platform] — target platform name (e.g. 'win-x64')
 * @param {boolean} [options.force] — overwrite existing files
 * @param {Function} [options.onLog] — log callback
 * @returns {Promise<{ ok: boolean, binaryPath?: string, error?: string, skipped?: boolean }>}
 */
async function downloadEngine(engineId, options = {}) {
  const engine = ENGINES.find((e) => e.id === engineId);
  if (!engine) {
    return { ok: false, error: `Unknown engine ID: ${engineId}` };
  }

  const safeOpts = options && typeof options === 'object' ? options : {};
  const platform = safeOpts.platform || getPlatformDir();
  const assetKeyword = engine.assets[platform];
  if (!assetKeyword) {
    return { ok: false, error: `No asset keyword for platform: ${platform}` };
  }

  const rawDestRoot = safeOpts.destRoot !== undefined
    ? safeOpts.destRoot
    : path.join(__dirname, '..', '..', '..', 'resources', 'upscale');
  if (typeof rawDestRoot !== 'string' || CONTROL_CHAR_RE.test(rawDestRoot) || !rawDestRoot.trim()) {
    return { ok: false, error: 'Invalid destRoot' };
  }
  const destRoot = rawDestRoot.trim();
  const platformDir = path.join(destRoot, platform);
  const onLog = typeof safeOpts.onLog === 'function' ? safeOpts.onLog : console.log;

  try {
    ensureSafeDirSync(destRoot, 'Refusing to install binary into symlinked path');
    ensureSafeDirSync(platformDir, 'Refusing to install binary into symlinked path');
  } catch (dirErr) {
    return { ok: false, error: dirErr.message };
  }

  const ext = platform.startsWith('win') ? '.exe' : '';
  const binaryDest = path.join(platformDir, `${engine.binaryName}${ext}`);
  if (isSymlinkSync(binaryDest)) {
    return { ok: false, error: 'Refusing to overwrite symlinked binary' };
  }

  // Check if binary and required DLLs already exist
  const isWin = platform.startsWith('win');
  const dllCheck = isWin ? fs.existsSync(path.join(platformDir, 'vcomp140.dll')) : true;

  if (fs.existsSync(binaryDest) && dllCheck && !safeOpts.force) {
    onLog(`[BinaryDownloader] Already installed: ${binaryDest}`);
    return { ok: true, binaryPath: binaryDest, skipped: true };
  }

  const tmpDir = path.join(destRoot, '.tmp');
  try {
    ensureSafeDirSync(tmpDir, 'Refusing to use symlinked temporary directory');
  } catch (dirErr) {
    return { ok: false, error: dirErr.message };
  }

  let tmpFile = null;
  let extractDir = null;

  try {
    onLog(`[BinaryDownloader] Fetching release metadata for ${engine.repo}...`);
    const release = await fetchLatestRelease(engine.repo);
    if (!release || !release.assets) {
      throw new Error(`No release assets found for ${engine.repo}`);
    }

    // Một nền tảng có thể có nhiều tên gói (vd. waifu2x đổi 'ubuntu' → 'linux' từ 2025).
    const keywords = (Array.isArray(assetKeyword) ? assetKeyword : [assetKeyword]).map((k) => String(k).toLowerCase());
    const asset = release.assets.find((a) => {
      const name = String(a?.name || '').toLowerCase();
      return keywords.some((k) => name.includes(k)) && (name.endsWith('.zip') || name.endsWith('.tar.gz'));
    });

    if (!asset) {
      throw new Error(`No matching archive for "${assetKeyword}" in ${engine.repo}`);
    }

    const rawAssetName = typeof asset.name === 'string' ? asset.name : '';
    const safeAssetName = path.basename(rawAssetName);
    if (!safeAssetName || safeAssetName !== rawAssetName || safeAssetName.includes('..') || CONTROL_CHAR_RE.test(rawAssetName)) {
      throw new Error(`Invalid release asset filename: ${rawAssetName}`);
    }

    tmpFile = path.join(tmpDir, safeAssetName);
    onLog(`[BinaryDownloader] Downloading ${safeAssetName} (${(asset.size / 1024 / 1024).toFixed(1)} MB)...`);
    const data = await httpsGet(asset.browser_download_url);
    fs.writeFileSync(tmpFile, data, { flag: 'wx', mode: 0o600 });

    extractDir = path.join(tmpDir, `${engine.id}_extract_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`);
    if (fs.existsSync(extractDir)) fs.rmSync(extractDir, { recursive: true, force: true });
    ensureSafeDirSync(extractDir, 'Refusing to extract into symlinked directory');

    onLog(`[BinaryDownloader] Extracting archive...`);
    await safeExtractZip(tmpFile, { dir: path.resolve(extractDir) });

    const binaryFound = findBinaryInDir(extractDir, engine.binaryName);
    if (!binaryFound) {
      throw new Error(`Binary "${engine.binaryName}" not found in extracted archive`);
    }
    const foundStat = fs.lstatSync(binaryFound);
    if (foundStat.isSymbolicLink() || !foundStat.isFile()) {
      throw new Error(`Refusing symlinked extracted binary "${engine.binaryName}"`);
    }
    if (isSymlinkSync(binaryDest)) {
      throw new Error('Refusing to overwrite symlinked binary');
    }

    fs.copyFileSync(binaryFound, binaryDest);
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(binaryDest, '755');
      } catch (_) {}
    }
    onLog(`[BinaryDownloader] Installed binary: ${binaryDest}`);

    // Copy model directories and DLL dependencies alongside binary
    const binarySourceDir = path.dirname(binaryFound);
    const entries = fs.readdirSync(binarySourceDir, { withFileTypes: true });
    for (const entry of entries) {
      if (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()) continue;
      if (entry.isDirectory() && entry.name.startsWith('models')) {
        const srcModelDir = path.join(binarySourceDir, entry.name);
        const destModelDir = path.join(platformDir, entry.name);
        if (isSymlinkSync(destModelDir)) continue;
        if (!fs.existsSync(destModelDir) || safeOpts.force) {
          fs.cpSync(srcModelDir, destModelDir, { recursive: true });
          onLog(`[BinaryDownloader] Copied models: ${entry.name}`);
        }
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.dll')) {
        const srcDll = path.join(binarySourceDir, entry.name);
        const destDll = path.join(platformDir, entry.name);
        if (isSymlinkSync(destDll)) continue;
        fs.copyFileSync(srcDll, destDll);
        onLog(`[BinaryDownloader] Copied DLL: ${entry.name}`);
      }
    }

    return { ok: true, binaryPath: binaryDest };
  } catch (err) {
    const message = err?.message || String(err);
    onLog(`[BinaryDownloader] Error downloading ${engine.id}: ${message}`);
    return { ok: false, error: message };
  } finally {
    try {
      if (tmpFile && fs.existsSync(tmpFile)) fs.rmSync(tmpFile, { force: true });
      if (extractDir && fs.existsSync(extractDir)) fs.rmSync(extractDir, { recursive: true, force: true });
    } catch (_) {}
  }
}

module.exports = {
  ENGINES,
  getPlatformDir,
  downloadEngine,
  findBinaryInDir,
  httpsGet,
  isAllowedGithubUrl,
  MAX_DOWNLOAD_BYTES,
  MAX_WALK_DEPTH,
};
