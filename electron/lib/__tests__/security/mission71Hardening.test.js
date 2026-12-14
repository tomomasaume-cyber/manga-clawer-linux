'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const comixCrypto = require('../../download/connector/comixCrypto');
const checkSharp = require('../../shared/checkSharp');
const logger = require('../../shared/logger');
const ortLoader = require('../../translate/pipeline/ortLoader');
const getChapterSourceSizesMod = require('../../library/getChapterSourceSizes');
const { defaultExtrasManager } = require('../../extras/ExtrasManager');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Mission 71 — Backend Security & Robustness Hardening', () => {
  const tempDirs = [];

  afterEach(() => {
    jest.restoreAllMocks();
    logger.detachLogSink();
    if (typeof checkSharp.resetSharpCache === 'function') {
      checkSharp.resetSharpCache();
    }
    ortLoader.resetOrt();
    delete globalThis.__comixAk;

    while (tempDirs.length) {
      const dir = tempDirs.pop();
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (_) {}
    }
  });

  describe('comixCrypto hardening', () => {
    test('signComixApiPath rejects CRLF, NUL, oversized paths, and non-function lG fallback', () => {
      expect(() => comixCrypto.signComixApiPath('/chapters/1\r\nX-Injected: 1')).toThrow();
      expect(() => comixCrypto.signComixApiPath('/chapters/1\0')).toThrow();
      expect(() => comixCrypto.signComixApiPath('/' + 'a'.repeat(9000))).toThrow();

      globalThis.__comixAk = { ho: null, lG: 'not-a-function' };
      expect(() => comixCrypto.signComixApiPath('/chapters/10805545')).toThrow(
        /signing helper is not available/i
      );
    });

    test('decryptComixEncPayload rejects oversized payloads and non-function eB fallback', () => {
      const huge = 'A'.repeat(16 * 1024 * 1024 + 10);
      expect(() => comixCrypto.decryptComixEncPayload(huge)).toThrow(/exceeds maximum/i);

      globalThis.__comixAk = { vQ: null, eB: 12345 };
      expect(() => comixCrypto.decryptComixEncPayload('abc')).toThrow(
        /decryption helper is not available/i
      );
    });

    test('serializeComixQuery filters prototype-pollution keys and handles circular refs without throwing', () => {
      const circular = { a: '1' };
      circular.self = circular;

      expect(() => comixCrypto.serializeComixQuery(circular)).not.toThrow();

      const polluted = JSON.parse(
        '{"__proto__":{"polluted":"yes"},"constructor":"bad","prototype":"bad","limit":20}'
      );
      const serialized = comixCrypto.serializeComixQuery(polluted);
      expect(serialized).toBe('limit=20');
      expect({}.polluted).toBeUndefined();
    });

    test('buildComixSignedApiUrl rejects unsafe origins, credentials, CRLF, traversal, and prototype collisions', () => {
      expect(() =>
        comixCrypto.buildComixSignedApiUrl('/chapters/1', {}, 'javascript:alert(1)')
      ).toThrow(/Invalid Comix API origin/i);
      expect(() =>
        comixCrypto.buildComixSignedApiUrl('/chapters/1', {}, 'file:///etc/passwd')
      ).toThrow(/Invalid Comix API origin/i);
      expect(() =>
        comixCrypto.buildComixSignedApiUrl('/chapters/1', {}, 'https://user:pass@comix.to')
      ).toThrow(/Invalid Comix API origin/i);
      expect(() =>
        comixCrypto.buildComixSignedApiUrl('/chapters/1', {}, 'https://comix.to\r\nEvil: 1')
      ).toThrow(/Invalid Comix API origin/i);
      expect(() =>
        comixCrypto.buildComixSignedApiUrl('/manga/../admin/secret', {})
      ).toThrow(/Invalid Comix API path/i);

      const url = comixCrypto.buildComixSignedApiUrl('/chapters/1?toString=ok&__proto__=evil');
      expect(url).toContain('https://comix.to/api/v1/chapters/1?');
      expect(url).toContain('toString=ok');
      expect(url).not.toContain('__proto__');
    });

    test('extractComixTitleSlug and extractComixChapterId strip query/hash and reject traversal/control chars', () => {
      expect(
        comixCrypto.extractComixTitleSlug('https://comix.to/title/9058-slug?foo=1#bar')
      ).toBe('9058-slug');
      expect(comixCrypto.extractComixTitleSlug('https://comix.to/title/..')).toBeNull();
      expect(comixCrypto.extractComixTitleSlug('https://comix.to/title/bad\nline')).toBeNull();
      expect(
        comixCrypto.extractComixChapterId('https://comix.to/title/9058-slug/12345-ch-1?x=1#p2')
      ).toBe('12345');
      expect(
        comixCrypto.extractComixChapterId('https://comix.to/title/9058-slug/12345-ch-1\r\n')
      ).toBe('');
    });

    test('parseComixChapterApiItems drops unsafe href schemes and sanitizes pagination numbers', () => {
      const parsed = comixCrypto.parseComixChapterApiItems({
        result: {
          items: [
            { url: 'javascript:alert(1)', number: 1 },
            { url: 'data:text/html,<script>', number: 2 },
            { url: '//evil.com/phish', number: 3 },
            { url: '/title/9058-slug/123-chapter-1', number: 4, group: { name: 'Scan' } },
          ],
          total: -5,
          page: Number.NaN,
          lastPage: Infinity,
        },
      });
      expect(parsed.items).toEqual([
        { href: '/title/9058-slug/123-chapter-1', num: '4', group: 'Scan' },
      ]);
      expect(parsed.total).toBe(1);
      expect(parsed.page).toBe(1);
      expect(parsed.lastPage).toBe(1);
    });

    test('buildComixChapterImageUrls drops non-http(s) image URLs and sanitizes ext fragments', () => {
      const urls = comixCrypto.buildComixChapterImageUrls({
        pages: [
          { url: 'javascript:alert(1)' },
          { url: 'data:image/png;base64,AAA' },
          { url: 'https://cdn.example/img1.png#frag_payload?v=1', s: 1 },
          { url: 'https://cdn.example/img2.weird<script>?x=1' },
        ],
      });
      expect(urls).toEqual([
        { imageUrl: 'https://cdn.example/img1.png#frag_payload?v=1', ext: 'png', scramble: true },
        { imageUrl: 'https://cdn.example/img2.weird<script>?x=1', ext: 'webp', scramble: false },
      ]);
    });
  });

  describe('checkSharp hardening', () => {
    test('isSharpAvailable and getSharp reject non-function sharp exports and resetSharpCache resets state', () => {
      expect(typeof checkSharp.resetSharpCache).toBe('function');

      jest.resetModules();
      jest.doMock('sharp', () => ({ notAFunction: true }), { virtual: true });
      const isolated = require('../../shared/checkSharp');
      expect(isolated.isSharpAvailable()).toBe(false);
      expect(isolated.getSharp()).toBeNull();
      jest.dontMock('sharp');
    });

    test('tryInstallSharpForWindows refuses safely on userData error, asar appRoot, or symlink flagFile', async () => {
      const ok1 = await checkSharp.tryInstallSharpForWindows({
        platform: 'win32',
        requireSharp: () => {
          throw new Error('missing');
        },
        getUserDataDir: () => {
          throw new Error('electron unavailable');
        },
      });
      expect(ok1).toBe(false);

      const userDir = makeTempDir('m71-sharp-ud-');
      tempDirs.push(userDir);
      const runSpy = jest.fn();

      const okAsar = await checkSharp.tryInstallSharpForWindows({
        platform: 'win32',
        requireSharp: () => {
          throw new Error('missing');
        },
        getUserDataDir: () => userDir,
        appRoot: path.join(userDir, 'app.asar', 'dist'),
        runNpmInstall: runSpy,
      });
      expect(okAsar).toBe(false);
      expect(runSpy).not.toHaveBeenCalled();

      const targetFile = path.join(userDir, 'outside.txt');
      fs.writeFileSync(targetFile, 'keep-me');
      const flagFile = path.join(userDir, '.sharp-install-attempted');
      fs.symlinkSync(targetFile, flagFile);

      const okSymlink = await checkSharp.tryInstallSharpForWindows({
        platform: 'win32',
        requireSharp: () => {
          throw new Error('missing');
        },
        getUserDataDir: () => userDir,
        appRoot: process.cwd(),
        runNpmInstall: runSpy,
      });
      expect(okSymlink).toBe(false);
      expect(runSpy).not.toHaveBeenCalled();
      expect(fs.readFileSync(targetFile, 'utf8')).toBe('keep-me');
    });

    test('tryInstallSharpForWindows uses safe array args without --force, creates flag atomically, and resets cache even if resolveSharp throws', async () => {
      const userDir = makeTempDir('m71-sharp-install-');
      tempDirs.push(userDir);
      let loaded = false;
      const runSpy = jest.fn(() => {
        loaded = true;
      });
      const fakeSharp = Object.assign(() => {}, { cache: jest.fn() });

      const result = await checkSharp.tryInstallSharpForWindows({
        platform: 'win32',
        getUserDataDir: () => userDir,
        appRoot: process.cwd(),
        requireSharp: () => {
          if (!loaded) throw new Error('not installed yet');
          return fakeSharp;
        },
        resolveSharp: () => {
          throw new Error('resolve failure should not skip cache reset');
        },
        runNpmInstall: runSpy,
      });

      expect(result).toBe(true);
      expect(runSpy).toHaveBeenCalledTimes(1);
      const [npmArgs] = runSpy.mock.calls[0];
      expect(Array.isArray(npmArgs)).toBe(true);
      expect(npmArgs).not.toContain('--force');
      expect(npmArgs).toContain('sharp');

      const flagPath = path.join(userDir, '.sharp-install-attempted');
      expect(fs.lstatSync(flagPath).isFile()).toBe(true);
    });
  });

  describe('logger hardening', () => {
    test('LogLevel is frozen and ansi/newlines/secrets are sanitized in message, namespace, and data without mutation', () => {
      expect(Object.isFrozen(logger.LogLevel)).toBe(true);

      const captured = [];
      logger.attachLogSink((level, message, data) => {
        captured.push({ level, message, data });
      });

      jest.spyOn(console, 'info').mockImplementation(() => {});

      const inputObj = {
        authorization: 'Bearer super-secret-jwt-123',
        nested: { apiKey: 'sk-secret-key', ok: 'visible' },
        url: 'https://example.com/cb?api_key=abc123&page=2',
      };

      const log = logger.createLogger('auth\n[FORGED]');
      log.info(
        'line1\r\n[INFO] forged \x1b[31mred\x1b[0m <private>hidden-cookie</private> Bearer topsecret999',
        inputObj
      );

      expect(captured).toHaveLength(1);
      expect(captured[0].message).toContain('[auth_FORGED]');
      expect(captured[0].message).not.toMatch(/[\r\n]/);
      expect(captured[0].message).not.toContain('\x1b');
      expect(captured[0].message).not.toContain('hidden-cookie');
      expect(captured[0].message).not.toContain('topsecret999');
      expect(captured[0].data.authorization).toBe('[REDACTED]');
      expect(captured[0].data.nested.apiKey).toBe('[REDACTED]');
      expect(captured[0].data.nested.ok).toBe('visible');
      expect(captured[0].data.url).not.toContain('abc123');
      // Caller object must never be mutated
      expect(inputObj.authorization).toBe('Bearer super-secret-jwt-123');
      expect(inputObj.nested.apiKey).toBe('sk-secret-key');
    });

    test('handles circular data, Buffer, Error, and prevents recursive logSink infinite loops', () => {
      const circular = { name: 'node' };
      circular.self = circular;

      const sinkEvents = [];
      logger.attachLogSink((level, message, data) => {
        sinkEvents.push({ level, message, data });
        // Re-entrant logging inside sink must not infinite loop
        logger.info('re-entrant log attempt');
      });

      jest.spyOn(console, 'warn').mockImplementation(() => {});
      jest.spyOn(console, 'info').mockImplementation(() => {});

      logger.warn('buf + err + circ', {
        circular,
        buf: Buffer.from('secret-bytes'),
        err: new Error('boom Bearer abc123'),
      });

      expect(sinkEvents).toHaveLength(1);
      expect(sinkEvents[0].data.circular.self).toBe('[Circular]');
      expect(String(sinkEvents[0].data.buf)).toMatch(/Buffer\(12\)/);
      expect(sinkEvents[0].data.err.message).not.toContain('abc123');
    });
  });

  describe('ortLoader hardening', () => {
    test('rejects invalid, relative, symlinked, wrong-package, and traversing onnxDir paths', () => {
      const root = makeTempDir('m71-ort-');
      tempDirs.push(root);

      expect(ortLoader._validateOnnxDir('')).toBeNull();
      expect(ortLoader._validateOnnxDir('relative/onnxruntime')).toBeNull();
      expect(ortLoader._validateOnnxDir('/tmp/bad\0dir')).toBeNull();

      // Symlinked onnxDir
      const realPkgDir = path.join(root, 'real-onnx');
      fs.mkdirSync(realPkgDir, { recursive: true });
      fs.writeFileSync(
        path.join(realPkgDir, 'package.json'),
        JSON.stringify({ name: 'onnxruntime-node', main: 'index.js' })
      );
      fs.writeFileSync(path.join(realPkgDir, 'index.js'), 'module.exports = {};');

      const symlinkDir = path.join(root, 'symlink-onnx');
      fs.symlinkSync(realPkgDir, symlinkDir);
      expect(ortLoader._validateOnnxDir(symlinkDir)).toBeNull();

      // Wrong package name
      const evilNameDir = path.join(root, 'evil-name');
      fs.mkdirSync(evilNameDir, { recursive: true });
      fs.writeFileSync(
        path.join(evilNameDir, 'package.json'),
        JSON.stringify({ name: 'evil-pkg', main: 'index.js' })
      );
      expect(ortLoader._validateOnnxDir(evilNameDir)).toBeNull();

      // Traversing main entry
      const evilMainDir = path.join(root, 'evil-main');
      fs.mkdirSync(evilMainDir, { recursive: true });
      fs.writeFileSync(
        path.join(evilMainDir, 'package.json'),
        JSON.stringify({ name: 'onnxruntime-node', main: '../../outside.js' })
      );
      expect(ortLoader._validateOnnxDir(evilMainDir)).toBeNull();

      // Valid directory
      expect(ortLoader._validateOnnxDir(realPkgDir)).toBe(fs.realpathSync(realPkgDir));
    });

    test('getOrt ignores malicious extras onnxDir without executing its code', () => {
      const root = makeTempDir('m71-ort-exec-');
      tempDirs.push(root);

      const evilDir = path.join(root, 'evil-onnx');
      fs.mkdirSync(evilDir, { recursive: true });
      const marker = path.join(root, 'pwned.txt');
      fs.writeFileSync(
        path.join(evilDir, 'package.json'),
        JSON.stringify({ name: 'not-onnxruntime', main: 'index.js' })
      );
      fs.writeFileSync(
        path.join(evilDir, 'index.js'),
        `require('fs').writeFileSync(${JSON.stringify(marker)}, 'executed'); module.exports = { InferenceSession: function(){} };`
      );

      jest.spyOn(defaultExtrasManager, 'getOnnxRuntimePath').mockReturnValue(evilDir);
      const ort = ortLoader.getOrt();
      expect(typeof ort.InferenceSession).toBe('function');
      expect(fs.existsSync(marker)).toBe(false);
    });

    test('_ensureOnnxCommonInExtras refuses symlinked node_modules escaping onnxDir', () => {
      const root = makeTempDir('m71-ort-nm-');
      const outside = makeTempDir('m71-ort-outside-');
      tempDirs.push(root, outside);

      const onnxDir = path.join(root, 'onnxruntime');
      fs.mkdirSync(onnxDir, { recursive: true });
      fs.writeFileSync(
        path.join(onnxDir, 'package.json'),
        JSON.stringify({ name: 'onnxruntime-node', main: 'index.js' })
      );
      fs.writeFileSync(path.join(onnxDir, 'index.js'), 'module.exports = {};');
      fs.symlinkSync(outside, path.join(onnxDir, 'node_modules'));

      ortLoader._ensureOnnxCommonInExtras(onnxDir);
      expect(fs.existsSync(path.join(outside, 'onnxruntime-common'))).toBe(false);
    });

    test('Module._resolveFilename hook resolves onnxruntime-common without infinite recursion', () => {
      ortLoader.getOrt();
      expect(() => Module._resolveFilename('onnxruntime-common', module, false)).not.toThrow();
    });
  });

  describe('getChapterSourceSizes hardening', () => {
    test('blocks path traversal, separators, NUL bytes, and symlinked chapter folders escaping mangaDir', async () => {
      const root = makeTempDir('m71-sizes-');
      const outside = makeTempDir('m71-sizes-outside-');
      tempDirs.push(root, outside);

      const mangaDir = path.join(root, 'manga');
      fs.mkdirSync(path.join(mangaDir, 'valid-ch'), { recursive: true });
      fs.writeFileSync(path.join(mangaDir, 'valid-ch', 'page1.jpg'), Buffer.alloc(128));

      fs.mkdirSync(path.join(root, 'sibling-secret'), { recursive: true });
      fs.writeFileSync(path.join(root, 'sibling-secret', 'secret.txt'), Buffer.alloc(512));
      fs.writeFileSync(path.join(outside, 'secret.bin'), Buffer.alloc(1024));
      fs.symlinkSync(outside, path.join(mangaDir, 'symlink-ch'));

      const out = await getChapterSourceSizesMod.getChapterSourceSizes(mangaDir, [
        { title: 'Valid', folderBasename: 'valid-ch' },
        { title: 'Traversal', folderBasename: '../sibling-secret' },
        { title: 'Nested', folderBasename: 'valid-ch/sub' },
        { title: 'WinSep', folderBasename: '..\\sibling-secret' },
        { title: 'Nul', folderBasename: 'valid-ch\0x' },
        { title: 'Symlink', folderBasename: 'symlink-ch' },
        { title: 'Absolute', folderBasename: outside },
      ]);

      expect(out.map((r) => r.sizeBytes)).toEqual([128, 0, 0, 0, 0, 0, 0]);
    });

    test('folderSizeBytes skips symlinked root, symlinked files, and symlinked subdirectories', async () => {
      const root = makeTempDir('m71-fsize-');
      const outside = makeTempDir('m71-fsize-out-');
      tempDirs.push(root, outside);

      const outsideFile = path.join(outside, 'big.bin');
      fs.writeFileSync(outsideFile, Buffer.alloc(4096));

      const chDir = path.join(root, 'ch');
      fs.mkdirSync(chDir, { recursive: true });
      fs.writeFileSync(path.join(chDir, 'real.jpg'), Buffer.alloc(64));
      fs.symlinkSync(outsideFile, path.join(chDir, 'link.jpg'));
      fs.symlinkSync(outside, path.join(chDir, 'link-dir'));

      const linkRoot = path.join(root, 'link-root');
      fs.symlinkSync(outside, linkRoot);

      expect(await getChapterSourceSizesMod.folderSizeBytes(chDir)).toBe(64);
      expect(await getChapterSourceSizesMod.folderSizeBytes(linkRoot)).toBe(0);
      expect(await getChapterSourceSizesMod.folderSizeBytes('bad\0path')).toBe(0);
    });

    test('formatSourceSizeMb safely handles NaN, Infinity, negative numbers, and non-numeric input', () => {
      expect(getChapterSourceSizesMod.formatSourceSizeMb(Number.NaN)).toBe('0');
      expect(getChapterSourceSizesMod.formatSourceSizeMb(Infinity)).toBe('0');
      expect(getChapterSourceSizesMod.formatSourceSizeMb(-Infinity)).toBe('0');
      expect(getChapterSourceSizesMod.formatSourceSizeMb(-500)).toBe('0');
      expect(getChapterSourceSizesMod.formatSourceSizeMb('abc')).toBe('0');
    });
  });
});
