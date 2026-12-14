'use strict';

const fs = require('fs');
const path = require('path');
const logger = require('../../shared/logger');
const {
  getProjectDir,
  getProjectSessionFile,
  getProjectBlobsDir,
  isValidProjectId,
  assertValidProjectId,
  writeJsonAtomic,
  ensureSafeDirSync,
} = require('./paths');
const {
  isValidBlobHash,
  storeBlobFromDataUrl,
  serializePagesBlobs,
  hydratePagesBlobs,
  extractHashesFromPage,
} = require('./blobStore');
const {
  readProjectsIndex,
  writeProjectsIndex,
} = require('./projectStore');

const MAX_COVER_THUMB_LENGTH = 5000;
const MAX_SESSION_FILE_BYTES = 50 * 1024 * 1024;
const MAX_SESSION_PAGES = 2_000;
const MAX_LAYERS_PER_PAGE = 500;
const MAX_SESSION_NAME_LENGTH = 120;
const DEFAULT_FONT_FAMILY = '"CC Wild Words", "Adobe 黑体 Std", "SVN-CCWildWords", sans-serif';
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SAFE_DATA_IMAGE_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif|avif|bmp);base64,[A-Za-z0-9+/=]+$/i;
const SAFE_HTTP_URL_RE = /^https?:\/\/[^\s\u0000-\u001f\u007f]+$/i;
const SAFE_BLOB_REF_RE = /^blob:\/\/[a-f0-9]{64}$/;

function isSymlinkSync(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch (_) {
    return false;
  }
}

function sanitizeSessionName(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_SESSION_NAME_LENGTH);
}

function isSafeCoverThumbUrl(val) {
  if (typeof val !== 'string' || !val || val.length > MAX_COVER_THUMB_LENGTH) {
    return false;
  }
  if (CONTROL_CHAR_RE.test(val)) return false;
  return SAFE_DATA_IMAGE_URL_RE.test(val) || SAFE_BLOB_REF_RE.test(val) || SAFE_HTTP_URL_RE.test(val);
}

function stripDangerousKeys(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!DANGEROUS_KEYS.has(k)) {
      out[k] = v;
    }
  }
  return out;
}

function readSessionJsonBounded(sessionFilePath) {
  const st = fs.lstatSync(sessionFilePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('Session path is not a regular file');
  }
  if (st.size > MAX_SESSION_FILE_BYTES) {
    throw new Error('Session file exceeds maximum allowed size');
  }
  const parsed = JSON.parse(fs.readFileSync(sessionFilePath, 'utf-8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid session JSON structure');
  }
  return parsed;
}

function resolveSafeCoverThumb(firstPage) {
  if (!firstPage || typeof firstPage !== 'object') return null;
  if (isSafeCoverThumbUrl(firstPage.coverThumb)) {
    return firstPage.coverThumb;
  }
  if (isSafeCoverThumbUrl(firstPage.dataUrl)) {
    return firstPage.dataUrl;
  }
  return null;
}

function findPageIndex(pages, imagePath, targetIndex) {
  if (!Array.isArray(pages)) return -1;
  const hasPath = Boolean(imagePath);
  return pages.findIndex(
    (p) => p && typeof p === 'object' && ((hasPath && p.imagePath === imagePath) || (typeof targetIndex === 'number' && p.index === targetIndex))
  );
}

function buildDefaultLayer({ id, bbox, hasBubble, sourceText = '', text = '', overrides = {} }) {
  return {
    id,
    type: 'dialogue',
    sourceText,
    text,
    bbox: Array.isArray(bbox) ? [...bbox] : [100, 100, 200, 150],
    fontFamily: DEFAULT_FONT_FAMILY,
    fontSize: 'auto',
    fontWeight: '700',
    fontStyle: 'normal',
    color: '#000000',
    strokeColor: '#ffffff',
    strokeWidth: 1.5,
    align: 'center',
    direction: 'auto',
    textTransform: 'uppercase',
    hasBubble: hasBubble !== false,
    fillBackground: false,
    visible: true,
    opacity: 1,
    ...overrides,
  };
}

