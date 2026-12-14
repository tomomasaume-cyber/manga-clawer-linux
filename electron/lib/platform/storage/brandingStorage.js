/**
 * BrandingStorage Service
 *
 * Lưu trữ và quản lý cấu hình thương hiệu ứng dụng (Tên app tùy chỉnh & Icon tùy chỉnh)
 * Lưu tại: app.getPath('userData')/branding/branding.json
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, nativeImage } = require('electron');

const DEFAULT_APP_NAME = 'Sưu Tầm Ebook Truyện Tranh';
const DEFAULT_ICON_TYPE = 'app'; // 'app' | 'electron' | 'custom'
const MAX_APP_NAME_LENGTH = 120;
const MAX_ICON_BYTES = 5 * 1024 * 1024;
const MAX_CONFIG_BYTES = 64 * 1024;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const DARWIN_SYSTEM_SYMLINK_PARENTS = new Set(['/var', '/tmp', '/etc']);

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

function isSymlinkSync(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch (_) {
    return false;
  }
}

function ensureSafeDirSync(dirPath, errMsg = 'Refusing to write branding file through symbolic link') {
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
  if (hasUnsafeParentDir(dirPath) || created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error(errMsg);
  }
}

function sanitizeAppName(raw) {
  if (typeof raw !== 'string') return DEFAULT_APP_NAME;
  return raw.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, MAX_APP_NAME_LENGTH);
}

function isWithinDir(rootDir, candidatePath) {
  const rootAbs = path.resolve(rootDir);
  const candAbs = path.resolve(candidatePath);
  const a = process.platform === 'win32' ? rootAbs.toLowerCase() : rootAbs;
  const b = process.platform === 'win32' ? candAbs.toLowerCase() : candAbs;
  const rel = path.relative(a, b);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function getBrandingDir() {
  const dir = path.join(app.getPath('userData'), 'branding');
  ensureSafeDirSync(dir, 'Refusing to access symlinked or non-directory branding folder');
  return dir;
}

function getConfigFile() {
  return path.join(getBrandingDir(), 'branding.json');
}

function getCustomIconFile() {
  return path.join(getBrandingDir(), 'custom_icon.png');
}

/**
 * Lấy đường dẫn icon ứng dụng mặc định (Manga Crawler)
 */
function getDefaultAppIconPath() {
  const devPath = path.join(__dirname, '..', '..', '..', '..', 'public', 'data', 'icon.png');
  if (fs.existsSync(devPath)) return devPath;
  const distPath = path.join(__dirname, '..', '..', '..', '..', 'dist', 'data', 'icon.png');
  if (fs.existsSync(distPath)) return distPath;
  return devPath;
}

/**
 * Lấy đường dẫn icon Electron mặc định (Atom icon)
 */
function getDefaultElectronIconPath() {
  const devPath = path.join(__dirname, '..', '..', '..', '..', 'public', 'data', 'electron-icon.png');
  if (fs.existsSync(devPath)) return devPath;
  const distPath = path.join(__dirname, '..', '..', '..', '..', 'dist', 'data', 'electron-icon.png');
  if (fs.existsSync(distPath)) return distPath;
  return devPath;
}

function readRawConfigSafe(configFile) {
  if (typeof configFile !== 'string' || hasUnsafeParentDir(configFile) || isSymlinkSync(path.dirname(configFile))) return {};
  try {
    const st = fs.lstatSync(configFile);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_CONFIG_BYTES) {
      return {};
    }
    const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch (_) {
    /* ignore malformed or missing branding config */
  }
  return {};
}

