const { createConnectorModule } = require('./base/createConnectorModule');
const service = require('./services/vortexscansService');

module.exports = createConnectorModule({
  id: 'vortexscans',
  service,
  supportsLatestUpdatesSearch: true,
});
