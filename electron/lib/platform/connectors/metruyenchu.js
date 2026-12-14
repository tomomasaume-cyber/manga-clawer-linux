/**
 * Mê Truyện Chữ — metruyenchu.co (truyện chữ). Lưu mỗi chương thành file .txt.
 * Đọc miễn phí, không cần đăng nhập.
 */
const service = require('./services/metruyenchuService');
const { getIconPath } = require('./iconPath');

module.exports = {
  id: service.SITE_ID,
  label: service.LABEL,
  domain: service.DOMAIN,
  hostIncludes: service.HOSTS,
  icon: getIconPath(service.SITE_ID),
  imageReferer: service.DOMAIN,
  requiresCookie: false,
  supportsApiFetch: false,
  supportsLatestUpdates: true,
  supportsLatestUpdatesSearch: false,
  contentType: 'novel',

  testConnection() {
    return service.testConnection();
  },

  load(url, options) {
    return service.load(url, options);
  },

  fetchLatestUpdates(options) {
    return service.fetchLatestUpdates(options || {});
  },

  downloadChapter(payload) {
    return service.downloadChapter(payload, service.LABEL);
  },
};
