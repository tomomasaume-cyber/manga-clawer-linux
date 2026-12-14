const MAX_LIMIT_KBPS = 102400; // 100 MB/s
const MIN_WINDOW_MS = 500;
const MAX_WINDOW_MS = 60000;
const DEFAULT_WINDOW_MS = 4000;
const MAX_SAMPLES = 4096;
const MAX_WAIT_MS = 60000;
const MAX_TIMEOUT_MS = 2147483647;

function clampLimitKBps(val) {
  if (val === '' || val === null || val === undefined) return 0;
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(MAX_LIMIT_KBPS, Math.max(1, Math.round(n)));
}

function clampWindowMs(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_WINDOW_MS;
  return Math.max(MIN_WINDOW_MS, Math.min(MAX_WINDOW_MS, Math.round(n)));
}

function defaultSleep(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(new Error('Aborted'));
  }
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  const delay = Math.min(Math.ceil(ms), MAX_TIMEOUT_MS);
  return new Promise((resolve, reject) => {
    let timer = null;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    timer = setTimeout(() => {
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, delay);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

class BandwidthLimiter {
  constructor(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    this.windowMs = clampWindowMs(opts.windowMs);
    this.now = typeof opts.now === 'function' ? opts.now : () => Date.now();
    this.sleep = typeof opts.sleep === 'function' ? opts.sleep : defaultSleep;
    this.limitKBps = clampLimitKBps(opts.limitKBps);
    this.samples = [];
    const bytesPerSec = this._limitBytesPerSec();
    this.tokens = bytesPerSec > 0 ? Math.max(bytesPerSec, 65536) : 0;
    this.lastRefillAt = this._safeNow();
  }

  _safeNow() {
    const val = Number(this.now());
    return Number.isFinite(val) ? val : Date.now();
  }

  _limitBytesPerSec() {
    return this.limitKBps > 0 ? this.limitKBps * 1024 : 0;
  }

  getLimitKBps() {
    return this.limitKBps;
  }

  setLimitKBps(nextKBps) {
    const normalized = clampLimitKBps(nextKBps);
    this.limitKBps = normalized;
    const bytesPerSec = this._limitBytesPerSec();
    if (bytesPerSec > 0) {
      const cap = Math.max(bytesPerSec, 65536);
      this.tokens = Math.min(cap, Math.max(0, this.tokens || cap));
    } else {
      this.tokens = 0;
    }
    this.lastRefillAt = this._safeNow();
    return this.limitKBps;
  }

  _pruneSamples(nowMs) {
    const cutoff = nowMs - this.windowMs;
    let firstValid = 0;
    while (firstValid < this.samples.length && this.samples[firstValid].ts < cutoff) {
      firstValid += 1;
    }
    if (firstValid > 0) {
      this.samples.splice(0, firstValid);
    }
    if (this.samples.length > MAX_SAMPLES) {
      this.samples.splice(0, this.samples.length - MAX_SAMPLES);
    }
  }

  _recordSample(bytes, nowMs) {
    if (bytes > 0) {
      this.samples.push({ ts: nowMs, bytes });
    }
    this._pruneSamples(nowMs);
  }

  getSpeedBytesPerSec() {
    const nowMs = this._safeNow();
    this._pruneSamples(nowMs);
    if (this.samples.length === 0) return 0;

    let totalBytes = 0;
    for (const s of this.samples) {
      totalBytes += s.bytes;
    }
    const spanMs = Math.max(1000, nowMs - this.samples[0].ts);
    return Math.round((totalBytes / spanMs) * 1000);
  }

  resetStats() {
    this.samples = [];
  }

  async consume(bytes, signal) {
    if (signal?.aborted) {
      throw new Error('Aborted');
    }

    const byteCount = Number(bytes);
    if (!Number.isFinite(byteCount) || byteCount <= 0) return;

    const nowMs = this._safeNow();
    this._recordSample(byteCount, nowMs);

    const bytesPerSec = this._limitBytesPerSec();
    if (bytesPerSec <= 0) return;

    const capacity = Math.max(bytesPerSec, 65536);
    const elapsedSec = Math.max(0, (nowMs - this.lastRefillAt) / 1000);
    this.tokens = Math.min(capacity, this.tokens + elapsedSec * bytesPerSec);
    this.lastRefillAt = nowMs;

    const minTokensFloor = -bytesPerSec * (MAX_WAIT_MS / 1000);
    this.tokens = Math.max(minTokensFloor, this.tokens - byteCount);
    if (this.tokens < 0) {
      const waitMs = Math.min(MAX_WAIT_MS, Math.ceil((-this.tokens / bytesPerSec) * 1000));
      if (waitMs > 0) {
        await this.sleep(waitMs, signal);
        this.lastRefillAt = this._safeNow();
      }
    }
  }
}

const globalBandwidthLimiter = new BandwidthLimiter();

module.exports = {
  BandwidthLimiter,
  clampLimitKBps,
  globalBandwidthLimiter,
  MAX_LIMIT_KBPS,
  MAX_SAMPLES,
  MAX_WAIT_MS,
};
