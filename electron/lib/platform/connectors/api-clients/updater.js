/**
 * Auto-updater: kiểm tra phiên bản qua GitHub Releases API, rồi tải file cài đặt.
 */
'use strict';

const crypto = require('crypto');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { app, shell } = require('electron');

const GITHUB_REPO = 'suutamebooktruyentranh2025-hub/manga-crawler-pc-releases';
const GITHUB_LATEST_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
const GITHUB_RELEASES_PAGE = `https://github.com/${GITHUB_REPO}/releases/latest`;
const MAX_RELEASE_JSON_BYTES = 2 * 1024 * 1024;
const MAX_INSTALLER_BYTES = 1024 * 1024 * 1024;
const MAX_FILENAME_LENGTH = 200;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_RESERVED_STEM_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const ALLOWED_API_HOSTS = new Set(['api.github.com']);
const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'objects-origin.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
  'codeload.github.com',
]);
const ALLOWED_INSTALLER_EXT_RE = /\.(exe|dmg|appimage|deb)$/i;

function isSymlinkOnDisk(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function getUpdateTempDir() {
  return path.join(app.getPath('temp'), 'manga-crawler-update');
}

function isTrustedGitHubUrl(rawUrl, { allowCdn = false } = {}) {
  if (typeof rawUrl !== 'string' || CONTROL_CHAR_RE.test(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password || parsed.port) return false;
    const host = String(parsed.hostname || '').toLowerCase();
    return allowCdn ? ALLOWED_DOWNLOAD_HOSTS.has(host) : ALLOWED_API_HOSTS.has(host);
  } catch {
    return false;
  }
}

function resolveSafeUpdateFilePath(tempDir, filename) {
  if (typeof filename !== 'string' || CONTROL_CHAR_RE.test(filename)) {
    throw new Error('Tên tệp cập nhật không hợp lệ');
  }
  const name = filename.trim();
  const stem = path.basename(name, path.extname(name));
  if (
    !name
    || name.length > MAX_FILENAME_LENGTH
    || name.includes('\0')
    || name.includes('/')
    || name.includes('\\')
    || name === '.'
    || name === '..'
    || WINDOWS_RESERVED_STEM_RE.test(stem)
    || !ALLOWED_INSTALLER_EXT_RE.test(name)
  ) {
    throw new Error('Tên tệp cập nhật không hợp lệ');
  }
  const rootAbs = path.resolve(String(tempDir || ''));
  const destAbs = path.resolve(rootAbs, name);
  const rel = path.relative(rootAbs, destAbs);
  if (rel !== name) {
    throw new Error('Tên tệp cập nhật không hợp lệ');
  }
  return destAbs;
}

function validateUpdateInstallerPath(filePath, tempDir = getUpdateTempDir(), platform = process.platform) {
  if (typeof filePath !== 'string' || CONTROL_CHAR_RE.test(filePath)) {
    throw new Error('Đường dẫn tệp cài đặt không hợp lệ');
  }
  const raw = filePath.trim();
  if (!raw || raw.includes('\0')) {
    throw new Error('Đường dẫn tệp cài đặt không hợp lệ');
  }
  const rootAbs = path.resolve(tempDir);
  const targetAbs = path.resolve(raw);
  const rel = path.relative(rootAbs, targetAbs);
  if (
    !rel
    || rel === '.'
    || rel === '..'
    || rel.includes(path.sep)
    || rel.includes('/')
    || rel.includes('\\')
    || !ALLOWED_INSTALLER_EXT_RE.test(rel)
  ) {
    throw new Error('Tệp cài đặt nằm ngoài thư mục cập nhật');
  }
  const lower = rel.toLowerCase();
  if (platform === 'win32' && !lower.endsWith('.exe')) {
    throw new Error('Tệp cài đặt Windows phải có phần mở rộng .exe');
  }
  if (platform === 'darwin' && !lower.endsWith('.dmg')) {
    throw new Error('Tệp cài đặt macOS phải có phần mở rộng .dmg');
  }
  let st;
  try {
    st = fs.lstatSync(targetAbs);
  } catch {
    throw new Error('Không tìm thấy tệp cài đặt');
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_INSTALLER_BYTES) {
    throw new Error('Tệp cài đặt không hợp lệ');
  }
  const realRoot = fs.realpathSync(rootAbs);
  const realTarget = fs.realpathSync(targetAbs);
  if (path.relative(realRoot, realTarget) !== rel) {
    throw new Error('Tệp cài đặt nằm ngoài thư mục cập nhật');
  }
  return targetAbs;
}

/**
 * So sánh semver đơn giản: trả về true nếu remote > local.
 */
function isNewerVersion(remote, local) {
  const parse = (v) =>
    String(v || '0').replace(/[^0-9.]/g, '').split('.').map((n) => parseInt(n, 10) || 0);
  const r = parse(remote);
  const l = parse(local);
  for (let i = 0; i < Math.max(r.length, l.length); i++) {
    const rv = r[i] ?? 0;
    const lv = l[i] ?? 0;
    if (rv > lv) return true;
    if (rv < lv) return false;
  }
  return false;
}

/**
 * Fetch JSON từ API (hỗ trợ GitHub API với User-Agent).
 */
function fetchJson(url, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    if (redirectCount > 8) return reject(new Error('Too many redirects'));
    let parsed;
    try {
      parsed = new URL(String(url || '').trim());
    } catch {
      return reject(new Error('URL cập nhật không hợp lệ'));
    }
    const host = String(parsed.hostname || '').toLowerCase();
    if (parsed.protocol !== 'https:' || (host !== 'api.github.com' && host !== 'github.com')) {
      return reject(new Error('Nguồn kiểm tra cập nhật không được phép'));
    }

    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err || 'Request failed')));
    };
    const succeed = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    const req = https.get(
      parsed.toString(),
      {
        headers: {
          'User-Agent': 'MangaCrawler-Updater/1.0',
          'Accept': 'application/vnd.github.v3+json',
        },
        timeout: 15000,
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume?.();
          let nextUrl;
          try {
            nextUrl = new URL(res.headers.location, parsed.toString()).href;
          } catch {
            return fail(new Error('Redirect URL không hợp lệ'));
          }
          fetchJson(nextUrl, redirectCount + 1).then(succeed, fail);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume?.();
          if (res.statusCode === 403) {
            return fail(new Error(
              `Đã vượt quá giới hạn lượt kiểm tra của GitHub, vui lòng thử lại sau vài phút. Tải thủ công: ${GITHUB_RELEASES_PAGE}`
            ));
          }
          return fail(new Error(`GitHub API HTTP ${res.statusCode}`));
        }
        const contentLen = Number(res.headers?.['content-length']);
        if (Number.isFinite(contentLen) && contentLen > MAX_RELEASE_JSON_BYTES) {
          res.resume?.();
          req.destroy?.();
          return fail(new Error(`Release JSON exceeds size limit (${MAX_RELEASE_JSON_BYTES} bytes)`));
        }

        const chunks = [];
        let totalBytes = 0;
        res.on('data', (chunk) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > MAX_RELEASE_JSON_BYTES) {
            res.resume?.();
            req.destroy?.();
            fail(new Error(`Release JSON exceeds size limit (${MAX_RELEASE_JSON_BYTES} bytes)`));
            return;
          }
          chunks.push(buf);
        });
        res.on('error', fail);
        res.on('end', () => {
          if (settled) return;
          try {
            succeed(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (err) {
            fail(err);
          }
        });
      }
    );
    req.on('error', fail);
    req.on('timeout', () => {
      req.destroy?.();
      fail(new Error('Request timeout'));
    });
  });
}

