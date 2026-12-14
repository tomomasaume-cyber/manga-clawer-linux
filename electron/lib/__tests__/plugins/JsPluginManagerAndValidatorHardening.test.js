'use strict';

const fs = require('fs');
const fsp = require('fs').promises;
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const AdmZip = require('adm-zip');

const VALID_PLUGIN_SOURCE = `
const plugin = {
  id: 'hardening-demo',
  name: 'Hardening Demo',
  version: '1.0.0',
  author: 'tester',
  description: 'demo',
  baseUrl: 'https://example.com',
  allowedDomains: ['example.com'],
  async fetchManga() {
    return { ok: true, manga: { title: 'Demo', url: 'https://example.com/m' }, chapters: [] };
  },
  async fetchChapterImages() {
    return [];
  },
};
`;

describe('PluginValidator hardening', () => {
  const PluginValidator = require('../../plugins/PluginValidator');

  it('rejects oversized plugin source before VM evaluation', () => {
    const validator = new PluginValidator();
    expect(typeof PluginValidator.MAX_PLUGIN_SOURCE_BYTES).toBe('number');
    const oversized = VALID_PLUGIN_SOURCE + '\n//' + 'a'.repeat(PluginValidator.MAX_PLUGIN_SOURCE_BYTES + 10);
    const res = validator.validate(oversized);
    expect(res.isValid).toBe(false);
    expect(res.errorMessage).toMatch(/size|bytes/i);
  });

  it('rejects malformed https baseUrl without valid hostname', () => {
    const validator = new PluginValidator();
    for (const badUrl of ['https://', 'https:// invalid host', 'http://example.com']) {
      const src = VALID_PLUGIN_SOURCE.replace("baseUrl: 'https://example.com'", `baseUrl: '${badUrl}'`);
      const res = validator.validate(src);
      expect(res.isValid).toBe(false);
    }
  });

  it('rejects non-string or blank elements in allowedDomains and trims valid domains', () => {
    const validator = new PluginValidator();
    const nonStringSrc = VALID_PLUGIN_SOURCE.replace("allowedDomains: ['example.com']", 'allowedDomains: [null, 123]');
    expect(validator.validate(nonStringSrc).isValid).toBe(false);

    const blankSrc = VALID_PLUGIN_SOURCE.replace("allowedDomains: ['example.com']", "allowedDomains: ['   ']");
    expect(validator.validate(blankSrc).isValid).toBe(false);

    const paddedSrc = VALID_PLUGIN_SOURCE.replace(
      "allowedDomains: ['example.com']",
      "allowedDomains: [' example.com ', 'cdn.example.com']"
    );
    const okRes = validator.validate(paddedSrc);
    expect(okRes.isValid).toBe(true);
    expect(okRes.metadata.allowedDomains).toEqual(['example.com', 'cdn.example.com']);
  });
});

