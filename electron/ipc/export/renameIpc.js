'use strict';

const fs = require('fs');
const path = require('path');
const { ipcMain, shell } = require('electron');
const { removeHandlerSafe, createWindowProgressSender } = require('./helpers');

const MAX_RENAME_OPS = 20000;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function isSafeAbsPath(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || CONTROL_CHAR_RE.test(targetPath)) {
    return false;
  }
  return path.isAbsolute(targetPath.trim());
}

function isFilesystemRoot(targetPath) {
  const resolved = path.resolve(targetPath);
  return path.parse(resolved).root === resolved;
}

function isNonSymlinkParentDir(resolvedPath) {
  try {
    const st = fs.lstatSync(path.dirname(resolvedPath));
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function isSymlinkOnDisk(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function isNonSymlinkExisting(targetPath) {
  if (!isSafeAbsPath(targetPath)) return false;
  const resolved = path.resolve(targetPath.trim());
  if (!isNonSymlinkParentDir(resolved)) return false;
  try {
    const st = fs.lstatSync(resolved);
    return !st.isSymbolicLink() && (st.isFile() || st.isDirectory());
  } catch {
    return false;
  }
}

function isSameDirPair(fromAbs, toAbs) {
  if (!isSafeAbsPath(fromAbs) || !isSafeAbsPath(toAbs)) return false;
  const cleanFrom = fromAbs.trim();
  const cleanTo = toAbs.trim();
  if (isFilesystemRoot(cleanFrom) || isFilesystemRoot(cleanTo)) return false;
  const resolvedFrom = path.resolve(cleanFrom);
  const resolvedTo = path.resolve(cleanTo);
  if (path.dirname(resolvedFrom) !== path.dirname(resolvedTo)) return false;
  if (!isNonSymlinkParentDir(resolvedFrom)) return false;
  if (isSymlinkOnDisk(resolvedFrom) || isSymlinkOnDisk(resolvedTo)) return false;
  return true;
}

function registerRenameIpc(ipc_context) {
  removeHandlerSafe(ipcMain, 'manga:renameScan');
  ipcMain.handle('manga:renameScan', async (_event, payload) => {
    try {
      const { scanRenameTree } = require('../../lib/export/rename');
      const rootDir = payload?.rootDir;
      if (rootDir !== undefined && rootDir !== null && rootDir !== '' && !isSafeAbsPath(rootDir)) {
        return { ok: false, error: 'Invalid root directory', entries: [] };
      }
      return scanRenameTree({
        rootDir,
        includeFolders: payload?.includeFolders !== false,
        includeFiles: payload?.includeFiles !== false,
      });
    } catch (e) {
      return { ok: false, error: String(e?.message || e), entries: [] };
    }
  });

  removeHandlerSafe(ipcMain, 'manga:renamePreview');
  ipcMain.handle('manga:renamePreview', async (_event, payload) => {
    try {
      const { scanRenameTree, buildRenamePlan } = require('../../lib/export/rename');
      const rootDir = payload?.rootDir;
      if (rootDir !== undefined && rootDir !== null && rootDir !== '' && !isSafeAbsPath(rootDir)) {
        return {
          ok: false,
          error: 'Invalid root directory',
          ops: [],
          unchangedCount: 0,
          blocked: [],
        };
      }
      const sourceFiles = Array.isArray(payload?.sourceFiles)
        ? payload.sourceFiles.slice(0, MAX_RENAME_OPS).filter(isSafeAbsPath)
        : payload?.sourceFiles;

      const scan_result = scanRenameTree({
        rootDir,
        sourceFiles,
        includeFolders: payload?.includeFolders !== false,
        includeSubfolders: payload?.includeSubfolders !== false,
        includeFiles:
          payload?.category === 'cleanup'
            ? true
            : payload?.includeFiles !== false,
      });
      if (!scan_result.ok) {
        return {
          ok: false,
          error: scan_result.error || 'Scan failed',
          ops: [],
          unchangedCount: 0,
          blocked: [],
        };
      }
      return buildRenamePlan({
        entries: scan_result.entries,
        category: payload?.category,
        action: payload?.action,
        params: payload?.params && typeof payload.params === 'object' ? payload.params : {},
      });
    } catch (e) {
      return {
        ok: false,
        error: String(e?.message || e),
        ops: [],
        unchangedCount: 0,
        blocked: [],
      };
    }
  });

  removeHandlerSafe(ipcMain, 'manga:cancelRename');
  ipcMain.handle('manga:cancelRename', async () => {
    const { requestCancelRename } = require('../../lib/export/rename');
    requestCancelRename();
    return { ok: true };
  });

  removeHandlerSafe(ipcMain, 'manga:renameApply');
  ipcMain.handle('manga:renameApply', async (_event, payload) => {
    const { applyRenamePlan, resetRenameCancel } = require('../../lib/export/rename');
    resetRenameCancel();

    const send_progress = createWindowProgressSender(ipc_context, 'manga:renameProgress');

    try {
      const raw_ops = Array.isArray(payload?.ops) ? payload.ops.slice(0, MAX_RENAME_OPS) : [];
      const valid_ops = [];
      for (const op_value of raw_ops) {
        if (!op_value || !isSafeAbsPath(op_value.fromAbs)) continue;
        const cleanFrom = op_value.fromAbs.trim();
        if (isFilesystemRoot(cleanFrom) || !isNonSymlinkExisting(cleanFrom)) continue;
        if (op_value.opType === 'delete') {
          valid_ops.push({ ...op_value, fromAbs: cleanFrom });
        } else if (isSameDirPair(cleanFrom, op_value.toAbs)) {
          valid_ops.push({ ...op_value, fromAbs: cleanFrom, toAbs: op_value.toAbs.trim() });
        }
      }
      return await applyRenamePlan({
        ops: valid_ops,
        onProgress: send_progress,
        trashItem: async (file_path) => {
          if (!isSafeAbsPath(file_path)) return;
          const cleanFilePath = file_path.trim();
          if (isFilesystemRoot(cleanFilePath) || !isNonSymlinkExisting(cleanFilePath)) {
            return;
          }
          await shell.trashItem(path.resolve(cleanFilePath));
        },
      });
    } catch (e) {
      return {
        ok: false,
        error: String(e?.message || e),
        renamed: 0,
        cancelled: false,
        undoOps: [],
      };
    }
  });

  removeHandlerSafe(ipcMain, 'manga:renameUndo');
  ipcMain.handle('manga:renameUndo', async (_event, payload) => {
    const { applyUndoOps, resetRenameCancel } = require('../../lib/export/rename');
    resetRenameCancel();

    const send_progress = createWindowProgressSender(ipc_context, 'manga:renameProgress');

    try {
      const rawUndo = Array.isArray(payload?.undoOps) ? payload.undoOps.slice(0, MAX_RENAME_OPS) : [];
      const safeUndo = [];
      for (const op_value of rawUndo) {
        if (!op_value || !isSameDirPair(op_value.fromAbs, op_value.toAbs)) continue;
        safeUndo.push({ ...op_value, fromAbs: op_value.fromAbs.trim(), toAbs: op_value.toAbs.trim() });
      }
      return await applyUndoOps({
        undoOps: safeUndo,
        onProgress: send_progress,
      });
    } catch (e) {
      return {
        ok: false,
        error: String(e?.message || e),
        renamed: 0,
        cancelled: false,
        undoOps: [],
      };
    }
  });
}

module.exports = { registerRenameIpc };
