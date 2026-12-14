'use strict';

const fs = require('fs');
const path = require('path');

const mockRegisteredHandlers = new Map();
const mockDuplicateChannels = [];

jest.mock('electron', () => ({
  ipcMain: {
    handle: jest.fn((channel, fn) => {
      if (mockRegisteredHandlers.has(channel)) {
        mockDuplicateChannels.push(channel);
      }
      mockRegisteredHandlers.set(channel, fn);
    }),
  },
  dialog: {
    showOpenDialog: jest.fn(),
    showSaveDialog: jest.fn(),
  },
  shell: {
    openPath: jest.fn(),
    trashItem: jest.fn(),
  },
}));

const { registerExportIpc } = require('../../../ipc/export');

const EXPECTED_CHANNELS = [
  'dialog:selectCbzFiles',
  'dialog:selectImageFiles',
  'dialog:selectFiles',
  'manga:estimateCbzSizeSplit',
  'manga:exportCbz',
  'manga:combineCbz',
  'manga:splitCbz',
  'manga:exportpdf',
  'manga:exportPdfFromDir',
  'manga:renameScan',
  'manga:renamePreview',
  'manga:cancelRename',
  'manga:renameApply',
  'manga:renameUndo',
  'manga:scanImageFolder',
  'manga:cancelConvertImages',
  'manga:convertImages',
  'manga:scanForSplit',
  'manga:splitDoublePages',
  'manga:cancelSplitDoublePages',
  'manga:scanForDeskew',
  'manga:deskewImages',
  'manga:cancelDeskew',
  'manga:previewDeskew',
  'manga:scanForCrop',
  'manga:cropImages',
  'manga:cancelCrop',
  'manga:previewCrop',
  'ebook:selectFiles',
  'ebook:getKindleGenStatus',
  'ebook:downloadKindleGen',
  'ebook:importKindleGen',
  'ebook:convertBook',
  'ebook:batchConvert',
  'ebook:cancel',
  'ebook:scanMangaDir',
  'ebook:packManga',
];

describe('Export & Ebook Studio IPC Registration', () => {
  beforeAll(() => {
    mockRegisteredHandlers.clear();
    mockDuplicateChannels.length = 0;
    registerExportIpc({
      getMainWindow: () => null,
      getChapterFolderSettings: () => ({}),
      materializeIfSession: async () => ({ ok: true, materialized: false, cleanup: async () => {} }),
    });
  });

  test('electron/ipc/export.js registers all 37 channels uniquely via slim facade', () => {
    const facadeSource = fs.readFileSync(path.join(__dirname, '../../../ipc/export.js'), 'utf8');
    expect(facadeSource.split(/\r?\n/).length).toBeLessThan(60);

    expect(mockDuplicateChannels).toEqual([]);
    for (const channel of EXPECTED_CHANNELS) {
      expect(mockRegisteredHandlers.has(channel)).toBe(true);
    }
    expect(mockRegisteredHandlers.size).toBe(EXPECTED_CHANNELS.length);
  });

  test('runtime validation guards handle invalid payloads gracefully', async () => {
    const combineRes = await mockRegisteredHandlers.get('manga:combineCbz')(null, { inputFiles: ['only-one.cbz'] });
    expect(combineRes.ok).toBe(false);

    const splitRes = await mockRegisteredHandlers.get('manga:splitCbz')(null, { inputFile: '   ' });
    expect(splitRes.ok).toBe(false);

    const sessionPdfRes = await mockRegisteredHandlers.get('manga:exportPdfFromDir')(null, {
      mangaDir: 'cbz-session://session-123',
      mode: 'singleVolume',
      chapters: [{ title: 'Ch 1' }],
    });
    expect(sessionPdfRes.ok).toBe(false);

    const packEmptyRes = await mockRegisteredHandlers.get('ebook:packManga')(null, {
      sourceDir: '/tmp',
      chapters: [],
      targetFormat: 'cbz',
    });
    expect(packEmptyRes.ok).toBe(false);
  });

  test('electron/preload.js exposes ebook APIs', () => {
    const preloadPath = path.join(__dirname, '../../../preload.js');
    const content = fs.readFileSync(preloadPath, 'utf8');

    const expectedApis = [
      'ebookSelectFiles',
      'ebookGetKindleGenStatus',
      'ebookDownloadKindleGen',
      'ebookImportKindleGen',
      'ebookConvertBook',
      'ebookBatchConvert',
      'ebookCancel',
      'ebookScanMangaDir',
      'ebookPackManga',
      'subscribeEbookConvertProgress',
      'subscribeEbookBatchProgress',
      'subscribeEbookToolProgress',
      'subscribeEbookPackProgress',
    ];

    for (const api of expectedApis) {
      expect(content).toContain(`${api}:`);
    }
  });
});
