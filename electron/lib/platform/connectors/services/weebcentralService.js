const cheerio = require('cheerio');
const { HtmlConnectorService } = require('../base/HtmlConnectorService');
const { USER_AGENT, resolveUrl, getFileExt } = require('../../../download/connector/htmlConnectorUtils');

const SITE_ID = 'weebcentral';
const LABEL = 'Weeb Central';
const DOMAIN = 'https://weebcentral.com/';

function isAbortError(err, signal) {
  return Boolean(signal?.aborted || err?.name === 'AbortError');
}

function extractSeriesId(url) {
  const m = String(url || '').match(/\/series\/([A-Z0-9]+)/i);
  return m ? m[1] : null;
}

class WeebcentralService extends HtmlConnectorService {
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
      let targetSeriesUrl = trimmed;
      let seriesId = extractSeriesId(targetSeriesUrl);

      if (!seriesId && /\/chapters\//i.test(trimmed)) {
        const chRes = await doFetch(trimmed, {
          headers: reqHeaders,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        if (chRes?.ok) {
          const $ch = cheerio.load(await chRes.text());
          const sHref = $ch('a[href*="/series/"]').first().attr('href');
          if (sHref) {
            targetSeriesUrl = resolveUrl(DOMAIN, sHref.replace(/^\//, ''));
            seriesId = extractSeriesId(targetSeriesUrl);
          }
        }
      }

      if (!seriesId) {
        return { ok: false, error: 'Không tìm thấy series ID trong URL WeebCentral.' };
      }

      const [seriesRes, listRes] = await Promise.all([
        doFetch(targetSeriesUrl, { headers: reqHeaders, ...(options.signal ? { signal: options.signal } : {}) }),
        doFetch(`${DOMAIN}series/${seriesId}/full-chapter-list`, {
          headers: reqHeaders,
          ...(options.signal ? { signal: options.signal } : {}),
        }),
      ]);

      if (!seriesRes?.ok) return { ok: false, error: `HTTP ${seriesRes?.status || 'error'}` };
      const $ = cheerio.load(await seriesRes.text());
      const title = $('h1').first().text().trim() || $('title').first().text().trim();
      if (!title) return { ok: false, error: 'Không đọc được tên truyện WeebCentral.' };

      const coverUrl =
        $('meta[property="og:image"]').attr('content') ||
        $('picture img, section img').first().attr('src') ||
        '';

      const listHtml = listRes?.ok ? await listRes.text() : '';
      const $list = cheerio.load(listHtml || '');
      const seen = new Set();
      const parsedChapters = [];
      $list('a[href*="/chapters/"]').each((_, el) => {
        const rawHref = ($list(el).attr('href') || '').trim();
        if (!rawHref) return;
        const absUrl = resolveUrl(DOMAIN, rawHref.replace(/^\//, ''));
        if (seen.has(absUrl)) return;
        seen.add(absUrl);
        const $el = $list(el);
        const $firstSpan = $el.find('span').first().clone();
        $firstSpan.children().remove();
        const rawText = $firstSpan.text().trim() || $el.text().replace(/\s+/g, ' ').trim();
        const chTitle = rawText.replace(/\s*Last Read\s+.*$/i, '').trim();
        parsedChapters.push({ url: absUrl, title: chTitle || absUrl });
      });

      const chapters = parsedChapters.reverse();
      return {
        ok: true,
        manga: {
          title,
          coverUrl: coverUrl ? resolveUrl(DOMAIN, coverUrl.replace(/^\//, '')) : '',
          mangaUrl: targetSeriesUrl,
          mangaId: seriesId,
          siteId: SITE_ID,
          sourceLabel: LABEL,
        },
        chapters,
      };
    } catch (err) {
      if (isAbortError(err, options.signal)) return { ok: false, aborted: true, error: 'Đã huỷ.' };
      return { ok: false, error: String(err?.message || err) };
    }
  }

  async fetchChapterImages(chapterUrl, _referer, options = {}) {
    const clean = String(chapterUrl || '').trim().replace(/\/$/, '');
    if (!clean) throw new Error('URL chương trống.');
    const doFetch = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
    const imgEndpoint = `${clean}/images?is_prev=False&current_page=1&reading_style=long_strip`;
    const res = await doFetch(imgEndpoint, {
      headers: { 'User-Agent': USER_AGENT, 'HX-Request': 'true', Referer: clean },
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!res || !res.ok) throw new Error(`Không tải được ảnh chương WeebCentral (HTTP ${res?.status || '?'})`);
    const $ = cheerio.load(await res.text());
    const images = [];
    const seen = new Set();
    $('img[src]').each((_, el) => {
      const src = ($(el).attr('src') || '').trim();
      if (!src || !/^https?:\/\//i.test(src) || seen.has(src)) return;
      seen.add(src);
      images.push({ imageUrl: src, ext: getFileExt(src) || 'png' });
    });
    if (!images.length) throw new Error('Không tìm thấy ảnh trong chương WeebCentral.');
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
      ? `${DOMAIN}search/data?text=${encodeURIComponent(search)}&sort=Best%20Match&order=Descending&official=Any&anime=Any&adult=Any&display_mode=Full%20Display`
      : `${DOMAIN}latest-updates/${page}`;

    try {
      const res = await doFetch(targetUrl, {
        headers: { 'User-Agent': USER_AGENT, Referer: DOMAIN, ...(search ? { 'HX-Request': 'true' } : {}) },
        ...(signal ? { signal } : {}),
      });
      if (!res || !res.ok) return { ok: false, error: `HTTP ${res?.status || 'error'}` };
      const html = await res.text();
      const $ = cheerio.load(html);
      const seen = new Set();
      const items = [];
      $('article').each((_, el) => {
        const $art = $(el);
        const $seriesLink = $art.find('a[href*="/series/"]').first();
        const rawHref = ($seriesLink.attr('href') || '').trim();
        if (!rawHref) return;
        const mangaUrl = resolveUrl(DOMAIN, rawHref.replace(/^\//, ''));
        if (seen.has(mangaUrl)) return;
        const rawTitle =
          $art.find('.font-semibold, h2, h3').first().text().trim() ||
          $art.find('a[href*="/series/"]').eq(1).text().trim() ||
          $seriesLink.text().trim();
        const title = rawTitle.replace(/\s+/g, ' ').trim();
        if (!title) return;
        seen.add(mangaUrl);
        const rawCover = ($art.find('img').first().attr('src') || '').trim();
        const coverUrl = rawCover ? resolveUrl(DOMAIN, rawCover.replace(/^\//, '')) : '';
        const latestChapterLabel = $art.find('a[href*="/chapters/"] span').first().text().trim();
        items.push({ title, mangaUrl, coverUrl, latestChapterLabel });
      });

      const totalPages = search ? 1 : items.length >= 24 ? Math.max(page + 1, 20) : page;
      return { ok: true, siteId: SITE_ID, page, totalPages, items };
    } catch (err) {
      if (isAbortError(err, signal)) {
        return { ok: false, aborted: true, siteId: SITE_ID, page, totalPages: 1, items: [] };
      }
      return { ok: false, error: String(err?.message || err) };
    }
  }
}

const service = new WeebcentralService();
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
