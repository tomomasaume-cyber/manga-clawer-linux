'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const tempRoots = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  jest.restoreAllMocks();
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup */
    }
  }
});

describe('Mission 130 Hardening', () => {
  test('upscale/BinaryDownloader rejects nested symlinked destRoot and spoofed symlink dirent entries in findBinaryInDir', async () => {
    const root = makeTempDir('m130-bd-root-');
    const outside = makeTempDir('m130-bd-out-');
    const binDir = path.join(root, 'bins');
    fs.mkdirSync(binDir, { recursive: true });
    const realTarget = path.join(outside, 'evil-bin');
    fs.writeFileSync(realTarget, 'evil');
    const binName = process.platform === 'win32' ? 'waifu2x-ncnn-vulkan.exe' : 'waifu2x-ncnn-vulkan';
    fs.symlinkSync(realTarget, path.join(binDir, binName));

    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const https = require('https');
    const httpsSpy = jest.spyOn(https, 'get').mockImplementation(() => {
      throw new Error('Network should not be called');
    });
    const { downloadEngine, findBinaryInDir } = require('../../upscale/BinaryDownloader');
    const res = await downloadEngine('waifu2x', {
      destRoot: path.join(symParent, 'nested-dest', 'upscale'),
      onLog: jest.fn(),
    });
    expect(res.ok).toBe(false);
    expect(httpsSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(outside, 'nested-dest'))).toBe(false);

    const realReaddirSync = fs.readdirSync.bind(fs);
    jest.spyOn(fs, 'readdirSync').mockImplementation((target, opts) => {
      if (path.resolve(String(target)) === path.resolve(binDir) && opts && opts.withFileTypes) {
        return [{ name: binName, isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false }];
      }
      return realReaddirSync(target, opts);
    });
    expect(findBinaryInDir(binDir, 'waifu2x-ncnn-vulkan')).toBeNull();
  });

  test('upscale/NcnnBatchRunner rejects nested symlinked targetDest without creating dirs through symlinks', async () => {
    const root = makeTempDir('m130-nbr-root-');
    const outside = makeTempDir('m130-nbr-out-');
    const srcImg = path.join(root, '01.png');
    fs.writeFileSync(srcImg, TINY_PNG);

    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const NcnnBatchRunner = require('../../upscale/NcnnBatchRunner');
    const runner = new NcnnBatchRunner();
    const nestedDest = path.join(symParent, 'nested-out', '01.png');
    const res = await runner.finalizeOutputFile(srcImg, nestedDest, { enabled: false });
    expect(res.success).toBe(false);
    expect(fs.existsSync(path.join(outside, 'nested-out'))).toBe(false);
  });

  test('upscale/UpscaleEngine refuses nested symlinked output and input ancestors in upscaleBatch and upscaleImage', async () => {
    const root = makeTempDir('m130-ue-root-');
    const outside = makeTempDir('m130-ue-out-');
    const resDir = path.join(root, 'resources');
    const userData = path.join(root, 'userData');
    const platDir =
      process.platform === 'win32'
        ? 'win-x64'
        : process.arch === 'arm64'
          ? 'mac-arm64'
          : 'mac-x64';
    const binDir = path.join(resDir, 'upscale', platDir);
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(userData, { recursive: true });
    const binPath = path.join(binDir, process.platform === 'win32' ? 'waifu2x-ncnn-vulkan.exe' : 'waifu2x-ncnn-vulkan');
    fs.writeFileSync(binPath, 'mock-bin');

    const realIn = path.join(root, '01.png');
    fs.writeFileSync(realIn, TINY_PNG);
    const outNested = path.join(outside, 'in');
    fs.mkdirSync(outNested, { recursive: true });
    fs.writeFileSync(path.join(outNested, '01.png'), TINY_PNG);

    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const { UpscaleEngine } = require('../../upscale/UpscaleEngine');
    const engine = new UpscaleEngine(resDir, userData);
    jest.spyOn(engine, 'prepareBinary').mockImplementation(() => {});

    const singleOutRes = await engine.upscaleImage({
      engineId: 'waifu2x',
      modelId: 'waifu2x-cunet',
      input: realIn,
      output: path.join(symParent, 'nested-out', 'out.png'),
    });
    expect(singleOutRes.success).toBe(false);
    expect(fs.existsSync(path.join(outside, 'nested-out'))).toBe(false);

    const batchRes = await engine.upscaleBatch({
      engineId: 'waifu2x',
      modelId: 'waifu2x-cunet',
      images: [{ input: path.join(symParent, 'in', '01.png'), output: path.join(root, 'ok.png') }],
    });
    expect(batchRes.completed).toBe(0);
    expect(batchRes.failed).toBe(1);
  });

  test('upscale/imageOptimizer blocks nested symlinked dest and source ancestors', async () => {
    const root = makeTempDir('m130-io-root-');
    const outside = makeTempDir('m130-io-out-');
    const outsideIn = path.join(outside, 'in');
    fs.mkdirSync(outsideIn, { recursive: true });
    fs.writeFileSync(path.join(outsideIn, '01.png'), TINY_PNG);

    const validIn = path.join(root, '01.png');
    fs.writeFileSync(validIn, TINY_PNG);
    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const { optimizeUpscaledImage } = require('../../upscale/imageOptimizer');
    const resOut = await optimizeUpscaledImage(
      validIn,
      path.join(symParent, 'nested-out', 'opt.png'),
      { enabled: false },
    );
    expect(resOut.success).toBe(false);
    expect(fs.existsSync(path.join(outside, 'nested-out'))).toBe(false);

    const resIn = await optimizeUpscaledImage(
      path.join(symParent, 'in', '01.png'),
      path.join(root, 'safe.png'),
      { enabled: false },
    );
    expect(resIn.success).toBe(false);
  });

  test('export/rename/renameApply refuses delete and rename ops traversing nested symlinked ancestors', async () => {
    const root = makeTempDir('m130-ra-root-');
    const outside = makeTempDir('m130-ra-out-');
    const nestedOut = path.join(outside, 'nested');
    fs.mkdirSync(nestedOut, { recursive: true });
    const secretFile = path.join(nestedOut, 'secret.txt');
    fs.writeFileSync(secretFile, 'keep-me');

    const symParent = path.join(root, 'sym-parent');
    fs.symlinkSync(outside, symParent);

    const { applyRenamePlan } = require('../../export/rename/renameApply');
    const trashMock = jest.fn(async () => {});

    const delRes = await applyRenamePlan({
      ops: [{ opType: 'delete', fromAbs: path.join(symParent, 'nested', 'secret.txt') }],
      trashItem: trashMock,
    });
    expect(delRes.ok).toBe(false);
    expect(trashMock).not.toHaveBeenCalled();

    const renRes = await applyRenamePlan({
      ops: [
        {
          opType: 'rename',
          fromAbs: path.join(symParent, 'nested', 'secret.txt'),
          toAbs: path.join(symParent, 'nested', 'renamed.txt'),
        },
      ],
    });
    expect(renRes.ok).toBe(false);
    expect(fs.existsSync(secretFile)).toBe(true);
  });
});
