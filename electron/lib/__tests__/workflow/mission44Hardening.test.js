'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const axios = require('axios');
jest.mock('axios');

const { WorkflowEngine } = require('../../workflow/workflowEngine');
const OpenAIProvider = require('../../translate/providers/OpenAIProvider');
const ClaudeProvider = require('../../translate/providers/ClaudeProvider');
const loadMobiForOfflineRead = require('../../reader/loaders/loadMobiForOfflineRead');
const JsPluginConnector = require('../../plugins/JsPluginConnector');

describe('Mission 44 — WorkflowEngine, OpenAI/Claude Providers, MOBI Loader & JsPluginConnector Hardening', () => {
  const tempDirs = [];

  function makeDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    jest.clearAllMocks();
    while (tempDirs.length) {
      const dir = tempDirs.pop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('WorkflowEngine', () => {
    test('handles cyclic graphs in resume, rejects Object.prototype adapter/handle pollution, and guards null graph', async () => {
      const seenInputs = [];
      const engine = new WorkflowEngine({
        adapters: {
          a: async (_node, inputs) => {
            seenInputs.push(inputs);
            return { ok: true };
          },
          b: async () => ({ ok: true }),
        },
      });

      const cyclicGraph = {
        nodes: [
          { id: 'n1', type: 'a', data: {} },
          { id: 'n2', type: 'b', data: {} },
        ],
        edges: [
          { id: 'e1', source: 'n1', target: 'n2', targetHandle: '__proto__' },
          { id: 'e2', source: 'n2', target: 'n1', targetHandle: 'constructor' },
        ],
      };

      const res = await engine.resume('cyc-run', cyclicGraph, 'n1', () => {});
      expect(res.status).toBe('completed');
      expect({}.polluted).toBeUndefined();

      const protoNodeGraph = {
        nodes: [{ id: 'p1', type: 'toString', data: {} }],
        edges: [],
      };
      const protoRes = await engine.run('proto-run', protoNodeGraph, () => {});
      expect(protoRes.status).toBe('failed');
      expect(protoRes.nodeStates.p1.error).toContain('Không tìm thấy adapter');

      const nullRes1 = await engine.run('null-1', null, () => {});
      expect(nullRes1.status).toBe('completed');
      const nullRes2 = await engine.resume('null-2', null, 'n1', () => {});
      expect(nullRes2.status).toBe('completed');
    });
  });

  describe('OpenAIProvider', () => {
    test('guards null/empty inputs and survives null or malformed JSON responses', async () => {
      const provider = new OpenAIProvider({ apiKey: 'sk-test-openai-key-123456' });

      expect(await provider.translate([], 'ja', 'vi')).toEqual([]);
      expect(await provider.translate(null, 'ja', 'vi')).toEqual([]);
      await expect(provider.ocr(null, 'ja')).rejects.toThrow();
      expect(axios.post).not.toHaveBeenCalled();

      axios.post
        .mockResolvedValueOnce({ data: { choices: [{ message: { content: 'null' } }] } })
        .mockResolvedValueOnce({ data: { choices: [{ message: { content: '[broken json' } }] } });

      expect(await provider.translate([{ index: 0, text: 'Orig1' }], 'en', 'vi')).toEqual([
        { index: 0, translatedText: 'Orig1' },
      ]);
      expect(await provider.translate([{ index: 0, text: 'Orig2' }], 'en', 'vi')).toEqual([
        { index: 0, translatedText: 'Orig2' },
      ]);
    });
  });

  describe('ClaudeProvider', () => {
    test('validates baseUrl, requires API key, and handles prose-wrapped or malformed JSON cleanly', async () => {
      const fileEp = new ClaudeProvider({ apiKey: 'sk-ant-key', baseUrl: 'file:///etc/passwd' });
      const fileConn = await fileEp.testConnection();
      expect(fileConn.success).toBe(false);
      await expect(fileEp.translate([{ index: 0, text: 'hi' }], 'en', 'vi')).rejects.toThrow();

      const metaEp = new ClaudeProvider({ apiKey: 'sk-ant-key', baseUrl: 'http://169.254.169.254' });
      expect((await metaEp.testConnection()).success).toBe(false);
      expect(axios.post).not.toHaveBeenCalled();

      const noKey = new ClaudeProvider({});
      expect(await noKey.translate([], 'en', 'vi')).toEqual([]);
      expect(await noKey.translate(null, 'en', 'vi')).toEqual([]);
      await expect(noKey.translate([{ index: 0, text: 'hi' }], 'en', 'vi')).rejects.toThrow();
      expect(axios.post).not.toHaveBeenCalled();

      const okProvider = new ClaudeProvider({ apiKey: 'sk-ant-valid' });
      axios.post
        .mockResolvedValueOnce({
          data: {
            content: [{ type: 'text', text: 'Here is the result:\n{"translations":[{"id":0,"text":"Xin chào"}]}' }],
          },
        })
        .mockResolvedValueOnce({
          data: {
            content: [{ type: 'text', text: '{broken json' }],
          },
        });

      const proseRes = await okProvider.translate([{ index: 0, text: 'Hello' }], 'en', 'vi');
      expect(proseRes).toEqual([{ index: 0, translatedText: 'Xin chào' }]);

      const badRes = await okProvider.translate([{ index: 0, text: 'Fallback' }], 'en', 'vi');
      expect(badRes).toEqual([{ index: 0, translatedText: 'Fallback' }]);
    });
  });

  describe('loadMobiForOfflineRead', () => {
    test('rejects empty mobiPath/tempRoot/null opts and skips symlinked epubs in findEpubInDir', async () => {
      const r1 = await loadMobiForOfflineRead.loadMobiFromFilePath('', { tempRoot: os.tmpdir() });
      expect(r1.ok).toBe(false);

      const tmpDir = makeDir('m44-mobi-');
      const fakeMobi = path.join(tmpDir, 'book.mobi');
      fs.writeFileSync(fakeMobi, 'mobi');

      const r2 = await loadMobiForOfflineRead.loadMobiFromFilePath(fakeMobi, null);
      expect(r2.ok).toBe(false);

      const r3 = await loadMobiForOfflineRead.loadMobiFromFilePath(fakeMobi, { tempRoot: '' });
      expect(r3.ok).toBe(false);

      expect(typeof loadMobiForOfflineRead.findEpubInDir).toBe('function');
      const outsideDir = makeDir('m44-outside-');
      const outsideEpub = path.join(outsideDir, 'evil.epub');
      fs.writeFileSync(outsideEpub, 'epub');

      const scanDir = makeDir('m44-scan-');
      fs.symlinkSync(outsideEpub, path.join(scanDir, 'linked.epub'));
      fs.symlinkSync(outsideDir, path.join(scanDir, 'linked-dir'));
      expect(loadMobiForOfflineRead.findEpubInDir(scanDir)).toBeNull();
    });
  });

  describe('JsPluginConnector', () => {
    function makeConnector(allowedDomains = ['example.com'], pluginBody = '') {
      const source = `
const plugin = {
  id: 'm44',
  name: 'M44',
  version: '1.0.0',
  author: 't',
  description: 't',
  baseUrl: 'https://example.com',
  allowedDomains: ${JSON.stringify(allowedDomains)},
  fetchManga: async function() {
    return { title: 'T', chapters: [null, { title: 'Ch1', url: 'https://example.com/1' }] };
  },
  fetchChapterImages: async function() { return []; },
  ${pluginBody}
};`;
      return new JsPluginConnector({
        pluginId: 'm44',
        metadata: {
          id: 'm44',
          name: 'M44',
          version: '1.0.0',
          baseUrl: 'https://example.com',
          allowedDomains,
        },
        source,
      });
    }

    test('validates protocol in supports, blocks disposed calls, clamps http timeout/limits, and filters null chapters', async () => {
      const conn = makeConnector(['example.com']);
      expect(conn.supports('https://example.com/manga/1')).toBe(true);
      expect(conn.supports('javascript://example.com/alert(1)')).toBe(false);
      expect(conn.supports('file://example.com/etc/passwd')).toBe(false);

      const noDomains = makeConnector(null);
      expect(noDomains.supports('https://example.com/manga/1')).toBe(false);

      const loaded = await conn.load('https://example.com/manga/1');
      expect(loaded.ok).toBe(true);
      expect(loaded.chapters).toEqual([{ title: 'Ch1', url: 'https://example.com/1' }]);

      axios.get.mockResolvedValueOnce({ status: 200, statusText: 'OK', headers: {}, data: 'ok' });
      await conn._sandboxHttpRequest('GET', 'https://example.com/test', null, { timeout: 999999999 });
      const axiosOpts = axios.get.mock.calls[0][1];
      expect(axiosOpts.timeout).toBeLessThanOrEqual(60_000);
      expect(axiosOpts.maxContentLength).toBeGreaterThan(0);
      expect(axiosOpts.maxBodyLength).toBeGreaterThan(0);

      axios.get.mockResolvedValueOnce({ status: 200, statusText: 'OK', headers: {}, data: 'ok' });
      await expect(conn._sandboxHttpRequest('GET', 'https://example.com/nullopts', null, null)).resolves.toMatchObject({
        status: 200,
      });
      await conn.dispose();
      await expect(conn._callPluginFunction('fetchManga', ['https://example.com'])).rejects.toThrow('Plugin has been disposed.');
    });
  });
});
