'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const logger = require('../../shared/logger');

const ONNX_PKG_NAME_RE = /^onnxruntime(?:-[a-z0-9._-]+)?$/i;
const DARWIN_SYSTEM_SYMLINK_PARENTS = new Set(['/var', '/tmp', '/etc']);

function hasUnsafeParentDir(targetPath) {
  let cur = path.dirname(path.resolve(targetPath));
  while (true) {
    if (!((process.platform === 'darwin' || os.type() === 'Darwin') && DARWIN_SYSTEM_SYMLINK_PARENTS.has(cur))) {
      try {
        const st = fs.lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) return true;
      } catch (err) {
        if (!err || err.code !== 'ENOENT') return true;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

let ort = null;

function isInsideRoot(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function validateOnnxDir(onnxDir) {
  if (typeof onnxDir !== 'string' || !onnxDir.trim() || onnxDir.includes('\0')) {
    return null;
  }
  if (!path.isAbsolute(onnxDir)) {
    return null;
  }
  if (hasUnsafeParentDir(onnxDir)) {
    return null;
  }

  let rootStat;
  try {
    rootStat = fs.lstatSync(onnxDir);
  } catch {
    return null;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return null;
  }

  let realOnnxDir;
  try {
    realOnnxDir = fs.realpathSync(onnxDir);
  } catch {
    return null;
  }

  const pkgPath = path.join(realOnnxDir, 'package.json');
  try {
    const pkgStat = fs.lstatSync(pkgPath);
    if (pkgStat.isSymbolicLink() || !pkgStat.isFile()) {
      return null;
    }
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (!pkg || typeof pkg !== 'object' || typeof pkg.name !== 'string') {
      return null;
    }
    if (!ONNX_PKG_NAME_RE.test(pkg.name)) {
      return null;
    }
    if (pkg.main !== undefined) {
      if (typeof pkg.main !== 'string' || !pkg.main.trim() || pkg.main.includes('\0')) {
        return null;
      }
      const resolvedMain = path.resolve(realOnnxDir, pkg.main);
      if (!isInsideRoot(realOnnxDir, resolvedMain)) {
        return null;
      }
      if (fs.existsSync(resolvedMain)) {
        const realMain = fs.realpathSync(resolvedMain);
        if (!isInsideRoot(realOnnxDir, realMain)) {
          return null;
        }
      }
    }
  } catch {
    return null;
  }

  return realOnnxDir;
}

function isValidOrtModule(mod) {
  return Boolean(mod && typeof mod === 'object' && typeof mod.InferenceSession === 'function');
}

function ensureOnnxCommonInExtras(onnxDir) {
  try {
    const realOnnxDir = validateOnnxDir(onnxDir);
    if (!realOnnxDir) return;

    const nodeModulesDir = path.join(realOnnxDir, 'node_modules');
    if (fs.existsSync(nodeModulesDir)) {
      const nmStat = fs.lstatSync(nodeModulesDir);
      if (nmStat.isSymbolicLink() || !nmStat.isDirectory()) return;
      const realNmDir = fs.realpathSync(nodeModulesDir);
      if (!isInsideRoot(realOnnxDir, realNmDir)) return;
    }

    const commonInExtras = path.join(nodeModulesDir, 'onnxruntime-common');
    if (fs.existsSync(commonInExtras)) {
      const destStat = fs.lstatSync(commonInExtras);
      if (destStat.isSymbolicLink()) return;
      const realDest = fs.realpathSync(commonInExtras);
      if (!isInsideRoot(realOnnxDir, realDest)) return;
      return;
    }

    let commonSrc = null;
    try {
      const entry = require.resolve('onnxruntime-common');
      let cur = path.dirname(entry);
      while (cur && cur !== path.dirname(cur)) {
        const pkgPath = path.join(cur, 'package.json');
        if (fs.existsSync(pkgPath)) {
          try {
            const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
            if (pkg.name === 'onnxruntime-common') {
              commonSrc = fs.realpathSync(cur);
              break;
            }
          } catch (_) {}
        }
        cur = path.dirname(cur);
      }
    } catch (_) {}

    if (commonSrc && fs.existsSync(commonSrc) && fs.statSync(commonSrc).isDirectory()) {
      fs.mkdirSync(nodeModulesDir, { recursive: true });
      const nmStatPost = fs.lstatSync(nodeModulesDir);
      if (nmStatPost.isSymbolicLink() || !nmStatPost.isDirectory()) return;
      const realNmPost = fs.realpathSync(nodeModulesDir);
      if (!isInsideRoot(realOnnxDir, realNmPost)) return;
      fs.cpSync(commonSrc, commonInExtras, { recursive: true, dereference: false });
    }
  } catch (_) {}
}

/**
 * Resolve ONNX Runtime dynamically from external Extras folder first,
 * falling back to local node_modules `onnxruntime-node` in development.
 */
function getOrt() {
  if (!ort) {
    // 1. Hook Module._resolveFilename so external Extras bundles can resolve onnxruntime-common
    if (!Module._onnxCommonResolveHooked) {
      const origResolve = Module._resolveFilename;
      let resolvingCommon = false;
      Module._resolveFilename = function (request, parent, isMain, options) {
        if (request === 'onnxruntime-common' && !resolvingCommon) {
          resolvingCommon = true;
          try {
            return origResolve.call(this, 'onnxruntime-common', module, false, options);
          } catch (_) {
            // Fall through to normal resolution
          } finally {
            resolvingCommon = false;
          }
        }
        return origResolve.call(this, request, parent, isMain, options);
      };
      Module._onnxCommonResolveHooked = true;
    }

    // 2. Try loading from downloaded Extras folder (after strict validation)
    try {
      const { defaultExtrasManager } = require('../../extras/ExtrasManager');
      const onnxDir = defaultExtrasManager.getOnnxRuntimePath();
      const validatedDir = validateOnnxDir(onnxDir);
      if (validatedDir) {
        ensureOnnxCommonInExtras(validatedDir);
        const candidate = require(validatedDir);
        if (isValidOrtModule(candidate)) {
          ort = candidate;
        }
      }
    } catch (err) {
      logger.warn('[TranslatePipeline] Failed to load onnxruntime from extras:', err?.message || String(err));
    }

    // 3. Fallback: try node_modules onnxruntime-node (dev environment)
    if (!ort) {
      try {
        const fallback = require('onnxruntime-node');
        if (isValidOrtModule(fallback)) {
          ort = fallback;
        }
      } catch (_) {}
    }

    // 4. Clear error message if neither is available
    if (!ort) {
      throw new Error(
        'Gói tài nguyên Extras (AI Models / ONNX Runtime) chưa được cài đặt hoặc không tìm thấy. ' +
        'Vui lòng vào Cài đặt -> Gói tài nguyên AI (Extras) để tải về.'
      );
    }
  }
  return ort;
}

function resetOrt() {
  ort = null;
}

module.exports = {
  getOrt,
  resetOrt,
  _validateOnnxDir: validateOnnxDir,
  _ensureOnnxCommonInExtras: ensureOnnxCommonInExtras,
};
