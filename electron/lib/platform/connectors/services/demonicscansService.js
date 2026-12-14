const cheerio = require('cheerio');
const { HtmlConnectorService } = require('../base/HtmlConnectorService');
const { USER_AGENT, resolveUrl, getFileExt } = require('../../../download/connector/htmlConnectorUtils');

const SITE_ID = 'demonicscans';
const LABEL = 'Demonic Scans';
const DOMAIN = 'https://demonicscans.org/';

function isAbortError(err, signal) {
  return Boolean(signal?.aborted || err?.name === 'AbortError');
}

function parseChapterParam(urlStr) {
  const m = String(urlStr || '').match(/[?&]chapter=(\d+(?:\.\d+)?)/i);
  return m ? parseFloat(m[1]) : Number.MAX_SAFE_INTEGER;
}

class DemonicscansService extends HtmlConnectorService {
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
      const title = $('h1').first().text().trim() || $('title').first().text().trim();
      if (!title) return { ok: false, error: 'Không đọc được tên truyện Demonic Scans.' };

      const rawCover =
        $('#manga-info-left img').first().attr('src') ||
        $('meta[property="og:image"]').attr('content') ||
        '';
      const coverUrl = rawCover ? resolveUrl(DOMAIN, rawCover.replace(/^\//, '')) : '';

      const seen = new Set();
      const parsed = [];
      $('a[href*="chaptered.php"]').each((_, el) => {
        const href = ($(el).attr('href') || '').trim();
        if (!href) return;
        const absUrl = resolveUrl(DOMAIN, href.replace(/^\//, ''));
        if (seen.has(absUrl)) return;
        seen.add(absUrl);
        const num = parseChapterParam(absUrl);
        const rawTitle = $(el)
          .text()
          .replace(/\s+/g, ' ')
          .trim()
          .replace(/\s+\d{4}-\d{2}-\d{2}$/, '')
          .trim();
        parsed.push({
          url: absUrl,
          title: rawTitle || (num < Number.MAX_SAFE_INTEGER ? `Chapter ${num}` : absUrl),
          num,
        });
      });

      parsed.sort((a, b) => a.num - b.num);
      const chapters = parsed.map(({ url: cu, title: ct }) => ({ url: cu, title: ct }));

      return {
        ok: true,
        manga: { title, coverUrl, mangaUrl: trimmed, mangaId: '', siteId: SITE_ID, sourceLabel: LABEL },
        chapters,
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
    if (!res || !res.ok) throw new Error(`Không tải được chương Demonic Scans (HTTP ${res?.status || '?'})`);
    const $ = cheerio.load(await res.text());
    const images = [];
    const seen = new Set();
    $('img.imgholder').each((_, el) => {
      const src = ($(el).attr('src') || $(el).attr('data-src') || '').trim();
      if (!src || /free_ads|demon-title/i.test(src)) return;
      const absUrl = /^https?:\/\//i.test(src) ? src : resolveUrl(DOMAIN, src.replace(/^\//, ''));
      if (seen.has(absUrl)) return;
      seen.add(absUrl);
      images.push({ imageUrl: absUrl, ext: getFileExt(absUrl) || 'webp' });
    });
    if (!images.length) throw new Error('Không tìm thấy ảnh chương Demonic Scans.');
    return images;
  }

  async fetchLatestUpdates(options = {}) {
    const signal = options.signal || null;
    if (signal?.aborted) {
      return { ok: false, aborted: true, siteId: SITE_ID, page: 1, totalPages: 1, items: [] };
    }
    const page = Math.max(1, Math.floor(Number(options.page) || 1));
    const doFetch = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
    try {
      const res = await doFetch(`${DOMAIN}lastupdates.php?list=${page}`, {
        headers: { 'User-Agent': USER_AGENT, Referer: DOMAIN },
        ...(signal ? { signal } : {}),
      });
      if (!res || !res.ok) return { ok: false, error: `HTTP ${res?.status || 'error'}` };
      const $ = cheerio.load(await res.text());
      const seen = new Set();
      const items = [];
      $('.updates-element').each((_, el) => {
        const $el = $(el);
        const $mangaLink = $el.find('a[href*="/manga/"]').first();
        const rawHref = ($mangaLink.attr('href') || '').trim();
        if (!rawHref) return;
        const mangaUrl = resolveUrl(DOMAIN, rawHref.replace(/^\//, ''));
        if (seen.has(mangaUrl)) return;
        seen.add(mangaUrl);
        const title =
          $el.find('.updates-element-info a, h2 a').first().text().trim() ||
          $mangaLink.attr('title') ||
          $mangaLink.text().trim();
        if (!title) return;
        const rawCover = ($el.find('img').first().attr('src') || '').trim();
        const latestChapterLabel = $el.find('a[href*="chaptered.php"]').first().text().trim();
        items.push({
          title,
          mangaUrl,
          coverUrl: rawCover ? resolveUrl(DOMAIN, rawCover.replace(/^\//, '')) : '',
          latestChapterLabel,
        });
      });

      const totalPages = items.length >= 20 ? Math.max(page + 1, 20) : page;
      return { ok: true, siteId: SITE_ID, page, totalPages, items };
    } catch (err) {
      if (isAbortError(err, signal)) {
        return { ok: false, aborted: true, siteId: SITE_ID, page, totalPages: 1, items: [] };
      }
      return { ok: false, error: String(err?.message || err) };
    }
  }
}

const service = new DemonicscansService();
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
