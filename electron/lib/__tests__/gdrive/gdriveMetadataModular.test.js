'use strict';

const fs = require('fs');
const path = require('path');

const normalizeMod = require('../../gdrive/metadata/normalize');
const sheetParserMod = require('../../gdrive/metadata/sheetParser');
const sheetFetcherMod = require('../../gdrive/metadata/sheetFetcher');
const onlineProvidersMod = require('../../gdrive/metadata/onlineProviders');
const facade = require('../../gdrive/gdriveMetadataProviders');

describe('gdriveMetadataProviders modular boundaries & facade parity', () => {
  test('submodules expose cohesive domain symbols independently without Electron', () => {
    expect(typeof normalizeMod.cleanTitleForMatch).toBe('function');
    expect(typeof normalizeMod.titleSimilarity).toBe('function');
    expect(typeof normalizeMod.sanitizeMetadataEntry).toBe('function');
    expect(typeof normalizeMod.mergeMetadataSources).toBe('function');
    expect(typeof normalizeMod.withRequestSignal).toBe('function');

    expect(typeof sheetParserMod.DEFAULT_SHEET_URL).toBe('string');
    expect(typeof sheetParserMod.parseCsv).toBe('function');
    expect(typeof sheetParserMod.parseSheetGrid).toBe('function');
    expect(typeof sheetParserMod.matchSheetRow).toBe('function');
    expect(typeof sheetParserMod.extractFolderIds).toBe('function');

    expect(typeof sheetFetcherMod.fetchGoogleSheetCsv).toBe('function');
    expect(typeof sheetFetcherMod.fetchGoogleSheetRows).toBe('function');

    expect(typeof onlineProvidersMod.searchMangaDex).toBe('function');
    expect(typeof onlineProvidersMod.searchAniList).toBe('function');
  });

  test('facade stays slim (< 80 LOC) and preserves reference equality for all 23 exports', () => {
    const facadePath = path.join(__dirname, '../../gdrive/gdriveMetadataProviders.js');
    const src = fs.readFileSync(facadePath, 'utf8');
    expect(src.split(/\r?\n/).length).toBeLessThan(80);
    expect(src).not.toMatch(/require\(['"]electron['"]\)/);

    const expectedKeys = [
      'DEFAULT_SHEET_URL',
      'METADATA_STATUSES',
      'parseGoogleSheetUrl',
      'parseCsv',
      'cleanTitleForMatch',
      'titleSimilarity',
      'normalizeStatus',
      'parseRating',
      'parseGenres',
      'normalizeVolumeCount',
      'sanitizeMetadataEntry',
      'mergeMetadataSources',
      'parseSheetGrid',
      'parseSheetRows',
      'matchSheetRow',
      'parseTitleBlock',
      'coverUrlFromCell',
      'httpUrlFromCell',
      'normalizeGoogleDriveImageUrl',
      'fetchGoogleSheetCsv',
      'fetchGoogleSheetRows',
      'searchMangaDex',
      'searchAniList',
    ];

    expect(Object.keys(facade).sort()).toEqual([...expectedKeys].sort());

    expect(facade.METADATA_STATUSES).toBe(normalizeMod.METADATA_STATUSES);
    expect(facade.sanitizeMetadataEntry).toBe(normalizeMod.sanitizeMetadataEntry);
    expect(facade.DEFAULT_SHEET_URL).toBe(sheetParserMod.DEFAULT_SHEET_URL);
    expect(facade.parseSheetGrid).toBe(sheetParserMod.parseSheetGrid);
    expect(facade.fetchGoogleSheetRows).toBe(sheetFetcherMod.fetchGoogleSheetRows);
    expect(facade.searchMangaDex).toBe(onlineProvidersMod.searchMangaDex);
    expect(facade.searchAniList).toBe(onlineProvidersMod.searchAniList);
  });

  test('extractFolderIds is stateless across repeated identical invocations', () => {
    const cells = ['https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUv'];
    expect(sheetParserMod.extractFolderIds(cells)).toEqual(['1AbCdEfGhIjKlMnOpQrStUv']);
    expect(sheetParserMod.extractFolderIds(cells)).toEqual(['1AbCdEfGhIjKlMnOpQrStUv']);
  });
});
