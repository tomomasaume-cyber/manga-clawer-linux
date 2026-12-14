const path = require('path');

/**
 * All supported extensions (lowercase, with dot).
 */
const SUPPORTED_EXTENSIONS = Object.freeze(['.cbz', '.zip', '.cbr', '.rar', '.pdf', '.epub', '.mobi', '.azw', '.azw3']);

/** @type {Record<string, 'cbz'|'zip'|'rar'|'pdf'|'epub'|'mobi'>} */
const EXT_TO_FORMAT = Object.freeze(Object.assign(Object.create(null), {
  '.cbz': 'cbz',
  '.zip': 'zip',
  '.cbr': 'rar',
  '.rar': 'rar',
  '.pdf': 'pdf',
  '.epub': 'epub',
  '.mobi': 'mobi',
  '.azw':  'mobi',
  '.azw3': 'mobi',
}));

/**
 * Detect the loader type from a file path's extension.
 * @param {string} filePath
 * @returns {'cbz'|'zip'|'rar'|'pdf'|'epub'|null}
 */
function detectFormat(filePath) {
  if (!filePath || typeof filePath !== 'string' || filePath.includes('\0')) return null;
  const trimmed = filePath.trim();
  if (!trimmed) return null;
  const ext = path.extname(trimmed).toLowerCase();
  return Object.prototype.hasOwnProperty.call(EXT_TO_FORMAT, ext) ? EXT_TO_FORMAT[ext] : null;
}

module.exports = { detectFormat, SUPPORTED_EXTENSIONS };
