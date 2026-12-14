'use strict';

const fs = require('fs');
const path = require('path');

const mockHandlers = new Map();
const mockDuplicates = [];
const mockShowOpenDialog = jest.fn(async () => ({ canceled: true, filePaths: [] }));

jest.mock('electron', () => ({
  ipcMain: {
    handle: jest.fn((channel, fn) => {
      if (mockHandlers.has(channel)) {
        mockDuplicates.push(channel);
      }
      mockHandlers.set(channel, fn);
    }),
  },
  dialog: {
    showOpenDialog: mockShowOpenDialog,
    showSaveDialog: jest.fn(async () => ({ canceled: true })),
  },
  shell: {
    openPath: jest.fn(),
    showItemInFolder: jest.fn(),
  },
}));

const { registerTranslateIpc } = require('../../../ipc/translate');

const EXPECTED_TRANSLATE_CHANNELS = [
  'translate:getSettings',
  'translate:saveSettings',
  'translate:resetSettings',
  'translate:getLanguages',
  'translate:getProviders',
  'translate:testProvider',
  'translate:testProviderConnection',
  'translate:fetchAvailableModels',
  'translate:detectLocalEngines',
  'translate:pullOllamaModel',
  'translate:cancelOllamaPull',
  'translate:getModelStatus',
  'translate:downloadModel',
  'translate:cancelModelDownload',
  'translate:deleteModel',
  'translate:importModelFile',
  'translate:openModelFolder',
  'translate:translateImage',
  'translate:runDetection',
  'translate:runOCR',
  'translate:runTranslation',
  'translate:runInpainting',
  'translate:translateTextSegments',
  'translate:translateChapter',
  'translate:cancelTranslation',
  'translate:exportEditedPage',
  'translate:exportEditedChapter',
  'translate:exportCbz',
  'translate:openFolder',
  'translate:getDiskUsage',
  'translate:clearCache',
  'translate:listImagesInDir',
  'translate:listImagesInDirRecursive',
  'translate:readImageDataUrl',
  'translate:listProjects',
  'translate:createProject',
  'translate:switchProject',
  'translate:renameProject',
  'translate:deleteProject',
  'translate:saveSession',
  'translate:loadSession',
  'translate:clearSession',
  'translate:hasSession',
  'translate:deletePageBlobs',
  'translate:selectFolder',
  'translate:scanFolderImages',
  'translate:startAutoProcess',
  'translate:cancelAutoProcess',
  'translate:getAutoProcessStatus',
];

describe('Translate IPC Registration & Runtime Guards', () => {
  const mockLiveWindow = { id: 'live-main-win', isDestroyed: () => false };

  beforeAll(() => {
    mockHandlers.clear();
    mockDuplicates.length = 0;
    registerTranslateIpc({
      getMainWindow: () => mockLiveWindow,
    });
  });

  beforeEach(() => {
    mockShowOpenDialog.mockClear();
  });

  test('electron/ipc/translate.js stays a slim facade and registers all 49 channels uniquely', () => {
    const facadeSrc = fs.readFileSync(path.join(__dirname, '../../../ipc/translate.js'), 'utf8');
    expect(facadeSrc.split(/\r?\n/).length).toBeLessThan(80);

    expect(mockDuplicates).toEqual([]);
    for (const channel of EXPECTED_TRANSLATE_CHANNELS) {
      expect(mockHandlers.has(channel)).toBe(true);
    }
    expect(mockHandlers.size).toBe(EXPECTED_TRANSLATE_CHANNELS.length);
  });

  test('translate:selectFolder uses dynamic getMainWindow() instead of static mainWindow prop', async () => {
    const res = await mockHandlers.get('translate:selectFolder')(null, { title: 'Pick folder' });
    expect(res).toEqual({ canceled: true });
    expect(mockShowOpenDialog).toHaveBeenCalledWith(mockLiveWindow, {
      title: 'Pick folder',
      properties: ['openDirectory'],
    });
  });

  test('translate:exportCbz rejects empty or invalid imagePaths cleanly', async () => {
    expect(await mockHandlers.get('translate:exportCbz')(null, { imagePaths: [] })).toMatchObject({
      success: false,
    });
    expect(await mockHandlers.get('translate:exportCbz')(null, {})).toMatchObject({
      success: false,
    });
  });

  test('translate:pullOllamaModel and translate:startAutoProcess guard missing required inputs', async () => {
    expect(await mockHandlers.get('translate:pullOllamaModel')(null, { modelName: '' })).toMatchObject({
      success: false,
    });
    expect(await mockHandlers.get('translate:startAutoProcess')(null, { inputDir: '/in' })).toMatchObject({
      success: false,
    });
  });
});
