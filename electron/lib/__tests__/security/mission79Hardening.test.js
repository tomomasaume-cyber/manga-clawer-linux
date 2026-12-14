const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { EventEmitter } = require('events');

const mockHandlers = new Map();
const mockListeners = new Map();
const mockTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mission79-test-'));

const mockStoreState = new Map();
const mockStoreGetAll = jest.fn(() => Object.fromEntries(mockStoreState));
const mockStoreGet = jest.fn((k) => mockStoreState.get(k) ?? null);
const mockStoreSet = jest.fn((k, v) => {
  mockStoreState.set(k, v);
  return { ok: true };
});
const mockStoreRemove = jest.fn((k) => {
  mockStoreState.delete(k);
  return { ok: true };
});
const mockStoreSetMany = jest.fn((entries) => ({ ok: true, count: Object.keys(entries || {}).length, entries }));

jest.mock('electron', () => ({
  app: {
    getPath: jest.fn(() => mockTmpRoot),
    getVersion: jest.fn(() => '3.0.57'),
  },
  dialog: {
    showOpenDialog: jest.fn(async () => ({ canceled: true, filePaths: [] })),
    showSaveDialog: jest.fn(async () => ({ canceled: true, filePath: '' })),
  },
  shell: {
    openPath: jest.fn(async () => ''),
  },
  ipcMain: {
    handle: jest.fn((ch, fn) => mockHandlers.set(ch, fn)),
    removeHandler: jest.fn((ch) => mockHandlers.delete(ch)),
    on: jest.fn((ch, fn) => mockListeners.set(ch, fn)),
    removeAllListeners: jest.fn((ch) => mockListeners.delete(ch)),
  },
}));

jest.mock('../../shared/persistentStore', () => ({
  createPersistentStore: jest.fn(() => ({
    getAll: (...args) => mockStoreGetAll(...args),
    get: (...args) => mockStoreGet(...args),
    set: (...args) => mockStoreSet(...args),
    remove: (...args) => mockStoreRemove(...args),
    setMany: (...args) => mockStoreSetMany(...args),
  })),
}));

const { registerStoreIpc } = require('../../../ipc/store');
const {
  decodeFileUriToPath,
  parseImageBuffer,
  resolveTranslatedChapterSaveDir,
} = require('../../../ipc/translate/helpers');
const updater = require('../../platform/connectors/api-clients/updater');
const { ConnectorDomainManager } = require('../../platform/connectors/domain/ConnectorDomainManager');
const TranslateSettings = require('../../translate/TranslateSettings');

