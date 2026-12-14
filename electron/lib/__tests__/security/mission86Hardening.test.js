'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const archiver = require('archiver');
const axios = require('axios');

jest.mock('axios');

const workflowEngineMod = require('../../workflow/workflowEngine');
const { WorkflowEngine } = workflowEngineMod;
const { WorkflowScheduler } = require('../../workflow/workflowScheduler');
const cbzSessionService = require('../../reader/cbzSessionService');
const pdfSessionService = require('../../reader/pdfSessionService');
const modelDiscoveryService = require('../../translate/services/modelDiscoveryService');

const PNG_1x1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489000000' +
    '0d49444154789c63f8cfc0f01f0001050102b39b8b3a0000000049454e44ae426082',
  'hex',
);

function createZip(cbzPath, entries) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(cbzPath);
    const archive = archiver('zip', { zlib: { level: 0 } });
    out.on('close', resolve);
    archive.on('error', reject);
    archive.pipe(out);
    for (const e of entries) {
      archive.append(e.body || PNG_1x1, { name: e.name });
    }
    archive.finalize();
  });
}

describe('Mission 86 — Workflow, CBZ/PDF Sessions & ModelDiscovery Hardening', () => {
  const tempDirs = [];

  function makeDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    delete Object.prototype.polluted;
    cbzSessionService.closeAllSessions();
    pdfSessionService.closeAllSessions();
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  describe('workflowEngine.js', () => {
    test('declares strict mode, guards prototype handles/merges/nodeIds, isolates onEvent errors, and caps graph size', async () => {
      const src = fs.readFileSync(path.resolve(__dirname, '../../workflow/workflowEngine.js'), 'utf8');
      expect(src.startsWith("'use strict';")).toBe(true);
      expect(workflowEngineMod.MAX_GRAPH_NODES).toBe(500);
      expect(workflowEngineMod.MAX_GRAPH_EDGES).toBe(2000);

      let seenInputs = null;
      const engine = new WorkflowEngine({
        adapters: {
          src_node: async () => JSON.parse('{"__proto__":{"polluted":true},"safeKey":"ok"}'),
          dst_node: async (_node, inputs) => {
            seenInputs = inputs;
            return { done: true };
          },
        },
      });

      const graph = {
        nodes: [
          null,
          { id: '__proto__', type: 'src_node', data: {} },
          { id: 'constructor', type: 'src_node', data: {} },
          { id: 'n1', type: 'src_node', data: {} },
          { id: 'n2', type: 'dst_node', data: {} },
          { id: 'n3', type: 'dst_node', data: {} },
        ],
        edges: [
          null,
          { source: 'n1', target: 'n2' },
          { source: 'n1', sourceHandle: 'toString', target: 'n3', targetHandle: 'badOut' },
        ],
      };

      const res = await engine.run('m86-run-1', graph, () => {
        throw new Error('listener exploded');
      });
      expect(res.status).toBe('completed');
      expect(Object.prototype.polluted).toBeUndefined();
      expect(engine.abortControllers.size).toBe(0);
      // Wait: destination n3 should receive `out` instead of `Object.prototype.toString`!
      expect(typeof res.nodeStates.n3.status).toBe('string');
      expect(res.nodeStates.n2.status).toBe('completed');
      expect(seenInputs).toBeDefined();
      expect(typeof seenInputs.badOut).not.toBe('function');

      // Excessive nodes capped cleanly
      const bigNodes = Array.from({ length: 520 }, (_, i) => ({ id: `x_${i}`, type: 'dst_node', data: {} }));
      const bigRes = await engine.run('m86-big', { nodes: bigNodes, edges: [] }, null);
      expect(bigRes.status).toBe('completed');
      expect(Object.keys(bigRes.nodeStates)).toHaveLength(500);
    });
  });

  describe('workflowScheduler.js', () => {
    test('declares strict mode, rejects control chars, blocks symlinked/oversized storage, and caps schedules', () => {
      const src = fs.readFileSync(path.resolve(__dirname, '../../workflow/workflowScheduler.js'), 'utf8');
      expect(src.startsWith("'use strict';")).toBe(true);

      expect(() => new WorkflowScheduler({
        storagePath: '/tmp/sched\x00.json',
        runWorkflow: async () => ({ status: 'completed' }),
      })).toThrow();

      const dir = makeDir('m86-sched-');
      const realFile = path.join(dir, 'real.json');
      const symFile = path.join(dir, 'sym.json');
      fs.writeFileSync(realFile, JSON.stringify({ schedules: { fromSym: { enabled: false } }, history: [] }));
      fs.symlinkSync(realFile, symFile);

      const symScheduler = new WorkflowScheduler({
        storagePath: symFile,
        runWorkflow: async () => ({ status: 'completed' }),
      });
      symScheduler.load();
      expect(symScheduler.listSchedules()).toEqual([]);

      // Oversized file skipped on load
      const bigFile = path.join(dir, 'big.json');
      fs.writeFileSync(bigFile, JSON.stringify({
        schedules: { fromBig: { enabled: false, pad: 'A'.repeat(5 * 1024 * 1024 + 500) } },
      }));
      const bigScheduler = new WorkflowScheduler({
        storagePath: bigFile,
        runWorkflow: async () => ({ status: 'completed' }),
      });
      bigScheduler.load();
      expect(bigScheduler.listSchedules()).toEqual([]);

      // Control chars and cap in upsertSchedule
      const okFile = path.join(dir, 'ok.json');
      const okSched = new WorkflowScheduler({
        storagePath: okFile,
        runWorkflow: async () => ({ status: 'completed' }),
      });
      okSched.load();
      expect(() => okSched.upsertSchedule({ workflowId: 'wf\x00bad' })).toThrow();
      expect(() => okSched.upsertSchedule({ workflowId: 'a'.repeat(129) })).toThrow();
    });
  });

  describe('cbzSessionService.js', () => {
    test('blocks control chars, symlink archives/targets, clamps maxEntryBytes, and caps open sessions', async () => {
      const dir = makeDir('m86-cbz-');
      const realCbz = path.join(dir, 'real.cbz');
      const largePng = Buffer.concat([PNG_1x1, Buffer.alloc(1024, 0x42)]);
      await createZip(realCbz, [{ name: 'ch1/01.png', body: largePng }]);

      const symCbz = path.join(dir, 'sym.cbz');
      fs.symlinkSync(realCbz, symCbz);

      expect((await cbzSessionService.openSession(`${realCbz}\x00`)).ok).toBe(false);
      expect((await cbzSessionService.openSession(symCbz)).ok).toBe(false);
      expect(cbzSessionService.isSessionUri('cbz-session://abc\n')).toBe(false);
      expect(cbzSessionService.sessionIdFromUri('cbz-session://abc\x00')).toBe('');

      const opened = await cbzSessionService.openSession(realCbz);
      expect(opened.ok).toBe(true);

      // Symlinked destDir blocked in materializeChapter
      const realOut = path.join(dir, 'real-out');
      const symOut = path.join(dir, 'sym-out');
      fs.mkdirSync(realOut, { recursive: true });
      fs.symlinkSync(realOut, symOut);
      expect((await cbzSessionService.materializeChapter(opened.sessionId, 'ch1', `${realOut}\x00`)).ok).toBe(false);
      expect((await cbzSessionService.materializeChapter(opened.sessionId, 'ch1', symOut)).ok).toBe(false);

      // Session cap (MAX_OPEN_SESSIONS = 16): opening 16 more evicts the first session
      expect(cbzSessionService.MAX_OPEN_SESSIONS).toBe(16);
      const firstId = opened.sessionId;
      for (let i = 0; i < 16; i += 1) {
        const extra = await cbzSessionService.openSession(realCbz);
        expect(extra.ok).toBe(true);
      }
      expect(cbzSessionService.getSession(firstId)).toBeNull();
    });
  });

  describe('pdfSessionService.js', () => {
    test('blocks control chars, symlink PDFs/targets, and exports worker/queue caps', async () => {
      expect(pdfSessionService.MAX_PDF_PAGES).toBe(10_000);
      expect(pdfSessionService.MAX_OPEN_SESSIONS).toBe(16);
      expect(pdfSessionService.MAX_RENDER_QUEUE).toBe(256);
      expect(pdfSessionService.WORKER_CALL_TIMEOUT_MS).toBe(60_000);

      expect(pdfSessionService.isSessionUri('pdf-session://id\r')).toBe(false);
      expect(pdfSessionService.sessionIdFromUri('pdf-session://id\x00')).toBe('');

      const dir = makeDir('m86-pdf-');
      const realPdf = path.join(dir, 'doc.pdf');
      fs.writeFileSync(realPdf, '%PDF-1.4\n');
      const symPdf = path.join(dir, 'sym.pdf');
      fs.symlinkSync(realPdf, symPdf);

      expect((await pdfSessionService.openSession(`${realPdf}\x00`)).ok).toBe(false);
      expect((await pdfSessionService.openSession(symPdf)).ok).toBe(false);
    });
  });

  describe('modelDiscoveryService.js', () => {
    test('declares strict mode, validates URLs/keys, bounds axios calls, and redacts secrets on error', async () => {
      const src = fs.readFileSync(
        path.resolve(__dirname, '../../translate/services/modelDiscoveryService.js'),
        'utf8',
      );
      expect(src.startsWith("'use strict';")).toBe(true);

      for (const badUrl of [
        'https://api.openai.com/v1\r\nEvil: 1',
        'https://user:pass@api.openai.com/v1',
        'http://[::ffff:169.254.169.254]/v1',
        'http://[fe80::1]/v1',
        'http://0.0.0.0/v1',
        'http://[::]/v1',
        'http://100.100.100.200/v1',
        'http://metadata.goog/v1',
      ]) {
        const res = await modelDiscoveryService.fetchAvailableModels({
          id: 'custom',
          type: 'openai_compatible',
          credential: 'sk-valid',
          baseUrl: badUrl,
        });
        expect(res.success).toBe(false);
      }
      expect(axios.get).not.toHaveBeenCalled();

      // CRLF key filtered
      const crlfKeyRes = await modelDiscoveryService.fetchAvailableModels({
        id: 'gemini',
        type: 'gemini',
        credential: ['AIzaBad\r\nKey'],
      });
      expect(crlfKeyRes.success).toBe(false);
      expect(axios.get).not.toHaveBeenCalled();

      // Localhost allowed + maxRedirects: 0 & maxContentLength passed
      axios.get.mockResolvedValueOnce({ data: { data: [null, { id: 'qwen2.5:7b' }] } });
      const localRes = await modelDiscoveryService.fetchAvailableModels({
        id: 'ollama',
        type: 'local',
        baseUrl: 'http://localhost:11434/v1',
      });
      expect(localRes.success).toBe(true);
      expect(localRes.models).toEqual([{ id: 'qwen2.5:7b', name: 'qwen2.5:7b' }]);
      expect(axios.get.mock.calls[0][1].maxRedirects).toBe(0);
      expect(axios.get.mock.calls[0][1].maxContentLength).toBeGreaterThan(0);

      // Secret redaction in returned error
      axios.get.mockRejectedValueOnce(new Error('Request failed for ?key=AIzaSecretDisc99'));
      const failRes = await modelDiscoveryService.fetchAvailableModels({
        id: 'gemini',
        type: 'gemini',
        credential: 'AIzaSecretDisc99',
      });
      expect(failRes.success).toBe(false);
      expect(failRes.error).not.toContain('AIzaSecretDisc99');

      // Null model survival
      expect(modelDiscoveryService.filterAndFormatGeminiModels([null, {}])).toEqual([]);
      expect(modelDiscoveryService.filterAndFormatOpenAiModels([null, 123, { id: 'gpt-4o' }])).toEqual([
        { id: 'gpt-4o', name: 'gpt-4o' },
      ]);
    });
  });
});
