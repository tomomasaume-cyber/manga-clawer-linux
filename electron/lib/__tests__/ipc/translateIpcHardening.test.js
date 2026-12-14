const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const mockHandlers = new Map();
const mockRemovedHandlers = [];
const mockShowOpenDialog = jest.fn();
const mockShowSaveDialog = jest.fn();
const mockShellOpenPath = jest.fn();
const mockShellShowItemInFolder = jest.fn();
const mockTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-ipc-test-'));
const mockModelDir = path.join(mockTmpRoot, 'models');

jest.mock('electron', () => ({
  app: {
    getPath: jest.fn(() => mockTmpRoot),
  },
  ipcMain: {
    handle: jest.fn((channel, fn) => {
      mockHandlers.set(channel, fn);
    }),
    removeHandler: jest.fn((channel) => {
      mockRemovedHandlers.push(channel);
      mockHandlers.delete(channel);
    }),
  },
  dialog: {
    showOpenDialog: (...args) => mockShowOpenDialog(...args),
    showSaveDialog: (...args) => mockShowSaveDialog(...args),
  },
  shell: {
    openPath: (...args) => mockShellOpenPath(...args),
    showItemInFolder: (...args) => mockShellShowItemInFolder(...args),
  },
}));

const mockAxios = jest.fn();
jest.mock('axios', () => (...args) => mockAxios(...args));

jest.mock('../../translate/ModelManager', () => ({
  ModelManager: jest.fn().mockImplementation(() => ({
    modelDir: mockModelDir,
    listRegisteredModels: jest.fn(() => []),
    downloadModel: jest.fn(async () => {}),
    cancelDownload: jest.fn(),
    deleteModel: jest.fn(async () => {}),
    getModelInfo: jest.fn(() => ({ id: 'det', name: 'Detector' })),
    importModelFile: jest.fn(async () => ({})),
    getTotalDiskUsage: jest.fn(() => 0),
  })),
}));

jest.mock('../../translate/TranslatePipeline', () => {
  return jest.fn().mockImplementation(() => ({
    translateImage: jest.fn(async () => ({ finalImage: Buffer.from(''), cleanImage: Buffer.from('') })),
    translateChapter: jest.fn(async () => []),
    runDetection: jest.fn(async () => []),
    runOCR: jest.fn(async () => []),
    runTranslation: jest.fn(async () => []),
    runInpainting: jest.fn(async () => ({ cleanImage: Buffer.from('') })),
    translateTextSegments: jest.fn(async () => []),
    cancel: jest.fn(),
    dispose: jest.fn(async () => {}),
  }));
});

jest.mock('../../translate/StudioSession', () => ({
  listProjects: jest.fn(() => []),
  createProject: jest.fn(() => ({ ok: true })),
  switchProject: jest.fn(() => ({ ok: true })),
  renameProject: jest.fn(() => ({ ok: true })),
  deleteProject: jest.fn(() => ({ ok: true })),
  saveSession: jest.fn(() => ({ ok: true })),
  loadSession: jest.fn(() => null),
  clearSession: jest.fn(() => ({ ok: true })),
  hasSession: jest.fn(() => false),
  deletePageBlobs: jest.fn(),
  getDiskUsage: jest.fn(() => 0),
  checkpointPageStep: jest.fn(),
  checkpointPage: jest.fn(),
}));

jest.mock('../../translate/AutoProcessor', () => {
  const Ctor = jest.fn().mockImplementation(() => ({
    isProcessing: false,
    stats: null,
    process: jest.fn(async () => {}),
    cancel: jest.fn(),
  }));
  Ctor.scanImagesRecursive = jest.fn(() => []);
  return Ctor;
});

jest.mock('../../translate/TranslateSettings', () => ({
  loadSettings: jest.fn(() => ({ autoProcessing: {}, apiKeys: {}, providers: {} })),
  saveSettings: jest.fn(),
  resetSettings: jest.fn(() => ({})),
  SOURCE_LANGUAGES: [],
  TARGET_LANGUAGES: [],
}));

