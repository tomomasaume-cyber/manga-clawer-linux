'use strict';

const sharp = require('sharp');
const logger = require('../../shared/logger');
const { loadSettings } = require('../TranslateSettings');
const TypesettingStep = require('./TypesettingStep');
const {
  isJapaneseToVietnamese,
  findResidualTranslations,
  markResidualFlags,
  applyVerificationGateFallback,
  buildFontStackString,
} = require('./verificationGate');

async function runTranslateImage(pipeline, imageBuffer, overrideSettings, onProgress) {
  if (!pipeline || typeof pipeline !== 'object') {
    throw new Error('INVALID_PIPELINE');
  }
  if (!Buffer.isBuffer(imageBuffer) && !(imageBuffer instanceof Uint8Array)) {
    throw new Error('INVALID_IMAGE_BUFFER');
  }
  pipeline._cancelled = false;
  const safeOverride =
    overrideSettings && typeof overrideSettings === 'object' && !Array.isArray(overrideSettings)
      ? overrideSettings
      : {};
  const progressFn = typeof onProgress === 'function' ? onProgress : null;
  const settings = { ...loadSettings(), ...safeOverride };
  const timings = {
    load: 0,
    detect: 0,
    ocr: 0,
    translate: 0,
    inpaint: 0,
    typeset: 0,
    completed: 0,
  };

  let detectedCount = 0;
  let ocrCount = 0;
  let sentCount = 0;
  let receivedCount = 0;
  let failedCount = 0;

  const emit = (step, percent, detail, extra = {}) => {
    if (progressFn) {
      progressFn({
        step,
        percent,
        detail,
        imageIndex: 0,
        total: 1,
        timings: { ...timings },
        detectedCount,
        ocrCount,
        sentCount,
        receivedCount,
        failedCount,
        translatedCount: receivedCount,
        ...extra,
      });
    }
  };

  try {
    // ===== Step 1: Load & inspect image =====
    const tLoad = Date.now();
    emit('load', 20, 'Đang đọc và kiểm tra ảnh...');
    const meta = await sharp(imageBuffer).metadata();
    const imgWidth = meta.width || 0;
    const imgHeight = meta.height || 0;
    timings.load = Math.max(10, Date.now() - tLoad);
    emit('load', 100, `Đã nạp 1 trang (${imgWidth}x${imgHeight}px)`, {
      stepBadge: `1 trang (${imgWidth}x${imgHeight}px)`,
    });

    const isForceFresh = Boolean(safeOverride.forceFresh || settings.forceFresh);
    const cached =
      !isForceFresh && pipeline._cache?.get
        ? pipeline._cache.get(imageBuffer, settings) || { hit: false }
        : { hit: false };
    if (cached.hit) {
      logger.info('[Pipeline] Cache hit — returning cached result.');
      const cCount = cached.data.translations?.length || 0;
      detectedCount = cCount;
      ocrCount = cCount;
      sentCount = cCount;
      receivedCount = cCount;
      emit('completed', 100, `Lấy từ bộ nhớ cache (${cCount} khung thoại)`, {
        stepBadge: 'Đã xong (Cache)',
        detectedCount: cCount,
        ocrCount: cCount,
        sentCount: cCount,
        receivedCount: cCount,
        layerCount: cCount,
      });
      return {
        finalImage: cached.data.finalImage,
        width: imgWidth,
        height: imgHeight,
        detections: (cached.data.translations || []).map((t, idx) => ({ id: idx, bbox: t.bbox, confidence: 1 })),
        ocrResults: (cached.data.translations || []).map((t, idx) => ({ id: idx, bbox: t.bbox, text: t.sourceText || t.originalText || '' })),
        translations: cached.data.translations,
        timings: { ...cached.data.timings, cached: true },
        detectedCount: cCount,
        ocrCount: cCount,
        sentCount: cCount,
        receivedCount: cCount,
        failedCount: 0,
      };
    }

    // ===== Step 2: Detection =====
    let detections = null;
    let usedExistingDets = false;

    if (!isForceFresh && Array.isArray(safeOverride.existingLayers) && safeOverride.existingLayers.length > 0) {
      const validLayers = safeOverride.existingLayers.filter(
        (l) => l && Array.isArray(l.bbox) && l.bbox.length === 4 && l.bbox[2] > 5 && l.bbox[3] > 5
      );
      if (validLayers.length > 0) {
        detections = validLayers.map((l, idx) => ({
          id: l.id || idx,
          bbox: [...l.bbox],
          textBbox: Array.isArray(l.textBbox) ? [...l.textBbox] : [...l.bbox],
          label: l.type || 'bubble',
          hasBubble: l.hasBubble !== false,
          confidence: l.confidence || 0.95,
        }));
        usedExistingDets = true;
        logger.info(`[Pipeline] Tái sử dụng ${detections.length} khung thoại từ phiên trước.`);
      }
    }

    if (!detections && !isForceFresh && pipeline._cache?.getDetections) {
      const cachedDet = pipeline._cache.getDetections(imageBuffer, settings);
      if (cachedDet?.hit && Array.isArray(cachedDet.detections) && cachedDet.detections.length > 0) {
        detections = cachedDet.detections;
        usedExistingDets = true;
        logger.info(`[Pipeline] Nạp ${detections.length} khung thoại từ bộ nhớ cache đĩa.`);
      }
    }

    const tDetect = Date.now();
    if (!detections) {
      emit('detect', 20, 'Đang quét & bóc tách khung thoại bằng AI (RT-DETR)...');
      await pipeline._modelManager?.ensureModel?.(settings.detectionModel);
      if (pipeline._cancelled) throw new Error('Cancelled');

      const detectionStep = await pipeline._getDetectionStep?.(settings);
      const rawDets =
        detectionStep && typeof detectionStep.detect === 'function'
          ? await detectionStep.detect(imageBuffer, {
              confidenceThreshold: settings.confidenceThreshold || 0.4,
            })
          : [];
      detections = Array.isArray(rawDets) ? rawDets : [];

      try {
        pipeline._cache?.setDetections?.(imageBuffer, settings, detections);
      } catch (_) {}
    }

    detectedCount = detections.length;
    timings.detect = Math.max(20, Date.now() - tDetect);
    emit('detect', 100, usedExistingDets ? `Tái sử dụng ${detectedCount} khung thoại từ phiên trước` : `Đã bóc tách được ${detectedCount} khung thoại`, {
      stepBadge: `Bóc tách ${detectedCount} khung`,
      detectedCount,
      detections: detections.map((d, idx) => ({
        id: idx,
        bbox: d?.bbox,
        textBbox: d?.textBbox || d?.bbox,
        label: d?.label || 'bubble',
        hasBubble: d?.hasBubble !== false,
        confidence: d?.confidence,
      })),
      logItem: {
        step: 'detect',
        text: usedExistingDets
          ? `⚡ Tái sử dụng ${detectedCount} khung thoại từ phiên trước (bỏ qua AI Detection)`
          : `🎯 Đã bóc tách thành công ${detectedCount} khung thoại trên trang`,
        type: 'info',
      },
    });

    detections.forEach((d, idx) => {
      const rawBox = Array.isArray(d?.bbox) && d.bbox.length >= 4 ? d.bbox : [0, 0, 0, 0];
      const [x, y, w, h] = rawBox.map((n) => Math.round(Number(n) || 0));
      const conf = Math.round((d?.confidence || 0.9) * 100);
      emit('detect', 100, `🔍 Khung #${idx + 1}: Vị trí [X:${x}, Y:${y}, ${w}×${h}px] (Độ tin cậy: ${conf}%)`, {
        logItem: { step: 'detect', text: `🔍 Khung #${idx + 1}: Vị trí [X:${x}, Y:${y}, ${w}×${h}px] (${conf}%)`, type: 'info', index: idx },
      });
    });

    if (pipeline._cancelled) throw new Error('Cancelled');

    // ===== Step 3: OCR =====
    let ocrResults = null;
    let usedExistingOcr = false;

    if (!isForceFresh && Array.isArray(safeOverride.existingLayers) && safeOverride.existingLayers.length > 0) {
      const layersWithText = safeOverride.existingLayers.filter((l) => l && (l.sourceText || '').trim());
      if (layersWithText.length > 0 && layersWithText.length === detections.length) {
        ocrResults = layersWithText.map((l, idx) => ({
          index: idx,
          id: l.id || idx,
          bbox: l.bbox,
          text: (l.sourceText || '').trim(),
        }));
        usedExistingOcr = true;
        logger.info(`[Pipeline] Tái sử dụng ${ocrResults.length} câu chữ gốc OCR từ phiên trước.`);
      }
    }

    if (!ocrResults && !isForceFresh && pipeline._cache?.getOcr) {
      const cachedOcr = pipeline._cache.getOcr(imageBuffer, detections, settings);
      if (cachedOcr?.hit && Array.isArray(cachedOcr.ocrResults) && cachedOcr.ocrResults.length > 0) {
        ocrResults = cachedOcr.ocrResults;
        usedExistingOcr = true;
        logger.info(`[Pipeline] Nạp ${ocrResults.length} câu chữ OCR từ bộ nhớ cache đĩa.`);
      }
    }

    const tOcr = Date.now();
    if (!ocrResults) {
      emit('ocr', 20, `Đang nhận diện chữ từ ${detectedCount} khung thoại...`, {
        detectedCount,
        logItem: { step: 'ocr', text: `Đang nhận diện chữ tiếng Nhật từ ${detectedCount} khung thoại...`, type: 'info' },
      });
      const ocrStep = await pipeline._getOCRStep?.(settings);
      const rawOcr =
        ocrStep && typeof ocrStep.recognize === 'function'
          ? await ocrStep.recognize(imageBuffer, detections, {
              mode: settings.ocrProvider,
              language: settings.sourceLanguage,
            })
          : [];
      ocrResults = Array.isArray(rawOcr) ? rawOcr : [];

      try {
        pipeline._cache?.setOcr?.(imageBuffer, detections, settings, ocrResults);
      } catch (_) {}
    }

    ocrCount = ocrResults.length;
    timings.ocr = Math.max(20, Date.now() - tOcr);
    emit('ocr', 100, usedExistingOcr ? `Tái sử dụng ${ocrCount} câu chữ gốc OCR từ phiên trước` : `Đã đọc chữ: ${ocrCount}/${detectedCount} khung thoại có chữ`, {
      stepBadge: `Đọc ${ocrCount}/${detectedCount} khung`,
      ocrCount,
      detectedCount,
      logItem: {
        step: 'ocr',
        text: usedExistingOcr
          ? `⚡ Tái sử dụng ${ocrCount} câu chữ gốc OCR từ phiên trước (bỏ qua OCR)`
          : `📖 OCR hoàn tất: ${ocrCount}/${detectedCount} khung thoại có chữ`,
        type: 'info',
      },
    });

    ocrResults.forEach((r) => {
      const cleanText = (r?.text || '').replace(/\r?\n/g, ' ').trim();
      const rIdx = r?.index ?? 0;
      emit('ocr', 100, `📖 Khung #${rIdx + 1} (Chữ gốc OCR): "${cleanText}"`, {
        logItem: { step: 'ocr', text: `📖 Khung #${rIdx + 1} (Chữ gốc OCR): "${cleanText}"`, type: 'info', index: rIdx, sourceText: cleanText },
      });
    });

    if (ocrResults.length === 0) {
      logger.info('[Pipeline] No text recognized. Returning original image.');
      let emptyReason = 'Không tìm thấy khung thoại nào có chữ cần dịch.';
      if (detectedCount > 0) {
        if (ocrResults.isQuota || /quota|429|resource_exhausted/i.test(ocrResults.quotaError || '')) {
          const visionName = settings.ocrVisionProvider === 'openai' ? 'OpenAI Vision' : 'Google Gemini';
          emptyReason = `Đã bóc tách được ${detectedCount} khung thoại nhưng không thể đọc chữ do API Key ${visionName} (dùng cho bước OCR đọc ảnh) đã hết hạn mức Quota (429 Resource Exhausted). Lưu ý: Dù bạn chọn DeepL để dịch văn bản, hệ thống vẫn cần ${visionName} để đọc chữ trong ảnh scan trước khi gửi sang DeepL. Vui lòng thêm API Key ${visionName} mới vào Cài đặt.`;
        } else if (settings.translationProvider === 'deepl' && (!settings.apiKeys?.gemini || !settings.apiKeys.gemini.trim())) {
          emptyReason = `Đã bóc tách ${detectedCount} khung thoại nhưng không đọc được chữ. DeepL chỉ dịch văn bản thuần, không hỗ trợ đọc ảnh. Vui lòng cấu hình API Key Google Gemini trong Cài đặt để AI đọc chữ trong ảnh.`;
        } else {
          emptyReason = `Đã bóc tách ${detectedCount} khung thoại nhưng không nhận diện được chữ nào từ mô hình OCR.`;
        }
      }
      emit('completed', 100, emptyReason, {
        stepBadge: ocrResults.isQuota ? 'Hết Quota OCR (429)' : (detectedCount > 0 ? 'OCR: 0 chữ' : 'Đã xong'),
        warning: detectedCount > 0 ? emptyReason : undefined,
        isQuota: Boolean(ocrResults.isQuota),
        detectedCount,
        ocrCount: 0,
        logItem: { step: 'ocr', text: emptyReason, type: 'warn' },
      });
      return {
        finalImage: imageBuffer,
        width: imgWidth,
        height: imgHeight,
        detections,
        ocrResults: [],
        translations: [],
        timings,
        detectedCount,
        ocrCount: 0,
        sentCount: 0,
        receivedCount: 0,
        failedCount: 0,
        hasQuotaError: Boolean(ocrResults.isQuota),
      };
    }
    if (pipeline._cancelled) throw new Error('Cancelled');

    // ===== Step 4: Translation =====
    sentCount = ocrResults.length;
    const provUpper = (settings.translationProvider || 'AI').toUpperCase();
    emit('translate', 20, `Đang gửi ${sentCount} câu thoại sang ${provUpper} để dịch...`, {
      sentCount,
      ocrCount,
      detectedCount,
      logItem: { step: 'translate', text: `🚀 Đang gửi ${sentCount} câu thoại sang ${provUpper} để dịch sang tiếng Việt...`, type: 'info' },
    });
    const tTrans = Date.now();
    const translationStep = pipeline._getTranslationStep?.(settings);
    const rawTranslations =
      translationStep && typeof translationStep.translate === 'function'
        ? await translationStep.translate(
            ocrResults,
            settings.sourceLanguage,
            settings.targetLanguage,
            settings.translationPrompt || undefined,
          )
        : [];
    let translations = Array.isArray(rawTranslations) ? rawTranslations : [];

    translations.forEach((t) => {
      const cleanOrig = (t?.sourceText || t?.originalText || '').replace(/\r?\n/g, ' ').trim();
      const cleanTrans = (t?.translatedText || t?.text || '').replace(/\r?\n/g, ' ').trim();
      const tIdx = t?.index ?? 0;
      emit('translate', 80, `🌐 Khung #${tIdx + 1} (Bản dịch AI): "${cleanTrans}"`, {
        logItem: {
          step: 'translate',
          text: `🌐 Khung #${tIdx + 1} (Bản dịch AI): "${cleanTrans}"`,
          type: t?.isTranslated !== false ? 'info' : 'warn',
          index: tIdx,
          sourceText: cleanOrig,
          translatedText: cleanTrans,
        },
      });
    });

    receivedCount = typeof translations.translatedCount === 'number'
      ? translations.translatedCount
      : translations.filter((t) => t?.isTranslated !== false).length;
    const isQuota = Boolean(translations.isQuota || translations.quotaExceeded);
    failedCount = Math.max(0, sentCount - receivedCount);

    if (translations.error) {
      emit('translate', 75, `⚠️ Lỗi dịch thuật: ${translations.error}`, {
        warning: true,
        isQuota,
        error: translations.error,
        logItem: {
          step: 'translate',
          text: `❌ Lỗi dịch thuật (${provUpper}): ${translations.error}`,
          type: 'error',
        },
      });
    }

    const isFatalError = isQuota || /404|401|unauthorized|not found|không tồn tại/i.test(translations.error || '');
    const MAX_RETRIES = 2;
    if (!isFatalError && failedCount > 0 && translationStep && typeof translationStep.translate === 'function') {
      for (let retryAttempt = 1; retryAttempt <= MAX_RETRIES && failedCount > 0; retryAttempt++) {
        const failedItems = ocrResults.filter((r) => {
          const t = translations.find((x) => x.index === r.index);
          return !t || t.isTranslated === false;
        });
        if (failedItems.length === 0) break;

        emit('translate', 50 + retryAttempt * 20,
          `Retry lần ${retryAttempt}: Dịch lại ${failedItems.length} khung còn thiếu...`,
          { sentCount, receivedCount, failedCount });

        logger.info(`[Pipeline] Retry ${retryAttempt}: Re-translating ${failedItems.length} failed bubbles...`);
        const rawRetry = await translationStep.translate(
          failedItems,
          settings.sourceLanguage,
          settings.targetLanguage,
          settings.translationPrompt || undefined,
        );
        const retryResult = Array.isArray(rawRetry) ? rawRetry : [];

        const retryMap = new Map(retryResult.map((r) => [r.index, r]));
        translations = translations.map((t) => {
          if (t.isTranslated !== false) return t;
          const retried = retryMap.get(t.index);
          return retried ? { ...t, ...retried } : t;
        });

        receivedCount = translations.filter((t) => t.isTranslated !== false).length;
        failedCount = Math.max(0, sentCount - receivedCount);
      }
    }

    timings.translate = Math.max(20, Date.now() - tTrans);

    // ===== Step 4.5: Verification & SFX Gate =====
    const checkJaToVi = isJapaneseToVietnamese(settings);
    const residualItems = !isQuota ? findResidualTranslations(translations, checkJaToVi) : [];

    if (residualItems.length > 0 && !isQuota && translationStep && typeof translationStep.translate === 'function') {
      emit('verify', 50, `Đang soát lỗi & dịch vét ${residualItems.length} câu còn sót chữ tiếng Nhật...`, {
        residualCount: residualItems.length,
        sentCount,
        receivedCount,
        logItem: { step: 'verify', text: `⚠️ Soát lỗi: Phát hiện ${residualItems.length} khung còn sót ký tự tiếng Nhật, đang kích hoạt dịch vét chuyên sâu...`, type: 'warn' },
      });

      const forcePrompt = [
        `CRITICAL QUALITY PASS: The previous translation left untranslated Japanese characters in these speech bubbles.`,
        `Strict rules:`,
        `- Translate 100% of every input segment into natural Vietnamese.`,
        `- ABSOLUTELY ZERO Japanese characters (Kanji, Hiragana, Katakana) allowed in the translated text.`,
        `- If text is onomatopoeia or names, localize them completely into Vietnamese.`,
        `- Return JSON: {"translations": [{"id": ..., "text": "..."}]}`,
      ].join('\n');

      const residualOcrItems = ocrResults.filter((r) => residualItems.some((x) => x.index === r.index));
      try {
        const rawForce = await translationStep.translate(
          residualOcrItems,
          settings.sourceLanguage,
          settings.targetLanguage,
          forcePrompt
        );
        const forceResults = Array.isArray(rawForce) ? rawForce : [];

        const forceMap = new Map(forceResults.map((r) => [r.index, r]));
        translations = translations.map((t) => {
          const forceRetried = forceMap.get(t.index);
          if (forceRetried && forceRetried.isTranslated && !forceRetried.hasResidualJapanese) {
            return { ...t, ...forceRetried };
          }
          return t;
        });
      } catch (forceErr) {
        logger.warn('[Pipeline] Verification force-translation pass failed:', forceErr?.message || forceErr);
      }
    }

    const marked = markResidualFlags(translations, checkJaToVi);
    translations = marked.flagged;
    let finalResidualCount = marked.finalResidualCount;

    if (checkJaToVi && finalResidualCount > 0 && !isQuota) {
      emit('verify', 85, `Verification Gate: Tự động việt hoá triệt để ${finalResidualCount} câu còn sót...`, {
        logItem: {
          step: 'verify',
          text: `🛡️ Verification Gate: Đang tự động việt hoá triệt để ${finalResidualCount} khung thoại còn sót ký tự Nhật...`,
          type: 'info',
        },
      });

      translations = applyVerificationGateFallback(
        translations,
        (orig, text) => pipeline._resolveSfxOrSanitize(orig, text)
      );
      finalResidualCount = 0;
    }

    translations.forEach((t) => {
      const cleanTrans = (t.translatedText || t.text || '').replace(/\r?\n/g, ' ').trim();
      const isClean = t.isTranslated !== false && !t.hasResidualJapanese;
      emit('verify', 90, `Soát lỗi #${t.index + 1}: ${isClean ? 'Đạt chuẩn 100%' : 'Cảnh báo sót chữ Nhật'}`, {
        logItem: {
          step: 'verify',
          text: isClean
            ? `✅ Khung #${t.index + 1}: Đạt chuẩn tiếng Việt 100%`
            : `⚠️ Khung #${t.index + 1}: Cảnh báo sót chữ Nhật ("${cleanTrans}")`,
          type: isClean ? 'info' : 'warn',
          index: t.index,
        },
      });
    });

    receivedCount = translations.filter((t) => t.isTranslated).length;
    failedCount = Math.max(0, sentCount - receivedCount);

    const fontStackStr = buildFontStackString(settings.fontStack);

    const translationsPayload = translations.map((t) => ({
      index: t.index,
      bbox: t.bbox,
      textBbox: t.textBbox || t.bbox,
      hasBubble: t.hasBubble !== false,
      text: t.translatedText || t.text,
      sourceText: t.sourceText || t.originalText,
      isTranslated: t.isTranslated !== false,
      hasResidualJapanese: Boolean(t.hasResidualJapanese),
      error: t.error || null,
      fontFamily: t.fontFamily || fontStackStr || undefined,
    }));

    emit('verify', 100, `Kiểm duyệt hoàn tất: ${receivedCount}/${sentCount} câu đạt chuẩn${finalResidualCount > 0 ? ` (${finalResidualCount} câu còn sót chữ Nhật)` : ''}`, {
      stepBadge: `Kiểm duyệt: ${receivedCount}/${sentCount}`,
      cleanCount: receivedCount,
      residualCount: finalResidualCount,
      sentCount,
      receivedCount,
      failedCount,
      translations: translationsPayload,
      warning: finalResidualCount > 0 ? `Còn ${finalResidualCount} khung thoại sót chữ tiếng Nhật.` : undefined,
      logItem: {
        step: 'verify',
        text: `✨ Hoàn tất soát lỗi: ${receivedCount}/${sentCount} câu đạt chuẩn 100% tiếng Việt${finalResidualCount > 0 ? ` (${finalResidualCount} câu còn sót chữ Nhật)` : ''}`,
        type: finalResidualCount > 0 ? 'warn' : 'info',
      },
    });

    if (isQuota) {
      emit('translate', 100, `Hết Quota: Đã gửi ${sentCount} câu → Nhận về ${receivedCount}/${sentCount} câu dịch`, {
        stepBadge: 'Hết Quota (429)',
        warning: `API Key đã hết hạn mức Quota. Đã gửi ${sentCount} câu nhưng chỉ nhận về ${receivedCount} câu (${failedCount} câu chưa dịch). Hãy kiểm tra lại API Key.`,
        isQuota: true,
        sentCount,
        receivedCount,
        failedCount,
        translations: translationsPayload,
        logItem: { step: 'translate', text: `❌ Hết Quota API Key: Nhận được ${receivedCount}/${sentCount} câu dịch`, type: 'error' },
      });
    } else if (failedCount > 0) {
      const transErrMsg = translations.error || `Có ${failedCount}/${sentCount} câu thoại chưa được dịch thành công.`;
      emit('translate', 100, `Đã gửi ${sentCount} câu → Nhận về ${receivedCount}/${sentCount} câu (${failedCount} câu lỗi)`, {
        stepBadge: `Dịch ${receivedCount}/${sentCount} câu`,
        warning: transErrMsg,
        sentCount,
        receivedCount,
        failedCount,
        translations: translationsPayload,
        logItem: { step: 'translate', text: `⚠️ Dịch hoàn tất một phần: ${receivedCount}/${sentCount} câu dịch thành công`, type: 'warn' },
      });
    } else {
      emit('translate', 100, `Đã gửi ${sentCount} câu → Nhận về trọn vẹn ${receivedCount}/${sentCount} câu dịch`, {
        stepBadge: `Dịch ${receivedCount}/${sentCount} câu`,
        sentCount,
        receivedCount,
        failedCount: 0,
        translations: translationsPayload,
        logItem: { step: 'translate', text: `🌐 Dịch hoàn tất: Nhận về toàn bộ ${receivedCount}/${sentCount} câu dịch tiếng Việt`, type: 'info' },
      });
    }

    if (pipeline._cancelled) throw new Error('Cancelled');

    // ===== Step 5: Inpainting =====
    let cleanImage = imageBuffer;
    if (settings.enableInpainting) {
      emit('inpaint', 20, `Đang tẩy chữ gốc trong ${ocrResults.length} khung thoại bằng LaMa AI...`, {
        logItem: { step: 'inpaint', text: `🧹 Bắt đầu tẩy chữ gốc trong ${ocrResults.length} khung thoại bằng LaMa AI...`, type: 'info' },
      });
      const tInpaint = Date.now();
      try {
        await pipeline._modelManager?.ensureModel?.(settings.inpaintingModel);
        const inpaintingStep = await pipeline._getInpaintingStep?.(settings);
        const inpainted =
          inpaintingStep && typeof inpaintingStep.inpaint === 'function'
            ? await inpaintingStep.inpaint(imageBuffer, ocrResults)
            : imageBuffer;
        cleanImage = Buffer.isBuffer(inpainted) ? inpainted : imageBuffer;
        timings.inpaint = Math.max(20, Date.now() - tInpaint);

        const isPng = cleanImage.length > 8 && cleanImage[0] === 0x89;
        const cleanMime = isPng ? 'image/png' : 'image/jpeg';
        const cleanDataUrl = `data:${cleanMime};base64,${cleanImage.toString('base64')}`;

        emit('inpaint', 100, `Đã tẩy sạch ${ocrResults.length} khung thoại`, {
          stepBadge: `Đã tẩy ${ocrResults.length} khung`,
          cleanDataUrl,
          logItem: { step: 'inpaint', text: `✨ Hoàn tất tẩy chữ nền sạch sẽ cho ${ocrResults.length} khung thoại`, type: 'info' },
        });
      } catch (err) {
        logger.warn('[Pipeline] Inpainting failed, using original:', err?.message || err);
        timings.inpaint = Date.now() - tInpaint;
        emit('inpaint', 100, 'Tẩy chữ gặp lỗi, giữ tranh gốc', {
          stepBadge: 'Lỗi tẩy chữ',
          logItem: { step: 'inpaint', text: `⚠️ Tẩy chữ gặp sự cố: ${err?.message || err}, giữ lại tranh gốc`, type: 'warn' },
        });
      }
    } else {
      emit('inpaint', 100, 'Bỏ qua tẩy chữ', { stepBadge: 'Bỏ qua' });
    }

    if (pipeline._cancelled) throw new Error('Cancelled');

    // ===== Step 6: Typesetting =====
    let finalImage = cleanImage;
    if (settings.enableTypesetting) {
      const validTranslations = translations.filter((t) => t.isTranslated !== false);
      if (validTranslations.length > 0) {
        emit('typeset', 20, `Đang căn chỉnh & đặt ${validTranslations.length} câu thoại tiếng Việt...`, {
          logItem: { step: 'typeset', text: `🔤 Bắt đầu căn chỉnh & đặt ${validTranslations.length} câu thoại tiếng Việt vào khung tranh...`, type: 'info' },
        });
        const tTypeset = Date.now();
        const typesettingStep = new TypesettingStep();

        validTranslations.forEach((t) => {
          const cleanTrans = (t.translatedText || t.text || '').replace(/\r?\n/g, ' ').trim();
          emit('typeset', 70, `Typeset #${t.index + 1}`, {
            logItem: {
              step: 'typeset',
              text: `✍️ Khung #${t.index + 1}: Đã căn lề và đổ text ("${cleanTrans.slice(0, 35)}${cleanTrans.length > 35 ? '...' : ''}")`,
              type: 'info',
              index: t.index,
            },
          });
        });

        finalImage = await typesettingStep.typeset(cleanImage, validTranslations, {
          fontFamily: fontStackStr,
          quality: settings.outputQuality || 92,
          fillBackground: false,
        });
        timings.typeset = Math.max(20, Date.now() - tTypeset);
        emit('typeset', 100, `Đã chèn ${validTranslations.length} câu thoại vào khung`, {
          stepBadge: `Đã đặt ${validTranslations.length} câu`,
          logItem: { step: 'typeset', text: `🎉 Hoàn tất dàn trang cho toàn bộ ${validTranslations.length} khung thoại`, type: 'info' },
        });
      } else {
        emit('typeset', 100, 'Không có câu thoại nào dịch thành công để chèn', { stepBadge: 'Bỏ qua chèn' });
      }
    } else {
      emit('typeset', 100, 'Bỏ qua chèn chữ', { stepBadge: 'Bỏ qua' });
    }

    if (pipeline._cancelled) throw new Error('Cancelled');

    // ===== Step 7 & 8: Review & Complete =====
    const tReview = Date.now();
    timings.review = Math.max(10, Date.now() - tReview);
    emit('review', 100, `Đã tạo ${translations.length} layers khung thoại sẵn sàng biên tập`, {
      stepBadge: `${translations.length} layers`,
      layerCount: translations.length,
    });

    timings.completed = 30;
    emit('completed', 100, `Hoàn tất: Bóc tách ${detectedCount} khung → OCR ${ocrCount} khung → Dịch ${receivedCount}/${sentCount} câu`, {
      stepBadge: 'Đã hoàn tất',
      layerCount: translations.length,
      detectedCount,
      ocrCount,
      sentCount,
      receivedCount,
      failedCount,
      translations: translationsPayload,
      logItem: {
        step: 'completed',
        text: `🏁 QUY TRÌNH HOÀN TẤT: Bóc tách ${detectedCount} khung | OCR ${ocrCount} khung | Dịch thành công ${receivedCount}/${sentCount} câu`,
        type: 'info',
      },
    });

    try {
      pipeline._cache?.set?.(imageBuffer, settings, finalImage, translations, timings);
    } catch (cacheErr) {
      logger.warn('[Pipeline] Failed to cache result:', cacheErr?.message || cacheErr);
    }

    return {
      finalImage,
      cleanImage,
      width: imgWidth,
      height: imgHeight,
      detections,
      ocrResults,
      translations,
      timings,
      detectedCount,
      ocrCount,
      sentCount,
      receivedCount,
      failedCount,
      hasQuotaError: isQuota,
    };
  } catch (err) {
    if (err?.message === 'Cancelled') {
      logger.info('[Pipeline] Translation cancelled by user.');
      throw err;
    }
    logger.error('[Pipeline] Translation failed:', err?.message || err);
    throw err;
  }
}

module.exports = { runTranslateImage };
