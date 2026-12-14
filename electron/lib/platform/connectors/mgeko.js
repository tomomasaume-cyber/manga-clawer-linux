const { createConnectorModule } = require('./base/createConnectorModule');
const service = require('./services/mgekoService');

module.exports = createConnectorModule({
  id: 'mgeko',
  service,
  extraDomains: ['https://mgeko.cc/', 'https://www.mgeko.com/'],
  supportsLatestUpdatesSearch: true,
});