afterAll(() => {
  fs.rmSync(mockTmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  mockHandlers.clear();
  mockListeners.clear();
  mockStoreState.clear();
  jest.clearAllMocks();
});

describe('Mission 79 — store.js security hardening', () => {
  function setupStore() {
    registerStoreIpc({});
  }

  test('store:get, set, remove reject prototype-pollution keys, control chars, >256 keys, and >5MB values', async () => {
    setupStore();
    const getH = mockHandlers.get('store:get');
    const setH = mockHandlers.get('store:set');
    const rmH = mockHandlers.get('store:remove');

    for (const badKey of ['__proto__', 'constructor', 'prototype', 'a\r\nb', 'k\0', '', '   ', 'x'.repeat(257), 123]) {
      expect((await getH(null, badKey)).ok).toBe(false);
      expect((await setH(null, { key: badKey, value: 'ok' })).ok).toBe(false);
      expect((await rmH(null, badKey)).ok).toBe(false);
    }

    const hugeVal = 'a'.repeat(5 * 1024 * 1024 + 64);
    expect((await setH(null, { key: 'big', value: hugeVal })).ok).toBe(false);
    expect(mockStoreGet).not.toHaveBeenCalled();
    expect(mockStoreSet).not.toHaveBeenCalled();
    expect(mockStoreRemove).not.toHaveBeenCalled();

    const protoVal = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"bad":1},"ok":42}');
    expect((await setH(null, { key: 'theme', value: protoVal })).ok).toBe(true);
    const saved = mockStoreSet.mock.calls[0][1];
    expect(Object.prototype.hasOwnProperty.call(saved, 'constructor')).toBe(false);
    expect(saved.ok).toBe(42);
  });

  test('store:setMany & store:flushSync reject invalid payloads, >500 keys, control-char keys, and strip __proto__', async () => {
    setupStore();
    const setMany = mockHandlers.get('store:setMany');
    const flushSync = mockListeners.get('store:flushSync');

    expect((await setMany(null, null)).ok).toBe(false);
    expect((await setMany(null, ['arr'])).ok).toBe(false);

    const tooMany = {};
    for (let i = 0; i < 501; i++) tooMany[`k${i}`] = i;
    expect((await setMany(null, tooMany)).ok).toBe(false);
    expect((await setMany(null, { 'bad\nkey': 1 })).ok).toBe(false);

    const syncEvt = { returnValue: null };
    flushSync(syncEvt, { 'bad\0key': 1 });
    expect(syncEvt.returnValue.ok).toBe(false);
    expect(mockStoreSetMany).not.toHaveBeenCalled();

    const dirtyBatch = JSON.parse('{"goodKey":{"constructor":{"x":1},"v":1},"__proto__":{"p":1}}');
    expect((await setMany(null, dirtyBatch)).ok).toBe(true);
    const passed = mockStoreSetMany.mock.calls[0][0];
    expect(Object.prototype.hasOwnProperty.call(passed, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(passed.goodKey, 'constructor')).toBe(false);
    expect(passed.goodKey.v).toBe(1);
  });
});

