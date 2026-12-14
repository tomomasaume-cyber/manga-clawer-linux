'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');

const {
  STORE_KEY_FILES,
  createPersistentStore,
  MAX_STORE_BYTES,
} = require('../../shared/persistentStore');
const {
  scanPipelineImages,
  MAX_SCAN_IMAGES,
  MAX_SCAN_DEPTH,
  MAX_CONCURRENCY,
} = require('../../export/image/pipeline/scanImages');
const { hashParts, createStepCache } = require('../../export/image/pipeline/stepCache');
const {
  DEFAULT_WINDOW_BOUNDS,
  clampWindowBounds,
  sanitizeWindowBoundsForSave,
} = require('../../shared/windowState');
const {
  BandwidthLimiter,
  MAX_SAMPLES,
  MAX_WAIT_MS,
} = require('../../download/bandwidthLimiter');

async function createTinyPng(filePath) {
  await sharp({
    create: {
      width: 24,
      height: 32,
      channels: 3,
      background: { r: 220, g: 220, b: 220 },
    },
  })
    .png()
    .toFile(filePath);
}

describe('Mission 53 Hardening Suite', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mission53-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  describe('persistentStore hardening', () => {
    test('exports MAX_STORE_BYTES and handles throwing/whitespace resolveDir safely', () => {
      expect(typeof MAX_STORE_BYTES).toBe('number');
      expect(MAX_STORE_BYTES).toBeGreaterThan(0);

      const throwingStore = createPersistentStore(() => {
        throw new Error('dir failure');
      });
      expect(throwingStore.get('mangaFavorites')).toBeNull();
      expect(throwingStore.set('mangaFavorites', '[]').ok).toBe(false);
      expect(throwingStore.remove('mangaFavorites').ok).toBe(false);

      const wsStore = createPersistentStore(() => '   ');
      expect(wsStore.get('mangaFavorites')).toBeNull();
      expect(wsStore.set('mangaFavorites', '[]').ok).toBe(false);
      expect(wsStore.remove('mangaFavorites').ok).toBe(false);
    });

    test('get rejects symlinked or oversized store files without reading or quarantining symlinks', () => {
      const storeDir = path.join(tmpRoot, 'store');
      fs.mkdirSync(storeDir, { recursive: true });
      const outsideTarget = path.join(tmpRoot, 'outside.json');
      fs.writeFileSync(outsideTarget, '{"secret":true}', 'utf8');

      const symlinkPath = path.join(storeDir, STORE_KEY_FILES.mangaFavorites);
      fs.symlinkSync(outsideTarget, symlinkPath);

      const store = createPersistentStore(() => storeDir);
      expect(store.get('mangaFavorites')).toBeNull();
      expect(fs.lstatSync(symlinkPath).isSymbolicLink()).toBe(true);
      expect(fs.existsSync(outsideTarget)).toBe(true);

      // Oversized file via lstatSync mock
      const realKey = 'mangaDownloadHistory';
      const realPath = path.join(storeDir, STORE_KEY_FILES[realKey]);
      fs.writeFileSync(realPath, '[]', 'utf8');

      const origLstat = fs.lstatSync;
      jest.spyOn(fs, 'lstatSync').mockImplementation((p, ...args) => {
        if (p === realPath) {
          return {
            isSymbolicLink: () => false,
            isFile: () => true,
            isDirectory: () => false,
            size: MAX_STORE_BYTES + 1,
          };
        }
        return origLstat.call(fs, p, ...args);
      });
      expect(store.get(realKey)).toBeNull();
    });

    test('set refuses oversized values and refuses to overwrite symlink; remove refuses directory', () => {
      const storeDir = path.join(tmpRoot, 'store2');
      fs.mkdirSync(storeDir, { recursive: true });
      const store = createPersistentStore(() => storeDir);

      const huge = 'x'.repeat(MAX_STORE_BYTES + 10);
      expect(store.set('mangaFavorites', huge).ok).toBe(false);

      const outsideTarget = path.join(tmpRoot, 'untouched.json');
      fs.writeFileSync(outsideTarget, 'ORIGINAL', 'utf8');
      const symlinkPath = path.join(storeDir, STORE_KEY_FILES.mangaFavorites);
      fs.symlinkSync(outsideTarget, symlinkPath);

      const setRes = store.set('mangaFavorites', '["new"]');
      expect(setRes.ok).toBe(false);
      expect(fs.readFileSync(outsideTarget, 'utf8')).toBe('ORIGINAL');

      const dirAsKeyPath = path.join(storeDir, STORE_KEY_FILES.mangaDownloadHistory);
      fs.mkdirSync(dirAsKeyPath, { recursive: true });
      const removeRes = store.remove('mangaDownloadHistory');
      expect(removeRes.ok).toBe(false);
      expect(fs.existsSync(dirAsKeyPath)).toBe(true);
    });
  });

  describe('scanPipelineImages hardening', () => {
    test('exports scan constants and handles null options & invalid concurrency', async () => {
      expect(typeof MAX_SCAN_IMAGES).toBe('number');
      expect(typeof MAX_SCAN_DEPTH).toBe('number');
      expect(typeof MAX_CONCURRENCY).toBe('number');

      const nullRes = await scanPipelineImages(null);
      expect(nullRes).toEqual({ ok: true, images: [] });

      const imgDir = path.join(tmpRoot, 'imgs');
      fs.mkdirSync(imgDir, { recursive: true });
      await createTinyPng(path.join(imgDir, '01.png'));

      for (const badConc of [NaN, 0, -5]) {
        const res = await scanPipelineImages({ sourceDir: imgDir, concurrency: badConc });
        expect(res.ok).toBe(true);
        expect(res.images).toHaveLength(1);
        expect(res.images[0].width).toBe(24);
      }
    });

    test('rejects symlinked sourceDir, ignores symlinks inside sourceDir, and rejects symlinked sourceFiles', async () => {
      const realDir = path.join(tmpRoot, 'real-dir');
      const outsideDir = path.join(tmpRoot, 'outside-dir');
      fs.mkdirSync(realDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      const realImg = path.join(realDir, 'real.png');
      const outsideImg = path.join(outsideDir, 'outside.png');
      await createTinyPng(realImg);
      await createTinyPng(outsideImg);

      // Symlinked file & subdir inside realDir
      fs.symlinkSync(outsideImg, path.join(realDir, 'sym-img.png'));
      fs.symlinkSync(outsideDir, path.join(realDir, 'sym-sub'));

      // Symlinked sourceDir
      const symSourceDir = path.join(tmpRoot, 'sym-source');
      fs.symlinkSync(realDir, symSourceDir);

      expect(await scanPipelineImages({ sourceDir: symSourceDir })).toEqual({ ok: true, images: [] });

      const insideRes = await scanPipelineImages({ sourceDir: realDir, includeSubfolders: true });
      expect(insideRes.ok).toBe(true);
      expect(insideRes.images.map((i) => i.relativePath)).toEqual(['real.png']);

      // Symlink in sourceFiles must fail lstat check rather than decoding
      const symFileRes = await scanPipelineImages({
        sourceFiles: [path.join(realDir, 'sym-img.png')],
      });
      expect(symFileRes.ok).toBe(true);
      expect(symFileRes.images).toHaveLength(1);
      expect(symFileRes.images[0].width).toBe(0);
      expect(symFileRes.images[0].error).toBeTruthy();
    });
  });

  describe('stepCache hardening', () => {
    test('handles null args, avoids hashParts delimiter collisions, and keeps byte count consistent', () => {
      expect(() => createStepCache(null)).not.toThrow();
      expect(() => hashParts(null)).not.toThrow();
      expect(() => hashParts('single')).not.toThrow();
      expect(hashParts(['a\u0001b', 'c'])).not.toBe(hashParts(['a', 'b\u0001c']));

      const cache = createStepCache({ maxEntries: 5, maxBytes: 100 });
      const entry = { frames: [{ data: Buffer.alloc(40) }] };
      cache.set('k1', entry);
      expect(cache.bytes).toBe(40);

      // Mutate externally after set()
      entry.frames.length = 0;
      const oversize = { frames: [{ data: Buffer.alloc(101) }] };
      cache.set('too-big', oversize);
      expect(cache.size).toBe(1);
      expect(cache.bytes).toBe(40);

      // Replacing/evicting uses recorded entryBytes so bytes returns cleanly to 0 without going negative
      cache.set('k1', { frames: [{ data: Buffer.alloc(10) }] });
      expect(cache.bytes).toBe(10);

      const zeroCache = createStepCache({ maxEntries: 0, maxBytes: 100 });
      zeroCache.set('x', { frames: [{ data: Buffer.alloc(5) }] });
      expect(zeroCache.size).toBe(0);
      expect(zeroCache.bytes).toBe(0);
    });
  });

  describe('windowState hardening', () => {
    test('freezes DEFAULT_WINDOW_BOUNDS and guards invalid defaults, displays, and extreme bounds', () => {
      expect(Object.isFrozen(DEFAULT_WINDOW_BOUNDS)).toBe(true);

      const fallbackRes = clampWindowBounds(
        { width: 900, height: 700, x: 100, y: 100 },
        [{ workArea: { x: NaN, y: 0, width: 1920, height: 1080 } }, { workArea: { x: 0, y: 0, width: 1920, height: 1080 } }],
        null
      );
      expect(fallbackRes.width).toBe(DEFAULT_WINDOW_BOUNDS.minWidth);
      expect(fallbackRes.height).toBe(700);
      expect(fallbackRes.x).toBe(100);

      const badDefaultsRes = clampWindowBounds(
        null,
        [],
        { minWidth: -10, minHeight: NaN, width: NaN, height: 0 }
      );
      expect(badDefaultsRes.width).toBe(DEFAULT_WINDOW_BOUNDS.width);
      expect(badDefaultsRes.height).toBe(DEFAULT_WINDOW_BOUNDS.height);

      expect(sanitizeWindowBoundsForSave({ width: 1e9, height: 800, x: 0, y: 0 })).toBeNull();
      expect(sanitizeWindowBoundsForSave({ width: 1280, height: 800, x: 1e9, y: 0 })).toBeNull();
    });
  });

  describe('BandwidthLimiter hardening', () => {
    test('exports MAX_SAMPLES/MAX_WAIT_MS, tolerates null opts, bounds samples, and clamps huge waits', async () => {
      expect(typeof MAX_SAMPLES).toBe('number');
      expect(typeof MAX_WAIT_MS).toBe('number');

      expect(() => new BandwidthLimiter(null)).not.toThrow();

      let nowMs = 10000;
      const sleepWaits = [];
      const limiter = new BandwidthLimiter({
        limitKBps: 1,
        windowMs: NaN,
        now: () => nowMs,
        sleep: async (ms) => {
          sleepWaits.push(ms);
          nowMs += ms;
        },
      });

      for (let i = 0; i < MAX_SAMPLES + 500; i += 1) {
        limiter._recordSample(10, nowMs);
      }
      expect(limiter.samples.length).toBeLessThanOrEqual(MAX_SAMPLES);

      await limiter.consume(1e12);
      expect(sleepWaits.length).toBe(1);
      expect(sleepWaits[0]).toBeLessThanOrEqual(MAX_WAIT_MS);
    });
  });
});
