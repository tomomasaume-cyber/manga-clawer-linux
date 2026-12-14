const { createGigaViewerConnectorService } = require('../base/gigaViewerConnector');

module.exports = createGigaViewerConnectorService({
  siteId: 'shonenjumpplus',
  label: 'Shonen Jump+',
  domain: 'https://shonenjumpplus.com/',
});
