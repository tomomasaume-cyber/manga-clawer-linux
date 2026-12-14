'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const logger = require('../../shared/logger');
const {
  getSessionDir,
  getProjectsDir,
  getProjectsIndexFile,
  getProjectDir,
  getProjectSessionFile,
  getProjectBlobsDir,
  isValidProjectId,
  writeJsonAtomic,
  ensureSafeDirSync,
} = require('./paths');

const MAX_PROJECTS = 500;
const MAX_PROJECT_NAME_LENGTH = 120;
const MAX_LEGACY_BLOBS = 10_000;
const MAX_INDEX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_LEGACY_SESSION_BYTES = 50 * 1024 * 1024;
const MAX_LEGACY_BLOB_BYTES = 50 * 1024 * 1024;

function isSymlinkSync(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch (_) {
    return false;
  }
}

function readRegularJsonBounded(filePath, maxBytes) {
  const st = fs.lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('Path is not a regular file');
  }
  if (st.size > maxBytes) {
    throw new Error('JSON file exceeds maximum allowed size');
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid JSON object');
  }
  return parsed;
}

function sanitizeProjectName(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_PROJECT_NAME_LENGTH);
}

/**
 * Ghi projects.json index an toàn.
 */
function writeProjectsIndex(indexData) {
  if (!indexData || typeof indexData !== 'object' || Array.isArray(indexData)) {
    throw new TypeError('Invalid projects index');
  }
  const projectsDir = getProjectsDir();
  const indexFile = getProjectsIndexFile();
  if (isSymlinkSync(projectsDir) || isSymlinkSync(indexFile)) {
    throw new Error('Refusing to write projects index through symbolic link');
  }
  writeJsonAtomic(indexFile, indexData);
}

/**
 * Đọc hoặc khởi tạo projects.json index.
 * Tự động migrate nếu người dùng có session.json cũ.
 */
function readProjectsIndex() {
  const indexFile = getProjectsIndexFile();
  if (fs.existsSync(indexFile) && !isSymlinkSync(indexFile)) {
    try {
      const data = readRegularJsonBounded(indexFile, MAX_INDEX_FILE_BYTES);
      if (Array.isArray(data.projects) && data.projects.length > 0) {
        const validProjects = data.projects.filter((p) => p && isValidProjectId(p.id)).slice(0, MAX_PROJECTS);
        if (validProjects.length > 0) {
          data.projects = validProjects;
          if (!data.activeProjectId || !validProjects.some((p) => p.id === data.activeProjectId)) {
            data.activeProjectId = validProjects[0].id;
          }
          return data;
        }
      }
    } catch (_) {}
  }

  const legacySessionFile = path.join(getSessionDir(), 'session.json');
  const defaultProjId = 'default';
  const defaultDir = getProjectDir(defaultProjId);
  const defaultBlobsDir = getProjectBlobsDir(defaultProjId);
  const defaultSessionFile = getProjectSessionFile(defaultProjId);
  try {
    ensureSafeDirSync(defaultDir, 'Refusing symlink or non-directory project path');
    ensureSafeDirSync(defaultBlobsDir, 'Refusing symlink or non-directory blobs path');
  } catch (_) {}

  let pageCount = 0;
  let coverThumb = null;
  let projName = 'Dự án mặc định';

  if (fs.existsSync(legacySessionFile) && !isSymlinkSync(legacySessionFile)) {
    try {
      const legacySession = readRegularJsonBounded(legacySessionFile, MAX_LEGACY_SESSION_BYTES);
      pageCount = Array.isArray(legacySession.pages) ? legacySession.pages.length : 0;
      if (legacySession.pages && legacySession.pages[0]) {
        const parsedName = legacySession.pages[0].filename
          ? path.parse(String(legacySession.pages[0].filename)).name
          : '';
        const candidateName = parsedName ? `Dự án: ${parsedName}` : 'Dự án hiện tại';
        projName = sanitizeProjectName(candidateName) || 'Dự án hiện tại';
      }
      if (!isSymlinkSync(defaultDir) && !isSymlinkSync(defaultSessionFile)) {
        writeJsonAtomic(defaultSessionFile, legacySession);
      }

      const legacyBlobsDir = path.join(getSessionDir(), 'blobs');
      let legacyDirValid = false;
      try {
        const dirSt = fs.lstatSync(legacyBlobsDir);
        legacyDirValid = !dirSt.isSymbolicLink() && dirSt.isDirectory();
      } catch (_) {}
      if (legacyDirValid && !isSymlinkSync(defaultBlobsDir)) {
        const files = fs.readdirSync(legacyBlobsDir);
        let copied = 0;
        for (const f of files) {
          if (copied >= MAX_LEGACY_BLOBS) break;
          if (!f || f.includes('\0') || f.includes('/') || f.includes('\\') || f === '.' || f === '..') continue;
          const src = path.join(legacyBlobsDir, f);
          const dst = path.join(defaultBlobsDir, f);
          try {
            const st = fs.lstatSync(src);
            if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_LEGACY_BLOB_BYTES) continue;
            if (!fs.existsSync(dst) && !isSymlinkSync(dst)) {
              fs.copyFileSync(src, dst);
              copied += 1;
            }
          } catch (_) {}
        }
      }
    } catch (_) {}
  }

  const now = new Date().toISOString();
  const initialIndex = {
    activeProjectId: defaultProjId,
    projects: [
      {
        id: defaultProjId,
        name: projName,
        pageCount,
        coverThumb,
        createdAt: now,
        updatedAt: now,
      },
    ],
  };

  try {
    const projectsDir = getProjectsDir();
    ensureSafeDirSync(projectsDir, 'Refusing symlink or non-directory projects directory');
    writeProjectsIndex(initialIndex);
  } catch (_) {}

  return initialIndex;
}

