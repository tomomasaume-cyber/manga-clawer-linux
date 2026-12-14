'use strict';

const JAPANESE_CHAR_REGEX = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff66-\uff9d]/;
const JAPANESE_CHAR_REGEX_GLOBAL = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff66-\uff9d]/g;

function isJapaneseToVietnamese(settings = {}) {
  const s = settings && typeof settings === 'object' ? settings : {};
  const isSourceJa =
    !s.sourceLanguage || /^(ja|japanese|auto)$/i.test(String(s.sourceLanguage));
  const isTargetVi =
    !s.targetLanguage || /^(vi|vietnamese)$/i.test(String(s.targetLanguage));
  return isSourceJa && isTargetVi;
}

function resolveSfxOrSanitize(orig, currentText) {
  const OpenAICompatibleProvider = require('../providers/OpenAICompatibleProvider');
  const dict = OpenAICompatibleProvider.MANGA_SFX_DICTIONARY || {};

  const origStr = typeof orig === 'string' ? orig : '';
  const currStr = typeof currentText === 'string' ? currentText : '';
  const cleanOrig = origStr.trim().replace(/[\s!?….,:;〜~ー・「」『』()（）]/g, '');
  if (cleanOrig && Object.prototype.hasOwnProperty.call(dict, cleanOrig) && typeof dict[cleanOrig] === 'string') {
    return dict[cleanOrig];
  }

  for (const [k, v] of Object.entries(dict)) {
    if (typeof v === 'string' && ((cleanOrig && cleanOrig.includes(k)) || (origStr && origStr.includes(k)))) {
      return v;
    }
  }

  const trimmed = (currStr || origStr).trim();
  if (/^[\u30a0-\u30ffー!?.…\s]+$/.test(trimmed)) {
    return trimmed.length <= 4 ? 'Vút!' : 'Rầm!';
  }
  if (/^[\u3040-\u309fー!?.…\s]+$/.test(trimmed)) {
    if (trimmed.includes('あ') || trimmed.includes('ア')) return 'A...';
    if (trimmed.includes('え') || trimmed.includes('エ')) return 'Hả?';
    return 'Ưm...';
  }

  const withoutCJK = trimmed.replace(JAPANESE_CHAR_REGEX_GLOBAL, '').trim();
  return withoutCJK || '...';
}

function findResidualTranslations(translations = [], checkResidual = true) {
  if (!checkResidual || !Array.isArray(translations)) return [];
  return translations.filter((t) => {
    if (!t || typeof t !== 'object') return false;
    const text = String(t.translatedText || t.text || '').trim();
    return t.isTranslated === false || t.hasResidualJapanese || JAPANESE_CHAR_REGEX.test(text);
  });
}

function markResidualFlags(translations = [], checkResidual = true) {
  if (!Array.isArray(translations)) {
    return { flagged: [], finalResidualCount: 0 };
  }
  let finalResidualCount = 0;
  const flagged = translations
    .filter((t) => t && typeof t === 'object')
    .map((t) => {
      const text = String(t.translatedText || t.text || '').trim();
      const hasRes = Boolean(checkResidual) && JAPANESE_CHAR_REGEX.test(text);
      if (hasRes) finalResidualCount += 1;
      return {
        ...t,
        isTranslated: t.isTranslated !== false && !hasRes,
        hasResidualJapanese: hasRes,
        error: hasRes ? 'Còn sót chữ tiếng Nhật chưa được dịch' : t.error,
      };
    });
  return { flagged, finalResidualCount };
}

function applyVerificationGateFallback(translations = [], resolveFn = resolveSfxOrSanitize) {
  if (!Array.isArray(translations)) return [];
  const resolver = typeof resolveFn === 'function' ? resolveFn : resolveSfxOrSanitize;
  return translations
    .filter((t) => t && typeof t === 'object')
    .map((t) => {
      const text = String(t.translatedText || t.text || '').trim();
      if (t.hasResidualJapanese || JAPANESE_CHAR_REGEX.test(text) || !t.isTranslated) {
        const orig = t.sourceText || t.originalText || t.text || text;
        const sfxResolved = resolver(orig, text);
        return {
          ...t,
          translatedText: sfxResolved,
          text: sfxResolved,
          isTranslated: true,
          hasResidualJapanese: false,
          error: null,
        };
      }
      return t;
    });
}

function buildFontStackString(fontStack) {
  if (!Array.isArray(fontStack) || fontStack.length === 0) return undefined;
  const cleaned = fontStack
    .filter((f) => typeof f === 'string')
    .map((f) => f.replace(/[;{}\r\n\0<>\\]/g, '').trim())
    .filter(Boolean)
    .map((f) => (f.includes(' ') && !f.startsWith('"') ? `"${f}"` : f));
  return cleaned.length > 0 ? cleaned.join(', ') : undefined;
}

module.exports = {
  JAPANESE_CHAR_REGEX,
  isJapaneseToVietnamese,
  resolveSfxOrSanitize,
  findResidualTranslations,
  markResidualFlags,
  applyVerificationGateFallback,
  buildFontStackString,
};
