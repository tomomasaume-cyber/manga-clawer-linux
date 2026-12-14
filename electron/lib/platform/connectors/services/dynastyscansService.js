const cheerio = require('cheerio');
const { HtmlConnectorService } = require('../base/HtmlConnectorService');
const { USER_AGENT, resolveUrl, getFileExt } = require('../../../download/connector/htmlConnectorUtils');

const SITE_ID = 'dynastyscans';
const LABEL = 'Dynasty Reader';
const DOMAIN = 'https://dynasty-scans.com/';

function isAbortError(err, signal) {
  return Boolean(signal?.aborted || err?.name === 'AbortError');
}

function parseDynastyPages(html) {
  const m = String(html || '').match(/var\s+pages\s*=\s*(\[[\s\S]*?\]);?/);
  if (!m) return [];
  try {
    const arr = JSON.parse(m[1]);
    return arr
      .map((item) => (typeof item?.image === 'string' ? item.image.trim() : ''))
      .filter(Boolean)
      .map((src) => resolveUrl(DOMAIN, src.replace(/^\//, '')));
  } catch {
    return [];
  }
}

class DynastyscansService extends HtmlConnectorService {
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
      let res = await doFetch(trimmed, {
        headers: reqHeaders,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (!res || !res.ok) return { ok: false, error: `HTTP ${res?.status || 'error'}` };
      let html = await res.text();
      let $ = cheerio.load(html);
      let canonicalUrl = trimmed;

      // If chapter URL pasted, follow parent /series/ link if present
      if (/\/chapters\//i.test(trimmed)) {
        const parentSeries = $('#chapter-title a[href*="/series/"], h3 a[href*="/series/"]').first().attr('href');
        if (parentSeries) {
          canonicalUrl = resolveUrl(DOMAIN, parentSeries.replace(/^\//, ''));
          const sr = await doFetch(canonicalUrl, {
            headers: reqHeaders,
            ...(options.signal ? { signal: options.signal } : {}),
          });
          if (sr?.ok) {
            html = await sr.text();
            $ = cheerio.load(html);
          }
        }
      }

      const title =
        $('h2.tag-title b').first().text().trim() ||
        $('h2.tag-title').first().text().trim() ||
        $('#chapter-title b').first().text().trim() ||
        $('title').first().text().trim();
      if (!title) return { ok: false, error: 'Không đọc được tên truyện Dynasty Reader.' };

      const rawCover = ($('img.thumbnail').first().attr('src') || $('meta[property="og:image"]').attr('content') || '').trim();
      const coverUrl = rawCover ? resolveUrl(DOMAIN, rawCover.replace(/^\//, '')) : '';

      const seen = new Set();
      const chapters = [];
      $('dl.chapter-list dd a.name, a.name[href*="/chapters/"]').each((_, el) => {
        const href = ($(el).attr('href') || '').trim();
        if (!href) return;
        const absUrl = resolveUrl(DOMAIN, href.replace(/^\//, ''));
        if (seen.has(absUrl)) return;
        seen.add(absUrl);
        chapters.push({ url: absUrl, title: $(el).text().replace(/\s+/g, ' ').trim() || absUrl });
      });

      if (chapters.length === 0 && /\/chapters\//i.test(canonicalUrl)) {
        chapters.push({ url: canonicalUrl, title });
      }

      return {
        ok: true,
        manga: { title, coverUrl, mangaUrl: canonicalUrl, mangaId: '', siteId: SITE_ID, sourceLabel: LABEL },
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
    if (!res || !res.ok) throw new Error(`Không tải được chương Dynasty Reader (HTTP ${res?.status || '?'})`);
    const urls = parseDynastyPages(await res.text());
    if (!urls.length) throw new Error('Không tìm thấy ảnh chương Dynasty Reader.');
    return urls.map((imageUrl) => ({ imageUrl, ext: getFileExt(imageUrl) || 'png' }));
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
      ? `${DOMAIN}search?q=${encodeURIComponent(search)}&classes%5B%5D=Series&page=${page}`
      : `${DOMAIN}chapters/added?page=${page}`;

    try {
      const res = await doFetch(targetUrl, {
        headers: { 'User-Agent': USER_AGENT, Referer: DOMAIN },
        ...(signal ? { signal } : {}),
      });
      if (!res || !res.ok) return { ok: false, error: `HTTP ${res?.status || 'error'}` };
      const $ = cheerio.load(await res.text());
      const seen = new Set();
      const items = [];

      if (search) {
        $('a.name[href*="/series/"]').each((_, el) => {
          const href = ($(el).attr('href') || '').trim();
          const title = $(el).text().trim();
          if (!href || !title) return;
          const mangaUrl = resolveUrl(DOMAIN, href.replace(/^\//, ''));
          if (seen.has(mangaUrl)) return;
          seen.add(mangaUrl);
          items.push({ title, mangaUrl, coverUrl: '', latestChapterLabel: '' });
        });
      } else {
        $('dl.chapter-list dd').each((_, el) => {
          const $a = $(el).find('a.name').first();
          const href = ($a.attr('href') || '').trim();
          const title = $a.text().trim();
          if (!href || !title) return;
          const mangaUrl = resolveUrl(DOMAIN, href.replace(/^\//, ''));
          if (seen.has(mangaUrl)) return;
          seen.add(mangaUrl);
          items.push({ title, mangaUrl, coverUrl: '', latestChapterLabel: '' });
        });
      }

      let totalPages = page;
      $('.pagination a[href]').each((_, el) => {
        const n = Number($(el).text().trim());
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

const service = new DynastyscansService();
module.exports = {
  SITE_ID,
  LABEL,
  DOMAIN,
  service,
  parseDynastyPages,
  load: (u, o) => service.load(u, o),
  downloadChapter: (p, c) => service.downloadChapter(p, c || LABEL),
  fetchChapterImages: (u, r, o) => service.fetchChapterImages(u, r, o),
  fetchLatestUpdates: (o) => service.fetchLatestUpdates(o || {}),
};
