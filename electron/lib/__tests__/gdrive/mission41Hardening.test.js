'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const sharp = require('sharp');

const { createCredentialStore } = require('../../gdrive/gdriveCredentialStore');
const { createIndexStore, withDefaults } = require('../../gdrive/gdriveIndexStore');
const { GDriveAuth } = require('../../gdrive/gdriveAuth');
const { WorkflowScheduler } = require('../../workflow/workflowScheduler');
const { optimizeUpscaledImage } = require('../../upscale/imageOptimizer');

describe('Mission 41 — GDrive, Scheduler, and ImageOptimizer Hardening', () => {
  const tempDirs = [];

  function makeDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length) {
      const dir = tempDirs.pop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('gdriveCredentialStore', () => {
    const fakeSafeStorage = {
      isEncryptionAvailable: () => false,
    };

    test('blocks prototype-polluting keys and avoids Object.prototype leaks', () => {
      const dir = makeDir('m41-cred-');
      const filePath = path.join(dir, 'creds.bin');
      const store = createCredentialStore({
        filePath,
        safeStorage: fakeSafeStorage,
        logger: { warn() {} },
      });

      expect(store.get('constructor')).toBeNull();
      expect(store.get('toString')).toBeNull();

      store.set('__proto__', 'evil');
      store.set('constructor', 'evil');
      store.set('prototype', 'evil');

      expect({}.polluted).toBeUndefined();
      expect(fs.existsSync(filePath)).toBe(false);
    });

    test('handles empty filePath without throwing or writing to cwd', () => {
      const store = createCredentialStore({
        filePath: '',
        safeStorage: fakeSafeStorage,
        logger: { warn() {} },
      });

      expect(store.get('client_id')).toBeNull();
      expect(() => store.set('client_id', 'cid')).not.toThrow();
      expect(fs.existsSync(path.join(process.cwd(), 'creds.bin'))).toBe(false);
    });

    test('treats JSON array in credential file as empty store', () => {
      const dir = makeDir('m41-cred-arr-');
      const filePath = path.join(dir, 'creds.bin');
      const payload = 'PLAIN1:' + Buffer.from(JSON.stringify(['secret1', 'secret2']), 'utf8').toString('base64');
      fs.writeFileSync(filePath, payload);

      const store = createCredentialStore({
        filePath,
        safeStorage: fakeSafeStorage,
        logger: { warn() {} },
      });

      expect(store.get('0')).toBeNull();
      expect(store.get('length')).toBeNull();
    });
  });

  describe('gdriveIndexStore', () => {
    test('enforces maxDecompressedBytes and quarantines oversized compressed index', () => {
      const dir = makeDir('m41-idx-');
      const hugeObj = { schema: 1, padding: 'A'.repeat(512), drive: { items: {} } };
      fs.writeFileSync(path.join(dir, 'index.json.gz'), zlib.gzipSync(Buffer.from(JSON.stringify(hugeObj), 'utf8')));

      const store = createIndexStore({ dir, maxDecompressedBytes: 64 });
      const loaded = store.load();
      expect(loaded.padding).toBeUndefined();
      expect(loaded.schema).toBe(1);
      const files = fs.readdirSync(dir);
      expect(files.some((f) => f.startsWith('index.json.gz.corrupt-'))).toBe(true);
    });

    test('withDefaults normalizes array/non-plain objects safely', () => {
      const normalized = withDefaults({
        drive: ['bad'],
        catalogs: ['bad'],
        access: null,
        metadataSettings: ['bad'],
      });

      expect(Array.isArray(normalized.drive)).toBe(false);
      expect(normalized.drive.items).toEqual({});
      expect(normalized.catalogs).toEqual({});
      expect(normalized.access).toEqual({});
      expect(normalized.metadataSettings.useSheet).toBe(true);
    });
  });

  describe('gdriveAuth', () => {
    test('cleans up pending handle and resolves cleanly when openExternal rejects', async () => {
      const data = { client_id: 'cid', client_secret: 'sec' };
      const store = {
        get: (k) => (k in data ? data[k] : null),
        set: (k, v) => { data[k] = v; },
        delete: (k) => { delete data[k]; },
        clear: () => {},
      };
      const auth = new GDriveAuth({
        store,
        openExternal: async () => {
          throw new Error('Browser launch failed');
        },
      });

      const res = await auth.authorize();
      expect(res.ok).toBe(false);
      expect(res.error).toContain('Browser launch failed');
      expect(auth._pending).toBeNull();
    });

    test('rejects empty access_token in authorize and refresh', async () => {
      const data = { client_id: 'cid', client_secret: 'sec', refresh_token: 'ref1' };
      const store = {
        get: (k) => (k in data ? data[k] : null),
        set: (k, v) => { data[k] = v; },
        delete: (k) => { delete data[k]; },
        clear: () => {},
      };

      const authRefresh = new GDriveAuth({
        store,
        httpPost: async () => ({ expires_in: 3600 }),
      });
      await expect(authRefresh.getValidToken()).rejects.toMatchObject({ code: 'GDRIVE_AUTH_FAILED' });
      expect(data.access_token).toBeUndefined();

      const authCode = new GDriveAuth({
        store,
        httpPost: async () => ({ expires_in: 3600 }),
        openExternal: async (url) => {
          const u = new URL(url);
          const redirectUri = u.searchParams.get('redirect_uri');
          const state = u.searchParams.get('state');
          await fetch(`${redirectUri}?code=code123&state=${encodeURIComponent(state)}`);
        },
      });
      const authRes = await authCode.authorize();
      expect(authRes.ok).toBe(false);
      expect(data.access_token).toBeUndefined();
    });
  });

  describe('workflowScheduler', () => {
    test('blocks prototype-polluting workflowIds and handles null inputs', () => {
      const dir = makeDir('m41-sched-');
      const storagePath = path.join(dir, 'schedules.json');
      fs.writeFileSync(
        storagePath,
        JSON.stringify({
          schedules: {
            __proto__: { workflowName: 'bad', enabled: true },
            constructor: { workflowName: 'bad', enabled: true },
            valid_wf: { workflowName: 'Good', enabled: false },
          },
          history: [],
        })
      );

      const scheduler = new WorkflowScheduler({
        storagePath,
        runWorkflow: async () => ({ status: 'success' }),
        tickMs: -5,
        maxHistory: 0,
      });

      expect(scheduler.tickMs).toBe(30_000);
      expect(scheduler.maxHistory).toBe(20);

      scheduler.load();
      expect(scheduler.listSchedules().map((s) => s.workflowId)).toEqual(['valid_wf']);

      expect(() => scheduler.upsertSchedule(null)).toThrow('workflowId is required');
      expect(() => scheduler.upsertSchedule({ workflowId: '__proto__' })).toThrow();
      expect(() => scheduler.upsertSchedule({ workflowId: 'constructor' })).toThrow();
      expect(scheduler.syncWorkflowGraph(null)).toBe(false);
    });
  });

  describe('imageOptimizer', () => {
    test('returns structured failure on invalid paths and handles NaN/null options safely', async () => {
      const invalidRes = await optimizeUpscaledImage(null, '');
      expect(invalidRes.success).toBe(false);
      expect(invalidRes.fallbackCopied).toBe(false);

      const dir = makeDir('m41-opt-');
      const srcPath = path.join(dir, 'in.png');
      const destPath = path.join(dir, 'out.png');
      await sharp({
        create: { width: 100, height: 100, channels: 3, background: { r: 50, g: 100, b: 150 } },
      })
        .png()
        .toFile(srcPath);

      const nullOptsRes = await optimizeUpscaledImage(srcPath, destPath, null);
      expect(nullOptsRes.success).toBe(true);

      const nanOptsRes = await optimizeUpscaledImage(srcPath, path.join(dir, 'out2.png'), {
        quality: Number.NaN,
        resizeRatio: 'bad',
      });
      expect(nanOptsRes.success).toBe(true);

      const samePathWithDot = path.join(dir, '.', 'in.png');
      const disabledSameRes = await optimizeUpscaledImage(srcPath, samePathWithDot, { enabled: false });
      expect(disabledSameRes.success).toBe(true);
      expect(disabledSameRes.optimizedBytes).toBeGreaterThan(0);
      expect(fs.statSync(srcPath).size).toBe(disabledSameRes.originalBytes);
    });
  });
});
