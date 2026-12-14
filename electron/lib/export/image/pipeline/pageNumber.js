'use strict';

const path = require('path');

const MAX_PAGE_NUMBER = 1_000_000;

/**
 * Resolves 1-based or 0-based page number for an image.
 * Primary: extracts the last group of consecutive digits in the filename (e.g. '001.jpg' -> 1, 'vol1_ch02_024.png' -> 24).
 * Fallback: uses (index + 1) if index is an integer, else 1.
 *
 * @param {string|null|undefined} filePath
 * @param {number|null|undefined} index
 * @returns {number}
 */
function resolvePageNumber(filePath, index) {
  if (filePath && typeof filePath === 'string' && !filePath.includes('\0')) {
    const { name } = path.parse(filePath);
    const bounded = name.length > 512 ? name.slice(-512) : name;
    const m = bounded.match(/(?:^|[^0-9])(\d+)(?=[^0-9]*$)/);
    if (m) {
      const num = parseInt(m[1], 10);
      if (Number.isSafeInteger(num) && num >= 0 && num <= MAX_PAGE_NUMBER) return num;
    }
  }
  return Number.isInteger(index) && index >= 0 && index < MAX_PAGE_NUMBER ? index + 1 : 1;
}

module.exports = { resolvePageNumber, MAX_PAGE_NUMBER };