/**
 * Download file cài đặt từ URL GitHub Releases, theo redirect tới CDN.
 */
function downloadFile(url, destPath, onProgress) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err || 'Download failed')));
    };
    const succeed = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    function doRequest(reqUrl, redirectCount) {
      if (redirectCount > 15) return fail(new Error('Too many redirects'));
      if (!isTrustedGitHubUrl(reqUrl, { allowCdn: true })) {
        return fail(new Error('URL tải cập nhật không thuộc máy chủ GitHub hợp lệ'));
      }
      if (isSymlinkOnDisk(destPath) || isSymlinkOnDisk(path.dirname(destPath))) {
        return fail(new Error('Đích tải cập nhật không được phép là symlink'));
      }
      const parsed = new URL(String(reqUrl).trim());
      const options = {
        hostname: parsed.hostname,
        path: parsed.pathname + parsed.search,
        method: 'GET',
        timeout: 120000,
        headers: {
          'User-Agent': 'MangaCrawler-Updater/1.0',
        },
      };

      const req = https.request(options, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume?.();
          let nextUrl;
          try {
            nextUrl = new URL(res.headers.location, parsed.href).href;
          } catch {
            return fail(new Error('Redirect URL không hợp lệ'));
          }
          return doRequest(nextUrl, redirectCount + 1);
        }
        if (res.statusCode !== 200) {
          res.resume?.();
          return fail(new Error(`HTTP ${res.statusCode}`));
        }

        const contentType = String(res.headers?.['content-type'] || '');
        if (contentType.includes('text/html')) {
          res.resume?.();
          return fail(new Error('Máy chủ trả về HTML thay vì file cài đặt'));
        }

        const total = parseInt(res.headers?.['content-length'] || '0', 10);
        if (Number.isFinite(total) && total > MAX_INSTALLER_BYTES) {
          res.resume?.();
          req.destroy?.();
          return fail(new Error('Kích thước file cài đặt vượt quá giới hạn'));
        }
        let downloaded = 0;
        const partSuffix = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
        const partPath = `${destPath}.part-${partSuffix}`;
        const out = fs.createWriteStream(partPath);
        let failed = false;
        const removePartFile = () => {
          try { fs.rmSync(partPath, { force: true }); } catch { /* ignore */ }
        };
        const cleanupAndFail = (err) => {
          if (failed) return;
          failed = true;
          try { req.destroy(); } catch { /* ignore */ }
          if (out.closed) {
            removePartFile();
            fail(err);
            return;
          }
          out.once('close', () => {
            removePartFile();
            fail(err);
          });
          try { out.destroy(); } catch {
            removePartFile();
            fail(err);
          }
        };

        res.on('error', cleanupAndFail);
        out.on('error', cleanupAndFail);
        res.on('data', (chunk) => {
          if (settled || failed) return;
          downloaded += chunk.length;
          if (downloaded > MAX_INSTALLER_BYTES) {
            cleanupAndFail(new Error('Kích thước file cài đặt vượt quá giới hạn'));
            return;
          }
          if (onProgress) {
            onProgress({ downloaded, total, percent: total > 0 ? Math.round((downloaded / total) * 100) : -1 });
          }
        });
        out.on('finish', () => {
          if (settled) return;
          try {
            if (isSymlinkOnDisk(path.dirname(destPath)) || isSymlinkOnDisk(destPath)) {
              throw new Error('Đường dẫn đích cập nhật không được phép là symlink');
            }
            fs.renameSync(partPath, destPath);
            succeed(destPath);
          } catch (renameErr) {
            cleanupAndFail(renameErr);
          }
        });
        res.pipe(out);
      });

      req.on('error', fail);
      req.on('timeout', () => {
        req.destroy?.();
        fail(new Error('Download timeout'));
      });
      req.end();
    }

    doRequest(url, 0);
  });
}

