/**
 * Browser renderer using Electron's BrowserWindow
 * Dùng để render JavaScript-heavy pages
 */
const { BrowserWindow } = require('electron');

function assertHttpUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  return parsed;
}

/**
 * Render a page and extract data using JavaScript
 * @param {string} url - URL to render
 * @param {function} extractFn - Function to run in page context, returns data
 * @param {object} options - Options { timeout, waitAfterLoad }
 * @returns {Promise<any>} Extracted data
 */
async function renderAndExtract(url, extractFn, options = {}) {
  let win = null;
  let timeoutId = null;
  let waitTimer = null;
  let settled = false;

  try {
    assertHttpUrl(url);
    if (typeof extractFn !== 'function') {
      throw new TypeError('extractFn must be a function');
    }

    const opts = options && typeof options === 'object' ? options : {};
    const rawTimeout = Number(opts.timeout);
    const timeout = Number.isFinite(rawTimeout) ? Math.min(120_000, Math.max(1000, rawTimeout)) : 45000;
    const rawWait = opts.waitAfterLoad === undefined || opts.waitAfterLoad === null ? 3000 : Number(opts.waitAfterLoad);
    const waitAfterLoad = Number.isFinite(rawWait) ? Math.min(30_000, Math.max(0, rawWait)) : 3000;

    // Create hidden browser window
    win = new BrowserWindow({
      show: false,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        javascript: true,
      },
    });

    win.webContents?.setWindowOpenHandler?.(() => ({ action: 'deny' }));

    // Set user agent
    win.webContents.setUserAgent(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    );

    // Create timeout promise
    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        settled = true;
        reject(new Error(`Timeout after ${timeout}ms`));
      }, timeout);
      timeoutId.unref?.();
    });

    // Load page and wait for it to finish
    const loadPromise = new Promise((resolve, reject) => {
      // Handle load success
      win.webContents.on('did-finish-load', () => {
        waitTimer = setTimeout(async () => {
          if (settled || !win || win.isDestroyed()) return;
          try {
            // Execute extraction function in page context
            const result = await win.webContents.executeJavaScript(`(${extractFn.toString()})()`);
            settled = true;
            resolve(result);
          } catch (error) {
            settled = true;
            reject(error);
          }
        }, waitAfterLoad);
        waitTimer.unref?.();
      });

      // Handle load failure
      win.webContents.on('did-fail-load', (event, errorCode, errorDescription) => {
        settled = true;
        reject(new Error(`Failed to load: ${errorDescription}`));
      });

      // Start loading
      win.loadURL(url).catch((err) => {
        settled = true;
        reject(err);
      });
    });

    // Race between load and timeout
    const data = await Promise.race([loadPromise, timeoutPromise]);

    return { ok: true, data };
  } catch (error) {
    console.error('[BrowserRenderer] Error rendering page:', error);
    return { ok: false, error: error.message };
  } finally {
    settled = true;
    if (timeoutId) clearTimeout(timeoutId);
    if (waitTimer) clearTimeout(waitTimer);
    if (win && !win.isDestroyed()) {
      try {
        if (typeof win.destroy === 'function') win.destroy();
        else if (typeof win.close === 'function') win.close();
      } catch {
        /* ignore */
      }
    }
  }
}

module.exports = {
  renderAndExtract,
};
