/**
 * Tu Tiên / TruyenCv (tutien.pro) — truyện chữ (novel), không phải truyện tranh.
 *
 * Site là SPA (React) với REST API công khai:
 *   - GET /story/<slug>/                          → thông tin truyện (id, title, cover_image, author…)
 *   - GET /story/stories/<id>/chapters/index/     → [[number, title, ts], …] toàn bộ mục lục
 *   - GET /story/<slug>/chapter-<n>/              → { title, content, locked, … } — CẦN ĐĂNG NHẬP
 *
 * Đăng nhập: site lưu cookie `token` (DRF token) + `SESSION_TOKEN` (CSRF). Người dùng lấy cookie
 * bằng nút 🍪 (cửa sổ đăng nhập của app), connector gửi `Authorization: Token <token>`.
 *
 * Mỗi chương được lưu thành 1 file .txt (UTF-8) trong thư mục chương, giữ cấu trúc
 * <Truyện>/<Chương>/ như truyện tranh để hàng đợi / resume / thư viện vẫn hoạt động.
 */
const cookieManager = require('../../cookies/cookieManager');
const { getDefaultChromeUserAgent } = require('../../../shared/platformPaths');
const {
  safeFileBase,
  contentToPlainText,
  downloadNovelChapter,
} = require('../../../download/connector/novelChapterDownload');

const SITE_ID = 'tutien';
const LABEL = 'Tu Tiên (truyện chữ)';
const DOMAIN = 'https://tutien.pro/';
const HOSTS = ['tutien.pro', 'tutien.net'];
const REQUEST_TIMEOUT_MS = 30_000;

function userAgent() {
  try {
    const { app } = require('electron');
    return app?.userAgentFallback || getDefaultChromeUserAgent();
  } catch {
    return getDefaultChromeUserAgent();
  }
}

/** Tách cookie `a=b; c=d` thành object. */
function parseCookieString(raw) {
  const out = {};
  for (const part of String(raw || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) out[key] = value;
  }
  return out;
}

function resolveAuth(options = {}) {
  const raw = (options && options.cookie) || cookieManager.getEffectiveCookie(SITE_ID) || '';
  const jar = parseCookieString(raw);
  let token = jar.token || '';
  let csrf = jar.SESSION_TOKEN || '';
  try {
    token = decodeURIComponent(token);
    csrf = decodeURIComponent(csrf);
  } catch {
    /* keep raw values */
  }
  return { cookie: String(raw || '').trim(), token, csrf };
}

/**
 * Lấy slug và số chương từ URL:
 *   https://tutien.pro/truyen/<slug>
 *   https://tutien.pro/truyen/<slug>/chapter-<n>
 */
function parseTutienUrl(url) {
  let parsed;
  try {
    parsed = new URL(String(url || '').trim());
  } catch {
    return null;
  }
  const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
  if (!HOSTS.includes(host)) return null;
  const m = parsed.pathname.match(/^\/truyen\/([a-z0-9-]+)(?:\/chapter-(\d+))?\/?$/i);
  if (!m || m[1] === 'xep-hang') return null;
  return { slug: m[1].toLowerCase(), chapterNumber: m[2] ? Number(m[2]) : null, origin: parsed.origin };
}

async function apiGet(apiPath, options = {}) {
  const auth = options.auth || resolveAuth(options);
  const headers = {
    'User-Agent': userAgent(),
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'vi,en-US;q=0.9,en;q=0.8',
    Referer: DOMAIN,
  };
  if (auth.token) headers.Authorization = `Token ${auth.token}`;
  if (auth.csrf) headers['X-CSRFTOKEN'] = auth.csrf;
  if (auth.cookie) headers.Cookie = auth.cookie;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  timer.unref?.();
  let res;
  try {
    res = await fetch(new URL(apiPath, DOMAIN).href, { headers, signal: controller.signal });
  } catch (err) {
    return { ok: false, status: 0, error: err?.name === 'AbortError' ? 'Hết thời gian chờ API.' : err?.message || 'Lỗi mạng.' };
  } finally {
    clearTimeout(timer);
  }

  let data = null;
  try {
    data = await res.json();
  } catch {
    /* non-JSON (404 page…) */
  }
  if (!res.ok) {
    const detail = data && typeof data.detail === 'string' ? data.detail : '';
    return { ok: false, status: res.status, error: detail ? `HTTP ${res.status}: ${detail}` : `HTTP ${res.status}`, data };
  }
  return { ok: true, status: res.status, data };
}