jest.mock('../../translate/providers/index', () => ({
  PROVIDER_INFO: {},
  createProvider: jest.fn(() => ({ testConnection: jest.fn(async () => ({ success: true })) })),
  formatProviderError: jest.fn((e) => String(e?.message || e)),
}));

jest.mock('../../translate/services/modelDiscoveryService', () => ({
  fetchAvailableModels: jest.fn(async () => []),
}));

const { registerTranslateIpc } = require('../../../ipc/translate');
const { createWindowHelpers } = require('../../../ipc/translate/helpers');

function makeWindow(destroyed = false, wcDestroyed = destroyed) {
  return {
    isDestroyed: jest.fn(() => destroyed),
    webContents: {
      isDestroyed: jest.fn(() => wcDestroyed),
      send: jest.fn(),
    },
  };
}

describe('Translate IPC Submodules Hardening', () => {
  beforeEach(() => {
    mockHandlers.clear();
    mockRemovedHandlers.length = 0;
    mockShowOpenDialog.mockReset().mockResolvedValue({ canceled: true, filePaths: [] });
    mockShowSaveDialog.mockReset().mockResolvedValue({ canceled: true, filePath: '' });
    mockShellOpenPath.mockReset().mockResolvedValue('');
    mockShellShowItemInFolder.mockReset();
    mockAxios.mockReset();
  });

  afterAll(() => {
    fs.rmSync(mockTmpRoot, { recursive: true, force: true });
  });

  test('calls removeHandler across all translate submodules on registration', () => {
    registerTranslateIpc({ getMainWindow: () => makeWindow(false, false) });
    expect(mockRemovedHandlers).toContain('translate:getSettings');
    expect(mockRemovedHandlers).toContain('translate:getModelStatus');
    expect(mockRemovedHandlers).toContain('translate:translateImage');
    expect(mockRemovedHandlers).toContain('translate:exportCbz');
    expect(mockRemovedHandlers).toContain('translate:listProjects');
  });

  test('helpers.getWebContents returns null when mainWindow webContents is destroyed', () => {
    const deadWcWin = makeWindow(false, true);
    const { getWebContents } = createWindowHelpers({ getMainWindow: () => deadWcWin });
    expect(getWebContents({ isDestroyed: () => true })).toBeNull();
  });

  test('dialog handlers never pass destroyed window or null to Electron dialog', async () => {
    const destroyedWin = makeWindow(true, true);
    registerTranslateIpc({ getMainWindow: () => destroyedWin });

    await mockHandlers.get('translate:selectFolder')({}, {});
    await mockHandlers.get('translate:importModelFile')({}, { modelId: 'det' });
    await mockHandlers.get('translate:exportCbz')({}, { imagePaths: ['/tmp/a.png'] });

    expect(mockShowOpenDialog).toHaveBeenCalledTimes(2);
    for (const call of mockShowOpenDialog.mock.calls) {
      expect(call[0]).not.toBe(destroyedWin);
      expect(call[0]).not.toBeNull();
    }
    expect(mockShowSaveDialog).toHaveBeenCalledTimes(1);
    expect(mockShowSaveDialog.mock.calls[0][0]).not.toBe(destroyedWin);
    expect(mockShowSaveDialog.mock.calls[0][0]).not.toBeNull();
  });

  test('translate:openModelFolder blocks path traversal and surfaces shell.openPath error', async () => {
    registerTranslateIpc({ getMainWindow: () => makeWindow(false, false) });

    const travRes = await mockHandlers.get('translate:openModelFolder')({}, { modelId: '../../outside-dir' });
    expect(travRes.success).toBe(false);
    expect(fs.existsSync(path.join(mockTmpRoot, 'outside-dir'))).toBe(false);
    expect(mockShellOpenPath).not.toHaveBeenCalled();

    mockShellOpenPath.mockResolvedValueOnce('Cannot open model folder');
    const openErr = await mockHandlers.get('translate:openModelFolder')({}, { modelId: 'det' });
    expect(openErr).toEqual({ success: false, error: 'Cannot open model folder' });
  });

  test('handles null payloads safely, supports .bmp/.gif MIME, and surfaces openFolder errors', async () => {
    registerTranslateIpc({ getMainWindow: () => makeWindow(false, false) });

    await expect(mockHandlers.get('translate:downloadModel')({}, null)).resolves.toMatchObject({ success: false });
    await expect(mockHandlers.get('translate:deleteModel')({}, null)).resolves.toMatchObject({ success: false });
    await expect(mockHandlers.get('translate:exportEditedPage')({}, null)).resolves.toMatchObject({ success: false });
    await expect(mockHandlers.get('translate:exportEditedChapter')({}, null)).resolves.toMatchObject({ success: false });
    expect(mockHandlers.get('translate:listImagesInDir')({}, null)).toMatchObject({ ok: false });
    expect(mockHandlers.get('translate:listImagesInDirRecursive')({}, null)).toMatchObject({ ok: false });
    expect(mockHandlers.get('translate:readImageDataUrl')({}, null)).toMatchObject({ ok: false });
    await expect(mockHandlers.get('translate:scanFolderImages')({}, null)).resolves.toMatchObject({ count: 0 });
    await expect(mockHandlers.get('translate:testProvider')({}, null)).resolves.toMatchObject({ success: false });
    expect(mockHandlers.get('translate:resetSettings')({}, null)).toMatchObject({ success: true });

    const bmpPath = path.join(mockTmpRoot, 'sample.bmp');
    const gifPath = path.join(mockTmpRoot, 'sample.gif');
    fs.writeFileSync(bmpPath, Buffer.from('BM'));
    fs.writeFileSync(gifPath, Buffer.from('GIF89a'));

    const bmpRes = await mockHandlers.get('translate:readImageDataUrl')({}, { filePath: bmpPath });
    const gifRes = await mockHandlers.get('translate:readImageDataUrl')({}, { filePath: gifPath });
    const dirRes = await mockHandlers.get('translate:readImageDataUrl')({}, { filePath: mockTmpRoot });
    expect(bmpRes.dataUrl.startsWith('data:image/bmp;base64,')).toBe(true);
    expect(gifRes.dataUrl.startsWith('data:image/gif;base64,')).toBe(true);
    expect(dirRes.ok).toBe(false);

    mockShellOpenPath.mockResolvedValueOnce('Failed to open');
    const openRes = await mockHandlers.get('translate:openFolder')({}, { folderPath: mockTmpRoot });
    expect(openRes).toEqual({ success: false, error: 'Failed to open' });
  });

  test('concurrent translate:pullOllamaModel aborts prior pull and preserves newer controller for cancel', async () => {
    registerTranslateIpc({ getMainWindow: () => makeWindow(false, false) });

    const signals = [];
    const streams = [];
    mockAxios.mockImplementation(async (cfg) => {
      signals.push(cfg.signal);
      const stream = new EventEmitter();
      streams.push(stream);
      return { data: stream };
    });

    const sender = { isDestroyed: () => false, send: jest.fn() };
    const p1 = mockHandlers.get('translate:pullOllamaModel')({ sender }, { modelName: 'qwen2.5:7b' });
    await new Promise((r) => setImmediate(r));

    const p2 = mockHandlers.get('translate:pullOllamaModel')({ sender }, { modelName: 'qwen2.5:7b' });
    await new Promise((r) => setImmediate(r));

    expect(signals).toHaveLength(2);
    expect(signals[0].aborted).toBe(true);

    // Older stream emits error after pull #2 started — must NOT erase pull #2 from activeOllamaPulls
    streams[0].emit('error', new Error('aborted old pull'));
    await p1;

    const cancelRes = await mockHandlers.get('translate:cancelOllamaPull')({}, { modelName: 'qwen2.5:7b' });
    expect(cancelRes).toEqual({ success: true });
    expect(signals[1].aborted).toBe(true);

    streams[1].emit('end');
    await p2;
  });
});
