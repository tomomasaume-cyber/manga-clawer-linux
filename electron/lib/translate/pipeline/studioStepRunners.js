'use strict';

const logger = require('../../shared/logger');
const { loadSettings } = require('../TranslateSettings');
const { createProvider } = require('../providers/index');
const {
  JAPANESE_CHAR_REGEX,
  isJapaneseToVietnamese,
} = require('./verificationGate');

function assertPipeline(pipeline) {
  if (!pipeline || typeof pipeline !== 'object') {
    throw new Error('INVALID_PIPELINE');
  }
}

function assertImageBuffer(imageBuffer) {
  if (!Buffer.isBuffer(imageBuffer) && !(imageBuffer instanceof Uint8Array)) {
    throw new Error('INVALID_IMAGE_BUFFER');
  }
}

function safeSettings(overrideSettings) {
  const safeOverride =
    overrideSettings && typeof overrideSettings === 'object' && !Array.isArray(overrideSettings)
      ? overrideSettings
      : {};
  return { ...loadSettings(), ...safeOverride };
}

function asProgress(onProgress) {
  return typeof onProgress === 'function' ? onProgress : null;
}

function resolveOcrCloudProvider(settings = {}) {
  const s = settings && typeof settings === 'object' ? settings : {};
  let cloudProvider = null;

  if (s.ocrVisionProvider) {
    try {
      const candidate = createProvider(s.ocrVisionProvider, s);
      if (candidate?.supportsOCR) cloudProvider = candidate;
    } catch (_) {}
  }

  if (!cloudProvider && s.translationProvider) {
    try {
      const candidate = createProvider(s.translationProvider, s);
      if (candidate?.supportsOCR) cloudProvider = candidate;
    } catch (_) {}
  }

  if (!cloudProvider && s.apiKeys?.gemini && typeof s.apiKeys.gemini === 'string' && s.apiKeys.gemini.trim()) {
    try {
      const candidate = createProvider('gemini', s);
      if (candidate?.supportsOCR) cloudProvider = candidate;
    } catch (_) {}
  }

  if (!cloudProvider && s.apiKeys?.openai && typeof s.apiKeys.openai === 'string' && s.apiKeys.openai.trim()) {
    try {
      const candidate = createProvider('openai', s);
      if (candidate?.supportsOCR) cloudProvider = candidate;
    } catch (_) {}
  }

  if (!cloudProvider) {
    try {
      cloudProvider = createProvider('gemini', s);
    } catch (_) {}
  }

  return cloudProvider;
}

async function runStandaloneDetection(pipeline, imageBuffer, overrideSettings = {}, onProgress = null) {
  assertPipeline(pipeline);
  assertImageBuffer(imageBuffer);
  pipeline._cancelled = false;
  const settings = safeSettings(overrideSettings);
  const progressFn = asProgress(onProgress);
  if (progressFn) {
    progressFn({
      step: 'detect',
      percent: 20,
      detail: 'Đang quét & bóc tách khung thoại bằng AI...',
      logItem: { step: 'detect', text: '🎯 Bắt đầu quét & bóc tách khung thoại bằng AI...', type: 'info' },
    });
  }

  await pipeline._modelManager?.ensureModel?.(settings.detectionModel);
  if (pipeline._cancelled) throw new Error('Cancelled');

  const detectionStep = await pipeline._getDetectionStep?.(settings);
  const rawDetections =
    detectionStep && typeof detectionStep.detect === 'function'
      ? await detectionStep.detect(imageBuffer, {
          confidenceThreshold: settings.confidenceThreshold || 0.4,
        })
      : [];
  const detections = Array.isArray(rawDetections) ? rawDetections : [];

  const result = detections
    .filter((d) => d && typeof d === 'object')
    .map((d, idx) => ({
      id: idx,
      index: idx,
      bbox: d.bbox,
      textBbox: d.textBbox || d.bbox,
      label: d.label || 'bubble',
      hasBubble: d.hasBubble !== false,
      confidence: d.confidence,
    }));

  if (progressFn) {
    progressFn({
      step: 'detect',
      percent: 100,
      detail: `Đã bóc tách được ${result.length} khung thoại`,
      detectedCount: result.length,
      detections: result,
      logItem: { step: 'detect', text: `✅ Bóc tách hoàn tất: ${result.length} khung thoại`, type: 'info' },
    });
  }

  return result;
}

