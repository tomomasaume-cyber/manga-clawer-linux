const { createConnectorModule } = require('./base/createConnectorModule');
const service = require('./services/dynastyscansService');

module.exports = createConnectorModule({
  id: 'dynastyscans',
  service,
  supportsLatestUpdatesSearch: true,
});