/**
 * Xác định link và file từ danh sách assets của GitHub Release tương ứng với OS và CPU arch.
 */
function resolveGitHubDownloadInfo(rawAssets, platform = process.platform, arch = process.arch, remoteVersion = '') {
  if (!Array.isArray(rawAssets) || !rawAssets.length) return null;
  const assets = rawAssets.filter(
    (a) =>
      a
      && typeof a === 'object'
      && typeof a.name === 'string'
      && !CONTROL_CHAR_RE.test(a.name)
      && isTrustedGitHubUrl(a.browser_download_url, { allowCdn: true })
  );
  if (!assets.length) return null;

  if (platform === 'darwin') {
    if (arch === 'arm64') {
      const armAsset = assets.find((a) => /arm64|aarch64/i.test(a.name) && a.name.endsWith('.dmg')) ||
                       assets.find((a) => a.name.endsWith('.dmg') && !/x64|x86_64|intel/i.test(a.name));
      if (armAsset) {
        return {
          url: armAsset.browser_download_url,
          filename: armAsset.name,
          size: armAsset.size,
          arch: 'arm64',
        };
      }
      return null;
    }

    // Mac Intel x64
    const x64Asset = assets.find((a) => /x64|x86_64|intel/i.test(a.name) && a.name.endsWith('.dmg')) ||
                     assets.find((a) => a.name.endsWith('.dmg') && !/arm64|aarch64/i.test(a.name));
    if (x64Asset) {
      return {
        url: x64Asset.browser_download_url,
        filename: x64Asset.name,
        size: x64Asset.size,
        arch: 'x64',
      };
    }
    return null;
  }

  if (platform === 'win32') {
    const exeAsset = assets.find((a) => a.name.endsWith('.exe'));
    if (exeAsset) {
      return {
        url: exeAsset.browser_download_url,
        filename: exeAsset.name,
        size: exeAsset.size,
        arch: 'x64',
      };
    }
    return null;
  }

  // Linux: ưu tiên AppImage (tự cập nhật được), sau đó .deb; chọn đúng kiến trúc CPU.
  const archRe = arch === 'arm64' ? /arm64|aarch64/i : /x64|x86_64|amd64/i;
  const otherArchRe = arch === 'arm64' ? /x64|x86_64|amd64/i : /arm64|aarch64/i;
  const pickLinux = (ext) =>
    assets.find((a) => a.name.endsWith(ext) && archRe.test(a.name)) ||
    assets.find((a) => a.name.endsWith(ext) && !otherArchRe.test(a.name));
  const linuxAsset = (process.env.APPIMAGE ? pickLinux('.AppImage') : null) ||
    pickLinux('.deb') ||
    pickLinux('.AppImage');
  if (linuxAsset) {
    return {
      url: linuxAsset.browser_download_url,
      filename: linuxAsset.name,
      size: linuxAsset.size,
      arch,
    };
  }
  return null;
}

