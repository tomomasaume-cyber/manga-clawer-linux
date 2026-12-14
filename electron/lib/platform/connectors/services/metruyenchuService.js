/**
 * Mê Truyện Chữ (metruyenchu.co) — truyện chữ, đọc miễn phí không cần đăng nhập.
 *
 * - Trang truyện  /truyen/<slug>            : HTML (Next.js) có JSON-LD Book + dữ liệu RSC (bookId, lastChapter)
 * - Mục lục       POST /truyen/<slug>        : Next.js server action "actionGetChapters"
 *                                             → [{ number, name, isLock, price, … }]
 * - Chương        /truyen/<slug>/chuong-<n>  : HTML, nội dung là các <p> trong <article>
 * - Mới cập nhật  /danh-sach/truyen-moi?page=N (20 truyện/trang)
 */
const cheerio = require('cheerio');
const { getDefaultChromeUserAgent } = require('../../../shared/platformPaths');
const { downloadNovelChapter } = require('../../../download/connector/novelChapterDownload');

const SITE_ID = 'metruyenchu';
const LABEL = 'Mê Truyện Chữ (truyện chữ)';
const DOMAIN = 'https://metruyenchu.co/';
const HOSTS = ['metruyenchu.co'];
const REQUEST_TIMEOUT_MS = 30_000;
/** ID server action tại thời điểm viết; tự dò lại từ JS của trang nếu site build lại. */
const FALLBACK_GET_CHAPTERS_ACTION = '4037bbf3bb808588a7629d1bcc4d33f3ec48d2a41d';

let cachedActionId = null;

function userAgent() {
  try {
    return getDefaultChromeUserAgent();
  } catch {
    return 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36';
  }
}

