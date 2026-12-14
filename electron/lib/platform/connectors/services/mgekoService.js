const cheerio = require('cheerio');
const { HtmlConnectorService } = require('../base/HtmlConnectorService');
const { USER_AGENT, resolveUrl, getFileExt } = require('../../../download/connector/htmlConnectorUtils');

const SITE_ID = 'mgeko';
const LABEL = 'MangaGeko';
const DOMAIN = 'https://www.mgeko.cc/';

function isAbortError(err, signal) {
  return Boolean(signal?.aborted || err?.name === 'AbortError');
}

function formatMgekoChapterTitle(raw) {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!clean) return 'Chapter';
  if (/^\d+(?:\.\d+)?(?:\s*-.*)?$/.test(clean)) return `Chapter ${clean.replace(/-eng-li$/i, '').trim()}`;
  return clean;
}

class MgekoService extends HtmlConnectorService {
  constructor() {
    super({ domain: DOMAIN, label: LABEL, siteId: SITE_ID, imageReferer: DOMAIN, selectors: {} });
  }

  async load(url, options = {}) {
    const trimmed = String(url || '').trim();
    if (!trimmed) return { ok: false, error: 'URL trống.' };
    if (options.signal?.aborted) return { ok: false, aborted: true, error: 'Đã huỷ.' };
    const doFetch = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
    const reqHeaders = { 'User-Agent': options.userAgent || USER_AGENT, Referer: DOMAIN };

    try {
      const seriesUrl = trimmed.replace(/\/all-chapters\/?$/i, '/').replace(/\/?$/, '/');
      const [metaRes, allChRes] = await Promise.all([
        doFetch(seriesUrl, { headers: reqHeaders, ...(options.signal ? { signal: options.signal } : {}) }),
        doFetch(`${seriesUrl}all-chapters/`, { headers: reqHeaders, ...(options.signal ? { signal: options.signal } : {}) }),
      ]);
      if (!metaRes?.ok) return { ok: false, error: `HTTP ${metaRes?.status || 'error'}` };
      const $ = cheerio.load(await metaRes.text());
      const title = $('h1').first().text().trim() || $('title').first().text().trim();
      if (!title) return { ok: false, error: 'Không đọc được tên truyện MangaGeko.' };

      const rawCover =
        $('.cover img').first().attr('data-src') ||
        $('.cover img').first().attr('src') ||
        $('meta[property="og:image"]').attr('content') ||
        '';

      const chHtml = allChRes?.ok ? await allChRes.text() : '';
      const $ch = cheerio.load(chHtml || '');
      const seen = new Set();
      const descChapters = [];
      $ch('ul.chapter-list li a, .chapter-list a').each((_, el) => {
        const rawHref = ($ch(el).attr('href') || '').trim();
        if (!rawHref) return;
        const absUrl = resolveUrl(DOMAIN, rawHref.replace(/^\//, ''));
        if (seen.has(absUrl)) return;
        seen.add(absUrl);
        const strongTitle = $ch(el).find('strong.chapter-title, .chapter-title').first().text().trim();
        const chTitle = formatMgekoChapterTitle(strongTitle || $ch(el).attr('title') || $ch(el).text());
        descChapters.push({ url: absUrl, title: chTitle });
      });

      return {
        ok: true,
        manga: {
          title,
          coverUrl: rawCover ? resolveUrl(DOMAIN, rawCover.replace(/^\//, '')) : '',
          mangaUrl: seriesUrl,
          mangaId: '',
          siteId: SITE_ID,
          sourceLabel: LABEL,
        },
        chapters: descChapters.reverse(),
      };
    } catch (err) {
      if (isAbortError(err, options.signal)) return { ok: false, aborted: true, error: 'Đã huỷ.' };
      return { ok: false, error: String(err?.message || err) };
    }
  }

  async fetchChapterImages(chapterUrl, _referer, options = {}) {
    const doFetch = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
    const res = await doFetch(chapterUrl, {
      headers: { 'User-Agent': USER_AGENT, Referer: DOMAIN },
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!res || !res.ok) throw new Error(`Không tải được chương MangaGeko (HTTP ${res?.status || '?'})`);
    const $ = cheerio.load(await res.text());
    const images = [];
    const seen = new Set();
    $('img.mgr-page, #chapter-reader img').each((_, el) => {
      const src = ($(el).attr('src') || $(el).attr('data-src') || '').trim();
      if (!src || !/^https?:\/\//i.test(src) || /loading_api/i.test(src) || seen.has(src)) return;
      seen.add(src);
      images.push({ imageUrl: src, ext: getFileExt(src) || 'jpg' });
    });
    if (!images.length) throw new Error('Không tìm thấy ảnh chương MangaGeko.');
    return images;
  }

  async fetchLatestUpdates(options = {}) {
    const signal = options.signal || null;
    if (signal?.aborted) {
      return { ok: false, aborted: true, siteId: SITE_ID, page: 1, totalPages: 1, items: [] };
    }
    const page = Math.max(1, Math.floor(Number(options.page) || 1));
    const search = String(options.latestUpdatesSearch || '').trim();
    const doFetch = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
    const targetUrl = search
      ? `${DOMAIN}search/?search=${encodeURIComponent(search)}`
      : `${DOMAIN}jumbo/manga/?page=${page}`;

    try {
      const res = await doFetch(targetUrl, {
        headers: { 'User-Agent': USER_AGENT, Referer: DOMAIN },
        ...(signal ? { signal } : {}),
      });
      if (!res || !res.ok) return { ok: false, error: `HTTP ${res?.status || 'error'}` };
      const $ = cheerio.load(await res.text());
      const seen = new Set();
      const items = [];
      $('.novel-item').each((_, el) => {
        const $item = $(el);
        const $a = $item.find('a[href*="/manga/"]').first();
        const rawHref = ($a.attr('href') || '').trim();
        if (!rawHref) return;
        const mangaUrl = resolveUrl(DOMAIN, rawHref.replace(/^\//, ''));
        if (seen.has(mangaUrl)) return;
        seen.add(mangaUrl);
        const title = ($a.attr('title') || $item.find('.novel-title, h4').first().text() || $a.text()).trim();
        if (!title) return;
        const rawCover = $item.find('img').first().attr('data-src') || $item.find('img').first().attr('src') || '';
        const latestChapterLabel = $item.find('.novel-stats strong, .chapter-no').first().text().trim();
        items.push({
          title,
          mangaUrl,
          coverUrl: rawCover ? resolveUrl(DOMAIN, rawCover.replace(/^\//, '')) : '',
          latestChapterLabel,
        });
      });

      const totalPages = search ? 1 : items.length >= 20 ? Math.max(page + 1, 20) : page;
      return { ok: true, siteId: SITE_ID, page, totalPages, items };
    } catch (err) {
      if (isAbortError(err, signal)) {
        return { ok: false, aborted: true, siteId: SITE_ID, page, totalPages: 1, items: [] };
      }
      return { ok: false, error: String(err?.message || err) };
    }
  }
}

const service = new MgekoService();
module.exports = {
  SITE_ID,
  LABEL,
  DOMAIN,
  service,
  load: (u, o) => service.load(u, o),
  downloadChapter: (p, c) => service.downloadChapter(p, c || LABEL),
  fetchChapterImages: (u, r, o) => service.fetchChapterImages(u, r, o),
  fetchLatestUpdates: (o) => service.fetchLatestUpdates(o || {}),
};