/**
 * Kiểm tra update từ GitHub Releases API của repo public manga-crawler-pc-releases.
 * URL Google Sheet (nếu còn được truyền từ bản cũ) bị bỏ qua.
 */
async function checkForUpdate(customUrl) {
  let currentVersion = '1.0.0';
  try {
    if (app && typeof app.getVersion === 'function') {
      currentVersion = app.getVersion();
    } else {
      currentVersion = require('../../../../../package.json').version;
    }
  } catch {
    currentVersion = '1.0.0';
  }

  const platform = process.platform;
  const arch = process.arch;
  const githubApiUrl = isTrustedGitHubUrl(customUrl, { allowCdn: false })
    ? String(customUrl).trim()
    : GITHUB_LATEST_API;

  const release = await fetchJson(githubApiUrl);
  if (!release?.tag_name) {
    throw new Error('GitHub release không có tag_name');
  }

  const remoteVersion = String(release.tag_name || '').replace(/^v/i, '').trim();
  const downloadInfo = resolveGitHubDownloadInfo(release.assets, platform, arch, remoteVersion);
  const changelog = String(release.body || '').trim();
  const releaseDate = String(release.published_at || '').trim();

  return {
    hasUpdate: isNewerVersion(remoteVersion, currentVersion),
    currentVersion,
    remoteVersion,
    downloadInfo,
    platform,
    arch,
    changelog,
    releaseDate,
    releaseUrl: isTrustedGitHubUrl(release.html_url, { allowCdn: true }) ? String(release.html_url).trim() : '',
    source: 'github',
  };
}

/**
 * Tải file update từ GitHub Releases về thư mục temp.
 */
async function downloadUpdate(downloadInfo, onProgress) {
  if (!downloadInfo?.url || !downloadInfo?.filename) {
    throw new Error('Thiếu thông tin download');
  }
  if (!isTrustedGitHubUrl(downloadInfo.url, { allowCdn: true })) {
    throw new Error('URL tải cập nhật không thuộc máy chủ GitHub hợp lệ');
  }
  const tempDir = getUpdateTempDir();
  if (isSymlinkOnDisk(tempDir)) {
    throw new Error('Thư mục tạm cập nhật không được phép là symlink');
  }
  fs.mkdirSync(tempDir, { recursive: true });
  if (isSymlinkOnDisk(tempDir)) {
    throw new Error('Thư mục tạm cập nhật không được phép là symlink');
  }
  const destPath = resolveSafeUpdateFilePath(tempDir, downloadInfo.filename);
  if (isSymlinkOnDisk(destPath)) {
    throw new Error('File đích cập nhật không được phép là symlink');
  }

  await downloadFile(downloadInfo.url, destPath, onProgress);
  return destPath;
}

/**
 * Cài đặt update sau khi tải xong.
 * Windows: chạy NSIS installer với --updated flag để tự động restart sau khi cài đặt.
 * macOS DMG: mount → copy .app → relaunch.
 */
