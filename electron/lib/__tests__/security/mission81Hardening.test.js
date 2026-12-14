'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const zlib = require('zlib');

const {
  GDriveAuth,
  defaultHttpPost,
  defaultHttpGetJson,
} = require('../../gdrive/gdriveAuth');
const { createCredentialStore } = require('../../gdrive/gdriveCredentialStore');
const { createIndexStore, emptyState, withDefaults } = require('../../gdrive/gdriveIndexStore');
const { createDownloadQueue, safeFileName } = require('../../gdrive/gdriveDownloadQueue');
const { BinaryManager } = require('../../upscale/BinaryManager');

const tmpDirs = [];

function makeTmpDir(prefix = 'm81-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function memStore(init = {}) {
  const data = { ...init };
  return {
    get: (k) => (k in data ? data[k] : null),
    set: (k, v) => { data[k] = v; },
    delete: (k) => { delete data[k]; },
    clear: () => { for (const k of Object.keys(data)) delete data[k]; },
    data,
  };
}

function rawHttpRequest({ port, method = 'GET', pathAndQuery = '/', headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: pathAndQuery,
      method,
      headers,
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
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

describe('Mission 81 — gdriveAuth hardening', () => {
  test('saveCredentials rejects control characters before trimming and oversized values', () => {
    const auth = new GDriveAuth({ store: memStore() });
    expect(() => auth.saveCredentials('cid\r\nEvil: 1', 'sec')).toThrow(/control/i);
    expect(() => auth.saveCredentials('cid', 'sec\n')).toThrow(/control/i);
    expect(() => auth.saveCredentials('a'.repeat(2049), 'sec')).toThrow(/length/i);
  });

  test('buildAuthUrl rejects non-loopback redirectUri and control chars in state', () => {
    const auth = new GDriveAuth({ store: memStore({ client_id: 'cid' }) });
    expect(() => auth.buildAuthUrl({ redirectUri: 'https://evil.example/cb', state: 'ok' })).toThrow();
    expect(() => auth.buildAuthUrl({ redirectUri: 'http://127.0.0.1:5555', state: 'bad\r\nstate' })).toThrow();
  });

  test('defaultHttpPost and defaultHttpGetJson reject non-Google/non-HTTPS URLs and CRLF tokens', async () => {
    await expect(defaultHttpPost('http://oauth2.googleapis.com/token', 'a=1')).rejects.toThrow();
    await expect(defaultHttpPost('https://evil.example/token', 'a=1')).rejects.toThrow();
    await expect(defaultHttpGetJson('https://evil.example/about', 'tok')).rejects.toThrow();
    await expect(defaultHttpGetJson('https://www.googleapis.com/drive/v3/about', 'bad\r\ntoken')).rejects.toThrow();
  });

  test('loopback server blocks DNS rebinding Host and non-GET without aborting valid callback, and emits security headers', async () => {
    const store = memStore({ client_id: 'cid', client_secret: 'sec' });
    const httpPost = jest.fn().mockResolvedValue({
      access_token: 'tok_ok',
      refresh_token: 'ref_ok',
      expires_in: 3600,
      scope: 'https://www.googleapis.com/auth/drive.readonly',
    });
    const httpGetJson = jest.fn().mockResolvedValue({ user: { emailAddress: 'u@example.com' } });
    let evilHostRes;
    let postRes;
    let validRes;

    const auth = new GDriveAuth({
      store,
      httpPost,
      httpGetJson,
      openExternal: async (url) => {
        const u = new URL(url);
        const redirectUri = new URL(u.searchParams.get('redirect_uri'));
        const port = Number(redirectUri.port);
        const state = u.searchParams.get('state');

        evilHostRes = await rawHttpRequest({
          port,
          method: 'GET',
          pathAndQuery: `/?code=x&state=${encodeURIComponent(state)}`,
          headers: { Host: `evil.com:${port}` },
        });

        postRes = await rawHttpRequest({
          port,
          method: 'POST',
          pathAndQuery: `/?code=x&state=${encodeURIComponent(state)}`,
          headers: { Host: `127.0.0.1:${port}` },
        });

        validRes = await rawHttpRequest({
          port,
          method: 'GET',
          pathAndQuery: `/?code=goodcode&state=${encodeURIComponent(state)}`,
          headers: { Host: `127.0.0.1:${port}` },
        });
      },
    });

    const result = await auth.authorize();
    expect(result).toEqual({ ok: true, email: 'u@example.com' });
    expect(evilHostRes.statusCode).toBe(403);
    expect(postRes.statusCode).toBe(405);
    expect(validRes.statusCode).toBe(200);
    expect(validRes.headers['x-content-type-options']).toBe('nosniff');
    expect(validRes.headers['cache-control']).toBe('no-store');
    expect(validRes.headers['referrer-policy']).toBe('no-referrer');
    expect(validRes.headers['content-security-policy']).toBe("default-src 'none'");
  });

  test('authorize rejects oversized or control-char auth codes cleanly', async () => {
    const store = memStore({ client_id: 'cid', client_secret: 'sec' });
    const httpPost = jest.fn();
    const auth = new GDriveAuth({
      store,
      httpPost,
      openExternal: async (url) => {
        const u = new URL(url);
        const redirectUri = u.searchParams.get('redirect_uri');
        const state = u.searchParams.get('state');
        await fetch(`${redirectUri}?code=${'x'.repeat(4097)}&state=${encodeURIComponent(state)}`);
      },
    });
    const res = await auth.authorize();
    expect(res.ok).toBe(false);
    expect(httpPost).not.toHaveBeenCalled();
  });

  test('authorize and refresh reject CRLF tokens and clamp abnormal expires_in; getValidToken ignores CRLF cache', async () => {
    const store1 = memStore({ client_id: 'cid', client_secret: 'sec' });
    const auth1 = new GDriveAuth({
      store: store1,
      httpPost: jest.fn().mockResolvedValue({
        access_token: 'tok\r\ninject',
        refresh_token: 'ref',
        expires_in: 3600,
        scope: 'https://www.googleapis.com/auth/drive.readonly',
      }),
      openExternal: async (url) => {
        const u = new URL(url);
        const redirectUri = u.searchParams.get('redirect_uri');
        const state = u.searchParams.get('state');
        await fetch(`${redirectUri}?code=ok&state=${encodeURIComponent(state)}`);
      },
    });
    const badRes = await auth1.authorize();
    expect(badRes.ok).toBe(false);
    expect(store1.data.access_token).toBeUndefined();

    const before = Date.now();
    const store2 = memStore({
      client_id: 'cid',
      client_secret: 'sec',
      refresh_token: 'ref_ok',
      access_token: 'cached\r\nevil',
      expiry: String(before + 3600_000),
    });
    const httpPost2 = jest.fn().mockResolvedValue({
      access_token: 'fresh_ok',
      expires_in: 999_999_999,
      scope: 'https://www.googleapis.com/auth/drive.readonly',
    });
    const auth2 = new GDriveAuth({ store: store2, httpPost: httpPost2 });
    await expect(auth2.getValidToken()).resolves.toBe('fresh_ok');
    expect(httpPost2).toHaveBeenCalledTimes(1);
    const storedExpiry = Number(store2.data.expiry);
    expect(storedExpiry - before).toBeLessThanOrEqual(30 * 24 * 3600 * 1000 + 5000);
  });
});

describe('Mission 81 — gdriveCredentialStore hardening', () => {
  const fakeSafeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(`ENC:${s}`),
    decryptString: (b) => {
      const s = b.toString('utf8');
      if (!s.startsWith('ENC:')) throw new Error('bad');
      return s.slice(4);
    },
  };

  test('createCredentialStore rejects control characters in filePath', () => {
    expect(() => createCredentialStore({ filePath: '/tmp/bad\0/cred.bin', safeStorage: fakeSafeStorage })).toThrow();
    expect(() => createCredentialStore({ filePath: '/tmp/bad\ncred.bin', safeStorage: fakeSafeStorage })).toThrow();
  });

  test('set rejects control chars or oversized values and persists 0o600 permissions on Unix', () => {
    const dir = makeTmpDir('m81-cred-');
    const filePath = path.join(dir, 'creds.bin');
    const store = createCredentialStore({ filePath, safeStorage: fakeSafeStorage });

    expect(() => store.set('client_secret', 'sec\r\n')).toThrow();
    expect(() => store.set('client_secret', 'x'.repeat(65 * 1024))).toThrow();

    store.set('bad\nkey', 'val');
    expect(store.get('bad\nkey')).toBeNull();

    store.set('client_id', 'cid_ok');
    if (process.platform !== 'win32') {
      expect(fs.lstatSync(filePath).mode & 0o777).toBe(0o600);
    }
  });

  test('load refuses symlinked file and oversized files; persist refuses symlinked file and symlinked dir', () => {
    const dir = makeTmpDir('m81-cred-sym-');
    const targetFile = path.join(dir, 'real-target.bin');
    fs.writeFileSync(targetFile, 'ENC:' + JSON.stringify({ client_id: 'stolen' }));

    const linkFile = path.join(dir, 'creds.bin');
    fs.symlinkSync(targetFile, linkFile);

    const store = createCredentialStore({ filePath: linkFile, safeStorage: fakeSafeStorage });
    expect(store.get('client_id')).toBeNull();
    expect(() => store.set('client_id', 'overwrite')).toThrow(/symlink/i);
    expect(fs.readFileSync(targetFile, 'utf8')).toContain('stolen');

    // Symlinked directory guard
    const realSubdir = path.join(dir, 'real-sub');
    fs.mkdirSync(realSubdir, { recursive: true });
    const linkSubdir = path.join(dir, 'link-sub');
    fs.symlinkSync(realSubdir, linkSubdir);
    const dirLinkStore = createCredentialStore({
      filePath: path.join(linkSubdir, 'creds.bin'),
      safeStorage: fakeSafeStorage,
    });
    expect(() => dirLinkStore.set('client_id', 'abc')).toThrow(/symlink/i);

    // Oversized credential file guard
    const bigFile = path.join(dir, 'big.bin');
    fs.writeFileSync(bigFile, 'ENC:' + JSON.stringify({ client_id: 'big' }));
    const boundedStore = createCredentialStore({
      filePath: bigFile,
      safeStorage: fakeSafeStorage,
      maxFileBytes: 10,
    });
    expect(boundedStore.get('client_id')).toBeNull();
  });
});

describe('Mission 81 — gdriveIndexStore hardening', () => {
  test('createIndexStore rejects empty or control-char dir', () => {
    expect(() => createIndexStore({ dir: '' })).toThrow();
    expect(() => createIndexStore({ dir: '/tmp/bad\0dir' })).toThrow();
  });

  test('withDefaults and load strip prototype pollution keys recursively', () => {
    const pollutedPayload = JSON.parse(
      '{"schema":1,"__proto__":{"polluted":true},"constructor":{"bad":1},"drive":{"items":{"a":{"name":"x","__proto__":{"p":1},"constructor":{"b":1}}}},"metadataSettings":{"__proto__":{"m":1},"useSheet":false}}'
    );
    const cleanDefaults = withDefaults(pollutedPayload);
    expect(Object.prototype.hasOwnProperty.call(cleanDefaults, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(cleanDefaults, 'constructor')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(cleanDefaults.drive.items.a, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(cleanDefaults.metadataSettings, '__proto__')).toBe(false);
    expect({}.polluted).toBeUndefined();

    const dir = makeTmpDir('m81-idx-proto-');
    const store = createIndexStore({ dir });
    fs.writeFileSync(store.filePath, zlib.gzipSync(Buffer.from(JSON.stringify(pollutedPayload), 'utf8')));
    const loaded = store.load();
    expect(Object.prototype.hasOwnProperty.call(loaded, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(loaded.drive.items.a, '__proto__')).toBe(false);
    expect({}.polluted).toBeUndefined();
  });

  test('load and save refuse symlinks and oversized compressed index files', () => {
    const dir = makeTmpDir('m81-idx-sym-');
    const targetGz = path.join(dir, 'outside.json.gz');
    const sample = emptyState();
    sample.drive.items.s1 = { name: 'secret.cbz' };
    fs.writeFileSync(targetGz, zlib.gzipSync(Buffer.from(JSON.stringify(sample), 'utf8')));

    const linkGz = path.join(dir, 'index.json.gz');
    fs.symlinkSync(targetGz, linkGz);

    const store = createIndexStore({ dir });
    const loaded = store.load();
    expect(loaded).toEqual(emptyState());
    // Must NOT rename/quarantine the symlink!
    expect(fs.lstatSync(linkGz).isSymbolicLink()).toBe(true);
    expect(fs.readdirSync(dir).some((n) => n.includes('.corrupt-'))).toBe(false);
    expect(() => store.save(emptyState())).toThrow(/symlink/i);

    // Oversized compressed file check
    const dir2 = makeTmpDir('m81-idx-size-');
    const bounded = createIndexStore({ dir: dir2, maxCompressedBytes: 10 });
    fs.writeFileSync(bounded.filePath, zlib.gzipSync(Buffer.from(JSON.stringify(sample), 'utf8')));
    expect(bounded.load()).toEqual(emptyState());

    // Non-plain object state rejected on save
    expect(() => bounded.save(['bad'])).toThrow();
  });
});

describe('Mission 81 — gdriveDownloadQueue hardening', () => {
  test('safeFileName strips DEL control char 0x7f', () => {
    expect(safeFileName('vol\x7f1.cbz')).toBe('vol_1.cbz');
  });

  test('enqueue rejects invalid fileId, control chars, relative destPath, and symlink paths; enforces maxJobs', () => {
    const dir = makeTmpDir('m81-dq-');
    const download = jest.fn(async () => {});
    const q = createDownloadQueue({ download, maxJobs: 2, emit: () => {} });

    const target = path.join(dir, 'real.cbz');
    fs.writeFileSync(target, '1');
    const linkDest = path.join(dir, 'link.cbz');
    fs.symlinkSync(target, linkDest);

    const added = q.enqueue([
      { fileId: '../evil', name: 'a.cbz', size: 1, destPath: path.join(dir, 'a.cbz') },
      { fileId: 'id\r\n1', name: 'b.cbz', size: 1, destPath: path.join(dir, 'b.cbz') },
      { fileId: 'ok1', name: 'c.cbz', size: 1, destPath: 'relative/c.cbz' },
      { fileId: 'ok2', name: 'd.cbz', size: 1, destPath: path.join(dir, 'd.cbz\0') },
      { fileId: 'ok3', name: 'link.cbz', size: 1, destPath: linkDest },
      { fileId: 'ok4', name: 'valid1.cbz', size: -10, md5: 'NOT_MD5', destPath: path.join(dir, 'valid1.cbz') },
      { fileId: 'ok5', name: 'valid2.cbz', size: 5, md5: 'D41D8CD98F00B204E9800998ECF8427E', destPath: path.join(dir, 'valid2.cbz') },
      { fileId: 'ok6', name: 'overcap.cbz', size: 5, destPath: path.join(dir, 'overcap.cbz') },
    ]);

    expect(added.map((j) => j.fileId)).toEqual(['ok4', 'ok5']);
    const list = q.list();
    expect(list).toHaveLength(2);
    expect(list[0].destPath).toBe(path.join(dir, 'valid1.cbz'));
  });

  test('run aborts cleanly with GDRIVE_UNSAFE_PATH if destPath becomes a symlink before execution (TOCTOU)', async () => {
    const dir = makeTmpDir('m81-dq-toctou-');
    const download = jest.fn(async () => {});
    const q = createDownloadQueue({ download, emit: () => {} });
    q.pause();

    const outside = path.join(dir, 'outside.cbz');
    fs.writeFileSync(outside, 'x');
    const dest = path.join(dir, 'chapter.cbz');

    q.enqueue([{ fileId: 'file_1', name: 'chapter.cbz', size: 1, destPath: dest }]);
    fs.symlinkSync(outside, dest);

    q.resume();
    await new Promise((r) => setTimeout(r, 20));

    expect(download).not.toHaveBeenCalled();
    expect(q.list()[0].status).toBe('error');
    expect(q.list()[0].errorCode).toBe('GDRIVE_UNSAFE_PATH');
  });
});

describe('Mission 81 — BinaryManager hardening', () => {
  test('constructor rejects control characters and resolveBinaryPath rejects control-char engineId', () => {
    expect(() => new BinaryManager('/tmp/bad\0res')).toThrow();
    expect(() => new BinaryManager('/tmp/res', '/tmp/bad\nuser')).toThrow();
    const bm = new BinaryManager('/tmp/res');
    expect(bm.resolveBinaryPath('waifu2x\0')).toBeNull();
    expect(bm.resolveBinaryPath(123)).toBeNull();
  });

  test('rejects symlinked binary files and symlinked intermediate directories without chmodding target', () => {
    const { defaultExtrasManager } = require('../../extras/ExtrasManager');
    const spy = jest.spyOn(defaultExtrasManager, 'getUpscaleBinaryPath').mockReturnValue(null);

    const root = makeTmpDir('m81-bm-');
    const resDir = path.join(root, 'res');
    const userDir = path.join(root, 'user');
    const outsideBin = path.join(root, 'outside-bin');
    fs.mkdirSync(resDir, { recursive: true });
    fs.mkdirSync(userDir, { recursive: true });
    fs.writeFileSync(outsideBin, 'binary', { mode: 0o600 });

    const bm = new BinaryManager(resDir, userDir);
    const platDir = bm.getPlatformDir();
    const ext = process.platform === 'win32' ? '.exe' : '';
    const binDir = path.join(userDir, 'upscale', platDir);
    fs.mkdirSync(binDir, { recursive: true });
    const symlinkBin = path.join(binDir, `waifu2x-ncnn-vulkan${ext}`);
    fs.symlinkSync(outsideBin, symlinkBin);

    try {
      expect(bm.isBinaryAvailable('waifu2x')).toBe(false);
      expect(bm.ensureExecutable('waifu2x')).toBe(false);
      if (process.platform !== 'win32') {
        expect(fs.lstatSync(outsideBin).mode & 0o777).toBe(0o600);
      }

      // Symlinked intermediate directory test
      const userDir2 = path.join(root, 'user2');
      const realUpscale = path.join(root, 'real-upscale');
      const realPlatDir = path.join(realUpscale, platDir);
      fs.mkdirSync(userDir2, { recursive: true });
      fs.mkdirSync(realPlatDir, { recursive: true });
      fs.writeFileSync(path.join(realPlatDir, `realesrgan-ncnn-vulkan${ext}`), 'bin', { mode: 0o644 });
      fs.symlinkSync(realUpscale, path.join(userDir2, 'upscale'));

      const bm2 = new BinaryManager(resDir, userDir2);
      expect(bm2.isBinaryAvailable('realesrgan')).toBe(false);
      expect(bm2.ensureExecutable('realesrgan')).toBe(false);

      // Symlinked binary from ExtrasManager test
      spy.mockReturnValue(symlinkBin);
      expect(bm.isBinaryAvailable('waifu2x')).toBe(false);
      expect(bm.ensureExecutable('waifu2x')).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  if (process.platform === 'darwin') {
    test('removeQuarantine passes -- separator before binary path to xattr', () => {
      const { defaultExtrasManager } = require('../../extras/ExtrasManager');
      const cp = require('child_process');
      const spyExtras = jest.spyOn(defaultExtrasManager, 'getUpscaleBinaryPath').mockReturnValue(null);
      const spyExec = jest.spyOn(cp, 'execFileSync').mockImplementation(() => Buffer.alloc(0));

      const root = makeTmpDir('m81-bm-mac-');
      const resDir = path.join(root, 'res');
      const bm = new BinaryManager(resDir);
      const platDir = bm.getPlatformDir();
      const binDir = path.join(resDir, 'upscale', platDir);
      fs.mkdirSync(binDir, { recursive: true });
      const binPath = path.join(binDir, 'waifu2x-ncnn-vulkan');
      fs.writeFileSync(binPath, 'bin');

      try {
        expect(bm.removeQuarantine('waifu2x')).toBe(true);
        expect(spyExec).toHaveBeenCalledWith(
          'xattr',
          ['-d', 'com.apple.quarantine', '--', binPath],
          expect.objectContaining({ stdio: 'ignore' }),
        );
      } finally {
        spyExec.mockRestore();
        spyExtras.mockRestore();
      }
    });
  }
});
