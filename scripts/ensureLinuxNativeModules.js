#!/usr/bin/env node
/**
 * Ensure Linux native modules are present before electron-builder --linux.
 *
 * sharp / @napi-rs/canvas tải binary native theo optionalDependencies của nền tảng hiện tại.
 * Khi build từ máy khác (hoặc node_modules cài bằng --omit=optional), bản linux-x64 có thể
 * bị thiếu → app đóng gói sẽ crash khi load sharp/canvas.
 */
'use strict';

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const projectRoot = path.join(__dirname, '..');

const installPackages = [
  '@img/sharp-linux-x64@0.34.5',
  '@img/sharp-libvips-linux-x64@1.2.4',
  '@napi-rs/canvas-linux-x64-gnu@0.1.97',
];

const requiredRelativePaths = [
  'node_modules/@img/sharp-linux-x64/package.json',
  'node_modules/@img/sharp-libvips-linux-x64/package.json',
  'node_modules/@napi-rs/canvas-linux-x64-gnu/package.json',
];

function pathExists(relativePath) {
  return fs.existsSync(path.join(projectRoot, relativePath));
}

function allRequiredPresent() {
  return requiredRelativePaths.every(pathExists);
}

function installLinuxNativeModules() {
  const installCommand = [
    'npm',
    'install',
    '--force',
    '--no-save',
    '--ignore-scripts',
    ...installPackages,
  ].join(' ');
  console.log(`[ensure-linux-native] ${installCommand}`);
  execSync(installCommand, { cwd: projectRoot, stdio: 'inherit' });
}

function assertRequiredPresent() {
  const missingPaths = requiredRelativePaths.filter((relativePath) => !pathExists(relativePath));
  if (missingPaths.length === 0) {
    console.log('[ensure-linux-native] All Linux native modules are present.');
    return;
  }
  console.error('[ensure-linux-native] Missing required Linux native modules:');
  for (const missingPath of missingPaths) {
    console.error(`  - ${missingPath}`);
  }
  console.error('[ensure-linux-native] Linux builds will crash (sharp linux-x64). Aborting.');
  process.exit(1);
}

if (allRequiredPresent()) {
  console.log('[ensure-linux-native] Linux native modules already on disk.');
} else {
  installLinuxNativeModules();
}
assertRequiredPresent();
