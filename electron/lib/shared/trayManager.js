'use strict';

const MAX_TOOLTIP_LENGTH = 120;

/**
 * Manages the optional Electron System Tray icon, context menu, and close-to-tray behavior.
 * Dependencies are injected so the lifecycle can be unit-tested without live Electron windows.
 */
function createTrayManager(deps = {}) {
  const {
    Tray,
    Menu,
    nativeImage,
    getMainWindow,
    getBrandingConfig,
    resolveNativeIcon,
    onQuit,
    platform = process.platform,
  } = deps && typeof deps === 'object' ? deps : {};
  let tray = null;
  let enabled = false;
  let quitting = false;

  function resolveTrayImage() {
    let icon = null;
    try {
      const branding = typeof getBrandingConfig === 'function' ? getBrandingConfig() : null;
      icon = typeof resolveNativeIcon === 'function' ? resolveNativeIcon(branding) : null;
    } catch {
      icon = null;
    }
    if (!icon || (typeof icon.isEmpty === 'function' && icon.isEmpty())) {
      return typeof nativeImage?.createEmpty === 'function' ? nativeImage.createEmpty() : null;
    }
    if (typeof icon.resize === 'function') {
      const size = platform === 'darwin' ? 18 : 24;
      try {
        return icon.resize({ width: size, height: size });
      } catch {
        return icon;
      }
    }
    return icon;
  }

  function resolveTooltip() {
    try {
      const branding = typeof getBrandingConfig === 'function' ? getBrandingConfig() : null;
      const name = String(branding?.appName || '')
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, MAX_TOOLTIP_LENGTH);
      if (name) return name;
    } catch {
      /* ignore */
    }
    return 'Manga Crawler';
  }

  function showMainWindow() {
    const win = typeof getMainWindow === 'function' ? getMainWindow() : null;
    if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return;
    try {
      if (typeof win.isVisible === 'function' && !win.isVisible()) {
        win.show?.();
      }
      if (typeof win.isMinimized === 'function' && win.isMinimized()) {
        win.restore?.();
      }
      win.focus?.();
    } catch {
      /* ignore window errors */
    }
  }

  function toggleWindowVisibility() {
    const win = typeof getMainWindow === 'function' ? getMainWindow() : null;
    if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return;
    try {
      if (typeof win.isVisible === 'function' && win.isVisible() && !win.isMinimized?.()) {
        win.hide?.();
      } else {
        showMainWindow();
      }
    } catch {
      /* ignore window errors */
    }
  }

  function buildContextMenu() {
    if (!Menu || typeof Menu.buildFromTemplate !== 'function') return null;
    return Menu.buildFromTemplate([
      {
        id: 'show',
        label: 'Show Window',
        click: () => showMainWindow(),
      },
      { type: 'separator' },
      {
        id: 'quit',
        label: 'Quit',
        click: () => {
          quitting = true;
          if (typeof onQuit === 'function') {
            onQuit();
          }
        },
      },
    ]);
  }

  function destroyTray() {
    if (!tray) return;
    try {
      if (typeof tray.isDestroyed !== 'function' || !tray.isDestroyed()) {
        tray.destroy?.();
      }
    } catch {
      /* ignore */
    }
    tray = null;
  }

  function syncTray(shouldEnable) {
    enabled = Boolean(shouldEnable);
    if (!enabled) {
      destroyTray();
      return false;
    }
    if (typeof Tray !== 'function') return false;
    if (tray && (typeof tray.isDestroyed !== 'function' || !tray.isDestroyed())) {
      refreshBranding();
      return true;
    }

    try {
      const img = resolveTrayImage();
      tray = new Tray(img);
      tray.setToolTip?.(resolveTooltip());
      const menu = buildContextMenu();
      if (menu) tray.setContextMenu?.(menu);
      tray.on?.('click', () => showMainWindow());
      tray.on?.('double-click', () => showMainWindow());
      return true;
    } catch {
      destroyTray();
      return false;
    }
  }

  function refreshBranding() {
    if (!tray || (typeof tray.isDestroyed === 'function' && tray.isDestroyed())) return;
    try {
      tray.setToolTip?.(resolveTooltip());
      const img = resolveTrayImage();
      if (img) tray.setImage?.(img);
    } catch {
      /* ignore */
    }
  }

  function markQuitting() {
    quitting = true;
  }

  function handleWindowClose(event) {
    if (!enabled || quitting) return false;
    const win = typeof getMainWindow === 'function' ? getMainWindow() : null;
    if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return false;
    try {
      event?.preventDefault?.();
      win.hide?.();
      return true;
    } catch {
      return false;
    }
  }

  return {
    syncTray,
    destroyTray,
    refreshBranding,
    markQuitting,
    handleWindowClose,
    showMainWindow,
    toggleWindowVisibility,
    isEnabled: () => enabled,
    isQuitting: () => quitting,
  };
}

module.exports = { createTrayManager, MAX_TOOLTIP_LENGTH };