function readExistingSessionMeta(sessionFilePath) {
  if (!fs.existsSync(sessionFilePath)) return {};
  try {
    const existing = readSessionJsonBounded(sessionFilePath);
    return {
      name: typeof existing.name === 'string' ? existing.name : undefined,
      createdAt: typeof existing.createdAt === 'string' ? existing.createdAt : undefined,
    };
  } catch (_) {
    return {};
  }
}

function saveSession(sessionData, targetProjectId) {
  try {
    const index = readProjectsIndex();
    const rawProjectId = targetProjectId || index.activeProjectId || 'default';
    const projectId = assertValidProjectId(rawProjectId);
    const projDir = getProjectDir(projectId);
    const blobsDir = getProjectBlobsDir(projectId);
    const sessionFilePath = getProjectSessionFile(projectId);
    if (isSymlinkSync(projDir) || isSymlinkSync(blobsDir) || isSymlinkSync(sessionFilePath)) {
      return { success: false, error: 'Refusing to write session through symbolic link' };
    }
    ensureSafeDirSync(projDir, 'Refusing to write session through symbolic link or non-directory');
    ensureSafeDirSync(blobsDir, 'Refusing to write session blobs through symbolic link or non-directory');

    const safeData = stripDangerousKeys(sessionData);
    const pages = Array.isArray(safeData.pages) ? safeData.pages : [];
    if (pages.length > MAX_SESSION_PAGES) {
      return { success: false, error: `Session exceeds maximum of ${MAX_SESSION_PAGES} pages` };
    }
    const { pages: _ignoredPages, ...metadata } = safeData;
    const serializedPages = serializePagesBlobs(pages, blobsDir);

    const projMeta = index.projects.find((p) => p.id === projectId);
    const existingMeta = readExistingSessionMeta(sessionFilePath);
    const now = new Date().toISOString();

    const activePageIndex =
      Number.isInteger(metadata.activePageIndex) && metadata.activePageIndex >= 0
        ? metadata.activePageIndex
        : 0;

    const cleanedMetaName = sanitizeSessionName(metadata.name);
    const sessionObj = {
      ...metadata,
      name: cleanedMetaName || existingMeta.name || projMeta?.name,
      createdAt: existingMeta.createdAt || projMeta?.createdAt || now,
      id: projectId,
      activePageIndex,
      savedAt: now,
      pages: serializedPages,
    };

    writeJsonAtomic(sessionFilePath, sessionObj);

    if (projMeta) {
      projMeta.pageCount = pages.length;
      projMeta.updatedAt = now;
      if (sessionObj.name) {
        projMeta.name = sessionObj.name;
      }
      projMeta.coverThumb = pages.length > 0 ? resolveSafeCoverThumb(pages[0]) : null;
      writeProjectsIndex(index);
    }

    logger.info(`[StudioSession] Session saved for project "${projMeta?.name || projectId}": ${pages.length} pages`);
    return { success: true, pageCount: pages.length, sessionPath: sessionFilePath, projectId };
  } catch (err) {
    logger.error('[StudioSession] saveSession error:', err.message);
    return { success: false, error: err.message };
  }
}

function loadSession(targetProjectId) {
  try {
    const index = readProjectsIndex();
    const rawProjectId = targetProjectId || index.activeProjectId || 'default';
    const projectId = assertValidProjectId(rawProjectId);
    const sessionFilePath = getProjectSessionFile(projectId);
    const blobsDir = getProjectBlobsDir(projectId);

    const currentProject = index.projects.find((p) => p.id === projectId) || null;

    if (!fs.existsSync(sessionFilePath)) {
      return {
        success: true,
        projectId,
        project: currentProject,
        pages: [],
        activePageIndex: 0,
      };
    }

    const session = readSessionJsonBounded(sessionFilePath);
    const restoredPages = hydratePagesBlobs(session.pages, blobsDir);

    logger.info(`[StudioSession] Session loaded for project "${currentProject?.name || projectId}": ${restoredPages.length} pages (saved at ${session.savedAt || 'unknown'})`);
    return {
      success: true,
      projectId,
      project: currentProject,
      pages: restoredPages,
      activePageIndex: session.activePageIndex || 0,
      savedAt: session.savedAt,
    };
  } catch (err) {
    logger.error('[StudioSession] loadSession error:', err.message);
    return { success: false, error: err.message, pages: [] };
  }
}