function chapterUrlFor(slug, number) {
  return new URL(`/truyen/${slug}/chapter-${number}`, DOMAIN).href;
}

async function load(url) {
  const info = parseTutienUrl(url);
  if (!info) {
    return { ok: false, error: 'URL không hợp lệ. Dạng đúng: https://tutien.pro/truyen/<tên-truyện>' };
  }

  const storyRes = await apiGet(`/story/${info.slug}/`);
  if (!storyRes.ok || !storyRes.data || !storyRes.data.id) {
    return { ok: false, error: storyRes.error || 'Không đọc được thông tin truyện.' };
  }
  const story = storyRes.data;

  const indexRes = await apiGet(`/story/stories/${story.id}/chapters/index/`);
  if (!indexRes.ok || !Array.isArray(indexRes.data?.chapters)) {
    return { ok: false, error: indexRes.error || 'Không đọc được mục lục chương.' };
  }

  const seen = new Set();
  const chapters = [];
  for (const row of indexRes.data.chapters) {
    if (!Array.isArray(row)) continue;
    const number = Number(row[0]);
    if (!Number.isFinite(number) || seen.has(number)) continue;
    seen.add(number);
    const title = String(row[1] || '').trim() || `Chương ${number}`;
    chapters.push({ url: chapterUrlFor(info.slug, number), title, number });
  }
  chapters.sort((a, b) => a.number - b.number);

  if (!chapters.length) {
    return { ok: false, error: 'Truyện chưa có chương nào.' };
  }

  const mangaUrl = new URL(`/truyen/${info.slug}`, DOMAIN).href;
  return {
    ok: true,
    manga: {
      title: String(story.title || info.slug).trim(),
      coverUrl: story.cover_image || '',
      mangaUrl,
      mangaId: String(story.id),
      siteId: SITE_ID,
      sourceLabel: LABEL,
      author: story.author?.name || '',
      description: story.description || '',
      contentType: 'novel',
    },
    chapters: chapters.map(({ url: chapterUrl, title }) => ({ url: chapterUrl, title })),
  };
}

/**
 * Lấy nội dung 1 chương. Trả về { ok, title, text } hoặc { ok:false, error, needsLogin, locked }.
 */
async function fetchChapterText(chapterUrl, options = {}) {
  const info = parseTutienUrl(chapterUrl);
  if (!info || !info.chapterNumber) {
    return { ok: false, error: `URL chương không hợp lệ: ${chapterUrl}` };
  }
  const auth = resolveAuth(options);
  if (!auth.token) {
    return {
      ok: false,
      needsLogin: true,
      error: 'Tu Tiên yêu cầu đăng nhập để đọc chương. Bấm biểu tượng 🍪 cạnh ô chọn site để đăng nhập tutien.pro.',
    };
  }
  const res = await apiGet(`/story/${info.slug}/chapter-${info.chapterNumber}/`, { auth });
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        needsLogin: true,
        error: `${res.error} — Cookie đăng nhập tutien.pro có thể đã hết hạn, hãy bấm 🍪 để đăng nhập lại.`,
      };
    }
    return { ok: false, error: res.error };
  }
  const data = res.data || {};
  if (data.locked || data.lock?.state === 'locked') {
    return { ok: false, locked: true, error: 'Chương bị khoá (cần mở khoá bằng điểm trên tutien.pro).' };
  }
  const text = contentToPlainText(data.content);
  if (!text) {
    return { ok: false, error: 'Chương không có nội dung.' };
  }
  return { ok: true, title: String(data.title || '').trim(), text };
}

