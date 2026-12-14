/**
 * Tu Tiên / TruyenCv — tutien.pro (truyện chữ). Lưu mỗi chương thành file .txt.
 * Đọc chương cần đăng nhập: lấy cookie bằng nút 🍪 (requiresCookie).
 */
const service = require('./services/tutienService');
const { getIconPath } = require('./iconPath');

module.exports = {
  id: service.SITE_ID,
  label: service.LABEL,
  domain: service.DOMAIN,
  hostIncludes: service.HOSTS,
  icon: getIconPath(service.SITE_ID),
  imageReferer: service.DOMAIN,
  requiresCookie: true,
  supportsApiFetch: false,
  supportsLatestUpdates: true,
  supportsLatestUpdatesSearch: true,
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