async function runStandaloneOCR(pipeline, imageBuffer, detections = [], overrideSettings = {}, onProgress = null) {
  assertPipeline(pipeline);
  assertImageBuffer(imageBuffer);
  pipeline._cancelled = false;
  const settings = safeSettings(overrideSettings);
  const progressFn = asProgress(onProgress);
  const safeDetections = Array.isArray(detections) ? detections.filter((d) => d && typeof d === 'object') : [];
  const regions = safeDetections.map((d, idx) => ({
    index: d.index ?? idx,
    id: d.id ?? idx,
    bbox: d.bbox,
    textBbox: d.textBbox || d.bbox,
    hasBubble: d.hasBubble !== false,
  }));

  if (progressFn) {
    progressFn({
      step: 'ocr',
      percent: 20,
      detail: `Đang nhận diện chữ từ ${regions.length} khung thoại...`,
      logItem: { step: 'ocr', text: `📖 Bắt đầu nhận diện chữ từ ${regions.length} khung thoại...`, type: 'info' },
    });
  }

  const ocrStep = await pipeline._getOCRStep?.(settings);
  if (pipeline._cancelled) throw new Error('Cancelled');

  const rawOcr =
    ocrStep && typeof ocrStep.recognize === 'function'
      ? await ocrStep.recognize(imageBuffer, regions, {
          mode: settings.ocrProvider,
          language: settings.sourceLanguage,
        })
      : [];
  const ocrResults = Array.isArray(rawOcr) ? rawOcr : [];

  const result = ocrResults
    .filter((r) => r && typeof r === 'object')
    .map((r, idx) => ({
      index: r.index ?? idx,
      id: r.id ?? r.index ?? idx,
      text: (r.text || '').trim(),
      bbox: r.bbox,
      confidence: r.confidence,
    }));

  if (progressFn) {
    progressFn({
      step: 'ocr',
      percent: 100,
      detail: `Đã đọc chữ: ${result.length}/${regions.length} khung thoại`,
      ocrCount: result.length,
      ocrResults: result,
      logItem: { step: 'ocr', text: `✅ OCR hoàn tất: ${result.length}/${regions.length} khung thoại có chữ`, type: 'info' },
    });
  }

  return result;
}