function getSessionFilePath() {
  const index = readProjectsIndex();
  return getProjectSessionFile(index.activeProjectId);
}

function getBlobsDir() {
  const index = readProjectsIndex();
  return getProjectBlobsDir(index.activeProjectId);
}

function listProjects() {
  const index = readProjectsIndex();
  return {
    activeProjectId: index.activeProjectId,
    projects: index.projects || [],
  };
}

function createProject(params) {
  const { name } = params && typeof params === 'object' ? params : {};
  const index = readProjectsIndex();
  if ((index.projects?.length || 0) >= MAX_PROJECTS) {
    return { success: false, error: `Maximum project limit (${MAX_PROJECTS}) reached` };
  }
  const projNum = (index.projects?.length || 0) + 1;
  const cleanedName = sanitizeProjectName(name);
  const projectName = cleanedName || `Dự án ${projNum}`;
  const projectId = `proj_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

  const projectsDir = getProjectsDir();
  const projDir = getProjectDir(projectId);
  const blobsDir = getProjectBlobsDir(projectId);
  const sessionFile = getProjectSessionFile(projectId);
  if (isSymlinkSync(projectsDir) || isSymlinkSync(projDir) || isSymlinkSync(blobsDir) || isSymlinkSync(sessionFile)) {
    return { success: false, error: 'Refusing to create project through symbolic link' };
  }
  try {
    ensureSafeDirSync(projectsDir, 'Refusing to create project in non-directory projects root');
    ensureSafeDirSync(projDir, 'Refusing to create project through symbolic link');
    ensureSafeDirSync(blobsDir, 'Refusing to create project blobs through symbolic link');
  } catch (dirErr) {
    return { success: false, error: dirErr.message };
  }

  const now = new Date().toISOString();
  const initialSession = {
    id: projectId,
    name: projectName,
    activePageIndex: 0,
    pages: [],
    createdAt: now,
    updatedAt: now,
  };

  writeJsonAtomic(sessionFile, initialSession);

  const newProjMeta = {
    id: projectId,
    name: projectName,
    pageCount: 0,
    coverThumb: null,
    createdAt: now,
    updatedAt: now,
  };

  index.projects.unshift(newProjMeta);
  index.activeProjectId = projectId;
  writeProjectsIndex(index);

  logger.info(`[StudioSession] Created project: "${projectName}" (${projectId})`);
  return {
    success: true,
    project: newProjMeta,
    activeProjectId: projectId,
    projects: index.projects,
  };
}

function renameProject(params) {
  const { projectId, name } = params && typeof params === 'object' ? params : {};
  const cleanedName = sanitizeProjectName(name);
  if (!projectId || !isValidProjectId(projectId) || !cleanedName) {
    return { success: false, error: 'Tên không hợp lệ' };
  }
  const index = readProjectsIndex();
  const proj = index.projects.find((p) => p.id === projectId);
  if (!proj) return { success: false, error: 'Không tìm thấy dự án' };

  proj.name = cleanedName;
  proj.updatedAt = new Date().toISOString();
  writeProjectsIndex(index);

  const projDir = getProjectDir(projectId);
  const sessionFile = getProjectSessionFile(projectId);
  if (!isSymlinkSync(projDir) && !isSymlinkSync(sessionFile) && fs.existsSync(sessionFile)) {
    try {
      const session = readRegularJsonBounded(sessionFile, MAX_LEGACY_SESSION_BYTES);
      session.name = proj.name;
      session.updatedAt = proj.updatedAt;
      writeJsonAtomic(sessionFile, session);
    } catch (_) {}
  }

  logger.info(`[StudioSession] Renamed project ${projectId} -> "${proj.name}"`);
  return { success: true, project: proj, projects: index.projects };
}

module.exports = {
  MAX_PROJECTS,
  MAX_PROJECT_NAME_LENGTH,
  MAX_INDEX_FILE_BYTES,
  MAX_LEGACY_SESSION_BYTES,
  MAX_LEGACY_BLOB_BYTES,
  readProjectsIndex,
  writeProjectsIndex,
  getSessionFilePath,
  getBlobsDir,
  listProjects,
  createProject,
  renameProject,
};
