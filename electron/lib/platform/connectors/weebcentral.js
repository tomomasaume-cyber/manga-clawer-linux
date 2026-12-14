const { createConnectorModule } = require('./base/createConnectorModule');
const service = require('./services/weebcentralService');

module.exports = createConnectorModule({
  id: 'weebcentral',
  service,
  supportsLatestUpdatesSearch: true,
});
