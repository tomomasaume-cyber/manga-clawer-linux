'use strict';

const path = require('path');

function foldsCaseOnPlatform(platform_value = process.platform) {
  // Windows NTFS and typical macOS APFS volumes are case-insensitive.
  return platform_value === 'win32' || platform_value === 'darwin';
}

function toSafeString(value) {
  if (value === undefined || value === null || typeof value === 'symbol') return '';
  return String(value);
}

function normalizeKey(text_value) {
  const raw = toSafeString(text_value);
  const nfc = raw.normalize('NFC');
  if (foldsCaseOnPlatform()) return nfc.toLowerCase();
  return nfc;
}

/** NFC-only string compare — detects display/case changes even when the FS folds case. */
function displayNamesDiffer(left_name, right_name) {
  return toSafeString(left_name).normalize('NFC') !== toSafeString(right_name).normalize('NFC');
}

function namesEqual(left_name, right_name) {
  return normalizeKey(left_name) === normalizeKey(right_name);
}

function pathsEqual(left_path, right_path) {
  if (typeof left_path !== 'string' || typeof right_path !== 'string') return false;
  if (left_path.includes('\0') || right_path.includes('\0')) return false;
  const pathMod = process.platform === 'win32' ? path.win32 : path.posix;
  return normalizeKey(pathMod.normalize(left_path)) === normalizeKey(pathMod.normalize(right_path));
}

module.exports = {
  namesEqual,
  pathsEqual,
  normalizeKey,
  displayNamesDiffer,
  foldsCaseOnPlatform,
};