function checkpointPage(projectId, imagePath, pageData = {}) {
  try {
    const safePageData = pageData && typeof pageData === 'object' ? pageData : {};
    const index = readProjectsIndex();
    const pid = assertValidProjectId(projectId || index.activeProjectId || 'default');
    const projDir = getProjectDir(pid);
    const sessionFilePath = getProjectSessionFile(pid);
    const blobsDir = getProjectBlobsDir(pid);

    if (isSymlinkSync(projDir) || isSymlinkSync(blobsDir) || isSymlinkSync(sessionFilePath)) {
      return { success: false, error: 'Refusing to write session through symbolic link' };
    }
    if (!fs.existsSync(sessionFilePath)) return { success: false, error: 'Session not found' };

    const session = readSessionJsonBounded(sessionFilePath);
    if (!Array.isArray(session.pages)) return { success: false, error: 'No pages in session' };

    const pageIdx = findPageIndex(session.pages, imagePath, safePageData.index);
    if (pageIdx === -1) return { success: false, error: 'Page not found in session' };

    const target = { ...session.pages[pageIdx] };

    if (safePageData.cleanDataUrl && typeof safePageData.cleanDataUrl === 'string' && safePageData.cleanDataUrl.startsWith('data:')) {
      const ref = storeBlobFromDataUrl(safePageData.cleanDataUrl, blobsDir);
      if (ref) target.cleanDataUrl = ref;
    }

    const rawTranslations = Array.isArray(safePageData.translations)
      ? safePageData.translations.filter((t) => t && typeof t === 'object').slice(0, MAX_LAYERS_PER_PAGE)
      : [];
    if (rawTranslations.length > 0) {
      target.layers = rawTranslations.map((t, lIdx) =>
        buildDefaultLayer({
          id: `layer-${target.index ?? pageIdx}-${lIdx}-${Date.now()}`,
          bbox: t.bbox,
          hasBubble: t.hasBubble,
          sourceText: t.sourceText || t.originalText || t.rawText || '',
          text: t.text || t.translatedText || '',
          overrides: {
            fontFamily: t.fontFamily || DEFAULT_FONT_FAMILY,
            fontSize: t.fontSize || 'auto',
            fontWeight: t.fontWeight || '700',
            fontStyle: t.fontStyle || 'normal',
            color: t.color || '#000000',
            strokeColor: t.strokeColor || '#ffffff',
            strokeWidth: typeof t.strokeWidth === 'number' ? t.strokeWidth : 1.5,
            align: t.align || 'center',
            direction: t.direction || 'auto',
            textTransform: t.textTransform || 'uppercase',
            visible: t.visible !== false,
            opacity: t.opacity ?? 1,
            isTranslated: t.isTranslated !== false,
          },
        })
      );
    }

    target.translations = rawTranslations.length > 0 ? rawTranslations : safePageData.translations;
    target.detections = Array.isArray(safePageData.detections)
      ? safePageData.detections.filter((d) => d && typeof d === 'object').slice(0, MAX_LAYERS_PER_PAGE)
      : safePageData.detections;
    target.ocrResults = Array.isArray(safePageData.ocrResults)
      ? safePageData.ocrResults.filter((r) => r && typeof r === 'object').slice(0, MAX_LAYERS_PER_PAGE)
      : safePageData.ocrResults;

    session.pages[pageIdx] = target;
    session.savedAt = new Date().toISOString();
    writeJsonAtomic(sessionFilePath, session);

    logger.info(`[StudioSession] Checkpointed page ${pageIdx} (${imagePath}) into project "${pid}"`);
    return { success: true };
  } catch (err) {
    logger.warn('[StudioSession] checkpointPage error:', err.message);
    return { success: false, error: err.message };
  }
}

