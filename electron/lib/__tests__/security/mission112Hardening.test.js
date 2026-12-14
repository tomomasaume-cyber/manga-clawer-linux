'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

let mockUserDataDir = '';
jest.mock('electron', () => ({
  app: {
    getPath: jest.fn(() => mockUserDataDir),
  },
}), { virtual: true });

const NcnnBatchRunner = require('../../upscale/NcnnBatchRunner');
const { downloadEngine } = require('../../upscale/BinaryDownloader');
const { UpscaleEngine } = require('../../upscale/UpscaleEngine');
const { writeJsonAtomic } = require('../../translate/session/paths');
const { createProject } = require('../../translate/session/projectStore');

describe('Mission 112 — Upscale Pipeline & Translate Session Paths/Store Hardening', () => {
  let tmpDirs = [];

  function makeTmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    jest.restoreAllMocks();
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tmpDirs = [];
    mockUserDataDir = '';
  });

  test('NcnnBatchRunner upscaleBatch rejects non-directory outputDir cleanly and refuses writing through regular-file parent', async () => {
    const root = makeTmpDir('m112-ncnn-');
    const fakeBin = path.join(root, 'realesrgan-ncnn-vulkan');
    const inImg = path.join(root, 'in.png');
    const fileAsOutDir = path.join(root, 'not-a-dir');

    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(inImg, 'png', 'utf8');
    fs.writeFileSync(fileAsOutDir, 'regular-file', 'utf8');

    const runner = new NcnnBatchRunner({ resolveBinaryPath: () => fakeBin, isBinaryAvailable: () => true });
    const res = await runner.upscaleBatch(
      [{ absolutePath: inImg, fileName: 'in.png' }],
      { binaryPath: fakeBin, engineId: 'realesrgan', outputDir: fileAsOutDir }
    );
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/directory|symlink/i);
  });

  test('BinaryDownloader downloadEngine rejects regular-file destRoot, platformDir, and tmpDir cleanly', async () => {
    const root = makeTmpDir('m112-dl-');
    const fileDestRoot = path.join(root, 'file-root');
    fs.writeFileSync(fileDestRoot, 'not-a-dir', 'utf8');

    const resRoot = await downloadEngine('waifu2x', { destRoot: fileDestRoot, platform: 'mac-arm64' });
    expect(resRoot.ok).toBe(false);

    const destRoot = path.join(root, 'upscale');
    fs.mkdirSync(destRoot, { recursive: true });
    fs.writeFileSync(path.join(destRoot, 'mac-arm64'), 'not-a-dir', 'utf8');

    const resPlat = await downloadEngine('waifu2x', { destRoot, platform: 'mac-arm64' });
    expect(resPlat.ok).toBe(false);

    const destRoot2 = path.join(root, 'upscale2');
    fs.mkdirSync(destRoot2, { recursive: true });
    fs.writeFileSync(path.join(destRoot2, '.tmp'), 'not-a-dir', 'utf8');

    const resTmp = await downloadEngine('waifu2x', { destRoot: destRoot2, platform: 'mac-arm64' });
    expect(resTmp.ok).toBe(false);
  });

  test('UpscaleEngine upscaleImage rejects regular-file outputDir without spawning', async () => {
    const root = makeTmpDir('m112-engine-');
    const resDir = path.join(root, 'res');
    const userDir = path.join(root, 'user');
    const binDir = path.join(resDir, 'upscale', 'win-x64');
    const platDir = process.platform === 'darwin'
      ? (process.arch === 'arm64' ? 'mac-arm64' : 'mac-x64')
      : (process.platform === 'win32' ? 'win-x64' : 'linux-x64');
    const realBinDir = path.join(resDir, 'upscale', platDir);
    const binName = process.platform === 'win32' ? 'waifu2x-ncnn-vulkan.exe' : 'waifu2x-ncnn-vulkan';
    const fakeBin = path.join(realBinDir, binName);
    const inImg = path.join(root, 'page.png');
    const fileAsOutDir = path.join(root, 'out-file');

    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(realBinDir, { recursive: true });
    fs.mkdirSync(userDir, { recursive: true });
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(inImg, 'img', 'utf8');
    fs.writeFileSync(fileAsOutDir, 'regular-file', 'utf8');

    const engine = new UpscaleEngine(resDir, userDir);
    const res = await engine.upscaleImage({
      engineId: 'waifu2x',
      modelId: 'cunet',
      input: inImg,
      output: path.join(fileAsOutDir, 'out.png'),
    });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/directory|symlink|non-directory/i);
  });

  test('session paths writeJsonAtomic rejects control chars, trims valid padded paths, and refuses symlink target without overwriting victim', () => {
    const root = makeTmpDir('m112-paths-');
    const victim = path.join(root, 'victim.txt');
    const symJson = path.join(root, 'sym.json');
    const paddedJson = path.join(root, 'sub', 'ok.json');

    fs.writeFileSync(victim, 'preserve-json-victim', 'utf8');
    fs.symlinkSync(victim, symJson);

    expect(() => writeJsonAtomic(`${path.join(root, 'bad.json')}\n`, { a: 1 })).toThrow(/Invalid filePath/i);
    expect(() => writeJsonAtomic(symJson, { a: 1 })).toThrow(/symlink/i);
    expect(fs.lstatSync(symJson).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(victim, 'utf8')).toBe('preserve-json-victim');

    writeJsonAtomic(`  ${paddedJson}  `, { ok: true });
    expect(fs.existsSync(paddedJson)).toBe(true);
  });

  test('projectStore createProject rejects regular-file or symlinked projects root cleanly', () => {
    const root = makeTmpDir('m112-proj-');
    mockUserDataDir = root;
    const sessionDir = path.join(root, 'manga-studio-session');
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'projects'), 'not-a-directory', 'utf8');

    const res = createProject({ name: 'Test Project' });
    expect(res.success).toBe(false);
  });
});
