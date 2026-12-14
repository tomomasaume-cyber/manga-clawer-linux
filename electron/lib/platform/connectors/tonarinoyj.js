const { createConnectorModule } = require('./base/createConnectorModule');
const service = require('./services/tonarinoyjService');

module.exports = createConnectorModule({
  id: 'tonarinoyj',
  service,
  supportsApiFetch: true,
});
