'use strict';

jest.mock('electron', () => ({
  app: { userAgentFallback: '' },
  BrowserWindow: jest.fn(),
  session: {
    defaultSession: {
      cookies: { get: jest.fn(async () => []) },
    },
  },
}));

const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');

const { ExtrasManager } = require('../../extras/ExtrasManager');
const NcnnBatchRunner = require('../../upscale/NcnnBatchRunner');
const { UpscaleEngine } = require('../../upscale/UpscaleEngine');
const { optimizeUpscaledImage } = require('../../upscale/imageOptimizer');
const {
  isGoogleSignInUrl,
  shouldShowOauthChildWindow,
  decideWindowOpenInPopup,
  applyCookiePopupRequestHeaders,
  openLoginPopupAndGetCookies,
  isAllowedPopupNavigationUrl,
} = require('../../platform/cookies/cookieExtractor');

const tmpDirs = [];

function makeTmpDir(prefix = 'm83-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) {
    const dir = tmpDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup errors */
    }
  }
});

describe('Mission 83 — ExtrasManager hardening', () => {
  test('constructor rejects control characters and deleteExtras refuses homedir and symlinks', () => {
    expect(() => new ExtrasManager('/tmp/bad\0extras')).toThrow();
    expect(() => new ExtrasManager('/tmp/bad\nextras')).toThrow();

    expect(() => new ExtrasManager(os.homedir()).deleteExtras()).toThrow();

    const dir = makeTmpDir('m83-ex-del-');
    const realTarget = path.join(dir, 'real-extras');
    fs.mkdirSync(realTarget, { recursive: true });
    fs.writeFileSync(path.join(realTarget, 'keep.txt'), 'safe');
    const linkDir = path.join(dir, 'link-extras');
    fs.symlinkSync(realTarget, linkDir);

    expect(() => new ExtrasManager(linkDir).deleteExtras()).toThrow();
    expect(fs.existsSync(path.join(realTarget, 'keep.txt'))).toBe(true);
  });

  test('getStatus, getUpscaleBinaryPath, and getOnnxRuntimePath reject symlinks and oversized manifests', () => {
    const dir = makeTmpDir('m83-ex-sym-');
    const extrasDir = path.join(dir, 'extras');
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(extrasDir, { recursive: true });
    fs.mkdirSync(path.join(extrasDir, 'upscale'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    const outsideBin = path.join(outside, process.platform === 'win32' ? 'waifu2x-ncnn-vulkan.exe' : 'waifu2x-ncnn-vulkan');
    fs.writeFileSync(outsideBin, 'bin');
    fs.symlinkSync(
      outsideBin,
      path.join(extrasDir, 'upscale', path.basename(outsideBin)),
    );
    fs.symlinkSync(outside, path.join(extrasDir, 'onnxruntime'));
    fs.symlinkSync(path.join(outside, 'secret.json'), path.join(extrasDir, 'manifest.json'));
    fs.writeFileSync(path.join(outside, 'secret.json'), JSON.stringify({ version: '9.9.9' }));

    const mgr = new ExtrasManager(extrasDir);
    expect(mgr.getUpscaleBinaryPath('waifu2x-ncnn-vulkan')).toBeNull();
    expect(mgr.getOnnxRuntimePath()).toBeNull();
    expect(mgr.getStatus().installed).toBe(false);

    // Oversized manifest check (> 1MB)
    const dir2 = makeTmpDir('m83-ex-big-');
    fs.mkdirSync(path.join(dir2, 'upscale'), { recursive: true });
    fs.writeFileSync(
      path.join(dir2, 'manifest.json'),
      JSON.stringify({ version: '1.0.0', pad: 'x'.repeat(1024 * 1024 + 64) }),
    );
    expect(new ExtrasManager(dir2).getStatus().installed).toBe(false);
  });

  test('downloadAndInstall and installFromZip reject untrusted URLs, control chars, and symlinked zips', async () => {
    const mgr = new ExtrasManager(makeTmpDir('m83-ex-dl-'));
    const directDownloader = require('../../extras/DirectDownloader');
    const spy = jest.spyOn(directDownloader, 'downloadDirectFile').mockImplementation(async () => ({}));

    try {
      await expect(mgr.downloadAndInstall('file:///etc/passwd')).rejects.toThrow();
      await expect(mgr.downloadAndInstall('http://github.com/org/repo/releases/download/v1/a.zip')).rejects.toThrow();
      await expect(mgr.downloadAndInstall('https://evil.example/extras.zip')).rejects.toThrow();
      await expect(mgr.downloadAndInstall('https://github.com/org/repo/a.zip\r\n')).rejects.toThrow();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }

    const symDir = makeTmpDir('m83-ex-zip-');
    const realZip = path.join(symDir, 'real.zip');
    fs.writeFileSync(realZip, 'not-extracted');
    const linkZip = path.join(symDir, 'link.zip');
    fs.symlinkSync(realZip, linkZip);

    await expect(mgr.installFromZip('bad\0.zip')).rejects.toThrow();
    await expect(mgr.installFromZip(linkZip)).rejects.toThrow(/symlink|không hợp lệ/i);
  });
});

describe('Mission 83 — NcnnBatchRunner hardening', () => {
  test('buildBatchArgs rejects CLI flag injection and control chars in paths/modelName/gpuId/outputFormat', () => {
    const runner = new NcnnBatchRunner();
    const base = { engineId: 'realesrgan', inputDir: '/tmp/in', outputDir: '/tmp/out' };

    expect(() => runner.buildBatchArgs({ ...base, inputDir: '/tmp/in\0' })).toThrow();
    expect(() => runner.buildBatchArgs({ ...base, outputDir: '/tmp/out\n' })).toThrow();
    expect(() => runner.buildBatchArgs({ ...base, modelName: '--evil-flag' })).toThrow();
    expect(() => runner.buildBatchArgs({ ...base, modelName: '../escape' })).toThrow();
    expect(() => runner.buildBatchArgs({ ...base, gpuId: '0 -i /etc/passwd' })).toThrow();
    expect(() => runner.buildBatchArgs({ ...base, outputFormat: 'png;rm' })).toThrow();

    const safeArgs = runner.buildBatchArgs({ ...base, modelName: 'realesrgan-x4plus-anime', gpuId: '0', scale: 99, outputFormat: 'webp' });
    expect(safeArgs).toContain('16');
    expect(safeArgs).toContain('webp');
  });

  test('finalizeOutputFile and upscaleBatch reject symlinks and control chars without executing', async () => {
    const dir = makeTmpDir('m83-ncnn-');
    const runner = new NcnnBatchRunner();

    const badRes = await runner.finalizeOutputFile('/tmp/a\0.png', path.join(dir, 'out.png'));
    expect(badRes.success).toBe(false);

    const outside = path.join(dir, 'outside.png');
    fs.writeFileSync(outside, 'secret');
    const realSrc = path.join(dir, 'src.png');
    fs.writeFileSync(realSrc, 'src');

    const linkDest = path.join(dir, 'link-dest.png');
    fs.symlinkSync(outside, linkDest);
    const symDestRes = await runner.finalizeOutputFile(realSrc, linkDest, { enabled: false });
    expect(symDestRes.success).toBe(false);
    expect(fs.readFileSync(outside, 'utf8')).toBe('secret');

    const linkSrc = path.join(dir, 'link-src.png');
    fs.symlinkSync(outside, linkSrc);
    const symSrcRes = await runner.finalizeOutputFile(linkSrc, path.join(dir, 'normal.png'), { enabled: false });
    expect(symSrcRes.success).toBe(false);

    const fakeBin = path.join(dir, 'real-bin');
    fs.writeFileSync(fakeBin, 'bin');
    const linkBin = path.join(dir, 'link-bin');
    fs.symlinkSync(fakeBin, linkBin);
    const batchRes = await runner.upscaleBatch(
      [{ absolutePath: realSrc, output: path.join(dir, 'o.png') }],
      { binaryPath: linkBin, engineId: 'waifu2x', outputDir: dir },
    );
    expect(batchRes.success).toBe(false);
  });
});

describe('Mission 83 — UpscaleEngine hardening', () => {
  test('buildArgs rejects control chars and ignores injected gpuId', () => {
    const engine = new UpscaleEngine('/fake/res', '/fake/user');
    expect(engine.buildArgs({ engineId: 'waifu2x', input: '/tmp/in\0.png', output: '/tmp/out.png' })).toEqual([]);
    expect(engine.buildArgs({ engineId: 'waifu2x', input: '/tmp/in.png', output: '/tmp/out\n.png' })).toEqual([]);

    const args = engine.buildArgs({
      engineId: 'waifu2x',
      modelId: 'cunet',
      input: '/tmp/in.png',
      output: '/tmp/out.png',
      gpuId: '0 -i /etc/passwd',
    });
    expect(args).not.toContain('-g');
  });

  test('upscaleImage and upscaleBatch reject symlinks and malformed entries without running binary', async () => {
    const dir = makeTmpDir('m83-ue-');
    const engine = new UpscaleEngine(dir, dir);
    jest.spyOn(engine._binaryManager, 'resolveBinaryPath').mockReturnValue('/bin/waifu2x');
    jest.spyOn(engine._binaryManager, 'isBinaryAvailable').mockReturnValue(true);
    jest.spyOn(engine, 'prepareBinary').mockImplementation(() => {});

    const outside = path.join(dir, 'outside.png');
    fs.writeFileSync(outside, 'img');
    const linkIn = path.join(dir, 'link-in.png');
    fs.symlinkSync(outside, linkIn);

    const badCtrl = await engine.upscaleImage({
      engineId: 'waifu2x',
      input: '/tmp/a\0.png',
      output: path.join(dir, 'o.png'),
    });
    expect(badCtrl.success).toBe(false);

    const symRes = await engine.upscaleImage({
      engineId: 'waifu2x',
      input: linkIn,
      output: path.join(dir, 'o.png'),
    });
    expect(symRes.success).toBe(false);
    expect(symRes.error).toMatch(/symlink/i);

    const batchRes = await engine.upscaleBatch({
      images: [null, { input: '/tmp/bad\0.png', output: path.join(dir, 'o.png') }],
      engineId: 'waifu2x',
    });
    expect(batchRes.failed).toBe(2);
    expect(batchRes.completed).toBe(0);
  });
});

describe('Mission 83 — imageOptimizer hardening', () => {
  test('rejects control chars, symlinks, and oversized inputs without copying', async () => {
    const dir = makeTmpDir('m83-opt-');
    const sample = path.join(dir, 'sample.png');
    await sharp({ create: { width: 10, height: 10, channels: 3, background: { r: 20, g: 30, b: 40 } } })
      .png()
      .toFile(sample);

    const ctrlRes = await optimizeUpscaledImage('/tmp/in\0.png', path.join(dir, 'out.png'));
    expect(ctrlRes.success).toBe(false);

    const outside = path.join(dir, 'outside.png');
    fs.writeFileSync(outside, 'KEEP');
    const linkSrc = path.join(dir, 'link-src.png');
    fs.symlinkSync(sample, linkSrc);
    const linkDest = path.join(dir, 'link-dest.png');
    fs.symlinkSync(outside, linkDest);

    const symSrcRes = await optimizeUpscaledImage(linkSrc, path.join(dir, 'o1.png'), { enabled: false });
    expect(symSrcRes.success).toBe(false);
    expect(symSrcRes.fallbackCopied).toBe(false);

    const symDestRes = await optimizeUpscaledImage(sample, linkDest, { enabled: false });
    expect(symDestRes.success).toBe(false);
    expect(symDestRes.fallbackCopied).toBe(false);
    expect(fs.readFileSync(outside, 'utf8')).toBe('KEEP');

    const sizeRes = await optimizeUpscaledImage(sample, path.join(dir, 'o2.png'), {
      enabled: true,
      maxInputBytes: 16,
    });
    expect(sizeRes.success).toBe(false);
    expect(sizeRes.fallbackCopied).toBe(false);
    expect(fs.existsSync(path.join(dir, 'o2.png'))).toBe(false);
  });
});

describe('Mission 83 — cookieExtractor hardening', () => {
  test('rejects accounts.google lookalike phishing hosts while preserving valid Google TLDs', () => {
    expect(isGoogleSignInUrl('https://accounts.google.evil.com/signin')).toBe(false);
    expect(isGoogleSignInUrl('https://accounts.google.attacker.net/o/oauth2')).toBe(false);
    expect(shouldShowOauthChildWindow('https://accounts.google.evil.com/signin')).toBe(false);
    expect(decideWindowOpenInPopup('https://accounts.google.evil.com/signin', 'https://manga.example/')).toBe('deny');

    expect(isGoogleSignInUrl('https://accounts.google.com/v3/signin')).toBe(true);
    expect(isGoogleSignInUrl('https://accounts.google.co.jp/v3/signin')).toBe(true);
    expect(shouldShowOauthChildWindow('https://accounts.google.com/o/oauth2/v2/auth')).toBe(true);
  });

  test('denies data:/javascript:/file:/about:srcdoc in decideWindowOpenInPopup and sanitizes navigation/headers', async () => {
    const base = 'https://manga.example/';
    expect(decideWindowOpenInPopup('data:text/html,<script>alert(1)</script>', base)).toBe('deny');
    expect(decideWindowOpenInPopup('about:srcdoc', base)).toBe('deny');
    expect(decideWindowOpenInPopup('javascript:alert(1)', base)).toBe('deny');
    expect(decideWindowOpenInPopup('file:///etc/passwd', base)).toBe('deny');
    expect(decideWindowOpenInPopup('about:blank', base)).toBe('allowChild');

    const headers = applyCookiePopupRequestHeaders(
      { Accept: 'text/html' },
      'https://manga.example/read',
      { chromeUa: 'Chrome/131\r\nX-Injected: 1', electronUa: 'Electron/1\nEvil: 2' },
    );
    expect(headers['User-Agent']).not.toMatch(/[\r\n]/);

    expect(isAllowedPopupNavigationUrl('https://manga.example/\r\n')).toBe(false);
    expect(isAllowedPopupNavigationUrl('https://user:pass@manga.example/')).toBe(false);
    expect(isAllowedPopupNavigationUrl('javascript:alert(1)')).toBe(false);
    expect(isAllowedPopupNavigationUrl('about:blank')).toBe(true);

    await expect(openLoginPopupAndGetCookies('https://manga.example/\r\n')).rejects.toThrow();
    await expect(openLoginPopupAndGetCookies('https://user:pass@manga.example/')).rejects.toThrow();
  });
});
