'use strict';

/**
 * Facade re-exporting metadata enrichment providers for Google Drive manga series.
 * Submodules under electron/lib/gdrive/metadata/ contain zero Electron dependencies.
 */

const normalize = require('./metadata/normalize');
const sheetParser = require('./metadata/sheetParser');
const sheetFetcher = require('./metadata/sheetFetcher');
const onlineProviders = require('./metadata/onlineProviders');

module.exports = {
  DEFAULT_SHEET_URL: sheetParser.DEFAULT_SHEET_URL,
  METADATA_STATUSES: normalize.METADATA_STATUSES,
  parseGoogleSheetUrl: sheetParser.parseGoogleSheetUrl,
  parseCsv: sheetParser.parseCsv,
  cleanTitleForMatch: normalize.cleanTitleForMatch,
  titleSimilarity: normalize.titleSimilarity,
  normalizeStatus: normalize.normalizeStatus,
  parseRating: normalize.parseRating,
  parseGenres: normalize.parseGenres,
  normalizeVolumeCount: normalize.normalizeVolumeCount,
  sanitizeMetadataEntry: normalize.sanitizeMetadataEntry,
  mergeMetadataSources: normalize.mergeMetadataSources,
  parseSheetGrid: sheetParser.parseSheetGrid,
  parseSheetRows: sheetParser.parseSheetRows,
  matchSheetRow: sheetParser.matchSheetRow,
  parseTitleBlock: sheetParser.parseTitleBlock,
  coverUrlFromCell: sheetParser.coverUrlFromCell,
  httpUrlFromCell: sheetParser.httpUrlFromCell,
  normalizeGoogleDriveImageUrl: sheetParser.normalizeGoogleDriveImageUrl,
  fetchGoogleSheetCsv: sheetFetcher.fetchGoogleSheetCsv,
  fetchGoogleSheetRows: sheetFetcher.fetchGoogleSheetRows,
  searchMangaDex: onlineProviders.searchMangaDex,
  searchAniList: onlineProviders.searchAniList,
};