function checkpointPageStep(projectId, imagePath, stepPayload = {}) {
  try {
    const safePayload = stepPayload && typeof stepPayload === 'object' ? stepPayload : {};
    const index = readProjectsIndex();
    const pid = assertValidProjectId(projectId || index.activeProjectId || 'default');
    const projDir = getProjectDir(pid);
    const sessionFilePath = getProjectSessionFile(pid);
    const blobsDir = getProjectBlobsDir(pid);

    if (isSymlinkSync(projDir) || isSymlinkSync(blobsDir) || isSymlinkSync(sessionFilePath)) {
      return { success: false, error: 'Refusing to write session through symbolic link' };
    }
    if (!fs.existsSync(sessionFilePath)) return { success: false, error: 'Session not found' };

    const session = readSessionJsonBounded(sessionFilePath);
    if (!Array.isArray(session.pages)) return { success: false, error: 'No pages in session' };

    const pageIdx = findPageIndex(session.pages, imagePath, safePayload.pageIndex);
    if (pageIdx === -1) return { success: false, error: 'Page not found in session' };

    const target = { ...session.pages[pageIdx] };
    const { step, detections, ocrResults, translations, cleanDataUrl } = safePayload;

    if (step === 'detect' && Array.isArray(detections)) {
      const safeDetections = detections.filter((d) => d && typeof d === 'object').slice(0, MAX_LAYERS_PER_PAGE);
      target.detections = safeDetections;
      if (!Array.isArray(target.layers) || target.layers.length === 0) {
        target.layers = safeDetections.map((d, lIdx) =>
          buildDefaultLayer({
            id: `layer-${target.index ?? pageIdx}-${lIdx}-${Date.now()}`,
            bbox: d.bbox,
            hasBubble: d.hasBubble,
            overrides: {
              isTranslated: null,
              hasResidualJapanese: false,
            },
          })
        );
      }
    }

    if (step === 'ocr' && Array.isArray(ocrResults)) {
      const safeOcr = ocrResults.filter((r) => r && typeof r === 'object').slice(0, MAX_LAYERS_PER_PAGE);
      target.ocrResults = safeOcr;
      const ocrMap = new Map();
      safeOcr.forEach((r, idx) => {
        ocrMap.set(idx, r.text);
        if (r.id !== undefined) ocrMap.set(r.id, r.text);
        if (r.index !== undefined) ocrMap.set(r.index, r.text);
      });
      if (Array.isArray(target.layers)) {
        target.layers = target.layers.map((l, idx) => ({
          ...l,
          sourceText: ocrMap.get(idx) ?? ocrMap.get(l.id) ?? l.sourceText ?? '',
        }));
      }
    }

    if (step === 'translate' && Array.isArray(translations)) {
      const safeTrans = translations.filter((t) => t && typeof t === 'object').slice(0, MAX_LAYERS_PER_PAGE);
      target.translations = safeTrans;
      const transMap = new Map();
      safeTrans.forEach((t, idx) => {
        transMap.set(idx, t);
        if (t.id !== undefined) transMap.set(t.id, t);
        if (t.index !== undefined) transMap.set(t.index, t);
      });

      if (Array.isArray(target.layers)) {
        target.layers = target.layers.map((l, idx) => {
          const t = transMap.get(idx) ?? transMap.get(l.id);
          if (!t) return l;
          const translated = t.translatedText || t.text || l.text || '';
          return {
            ...l,
            text: translated,
            translatedText: translated,
            sourceText: t.sourceText || l.sourceText || '',
            isTranslated: t.isTranslated !== false,
            hasResidualJapanese: Boolean(t.hasResidualJapanese),
          };
        });
      }
    }

    if (cleanDataUrl && typeof cleanDataUrl === 'string' && cleanDataUrl.startsWith('data:')) {
      const ref = storeBlobFromDataUrl(cleanDataUrl, blobsDir);
      if (ref) target.cleanDataUrl = ref;
    }

    session.pages[pageIdx] = target;
    session.savedAt = new Date().toISOString();
    writeJsonAtomic(sessionFilePath, session);

    logger.info(`[StudioSession] Checkpointed step "${step}" for page ${pageIdx} (${imagePath}) into project "${pid}"`);
    return { success: true, page: target };
  } catch (err) {
    logger.warn('[StudioSession] checkpointPageStep error:', err.message);
    return { success: false, error: err.message };
  }
}

function unlinkRegularFileSync(filePath) {
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isSymbolicLink() && st.isFile()) {
      fs.unlinkSync(filePath);
      return true;
    }
  } catch (_) {}
  return false;
}

