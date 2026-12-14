'use strict';

/**
 * Đường dẫn dữ liệu theo từng hệ điều hành (dùng khi không có Electron `app`,
 * ví dụ chạy test/script bằng Node thuần).
 *
 * - Windows: %APPDATA%\manga-crawler
 * - macOS:   ~/Library/Application Support/manga-crawler
 * - Linux:   $XDG_CONFIG_HOME/manga-crawler (mặc định ~/.config/manga-crawler)
 */
const path = require('path');
const os = require('os');

function getFallbackUserDataDir(platform = process.platform, env = process.env, home = os.homedir()) {
  if (platform === 'win32') {
    return path.join(env.APPDATA || home, 'manga-crawler');
  }
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'manga-crawler');
  }
  const configHome = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME
    : path.join(home, '.config');
  return path.join(configHome, 'manga-crawler');
}

/**
 * Thư mục dữ liệu bền vững dùng chung (không bị xoá khi gỡ/cài lại app).
 * - Windows: %LOCALAPPDATA%\MangaCrawlerShared
 * - macOS:   ~/Library/Application Support/manga-crawler
 * - Linux:   $XDG_DATA_HOME/manga-crawler (mặc định ~/.local/share/manga-crawler)
 */
function getSharedDataDir(platform = process.platform, env = process.env, home = os.homedir()) {
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return path.join(localAppData, 'MangaCrawlerShared');
  }
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'manga-crawler');
  }
  const dataHome = env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME)
    ? env.XDG_DATA_HOME
    : path.join(home, '.local', 'share');
  return path.join(dataHome, 'manga-crawler');
}

/** Khoá nền tảng ngắn: win-x64, mac-arm64, linux-x64, ... */
function getPlatformKey(platform = process.platform, arch = process.arch) {
  if (platform === 'win32') return `win-${arch}`;
  if (platform === 'darwin') return `mac-${arch}`;
  return `${platform}-${arch}`;
}

/** User-Agent Chrome khớp với hệ điều hành đang chạy (tránh lệch fingerprint với navigator.platform). */
function getDefaultChromeUserAgent(platform = process.platform) {
  if (platform === 'darwin') {
    return 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  }
  if (platform === 'linux') {
    return 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  }
  return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
}

/** Giá trị header sec-ch-ua-platform tương ứng. */
function getSecChUaPlatform(platform = process.platform) {
  if (platform === 'win32') return '"Windows"';
  if (platform === 'darwin') return '"macOS"';
  return '"Linux"';
}

module.exports = {
  getFallbackUserDataDir,
  getSharedDataDir,
  getPlatformKey,
  getDefaultChromeUserAgent,
  getSecChUaPlatform,
};
