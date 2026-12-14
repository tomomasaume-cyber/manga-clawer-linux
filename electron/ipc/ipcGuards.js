'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/**
 * Safely removes an existing `ipcMain.handle` registration without throwing
 * when running in partial mocks or when no handler was previously registered.
 */
function removeHandlerSafe(ipcMain, channel) {
  if (ipcMain && typeof ipcMain.removeHandler === 'function') {
    try {
      ipcMain.removeHandler(channel);
    } catch {
      /* ignore when no prior handler exists */
    }
  }
}

/**
 * Safely removes existing `ipcMain.on` listeners for a channel.
 */
function removeListenersSafe(ipcMain, channel) {
  if (ipcMain && typeof ipcMain.removeAllListeners === 'function') {
    try {
      ipcMain.removeAllListeners(channel);
    } catch {
      /* ignore */
    }
  }
}

/**
 * Resolves the active BrowserWindow only when it exists and has not been destroyed.
 */
function resolveLiveWindow(getMainWindow) {
  if (typeof getMainWindow !== 'function') return null;
  let win = null;
  try {
    win = getMainWindow();
  } catch {
    return null;
  }
  if (!win) return null;
  if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return null;
  return win;
}

/**
 * Checks whether a WebContents-like object exists and has not been destroyed.
 * Supports minimal test mocks that omit `.isDestroyed()`.
 */
function isWebContentsAlive(wc) {
  if (!wc) return false;
  if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) return false;
  return true;
}

/**
 * Safely emits an IPC event to the current live window's WebContents.
 */
function sendToWindowSafe(getMainWindow, channel, data) {
  const win = resolveLiveWindow(getMainWindow);
  if (!win || !isWebContentsAlive(win.webContents) || typeof win.webContents.send !== 'function') {
    return;
  }
  try {
    win.webContents.send(channel, data);
  } catch {
    /* ignore closed window send error */
  }
}

/**
 * Safely emits an IPC event to an `event.sender` WebContents.
 */
function sendToSenderSafe(sender, channel, data) {
  if (!isWebContentsAlive(sender) || typeof sender.send !== 'function') return;
  try {
    sender.send(channel, data);
  } catch {
    /* ignore destroyed sender write error */
  }
}

function resolveAliveWindowParam(mainWindow) {
  if (!mainWindow) return null;
  if (typeof mainWindow.isDestroyed === 'function' && mainWindow.isDestroyed()) return null;
  return mainWindow;
}

/**
 * Invokes `dialog.showOpenDialog` with a live parent window or options-only when absent.
 */
function showOpenDialogSafe(dialog, mainWindow, opts) {
  const win = resolveAliveWindowParam(mainWindow);
  return win ? dialog.showOpenDialog(win, opts) : dialog.showOpenDialog(opts);
}

/**
 * Invokes `dialog.showSaveDialog` with a live parent window or options-only when absent.
 */
function showSaveDialogSafe(dialog, mainWindow, opts) {
  const win = resolveAliveWindowParam(mainWindow);
  return win ? dialog.showSaveDialog(win, opts) : dialog.showSaveDialog(opts);
}

function validateAtomicWriteInput(targetPath, content) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || CONTROL_CHAR_RE.test(targetPath)) {
    throw new Error('Invalid atomic write target path');
  }
  if (typeof content !== 'string') {
    throw new Error('Invalid atomic write content');
  }
  return path.resolve(targetPath.trim());
}

function ensureSafeDirSync(dirPath, errMsg = 'Refusing to write into symlinked directory') {
  let st = null;
  try {
    st = fs.lstatSync(dirPath);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(errMsg);
    }
    return;
  }
  fs.mkdirSync(dirPath, { recursive: true });
  const created = fs.lstatSync(dirPath);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error(errMsg);
  }
}

async function ensureSafeDirAsync(dirPath, errMsg = 'Refusing to write into symlinked directory') {
  let st = null;
  try {
    st = await fs.promises.lstat(dirPath);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(errMsg);
    }
    return;
  }
  await fs.promises.mkdir(dirPath, { recursive: true });
  const created = await fs.promises.lstat(dirPath);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error(errMsg);
  }
}

/**
 * Atomically writes UTF-8 text via a temporary sibling file and `fs.renameSync`.
 */
function writeTextAtomic(targetPath, content) {
  const resolved = validateAtomicWriteInput(targetPath, content);
  const assertTargetSafe = () => {
    try {
      const existing = fs.lstatSync(resolved);
      if (existing.isSymbolicLink() || existing.isDirectory()) {
        throw new Error('Refusing to overwrite symlink or directory');
      }
    } catch (err) {
      if (err && err.code !== 'ENOENT') throw err;
    }
  };
  assertTargetSafe();

  const dir = path.dirname(resolved);
  ensureSafeDirSync(dir, 'Refusing to write into symlinked directory');

  const tempPath = `${resolved}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tempPath, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    assertTargetSafe();
    fs.renameSync(tempPath, resolved);
  } catch (err) {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      /* ignore cleanup errors */
    }
    throw err;
  }
}

/**
 * Asynchronously writes UTF-8 text via a temporary sibling file and `fs.promises.rename`.
 */
async function writeTextAtomicAsync(targetPath, content) {
  const resolved = validateAtomicWriteInput(targetPath, content);
  const assertTargetSafe = async () => {
    try {
      const existing = await fs.promises.lstat(resolved);
      if (existing.isSymbolicLink() || existing.isDirectory()) {
        throw new Error('Refusing to overwrite symlink or directory');
      }
    } catch (err) {
      if (err && err.code !== 'ENOENT') throw err;
    }
  };
  await assertTargetSafe();

  const dir = path.dirname(resolved);
  await ensureSafeDirAsync(dir, 'Refusing to write into symlinked directory');

  const tempPath = `${resolved}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    await fs.promises.writeFile(tempPath, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    await assertTargetSafe();
    await fs.promises.rename(tempPath, resolved);
  } catch (err) {
    try {
      if (fs.existsSync(tempPath)) await fs.promises.unlink(tempPath);
    } catch {
      /* ignore cleanup errors */
    }
    throw err;
  }
}

module.exports = {
  removeHandlerSafe,
  removeListenersSafe,
  resolveLiveWindow,
  isWebContentsAlive,
  sendToWindowSafe,
  sendToSenderSafe,
  showOpenDialogSafe,
  showSaveDialogSafe,
  ensureSafeDirSync,
  ensureSafeDirAsync,
  writeTextAtomic,
  writeTextAtomicAsync,
};