async function runStandaloneTranslation(pipeline, segments = [], overrideSettings = {}, onProgress = null) {
  assertPipeline(pipeline);
  pipeline._cancelled = false;
  const settings = safeSettings(overrideSettings);
  const progressFn = asProgress(onProgress);
  const safeSegments = Array.isArray(segments) ? segments.filter((s) => s && typeof s === 'object') : [];
  const ocrMock = safeSegments.map((s, idx) => ({
    index: s.index ?? s.id ?? idx,
    id: s.id ?? idx,
    text: s.sourceText || s.originalText || s.text || '',
    bbox: s.bbox || [0, 0, 100, 100],
    textBbox: s.textBbox || s.bbox,
    hasBubble: s.hasBubble !== false,
  }));

  if (progressFn) {
    progressFn({
      step: 'translate',
      percent: 20,
      detail: `Đang gửi ${ocrMock.length} câu thoại sang AI để dịch...`,
      logItem: { step: 'translate', text: `🌐 Đang gửi ${ocrMock.length} câu thoại sang AI để dịch...`, type: 'info' },
    });
  }

  const translationStep = pipeline._getTranslationStep?.(settings);
  if (pipeline._cancelled) throw new Error('Cancelled');

  const rawTranslations =
    translationStep && typeof translationStep.translate === 'function'
      ? await translationStep.translate(
          ocrMock,
          settings.sourceLanguage || 'ja',
          settings.targetLanguage || 'vi',
          settings.translationPrompt || undefined
        )
      : [];
  let currentTranslations = Array.isArray(rawTranslations) ? rawTranslations : [];

  if (currentTranslations.error && progressFn) {
    progressFn({
      step: 'translate',
      percent: 60,
      warning: true,
      error: currentTranslations.error,
      detail: `⚠️ Lỗi dịch thuật: ${currentTranslations.error}`,
      logItem: {
        step: 'translate',
        text: `❌ Lỗi dịch thuật: ${currentTranslations.error}`,
        type: 'error',
      },
    });
  }

  const checkJaToVi = isJapaneseToVietnamese(settings);
  const isFatalRunError = currentTranslations.isQuota || /404|401|unauthorized|not found|không tồn tại/i.test(currentTranslations.error || '');
  const MAX_RUN_RETRIES = 2;

  if (!isFatalRunError && translationStep && typeof translationStep.translate === 'function') {
    for (let retryAttempt = 1; retryAttempt <= MAX_RUN_RETRIES; retryAttempt++) {
      const failedItems = ocrMock.filter((r) => {
        const t = currentTranslations.find((x) => x.index === r.index);
        const transText = (t?.translatedText || t?.text || '').trim();
        const hasRes = checkJaToVi && JAPANESE_CHAR_REGEX.test(transText);
        return !t || t.isTranslated === false || hasRes;
      });

      if (failedItems.length === 0) break;

      if (progressFn) {
        progressFn({
          step: 'translate',
          percent: 50 + retryAttempt * 20,
          detail: `Tự động dịch vét lần ${retryAttempt}: Đang dịch lại ${failedItems.length} câu còn thiếu...`,
          logItem: { step: 'translate', text: `🔄 [Auto-Retry] Đang tự động dịch vét ${failedItems.length} câu còn thiếu hoặc sót chữ Nhật (Lần ${retryAttempt}/${MAX_RUN_RETRIES})...`, type: 'warn' },
        });
      }

      logger.info(`[runTranslation] Auto-Retry ${retryAttempt}: Re-translating ${failedItems.length} failed bubbles...`);
      try {
        const rawRetry = await translationStep.translate(
          failedItems,
          settings.sourceLanguage || 'ja',
          settings.targetLanguage || 'vi',
          `QUY TẮC BẮT BUỘC: Dịch trọn vẹn 100% từng câu sau sang tiếng Việt, tuyệt đối không để sót chữ Nhật/Hán:\n{"translations": [{"id": ..., "text": "..."}]}`
        );
        const retryResult = Array.isArray(rawRetry) ? rawRetry : [];

        const retryMap = new Map(retryResult.map((r) => [r.index, r]));
        currentTranslations = currentTranslations.map((t) => {
          const transText = (t.translatedText || t.text || '').trim();
          const hasRes = checkJaToVi && JAPANESE_CHAR_REGEX.test(transText);
          if (t.isTranslated && !hasRes) return t;
          const retried = retryMap.get(t.index);
          return retried ? { ...t, ...retried } : t;
        });
      } catch (retryErr) {
        logger.warn(`[runTranslation] Auto-Retry lần ${retryAttempt} gặp lỗi:`, retryErr?.message || retryErr);
      }
    }
  }

  const result = currentTranslations
    .filter((t) => t && typeof t === 'object')
    .map((t, idx) => {
      const transText = (t.translatedText || t.text || '').trim();
      const hasResidual = checkJaToVi && JAPANESE_CHAR_REGEX.test(transText);
      return {
        index: t.index ?? idx,
        id: t.id ?? idx,
        text: transText,
        translatedText: transText,
        sourceText: t.sourceText || ocrMock[idx]?.text || '',
        isTranslated: t.isTranslated !== false && !hasResidual,
        hasResidualJapanese: hasResidual,
        error: t.error || (hasResidual ? 'Còn sót chữ tiếng Nhật' : null),
      };
    });

  if (progressFn) {
    const cleanCount = result.filter((r) => r.isTranslated).length;
    progressFn({
      step: 'translate',
      percent: 100,
      detail: `Hoàn tất dịch: ${cleanCount}/${result.length} câu đạt chuẩn`,
      translations: result,
      logItem: { step: 'translate', text: `✅ Dịch hoàn tất: ${cleanCount}/${result.length} câu sang tiếng Việt`, type: 'info' },
    });
  }

  return result;
}