function resolveEpubMeta(mangaUrl) {
  return async () => {
    const info = parseTutienUrl(mangaUrl);
    if (!info) return {};
    const res = await apiGet(`/story/${info.slug}/`, { auth: { cookie: '', token: '', csrf: '' } });
    if (!res.ok || !res.data) return {};
    return {
      author: res.data.author?.name || '',
      description: contentToPlainText(res.data.description || ''),
    };
  };
}

function downloadChapter(payload, connectorLabel) {
  return downloadNovelChapter(payload, {
    label: connectorLabel || LABEL,
    referer: DOMAIN,
    userAgent: userAgent(),
    fetchChapterText,
    resolveMeta: resolveEpubMeta(payload?.mangaUrl),
  });
}

const LISTING_PAGE_SIZE = 24;
const LISTING_MAX_PAGES = 20;

function storyToListingItem(story, latestChapter) {
  if (!story || !story.slug) return null;
  const chapterNumber = latestChapter?.number ?? story.last_chapter ?? story.total_chapters;
  const latestChapterLabel = latestChapter?.title || (chapterNumber ? `Chương ${chapterNumber}` : '');
  return {
    title: String(story.title || story.slug).trim(),
    mangaUrl: new URL(`/truyen/${story.slug}`, DOMAIN).href,
    coverUrl: story.cover_image || '',
    latestChapterLabel,
  };
}

/**
 * Tab Khám phá: không có từ khoá → truyện mới cập nhật (/story/chapters/recent/);
 * có từ khoá → tìm kiếm (/story/user/search/). Cả hai không cần đăng nhập.
 */
async function fetchLatestUpdates(options = {}) {
  const query = String(options.latestUpdatesSearch ?? options.searchQuery ?? '').trim();
  const page = Math.max(1, Math.floor(Number(options.page) || 1));
  const params = new URLSearchParams({ page: String(page), page_size: String(LISTING_PAGE_SIZE) });
  if (query) params.set('q', query);
  const apiPath = query ? `/story/user/search/?${params}` : `/story/chapters/recent/?${params}`;
  const res = await apiGet(apiPath, { auth: { cookie: '', token: '', csrf: '' } });
  if (!res.ok || !Array.isArray(res.data?.results)) {
    if (res.status === 404 && page > 1) {
      return { ok: true, siteId: SITE_ID, page, totalPages: page - 1, items: [] };
    }
    return { ok: false, error: res.error || 'Không tải được danh sách Tu Tiên.' };
  }
  const seen = new Set();
  const items = [];
  for (const row of res.data.results) {
    const item = query ? storyToListingItem(row) : storyToListingItem(row?.story, row);
    if (!item || seen.has(item.mangaUrl)) continue;
    seen.add(item.mangaUrl);
    items.push(item);
  }
  const count = Number(res.data.count) || items.length;
  const totalPages = Math.max(1, Math.min(LISTING_MAX_PAGES, Math.ceil(count / LISTING_PAGE_SIZE)));
  return { ok: true, siteId: SITE_ID, page, totalPages, items };
}

/** Kiểm tra cho tab Connectors: API mục lục + (nếu có cookie) đọc thử chương 1. */
async function testConnection() {
  const loaded = await load(new URL('/truyen/lua-chon-ban-thuong-ta-muon-het', DOMAIN).href);
  if (!loaded.ok) return { ok: false, error: loaded.error };
  const first = await fetchChapterText(loaded.chapters[0].url);
  if (!first.ok) return { ok: false, error: first.error };
  return { ok: true };
}

module.exports = {
  SITE_ID,
  LABEL,
  DOMAIN,
  HOSTS,
  parseTutienUrl,
  parseCookieString,
  contentToPlainText,
  safeFileBase,
  load,
  fetchChapterText,
  fetchLatestUpdates,
  downloadChapter,
  testConnection,
};