async function installUpdate(filePath) {
  const safeFilePath = validateUpdateInstallerPath(filePath);
  const platform = process.platform;

  if (platform === 'win32') {
    // Windows: chạy NSIS installer với các flag phù hợp
    // /S = Silent mode (không hiện UI)
    // --updated = Flag đặc biệt của electron-builder NSIS để xử lý update
    // Installer sẽ:
    // 1. Đợi app hiện tại đóng hoàn toàn
    // 2. Cài đặt phiên bản mới
    // 3. Tự động khởi động lại app
    const { spawn } = require('child_process');
    
    try {
      // Spawn installer process với detached mode
      // Không dùng execFile vì cần installer chạy độc lập sau khi app quit
      const child = spawn(safeFilePath, ['/S', '--updated'], {
        detached: true,
        stdio: 'ignore',
      });
      
      // Unref để child process không giữ parent process
      child.unref();
      
      // Đợi một chút để đảm bảo installer đã start
      await new Promise(resolve => setTimeout(resolve, 500));
      
      // Quit app để installer có thể cài đặt
      // Installer sẽ tự động restart app sau khi hoàn thành
      setImmediate(() => {
        app.quit();
      });
      
      return { action: 'installer_started', filePath: safeFilePath };
    } catch (err) {
      // Fallback: mở thư mục nếu không chạy được installer
      await shell.openPath(path.dirname(safeFilePath));
      return {
        action: 'opened_folder',
        filePath: safeFilePath,
        fallback: true,
        error: String(err?.message || err),
      };
    }
  }

  if (platform === 'darwin') {
    const { execFile } = require('child_process');
    const util = require('util');
    const execFileAsync = util.promisify(execFile);
    const mountPoint = `/Volumes/MangaCrawlerUpdate_${Date.now()}`;

    await execFileAsync('hdiutil', ['attach', safeFilePath, '-mountpoint', mountPoint, '-nobrowse', '-quiet']);
    try {
      const entries = fs.readdirSync(mountPoint);
      const appName = entries.find((e) => e.endsWith('.app'));
      if (
        !appName
        || CONTROL_CHAR_RE.test(appName)
        || appName.includes('/')
        || appName.includes('\\')
        || appName.includes('..')
      ) {
        throw new Error('Không tìm thấy .app trong DMG');
      }

      const srcApp = path.join(mountPoint, appName);
      if (isSymlinkOnDisk(srcApp)) {
        throw new Error('Gói ứng dụng DMG không hợp lệ');
      }
      const destApp = path.resolve('/Applications', appName);
      if (!destApp.startsWith('/Applications/') || isSymlinkOnDisk(destApp)) {
        throw new Error('Đường dẫn ứng dụng đích không hợp lệ');
      }

      if (fs.existsSync(destApp)) await execFileAsync('rm', ['-rf', destApp]);
      await execFileAsync('cp', ['-R', srcApp, '/Applications/']);
      await execFileAsync('hdiutil', ['detach', mountPoint, '-quiet']).catch(() => {});

      app.relaunch({ execPath: path.join(destApp, 'Contents', 'MacOS', appName.replace('.app', '')) });
      app.exit(0);
      return { action: 'relaunched' };
    } catch (err) {
      await execFileAsync('hdiutil', ['detach', mountPoint, '-quiet']).catch(() => {});
      throw err;
    }
  }

  if (platform === 'linux') {
    // AppImage: thay thế file AppImage đang chạy rồi khởi động lại.
    const currentAppImage = process.env.APPIMAGE;
    if (safeFilePath.endsWith('.AppImage') && currentAppImage && fs.existsSync(currentAppImage)) {
      const tmpTarget = `${currentAppImage}.new-${Date.now()}`;
      try {
        fs.copyFileSync(safeFilePath, tmpTarget);
        fs.chmodSync(tmpTarget, 0o755);
        fs.renameSync(tmpTarget, currentAppImage);
        app.relaunch({ execPath: currentAppImage, args: process.argv.slice(1) });
        app.exit(0);
        return { action: 'relaunched' };
      } catch (err) {
        // Không có quyền ghi vào thư mục chứa AppImage → để người dùng tự thay thế.
        try { fs.rmSync(tmpTarget, { force: true }); } catch {}
        try { fs.chmodSync(safeFilePath, 0o755); } catch {}
        shell.showItemInFolder(safeFilePath);
        return { action: 'opened_folder', safeFilePath, fallback: true, error: String(err?.message || err) };
      }
    }
    // .deb hoặc không chạy từ AppImage: mở thư mục chứa file để người dùng tự cài.
    if (safeFilePath.endsWith('.AppImage')) {
      try { fs.chmodSync(safeFilePath, 0o755); } catch {}
    }
    shell.showItemInFolder(safeFilePath);
    return { action: 'opened_folder', safeFilePath };
  }

  throw new Error(`Nền tảng không hỗ trợ: ${platform}`);
}

module.exports = {
  checkForUpdate,
  downloadUpdate,
  installUpdate,
  resolveGitHubDownloadInfo,
  isNewerVersion,
  isTrustedGitHubUrl,
  resolveSafeUpdateFilePath,
  validateUpdateInstallerPath,
  getUpdateTempDir,
  GITHUB_REPO,
  GITHUB_LATEST_API,
};
