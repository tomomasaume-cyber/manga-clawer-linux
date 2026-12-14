'use strict';

jest.mock('../../export/kindle/SendToKindleService', () => ({
  createSendToKindleService: jest.fn(() => ({
    isLoggedIn: jest.fn(async () => true),
    sendFile: jest.fn(async () => ({ ok: true })),
  })),
}));

jest.mock('electron', () => ({
  Notification: class MockNotification {
    static isSupported() {
      return false;
    }
    constructor() {}
    show() {}
  },
}));

const fs = require('fs');
const os = require('os');
const path = require('path');

const { createImageAdapters } = require('../../workflow/adapters/imageAdapters');
const { createDeliveryAdapters } = require('../../workflow/adapters/deliveryAdapters');
const { createDownloadAdapters } = require('../../workflow/adapters/downloadAdapters');
const { createTriggerAdapters } = require('../../workflow/adapters/triggerAdapters');
const { WorkflowScheduler } = require('../../workflow/workflowScheduler');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Mission 102: Workflow adapters & scheduler hardening', () => {
  const tempRoots = [];

  afterEach(() => {
    jest.restoreAllMocks();
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop();
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  });

  describe('imageAdapters', () => {
    test('image_compress rejects control characters before trim and symlinked imagesDir', async () => {
      const root = makeTempDir('m102-img-');
      tempRoots.push(root);
      const realDir = path.join(root, 'real');
      const linkDir = path.join(root, 'link');
      fs.mkdirSync(realDir, { recursive: true });
      fs.writeFileSync(path.join(realDir, '001.jpg'), Buffer.from('jpg-data'));
      fs.symlinkSync(realDir, linkDir, 'dir');

      const adapters = createImageAdapters({ ipc_context: {} });

      await expect(
        adapters.image_compress({ data: {} }, { images_dir: ` ${realDir}\n` })
      ).rejects.toThrow();

      await expect(
        adapters.image_compress({ data: {} }, { images_dir: linkDir })
      ).rejects.toThrow();
    });

    test('image_compress and image_upscale reject symlinked outputDir and allow ..-prefixed files inside imagesDir', async () => {
      const root = makeTempDir('m102-img-out-');
      tempRoots.push(root);
      const imagesDir = path.join(root, 'images');
      const outsideDir = path.join(root, 'outside');
      const linkOut = path.join(root, 'out-link');
      fs.mkdirSync(imagesDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.symlinkSync(outsideDir, linkOut, 'dir');

      const dotdotFile = path.join(imagesDir, '..cover.png');
      fs.writeFileSync(dotdotFile, Buffer.from('png-data'));

      const upscaleBatchMock = jest.fn(async ({ images }) => {
        for (const t of images) {
          fs.mkdirSync(path.dirname(t.output), { recursive: true });
          fs.writeFileSync(t.output, Buffer.from('upscaled'));
        }
        return { completed: images.length, failed: 0 };
      });
      class MockUpscaleEngine {
        upscaleBatch(opts) {
          return upscaleBatchMock(opts);
        }
      }

      const adapters = createImageAdapters({
        ipc_context: {
          UpscaleEngine: MockUpscaleEngine,
        },
      });

      await expect(
        adapters.image_compress(
          { data: { inPlace: false, outputDir: linkOut } },
          { images_dir: imagesDir }
        )
      ).rejects.toThrow();

      await expect(
        adapters.image_upscale(
          { data: { inPlace: false, outputDir: linkOut } },
          { images_dir: imagesDir }
        )
      ).rejects.toThrow();

      const outSafe = path.join(root, 'out-safe');
      const compressImageMod = require('../../export/image/compressImage');
      jest.spyOn(compressImageMod, 'scanCompressibleImages').mockResolvedValueOnce({
        ok: true,
        images: [
          {
            absolutePath: dotdotFile,
            relativePath: '..cover.png',
            fileName: '..cover.png',
            ext: '.png',
            originalSize: 8,
          },
        ],
      });
      await adapters.image_upscale(
        { data: { inPlace: false, outputDir: outSafe } },
        { images_dir: imagesDir }
      );
      expect(upscaleBatchMock).toHaveBeenCalledTimes(1);
      expect(
        upscaleBatchMock.mock.calls[0][0].images.map((t) => path.basename(t.output))
      ).toContain('..cover.png');
    });

    test('duplicate_cleaner rejects control chars, symlinked imagesDir, and skips symlinked target files before unlink', async () => {
      const root = makeTempDir('m102-dup-');
      tempRoots.push(root);
      const realDir = path.join(root, 'real');
      const linkDir = path.join(root, 'link');
      const victim = path.join(root, 'victim.jpg');
      fs.mkdirSync(realDir, { recursive: true });
      fs.writeFileSync(victim, Buffer.from('do-not-delete'));
      const symImg = path.join(realDir, '001.jpg');
      const img2 = path.join(realDir, '002.jpg');
      fs.symlinkSync(victim, symImg);
      fs.writeFileSync(img2, Buffer.from('same'));

      const adapters = createImageAdapters({
        ipc_context: {
          scanDuplicateImages: jest.fn(async () => ({
            groups: [
              {
                files: [
                  { path: img2, size: 4, mtimeMs: 1000 },
                  { path: symImg, size: 13, mtimeMs: 2000 },
                ],
              },
            ],
          })),
        },
      });

      await expect(
        adapters.duplicate_cleaner({ data: { folderPath: `${realDir}\r` } }, {})
      ).rejects.toThrow();

      fs.symlinkSync(realDir, linkDir, 'dir');
      await expect(
        adapters.duplicate_cleaner({ data: { folderPath: linkDir } }, {})
      ).rejects.toThrow();

      await adapters.duplicate_cleaner(
        { data: { folderPath: realDir, deleteMode: 'delete' } },
        {}
      );
      expect(fs.existsSync(victim)).toBe(true);
      expect(fs.lstatSync(symImg).isSymbolicLink()).toBe(true);
    });

    test('image_upscale inPlace uses unpredictable crypto random suffix for temp files', () => {
      const srcPath = path.join(__dirname, '../../workflow/adapters/imageAdapters.js');
      const src = fs.readFileSync(srcPath, 'utf8');
      expect(src).toMatch(/require\(['"]crypto['"]\)/);
      expect(src).toMatch(/\.tmp_upscale-\$\{process\.pid\}-\$\{crypto\.randomBytes/);
    });
  });

  describe('deliveryAdapters', () => {
    test('trash_cleanup rejects control characters before trim and symlinked targetDir', async () => {
      const root = makeTempDir('m102-trash-');
      tempRoots.push(root);
      const realDir = path.join(root, 'real');
      const linkDir = path.join(root, 'link');
      fs.mkdirSync(realDir, { recursive: true });
      fs.symlinkSync(realDir, linkDir, 'dir');

      const trashFn = jest.fn(async () => {});
      const adapters = createDeliveryAdapters({
        ipc_context: { safeTrashFolderOrFile: trashFn },
      });

      await expect(
        adapters.trash_cleanup({ data: { targetDir: ` ${realDir}\0` } }, {})
      ).rejects.toThrow();

      await expect(
        adapters.trash_cleanup({ data: { targetDir: linkDir } }, {})
      ).rejects.toThrow();
      expect(trashFn).not.toHaveBeenCalled();
    });

    test('send_to_kindle rejects symlinked book_file before sending or unlinking', async () => {
      const root = makeTempDir('m102-kindle-');
      tempRoots.push(root);
      const secretFile = path.join(root, 'secret.txt');
      const linkBook = path.join(root, 'book.epub');
      fs.writeFileSync(secretFile, 'secret');
      fs.symlinkSync(secretFile, linkBook);

      const sendToKindle = jest.fn(async () => ({ success: true }));
      const adapters = createDeliveryAdapters({
        ipc_context: { sendToKindle },
      });

      await expect(
        adapters.send_to_kindle(
          { data: { deleteAfterSend: true, toEmail: 'u@kindle.com' } },
          { book_file: { path: linkBook } }
        )
      ).rejects.toThrow();
      expect(sendToKindle).not.toHaveBeenCalled();
      expect(fs.existsSync(secretFile)).toBe(true);
    });

    test('upload_google_drive rejects symlinked source, symlinked syncFolderPath, and CRLF in accessToken/targetFolderId', async () => {
      const root = makeTempDir('m102-gdrive-');
      tempRoots.push(root);
      const realBook = path.join(root, 'book.epub');
      const linkBook = path.join(root, 'link-book.epub');
      const realSync = path.join(root, 'sync');
      const linkSync = path.join(root, 'link-sync');
      fs.writeFileSync(realBook, 'epub');
      fs.symlinkSync(realBook, linkBook);
      fs.mkdirSync(realSync, { recursive: true });
      fs.symlinkSync(realSync, linkSync, 'dir');

      const adapters = createDeliveryAdapters({ ipc_context: {} });

      await expect(
        adapters.upload_google_drive(
          { data: { uploadMode: 'desktop_sync', syncFolderPath: realSync } },
          { book_file: { path: linkBook } }
        )
      ).rejects.toThrow();

      await expect(
        adapters.upload_google_drive(
          { data: { uploadMode: 'desktop_sync', syncFolderPath: linkSync } },
          { book_file: { path: realBook } }
        )
      ).rejects.toThrow();

      await expect(
        adapters.upload_google_drive(
          { data: { uploadMode: 'desktop_sync', syncFolderPath: ` ${realSync}\n` } },
          { book_file: { path: realBook } }
        )
      ).rejects.toThrow();

      await expect(
        adapters.upload_google_drive(
          {
            data: {
              uploadMode: 'api_token',
              accessToken: 'token-value\r\nX-Injected: 1',
              targetFolderId: 'folder123',
            },
          },
          { book_file: { path: realBook } }
        )
      ).rejects.toThrow();

      const src = fs.readFileSync(
        path.join(__dirname, '../../workflow/adapters/deliveryAdapters.js'),
        'utf8'
      );
      expect(src).toMatch(/require\(['"]crypto['"]\)/);
      expect(src).toMatch(/crypto\.randomBytes/);
    });
  });

  describe('downloadAdapters', () => {
    test('rejects CRLF/control chars in outputBaseDir and symlinked baseSaveDir', async () => {
      const root = makeTempDir('m102-dl-');
      tempRoots.push(root);
      const realBase = path.join(root, 'real-base');
      const linkBase = path.join(root, 'link-base');
      fs.mkdirSync(realBase, { recursive: true });
      fs.symlinkSync(realBase, linkBase, 'dir');

      const adapters = createDownloadAdapters({ ipc_context: {} });

      await expect(
        adapters.downloader(
          { data: { outputBaseDir: ` ${realBase}\n` } },
          {
            chapter_list: [{ title: 'Ch 1', url: 'https://example.com/ch1' }],
            mangaTitle: 'Test',
          }
        )
      ).rejects.toThrow();

      await expect(
        adapters.downloader(
          { data: { outputBaseDir: linkBase } },
          {
            chapter_list: [{ title: 'Ch 1', url: 'https://example.com/ch1' }],
            mangaTitle: 'Test',
          }
        )
      ).rejects.toThrow();
    });
  });

  describe('triggerAdapters', () => {
    test('manga_crawler, manual_trigger, and folder_trigger reject control chars and symlinked folders', async () => {
      const root = makeTempDir('m102-trig-');
      tempRoots.push(root);
      const realDir = path.join(root, 'real');
      const linkDir = path.join(root, 'link');
      fs.mkdirSync(realDir, { recursive: true });
      fs.symlinkSync(realDir, linkDir, 'dir');

      const adapters = createTriggerAdapters({ ipc_context: {} });

      await expect(
        adapters.manual_trigger({ data: { defaultUrl: 'https://example.com/\n' } }, {})
      ).rejects.toThrow();

      await expect(
        adapters.folder_trigger({ data: { folderPath: `${realDir}\r` } }, {})
      ).rejects.toThrow();

      await expect(
        adapters.folder_trigger({ data: { folderPath: linkDir } }, {})
      ).rejects.toThrow(/thư mục/i);

      await expect(
        adapters.manga_crawler({ data: { defaultUrl: 'https://example.com/\x00' } }, {})
      ).rejects.toThrow();

      await expect(
        adapters.manga_crawler(
          {
            data: {
              defaultUrl: 'https://example.com/manga',
              cachedChapters: [{ title: 'Ch 1', url: 'https://example.com/ch1' }],
              outputBaseDir: linkDir,
            },
          },
          {}
        )
      ).rejects.toThrow();
    });
  });

  describe('workflowScheduler', () => {
    test('rejects symlinked parent directory on load/_persist and uses crypto.randomBytes instead of Math.random', () => {
      const root = makeTempDir('m102-sched-');
      tempRoots.push(root);
      const realDir = path.join(root, 'real');
      const linkDir = path.join(root, 'link');
      const secretTarget = path.join(root, 'secret.json');
      fs.mkdirSync(realDir, { recursive: true });
      fs.writeFileSync(secretTarget, '{"untouched":true}', 'utf8');
      fs.symlinkSync(realDir, linkDir, 'dir');

      const storageViaLinkDir = path.join(linkDir, 'schedules.json');
      const scheduler = new WorkflowScheduler({
        storagePath: storageViaLinkDir,
        runWorkflow: jest.fn(async () => ({ ok: true })),
        logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
      });

      scheduler.upsertSchedule({
        workflowId: 'job-1',
        workflowName: 'Test Job',
        config: { enabled: true, intervalMinutes: 60 },
        graph: { nodes: [], edges: [] },
      });

      expect(fs.existsSync(path.join(realDir, 'schedules.json'))).toBe(false);

      const src = fs.readFileSync(
        path.join(__dirname, '../../workflow/workflowScheduler.js'),
        'utf8'
      );
      expect(src).toMatch(/require\(['"]crypto['"]\)/);
      expect(src).not.toMatch(/Math\.random\s*\(/);
    });
  });
});
