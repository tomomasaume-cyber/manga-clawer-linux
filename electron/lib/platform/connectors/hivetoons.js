const { createConnectorModule } = require('./base/createConnectorModule');
const service = require('./services/hivetoonsService');

module.exports = createConnectorModule({
  id: 'hivetoons',
  service,
  extraDomains: ['https://hivetoon.com/'],
  supportsLatestUpdatesSearch: true,
});