async function runStandaloneInpainting(pipeline, imageBuffer, regions = [], overrideSettings = {}, onProgress = null) {
  assertPipeline(pipeline);
  assertImageBuffer(imageBuffer);
  pipeline._cancelled = false;
  const settings = safeSettings(overrideSettings);
  const progressFn = asProgress(onProgress);
  const safeRegions = Array.isArray(regions) ? regions.filter((r) => r && typeof r === 'object') : [];
  let cleanRegions = safeRegions.map((r, idx) => ({
    index: r.index ?? idx,
    bbox: r.bbox || [0, 0, 100, 100],
    textBbox: r.textBbox || r.bbox,
    hasBubble: r.hasBubble !== false,
  }));

  if (cleanRegions.length === 0) {
    if (progressFn) {
      progressFn({
        step: 'detect',
        percent: 15,
        detail: 'Chưa có khung thoại, đang tự động quét phát hiện vùng chữ để tẩy...',
        logItem: { step: 'detect', text: '🔍 Chưa có khung thoại, đang tự động quét vùng chữ cần tẩy bằng AI...', type: 'info' },
      });
    }
    await pipeline._modelManager?.ensureModel?.(settings.detectionModel);
    if (pipeline._cancelled) throw new Error('Cancelled');
    const detectionStep = await pipeline._getDetectionStep?.(settings);
    const rawDet =
      detectionStep && typeof detectionStep.detect === 'function'
        ? await detectionStep.detect(imageBuffer, {
            confidenceThreshold: settings.confidenceThreshold || 0.4,
          })
        : [];
    const detections = Array.isArray(rawDet) ? rawDet : [];
    cleanRegions = detections
      .filter((d) => d && typeof d === 'object')
      .map((d, idx) => ({
        index: idx,
        bbox: d.bbox,
        textBbox: d.textBbox || d.bbox,
        hasBubble: d.hasBubble !== false,
      }));
  }

  if (progressFn) {
    progressFn({
      step: 'inpaint',
      percent: 30,
      detail: `Đang tẩy chữ gốc trong ${cleanRegions.length} vùng chữ bằng LaMa AI...`,
      logItem: { step: 'inpaint', text: `🧹 Đang tẩy chữ gốc trong ${cleanRegions.length} vùng chữ bằng LaMa AI...`, type: 'info' },
    });
  }

  await pipeline._modelManager?.ensureModel?.(settings.inpaintingModel);
  if (pipeline._cancelled) throw new Error('Cancelled');

  const inpaintingStep = await pipeline._getInpaintingStep?.(settings);
  const cleanImage =
    inpaintingStep && typeof inpaintingStep.inpaint === 'function'
      ? await inpaintingStep.inpaint(imageBuffer, cleanRegions)
      : imageBuffer;

  if (progressFn) {
    progressFn({
      step: 'inpaint',
      percent: 100,
      detail: `Đã tẩy sạch ${cleanRegions.length} vùng chữ trên nền tranh`,
      logItem: { step: 'inpaint', text: `✨ Hoàn tất tẩy chữ nền sạch sẽ (${cleanRegions.length} vùng chữ)`, type: 'info' },
    });
  }

  return { cleanImage: Buffer.isBuffer(cleanImage) ? cleanImage : imageBuffer };
}

async function runTranslateTextSegments(pipeline, segments, overrideSettings = {}) {
  assertPipeline(pipeline);
  const settings = safeSettings(overrideSettings);
  const safeOverride =
    overrideSettings && typeof overrideSettings === 'object' && !Array.isArray(overrideSettings)
      ? overrideSettings
      : {};
  const translationStep = pipeline._getTranslationStep?.(settings);
  if (!translationStep || typeof translationStep.translate !== 'function') {
    return [];
  }
  const safeSegments = Array.isArray(segments) ? segments.filter((s) => s && typeof s === 'object') : [];
  const ocrMock = safeSegments.map((s, idx) => ({
    index: s.index ?? s.id ?? idx,
    text: s.sourceText || s.originalText || s.text || '',
    bbox: s.bbox || [0, 0, 100, 100],
    textBbox: s.textBbox || s.bbox,
    hasBubble: s.hasBubble !== false,
  }));

  const forcePrompt = [
    `CRITICAL VERIFICATION PASS: Translate the following manga dialogue segments into Vietnamese.`,
    `Strict requirements:`,
    `- 100% of every segment MUST be in natural Vietnamese.`,
    `- ABSOLUTELY ZERO Japanese characters (Hiragana, Katakana, Kanji) allowed in the translated text.`,
    `- Return JSON: {"translations": [{"id": ..., "text": "..."}]}`,
  ].join('\n');

  const res = await translationStep.translate(
    ocrMock,
    settings.sourceLanguage || 'ja',
    settings.targetLanguage || 'vi',
    safeOverride.customPrompt || forcePrompt
  );
  return Array.isArray(res) ? res : [];
}

module.exports = {
  resolveOcrCloudProvider,
  runStandaloneDetection,
  runStandaloneOCR,
  runStandaloneTranslation,
  runStandaloneInpainting,
  runTranslateTextSegments,
};
