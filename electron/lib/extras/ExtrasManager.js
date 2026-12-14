'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { safeExtractZip } = require('./safeExtractZip');
const DirectDownloader = require('./DirectDownloader');

const SAFE_BINARY_NAME_RE = /^[A-Za-z0-9._-]+$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_MANIFEST_BYTES = 1 * 1024 * 1024;
const DARWIN_SYSTEM_SYMLINK_PARENTS = new Set(['/var', '/tmp', '/etc']);
const TRUSTED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
  'drive.google.com',
  'drive.usercontent.google.com',
]);

function isFilesystemRoot(targetPath) {
  const resolved = path.resolve(String(targetPath || ''));
  return path.parse(resolved).root === resolved;
}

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

function isRegularNonSymlinkFile(p) {
  try {
    if (hasUnsafeParentDir(p)) return false;
    const st = fs.lstatSync(p);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function isRegularNonSymlinkDir(p) {
  try {
    if (hasUnsafeParentDir(p)) return false;
    const st = fs.lstatSync(p);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function assertTrustedExtrasDownloadUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || CONTROL_CHAR_RE.test(rawUrl) || !rawUrl.trim()) {
    throw new Error('URL tải gói tài nguyên không hợp lệ.');
  }
  let u;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    throw new Error('URL tải gói tài nguyên không hợp lệ.');
  }
  const host = u.hostname.toLowerCase();
  if (u.protocol !== 'https:' || !TRUSTED_DOWNLOAD_HOSTS.has(host) || u.username || u.password) {
    throw new Error('URL tải gói tài nguyên không thuộc nguồn tin cậy (HTTPS).');
  }
  return u.toString();
}

class ExtrasManager {
  /**
   * @param {string|null} [customDir] - Đường dẫn tùy biến (dành cho test hoặc ghi đè)
   */
  constructor(customDir = null) {
    if (typeof customDir === 'string' && CONTROL_CHAR_RE.test(customDir)) {
      throw new Error('Invalid extras directory path');
    }
    this._customDir = customDir;
  }

  /**
   * Lấy thư mục lưu trữ bền vững ngoài app
   * Không bao giờ bị xóa khi gỡ cài đặt app hoặc cài bản mới
   */
  getExtrasDir() {
    if (this._customDir) return this._customDir;
    if (process.platform === 'win32') {
      const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
      return path.join(localAppData, 'MangaCrawlerShared', 'extras');
    }
    if (process.platform === 'darwin') {
      return path.join(os.homedir(), 'Library', 'Application Support', 'manga-crawler', 'extras');
    }
    // Linux: $XDG_DATA_HOME/manga-crawler/extras (mặc định ~/.local/share/manga-crawler/extras)
    return path.join(require('../shared/platformPaths').getSharedDataDir(), 'extras');
  }

  /**
   * Kiểm tra trạng thái gói extras
   */
  getStatus() {
    const extrasDir = this.getExtrasDir();
    const manifestPath = path.join(extrasDir, 'manifest.json');
    if (isSymlinkPath(extrasDir) || hasUnsafeParentDir(extrasDir)) {
      return {
        installed: false,
        path: extrasDir,
        version: null,
        components: { upscale: false, onnx: false },
      };
    }

    try {
      const st = fs.lstatSync(manifestPath);
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_MANIFEST_BYTES) {
        return {
          installed: false,
          path: extrasDir,
          version: null,
          components: { upscale: false, onnx: false },
        };
      }
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const hasUpscale = isRegularNonSymlinkDir(path.join(extrasDir, 'upscale'));
      const hasOnnx = isRegularNonSymlinkDir(path.join(extrasDir, 'onnxruntime'));
      return {
        installed: hasUpscale || hasOnnx,
        path: extrasDir,
        version: (manifest && typeof manifest.version === 'string' ? manifest.version : null) || '1.0.0',
        components: {
          upscale: hasUpscale,
          onnx: hasOnnx,
        },
      };
    } catch {
      return {
        installed: false,
        path: extrasDir,
        version: null,
        components: { upscale: false, onnx: false },
      };
    }
  }

  /**
   * Cài đặt gói extras từ file .zip cục bộ
   * @param {string} zipPath - Đường dẫn file .zip
   * @param {(progress: {phase: string, percent: number, detail?: string}) => void} [onProgress]
   */
  async installFromZip(zipPath, onProgress = () => {}) {
    if (typeof zipPath !== 'string' || CONTROL_CHAR_RE.test(zipPath) || !zipPath.trim()) {
      throw new Error('Đường dẫn tệp zip extras không hợp lệ.');
    }
    const cleanZipPath = zipPath.trim();
    if (!isRegularNonSymlinkFile(cleanZipPath)) {
      throw new Error('Đường dẫn tệp zip extras không hợp lệ hoặc là symlink.');
    }
    const progressCb = typeof onProgress === 'function' ? onProgress : () => {};
    const extrasDir = this.getExtrasDir();
    if (hasUnsafeParentDir(extrasDir)) {
      throw new Error('Refusing to install extras into symlinked or non-directory path');
    }
    let dirStat = null;
    try {
      dirStat = fs.lstatSync(extrasDir);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
    if (dirStat) {
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        throw new Error('Refusing to install extras into symlinked or non-directory path');
      }
    } else {
      fs.mkdirSync(extrasDir, { recursive: true });
      if (!isRegularNonSymlinkDir(extrasDir)) {
        throw new Error('Refusing to install extras into symlinked or non-directory path');
      }
    }

    progressCb({ phase: 'extracting', percent: 20, detail: 'Đang giải nén gói tài nguyên...' });
    await safeExtractZip(cleanZipPath, {
      dir: extrasDir,
      onProgress: (prog) => {
        const scaledPercent = Math.min(75, 20 + Math.round((prog.percent || 0) * 0.55));
        progressCb({
          phase: 'extracting',
          percent: scaledPercent,
          detail: `Đang giải nén: ${prog.current}/${prog.total} tệp`,
        });
      },
    });

    // chmod +x cho các binary trên unix (macOS / Linux)
    if (process.platform !== 'win32') {
      progressCb({ phase: 'extracting', percent: 80, detail: 'Đang cấp quyền thực thi...' });
      const upscaleDir = path.join(extrasDir, 'upscale');
      if (isRegularNonSymlinkDir(upscaleDir)) {
        const files = fs.readdirSync(upscaleDir);
        for (const f of files) {
          const full = path.join(upscaleDir, f);
          try {
            if (isRegularNonSymlinkFile(full) && !f.endsWith('.bin') && !f.endsWith('.param')) {
              fs.chmodSync(full, 0o755);
            }
          } catch {}
        }
      }
    }

    progressCb({ phase: 'ready', percent: 100, detail: 'Cài đặt hoàn tất!' });
    return this.getStatus();
  }

  /**
   * Lấy URL Google Drive mặc định theo platform hiện tại
   */
  getDefaultDownloadUrl() {
    try {
      const linksPath = path.join(__dirname, '../../config/extrasLinks.json');
      if (fs.existsSync(linksPath)) {
        const links = JSON.parse(fs.readFileSync(linksPath, 'utf8'));
        const keyShort = require('../shared/platformPaths').getPlatformKey();
        const keyFull = `${process.platform}-${process.arch}`;
        return links[keyShort] || links[keyFull] || null;
      }
    } catch {}
    return null;
  }

  /**
   * Tải và cài đặt tự động từ GitHub Releases CDN
   * @param {string|null} [overrideUrl]
   * @param {(progress: object) => void} [onProgress]
   * @param {AbortSignal|null} [abortSignal]
   */
  async downloadAndInstall(overrideUrl = null, onProgress = () => {}, abortSignal = null) {
    const rawUrl = overrideUrl || this.getDefaultDownloadUrl();
    if (!rawUrl) throw new Error('Chưa cấu hình link tải gói tài nguyên cho hệ điều hành này.');
    const url = assertTrustedExtrasDownloadUrl(rawUrl);

    const progressCb = typeof onProgress === 'function' ? onProgress : () => {};
    const tempZip = path.join(
      os.tmpdir(),
      `manga-crawler-extras-${process.pid}-${crypto.randomBytes(6).toString('hex')}.zip`
    );
    progressCb({ phase: 'downloading', percent: 0, detail: 'Đang kết nối máy chủ tải gói tài nguyên...' });

    const progressHandler = (prog) => {
      progressCb({
        phase: 'downloading',
        percent: prog.percent,
        receivedBytes: prog.receivedBytes,
        totalBytes: prog.totalBytes,
        speed: prog.speed,
        detail: `Đang tải: ${prog.speed}`,
      });
    };

    try {
      await DirectDownloader.downloadDirectFile(url, tempZip, progressHandler, abortSignal);
      return await this.installFromZip(tempZip, progressCb);
    } finally {
      try { fs.rmSync(tempZip, { force: true }); } catch {}
    }
  }

  /**
   * Tìm file thực thi engine upscale trong thư mục extras
   * @param {string} binaryName - 'realesrgan-ncnn-vulkan' | 'waifu2x-ncnn-vulkan' | 'realcugan-ncnn-vulkan'
   * @returns {string|null}
   */
  getUpscaleBinaryPath(binaryName) {
    if (typeof binaryName !== 'string' || !binaryName || binaryName.includes('..') || !SAFE_BINARY_NAME_RE.test(binaryName)) {
      return null;
    }
    const extrasDir = this.getExtrasDir();
    if (isSymlinkPath(extrasDir) || hasUnsafeParentDir(extrasDir)) return null;
    const ext = process.platform === 'win32' ? '.exe' : '';
    const fullName = `${binaryName}${ext}`;
    const baseDir = path.resolve(extrasDir, 'upscale');
    if (isSymlinkPath(baseDir)) return null;
    const p = path.resolve(baseDir, fullName);
    const rel = path.relative(baseDir, p);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
    return isRegularNonSymlinkFile(p) ? p : null;
  }

  /**
   * Lấy đường dẫn thư mục onnxruntime-node trong thư mục extras
   * @returns {string|null}
   */
  getOnnxRuntimePath() {
    const extrasDir = this.getExtrasDir();
    if (isSymlinkPath(extrasDir) || hasUnsafeParentDir(extrasDir)) return null;
    const p = path.join(extrasDir, 'onnxruntime');
    if (!isRegularNonSymlinkDir(p)) return null;

    // Self-healing: Đảm bảo onnxruntime-common tồn tại trong onnxruntime/node_modules/onnxruntime-common
    // nếu người dùng trước đó đã cài gói zip cũ chưa có onnxruntime-common.
    try {
      const nodeModulesDir = path.join(p, 'node_modules');
      const commonInExtras = path.join(nodeModulesDir, 'onnxruntime-common');
      if (!isSymlinkPath(nodeModulesDir) && !isSymlinkPath(commonInExtras) && !fs.existsSync(commonInExtras)) {
        let appCommonDir = null;
        try {
          const entry = require.resolve('onnxruntime-common');
          let cur = path.dirname(entry);
          while (cur && cur !== path.dirname(cur)) {
            if (fs.existsSync(path.join(cur, 'package.json'))) {
              try {
                const pkg = JSON.parse(fs.readFileSync(path.join(cur, 'package.json'), 'utf8'));
                if (pkg.name === 'onnxruntime-common') {
                  appCommonDir = cur;
                  break;
                }
              } catch (_) {}
            }
            cur = path.dirname(cur);
          }
        } catch (_) {}

        if (appCommonDir && isRegularNonSymlinkDir(appCommonDir)) {
          fs.mkdirSync(nodeModulesDir, { recursive: true });
          if (isRegularNonSymlinkDir(nodeModulesDir) && !isSymlinkPath(commonInExtras)) {
            fs.cpSync(appCommonDir, commonInExtras, { recursive: true });
          }
        }
      }
    } catch (_) {}

    return p;
  }

  /**
   * Xóa toàn bộ gói extras để giải phóng bộ nhớ
   * @returns {object} Trạng thái mới sau khi xóa
   */
  deleteExtras() {
    const extrasDir = this.getExtrasDir();
    if (!extrasDir || isFilesystemRoot(extrasDir) || path.resolve(extrasDir) === path.resolve(os.homedir())) {
      throw new Error('Refusing to delete invalid, home, or root extras directory');
    }
    if (hasUnsafeParentDir(extrasDir)) {
      throw new Error('Refusing to delete symlinked extras directory');
    }
    let st = null;
    try {
      st = fs.lstatSync(extrasDir);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
    if (st && (st.isSymbolicLink() || !st.isDirectory())) {
      throw new Error('Refusing to delete symlinked extras directory');
    }
    if (st && st.isDirectory()) {
      try {
        fs.rmSync(extrasDir, { recursive: true, force: true });
      } catch (err) {
        console.error('[ExtrasManager] deleteExtras error:', err);
        throw err;
      }
    }
    return this.getStatus();
  }
}

// Singleton instance
const defaultExtrasManager = new ExtrasManager();

module.exports = {
  ExtrasManager,
  defaultExtrasManager,
};
