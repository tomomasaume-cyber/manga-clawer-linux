const { createConnectorModule } = require('./base/createConnectorModule');
const service = require('./services/mangakatanaService');

module.exports = createConnectorModule({
  id: 'mangakatana',
  service,
  supportsLatestUpdatesSearch: true,
});