describe('Mission 79 — translate/helpers.js security hardening', () => {
  const hlRoot = path.join(mockTmpRoot, 'hl-root');
  const hlOutside = path.join(mockTmpRoot, 'hl-outside');

  beforeAll(() => {
    fs.mkdirSync(hlRoot, { recursive: true });
    fs.mkdirSync(hlOutside, { recursive: true });
    fs.writeFileSync(path.join(hlRoot, 'page.png'), Buffer.from('PNG_OK'));
    fs.writeFileSync(path.join(hlRoot, 'notes.txt'), Buffer.from('TEXT_SECRET'));
    fs.writeFileSync(path.join(hlOutside, 'out.png'), Buffer.from('OUT_PNG'));
    fs.symlinkSync(path.join(hlOutside, 'out.png'), path.join(hlRoot, 'sym.png'));
  });

  test('decodeFileUriToPath rejects control chars and malformed percent encodings', () => {
    expect(() => decodeFileUriToPath('file:///tmp/a%00.png')).toThrow();
    expect(() => decodeFileUriToPath('file:///tmp/a.png\r\n')).toThrow();
    expect(() => decodeFileUriToPath('file:///%E0%A4%A')).toThrow();
  });

  test('parseImageBuffer rejects relative paths, symlinks, non-images, and data:text/html URIs while keeping SVG data URLs', () => {
    expect(() => parseImageBuffer('relative.png', null)).toThrow();
    expect(() => parseImageBuffer(path.join(hlRoot, 'sym.png'), null)).toThrow();
    expect(() => parseImageBuffer(path.join(hlRoot, 'notes.txt'), null)).toThrow();
    expect(() => parseImageBuffer(null, `file://${path.join(hlRoot, 'sym.png')}`)).toThrow();
    expect(() => parseImageBuffer(null, 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==')).toThrow();

    expect(parseImageBuffer(path.join(hlRoot, 'page.png'), null)).toEqual(Buffer.from('PNG_OK'));
    const svgB64 = Buffer.from('<svg/>').toString('base64');
    expect(parseImageBuffer(null, `data:image/svg+xml;base64,${svgB64}`).toString()).toBe('<svg/>');
  });

  test('resolveTranslatedChapterSaveDir rejects relative and control-char paths', () => {
    expect(resolveTranslatedChapterSaveDir('relative/out', [], [])).toBeNull();
    expect(resolveTranslatedChapterSaveDir(`${hlRoot}\n`, [], [])).toBeNull();
    expect(resolveTranslatedChapterSaveDir(null, ['relative/01.png'], [])).toBeNull();
    expect(resolveTranslatedChapterSaveDir(hlRoot, [], [])).toBe(hlRoot);
  });
});

describe('Mission 79 — updater.js security hardening', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('isTrustedGitHubUrl rejects credentials, control chars, and non-default ports', () => {
    expect(updater.isTrustedGitHubUrl('https://user:pass@github.com/org/repo/releases/download/v1/a.dmg', { allowCdn: true })).toBe(false);
    expect(updater.isTrustedGitHubUrl('https://github.com/org/repo/releases/download/v1/a.dmg\r\n', { allowCdn: true })).toBe(false);
    expect(updater.isTrustedGitHubUrl('https://api.github.com:8443/repos/a/b/releases/latest')).toBe(false);
  });

  test('resolveSafeUpdateFilePath & validateUpdateInstallerPath reject control chars, Windows reserved names, and symlinks', () => {
    const updateDir = updater.getUpdateTempDir();
    fs.mkdirSync(updateDir, { recursive: true });
    const outsideDmg = path.join(mockTmpRoot, 'outside-app.dmg');
    fs.writeFileSync(outsideDmg, 'DMG');
    const symDmg = path.join(updateDir, 'sym-app.dmg');
    fs.symlinkSync(outsideDmg, symDmg);

    expect(() => updater.resolveSafeUpdateFilePath(updateDir, 'app.dmg\r\n')).toThrow();
    expect(() => updater.resolveSafeUpdateFilePath(updateDir, 'CON.exe')).toThrow();
    expect(() => updater.resolveSafeUpdateFilePath(updateDir, 'NUL.dmg')).toThrow();
    expect(() => updater.resolveSafeUpdateFilePath(updateDir, `${'a'.repeat(197)}.dmg`)).toThrow();
    expect(() => updater.validateUpdateInstallerPath(symDmg, updateDir, 'darwin')).toThrow();
  });

  test('resolveGitHubDownloadInfo skips untrusted asset URLs & checkForUpdate strips unsafe html_url', async () => {
    expect(
      updater.resolveGitHubDownloadInfo(
        [{ name: 'Manga Crawler-3.1.0-arm64.dmg', browser_download_url: 'https://evil.example/a.dmg', size: 100 }],
        'darwin',
        'arm64',
      )
    ).toBeNull();

    jest.spyOn(https, 'get').mockImplementationOnce((_url, _opts, cb) => {
      const req = new EventEmitter();
      req.destroy = jest.fn();
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = {};
      process.nextTick(() => {
        cb(res);
        res.emit('data', JSON.stringify({
          tag_name: 'v3.2.0',
          html_url: 'javascript:alert(1)',
          assets: [],
        }));
        res.emit('end');
      });
      return req;
    });

    const res = await updater.checkForUpdate();
    expect(res.releaseUrl).toBe('');
  });
});

describe('Mission 79 — ConnectorDomainManager.js security hardening', () => {
  test('setDomain & getDomain reject dangerous schemes, SSRF hosts, credentials, CRLF, and prototype-pollution siteId', () => {
    const mgr = new ConnectorDomainManager();

    for (const badDomain of [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'http://127.0.0.1:8080',
      'http://localhost:3000',
      'http://169.254.169.254/latest/meta-data',
      'http://user:pass@example.com',
      'https://example.com\r\n',
    ]) {
      mgr.setDomain('siteA', badDomain);
      expect(mgr.getDomain('siteA')).toBe('');
    }

    mgr.setDomain('__proto__', 'https://evil.example.com');
    expect(({}).polluted).toBeUndefined();
    expect(mgr.getDomain('__proto__')).toBe('');
    expect(mgr.getDomain('constructor')).toBe('');
  });

  test('resolveUrl blocks dangerous URLs/protocol-relative SSRF while keeping relative and public HTTPS URLs', () => {
    const mgr = new ConnectorDomainManager();
    mgr.setDomain('luottruyen', 'https://luottruyen21.com');

    expect(mgr.resolveUrl('luottruyen', 'javascript:alert(1)')).toBe('');
    expect(mgr.resolveUrl('luottruyen', 'file:///etc/passwd')).toBe('');
    expect(mgr.resolveUrl('luottruyen', 'http://127.0.0.1/admin')).toBe('');
    expect(mgr.resolveUrl('luottruyen', '//127.0.0.1/admin')).toBe('');
    expect(mgr.resolveUrl('luottruyen', '/manga/1\r\n')).toBe('');

    expect(mgr.resolveUrl('luottruyen', '/manga/1')).toBe('https://luottruyen21.com/manga/1');
    expect(mgr.resolveUrl('luottruyen', 'https://cdn.example.com/1.jpg')).toBe('https://cdn.example.com/1.jpg');
  });

  test('probeNewDomain rejects oversized inputs and skips non-public candidates', async () => {
    const mgr = new ConnectorDomainManager();
    mgr.registerPattern('localprobe', /^(https?:\/\/127\.0\.0\.)(\d+)(\/?)$/i);
    const fetcher = jest.fn(async () => ({ ok: true }));

    expect(await mgr.probeNewDomain('localprobe', `https://luottruyen${'1'.repeat(600)}.com`, fetcher)).toBeNull();
    expect(await mgr.probeNewDomain('localprobe', 'http://127.0.0.1/', fetcher)).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('Mission 79 — TranslateSettings.js security hardening', () => {
  const settingsFile = path.join(mockTmpRoot, 'translate-settings.json');
  const outsideJson = path.join(mockTmpRoot, 'outside-settings.json');

  beforeEach(() => {
    fs.rmSync(settingsFile, { force: true });
    fs.rmSync(outsideJson, { force: true });
  });

  test('saveSettings & loadSettings refuse symlinks, write mode 0600, and strip __proto__ / constructor / prototype', () => {
    const dirty = JSON.parse('{"activeModel":"qwen2.5:7b","__proto__":{"polluted":true},"nested":{"constructor":{"x":1},"a":1}}');
    TranslateSettings.saveSettings(dirty);

    expect(fs.existsSync(settingsFile)).toBe(true);
    if (process.platform !== 'win32') {
      const mode = fs.lstatSync(settingsFile).mode & 0o777;
      expect(mode).toBe(0o600);
    }
    const rawSaved = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    expect(Object.prototype.hasOwnProperty.call(rawSaved, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(rawSaved.nested, 'constructor')).toBe(false);

    fs.rmSync(settingsFile, { force: true });
    fs.writeFileSync(outsideJson, JSON.stringify({ activeModel: 'hijacked-model' }));
    fs.symlinkSync(outsideJson, settingsFile);

    expect(() => TranslateSettings.saveSettings({ activeModel: 'ok' })).toThrow();
    const loaded = TranslateSettings.loadSettings();
    expect(loaded.activeModel).toBe(TranslateSettings.DEFAULT_SETTINGS.activeModel);
  });

  test('deepMerge sanitizes nested forbidden keys on new objects & parseApiKeys filters control chars and caps at 100', () => {
    const dirty = JSON.parse('{"custom":{"__proto__":{"polluted":true},"constructor":{"bad":1},"ok":7}}');
    const merged = TranslateSettings.deepMerge({}, dirty);
    expect(Object.prototype.hasOwnProperty.call(merged.custom, 'constructor')).toBe(false);
    expect(({}).polluted).toBeUndefined();
    expect(merged.custom.ok).toBe(7);

    const manyKeys = Array.from({ length: 120 }, (_, i) => `k${i}`).join('\n');
    expect(TranslateSettings.parseApiKeys(manyKeys)).toHaveLength(100);
    expect(TranslateSettings.parseApiKeys(['ok-key', 'bad\0key', 'bad\x07key'])).toEqual(['ok-key']);
  });
});
