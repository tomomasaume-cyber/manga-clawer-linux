/**
 * Core Node Adapters for Workflow Engine
 * Composes domain-specific adapter modules into the workflow node registry.
 */
const {
  parseRangeValues,
  matchesRange,
  createSafeTrash,
  detectGoogleDriveLocalPath,
} = require('./adapterHelpers');
const { createTriggerAdapters } = require('./triggerAdapters');
const { createDownloadAdapters } = require('./downloadAdapters');
const { createImageAdapters } = require('./imageAdapters');
const { createExportAdapters } = require('./exportAdapters');
const { createDeliveryAdapters } = require('./deliveryAdapters');

function createAdapters({ connectors = null, ipc_context = null } = {}) {
  let defaultConnectors = null;
  try {
    defaultConnectors = require('../../platform/connectors');
  } catch {
    // optional in isolated testing
  }
  const activeConnectors = connectors || ipc_context?.connectors || defaultConnectors;
  const safeTrashFolderOrFile = createSafeTrash(ipc_context);

  return {
    ...createTriggerAdapters({ activeConnectors, ipc_context }),
    ...createDownloadAdapters({ activeConnectors, ipc_context }),
    ...createImageAdapters({ ipc_context }),
    ...createExportAdapters({ ipc_context, safeTrashFolderOrFile }),
    ...createDeliveryAdapters({ safeTrashFolderOrFile }),
  };
}

module.exports = {
  createAdapters,
  parseRangeValues,
  matchesRange,
  detectGoogleDriveLocalPath,
};
