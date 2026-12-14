const { createIkenConnectorService } = require('../base/ikenConnector');

module.exports = createIkenConnectorService({
  siteId: 'hivetoons',
  label: 'HiveToons',
  domain: 'https://hivetoons.org/',
});
