/**
 * TranslatePipeline — Facade orchestrator running the manga translation pipeline:
 * Detection → OCR → Translation → Inpainting → Typesetting.
 */
const { ModelManager } = require('./ModelManager');
const { createProvider } = require('./providers/index');
const { TranslateCache } = require('./TranslateCache');
const DetectionStep = require('./pipeline/DetectionStep');
const OCRStep = require('./pipeline/OCRStep');
const TranslationStep = require('./pipeline/TranslationStep');
const InpaintingStep = require('./pipeline/InpaintingStep');
const { getOrt, resetOrt } = require('./pipeline/ortLoader');
const { resolveSfxOrSanitize } = require('./pipeline/verificationGate');
const { runTranslateImage } = require('./pipeline/singleImageOrchestrator');
const { runTranslateChapter } = require('./pipeline/chapterOrchestrator');
const {
  resolveOcrCloudProvider,
  runStandaloneDetection,
  runStandaloneOCR,
  runStandaloneTranslation,
  runStandaloneInpainting,
  runTranslateTextSegments,
} = require('./pipeline/studioStepRunners');

class TranslatePipeline {
  constructor() {
    this._modelManager = new ModelManager();
    this._cache = new TranslateCache();
    this._steps = {};
    this._cancelled = false;
  }

  /**
   * Dịch một ảnh.
   * @param {Buffer} imageBuffer
   * @param {object} [overrideSettings]
   * @param {(progress: object) => void} [onProgress]
   */
  async translateImage(imageBuffer, overrideSettings, onProgress) {
    return runTranslateImage(this, imageBuffer, overrideSettings, onProgress);
  }

  /**
   * Dịch batch ảnh (cả chapter).
   * @param {Array<{path: string, buffer: Buffer}>} images
   * @param {object} [overrideSettings]
   * @param {(progress: object) => void} [onProgress]
   */
  async translateChapter(images, overrideSettings, onProgress) {
    return runTranslateChapter(this, images, overrideSettings, onProgress);
  }

  /** Hủy pipeline đang chạy. */
  cancel() {
    this._cancelled = true;
  }

  // --- Lazy step initialization ---

  async _getDetectionStep(settings) {
    const safeSettings = settings && typeof settings === 'object' ? settings : {};
    if (!this._steps.detection) {
      const ortModule = getOrt();
      const modelPath = this._modelManager.getModelPath(safeSettings.detectionModel);
      this._steps.detection = new DetectionStep(ortModule, modelPath);
    }
    return this._steps.detection;
  }

  async _getOCRStep(settings) {
    const safeSettings = settings && typeof settings === 'object' ? settings : {};
    const ortModule = getOrt();
    const modelPaths = this._modelManager.isModelInstalled(safeSettings.ocrModel)
      ? this._modelManager.getModelPaths(safeSettings.ocrModel)
      : {};
    const cloudProvider = resolveOcrCloudProvider(safeSettings);
    return new OCRStep(ortModule, modelPaths, cloudProvider);
  }

  _getTranslationStep(settings) {
    const safeSettings = settings && typeof settings === 'object' ? settings : {};
    const provider = createProvider(safeSettings.translationProvider, safeSettings);
    return new TranslationStep(provider);
  }

  async _getInpaintingStep(settings) {
    const safeSettings = settings && typeof settings === 'object' ? settings : {};
    if (!this._steps.inpainting) {
      const ortModule = getOrt();
      const modelPath = this._modelManager.getModelPath(safeSettings.inpaintingModel);
      this._steps.inpainting = new InpaintingStep(ortModule, modelPath);
    }
    return this._steps.inpainting;
  }

  async runDetection(imageBuffer, overrideSettings = {}, onProgress = null) {
    return runStandaloneDetection(this, imageBuffer, overrideSettings, onProgress);
  }

  async runOCR(imageBuffer, detections = [], overrideSettings = {}, onProgress = null) {
    return runStandaloneOCR(this, imageBuffer, detections, overrideSettings, onProgress);
  }

  async runTranslation(segments = [], overrideSettings = {}, onProgress = null) {
    return runStandaloneTranslation(this, segments, overrideSettings, onProgress);
  }

  async runInpainting(imageBuffer, regions = [], overrideSettings = {}, onProgress = null) {
    return runStandaloneInpainting(this, imageBuffer, regions, overrideSettings, onProgress);
  }

  async translateTextSegments(segments, overrideSettings = {}) {
    return runTranslateTextSegments(this, segments, overrideSettings);
  }

  _resolveSfxOrSanitize(orig, currentText) {
    return resolveSfxOrSanitize(orig, currentText);
  }

  /** Release all loaded models. */
  async dispose() {
    const steps = Object.values(this._steps);
    this._steps = {};
    for (const step of steps) {
      if (step && typeof step.dispose === 'function') {
        try {
          await step.dispose();
        } catch {
          /* ensure remaining steps are disposed */
        }
      }
    }
  }
}

TranslatePipeline.getOrt = getOrt;
TranslatePipeline._resetOrt = resetOrt;

module.exports = TranslatePipeline;
