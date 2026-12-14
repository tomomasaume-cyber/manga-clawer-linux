const { createIkenConnectorService } = require('../base/ikenConnector');

module.exports = createIkenConnectorService({
  siteId: 'vortexscans',
  label: 'Vortex Scans',
  domain: 'https://vortexscans.org/',
});
