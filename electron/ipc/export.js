const { registerCbzIpc } = require('./export/cbzIpc');
const { registerPdfIpc } = require('./export/pdfIpc');
const { registerRenameIpc } = require('./export/renameIpc');
const { registerImageToolsIpc } = require('./export/imageToolsIpc');
const { registerEbookIpc } = require('./export/ebookIpc');

/**
 * Facade registering all export, rename, image-processing, and ebook IPC handlers.
 */
function registerExportIpc(ipc_context) {
  registerCbzIpc(ipc_context);
  registerPdfIpc(ipc_context);
  registerRenameIpc(ipc_context);
  registerImageToolsIpc(ipc_context);
  registerEbookIpc(ipc_context);
}

module.exports = { registerExportIpc };
