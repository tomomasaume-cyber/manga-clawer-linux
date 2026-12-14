/**
 * StudioSession — Thin public facade preserving full backwards compatibility
 * over modular project/blob/session persistence under ./session/.
 */
const paths = require('./session/paths');
const blobStore = require('./session/blobStore');
const projectStore = require('./session/projectStore');
const persistence = require('./session/sessionPersistence');

module.exports = {
  // Multi-Project API
  listProjects: projectStore.listProjects,
  createProject: projectStore.createProject,
  switchProject: persistence.switchProject,
  renameProject: projectStore.renameProject,
  deleteProject: persistence.deleteProject,
  // Session API
  saveSession: persistence.saveSession,
  loadSession: persistence.loadSession,
  checkpointPage: persistence.checkpointPage,
  checkpointPageStep: persistence.checkpointPageStep,
  deletePageBlobs: persistence.deletePageBlobs,
  clearSession: persistence.clearSession,
  hasSession: persistence.hasSession,
  getDiskUsage: paths.getDiskUsage,
  // Helpers
  getSessionDir: paths.getSessionDir,
  getProjectsDir: paths.getProjectsDir,
  getProjectsIndexFile: paths.getProjectsIndexFile,
  getProjectDir: paths.getProjectDir,
  getProjectSessionFile: paths.getProjectSessionFile,
  getProjectBlobsDir: paths.getProjectBlobsDir,
  getSessionFilePath: projectStore.getSessionFilePath,
  getBlobsDir: projectStore.getBlobsDir,
  hashContent: blobStore.hashContent,
  BLOB_FIELDS: blobStore.BLOB_FIELDS,
};
