'use strict';

const { contextBridge, ipcRenderer, webFrame } = require('electron');

const DISALLOWED_OPTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function safeSpreadOptions(opts) {
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) return {};
  const clean = {};
  for (const key of Object.keys(opts)) {
    if (DISALLOWED_OPTION_KEYS.has(key)) continue;
    clean[key] = opts[key];
  }
  return clean;
}

const ALLOWED_EVENT_CHANNELS = new Set([
  'window:zoomChanged',
  'duplicate:scan-progress',
  'app:testConnectorProgress',
  'manga:bulkScanProgress',
  'manga:comicvnMoiNhatProgress',
  'manga:splitProgress',
  'manga:deskewProgress',
  'manga:cropProgress',
  'imagePipeline:progress',
  'upscale:progress',
  'compress:progress',
  'manga:log',
  'manga:pluginConsole',
  'manga:downloadProgress',
  'manga:streamingChapterEvent',
  'manga:exportCbzProgress',
  'manga:convertImagesProgress',
  'manga:renameProgress',
  'manga:exportPdfFromDirProgress',
  'manga:exportpdfProgress',
  'manga:combineCbzProgress',
  'manga:splitCbzProgress',
  'manga:cbzLoadProgress',
  'update:downloadProgress',
  'branding:changed',
  'plugin:analyzeProgress',
  'kindle:progress',
  'translate:autoProcessProgress',
  'translate:ollamaPullProgress',
  'translate:progress',
  'translate:chapterProgress',
  'translate:chapterPageDone',
  'translate:chapterStepDone',
  'translate:modelDownloadProgress',
  'workflow:event',
  'workflow:scheduleUpdated',
  'ebook:convertProgress',
  'ebook:batchProgress',
  'ebook:toolProgress',
  'ebook:packProgress',
  'extras:progress',
  'gdrive:progress',
  'gdrive:metadataProgress',
  'gdrive:exportProgress',
  'gdrive:downloadProgress',
  'gdrive:viewChanged',
  'gdrive:readProgress',
  'gdrive:readCacheCleared',
]);

function subscribeChannel(channel, callback) {
  if (typeof channel !== 'string' || !ALLOWED_EVENT_CHANNELS.has(channel) || typeof callback !== 'function') {
    return () => {};
  }
  const listener = (_event, data) => {
    try {
      callback(data);
    } catch {
      /* ignore renderer listener errors */
    }
  };
  ipcRenderer.on(channel, listener);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    ipcRenderer.removeListener(channel, listener);
  };
}

