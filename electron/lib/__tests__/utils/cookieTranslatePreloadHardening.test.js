'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

function loadFreshCookieManager(tmpDir) {
  const key = require.resolve('../../platform/cookies/cookieManager');
  delete require.cache[key];
  const cm = require('../../platform/cookies/cookieManager');
  cm.init(tmpDir);
  cm.setRegistry({
    get: (id) => (['otakusic', 'comicvn'].includes(id) ? { id } : null),
    listConnectors: () => [{ id: 'otakusic' }, { id: 'comicvn' }],
  });
  return cm;
}

describe('cookieManager hardening', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-hardening-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('recovers cleanly when site-cookies.json contains null, primitive, or array JSON', () => {
    const filePath = path.join(tmpDir, 'site-cookies.json');
    for (const badJson of ['null', '123', '"str"', '[]']) {
      fs.writeFileSync(filePath, badJson, 'utf8');
      const cm = loadFreshCookieManager(tmpDir);
      expect(cm.get('otakusic')).toBe('');
      expect(cm.isCookieSendEnabled('otakusic')).toBe(true);
    }
  });

  it('does not leak prototype properties via get()', () => {
    const cm = loadFreshCookieManager(tmpDir);
    expect(cm.get('toString')).toBe('');
    expect(cm.get('constructor')).toBe('');
    expect(cm.get('__proto__')).toBe('');
    expect(cm.get(null)).toBe('');
    expect(cm.get(undefined)).toBe('');
  });

  it('treats null/undefined in set() as delete and ignores empty/null _delete()', () => {
    const cm = loadFreshCookieManager(tmpDir);
    expect(cm.set('otakusic', 'sid=123').ok).toBe(true);
    expect(cm.get('otakusic')).toBe('sid=123');

    expect(cm.set('otakusic', null).ok).toBe(true);
    expect(cm.get('otakusic')).toBe('');

    expect(cm.set('otakusic', 'sid=456').ok).toBe(true);
    expect(cm.set('otakusic', undefined).ok).toBe(true);
    expect(cm.get('otakusic')).toBe('');

    expect(cm.delete(null).ok).toBe(true);
    expect(cm.delete(undefined).ok).toBe(true);
    expect(cm.delete('').ok).toBe(true);
  });

  it('writes atomically and rolls back in-memory state when fs.renameSync fails', () => {
    const cm = loadFreshCookieManager(tmpDir);
    expect(cm.set('otakusic', 'initial=1').ok).toBe(true);

    const filePath = path.join(tmpDir, 'site-cookies.json');
    const beforeDisk = fs.readFileSync(filePath, 'utf8');

    const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('simulated rename failure');
    });

    const setFail = cm.set('otakusic', 'next=2');
    expect(setFail.ok).toBe(false);
    expect(cm.get('otakusic')).toBe('initial=1');

    const sendFlagFail = cm.setCookieSendEnabled('otakusic', false);
    expect(sendFlagFail.ok).toBe(false);
    expect(cm.isCookieSendEnabled('otakusic')).toBe(true);

    const delFail = cm.delete('otakusic');
    expect(delFail.ok).toBe(false);
    expect(cm.get('otakusic')).toBe('initial=1');

    renameSpy.mockRestore();
    expect(fs.readFileSync(filePath, 'utf8')).toBe(beforeDisk);
    expect(fs.readdirSync(tmpDir).some((n) => n.includes('.tmp-'))).toBe(false);
  });
});

