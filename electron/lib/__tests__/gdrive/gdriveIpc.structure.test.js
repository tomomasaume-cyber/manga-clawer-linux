const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '../../../..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const CHANNELS = [
  'gdrive:getStatus',
  'gdrive:saveCredentials',
  'gdrive:connect',
  'gdrive:cancelConnect',
  'gdrive:disconnect',
  'gdrive:getView',
  'gdrive:listFolders',
  'gdrive:addSource',
  'gdrive:addSources',
  'gdrive:removeSource',
  'gdrive:sync',
  'gdrive:cancelSync',
  'gdrive:checkAccess',
  'gdrive:openVolume',
  'gdrive:download',
  'gdrive:listDownloads',
  'gdrive:cancelDownload',
  'gdrive:markUpdatesSeen',
  'gdrive:markSeriesSeen',
  'gdrive:getCover',
  'gdrive:exportCatalog',
  'gdrive:cancelExport',
  'gdrive:importCatalog',
  'gdrive:clearReadCache',
  'gdrive:listReadCache',
  'gdrive:deleteReadCacheFile',
  'gdrive:getMetadataStatus',
  'gdrive:saveMetadataSettings',
  'gdrive:fetchMetadata',
  'gdrive:fetchSeriesMetadata',
  'gdrive:cancelMetadataFetch',
  'gdrive:saveSeriesMetadata',
  'gdrive:deleteSeriesMetadata',
];

const PRELOAD_METHODS = [
  'gdriveGetStatus',
  'gdriveSaveCredentials',
  'gdriveConnect',
  'gdriveCancelConnect',
  'gdriveDisconnect',
  'gdriveGetView',
  'gdriveListFolders',
  'gdriveAddSource',
  'gdriveAddSources',
  'gdriveRemoveSource',
  'gdriveSync',
  'gdriveCancelSync',
  'gdriveCheckAccess',
  'gdriveOpenVolume',
  'gdriveDownload',
  'gdriveListDownloads',
  'gdriveCancelDownload',
  'gdriveMarkUpdatesSeen',
  'gdriveMarkSeriesSeen',
  'gdriveGetCover',
  'gdriveExportCatalog',
  'gdriveCancelExport',
  'gdriveImportCatalog',
  'gdriveClearReadCache',
  'gdriveListReadCache',
  'gdriveDeleteReadCacheFile',
  'gdriveGetMetadataStatus',
  'gdriveSaveMetadataSettings',
  'gdriveFetchMetadata',
  'gdriveFetchSeriesMetadata',
  'gdriveCancelMetadataFetch',
  'gdriveSaveSeriesMetadata',
  'gdriveDeleteSeriesMetadata',
  'subscribeGDriveProgress',
  'subscribeGDriveDownloadProgress',
  'subscribeGDriveViewChanged',
  'subscribeGDriveReadProgress',
  'subscribeGDriveReadCacheCleared',
  'subscribeGDriveMetadataProgress',
  'subscribeGDriveExportProgress',
];

test('ipc/index registers gdrive IPC', () => {
  const src = read('electron/ipc/index.js');
  expect(src).toMatch(/require\('\.\/gdrive'\)/);
  expect(src).toMatch(/registerGDriveIpc\(ipc_context\)/);
});

test('gdrive IPC handles every channel', () => {
  const src = read('electron/ipc/gdrive.js');
  for (const ch of CHANNELS) expect(src).toContain(`'${ch}'`);
});

test('preload exposes every gdrive method', () => {
  const src = read('electron/preload.js');
  for (const m of PRELOAD_METHODS) expect(src).toMatch(new RegExp(`\\b${m}:`));
});

test('gdrive IPC never returns client secret or tokens to the renderer', () => {
  const src = read('electron/ipc/gdrive.js');
  expect(src).not.toMatch(/clientSecret\s*:/);
  expect(src).not.toMatch(/access_token|refresh_token/);
});

test('gdrive covers are served via gdrive-cover protocol instead of file:// URLs', () => {
  const mainSrc = read('electron/main.js');
  expect(mainSrc).toContain('registerSchemesAsPrivileged');
  expect(mainSrc).toContain('GDRIVE_COVER_SCHEME');
  expect(mainSrc).toContain('registerGDriveCoverProtocol');

  const ipcSrc = read('electron/ipc/gdrive.js');
  expect(ipcSrc).toContain('coverFilePathToUrl');
  expect(ipcSrc).not.toContain('pathToFileURL');
});

test('gdrive:clearReadCache emits gdrive:readCacheCleared', () => {
  const ipcSrc = read('electron/ipc/gdrive.js');
  const clearIdx = ipcSrc.indexOf("handle('gdrive:clearReadCache'");
  expect(clearIdx).toBeGreaterThan(-1);
  const block = ipcSrc.slice(clearIdx);
  expect(block).toContain("'gdrive:readCacheCleared'");
});