const api = {
  minimize: () => ipcRenderer.send('window:minimize'),
  maximize: () => ipcRenderer.send('window:maximize'),
  close: () => ipcRenderer.send('window:close'),
  getZoomFactorSync: () => {
    try {
      return webFrame.getZoomFactor();
    } catch {
      return 1.0;
    }
  },
  getZoomFactor: () => ipcRenderer.invoke('window:getZoomFactor'),
  setZoomFactor: (zoomFactor, source = 'ui') =>
    ipcRenderer.invoke('window:setZoomFactor', { zoomFactor, source }),
  stepZoom: (direction, source = 'ui') =>
    ipcRenderer.invoke('window:stepZoom', { direction, source }),
  resetZoom: (source = 'ui') => ipcRenderer.invoke('window:resetZoom', { source }),
  onZoomChanged: (callback) => subscribeChannel('window:zoomChanged', callback),
  setTaskbarProgress: (progress, mode) => ipcRenderer.send('window:setProgressBar', { progress, mode }),
  showDesktopNotification: (payload) => ipcRenderer.invoke('app:notify', payload),
  readClipboardText: () => ipcRenderer.invoke('clipboard:readText'),

  getDefaultDownloadPath: () => ipcRenderer.invoke('app:defaultDownloadPath'),
  getSavedDownloadPath: () => ipcRenderer.invoke('app:getSavedDownloadPath'),
  setSavedDownloadPath: (dir) => ipcRenderer.invoke('app:setSavedDownloadPath', dir),
  validateSaveDir: (dir) => ipcRenderer.invoke('app:validateSaveDir', dir),
  getChapterFolderSettings: () => ipcRenderer.invoke('app:getChapterFolderSettings'),
  setChapterFolderSettings: (partial) => ipcRenderer.invoke('app:setChapterFolderSettings', partial),
  selectDirectory: (defaultPath) => ipcRenderer.invoke('dialog:selectDirectory', defaultPath),
  selectCbzFiles: () => ipcRenderer.invoke('dialog:selectCbzFiles'),
  selectImageFiles: () => ipcRenderer.invoke('dialog:selectImageFiles'),
  selectFiles: () => ipcRenderer.invoke('dialog:selectFiles'),
  duplicateSelectFolders: () => ipcRenderer.invoke('duplicate:selectFolders'),
  duplicateListFiles: (payload) => ipcRenderer.invoke('duplicate:listFiles', payload),
  listImportedImages: (payload) => ipcRenderer.invoke('duplicate:listFiles', payload),
  duplicateScan: (payload) => ipcRenderer.invoke('duplicate:scan', payload),
  duplicateCancelScan: () => ipcRenderer.invoke('duplicate:cancel-scan'),
  onDuplicateScanProgress: (callback) => subscribeChannel('duplicate:scan-progress', callback),
  duplicateReadPreview: (filePath) => ipcRenderer.invoke('duplicate:readPreview', { filePath }),
  readImagePreview: (filePath) => ipcRenderer.invoke('duplicate:readPreview', { filePath }),
  duplicateDeleteFiles: (allowedRoots, paths) =>
    ipcRenderer.invoke('duplicate:deleteFiles', { allowedRoots, paths }),
  showItemInFolder: (path) => ipcRenderer.invoke('shell:showItemInFolder', path),
  openMangaFolder: (baseSaveDir, mangaTitle) =>
    ipcRenderer.invoke('shell:openMangaFolder', { baseSaveDir, mangaTitle }),
  resolveMangaDir: (baseSaveDir, mangaTitle) =>
    ipcRenderer.invoke('shell:resolveMangaDir', { baseSaveDir, mangaTitle }),
  openChapterFolder: (baseSaveDir, mangaTitle, chapterTitle) =>
    ipcRenderer.invoke('shell:openChapterFolder', { baseSaveDir, mangaTitle, chapterTitle }),
  listConnectors: () => ipcRenderer.invoke('app:listConnectors'),
  testConnector: (siteId, activeDomain) => ipcRenderer.invoke('app:testConnector', { siteId, activeDomain }),
  cancelTestConnector: (siteId) =>
    ipcRenderer.invoke('app:cancelTestConnector', siteId ? { siteId } : {}),
  onTestConnectorProgress: (callback) => subscribeChannel('app:testConnectorProgress', callback),
  detectSiteFromUrl: (url) => ipcRenderer.invoke('app:detectSiteFromUrl', url),
  loadManga: (site, url, opts) =>
    ipcRenderer.invoke('manga:load', { ...safeSpreadOptions(opts), site, url }),
  fetchLatestUpdates: (payload) => ipcRenderer.invoke('manga:fetchLatestUpdates', payload),
  cancelLatestUpdates: () => ipcRenderer.invoke('manga:cancelLatestUpdates'),
  fetchComicvnMoiNhat: (payload) =>
    ipcRenderer.invoke('manga:fetchComicvnMoiNhat', payload || {}),
  fetchBulkScan: (payload) => ipcRenderer.invoke('manga:fetchBulkScan', payload || {}),
  cancelBulkScan: (payload) => ipcRenderer.invoke('manga:cancelBulkScan', payload || {}),
  getBulkScanSessions: () => ipcRenderer.invoke('bulkScan:getSessions'),
  saveBulkScanSession: (siteId, session) =>
    ipcRenderer.invoke('bulkScan:saveSession', { siteId, session }),
  subscribeBulkScanProgress: (callback) => subscribeChannel('manga:bulkScanProgress', callback),
  subscribeComicvnMoiNhatProgress: (callback) =>
    subscribeChannel('manga:comicvnMoiNhatProgress', callback),
  fetchMangadexCovers: (urlOrId) => ipcRenderer.invoke('manga:fetchMangadexCovers', { urlOrId }),
  downloadMangadexCovers: (covers, directory, mangaTitle) => 
    ipcRenderer.invoke('manga:downloadMangadexCovers', { covers, directory, mangaTitle }),
  loadMangaOfflineFromDisk: (baseSaveDir, mangaTitle) =>
    ipcRenderer.invoke('manga:loadOfflineFromDisk', { baseSaveDir, mangaTitle }),
  loadMangaOfflineFromAbsolutePath: (absoluteMangaDir) =>
    ipcRenderer.invoke('manga:loadOfflineFromAbsolutePath', { absoluteMangaDir }),
  pickAndLoadCbz: () => ipcRenderer.invoke('manga:pickAndLoadCbz'),
  listCbzInDirectory: (dir) => ipcRenderer.invoke('manga:listCbzInDirectory', { dir }),
  findFirstImageInDirectory: (dir) =>
    ipcRenderer.invoke('manga:findFirstImageInDirectory', { dir }),
  loadCbzFromAbsolutePath: (absoluteCbzPath) =>
    ipcRenderer.invoke('manga:loadCbzFromAbsolutePath', { absoluteCbzPath }),
  releaseCbzTempDir: (dir) => ipcRenderer.invoke('manga:releaseCbzTempDir', { dir }),
  pickAndLoadArchive: () => ipcRenderer.invoke('manga:pickAndLoadArchive'),
  loadArchiveFromAbsolutePath: (p) => ipcRenderer.invoke('manga:loadArchiveFromAbsolutePath', { absolutePath: p }),
  listArchivesInDirectory: (dir) => ipcRenderer.invoke('manga:listArchivesInDirectory', { dir }),

  // Ebook (EPUB / PDF text reader)
  detectEbookContentType: (absolutePath) => ipcRenderer.invoke('ebook:detectContentType', { absolutePath }),
  loadTextEpub: (absolutePath) => ipcRenderer.invoke('ebook:loadTextEpub', { absolutePath }),
  readSpineItem: (absolutePath, spineItemHref) => ipcRenderer.invoke('ebook:readSpineItem', { absolutePath, spineItemHref }),
  loadTextPdf: (absolutePath) => ipcRenderer.invoke('ebook:loadTextPdf', { absolutePath }),
  readPdfPage: (absolutePath, pageIndex) => ipcRenderer.invoke('ebook:readPdfPage', { absolutePath, pageIndex }),
  releaseEbook: (absolutePath) => ipcRenderer.invoke('ebook:releaseEbook', { absolutePath }),
  listLocalMangaLibrary: (baseSaveDir, options) =>
    ipcRenderer.invoke('manga:listLocalMangaLibrary', {
      baseSaveDir,
      force: options?.force === true,
    }),
  filterExistingPaths: (paths) => ipcRenderer.invoke('manga:filterExistingPaths', { paths }),
  /** Cover CDN (Comix static + CF): tải trong main kèm cookie Flare → data URL. */
  fetchRemoteImageAsDataUrl: (imageUrl) =>
    ipcRenderer.invoke('manga:fetchRemoteImageAsDataUrl', imageUrl),
  listChapterImageFiles: (baseSaveDir, mangaTitle, chapterTitle, folderBasename, offlineMangaDirAbsolute, volume) =>
    ipcRenderer.invoke('manga:listChapterImageFiles', {
      baseSaveDir,
      mangaTitle,
      chapterTitle,
      folderBasename,
      offlineMangaDirAbsolute,
      volume,
    }),
  filterChaptersWithLocalImages: (baseSaveDir, mangaTitle, chapters, absoluteMangaDir) =>
    ipcRenderer.invoke('manga:filterChaptersWithLocalImages', { baseSaveDir, mangaTitle, chapters, absoluteMangaDir }),
  readLocalChapterImage: (baseSaveDir, mangaTitle, chapterTitle, fileName, folderBasename, offlineMangaDirAbsolute, volume) =>
    ipcRenderer.invoke('manga:readLocalChapterImage', {
      baseSaveDir,
      mangaTitle,
      chapterTitle,
      fileName,
      folderBasename,
      offlineMangaDirAbsolute,
      volume,
    }),
  countLocalChapters: (baseSaveDir, mangaTitle) =>
    ipcRenderer.invoke('manga:countLocalChapters', { baseSaveDir, mangaTitle }),
  computeFavoriteChapterSync: (baseSaveDir, mangaTitle, remoteChapters) =>
    ipcRenderer.invoke('manga:computeFavoriteChapterSync', {
      baseSaveDir,
      mangaTitle,
      remoteChapters,
    }),
  estimateCbzSizeSplit: (payload) => ipcRenderer.invoke('manga:estimateCbzSizeSplit', payload),
  exportCbz: (payload) => ipcRenderer.invoke('manga:exportCbz', payload),
  scanImageFolder: (payload) => ipcRenderer.invoke('manga:scanImageFolder', payload),
  convertImages: (payload) => ipcRenderer.invoke('manga:convertImages', payload),
  cancelConvertImages: () => ipcRenderer.invoke('manga:cancelConvertImages'),
  renameScan: (payload) => ipcRenderer.invoke('manga:renameScan', payload),
  renamePreview: (payload) => ipcRenderer.invoke('manga:renamePreview', payload),
  renameApply: (payload) => ipcRenderer.invoke('manga:renameApply', payload),
  cancelRename: () => ipcRenderer.invoke('manga:cancelRename'),
  renameUndo: (payload) => ipcRenderer.invoke('manga:renameUndo', payload),
  exportPdfFromDir: (payload) => ipcRenderer.invoke('manga:exportPdfFromDir', payload),
  exportpdf: (payload) => ipcRenderer.invoke('manga:exportpdf', payload),
  checkChapterSubfolders: (payload) => ipcRenderer.invoke('manga:checkChapterSubfolders', payload),
  combineCbz: (payload) => ipcRenderer.invoke('manga:combineCbz', payload),
  splitCbz: (payload) => ipcRenderer.invoke('manga:splitCbz', payload),
  scanForSplit: (payload) => ipcRenderer.invoke('manga:scanForSplit', payload),
  splitDoublePages: (payload) => ipcRenderer.invoke('manga:splitDoublePages', payload),
  cancelSplitDoublePages: () => ipcRenderer.invoke('manga:cancelSplitDoublePages'),
  subscribeSplitProgress: (callback) => subscribeChannel('manga:splitProgress', callback),
  scanForDeskew: (payload) => ipcRenderer.invoke('manga:scanForDeskew', payload),
  deskewImages: (payload) => ipcRenderer.invoke('manga:deskewImages', payload),
  cancelDeskew: () => ipcRenderer.invoke('manga:cancelDeskew'),
  previewDeskew: (payload) => ipcRenderer.invoke('manga:previewDeskew', payload),
  subscribeDeskewProgress: (callback) => subscribeChannel('manga:deskewProgress', callback),
  scanForCrop: (payload) => ipcRenderer.invoke('manga:scanForCrop', payload),
  cropImages: (payload) => ipcRenderer.invoke('manga:cropImages', payload),
  cancelCrop: () => ipcRenderer.invoke('manga:cancelCrop'),
  previewCrop: (payload) => ipcRenderer.invoke('manga:previewCrop', payload),
  subscribeCropProgress: (callback) => subscribeChannel('manga:cropProgress', callback),
  pipelineScan: (payload) => ipcRenderer.invoke('imagePipeline:scan', payload),
  pipelineAnalyze: (payload) => ipcRenderer.invoke('imagePipeline:analyze', payload),
  pipelinePreview: (payload) => ipcRenderer.invoke('imagePipeline:preview', payload),
  pipelineRun: (payload) => ipcRenderer.invoke('imagePipeline:run', payload),
  pipelineCancel: () => ipcRenderer.invoke('imagePipeline:cancel'),
  pipelineExportTemplate: (payload) => ipcRenderer.invoke('imagePipeline:exportTemplate', payload),
  pipelineImportTemplate: () => ipcRenderer.invoke('imagePipeline:importTemplate'),
  subscribePipelineProgress: (callback) => subscribeChannel('imagePipeline:progress', callback),

  // Upscale
  upscaleListModels: () => ipcRenderer.invoke('upscale:listModels'),
  upscaleCheckBinary: (engineId) => ipcRenderer.invoke('upscale:checkBinary', engineId),
  upscaleStart: (payload) => ipcRenderer.invoke('upscale:start', payload),
  upscaleCancel: () => ipcRenderer.invoke('upscale:cancel'),
  subscribeUpscaleProgress: (callback) => subscribeChannel('upscale:progress', callback),
  upscaleDownloadEngine: (engineId) => ipcRenderer.invoke('upscale:downloadEngine', engineId),
  upscaleGetGpuList: () => ipcRenderer.invoke('upscale:getGpuList'),
  upscaleGetHardwareInfo: () => ipcRenderer.invoke('upscale:getHardwareInfo'),
  // Compress
  compressScan: (payload) => ipcRenderer.invoke('compress:scan', payload),
  compressStart: (payload) => ipcRenderer.invoke('compress:start', payload),
  compressCancel: () => ipcRenderer.invoke('compress:cancel'),
  subscribeCompressProgress: (callback) => subscribeChannel('compress:progress', callback),
  getFileSize: (filePath) => ipcRenderer.invoke('fs:getFileSize', filePath),
  getFolderSize: (dir) => ipcRenderer.invoke('fs:getFolderSize', dir),
  getReadCacheSummary: (payload) => ipcRenderer.invoke('cache:getSummary', payload),
  clearReadCache: (payload) => ipcRenderer.invoke('cache:clear', payload),
  openPath: (targetPath) => ipcRenderer.invoke('shell:openPath', targetPath),
  downloadChapter: (payload) => ipcRenderer.invoke('manga:downloadChapter', payload),
  abortDownload: () => ipcRenderer.send('manga:abortDownload'),
  getDownloadBandwidthLimit: () => ipcRenderer.invoke('download:getBandwidthLimit'),
  setDownloadBandwidthLimit: (limitKBps) => ipcRenderer.invoke('download:setBandwidthLimit', { limitKBps }),

  subscribeMangaLog: (callback) => subscribeChannel('manga:log', callback),

  /** Plugin sandbox console.* — tab Cập nhật (JS plugin). */
  subscribePluginConsole: (callback) => subscribeChannel('manga:pluginConsole', callback),

  subscribeDownloadProgress: (callback) => subscribeChannel('manga:downloadProgress', callback),

  subscribeStreamingChapterEvent: (callback) => subscribeChannel('manga:streamingChapterEvent', callback),

  subscribeExportCbzProgress: (callback) => subscribeChannel('manga:exportCbzProgress', callback),

  subscribeConvertImagesProgress: (callback) => subscribeChannel('manga:convertImagesProgress', callback),

  subscribeRenameProgress: (callback) => subscribeChannel('manga:renameProgress', callback),

  subscribeExportPdfFromDirProgress: (callback) => subscribeChannel('manga:exportPdfFromDirProgress', callback),

  subscribeExportpdfProgress: (callback) => subscribeChannel('manga:exportpdfProgress', callback),

  subscribeCombineCbzProgress: (cb) => subscribeChannel('manga:combineCbzProgress', cb),

  subscribeSplitCbzProgress: (cb) => subscribeChannel('manga:splitCbzProgress', cb),

  subscribeCbzLoadProgress: (cb) => subscribeChannel('manga:cbzLoadProgress', cb),

  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),



  getAutoBackupPath: () => ipcRenderer.invoke('backup:getAutoBackupPath'),
  writeAutoBackupFile: (jsonText) => ipcRenderer.invoke('backup:writeAutoBackup', jsonText),

  getCookieStatus: () => ipcRenderer.invoke('cookie:getStatus'),
  setCookie: (siteId, cookieValue) => ipcRenderer.invoke('cookie:set', { siteId, cookieValue }),
  extractCloudflareCookie: (targetUrl) => ipcRenderer.invoke('cookie:extractCloudflare', { targetUrl }),
  setCookieSendEnabled: (siteId, enabled) =>
    ipcRenderer.invoke('cookie:setSendEnabled', { siteId, enabled }),
  deleteCookie: (siteId) => ipcRenderer.invoke('cookie:delete', { siteId }),

  // Auto-update
  checkUpdate: (versionJsonUrl) => ipcRenderer.invoke('update:check', { versionJsonUrl }),
  downloadUpdate: (downloadInfo) => ipcRenderer.invoke('update:download', { downloadInfo }),
  installUpdate: (filePath) => ipcRenderer.invoke('update:install', { filePath }),
  subscribeUpdateDownloadProgress: (callback) => subscribeChannel('update:downloadProgress', callback),

  // Branding Customization
  getBranding: () => ipcRenderer.invoke('branding:get'),
  setBranding: (payload) => ipcRenderer.invoke('branding:set', payload),
  resetBranding: () => ipcRenderer.invoke('branding:reset'),
  pickBrandingIconFile: () => ipcRenderer.invoke('branding:pickIconFile'),
  subscribeBrandingChanged: (callback) => subscribeChannel('branding:changed', callback),

  // JS Plugin Management
  listPlugins: () => ipcRenderer.invoke('plugin:list'),
  importPluginFromFile: () => ipcRenderer.invoke('plugin:importFromFile'),
  importPluginFromUrl: (url) => ipcRenderer.invoke('plugin:importFromUrl', { url }),
  confirmPluginReplacement: (pluginId) => ipcRenderer.invoke('plugin:confirmReplacement', { pluginId }),
  enablePlugin: (pluginId) => ipcRenderer.invoke('plugin:enable', { pluginId }),
  disablePlugin: (pluginId) => ipcRenderer.invoke('plugin:disable', { pluginId }),
  deletePlugin: (pluginId) => ipcRenderer.invoke('plugin:delete', { pluginId }),
  updatePlugin: (pluginId, source, sourceUrl) => ipcRenderer.invoke('plugin:update', { pluginId, source, sourceUrl }),
  exportAllPlugins: () => ipcRenderer.invoke('plugin:exportAll'),
  restorePluginsFromBackup: (zipPath) => ipcRenderer.invoke('plugin:restoreFromBackup', { zipPath }),

  getPluginSource: (pluginId) => ipcRenderer.invoke('plugin:getSource', { pluginId }),

  // Plugin Auto-Generator
  analyzeMangaPage: (url, opts) =>
    ipcRenderer.invoke('plugin:analyzeMangaPage', { ...safeSpreadOptions(opts), url }),
  analyzeChapterPage: (chapterUrl, baseUrl, opts) =>
    ipcRenderer.invoke('plugin:analyzeChapterPage', { ...safeSpreadOptions(opts), chapterUrl, baseUrl }),
  subscribePluginAnalyzeProgress: (callback) => subscribeChannel('plugin:analyzeProgress', callback),
  generatePluginSource: (siteInfo, detected, opts) =>
    ipcRenderer.invoke('plugin:generateSource', { ...safeSpreadOptions(opts), siteInfo, detected }),
  testGeneratedPlugin: (payload) =>
    ipcRenderer.invoke('plugin:testGeneratedSource', safeSpreadOptions(payload)),
  generateAndInstallPlugin: (siteInfo, detected, customSource, opts) =>
    ipcRenderer.invoke('plugin:generateAndInstall', { ...safeSpreadOptions(opts), siteInfo, detected, customSource }),

  // Send to Kindle (Amazon web-upload)
  sendToKindleIsLoggedIn: () => ipcRenderer.invoke('kindle:isLoggedIn'),
  sendToKindleLogin: () => ipcRenderer.invoke('kindle:login'),
  sendToKindleLogout: () => ipcRenderer.invoke('kindle:logout'),
  sendToKindleGetChapterSizes: (payload) =>
    ipcRenderer.invoke('kindle:getChapterSizes', payload),
  sendToKindleSend: (payload) => ipcRenderer.invoke('kindle:send', payload),
  sendToKindleSendFile: (payload) => ipcRenderer.invoke('kindle:sendFile', payload),
  sendToKindlePickFiles: () => ipcRenderer.invoke('kindle:pickFiles'),
  sendToKindleStatFiles: (payload) => ipcRenderer.invoke('kindle:statFiles', payload),
  subscribeSendToKindleProgress: (callback) => subscribeChannel('kindle:progress', callback),

  // ─── Manga Translation Pipeline ───
  translateGetSettings: () => ipcRenderer.invoke('translate:getSettings'),
  translateSaveSettings: (settings) => ipcRenderer.invoke('translate:saveSettings', settings),
  translateResetSettings: (options) => ipcRenderer.invoke('translate:resetSettings', options),
  translateGetLanguages: () => ipcRenderer.invoke('translate:getLanguages'),
  translateGetProviders: () => ipcRenderer.invoke('translate:getProviders'),
  translateTestProvider: (payload) => ipcRenderer.invoke('translate:testProvider', payload),
  translateTestProviderConnection: (config) => ipcRenderer.invoke('translate:testProviderConnection', config),
  translateFetchAvailableModels: (config) => ipcRenderer.invoke('translate:fetchAvailableModels', config),
  translateDetectLocalEngines: (options) => ipcRenderer.invoke('translate:detectLocalEngines', options),
  translatePullOllamaModel: (payload) => ipcRenderer.invoke('translate:pullOllamaModel', payload),
  translateCancelOllamaPull: (payload) => ipcRenderer.invoke('translate:cancelOllamaPull', payload),
  translateGetModelStatus: () => ipcRenderer.invoke('translate:getModelStatus'),
  translateDownloadModel: (modelId) => ipcRenderer.invoke('translate:downloadModel', { modelId }),
  translateCancelModelDownload: (modelId) => ipcRenderer.invoke('translate:cancelModelDownload', { modelId }),
  translateDeleteModel: (modelId) => ipcRenderer.invoke('translate:deleteModel', { modelId }),
  translateImportModelFile: (modelId, targetFilename) => ipcRenderer.invoke('translate:importModelFile', { modelId, targetFilename }),
  translateOpenModelFolder: (modelId) => ipcRenderer.invoke('translate:openModelFolder', { modelId }),
  translateImage: (payload) => ipcRenderer.invoke('translate:translateImage', payload),
  translateRunDetection: (payload) => ipcRenderer.invoke('translate:runDetection', payload),
  translateRunOCR: (payload) => ipcRenderer.invoke('translate:runOCR', payload),
  translateRunTranslation: (payload) => ipcRenderer.invoke('translate:runTranslation', payload),
  translateRunInpainting: (payload) => ipcRenderer.invoke('translate:runInpainting', payload),
  translateChapter: (payload) => ipcRenderer.invoke('translate:translateChapter', payload),
  translateTextSegments: (payload) => ipcRenderer.invoke('translate:translateTextSegments', payload),
  translateCancel: () => ipcRenderer.invoke('translate:cancelTranslation'),
  translateGetDiskUsage: () => ipcRenderer.invoke('translate:getDiskUsage'),
  translateClearCache: () => ipcRenderer.invoke('translate:clearCache'),
  translateExportCbz: (payload) => ipcRenderer.invoke('translate:exportCbz', payload),
  translateOpenFolder: (folderPath) => ipcRenderer.invoke('translate:openFolder', { folderPath }),
  translateListImagesInDir: (dirPath) => ipcRenderer.invoke('translate:listImagesInDir', { dirPath }),
  translateListImagesInDirRecursive: (dirPath) => ipcRenderer.invoke('translate:listImagesInDirRecursive', { dirPath }),
  translateExportEditedPage: (payload) => ipcRenderer.invoke('translate:exportEditedPage', payload),
  translateExportEditedChapter: (payload) => ipcRenderer.invoke('translate:exportEditedChapter', payload),
  translateReadImageDataUrl: (filePath) => ipcRenderer.invoke('translate:readImageDataUrl', { filePath }),

  // --- Studio Multi-Project & Session Persistence ---
  translateListProjects: () => ipcRenderer.invoke('translate:listProjects'),
  translateCreateProject: (payload) => ipcRenderer.invoke('translate:createProject', payload),
  translateSwitchProject: (payload) => ipcRenderer.invoke('translate:switchProject', payload),
  translateRenameProject: (payload) => ipcRenderer.invoke('translate:renameProject', payload),
  translateDeleteProject: (payload) => ipcRenderer.invoke('translate:deleteProject', payload),
  translateSaveSession: (sessionData) => ipcRenderer.invoke('translate:saveSession', sessionData),
  translateLoadSession: (payload) => ipcRenderer.invoke('translate:loadSession', payload),
  translateClearSession: (payload) => ipcRenderer.invoke('translate:clearSession', payload),
  translateHasSession: (payload) => ipcRenderer.invoke('translate:hasSession', payload),
  translateDeletePageBlobs: (page, remainingPages, projectId) => ipcRenderer.invoke('translate:deletePageBlobs', { page, remainingPages, projectId }),
  // --- Auto-Processing Mode ---
  translateSelectFolder: (options) => ipcRenderer.invoke('translate:selectFolder', options),
  translateScanFolderImages: (folderPath) => ipcRenderer.invoke('translate:scanFolderImages', { folderPath }),
  translateStartAutoProcess: (payload) => ipcRenderer.invoke('translate:startAutoProcess', payload),
  translateCancelAutoProcess: () => ipcRenderer.invoke('translate:cancelAutoProcess'),
  translateGetAutoProcessStatus: () => ipcRenderer.invoke('translate:getAutoProcessStatus'),
  subscribeAutoProcessProgress: (callback) => subscribeChannel('translate:autoProcessProgress', callback),

  subscribeOllamaPullProgress: (callback) => subscribeChannel('translate:ollamaPullProgress', callback),

  subscribeTranslateProgress: (callback) => subscribeChannel('translate:progress', callback),
  subscribeTranslateChapterProgress: (callback) => subscribeChannel('translate:chapterProgress', callback),
  subscribeTranslateChapterPageDone: (callback) => subscribeChannel('translate:chapterPageDone', callback),
  subscribeTranslateChapterStepDone: (callback) => subscribeChannel('translate:chapterStepDone', callback),
  subscribeModelDownloadProgress: (callback) => subscribeChannel('translate:modelDownloadProgress', callback),
  getSystemMetrics: () => ipcRenderer.invoke('system:getMetrics'),

  // Workflow Automation API
  workflowRun: (payload) => ipcRenderer.invoke('workflow:run', payload),
  workflowResume: (payload) => ipcRenderer.invoke('workflow:resume', payload),
  workflowStop: (payload) => ipcRenderer.invoke('workflow:stop', payload),
  workflowGetRun: (payload) => ipcRenderer.invoke('workflow:getRun', payload),
  workflowDetectGoogleDrive: () => ipcRenderer.invoke('workflow:detectGoogleDrive'),
  workflowTestGoogleDriveToken: (payload) => ipcRenderer.invoke('workflow:testGoogleDriveToken', payload),
  subscribeWorkflowEvent: (callback) => subscribeChannel('workflow:event', callback),
  onWorkflowEvent: (callback) => api.subscribeWorkflowEvent(callback),
  workflowScheduleList: () => ipcRenderer.invoke('workflow:scheduleList'),
  workflowScheduleUpsert: (payload) => ipcRenderer.invoke('workflow:scheduleUpsert', payload),
  workflowScheduleSyncGraph: (payload) => ipcRenderer.invoke('workflow:scheduleSyncGraph', payload),
  workflowScheduleDelete: (payload) => ipcRenderer.invoke('workflow:scheduleDelete', payload),
  workflowScheduleRunNow: (payload) => ipcRenderer.invoke('workflow:scheduleRunNow', payload),
  workflowScheduleHistory: (payload) => ipcRenderer.invoke('workflow:scheduleHistory', payload),
  workflowScheduleClearHistory: (payload) => ipcRenderer.invoke('workflow:scheduleClearHistory', payload),
  subscribeWorkflowScheduleUpdated: (callback) => subscribeChannel('workflow:scheduleUpdated', callback),

  // Ebook Studio & Format Converter API
  ebookSelectFiles: () => ipcRenderer.invoke('ebook:selectFiles'),
  ebookGetKindleGenStatus: () => ipcRenderer.invoke('ebook:getKindleGenStatus'),
  ebookDownloadKindleGen: () => ipcRenderer.invoke('ebook:downloadKindleGen'),
  ebookImportKindleGen: (filePath) => ipcRenderer.invoke('ebook:importKindleGen', { filePath }),
  ebookConvertBook: (payload) => ipcRenderer.invoke('ebook:convertBook', payload),
  ebookBatchConvert: (payload) => ipcRenderer.invoke('ebook:batchConvert', payload),
  ebookCancel: () => ipcRenderer.invoke('ebook:cancel'),
  ebookScanMangaDir: (dir) => ipcRenderer.invoke('ebook:scanMangaDir', { dir }),
  ebookPackManga: (payload) => ipcRenderer.invoke('ebook:packManga', payload),
  subscribeEbookConvertProgress: (callback) => subscribeChannel('ebook:convertProgress', callback),
  subscribeEbookBatchProgress: (callback) => subscribeChannel('ebook:batchProgress', callback),
  subscribeEbookToolProgress: (callback) => subscribeChannel('ebook:toolProgress', callback),
  subscribeEbookPackProgress: (callback) => subscribeChannel('ebook:packProgress', callback),

  // Extras (On-demand AI & Upscale Binaries)
  extrasGetStatus: () => ipcRenderer.invoke('extras:getStatus'),
  extrasOpenFolder: () => ipcRenderer.invoke('extras:openFolder'),
  extrasSelectZipFile: () => ipcRenderer.invoke('extras:selectZipFile'),
  extrasInstallFromZip: (filePath) => ipcRenderer.invoke('extras:installFromZip', { filePath }),
  extrasStartDownload: (overrideUrl) => ipcRenderer.invoke('extras:startDownload', { overrideUrl }),
  extrasCancel: () => ipcRenderer.invoke('extras:cancel'),
  extrasDelete: () => ipcRenderer.invoke('extras:delete'),
  onExtrasProgress: (callback) => subscribeChannel('extras:progress', callback),

  // Google Drive manga library
  gdriveGetStatus: () => ipcRenderer.invoke('gdrive:getStatus'),
  gdriveSaveCredentials: (clientId, clientSecret) =>
    ipcRenderer.invoke('gdrive:saveCredentials', { clientId, clientSecret }),
  gdriveConnect: () => ipcRenderer.invoke('gdrive:connect'),
  gdriveCancelConnect: () => ipcRenderer.invoke('gdrive:cancelConnect'),
  gdriveDisconnect: (forgetCredentials = false) => ipcRenderer.invoke('gdrive:disconnect', { forgetCredentials }),
  gdriveGetView: () => ipcRenderer.invoke('gdrive:getView'),
  gdriveListFolders: (folderId = 'sharedWithMe') => ipcRenderer.invoke('gdrive:listFolders', { folderId }),
  gdriveAddSource: (type, input, label) => ipcRenderer.invoke('gdrive:addSource', { type, input, label }),
  gdriveAddSources: (items) => ipcRenderer.invoke('gdrive:addSources', { items }),
  gdriveRemoveSource: (id, opts = {}) =>
    ipcRenderer.invoke('gdrive:removeSource', { id, purge: Boolean(opts && opts.purge) }),
  gdriveSync: (full = false) => ipcRenderer.invoke('gdrive:sync', { full }),
  gdriveCancelSync: () => ipcRenderer.invoke('gdrive:cancelSync'),
  gdriveCheckAccess: (seriesId) => ipcRenderer.invoke('gdrive:checkAccess', { seriesId }),
  gdriveOpenVolume: (fileId) => ipcRenderer.invoke('gdrive:openVolume', { fileId }),
  gdriveDownload: (seriesId, fileIds, saveDir) => ipcRenderer.invoke('gdrive:download', { seriesId, fileIds, saveDir }),
  gdriveListDownloads: () => ipcRenderer.invoke('gdrive:listDownloads'),
  gdriveCancelDownload: (jobId = 'all') => ipcRenderer.invoke('gdrive:cancelDownload', { jobId }),
  gdriveMarkUpdatesSeen: (ids = 'all') => ipcRenderer.invoke('gdrive:markUpdatesSeen', { ids }),
  gdriveMarkSeriesSeen: (seriesId) => ipcRenderer.invoke('gdrive:markSeriesSeen', { seriesId }),
  gdriveGetCover: (seriesId) => ipcRenderer.invoke('gdrive:getCover', { seriesId }),
  gdriveExportCatalog: (opts) => ipcRenderer.invoke('gdrive:exportCatalog', safeSpreadOptions(opts)),
  gdriveCancelExport: () => ipcRenderer.invoke('gdrive:cancelExport'),
  gdriveImportCatalog: (force = false) => ipcRenderer.invoke('gdrive:importCatalog', { force }),
  gdriveClearReadCache: () => ipcRenderer.invoke('gdrive:clearReadCache'),
  gdriveListReadCache: () => ipcRenderer.invoke('gdrive:listReadCache'),
  gdriveDeleteReadCacheFile: (filePath) => ipcRenderer.invoke('gdrive:deleteReadCacheFile', { filePath }),
  gdriveGetMetadataStatus: () => ipcRenderer.invoke('gdrive:getMetadataStatus'),
  gdriveSaveMetadataSettings: (settings) => ipcRenderer.invoke('gdrive:saveMetadataSettings', safeSpreadOptions(settings)),
  gdriveFetchMetadata: (opts) => ipcRenderer.invoke('gdrive:fetchMetadata', safeSpreadOptions(opts)),
  gdriveFetchSeriesMetadata: (seriesId, opts) =>
    ipcRenderer.invoke('gdrive:fetchSeriesMetadata', { ...safeSpreadOptions(opts), seriesId }),
  gdriveCancelMetadataFetch: () => ipcRenderer.invoke('gdrive:cancelMetadataFetch'),
  gdriveSaveSeriesMetadata: (seriesId, metadata) =>
    ipcRenderer.invoke('gdrive:saveSeriesMetadata', { seriesId, metadata }),
  gdriveDeleteSeriesMetadata: (seriesId) =>
    ipcRenderer.invoke('gdrive:deleteSeriesMetadata', { seriesId }),
  subscribeGDriveProgress: (cb) => subscribeChannel('gdrive:progress', cb),
  subscribeGDriveMetadataProgress: (cb) => subscribeChannel('gdrive:metadataProgress', cb),
  subscribeGDriveExportProgress: (cb) => subscribeChannel('gdrive:exportProgress', cb),
  subscribeGDriveDownloadProgress: (cb) => subscribeChannel('gdrive:downloadProgress', cb),
  subscribeGDriveViewChanged: (cb) => subscribeChannel('gdrive:viewChanged', cb),
  subscribeGDriveReadProgress: (cb) => subscribeChannel('gdrive:readProgress', cb),
  subscribeGDriveReadCacheCleared: (cb) => subscribeChannel('gdrive:readCacheCleared', cb),

  // ── System Tray & Diagnostic Logs ─────────────────────────────────────────
  getTraySettings: () => ipcRenderer.invoke('system:getTraySettings'),
  setTraySettings: (minimizeToTray) => ipcRenderer.invoke('system:setTraySettings', { minimizeToTray }),
  getDiagnosticsInfo: () => ipcRenderer.invoke('diagnostics:getInfo'),
  openLogsFolder: () => ipcRenderer.invoke('diagnostics:openLogsFolder'),
  exportDiagnosticBundle: () => ipcRenderer.invoke('diagnostics:exportBundle'),

  // ── Persistent Store (Main-process atomic file store) ───────────────────
  storeGetAll: () => ipcRenderer.invoke('store:getAll'),
  storeGet: (key) => ipcRenderer.invoke('store:get', key),
  storeSet: (key, value) => ipcRenderer.invoke('store:set', { key, value }),
  storeRemove: (key) => ipcRenderer.invoke('store:remove', key),
  storeSetMany: (entries) => ipcRenderer.invoke('store:setMany', entries),
  storeFlushSync: (entries) => ipcRenderer.sendSync('store:flushSync', entries),
};

Object.freeze(api);

contextBridge.exposeInMainWorld('electronAPI', api);
try {
  contextBridge.exposeInMainWorld('electron', api);
} catch (e) {
  // ignore if already exposed
}
