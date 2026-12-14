'use strict';

const engineConfigs = require('../../upscale/engineConfigs');
const { createTrayManager, MAX_TOOLTIP_LENGTH } = require('../../shared/trayManager');
const comixDescramble = require('../../download/connector/comixDescramble');
const TranslatePipeline = require('../../translate/TranslatePipeline');
const chapterFrontier = require('../../library/chapterFrontier');

describe('Mission 70: engineConfigs hardening', () => {
  test('blocks prototype lookups, handles null, freezes entries, and returns defensive array copy', () => {
    expect(engineConfigs.getEngineConfig('constructor')).toBeNull();
    expect(engineConfigs.getEngineConfig('toString')).toBeNull();
    expect(engineConfigs.getEngineConfig('__proto__')).toBeNull();
    expect(engineConfigs.getEngineConfig(null)).toBeNull();

    expect(engineConfigs.getModelsByEngine(null)).toEqual([]);
    expect(engineConfigs.getModelConfig('__proto__')).toBeNull();
    expect(engineConfigs.getModelConfig(null)).toBeNull();

    const copy = engineConfigs.getAllModels();
    const initialLen = copy.length;
    copy.push({ id: 'injected' });
    expect(engineConfigs.getAllModels()).toHaveLength(initialLen);
    expect(Object.isFrozen(engineConfigs.ENGINES.waifu2x)).toBe(true);
    expect(Object.isFrozen(engineConfigs.MODELS[0])).toBe(true);
  });
});

describe('Mission 70: trayManager hardening', () => {
  test('exports MAX_TOOLTIP_LENGTH, tolerates null deps, sanitizes tooltip, and cleans up Tray if menu setup throws', () => {
    expect(MAX_TOOLTIP_LENGTH).toBe(120);
    expect(() => createTrayManager(null)).not.toThrow();

    const created = [];
    class FakeTray {
      constructor() {
        this.tooltip = '';
        this.destroyed = false;
        created.push(this);
      }
      setToolTip(t) {
        this.tooltip = t;
      }
      isDestroyed() {
        return this.destroyed;
      }
      destroy() {
        this.destroyed = true;
      }
    }

    const mgrTooltip = createTrayManager({
      Tray: FakeTray,
      getBrandingConfig: () => ({ appName: `App\r\nName_${'X'.repeat(200)}` }),
      resolveNativeIcon: () => null,
    });
    expect(mgrTooltip.syncTray(true)).toBe(true);
    expect(created[0].tooltip).not.toMatch(/[\r\n]/);
    expect(created[0].tooltip.length).toBeLessThanOrEqual(MAX_TOOLTIP_LENGTH);

    const mgrThrowMenu = createTrayManager({
      Tray: FakeTray,
      Menu: {
        buildFromTemplate: () => {
          throw new Error('menu fail');
        },
      },
      getMainWindow: () => ({
        isDestroyed: () => false,
        isVisible: () => {
          throw new Error('win fail');
        },
      }),
    });
    expect(mgrThrowMenu.syncTray(true)).toBe(false);
    expect(created[1].destroyed).toBe(true);
    expect(() => mgrThrowMenu.toggleWindowVisibility()).not.toThrow();
  });
});

describe('Mission 70: comixDescramble hardening', () => {
  test('exports security limits, clamps grid dimensions, guards WASM tile bounds, and validates buffers', async () => {
    expect(comixDescramble.MAX_GRID_DIM).toBe(32);
    expect(comixDescramble.MAX_TILE_COUNT).toBe(1024);
    expect(comixDescramble.MAX_IMAGE_BYTES).toBe(50 * 1024 * 1024);
    expect(comixDescramble.MAX_IMAGE_PIXELS).toBe(67_108_864);

    expect(comixDescramble.parseComixScrambleGrid('10000x10000')).toEqual({ cols: 32, rows: 32 });
    expect(comixDescramble.parseComixScrambleGrid('-5x-5')).toEqual({ cols: 5, rows: 5 });

    expect(() => comixDescramble.buildComixTileOrder(123, 0, 1)).toThrow(RangeError);
    expect(() => comixDescramble.buildComixTileOrder(123, 99999, 1)).toThrow(RangeError);

    expect(comixDescramble.resolveComixScrambleSeed('toString', '42')).toBe(42);

    await expect(comixDescramble.descrambleComixImageBuffer(null, null)).rejects.toThrow(/buffer/i);
    const noopOut = await comixDescramble.descrambleComixImageBuffer(Buffer.from('abc'), null);
    expect(noopOut.equals(Buffer.from('abc'))).toBe(true);
  });
});

describe('Mission 70: TranslatePipeline hardening', () => {
  test('handles null settings across internal step getters and disposes all steps safely even on failure', async () => {
    const pipeline = new TranslatePipeline();
    await expect(pipeline._getDetectionStep(null)).rejects.toThrow(/Unknown model/i);
    await expect(pipeline._getOCRStep(null)).resolves.toBeTruthy();
    await expect(pipeline._getInpaintingStep(null)).rejects.toThrow(/Unknown model/i);
    expect(() => pipeline._getTranslationStep(null)).toThrow(/Unknown provider/i);

    const d1 = jest.fn().mockRejectedValue(new Error('step1 fail'));
    const d2 = jest.fn().mockResolvedValue(undefined);
    pipeline._steps = { s1: { dispose: d1 }, s2: { dispose: d2 } };
    await expect(pipeline.dispose()).resolves.toBeUndefined();
    expect(d1).toHaveBeenCalledTimes(1);
    expect(d2).toHaveBeenCalledTimes(1);
    expect(pipeline._steps).toEqual({});
  });
});

describe('Mission 70: chapterFrontier hardening', () => {
  test('exports MAX_FRONTIER_CHAPTERS and handles NaN/non-finite frontiers and malformed chapter items cleanly', () => {
    expect(chapterFrontier.MAX_FRONTIER_CHAPTERS).toBe(50_000);

    const chapters = [{ title: 'Chapter 1' }, null, { title: 'Chapter 2' }];
    expect(chapterFrontier.countChaptersNewerThan(NaN, chapters)).toBe(2);
    expect(chapterFrontier.chaptersNewerThan(Infinity, chapters)).toHaveLength(2);
    expect(chapterFrontier.remoteChaptersAfterLatestLocalDownload([null, ''], chapters)).toHaveLength(3);
    expect(chapterFrontier.pendingNewChapterCount([null], chapters)).toBe(3);
  });
});