function deletePageBlobs(page, remainingPages, targetProjectId) {
  if (!page) return;
  const index = readProjectsIndex();
  const rawProjectId = targetProjectId || index.activeProjectId || 'default';
  if (!isValidProjectId(rawProjectId)) return;

  const projDir = getProjectDir(rawProjectId);
  const blobsDir = getProjectBlobsDir(rawProjectId);
  if (isSymlinkSync(projDir)) return;
  try {
    const blobsSt = fs.lstatSync(blobsDir);
    if (blobsSt.isSymbolicLink() || !blobsSt.isDirectory()) return;
  } catch (_) {
    return;
  }

  const hashesToDelete = new Set();
  extractHashesFromPage(page, hashesToDelete);
  if (hashesToDelete.size === 0) return;

  const referencedHashes = new Set();
  if (Array.isArray(remainingPages)) {
    for (const p of remainingPages) {
      extractHashesFromPage(p, referencedHashes);
    }
  } else {
    try {
      const sessionPath = getProjectSessionFile(rawProjectId);
      if (fs.existsSync(sessionPath) && !isSymlinkSync(sessionPath)) {
        const session = readSessionJsonBounded(sessionPath);
        for (const p of (Array.isArray(session.pages) ? session.pages : [])) {
          if (!p || typeof p !== 'object') continue;
          const isSamePage = (page.imagePath && p.imagePath === page.imagePath) ||
                             (page.id && p.id === page.id) ||
                             (page.filename && p.filename === page.filename);
          if (isSamePage) continue;
          extractHashesFromPage(p, referencedHashes);
        }
      }
    } catch (_) {}
  }

  let deletedCount = 0;
  for (const hash of hashesToDelete) {
    if (!isValidBlobHash(hash) || referencedHashes.has(hash)) continue;
    const blobPath = path.join(blobsDir, `${hash}.bin`);
    const metaPath = path.join(blobsDir, `${hash}.meta`);
    try {
      if (unlinkRegularFileSync(blobPath)) deletedCount++;
      unlinkRegularFileSync(metaPath);
    } catch (e) {
      logger.warn(`[StudioSession] Failed to delete blob ${hash}:`, e.message);
    }
  }

  if (deletedCount > 0) {
    logger.info(`[StudioSession] Deleted ${deletedCount} unreferenced blobs for page in project ${rawProjectId}`);
  }
}

function clearSession(targetProjectId) {
  try {
    const index = readProjectsIndex();
    const projectId = assertValidProjectId(targetProjectId || index.activeProjectId || 'default');
    const projDir = getProjectDir(projectId);
    const blobsDir = getProjectBlobsDir(projectId);
    const sessionFilePath = getProjectSessionFile(projectId);

    if (isSymlinkSync(projDir)) {
      return { success: false, error: 'Refusing to clear symlinked project directory' };
    }
    if (isSymlinkSync(blobsDir)) {
      return { success: false, error: 'Refusing to clear symlinked blobs directory' };
    }
    if (isSymlinkSync(sessionFilePath)) {
      return { success: false, error: 'Refusing to write session through symbolic link' };
    }

    if (fs.existsSync(blobsDir)) {
      fs.rmSync(blobsDir, { recursive: true, force: true });
      ensureSafeDirSync(blobsDir, 'Refusing symlinked or non-directory blobs directory');
    }

    const projMeta = index.projects.find((p) => p.id === projectId);
    const existingMeta = readExistingSessionMeta(sessionFilePath);
    const now = new Date().toISOString();

    if (fs.existsSync(sessionFilePath)) {
      const emptySession = {
        id: projectId,
        name: existingMeta.name || projMeta?.name,
        createdAt: existingMeta.createdAt || projMeta?.createdAt || now,
        activePageIndex: 0,
        savedAt: now,
        pages: [],
      };
      writeJsonAtomic(sessionFilePath, emptySession);
    }

    if (projMeta) {
      projMeta.pageCount = 0;
      projMeta.coverThumb = null;
      projMeta.updatedAt = now;
      writeProjectsIndex(index);
    }

    logger.info(`[StudioSession] Cleared pages for project: ${projectId}`);
    return { success: true };
  } catch (err) {
    logger.error('[StudioSession] clearSession error:', err.message);
    return { success: false, error: err.message };
  }
}

