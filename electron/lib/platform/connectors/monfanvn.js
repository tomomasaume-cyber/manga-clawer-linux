const service = require('./services/monfanvnService');
const { getIconPath } = require('./iconPath');

const LABEL = 'MonfanVN';
const DOMAIN = 'https://monfanvn.blogspot.com/';

module.exports = {
  id: 'monfanvn',
  label: LABEL,
  domain: DOMAIN,
  extraDomains: ['https://www.monfanvn.blogspot.com/'],
  icon: getIconPath('monfanvn'),
  imageReferer: DOMAIN,
  supportsApiFetch: true,
  requiresCookie: false,
  supportsLatestUpdates: true,
  supportsLatestUpdatesSearch: true,

  load(url, options) {
    return service.load(url, options);
  },

  downloadChapter(payload) {
    return service.downloadChapter(payload, LABEL);
  },

  fetchLatestUpdates(options) {
    return service.fetchLatestUpdates(options || {});
  },
};