describe('TranslateSettings hardening', () => {
  let tmpDir;
  let TranslateSettings;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-hardening-'));
    jest.resetModules();
    jest.doMock('electron', () => ({
      app: { getPath: jest.fn(() => tmpDir) },
    }));
    TranslateSettings = require('../../translate/TranslateSettings');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('prevents prototype pollution in deepMerge', () => {
    const malicious = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted2":true}},"safe":1}'
    );
    const merged = TranslateSettings.deepMerge({}, malicious);
    expect(merged.safe).toBe(1);
    expect(({}).polluted).toBeUndefined();
    expect(({}).polluted2).toBeUndefined();
  });

  it('recovers with DEFAULT_SETTINGS when translate-settings.json contains null, primitive, array, or invalid JSON', () => {
    const settingsFile = path.join(tmpDir, 'translate-settings.json');
    for (const bad of ['null', '123', '"str"', '[]', '{broken']) {
      fs.writeFileSync(settingsFile, bad, 'utf8');
      const loaded = TranslateSettings.loadSettings();
      expect(loaded.sourceLanguage).toBe(TranslateSettings.DEFAULT_SETTINGS.sourceLanguage);
      expect(loaded.targetLanguage).toBe(TranslateSettings.DEFAULT_SETTINGS.targetLanguage);
    }
  });

  it('writes translate-settings.json atomically and preserves previous file on renameSync failure', () => {
    const initial = structuredClone(TranslateSettings.DEFAULT_SETTINGS);
    initial.targetLanguage = 'en';
    TranslateSettings.saveSettings(initial);

    const settingsFile = path.join(tmpDir, 'translate-settings.json');
    const previousRaw = fs.readFileSync(settingsFile, 'utf8');
    expect(fs.readdirSync(tmpDir).some((n) => n.includes('.tmp-'))).toBe(false);

    const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('simulated rename error');
    });

    const next = structuredClone(TranslateSettings.DEFAULT_SETTINGS);
    next.targetLanguage = 'ja';
    expect(() => TranslateSettings.saveSettings(next)).toThrow('simulated rename error');

    renameSpy.mockRestore();
    expect(fs.readFileSync(settingsFile, 'utf8')).toBe(previousRaw);
    expect(fs.readdirSync(tmpDir).some((n) => n.includes('.tmp-'))).toBe(false);
  });
});

describe('electron/preload.js subscriptions hardening', () => {
  it('guards non-function callbacks, forwards payload, and supports idempotent unsubscribe for all on*/subscribe* APIs', () => {
    const exposed = {};
    const onListeners = [];
    const mockIpcRenderer = {
      invoke: jest.fn(),
      send: jest.fn(),
      sendSync: jest.fn(),
      on: jest.fn((channel, listener) => {
        onListeners.push({ channel, listener });
      }),
      removeListener: jest.fn(),
    };

    jest.resetModules();
    jest.doMock('electron', () => ({
      contextBridge: {
        exposeInMainWorld: jest.fn((key, val) => {
          exposed[key] = val;
        }),
      },
      ipcRenderer: mockIpcRenderer,
      webFrame: {
        getZoomFactor: jest.fn(() => 1.0),
      },
    }));
    require('../../../preload');

    const api = exposed.electronAPI;
    expect(api).toBeDefined();
    expect(exposed.electron).toBe(api);

    const subKeys = Object.keys(api).filter(
      (k) => typeof api[k] === 'function' && (k.startsWith('subscribe') || k.startsWith('on'))
    );
    expect(subKeys.length).toBeGreaterThanOrEqual(45);

    for (const key of subKeys) {
      mockIpcRenderer.on.mockClear();
      mockIpcRenderer.removeListener.mockClear();
      onListeners.length = 0;

      for (const badCb of [null, undefined, 123, 'fn']) {
        const unsubBad = api[key](badCb);
        expect(typeof unsubBad).toBe('function');
        expect(() => unsubBad()).not.toThrow();
        expect(mockIpcRenderer.on).not.toHaveBeenCalled();
      }

      const cb = jest.fn();
      const unsub = api[key](cb);
      expect(typeof unsub).toBe('function');
      expect(mockIpcRenderer.on).toHaveBeenCalledTimes(1);

      const { channel, listener } = onListeners[0];
      const samplePayload = { ok: true, key };
      listener({}, samplePayload);
      expect(cb).toHaveBeenCalledTimes(1);
      expect(cb).toHaveBeenCalledWith(samplePayload);

      // Idempotent unsubscribe: calling twice removes listener only once
      unsub();
      unsub();
      expect(mockIpcRenderer.removeListener).toHaveBeenCalledTimes(1);
      expect(mockIpcRenderer.removeListener).toHaveBeenCalledWith(channel, listener);
    }
  });
});
