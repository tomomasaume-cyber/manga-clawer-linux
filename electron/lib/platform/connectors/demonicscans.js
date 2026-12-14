const { createConnectorModule } = require('./base/createConnectorModule');
const service = require('./services/demonicscansService');

module.exports = createConnectorModule({
  id: 'demonicscans',
  service,
  supportsLatestUpdatesSearch: false,
});
