const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app } = require('electron');

const SAFE_PROJECT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const MAX_WALK_DEPTH = 16;
const MAX_WALK_ENTRIES = 50_000;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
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

function isSymlinkSync(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function ensureSafeDirSync(dirPath, errMsg = 'Refusing symlink or non-directory path') {
  if (hasUnsafeParentDir(dirPath)) {
    throw new Error(errMsg);
  }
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
  if (hasUnsafeParentDir(dirPath) || created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error(errMsg);
  }
}

/**
 * Thư mục lưu session gốc của Manga Studio.
 */
function getSessionDir() {
  if (app && typeof app.getPath === 'function') {
    return path.join(app.getPath('userData'), 'manga-studio-session');
  }
  const baseDir = require('../../shared/platformPaths').getFallbackUserDataDir();
  return path.join(baseDir, 'manga-studio-session');
}

function getProjectsDir() {
  return path.join(getSessionDir(), 'projects');
}

function getProjectsIndexFile() {
  return path.join(getProjectsDir(), 'projects.json');
}

function isValidProjectId(projectId) {
  if (typeof projectId !== 'string') return false;
  if (!SAFE_PROJECT_ID_RE.test(projectId)) return false;
  if (projectId.includes('..') || projectId.endsWith('.')) return false;
  if (WINDOWS_RESERVED_RE.test(projectId)) return false;
  return true;
}

function normalizeProjectId(projectId) {
  if (projectId == null || projectId === '') return 'default';
  return String(projectId);
}

function assertValidProjectId(projectId) {
  const id = normalizeProjectId(projectId);
  if (!isValidProjectId(id)) {
    throw new Error('Invalid projectId');
  }
  const projectsRoot = path.resolve(getProjectsDir());
  const resolved = path.resolve(projectsRoot, id);
  const rel = path.relative(projectsRoot, resolved);
  if (
    !rel ||
    rel === '.' ||
    rel === '..' ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    throw new Error('Invalid projectId');
  }
  return id;
}

function getProjectDir(projectId) {
  const id = assertValidProjectId(projectId);
  return path.join(getProjectsDir(), id);
}

function getProjectSessionFile(projectId) {
  return path.join(getProjectDir(projectId), 'session.json');
}

function getProjectBlobsDir(projectId) {
  return path.join(getProjectDir(projectId), 'blobs');
}

/**
 * Ghi JSON an toàn bằng temp file riêng biệt và atomic rename.
 */
function writeJsonAtomic(filePath, data) {
  if (typeof filePath !== 'string' || CONTROL_CHAR_RE.test(filePath) || !filePath.trim()) {
    throw new Error('Invalid filePath');
  }
  const cleanFilePath = path.resolve(filePath.trim());
  if (hasUnsafeParentDir(cleanFilePath) || isSymlinkSync(cleanFilePath)) {
    throw new Error('Refusing to overwrite symlink target');
  }
  const serialized = JSON.stringify(data, null, 2);
  if (typeof serialized !== 'string') {
    throw new TypeError('Data is not JSON-serializable');
  }
  const dir = path.dirname(cleanFilePath);
  ensureSafeDirSync(dir, 'Refusing symlink or non-directory parent path');
  const suffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}`;
  const tmpFile = `${cleanFilePath}.${suffix}.tmp`;
  let tmpCreated = false;
  try {
    fs.writeFileSync(tmpFile, serialized, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
    tmpCreated = true;
    if (hasUnsafeParentDir(cleanFilePath) || isSymlinkSync(cleanFilePath)) {
      throw new Error('Refusing to overwrite symlink target');
    }
    fs.renameSync(tmpFile, cleanFilePath);
  } catch (err) {
    if (tmpCreated && !isSymlinkSync(tmpFile)) {
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch (_) {}
    }
    throw err;
  }
}

/**
 * Tính tổng dung lượng thư mục session toàn bộ projects (bytes).
 */
function getDiskUsage() {
  try {
    const sessionDir = getSessionDir();
    if (!fs.existsSync(sessionDir) || isSymlinkSync(sessionDir) || hasUnsafeParentDir(path.join(sessionDir, '__probe__'))) return 0;
    let totalBytes = 0;
    let visited = 0;
    function walk(dir, depth) {
      if (depth > MAX_WALK_DEPTH || visited >= MAX_WALK_ENTRIES) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (_) {
        return;
      }
      for (const entry of entries) {
        if (visited >= MAX_WALK_ENTRIES) break;
        visited++;
        if (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()) continue;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(fullPath, depth + 1);
        } else if (entry.isFile()) {
          try {
            const st = fs.lstatSync(fullPath);
            if (st.isFile()) {
              totalBytes += st.size;
            }
          } catch (_) {}
        }
      }
    }
    walk(sessionDir, 0);
    return totalBytes;
  } catch (_) {
    return 0;
  }
}

module.exports = {
  SAFE_PROJECT_ID_RE,
  MAX_WALK_DEPTH,
  MAX_WALK_ENTRIES,
  getSessionDir,
  getProjectsDir,
  getProjectsIndexFile,
  isValidProjectId,
  normalizeProjectId,
  assertValidProjectId,
  getProjectDir,
  getProjectSessionFile,
  getProjectBlobsDir,
  writeJsonAtomic,
  ensureSafeDirSync,
  getDiskUsage,
};
