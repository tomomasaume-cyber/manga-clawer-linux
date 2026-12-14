const cheerio = require('cheerio');
const { HtmlConnectorService } = require('../base/HtmlConnectorService');
const { USER_AGENT, resolveUrl, getFileExt } = require('../../../download/connector/htmlConnectorUtils');

const SITE_ID = 'mangakatana';
const LABEL = 'MangaKatana';
const DOMAIN = 'https://mangakatana.com/';

function isAbortError(err, signal) {
  return Boolean(signal?.aborted || err?.name === 'AbortError');
}

function parseThzqImages(html) {
  const urls = [];
  const seen = new Set();
  const arrMatch = String(html || '').match(/var\s+(?:thzq|btzq)\s*=\s*\[([\s\S]*?)\]/);
  if (arrMatch) {
    for (const m of arrMatch[1].matchAll(/['"](https?:\/\/[^'"]+)['"]/g)) {
      if (!seen.has(m[1])) {
        seen.add(m[1]);
        urls.push(m[1]);
      }
    }
  }
  if (!urls.length) {
    const $ = cheerio.load(String(html || ''));
    $('#imgs .wrap_img img').each((_, el) => {
      const s = ($(el).attr('data-src') || $(el).attr('src') || '').trim();
      if (s && /^https?:\/\//i.test(s) && !seen.has(s)) {
        seen.add(s);
        urls.push(s);
      }
    });
  }
  return urls;
}

class MangakatanaService extends HtmlConnectorService {
  constructor() {
    super({ domain: DOMAIN, label: LABEL, siteId: SITE_ID, imageReferer: DOMAIN, selectors: {} });
  }

  async load(url, options = {}) {
    const trimmed = String(url || '').trim();
    if (!trimmed) return { ok: false, error: 'URL trống.' };
    if (options.signal?.aborted) return { ok: false, aborted: true, error: 'Đã huỷ.' };
    const doFetch = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;

    try {
      const res = await doFetch(trimmed, {
        headers: { 'User-Agent': options.userAgent || USER_AGENT, Referer: DOMAIN },
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (!res || !res.ok) return { ok: false, error: `HTTP ${res?.status || 'error'}` };
      const $ = cheerio.load(await res.text());
      const title = $('h1.heading').first().text().trim() || $('title').first().text().trim();
      if (!title) return { ok: false, error: 'Không đọc được tên truyện MangaKatana.' };

      const rawCover = ($('.cover img').first().attr('src') || $('meta[property="og:image"]').attr('content') || '').trim();
      const coverUrl = rawCover ? resolveUrl(DOMAIN, rawCover.replace(/^\//, '')) : '';

      const seen = new Set();
      const descChapters = [];
      $('.chapters a[href]').each((_, el) => {
        const href = ($(el).attr('href') || '').trim();
        if (!href) return;
        const absUrl = resolveUrl(DOMAIN, href.replace(/^\//, ''));
        if (seen.has(absUrl)) return;
        seen.add(absUrl);
        descChapters.push({ url: absUrl, title: $(el).text().replace(/\s+/g, ' ').trim() || absUrl });
      });

      return {
        ok: true,
        manga: { title, coverUrl, mangaUrl: trimmed, mangaId: '', siteId: SITE_ID, sourceLabel: LABEL },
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
    if (!res || !res.ok) throw new Error(`Không tải được chương MangaKatana (HTTP ${res?.status || '?'})`);
    const urls = parseThzqImages(await res.text());
    if (!urls.length) throw new Error('Không tìm thấy ảnh chương MangaKatana.');
    return urls.map((imageUrl) => ({ imageUrl, ext: getFileExt(imageUrl) || 'jpg' }));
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
      ? `${DOMAIN}page/${page}?search=${encodeURIComponent(search)}&search_by=book_name`
      : `${DOMAIN}latest/page/${page}`;

    try {
      const res = await doFetch(targetUrl, {
        headers: { 'User-Agent': USER_AGENT, Referer: DOMAIN },
        ...(signal ? { signal } : {}),
      });
      if (!res || !res.ok) return { ok: false, error: `HTTP ${res?.status || 'error'}` };
      const $ = cheerio.load(await res.text());
      const items = [];
      $('#book_list .item').each((_, el) => {
        const $item = $(el);
        const $a = $item.find('.title a').first();
        const rawHref = ($a.attr('href') || '').trim();
        const title = $a.text().trim();
        if (!rawHref || !title) return;
        const rawCover = ($item.find('.wrap_img img').first().attr('src') || '').trim();
        const latestChapterLabel = $item.find('.chapter a').first().text().trim();
        items.push({
          title,
          mangaUrl: resolveUrl(DOMAIN, rawHref.replace(/^\//, '')),
          coverUrl: rawCover ? resolveUrl(DOMAIN, rawCover.replace(/^\//, '')) : '',
          latestChapterLabel,
        });
      });

      let totalPages = page;
      $('ul.uk-pagination a[href], .pagination a[href]').each((_, el) => {
        const m = ($(el).attr('href') || '').match(/page\/(\d+)/);
        const n = m ? Number(m[1]) : Number($(el).text().trim());
        if (Number.isFinite(n) && n > totalPages) totalPages = n;
      });
      return { ok: true, siteId: SITE_ID, page, totalPages, items };
    } catch (err) {
      if (isAbortError(err, signal)) {
        return { ok: false, aborted: true, siteId: SITE_ID, page, totalPages: 1, items: [] };
      }
      return { ok: false, error: String(err?.message || err) };
    }
  }
}

const service = new MangakatanaService();
module.exports = {
  SITE_ID,
  LABEL,
  DOMAIN,
  service,
  parseThzqImages,
  load: (u, o) => service.load(u, o),
  downloadChapter: (p, c) => service.downloadChapter(p, c || LABEL),
  fetchChapterImages: (u, r, o) => service.fetchChapterImages(u, r, o),
  fetchLatestUpdates: (o) => service.fetchLatestUpdates(o || {}),
};