function writeFileAtomicSync(targetPath, data, encoding) {
  if (typeof targetPath !== 'string' || CONTROL_CHAR_RE.test(targetPath) || !targetPath.trim()) {
    throw new Error('Invalid branding target path');
  }
  const cleanTargetPath = path.resolve(targetPath.trim());
  const dir = path.dirname(cleanTargetPath);
  if (hasUnsafeParentDir(cleanTargetPath) || isSymlinkSync(cleanTargetPath)) {
    throw new Error('Refusing to write branding file through symbolic link');
  }
  ensureSafeDirSync(dir, 'Refusing to write branding file through symbolic link');
  const suffix = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const tempPath = `${cleanTargetPath}.tmp-${suffix}`;
  let tmpCreated = false;
  try {
    const writeOpts = encoding
      ? { encoding, mode: 0o600, flag: 'wx' }
      : { mode: 0o600, flag: 'wx' };
    fs.writeFileSync(tempPath, data, writeOpts);
    tmpCreated = true;
    if (hasUnsafeParentDir(cleanTargetPath) || isSymlinkSync(cleanTargetPath)) {
      throw new Error('Refusing to write branding file through symbolic link');
    }
    fs.renameSync(tempPath, cleanTargetPath);
  } catch (err) {
    if (tmpCreated && !isSymlinkSync(tempPath)) {
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch (_) {
        /* ignore cleanup error */
      }
    }
    throw err;
  }
}

/**
 * Đọc cấu hình thương hiệu hiện tại.
 */
function getBrandingConfig() {
  const brandingDir = getBrandingDir();
  const configFile = getConfigFile();
  const raw = readRawConfigSafe(configFile);

  const appName = sanitizeAppName(raw.appName);
  const iconType = ['app', 'electron', 'custom'].includes(raw.iconType) ? raw.iconType : DEFAULT_ICON_TYPE;
  const customIconFile = getCustomIconFile();

  let customIconExists = false;
  let customIconDataUrl = null;
  if (!isSymlinkSync(brandingDir)) {
    try {
      const st = fs.lstatSync(customIconFile);
      if (!st.isSymbolicLink() && st.isFile() && st.size > 0 && st.size <= MAX_ICON_BYTES) {
        customIconExists = true;
        const buf = fs.readFileSync(customIconFile);
        customIconDataUrl = `data:image/png;base64,${buf.toString('base64')}`;
      }
    } catch (_) {}
  }

  let defaultAppDataUrl = null;
  try {
    const p = getDefaultAppIconPath();
    if (fs.existsSync(p)) {
      defaultAppDataUrl = `data:image/png;base64,${fs.readFileSync(p).toString('base64')}`;
    }
  } catch (_) {}

  let defaultElectronDataUrl = null;
  try {
    const p = getDefaultElectronIconPath();
    if (fs.existsSync(p)) {
      defaultElectronDataUrl = `data:image/png;base64,${fs.readFileSync(p).toString('base64')}`;
    }
  } catch (_) {}

  const showTitleBarIcon = raw.showTitleBarIcon !== false;

  return {
    appName,
    defaultAppName: DEFAULT_APP_NAME,
    showTitleBarIcon,
    iconType: iconType === 'custom' && !customIconExists ? 'app' : iconType,
    customIconPath: customIconExists ? getCustomIconFile() : null,
    customIconDataUrl,
    defaultAppDataUrl,
    defaultElectronDataUrl,
  };
}

/**
 * Lưu cấu hình thương hiệu mới.
 * @param {object} param0
 * @param {string} param0.appName - Cho phép chuỗi rỗng "" (blank)
 * @param {'app'|'electron'|'custom'} param0.iconType
 * @param {Buffer} [param0.iconBuffer] - Buffer ảnh custom upload
 * @param {boolean} [param0.showTitleBarIcon] - Hiển thị icon trên TitleBar hay không
 */
