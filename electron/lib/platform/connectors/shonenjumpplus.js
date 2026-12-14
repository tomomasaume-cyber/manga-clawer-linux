const { createConnectorModule } = require('./base/createConnectorModule');
const service = require('./services/shonenjumpplusService');

module.exports = createConnectorModule({
  id: 'shonenjumpplus',
  service,
  supportsApiFetch: true,
});
