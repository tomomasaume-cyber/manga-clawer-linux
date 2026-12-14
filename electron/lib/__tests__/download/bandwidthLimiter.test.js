'use strict';

const {
  BandwidthLimiter,
  clampLimitKBps,
  MAX_LIMIT_KBPS,
} = require('../../download/bandwidthLimiter');

describe('BandwidthLimiter', () => {
  test('clampLimitKBps normalizes 0, negatives, NaN, and upper bound cleanly', () => {
    expect(clampLimitKBps(0)).toBe(0);
    expect(clampLimitKBps(-100)).toBe(0);
    expect(clampLimitKBps('')).toBe(0);
    expect(clampLimitKBps(null)).toBe(0);
    expect(clampLimitKBps(undefined)).toBe(0);
    expect(clampLimitKBps('abc')).toBe(0);
    expect(clampLimitKBps(512.7)).toBe(513);
    expect(clampLimitKBps(999999)).toBe(MAX_LIMIT_KBPS);
  });

  test('unlimited mode (0 KB/s) never sleeps and tracks 4s sliding-window throughput', async () => {
    let nowMs = 10000;
    const sleepCalls = [];
    const limiter = new BandwidthLimiter({
      limitKBps: 0,
      windowMs: 4000,
      now: () => nowMs,
      sleep: async (ms) => {
        sleepCalls.push(ms);
        nowMs += ms;
      },
    });

    await limiter.consume(100_000);
    nowMs += 1000;
    await limiter.consume(200_000);

    expect(sleepCalls).toEqual([]);
    // Over 1s elapsed between samples + small floor window -> fast positive speed
    expect(limiter.getSpeedBytesPerSec()).toBeGreaterThan(100_000);

    // Advance beyond windowMs -> stale samples expire -> speed drops to 0
    nowMs += 5000;
    expect(limiter.getSpeedBytesPerSec()).toBe(0);

    limiter.resetStats();
    expect(limiter.getSpeedBytesPerSec()).toBe(0);
  });

  test('throttled mode uses token bucket burst and sleeps exact refill wait time', async () => {
    let nowMs = 50000;
    const sleepCalls = [];
    // 100 KB/s = 102400 bytes/sec (capacity = max(102400, 65536) = 102400 bytes)
    const limiter = new BandwidthLimiter({
      limitKBps: 100,
      now: () => nowMs,
      sleep: async (ms) => {
        sleepCalls.push(ms);
        nowMs += ms;
      },
    });

    // Initial burst within 102400 capacity -> no sleep
    await limiter.consume(102_400);
    expect(sleepCalls).toEqual([]);

    // Next 51200 bytes -> deficit of 51200 bytes at 102400 B/s -> sleeps 500ms
    await limiter.consume(51_200);
    expect(sleepCalls).toEqual([500]);

    // Live rate change to unlimited clears wait on subsequent calls
    limiter.setLimitKBps(0);
    await limiter.consume(200_000);
    expect(sleepCalls).toEqual([500]);
  });

  test('aborted AbortSignal rejects immediately without leaking timers', async () => {
    const controller = new AbortController();
    controller.abort();

    const limiter = new BandwidthLimiter({ limitKBps: 10 });
    await expect(limiter.consume(200_000, controller.signal)).rejects.toThrow(/abort/i);
  });
});