function saveBrandingConfig(input) {
  const { appName, iconType, iconBuffer, showTitleBarIcon } =
    input && typeof input === 'object' ? input : {};
  const finalAppName = sanitizeAppName(appName);
  let finalIconType = ['app', 'electron', 'custom'].includes(iconType) ? iconType : DEFAULT_ICON_TYPE;

  const configFile = getConfigFile();
  const existingRaw = readRawConfigSafe(configFile);

  const finalShowTitleBarIcon =
    showTitleBarIcon !== undefined
      ? Boolean(showTitleBarIcon)
      : (typeof existingRaw.showTitleBarIcon === 'boolean' ? existingRaw.showTitleBarIcon : true);

  if (Buffer.isBuffer(iconBuffer) && iconBuffer.length > 0 && iconBuffer.length <= MAX_ICON_BYTES) {
    try {
      const img = nativeImage.createFromBuffer(iconBuffer);
      if (!img.isEmpty()) {
        const pngBuf = img.toPNG();
        if (Buffer.isBuffer(pngBuf) && pngBuf.length > 0 && pngBuf.length <= MAX_ICON_BYTES) {
          writeFileAtomicSync(getCustomIconFile(), pngBuf);
          finalIconType = 'custom';
        }
      }
    } catch (err) {
      console.error('[brandingStorage] Failed to save custom icon:', err);
    }
  }

  const config = {
    appName: finalAppName,
    iconType: finalIconType,
    showTitleBarIcon: finalShowTitleBarIcon,
    updatedAt: new Date().toISOString(),
  };

  writeFileAtomicSync(configFile, JSON.stringify(config, null, 2), 'utf8');
  return getBrandingConfig();
}

function unlinkRegularFileSync(filePath) {
  try {
    if (hasUnsafeParentDir(filePath)) return;
    const st = fs.lstatSync(filePath);
    if (!st.isSymbolicLink() && st.isFile()) {
      fs.unlinkSync(filePath);
    }
  } catch (_) {}
}

/**
 * Khôi phục cấu hình về mặc định.
 */
function resetBrandingConfig() {
  const brandingDir = getBrandingDir();
  if (isSymlinkSync(brandingDir)) {
    return getBrandingConfig();
  }
  unlinkRegularFileSync(getConfigFile());
  unlinkRegularFileSync(getCustomIconFile());
  return getBrandingConfig();
}

/**
 * Phân giải nativeImage cho Electron BrowserWindow / Dock.
 */
function resolveNativeIcon(config) {
  const resolvedConfig = config && typeof config === 'object' ? config : getBrandingConfig();
  const { iconType, customIconPath } = resolvedConfig;

  const brandingDir = getBrandingDir();
  if (
    iconType === 'custom' &&
    typeof customIconPath === 'string' &&
    !CONTROL_CHAR_RE.test(customIconPath) &&
    !isSymlinkSync(brandingDir) &&
    isWithinDir(brandingDir, customIconPath)
  ) {
    try {
      const st = fs.lstatSync(customIconPath);
      if (!st.isSymbolicLink() && st.isFile() && st.size > 0 && st.size <= MAX_ICON_BYTES) {
        const realBrandingDir = fs.realpathSync(brandingDir);
        const realIconPath = fs.realpathSync(customIconPath);
        if (isWithinDir(realBrandingDir, realIconPath)) {
          const img = nativeImage.createFromPath(realIconPath);
          if (!img.isEmpty()) return img;
        }
      }
    } catch (_) {}
  }

  if (iconType === 'electron') {
    const electronIconPath = getDefaultElectronIconPath();
    if (fs.existsSync(electronIconPath)) {
      const img = nativeImage.createFromPath(electronIconPath);
      if (!img.isEmpty()) return img;
    }
    return nativeImage.createEmpty();
  }

  // Mặc định app icon
  const appIconPath = getDefaultAppIconPath();
  if (fs.existsSync(appIconPath)) {
    const img = nativeImage.createFromPath(appIconPath);
    if (!img.isEmpty()) return img;
  }

  return nativeImage.createEmpty();
}

module.exports = {
  DEFAULT_APP_NAME,
  DEFAULT_ICON_TYPE,
  MAX_APP_NAME_LENGTH,
  MAX_ICON_BYTES,
  MAX_CONFIG_BYTES,
  getBrandingConfig,
  saveBrandingConfig,
  resetBrandingConfig,
  resolveNativeIcon,
  getDefaultAppIconPath,
  getDefaultElectronIconPath,
};