/** /truyen/<slug>[/chuong-<n>] → { slug, chapterNumber } */
function parseMetruyenchuUrl(url) {
  let u;
  try {
    u = new URL(String(url || '').trim());
  } catch {
    return null;
  }
  if (!HOSTS.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`))) return null;
  const m = u.pathname.match(/^\/truyen\/([a-z0-9-]+)(?:\/chuong-(\d+))?\/?$/i);
  if (!m) return null;
  return { slug: m[1].toLowerCase(), chapterNumber: m[2] ? Number(m[2]) : null };
}

function storyUrlFor(slug) {
  return new URL(`/truyen/${slug}`, DOMAIN).href;
}

function chapterUrlFor(slug, number) {
  return new URL(`/truyen/${slug}/chuong-${number}`, DOMAIN).href;
}

async function request(url, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        'User-Agent': userAgent(),
        'Accept-Language': 'vi-VN,vi;q=0.9,en;q=0.8',
        Referer: DOMAIN,
        ...(init.headers || {}),
      },
    });
    const text = await res.text();
    if (!res.ok) {
      const blocked = res.headers.get('cf-mitigated') === 'challenge' || /Just a moment/i.test(text.slice(0, 2000));
      return {
        ok: false,
        status: res.status,
        error: blocked
          ? 'metruyenchu.co đang bật lớp kiểm tra Cloudflare, thử lại sau.'
          : res.status === 404
            ? 'Không tìm thấy truyện/chương (404).'
            : `HTTP ${res.status}`,
      };
    }
    return { ok: true, status: res.status, text };
  } catch (err) {
    return { ok: false, error: err?.name === 'AbortError' ? 'Quá thời gian chờ phản hồi.' : err?.message || String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/** Đọc JSON-LD (có thể là mảng) và trả object @type cần tìm. */
function findJsonLd($, type) {
  let found = null;
  $('script[type="application/ld+json"]').each((_, el) => {
    if (found) return;
    try {
      const data = JSON.parse($(el).contents().text());
      const list = Array.isArray(data) ? data : [data];
      found = list.find((x) => x && x['@type'] === type) || null;
    } catch {
      /* ignore */
    }
  });
  return found;
}

/** Thông tin truyện từ trang /truyen/<slug>. */
async function fetchStoryPage(slug) {
  const res = await request(storyUrlFor(slug));
  if (!res.ok) return res;
  const html = res.text;
  const $ = cheerio.load(html);
  const book = findJsonLd($, 'Book') || {};
  const esc = slug.replace(/[-]/g, '\\-');
  const idMatch =
    html.match(new RegExp(`\\\\"_id\\\\":\\\\"([0-9a-f]{24})\\\\",\\\\"slugId\\\\":\\\\"${esc}\\\\"`)) ||
    html.match(new RegExp(`"_id":"([0-9a-f]{24})","slugId":"${esc}"`));
  const lastMatch = html.match(/\\?"lastChapter\\?":(\d+)/);
  const title = String(book.name || $('meta[property="og:title"]').attr('content') || '').trim();
  if (!title) return { ok: false, error: 'Không đọc được thông tin truyện.' };
  return {
    ok: true,
    html,
    story: {
      title,
      bookId: idMatch ? idMatch[1] : '',
      lastChapter: lastMatch ? Number(lastMatch[1]) : 0,
      coverUrl: book.image || $('meta[property="og:image"]').attr('content') || '',
      author: book.author?.name || '',
      description: String(book.description || '').trim(),
    },
  };
}

/** Dò ID server action actionGetChapters trong các chunk JS của trang. */
async function discoverGetChaptersAction(html) {
  const srcs = [...new Set((html.match(/\/_next\/static\/chunks\/[\w.-]+\.js/g) || []))];
  for (const src of srcs) {
    const res = await request(new URL(src, DOMAIN).href);
    if (!res.ok) continue;
    const m = res.text.match(/createServerReference\)\("([0-9a-f]{20,})"[^)]*?"actionGetChapters"\)/);
    if (m) return m[1];
  }
  return null;
}

async function callGetChapters(slug, bookId, actionId) {
  const res = await request(storyUrlFor(slug), {
    method: 'POST',
    headers: {
      'Next-Action': actionId,
      Accept: 'text/x-component',
      'Content-Type': 'text/plain;charset=UTF-8',
    },
    body: JSON.stringify([{ bookId, page: 1, limit: 1_000_000_000, isNewest: false }]),
  });
  if (!res.ok) return null;
  // Phản hồi RSC: mỗi dòng "<id>:<json>", dòng chứa kết quả có statusCode + data[]
  for (const line of res.text.split('\n')) {
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    try {
      const obj = JSON.parse(line.slice(idx + 1));
      if (obj && Array.isArray(obj.data)) return obj.data;
    } catch {
      /* not JSON */
    }
  }
  return null;
}

async function fetchChapterIndex(slug, story, html) {
  if (story.bookId) {
    const tried = new Set();
    for (const getId of [() => cachedActionId, () => FALLBACK_GET_CHAPTERS_ACTION, () => discoverGetChaptersAction(html)]) {
      const actionId = await getId();
      if (!actionId || tried.has(actionId)) continue;
      tried.add(actionId);
      const rows = await callGetChapters(slug, story.bookId, actionId);
      if (rows && rows.length) {
        cachedActionId = actionId;
        return rows;
      }
    }
  }
  // Dự phòng: chương đánh số liên tục 1..lastChapter.
  if (story.lastChapter > 0) {
    return Array.from({ length: story.lastChapter }, (_, i) => ({ number: i + 1, name: `Chương ${i + 1}` }));
  }
  return null;
}

async function load(url) {
  const info = parseMetruyenchuUrl(url);
  if (!info) {
    return { ok: false, error: 'URL không hợp lệ. Dạng đúng: https://metruyenchu.co/truyen/<tên-truyện>' };
  }
  const page = await fetchStoryPage(info.slug);
  if (!page.ok) return { ok: false, error: page.error };
  const { story } = page;

  const rows = await fetchChapterIndex(info.slug, story, page.html);
  if (!rows) return { ok: false, error: 'Không đọc được mục lục chương.' };

  const seen = new Set();
  const chapters = [];
  for (const row of rows) {
    const number = Number(row?.number);
    if (!Number.isFinite(number) || number <= 0 || seen.has(number)) continue;
    seen.add(number);
    const title = String(row.name || '').trim() || `Chương ${number}`;
    chapters.push({ url: chapterUrlFor(info.slug, number), title, number, locked: !!row.isLock || Number(row.price) > 0 });
  }
  chapters.sort((a, b) => a.number - b.number);
  if (!chapters.length) return { ok: false, error: 'Truyện chưa có chương nào.' };

  return {
    ok: true,
    manga: {
      title: story.title,
      coverUrl: story.coverUrl,
      mangaUrl: storyUrlFor(info.slug),
      mangaId: story.bookId || info.slug,
      siteId: SITE_ID,
      sourceLabel: LABEL,
      author: story.author,
      description: story.description,
      contentType: 'novel',
    },
    chapters: chapters.map(({ url: chapterUrl, title }) => ({ url: chapterUrl, title })),
  };
}

/** Nội dung 1 chương → { ok, title, text }. */
async function fetchChapterText(chapterUrl) {
  const info = parseMetruyenchuUrl(chapterUrl);
  if (!info || !info.chapterNumber) return { ok: false, error: `URL chương không hợp lệ: ${chapterUrl}` };
  const res = await request(chapterUrlFor(info.slug, info.chapterNumber));
  if (!res.ok) return { ok: false, error: res.error };
  const $ = cheerio.load(res.text);
  // Khối nội dung = phần tử có nhiều <p> con trực tiếp nhất (thường là <article>).
  let best = null;
  let bestCount = 0;
  $('article, main div, section').each((_, el) => {
    const n = $(el).children('p').length;
    if (n > bestCount) {
      best = el;
      bestCount = n;
    }
  });
  const paragraphs = best
    ? $(best)
        .children('p')
        .map((_, p) => $(p).text().replace(/ /g, ' ').replace(/\s+/g, ' ').trim())
        .get()
        .filter(Boolean)
    : [];
  if (!paragraphs.length) {
    return { ok: false, error: 'Chương không có nội dung (có thể là chương VIP bị khoá).' };
  }
  const chapterLd = findJsonLd($, 'Chapter');
  const title = String(chapterLd?.name || $('h1').first().text() || '').trim();
  return { ok: true, title, text: paragraphs.join('\n\n') };
}

function resolveEpubMeta(mangaUrl) {
  return async () => {
    const info = parseMetruyenchuUrl(mangaUrl);
    if (!info) return {};
    const page = await fetchStoryPage(info.slug);
    return page.ok ? { author: page.story.author, description: page.story.description } : {};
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

/** Tab Khám phá: truyện mới cập nhật (/danh-sach/truyen-moi). Site không có API tìm kiếm. */
async function fetchLatestUpdates(options = {}) {
  const page = Math.max(1, Math.floor(Number(options.page) || 1));
  const res = await request(new URL(`/danh-sach/truyen-moi?page=${page}`, DOMAIN).href);
  if (!res.ok) return { ok: false, error: res.error || 'Không tải được danh sách Mê Truyện Chữ.' };
  const $ = cheerio.load(res.text);
  const seen = new Set();
  const items = [];
  $('main a[href^="/truyen/"]').each((_, a) => {
    const href = $(a).attr('href') || '';
    if (!/^\/truyen\/[a-z0-9-]+\/?$/i.test(href)) return;
    const img = $(a).find('img').first();
    if (!img.length) return;
    const mangaUrl = new URL(href, DOMAIN).href.replace(/\/$/, '');
    if (seen.has(mangaUrl)) return;
    seen.add(mangaUrl);
    items.push({
      title: String(img.attr('alt') || '').trim() || href.split('/').pop(),
      mangaUrl,
      coverUrl: img.attr('src') || '',
      latestChapterLabel: '',
    });
  });
  let totalPages = page;
  $('a[href*="page="]').each((_, a) => {
    const m = String($(a).attr('href')).match(/page=(\d+)/);
    if (m) totalPages = Math.max(totalPages, Number(m[1]));
  });
  return { ok: true, siteId: SITE_ID, page, totalPages, items };
}

/** Kiểm tra cho tab Connectors: mục lục + đọc thử chương 1. */
async function testConnection() {
  const loaded = await load(storyUrlFor('vu-dong-can-khon'));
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
  parseMetruyenchuUrl,
  load,
  fetchChapterText,
  fetchLatestUpdates,
  downloadChapter,
  testConnection,
};