function hasSession(targetProjectId) {
  try {
    const index = readProjectsIndex();
    const rawProjectId = targetProjectId || index.activeProjectId || 'default';
    if (!isValidProjectId(rawProjectId)) return { hasSession: false };

    const sessionPath = getProjectSessionFile(rawProjectId);
    if (!fs.existsSync(sessionPath)) return { hasSession: false };

    const session = readSessionJsonBounded(sessionPath);
    const pageCount = Array.isArray(session.pages) ? session.pages.length : 0;
    return {
      hasSession: pageCount > 0,
      pageCount,
      savedAt: session.savedAt || null,
      projectId: rawProjectId,
    };
  } catch (_) {
    return { hasSession: false };
  }
}

function switchProject(opts = {}) {
  const { projectId } = opts && typeof opts === 'object' ? opts : {};
  if (!projectId || !isValidProjectId(projectId)) {
    return { success: false, error: 'Thiếu hoặc sai projectId' };
  }
  const index = readProjectsIndex();
  const found = index.projects.find((p) => p.id === projectId);
  if (!found) {
    return { success: false, error: 'Không tìm thấy dự án' };
  }

  index.activeProjectId = projectId;
  writeProjectsIndex(index);

  const session = loadSession(projectId);
  logger.info(`[StudioSession] Switched to project: "${found.name}" (${projectId})`);
  return {
    success: true,
    activeProjectId: projectId,
    project: found,
    session,
    projects: index.projects,
  };
}

function deleteProject(opts = {}) {
  const { projectId } = opts && typeof opts === 'object' ? opts : {};
  if (!projectId || !isValidProjectId(projectId)) {
    return { success: false, error: 'Thiếu hoặc sai projectId' };
  }
  const index = readProjectsIndex();
  const projIndex = index.projects.findIndex((p) => p.id === projectId);
  if (projIndex === -1) return { success: false, error: 'Không tìm thấy dự án' };

  const projDir = getProjectDir(projectId);
  if (isSymlinkSync(projDir)) {
    return { success: false, error: 'Refusing to delete symlinked project directory' };
  }
  if (fs.existsSync(projDir)) {
    try {
      fs.rmSync(projDir, { recursive: true, force: true });
    } catch (e) {
      logger.warn(`[StudioSession] Failed to delete project dir ${projectId}:`, e.message);
    }
  }

  index.projects.splice(projIndex, 1);

  if (index.activeProjectId === projectId) {
    if (index.projects.length > 0) {
      index.activeProjectId = index.projects[0].id;
    } else {
      const newProjId = 'default';
      const now = new Date().toISOString();
      const defaultMeta = {
        id: newProjId,
        name: 'Dự án 1',
        pageCount: 0,
        coverThumb: null,
        createdAt: now,
        updatedAt: now,
      };
      index.projects = [defaultMeta];
      index.activeProjectId = newProjId;
      const newProjDir = getProjectDir(newProjId);
      const newBlobsDir = getProjectBlobsDir(newProjId);
      const newSessionFile = getProjectSessionFile(newProjId);
      if (!isSymlinkSync(newProjDir) && !isSymlinkSync(newBlobsDir) && !isSymlinkSync(newSessionFile)) {
        ensureSafeDirSync(newProjDir, 'Refusing symlinked or non-directory project directory');
        ensureSafeDirSync(newBlobsDir, 'Refusing symlinked or non-directory blobs directory');
        writeJsonAtomic(newSessionFile, {
          id: newProjId,
          name: 'Dự án 1',
          pages: [],
          activePageIndex: 0,
          createdAt: now,
          updatedAt: now,
        });
      }
    }
  }

  writeProjectsIndex(index);
  logger.info(`[StudioSession] Deleted project: ${projectId}, current active: ${index.activeProjectId}`);

  const currentSession = loadSession(index.activeProjectId);
  return {
    success: true,
    activeProjectId: index.activeProjectId,
    projects: index.projects,
    session: currentSession,
  };
}

module.exports = {
  switchProject,
  deleteProject,
  saveSession,
  loadSession,
  checkpointPage,
  checkpointPageStep,
  deletePageBlobs,
  clearSession,
  hasSession,
  resolveSafeCoverThumb,
  MAX_SESSION_FILE_BYTES,
  MAX_SESSION_PAGES,
  MAX_LAYERS_PER_PAGE,
};
