/**
 * IPC handlers facade for Manga Translation Pipeline.
 * Delegates to domain modules under electron/ipc/translate/.
 */
const { ModelManager } = require('../lib/translate/ModelManager');
const TranslatePipeline = require('../lib/translate/TranslatePipeline');
const { createWindowHelpers } = require('./translate/helpers');
const { registerProvidersIpc } = require('./translate/providersIpc');
const { registerModelsIpc } = require('./translate/modelsIpc');
const { registerPipelineIpc } = require('./translate/pipelineIpc');
const { registerExportAndFilesIpc } = require('./translate/exportAndFilesIpc');
const { registerSessionAndAutoIpc } = require('./translate/sessionAndAutoIpc');

let pipeline = null;
let modelManager = null;
let autoProcessor = null;

function getModelManager() {
  if (!modelManager) modelManager = new ModelManager();
  return modelManager;
}

function getPipeline() {
  if (!pipeline) pipeline = new TranslatePipeline();
  return pipeline;
}

function getActivePipeline() {
  return pipeline;
}

function disposePipeline() {
  if (pipeline) {
    pipeline.dispose().catch(() => {});
    pipeline = null;
  }
}

function registerTranslateIpc(ipc_context) {
  const { getMainWindow, getWebContents } = createWindowHelpers(ipc_context);
  const runtime = {
    ipc_context,
    getModelManager,
    getPipeline,
    getActivePipeline,
    disposePipeline,
    getMainWindow,
    getWebContents,
    getAutoProcessor: () => autoProcessor,
    setAutoProcessor: (next) => {
      autoProcessor = next;
    },
  };

  registerProvidersIpc(runtime);
  registerModelsIpc(runtime);
  registerPipelineIpc(runtime);
  registerExportAndFilesIpc(runtime);
  registerSessionAndAutoIpc(runtime);
}

module.exports = { registerTranslateIpc };
