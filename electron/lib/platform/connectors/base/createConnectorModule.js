const { getIconPath } = require('../iconPath');

function createConnectorModule({
  id,
  service,
  extraDomains = [],
  supportsApiFetch = false,
  requiresCookie = false,
  supportsLatestUpdates = true,
  supportsLatestUpdatesSearch = false,
}) {
  return {
    id,
    label: service.LABEL,
    domain: service.DOMAIN,
    ...(extraDomains.length ? { extraDomains } : {}),
    icon: getIconPath(id),
    imageReferer: service.DOMAIN,
    supportsApiFetch,
    requiresCookie,
    supportsLatestUpdates,
    ...(supportsLatestUpdatesSearch ? { supportsLatestUpdatesSearch: true } : {}),
    load(url, options) {
      return service.load(url, options);
    },
    downloadChapter(payload) {
      return service.downloadChapter(payload, service.LABEL);
    },
    ...(typeof service.fetchLatestUpdates === 'function'
      ? {
          fetchLatestUpdates(options) {
            return service.fetchLatestUpdates(options || {});
          },
        }
      : {}),
  };
}

module.exports = { createConnectorModule };
