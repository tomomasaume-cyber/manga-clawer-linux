'use strict';

const sharp = require('sharp');
const logger = require('../../shared/logger');
const { loadSettings } = require('../TranslateSettings');
const {
  isJapaneseToVietnamese,
  findResidualTranslations,
  markResidualFlags,
  applyVerificationGateFallback,
} = require('./verificationGate');

async function runTranslateChapter(pipeline, images, overrideSettings, onProgress) {
  if (!pipeline || typeof pipeline !== 'object') {
    throw new Error('INVALID_PIPELINE');
  }
  pipeline._cancelled = false;
  const safeImages = Array.isArray(images) ? images : [];
  const safeOverride =
    overrideSettings && typeof overrideSettings === 'object' && !Array.isArray(overrideSettings)
      ? overrideSettings
      : {};
  const progressFn = typeof onProgress === 'function' ? onProgress : null;
  const settings = { ...loadSettings(), ...safeOverride };
  const total = safeImages.length;
  const timings = {
    load: 0,
    detect: 0,
    ocr: 0,
    translate: 0,
    inpaint: 0,
    typeset: 0,
    completed: 0,
  };

  let totalDetected = 0;
  let totalOcr = 0;
  let totalTranslated = 0;
  let totalFailed = 0;

  const emit = (step, percent, detail, extra = {}) => {
    if (progressFn) {
      progressFn({
        step,
        percent,
        detail,
        total,
        timings: { ...timings },
        detectedCount: totalDetected,
        ocrCount: totalOcr,
        sentCount: totalOcr,
        receivedCount: totalTranslated,
        translatedCount: totalTranslated,
        failedCount: totalFailed,
        ...extra,
      });
    }
  };

  if (total === 0) {
    const emptyResults = [];
    emptyResults.hasQuotaError = false;
    emptyResults.totalDetected = 0;
    emptyResults.totalOcr = 0;
    emptyResults.totalSent = 0;
    emptyResults.totalReceived = 0;
    emptyResults.totalTranslated = 0;
    emptyResults.totalFailed = 0;
    emit('completed', 100, 'Không có trang nào để dịch');
    return emptyResults;
  }

  try {
    // ===== Step 1: Load all page dimensions =====
    const tLoad = Date.now();
    emit('load', 20, `Đang nạp ${total} trang truyện...`);
    const allImageMetas = [];
    for (let i = 0; i < total; i++) {
      const img = safeImages[i] && typeof safeImages[i] === 'object' ? safeImages[i] : null;
      if (!img || !img.buffer) {
        allImageMetas.push({ width: 0, height: 0 });
        continue;
      }
      try {
        const m = await sharp(img.buffer).metadata();
        allImageMetas.push({ width: m.width || 0, height: m.height || 0 });
      } catch (_) {
        allImageMetas.push({ width: 0, height: 0 });
      }
    }
    timings.load = Math.max(20, Date.now() - tLoad);
    emit('load', 100, `Đã nạp ${total} trang`, { stepBadge: `Đã nạp ${total} trang` });

    // ===== Step 2: Detection =====
    emit('detect', 10, 'Khởi tạo mô hình AI quét khung thoại...', {
      logItem: { step: 'detect', text: `🔍 Khởi động mô hình AI phát hiện khung thoại (${settings.detectionModel})...`, type: 'info' },
    });
    const tDetect = Date.now();
    await pipeline._modelManager.ensureModel(settings.detectionModel);
    const detectionStep = await pipeline._getDetectionStep(settings);

    const isForceFresh = Boolean(safeOverride.forceFresh || settings.forceFresh);
    const allDetections = [];
    for (let i = 0; i < total; i++) {
      if (pipeline._cancelled) throw new Error('Cancelled');
      const img = safeImages[i] && typeof safeImages[i] === 'object' ? safeImages[i] : {};
      const p = Math.round(((i + 1) / total) * 100);
      let dets = null;
      let usedExistingDets = false;

      if (!isForceFresh && Array.isArray(img.layers) && img.layers.length > 0) {
        const validBoxLayers = img.layers.filter(
          (l) => l && Array.isArray(l.bbox) && l.bbox.length === 4 && l.bbox[2] > 5 && l.bbox[3] > 5
        );
        if (validBoxLayers.length > 0) {
          dets = validBoxLayers.map((l, lIdx) => ({
            id: l.id || lIdx,
            bbox: [...l.bbox],
            textBbox: Array.isArray(l.textBbox) ? [...l.textBbox] : [...l.bbox],
            label: l.type || 'bubble',
            hasBubble: l.hasBubble !== false,
            confidence: l.confidence || 0.95,
          }));
          usedExistingDets = true;
        }
      }

      if (!dets && !isForceFresh && img.buffer && pipeline._cache?.getDetections) {
        const cachedDet = pipeline._cache.getDetections(img.buffer, settings);
        if (cachedDet?.hit && Array.isArray(cachedDet.detections) && cachedDet.detections.length > 0) {
          dets = cachedDet.detections;
          usedExistingDets = true;
        }
      }

      if (!dets) {
        if (img.buffer && detectionStep && typeof detectionStep.detect === 'function') {
          emit('detect', p, `Quét khung thoại: Trang ${i + 1}/${total} (đã bóc tách ${totalDetected} khung)...`, {
            imageIndex: i,
            detectedCount: totalDetected,
          });
          const rawDets = await detectionStep.detect(img.buffer, {
            confidenceThreshold: settings.confidenceThreshold || 0.4,
          });
          dets = Array.isArray(rawDets) ? rawDets : [];
          try {
            pipeline._cache?.setDetections?.(img.buffer, settings, dets);
          } catch (_) {}
        } else {
          dets = [];
        }
      }

      totalDetected += dets.length;
      allDetections.push(dets);

      dets.forEach((d, idx) => {
        const b = d?.bbox || [0, 0, 0, 0];
        const w = Math.round(b[2] || 0);
        const h = Math.round(b[3] || 0);
        const conf = typeof d?.confidence === 'number' ? Math.round(d.confidence * 100) : 100;
        emit('detect', p, `Khung #${idx + 1} (Trang ${i + 1}): Vị trí [X:${Math.round(b[0] || 0)}, Y:${Math.round(b[1] || 0)}, ${w}×${h}px] (${conf}%)`, {
          imageIndex: i,
          detectedCount: totalDetected,
          logItem: {
            step: 'detect',
            text: `🔍 Khung #${idx + 1} (Trang ${i + 1}): Vị trí [X:${Math.round(b[0] || 0)}, Y:${Math.round(b[1] || 0)}, ${w}×${h}px] (${conf}%)`,
            type: 'info',
            index: idx,
            pageIndex: i,
            bbox: d?.bbox,
            confidence: d?.confidence,
          },
        });
      });

      emit('detect', p, `Trang ${i + 1}/${total}: ${usedExistingDets ? `Tái sử dụng ${dets.length} khung thoại` : `Tìm thấy ${dets.length} khung thoại`}`, {
        imageIndex: i,
        detectedCount: totalDetected,
        logItem: {
          step: 'detect',
          text: usedExistingDets
            ? `⚡ Trang ${i + 1}/${total}: Tái sử dụng ${dets.length} khung thoại từ phiên trước (bỏ qua AI Detection)`
            : `🎯 Trang ${i + 1}/${total}: Bóc tách thành công ${dets.length} khung thoại`,
          type: 'info',
          pageIndex: i,
        },
      });

      emit('page_step_done', p, `Đã bóc tách trang ${i + 1}/${total}`, {
        step: 'detect',
        pageIndex: i,
        path: img.path || `page_${i}`,
        detections: dets,
      });
    }
    timings.detect = Math.max(20, Date.now() - tDetect);
    emit('detect', 100, `Đã bóc tách ${totalDetected} khung thoại (${total} trang)`, {
      stepBadge: `Bóc tách ${totalDetected} khung`,
      detectedCount: totalDetected,
      logItem: { step: 'detect', text: `🏁 Bóc tách hoàn tất: ${totalDetected} khung thoại trên toàn bộ ${total} trang`, type: 'info' },
    });

    // ===== Step 3: OCR =====
    emit('ocr', 10, 'Khởi tạo OCR bóc tách chữ...', {
      logItem: { step: 'ocr', text: `📖 Khởi động mô hình OCR nhận diện chữ (${settings.ocrProvider === 'local' ? 'Manga-OCR Local' : 'Cloud Vision'})...`, type: 'info' },
    });
    const tOcr = Date.now();
    const ocrStep = await pipeline._getOCRStep(settings);

    const allOcrResults = [];
    for (let i = 0; i < total; i++) {
      if (pipeline._cancelled) throw new Error('Cancelled');
      const img = safeImages[i] && typeof safeImages[i] === 'object' ? safeImages[i] : {};
      const p = Math.round(((i + 1) / total) * 100);
      let ocrRes = null;
      let usedExistingOcr = false;

      if (!isForceFresh && Array.isArray(img.layers) && img.layers.length > 0) {
        const layersWithText = img.layers.filter((l) => l && (l.sourceText || '').trim());
        if (layersWithText.length > 0 && layersWithText.length === allDetections[i].length) {
          ocrRes = layersWithText.map((l, lIdx) => ({
            index: lIdx,
            id: l.id || lIdx,
            bbox: l.bbox,
            text: (l.sourceText || '').trim(),
          }));
          usedExistingOcr = true;
        }
      }

      if (!ocrRes && !isForceFresh && img.buffer && pipeline._cache?.getOcr) {
        const cachedOcr = pipeline._cache.getOcr(img.buffer, allDetections[i], settings);
        if (cachedOcr?.hit && Array.isArray(cachedOcr.ocrResults) && cachedOcr.ocrResults.length > 0) {
          ocrRes = cachedOcr.ocrResults;
          usedExistingOcr = true;
        }
      }

      if (!ocrRes) {
        if (img.buffer && ocrStep && typeof ocrStep.recognize === 'function') {
          emit('ocr', p, `Đọc chữ OCR: Trang ${i + 1}/${total} (đã đọc ${totalOcr}/${totalDetected} khung)...`, {
            imageIndex: i,
            ocrCount: totalOcr,
            detectedCount: totalDetected,
          });
          const rawOcr = await ocrStep.recognize(img.buffer, allDetections[i], {
            mode: settings.ocrProvider,
            language: settings.sourceLanguage,
          });
          ocrRes = Array.isArray(rawOcr) ? rawOcr : [];
          try {
            pipeline._cache?.setOcr?.(img.buffer, allDetections[i], settings, ocrRes);
          } catch (_) {}
        } else {
          ocrRes = [];
        }
      }

      totalOcr += ocrRes.length;
      allOcrResults.push(ocrRes);

      ocrRes.forEach((r) => {
        const cleanText = (r?.text || '').replace(/\r?\n/g, ' ').trim();
        const rIdx = r?.index ?? 0;
        emit('ocr', p, `Khung #${rIdx + 1} (Trang ${i + 1}): "${cleanText}"`, {
          imageIndex: i,
          ocrCount: totalOcr,
          detectedCount: totalDetected,
          logItem: {
            step: 'ocr',
            text: `📖 Khung #${rIdx + 1} (Trang ${i + 1}): "${cleanText}"`,
            type: 'info',
            index: rIdx,
            pageIndex: i,
            sourceText: cleanText,
          },
        });
      });

      emit('ocr', p, `Trang ${i + 1}/${total}: ${usedExistingOcr ? `Tái sử dụng ${ocrRes.length} câu OCR` : `Nhận diện ${ocrRes.length} khung có chữ`}`, {
        imageIndex: i,
        ocrCount: totalOcr,
        detectedCount: totalDetected,
        logItem: {
          step: 'ocr',
          text: usedExistingOcr
            ? `⚡ Trang ${i + 1}/${total}: Tái sử dụng ${ocrRes.length} câu chữ gốc OCR từ phiên trước (bỏ qua OCR)`
            : `📖 Trang ${i + 1}/${total}: Nhận diện chữ thành công trên ${ocrRes.length} khung thoại`,
          type: 'info',
          pageIndex: i,
        },
      });

      emit('page_step_done', p, `Đã đọc chữ trang ${i + 1}/${total}`, {
        step: 'ocr',
        pageIndex: i,
        path: img.path || `page_${i}`,
        ocrResults: ocrRes,
      });
    }
    timings.ocr = Math.max(20, Date.now() - tOcr);
    emit('ocr', 100, `Đã đọc chữ: ${totalOcr}/${totalDetected} khung thoại có chữ (${total} trang)`, {
      stepBadge: `Đọc ${totalOcr}/${totalDetected} khung`,
      ocrCount: totalOcr,
      detectedCount: totalDetected,
      logItem: { step: 'ocr', text: `📖 OCR hoàn tất: Đọc được chữ trên ${totalOcr}/${totalDetected} khung thoại`, type: 'info' },
    });

    const ocrHasQuota = allOcrResults.some((r) => r?.isQuota);
    if (totalOcr === 0) {
      logger.info('[Pipeline] No text recognized across all pages.');
      let emptyReason = 'Không tìm thấy khung thoại nào có chữ cần dịch.';
      if (totalDetected > 0) {
        if (ocrHasQuota) {
          const visionName = settings.ocrVisionProvider === 'openai' ? 'OpenAI Vision' : 'Google Gemini';
          emptyReason = `Đã bóc tách ${totalDetected} khung thoại (${total} trang) nhưng không đọc được chữ do API Key ${visionName} (dùng cho bước OCR đọc ảnh) đã hết hạn mức Quota (429 Resource Exhausted). Lưu ý: Dù bạn chọn DeepL để dịch văn bản, hệ thống vẫn cần ${visionName} để đọc chữ trong ảnh scan trước khi gửi sang DeepL. Vui lòng thêm API Key ${visionName} mới vào Cài đặt.`;
        } else if (settings.translationProvider === 'deepl' && (!settings.apiKeys?.gemini || !settings.apiKeys.gemini.trim())) {
          emptyReason = `Đã bóc tách ${totalDetected} khung thoại (${total} trang) nhưng không đọc được chữ. DeepL chỉ dịch văn bản thuần, không hỗ trợ đọc ảnh. Vui lòng cấu hình API Key Google Gemini trong Cài đặt để AI đọc chữ trong ảnh.`;
        } else {
          emptyReason = `Đã bóc tách ${totalDetected} khung thoại (${total} trang) nhưng không nhận diện được chữ nào từ mô hình OCR.`;
        }
      }
      emit('completed', 100, emptyReason, {
        stepBadge: ocrHasQuota ? 'Hết Quota OCR (429)' : (totalDetected > 0 ? 'OCR: 0 chữ' : 'Đã xong'),
        warning: totalDetected > 0 ? emptyReason : undefined,
        isQuota: ocrHasQuota,
        detectedCount: totalDetected,
        ocrCount: 0,
      });
    }

    // ===== Step 4: Translation =====
    const provUpper = (settings.translationProvider || 'AI').toUpperCase();
    emit('translate', 10, `Gửi ${totalOcr} câu thoại sang ${provUpper} để dịch...`, {
      sentCount: totalOcr,
      ocrCount: totalOcr,
      detectedCount: totalDetected,
      logItem: { step: 'translate', text: `🚀 Bắt đầu gửi ${totalOcr} câu thoại sang ${provUpper} để dịch sang tiếng Việt...`, type: 'info' },
    });
    const tTrans = Date.now();
    const translationStep = await pipeline._getTranslationStep(settings);

    const allTranslations = [];
    let chapterHasQuotaError = Boolean(ocrHasQuota);
    const checkJaToVi = isJapaneseToVietnamese(settings);

    for (let i = 0; i < total; i++) {
      if (pipeline._cancelled) throw new Error('Cancelled');
      const img = safeImages[i] && typeof safeImages[i] === 'object' ? safeImages[i] : {};
      const p = Math.round(((i + 1) / total) * 100);
      const pageOcr = allOcrResults[i] || [];
      let trans = [];
      let usedExistingTrans = false;

      if (!isForceFresh && Array.isArray(img.layers) && img.layers.length > 0) {
        const validTransLayers = img.layers.filter((l) => l && (l.text || '').trim() && l.isTranslated);
        if (validTransLayers.length > 0 && validTransLayers.length === pageOcr.length) {
          trans = validTransLayers.map((l, lIdx) => ({
            index: lIdx,
            id: l.id || lIdx,
            bbox: l.bbox,
            textBbox: l.textBbox || l.bbox,
            sourceText: l.sourceText || '',
            translatedText: l.text || '',
            text: l.text || '',
            isTranslated: true,
            hasResidualJapanese: false,
          }));
          usedExistingTrans = true;
        }
      }

      if (pageOcr.length > 0 && !usedExistingTrans && translationStep && typeof translationStep.translate === 'function') {
        emit('translate', p, `Dịch văn bản: Trang ${i + 1}/${total} (${pageOcr.length} câu)...`, {
          imageIndex: i,
          translatedCount: totalTranslated,
          ocrCount: totalOcr,
          logItem: { step: 'translate', text: `🌐 Trang ${i + 1}/${total}: Đang gửi ${pageOcr.length} câu thoại sang ${provUpper}...`, type: 'info', pageIndex: i },
        });
        const rawTrans = await translationStep.translate(
          pageOcr,
          settings.sourceLanguage,
          settings.targetLanguage,
          settings.translationPrompt || undefined,
        );
        trans = Array.isArray(rawTrans) ? rawTrans : [];
        if (trans.isQuota || trans.quotaExceeded) {
          chapterHasQuotaError = true;
        }

        if (trans.error) {
          emit('translate', p, `⚠️ Trang ${i + 1}: ${trans.error}`, {
            imageIndex: i,
            warning: true,
            error: trans.error,
            logItem: {
              step: 'translate',
              text: `❌ Trang ${i + 1} (${provUpper}): ${trans.error}`,
              type: 'error',
              pageIndex: i,
            },
          });
        }

        trans.forEach((t) => {
          const cleanOrig = (t?.sourceText || t?.originalText || '').replace(/\r?\n/g, ' ').trim();
          const cleanTrans = (t?.translatedText || t?.text || '').replace(/\r?\n/g, ' ').trim();
          const tIdx = t?.index ?? 0;
          emit('translate', p, `Khung #${tIdx + 1} (Trang ${i + 1}): "${cleanTrans}"`, {
            imageIndex: i,
            translatedCount: totalTranslated,
            ocrCount: totalOcr,
            logItem: {
              step: 'translate',
              text: `🌐 Khung #${tIdx + 1} (Trang ${i + 1}): "${cleanTrans}"`,
              type: t?.isTranslated !== false ? 'info' : 'warn',
              index: tIdx,
              pageIndex: i,
              sourceText: cleanOrig,
              translatedText: cleanTrans,
            },
          });
        });

        const residualItems = findResidualTranslations(trans, checkJaToVi);
        if (residualItems.length > 0 && !chapterHasQuotaError) {
          emit('verify', p, `Trang ${i + 1}: Đang soát lỗi & dịch vét ${residualItems.length} câu còn sót chữ tiếng Nhật...`, {
            imageIndex: i,
            residualCount: residualItems.length,
            logItem: {
              step: 'verify',
              text: `⚠️ Trang ${i + 1}: Phát hiện ${residualItems.length} khung còn sót ký tự tiếng Nhật/Hoa, đang kích hoạt dịch vét chuyên sâu...`,
              type: 'warn',
              pageIndex: i,
            },
          });

          const forcePrompt = [
            `CRITICAL QUALITY PASS: The previous translation left untranslated Japanese/Chinese characters in these speech bubbles.`,
            `Strict rules:`,
            `- Dịch 100% tất cả các câu sang TIẾNG VIỆT tự nhiên, thuần Việt.`,
            `- TUYỆT ĐỐI KHÔNG để sót bất kỳ chữ Hán (Kanji/Hanzi), Hiragana, Katakana nào.`,
            `- Với tên riêng hay từ tượng thanh, hãy phiên âm sang tiếng Việt (VD: 直樹 -> Naoki).`,
            `- Return JSON format: {"translations": [{"id": ..., "text": "..."}]}`,
          ].join('\n');

          const residualOcrItems = pageOcr.filter((r) => residualItems.some((x) => x.index === r.index));
          try {
            const rawForce = await translationStep.translate(
              residualOcrItems,
              settings.sourceLanguage,
              settings.targetLanguage,
              forcePrompt
            );
            const forceResults = Array.isArray(rawForce) ? rawForce : [];
            const forceMap = new Map(forceResults.map((r) => [r.index, r]));
            trans = trans.map((t) => {
              const forceRetried = forceMap.get(t.index);
              if (forceRetried && forceRetried.isTranslated && !forceRetried.hasResidualJapanese) {
                return { ...t, ...forceRetried };
              }
              return t;
            });
          } catch (forceErr) {
            logger.warn(`[Pipeline] Chapter page ${i + 1} verification force-translation pass failed:`, forceErr?.message || forceErr);
          }
        }

        const markedPage = markResidualFlags(trans, checkJaToVi);
        trans = markedPage.flagged;

        const chapterPageResidualCount = trans.filter((t) => t.hasResidualJapanese || !t.isTranslated).length;
        if (checkJaToVi && chapterPageResidualCount > 0 && !chapterHasQuotaError) {
          emit('verify', p, `Trang ${i + 1}: Verification Gate tự động việt hoá ${chapterPageResidualCount} câu còn sót...`, {
            imageIndex: i,
            logItem: {
              step: 'verify',
              text: `🛡️ Trang ${i + 1}: Verification Gate đang tự động việt hoá triệt để ${chapterPageResidualCount} khung thoại còn sót chữ Nhật...`,
              type: 'info',
              pageIndex: i,
            },
          });

          trans = applyVerificationGateFallback(
            trans,
            (orig, text) => pipeline._resolveSfxOrSanitize(orig, text)
          );
        }

        trans.forEach((t) => {
          const cleanTrans = (t.translatedText || t.text || '').replace(/\r?\n/g, ' ').trim();
          const isClean = t.isTranslated !== false && !t.hasResidualJapanese;
          emit('verify', p, `Soát lỗi #${t.index + 1} (Trang ${i + 1}): ${isClean ? 'Đạt chuẩn 100%' : 'Cảnh báo sót chữ Nhật'}`, {
            imageIndex: i,
            logItem: {
              step: 'verify',
              text: isClean
                ? `✅ Khung #${t.index + 1} (Trang ${i + 1}): Đạt chuẩn tiếng Việt 100%`
                : `⚠️ Khung #${t.index + 1} (Trang ${i + 1}): Cảnh báo sót chữ Nhật ("${cleanTrans}")`,
              type: isClean ? 'info' : 'warn',
              index: t.index,
              pageIndex: i,
            },
          });
        });
      }

      const pageTranslated = typeof trans.translatedCount === 'number'
        ? trans.translatedCount
        : trans.filter((t) => t.isTranslated !== false).length;
      totalTranslated += pageTranslated;
      totalFailed += Math.max(0, pageOcr.length - pageTranslated);
      allTranslations.push(trans);

      emit('translate', p, `Trang ${i + 1}/${total}: Dịch được ${pageTranslated}/${pageOcr.length} câu`, {
        imageIndex: i,
        translatedCount: totalTranslated,
        ocrCount: totalOcr,
        logItem: { step: 'translate', text: `🌐 Trang ${i + 1}/${total}: Dịch xong ${pageTranslated}/${pageOcr.length} câu thoại`, type: 'info', pageIndex: i },
      });

      emit('page_step_done', p, `Đã dịch trang ${i + 1}/${total}`, {
        step: 'translate',
        pageIndex: i,
        path: img.path || `page_${i}`,
        translations: trans,
      });
    }
    timings.translate = Math.max(20, Date.now() - tTrans);

    if (chapterHasQuotaError) {
      emit('translate', 100, `Hết Quota (429): Dịch được ${totalTranslated}/${totalOcr} câu thoại`, {
        stepBadge: 'Hết Quota (429)',
        warning: `API Key đã hết hạn mức Quota (429). Có ${totalFailed} câu thoại chưa được dịch trọn vẹn. Hãy thêm API Key mới.`,
        isQuota: true,
        translatedCount: totalTranslated,
        ocrCount: totalOcr,
        failedCount: totalFailed,
        logItem: { step: 'translate', text: `❌ Hết Quota API Key: Dịch được ${totalTranslated}/${totalOcr} câu thoại`, type: 'error' },
      });
    } else if (totalFailed > 0) {
      emit('translate', 100, `Đã dịch ${totalTranslated}/${totalOcr} câu (${totalFailed} câu chưa dịch)`, {
        stepBadge: `Dịch ${totalTranslated}/${totalOcr}`,
        warning: `Có ${totalFailed}/${totalOcr} câu thoại chưa dịch được sang Tiếng Việt.`,
        translatedCount: totalTranslated,
        ocrCount: totalOcr,
        failedCount: totalFailed,
        logItem: { step: 'translate', text: `⚠️ Dịch hoàn tất một phần: ${totalTranslated}/${totalOcr} câu dịch thành công`, type: 'warn' },
      });
    } else {
      emit('translate', 100, `Đã dịch toàn bộ ${totalTranslated}/${totalOcr} câu thoại`, {
        stepBadge: `Đã dịch ${totalTranslated}/${totalOcr}`,
        translatedCount: totalTranslated,
        ocrCount: totalOcr,
        failedCount: 0,
        logItem: { step: 'translate', text: `🌐 Dịch hoàn tất: Nhận về toàn bộ ${totalTranslated}/${totalOcr} câu thoại tiếng Việt`, type: 'info' },
      });
    }

    // ===== Step 5: Inpainting =====
    const allCleanImages = [];
    if (settings.enableInpainting) {
      emit('inpaint', 10, 'Khởi tạo mô hình tẩy chữ LaMa AI...', {
        logItem: { step: 'inpaint', text: `🧹 Khởi động mô hình tẩy chữ LaMa AI (${settings.inpaintingModel})...`, type: 'info' },
      });
      const tInpaint = Date.now();
      await pipeline._modelManager.ensureModel(settings.inpaintingModel);
      const inpaintingStep = await pipeline._getInpaintingStep(settings);

      for (let i = 0; i < total; i++) {
        if (pipeline._cancelled) throw new Error('Cancelled');
        const img = safeImages[i] && typeof safeImages[i] === 'object' ? safeImages[i] : {};
        const p = Math.round(((i + 1) / total) * 100);
        emit('inpaint', p, `Tẩy chữ: Trang ${i + 1}/${total}...`, {
          imageIndex: i,
          logItem: { step: 'inpaint', text: `🧹 Trang ${i + 1}/${total}: Bắt đầu tẩy sạch chữ gốc bằng LaMa AI...`, type: 'info', pageIndex: i },
        });
        let clean = img.buffer || null;
        if (img.buffer && allOcrResults[i].length > 0 && inpaintingStep && typeof inpaintingStep.inpaint === 'function') {
          try {
            clean = await inpaintingStep.inpaint(img.buffer, allOcrResults[i]);
          } catch (err) {
            logger.warn(`[Pipeline] Inpainting failed on image ${i}:`, err?.message || err);
          }
        }
        allCleanImages.push(clean);

        const pageTrans = allTranslations[i] || [];
        const pageOcr = allOcrResults[i] || [];
        const pageTranslatedCount = typeof pageTrans.translatedCount === 'number'
          ? pageTrans.translatedCount
          : pageTrans.filter((t) => t.isTranslated !== false).length;

        emit('page_done', p, `Hoàn tất xử lý trang ${i + 1}/${total}`, {
          pageIndex: i,
          pageResult: {
            path: img.path || `page_${i}`,
            width: allImageMetas[i]?.width || 0,
            height: allImageMetas[i]?.height || 0,
            cleanImage: clean,
            translations: pageTrans,
            detections: allDetections[i] || [],
            ocrResults: pageOcr,
            hasQuotaError: Boolean(pageTrans.isQuota || pageTrans.quotaExceeded),
            translatedCount: pageTranslatedCount,
            totalCount: pageOcr.length,
            failedCount: Math.max(0, pageOcr.length - pageTranslatedCount),
          },
        });
      }
      timings.inpaint = Math.max(20, Date.now() - tInpaint);
      emit('inpaint', 100, `Đã tẩy sạch ${total} trang`, {
        stepBadge: `Đã tẩy ${total} trang`,
        logItem: { step: 'inpaint', text: `✨ Tẩy sạch chữ gốc hoàn tất trên toàn bộ ${total} trang`, type: 'info' },
      });
    } else {
      for (let i = 0; i < total; i++) {
        const img = safeImages[i] && typeof safeImages[i] === 'object' ? safeImages[i] : {};
        allCleanImages.push(img.buffer || null);
        const pageTrans = allTranslations[i] || [];
        const pageOcr = allOcrResults[i] || [];
        const pageTranslatedCount = typeof pageTrans.translatedCount === 'number'
          ? pageTrans.translatedCount
          : pageTrans.filter((t) => t.isTranslated !== false).length;

        emit('page_done', Math.round(((i + 1) / total) * 100), `Hoàn tất xử lý trang ${i + 1}/${total}`, {
          pageIndex: i,
          pageResult: {
            path: img.path || `page_${i}`,
            width: allImageMetas[i]?.width || 0,
            height: allImageMetas[i]?.height || 0,
            cleanImage: img.buffer || null,
            translations: pageTrans,
            detections: allDetections[i] || [],
            ocrResults: pageOcr,
            hasQuotaError: Boolean(pageTrans.isQuota || pageTrans.quotaExceeded),
            translatedCount: pageTranslatedCount,
            totalCount: pageOcr.length,
            failedCount: Math.max(0, pageOcr.length - pageTranslatedCount),
          },
        });
      }
      emit('inpaint', 100, 'Bỏ qua tẩy chữ', { stepBadge: 'Bỏ qua' });
    }

    // ===== Step 6: Prepare Text Layers =====
    const results = [];
    const tTypeset = Date.now();
    emit('typeset', 10, 'Chuẩn bị các layer thoại cho Studio...', {
      logItem: { step: 'typeset', text: '🎨 Đang tạo các Layer thoại tiếng Việt sẵn sàng biên tập cho Studio...', type: 'info' },
    });

    for (let i = 0; i < total; i++) {
      if (pipeline._cancelled) throw new Error('Cancelled');
      const img = safeImages[i] && typeof safeImages[i] === 'object' ? safeImages[i] : {};
      const p = Math.round(((i + 1) / total) * 100);
      emit('typeset', p, `Chuẩn bị Layer: Trang ${i + 1}/${total}...`, {
        imageIndex: i,
        logItem: { step: 'typeset', text: `🎨 Trang ${i + 1}/${total}: Nạp ${allTranslations[i]?.length || 0} layer thoại lên Canvas`, type: 'info', pageIndex: i },
      });

      const pageTrans = allTranslations[i] || [];
      const pageOcr = allOcrResults[i] || [];
      const pageTranslatedCount = typeof pageTrans.translatedCount === 'number'
        ? pageTrans.translatedCount
        : pageTrans.filter((t) => t.isTranslated !== false).length;

      results.push({
        path: img.path || `page_${i}`,
        width: allImageMetas[i]?.width || 0,
        height: allImageMetas[i]?.height || 0,
        cleanImage: allCleanImages[i] || null,
        translations: pageTrans,
        detections: allDetections[i] || [],
        ocrResults: pageOcr,
        hasQuotaError: Boolean(pageTrans.isQuota || pageTrans.quotaExceeded),
        translatedCount: pageTranslatedCount,
        totalCount: pageOcr.length,
        failedCount: Math.max(0, pageOcr.length - pageTranslatedCount),
      });
    }
    timings.typeset = Math.max(10, Date.now() - tTypeset);
    emit('typeset', 100, `Đã chuẩn bị ${totalTranslated} layer thoại (${total} trang)`, {
      stepBadge: `Sẵn sàng ${totalTranslated} layers`,
      logItem: { step: 'typeset', text: `🎨 Dàn trang hoàn tất: Sẵn sàng ${totalTranslated} layer thoại trên ${total} trang`, type: 'info' },
    });

    // ===== Step 7 & 8: Review & Complete =====
    const totalLayers = allTranslations.reduce((acc, t) => acc + (t?.length || 0), 0);
    const tReview = Date.now();
    timings.review = Math.max(10, Date.now() - tReview);
    emit('review', 100, `Đã tạo ${totalLayers} layers trên ${total} trang sẵn sàng biên tập`, {
      stepBadge: `${totalLayers} layers (${total} trang)`,
      layerCount: totalLayers,
    });

    timings.completed = 50;
    emit('completed', 100, `Hoàn tất ${total} trang: Bóc tách ${totalDetected} khung → OCR ${totalOcr} khung → Dịch ${totalTranslated}/${totalOcr} câu`, {
      stepBadge: 'Đã hoàn tất',
      imageIndex: total,
      total,
      layerCount: totalLayers,
      detectedCount: totalDetected,
      ocrCount: totalOcr,
      sentCount: totalOcr,
      receivedCount: totalTranslated,
      failedCount: totalFailed,
      logItem: {
        step: 'completed',
        text: `🎉 Hoàn tất dịch toàn bộ ${total} trang! Bóc tách ${totalDetected} khung → Đọc ${totalOcr} câu → Dịch thành công ${totalTranslated}/${totalOcr} câu thoại tiếng Việt.`,
        type: 'info',
      },
    });

    results.hasQuotaError = chapterHasQuotaError;
    results.totalDetected = totalDetected;
    results.totalOcr = totalOcr;
    results.totalSent = totalOcr;
    results.totalReceived = totalTranslated;
    results.totalTranslated = totalTranslated;
    results.totalFailed = totalFailed;

    return results;
  } catch (err) {
    if (err?.message === 'Cancelled') {
      logger.info('[Pipeline] Chapter translation cancelled by user.');
      throw err;
    }
    logger.error('[Pipeline] Chapter translation failed:', err?.message || err);
    throw err;
  }
}

module.exports = { runTranslateChapter };
