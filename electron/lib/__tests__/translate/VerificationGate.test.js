const fs = require('node:fs');
const path = require('node:path');
const {
  JAPANESE_CHAR_REGEX,
  isJapaneseToVietnamese,
  resolveSfxOrSanitize,
  findResidualTranslations,
  markResidualFlags,
  applyVerificationGateFallback,
  buildFontStackString,
} = require('../../translate/pipeline/verificationGate');

describe('TranslatePipeline verificationGate and modular structure', () => {
  test('isJapaneseToVietnamese handles ja/auto/default to vi vs non-ja/non-vi pairs', () => {
    expect(isJapaneseToVietnamese({})).toBe(true);
    expect(isJapaneseToVietnamese({ sourceLanguage: 'ja', targetLanguage: 'vi' })).toBe(true);
    expect(isJapaneseToVietnamese({ sourceLanguage: 'auto', targetLanguage: 'vietnamese' })).toBe(true);
    expect(isJapaneseToVietnamese({ sourceLanguage: 'en', targetLanguage: 'vi' })).toBe(false);
    expect(isJapaneseToVietnamese({ sourceLanguage: 'ja', targetLanguage: 'en' })).toBe(false);
  });

  test('resolveSfxOrSanitize resolves SFX dictionary entries, kana sounds, strips CJK, and falls back safely', () => {
    expect(resolveSfxOrSanitize('ドキッ', 'ドキッ')).not.toMatch(JAPANESE_CHAR_REGEX);
    expect(resolveSfxOrSanitize('ゴゴ', 'ゴゴ')).toBe('Vút!');
    expect(resolveSfxOrSanitize('キキキキキ', 'キキキキキ')).toBe('Rầm!');
    expect(resolveSfxOrSanitize('あ…', 'あ…')).toBe('A...');
    expect(resolveSfxOrSanitize('えっ', 'えっ')).toBe('Hả?');
    expect(resolveSfxOrSanitize('ん…', 'ん…')).toBe('Ưm...');
    expect(resolveSfxOrSanitize('漢', 'Xin chào 漢')).toBe('Xin chào');
    expect(resolveSfxOrSanitize('漢字', '漢字')).toBe('...');
  });

  test('findResidualTranslations, markResidualFlags, and applyVerificationGateFallback process Japanese residuals accurately', () => {
    const sample = [
      { index: 0, text: 'Xin chào', translatedText: 'Xin chào', isTranslated: true, sourceText: 'こんにちは' },
      { index: 1, text: 'なに？！', translatedText: 'なに？！', isTranslated: true, sourceText: 'なに？！' },
      { index: 2, text: 'Error', translatedText: '', isTranslated: false, sourceText: 'ドン!' },
    ];

    const residuals = findResidualTranslations(sample, true);
    expect(residuals.map((r) => r.index)).toEqual([1, 2]);

    const { flagged, finalResidualCount } = markResidualFlags(sample, true);
    expect(finalResidualCount).toBe(1);
    expect(flagged[0].hasResidualJapanese).toBe(false);
    expect(flagged[1].hasResidualJapanese).toBe(true);
    expect(flagged[1].isTranslated).toBe(false);
    expect(flagged[2].isTranslated).toBe(false);

    const resolved = applyVerificationGateFallback(flagged, resolveSfxOrSanitize);
    expect(resolved.every((r) => r.isTranslated && !r.hasResidualJapanese && !r.error)).toBe(true);
    expect(resolved[0].translatedText).toBe('Xin chào');
    expect(resolved[1].translatedText).not.toMatch(JAPANESE_CHAR_REGEX);
    expect(resolved[2].translatedText).not.toMatch(JAPANESE_CHAR_REGEX);
  });

  test('buildFontStackString quotes multi-word font names cleanly and returns undefined for empty stacks', () => {
    expect(buildFontStackString([])).toBeUndefined();
    expect(buildFontStackString(null)).toBeUndefined();
    expect(buildFontStackString(['Noto Sans', '"Comic Neue"', 'Arial'])).toBe('"Noto Sans", "Comic Neue", Arial');
  });

  test('TranslatePipeline facade stays modular (< 250 LOC) and ortLoader imports path', () => {
    const facadePath = path.resolve(process.cwd(), 'electron/lib/translate/TranslatePipeline.js');
    const ortLoaderPath = path.resolve(process.cwd(), 'electron/lib/translate/pipeline/ortLoader.js');

    const facadeSrc = fs.readFileSync(facadePath, 'utf8');
    expect(facadeSrc.split(/\r?\n/).length).toBeLessThan(250);

    expect(fs.existsSync(ortLoaderPath)).toBe(true);
    const ortSrc = fs.readFileSync(ortLoaderPath, 'utf8');
    expect(ortSrc).toMatch(/require\(['"](?:node:)?path['"]\)/);
  });
});