describe('JsPluginManager hardening', () => {
  let tmpDir;
  let manager;
  let mockHttpsGet;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'js-plugin-hardening-'));
    jest.resetModules();
    mockHttpsGet = jest.fn();
    jest.doMock('electron', () => ({
      app: {
        getPath: (name) => (name === 'temp' ? tmpDir : tmpDir),
      },
      dialog: { showOpenDialog: jest.fn() },
    }));
    jest.doMock('https', () => ({
      get: (...args) => mockHttpsGet(...args),
    }));
    manager = require('../../plugins/JsPluginManager');
    await manager.initialize({});
  });

  afterEach(async () => {
    jest.dontMock('electron');
    jest.dontMock('https');
    jest.restoreAllMocks();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('rejects path-traversal pluginIds in deletePlugin and preserves external files', async () => {
    const outsideVictim = path.join(tmpDir, 'victim.js');
    await fsp.writeFile(outsideVictim, '// keep me', 'utf8');

    for (const maliciousId of ['../victim', '../../victim', 'foo/bar', '..\\victim']) {
      await expect(manager.deletePlugin(maliciousId)).rejects.toThrow(/Invalid pluginId/i);
    }

    expect(fs.existsSync(outsideVictim)).toBe(true);
    const deletedRegistryPath = path.join(tmpDir, 'js_plugins', 'deleted_plugins.json');
    if (fs.existsSync(deletedRegistryPath)) {
      const reg = JSON.parse(fs.readFileSync(deletedRegistryPath, 'utf8'));
      expect(reg.ids).toEqual([]);
    }
  });

  it('handles non-string importFromUrl cleanly and rewrites only exact gist/github hosts', async () => {
    for (const bad of [null, undefined, '', '   ']) {
      const res = await manager.importFromUrl(bad);
      expect(res.success).toBe(false);
      expect(res.errorMessage).toBeTruthy();
    }

    expect(manager._resolveRawUrl('https://evil.example/gist.github.com/user/123')).toBe(
      'https://evil.example/gist.github.com/user/123'
    );
    expect(manager._resolveRawUrl('https://gist.github.com/user/123')).toBe(
      'https://gist.githubusercontent.com/user/123/raw'
    );
    expect(manager._resolveRawUrl('https://github.com/org/repo/blob/main/p.js')).toBe(
      'https://raw.githubusercontent.com/org/repo/main/p.js'
    );
  });

  it('enforces size limit and timeout in _downloadFile', async () => {
    // 1. Oversized response stream
    mockHttpsGet.mockImplementationOnce((_url, _opts, cb) => {
      const req = new EventEmitter();
      req.setTimeout = jest.fn();
      req.destroy = jest.fn((err) => {
        if (err) req.emit('error', err);
      });
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = { 'content-length': String(3 * 1024 * 1024) };
      res.resume = jest.fn();
      process.nextTick(() => cb(res));
      return req;
    });
    await expect(manager._downloadFile('https://example.com/big.js')).rejects.toThrow();

    // 2. Chunked stream exceeding 2 MB without content-length
    mockHttpsGet.mockImplementationOnce((_url, _opts, cb) => {
      const req = new EventEmitter();
      req.setTimeout = jest.fn();
      req.destroy = jest.fn();
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = {};
      res.resume = jest.fn();
      process.nextTick(() => {
        cb(res);
        res.emit('data', Buffer.alloc(1.5 * 1024 * 1024, 'a'));
        res.emit('data', Buffer.alloc(1.0 * 1024 * 1024, 'b'));
      });
      return req;
    });
    await expect(manager._downloadFile('https://example.com/stream-big.js')).rejects.toThrow();

    // 3. Timeout
    mockHttpsGet.mockImplementationOnce((_url, _opts, _cb) => {
      const req = new EventEmitter();
      req.destroy = jest.fn((err) => {
        if (err) req.emit('error', err);
      });
      req.setTimeout = jest.fn((_ms, onTimeout) => {
        process.nextTick(() => onTimeout());
      });
      return req;
    });
    await expect(manager._downloadFile('https://example.com/slow.js')).rejects.toThrow();
  });

  it('safely restores ZIP backup skipping __MACOSX entries and rejecting oversized entries', async () => {
    const zip = new AdmZip();
    zip.addFile('hardening-demo.js', Buffer.from(VALID_PLUGIN_SOURCE, 'utf8'));
    zip.addFile('__MACOSX/._hardening-demo.js', Buffer.from('appledouble', 'utf8'));
    zip.addFile('oversized.js', Buffer.alloc(2 * 1024 * 1024 + 32, 'x'));
    const zipPath = path.join(tmpDir, 'backup.zip');
    zip.writeZip(zipPath);

    const errors = await manager.restoreFromBackup(zipPath);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/oversized\.js/);
    expect(manager.getPlugin('hardening-demo')).toBeDefined();
  });

  it('writes plugin files atomically and recovers cleanly from non-object sidecar JSON', async () => {
    const importRes = await manager._importSource(VALID_PLUGIN_SOURCE);
    expect(importRes.success).toBe(true);

    const pluginsDir = path.join(tmpDir, 'js_plugins');
    const files = await fsp.readdir(pluginsDir);
    expect(files.some((name) => name.includes('.tmp-'))).toBe(false);

    const sidecarPath = path.join(pluginsDir, 'hardening-demo.plugin-meta.json');
    for (const malformed of ['null', '123', '[]', '{broken']) {
      await fsp.writeFile(sidecarPath, malformed, 'utf8');
      await expect(manager.reloadAllPlugins()).resolves.toBeUndefined();
      const loaded = manager.getPlugin('hardening-demo');
      expect(loaded).toBeDefined();
      expect(loaded.isEnabled).toBe(true);
    }
  });
});
