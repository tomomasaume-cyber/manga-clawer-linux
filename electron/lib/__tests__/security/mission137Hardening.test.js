'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

jest.mock('electron', () => ({
  Notification: Object.assign(function MockNotification() {}, { isSupported: () => false }),
}), { virtual: true });

const { WorkflowScheduler } = require('../../workflow/workflowScheduler');
const { createDeliveryAdapters } = require('../../workflow/adapters/deliveryAdapters');
const { createDownloadAdapters } = require('../../workflow/adapters/downloadAdapters');
const { createExportAdapters } = require('../../workflow/adapters/exportAdapters');
const { createImageAdapters } = require('../../workflow/adapters/imageAdapters');

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489000000' +
    '0d49444154789c63f8cfc0f01f0001050102b39b8b3a0000000049454e44ae426082',
  'hex',
);

describe('Mission 137 — Workflow Scheduler & Adapters Hardening', () => {
  let tmpDirs = [];

  function makeTmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    jest.restoreAllMocks();
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tmpDirs = [];
  });

  test('workflowScheduler refuses symlinked ancestor dirs in load/_persist and persists temp file with wx+0600', () => {
    const root = makeTmpDir('m137-sched-');
    const outsideDir = path.join(root, 'outside');
    const outsideSub = path.join(outsideDir, 'sub');
    const symParent = path.join(root, 'sym-parent');
    const safeStorage = path.join(root, 'safe', 'workflow-schedules.json');
    fs.mkdirSync(outsideSub, { recursive: true });
    fs.writeFileSync(
      path.join(outsideSub, 'workflow-schedules.json'),
      JSON.stringify({ version: 1, schedules: { wf1: { enabled: false } }, history: [] }),
      'utf8',
    );
    fs.symlinkSync(outsideDir, symParent);

    const runWorkflow = jest.fn(async () => ({ status: 'success' }));
    const schedRead = new WorkflowScheduler({
      storagePath: path.join(symParent, 'sub', 'workflow-schedules.json'),
      runWorkflow,
    });
    schedRead.load();
    expect(schedRead.schedules.size).toBe(0);

    const schedWrite = new WorkflowScheduler({
      storagePath: path.join(symParent, 'brandnew', 'workflow-schedules.json'),
      runWorkflow,
    });
    schedWrite.loaded = true;
    schedWrite._persist();
    expect(fs.existsSync(path.join(outsideDir, 'brandnew'))).toBe(false);

    const writeSpy = jest.spyOn(fs, 'writeFileSync');
    const safeSched = new WorkflowScheduler({ storagePath: safeStorage, runWorkflow });
    safeSched.loaded = true;
    safeSched._persist();
    expect(writeSpy).toHaveBeenCalledWith(
      expect.stringMatching(/\.part-/),
      expect.any(String),
      expect.objectContaining({ encoding: 'utf8', mode: 0o600, flag: 'wx' }),
    );
  });

  test('deliveryAdapters reject symlinked ancestor dirs in trash_cleanup/upload_google_drive and use COPYFILE_EXCL', async () => {
    const root = makeTmpDir('m137-deliv-');
    const outsideDir = path.join(root, 'outside');
    const outsideTarget = path.join(outsideDir, 'target');
    const symParent = path.join(root, 'sym-parent');
    const safeBook = path.join(root, 'book.cbz');
    const safeSyncDir = path.join(root, 'safe-sync');
    fs.mkdirSync(outsideTarget, { recursive: true });
    fs.mkdirSync(safeSyncDir, { recursive: true });
    fs.writeFileSync(safeBook, 'cbz-data', 'utf8');
    fs.symlinkSync(outsideDir, symParent);

    const trashMock = jest.fn(async () => {});
    const adapters = createDeliveryAdapters({ safeTrashFolderOrFile: trashMock });

    await expect(
      adapters.trash_cleanup({ data: { targetDir: path.join(symParent, 'target') } }, {}),
    ).rejects.toThrow(/symlink/i);
    expect(trashMock).not.toHaveBeenCalled();

    await expect(
      adapters.upload_google_drive(
        { data: { uploadMode: 'desktop_sync', syncFolderPath: path.join(symParent, 'new-sync') } },
        { book_file: { path: safeBook } },
      ),
    ).rejects.toThrow(/symlink/i);
    expect(fs.existsSync(path.join(outsideDir, 'new-sync'))).toBe(false);

    const copySpy = jest.spyOn(fs, 'copyFileSync');
    const uploaded = await adapters.upload_google_drive(
      { data: { uploadMode: 'desktop_sync', syncFolderPath: safeSyncDir } },
      { book_file: { path: safeBook } },
    );
    expect(uploaded.signal.status).toBe('uploaded');
    expect(copySpy).toHaveBeenCalledWith(
      safeBook,
      expect.stringMatching(/\.part-/),
      fs.constants.COPYFILE_EXCL,
    );
  });

  test('downloadAdapters reject baseSaveDir inside a symlinked ancestor directory before mkdirSync', async () => {
    const root = makeTmpDir('m137-dl-');
    const outsideDir = path.join(root, 'outside');
    const symParent = path.join(root, 'sym-parent');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.symlinkSync(outsideDir, symParent);

    const adapters = createDownloadAdapters({});
    await expect(
      adapters.downloader(
        { data: { outputBaseDir: path.join(symParent, 'nested-dl'), mangaTitle: 'Test' } },
        { chapter_list: [{ title: 'Ch 1', url: 'https://example.com/1' }] },
      ),
    ).rejects.toThrow(/symlink/i);
    expect(fs.existsSync(path.join(outsideDir, 'nested-dl'))).toBe(false);
  });

  test('exportAdapters reject symlinked ancestor dirs and write temp CBZ stream with wx+0600', async () => {
    const root = makeTmpDir('m137-exp-');
    const realImages = path.join(root, 'imgs');
    const symImages = path.join(root, 'sym-imgs');
    const outsideOut = path.join(root, 'outside-out');
    const symOutParent = path.join(root, 'sym-out');
    const safeOut = path.join(root, 'safe-out');
    fs.mkdirSync(path.join(realImages, 'Ch 1'), { recursive: true });
    fs.mkdirSync(outsideOut, { recursive: true });
    fs.mkdirSync(safeOut, { recursive: true });
    fs.writeFileSync(path.join(realImages, 'Ch 1', '001.png'), PNG_1X1);
    fs.symlinkSync(realImages, symImages);
    fs.symlinkSync(outsideOut, symOutParent);

    const adapters = createExportAdapters({ ipc_context: {}, safeTrashFolderOrFile: jest.fn() });

    await expect(
      adapters.export_cbz({ data: { outputDir: safeOut } }, { images_dir: path.join(symImages, 'Ch 1') }),
    ).rejects.toThrow(/symlink/i);

    await expect(
      adapters.export_cbz({ data: { outputDir: path.join(symOutParent, 'nested') } }, { images_dir: realImages }),
    ).rejects.toThrow(/symlink/i);
    expect(fs.existsSync(path.join(outsideOut, 'nested'))).toBe(false);

    const streamSpy = jest.spyOn(fs, 'createWriteStream');
    const res = await adapters.export_cbz(
      { data: { outputDir: safeOut } },
      { images_dir: realImages, mangaTitle: 'MyComic' },
    );
    expect(res.signal.status).toBe('success');
    expect(streamSpy).toHaveBeenCalledWith(
      expect.stringMatching(/\.part-/),
      expect.objectContaining({ flags: 'wx', mode: 0o600 }),
    );
  });

  test('imageAdapters reject imagesDir and outputDir accessed through symlinked ancestor directories', async () => {
    const root = makeTmpDir('m137-img-');
    const realImages = path.join(root, 'imgs');
    const symImages = path.join(root, 'sym-imgs');
    const outsideOut = path.join(root, 'outside-out');
    const symOutParent = path.join(root, 'sym-out');
    fs.mkdirSync(path.join(realImages, 'ch1'), { recursive: true });
    fs.mkdirSync(outsideOut, { recursive: true });
    fs.writeFileSync(path.join(realImages, 'ch1', '001.png'), PNG_1X1);
    fs.symlinkSync(realImages, symImages);
    fs.symlinkSync(outsideOut, symOutParent);

    const adapters = createImageAdapters({ ipc_context: {} });
    await expect(
      adapters.image_compress({ data: {} }, { images_dir: path.join(symImages, 'ch1') }),
    ).rejects.toThrow(/symlink/i);

    await expect(
      adapters.image_upscale(
        { data: { inPlace: false, outputDir: path.join(symOutParent, 'upscaled') } },
        { images_dir: realImages },
      ),
    ).rejects.toThrow(/symlink/i);
  });
});
