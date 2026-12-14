/**
 * Shared GigaViewer Connector Factory (used by Tonari no Young Jump, Shonen Jump+, etc.).
 * Reuses the verified GigaViewer episode-json + 4x4 grid descrambling pipeline.
 */
const fs = require('fs');
const path = require('path');
const cheerio = require('cheerio');
const { ApiConnectorService } = require('./ApiConnectorService');
const { formatChapterTitle } = require('../../../shared/mangaUtils');
const { runComicDaysGrid } = require('../../../download/drmHeavyWorkerPool');
const { USER_AGENT, resolveUrl } = require('../../../download/connector/htmlConnectorUtils');

const CHAPTER_FETCH_LIMIT = 50;
const HOME_PAGE_SIZE = 48;

function isAbortError(err, signal) {
  return Boolean(signal?.aborted || err?.name === 'AbortError');
}

function extractEpisodeJsonFromHtml(html) {
  const $ = cheerio.load(String(html || ''));
  const $el = $('#episode-json');
  if (!$el.length) return null;
  const raw = ($el.attr('data-value') || $el.text() || '').trim();
  return raw || null;
}

function createGigaViewerConnectorService({ siteId, label, domain }) {
  const normalizedDomain = domain.endsWith('/') ? domain : `${domain}/`;
  const chapterListApi = `${normalizedDomain}api/viewer/pagination_readable_products`;
  const headers = {
    Accept: 'text/html,application/xhtml+xml,application/json',
    'User-Agent': USER_AGENT,
    Referer: normalizedDomain,
  };

  async function fetchEpisodeJson(episodeUrl, signal) {
    const res = await fetch(episodeUrl, { headers, ...(signal ? { signal } : {}) });
    if (!res || !res.ok) return null;
    const html = await res.text();
    const jsonStr = extractEpisodeJsonFromHtml(html);
    if (!jsonStr) return null;
    try {
      return JSON.parse(jsonStr);
    } catch {
      return null;
    }
  }

  class GigaViewerApiClient {
    constructor() {
      this.domain = normalizedDomain;
    }

    async load(url, options = {}) {
      const trimmed = String(url || '').trim();
      if (!trimmed) return { ok: false, error: 'URL trống.' };
      if (options.signal?.aborted) return { ok: false, aborted: true, error: 'Đã huỷ.' };

      try {
        const episodeJson = await fetchEpisodeJson(trimmed, options.signal);
        const rp = episodeJson?.readableProduct;
        if (!rp) return { ok: false, error: 'Không đọc được episode-json từ trang.' };

        const series = rp.series || null;
        const title = String(series?.title || rp.title || '').trim();
        if (!title) return { ok: false, error: 'Không đọc được tên truyện.' };

        const coverUrl = String(series?.thumbnailUri || '').trim();
        const seriesId = series?.id != null ? String(series.id) : '';
        const chapters = [];

        if (seriesId) {
          let offset = 0;
          while (true) {
            if (options.signal?.aborted) return { ok: false, aborted: true, error: 'Đã huỷ.' };
            const apiUrl =
              `${chapterListApi}?type=episode&aggregate_id=${encodeURIComponent(seriesId)}` +
              `&offset=${offset}&limit=${CHAPTER_FETCH_LIMIT}&sort_order=asc&is_guest=1`;
            const res = await fetch(apiUrl, {
              headers: { Accept: 'application/json', Referer: normalizedDomain, 'User-Agent': USER_AGENT },
              ...(options.signal ? { signal: options.signal } : {}),
            });
            if (!res.ok) break;
            let data;
            try {
              data = await res.json();
            } catch {
              break;
            }
            if (!Array.isArray(data) || data.length === 0) break;
            for (const obj of data) {
              const viewerUri = obj?.viewer_uri ? String(obj.viewer_uri) : '';
              if (!viewerUri) continue;
              const rawTitle = obj?.title ? String(obj.title) : viewerUri;
              const isFree = obj?.status?.label === 'is_free';
              const displayTitle = isFree ? rawTitle : `${rawTitle} [有料]`;
              if (!chapters.some((c) => c.url === viewerUri)) {
                chapters.push({ url: viewerUri, title: formatChapterTitle(displayTitle) });
              }
            }
            if (data.length < CHAPTER_FETCH_LIMIT) break;
            offset += data.length;
          }
        }

        if (chapters.length === 0) {
          chapters.push({ url: trimmed, title: formatChapterTitle(String(rp.title || title)) });
        }

        return {
          ok: true,
          manga: {
            title,
            coverUrl,
            mangaUrl: trimmed,
            mangaId: seriesId,
            siteId,
            sourceLabel: label,
          },
          chapters,
        };
      } catch (err) {
        if (isAbortError(err, options.signal)) return { ok: false, aborted: true, error: 'Đã huỷ.' };
        return { ok: false, error: String(err?.message || err) };
      }
    }

    async fetchChapterImages(chapterUrl, _referer, options = {}) {
      const episodeJson = await fetchEpisodeJson(chapterUrl, options?.signal);
      const pages = episodeJson?.readableProduct?.pageStructure?.pages;
      if (!Array.isArray(pages)) {
        throw new Error(`Không đọc được pageStructure trên ${label}.`);
      }
      const images = [];
      for (const page of pages) {
        if (page?.type !== 'main') continue;
        const src = String(page.src || '').trim();
        if (src) {
          images.push({ imageUrl: src, ext: 'jpg', needsDescrambling: true });
        }
      }
      if (!images.length) {
        throw new Error(`Không có ảnh main (có thể tập truyện trên ${label} yêu cầu điểm/đăng nhập).`);
      }
      return images;
    }
  }

  class GigaViewerService extends ApiConnectorService {
    constructor() {
      super({
        domain: normalizedDomain,
        label,
        siteId,
        apiClient: new GigaViewerApiClient(),
        imageReferer: normalizedDomain,
      });
    }

    getUserAgent() {
      return USER_AGENT;
    }

    getImageHeaders() {
      return { Referer: normalizedDomain, 'User-Agent': USER_AGENT };
    }

    async fetchChapterImages(chapterUrl, referer, options) {
      return this.config.apiClient.fetchChapterImages(chapterUrl, referer, options);
    }

    async downloadImageWithRetry(imageUrl, filePath, reqHeaders, maxAttempts = 3, imageInfo = {}) {
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          const res = await fetch(imageUrl, { headers: reqHeaders });
          if (!res.ok) {
            if (attempt === maxAttempts) return { ok: false };
            continue;
          }
          const buf = Buffer.from(await res.arrayBuffer());
          if (!buf.length) {
            if (attempt === maxAttempts) return { ok: false };
            continue;
          }
          const finalBuf = imageInfo.needsDescrambling ? await runComicDaysGrid(buf) : buf;
          fs.mkdirSync(path.dirname(filePath), { recursive: true });
          fs.writeFileSync(filePath, finalBuf);
          if (fs.existsSync(filePath) && fs.statSync(filePath).size > 0) {
            return { ok: true, fileSize: fs.statSync(filePath).size };
          }
        } catch {
          if (attempt === maxAttempts) return { ok: false };
          await new Promise((r) => setTimeout(r, 800));
        }
      }
      return { ok: false };
    }
  }

  const service = new GigaViewerService();

  function parseHomeHtml(html) {
    const $ = cheerio.load(String(html || ''));
    const seen = new Set();
    const items = [];
    $('a[href*="/episode/"]').each((_, el) => {
      const $a = $(el);
      const rawHref = ($a.attr('href') || '').trim();
      if (!rawHref) return;
      const mangaUrl = resolveUrl(normalizedDomain, rawHref.replace(/^\//, ''));
      if (seen.has(mangaUrl)) return;
      const $img = $a.find('img').first();
      const rawCover = ($img.attr('data-src') || $img.attr('src') || '').trim();
      const title =
        $a.find('h4, h3, .series-title, [class*="title"]').first().text().trim() ||
        ($img.attr('alt') || '').trim() ||
        $a.text().replace(/\s+/g, ' ').trim();
      if (!title || title.length < 2) return;
      seen.add(mangaUrl);
      const coverUrl = rawCover ? resolveUrl(normalizedDomain, rawCover.replace(/^\//, '')) : '';
      items.push({ title, mangaUrl, coverUrl, latestChapterLabel: '' });
    });
    return items;
  }

  async function fetchLatestUpdates(options = {}) {
    const signal = options.signal || null;
    if (signal?.aborted) {
      return { ok: false, aborted: true, siteId, page: 1, totalPages: 1, items: [] };
    }
    const page = Math.max(1, Math.floor(Number(options.page) || 1));
    const doFetch = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
    try {
      const res = await doFetch(normalizedDomain, {
        headers,
        ...(signal ? { signal } : {}),
      });
      if (!res || !res.ok) return { ok: false, error: `HTTP ${res?.status || 'error'}` };
      const html = await res.text();
      const allItems = parseHomeHtml(html);
      const totalPages = Math.max(1, Math.ceil(allItems.length / HOME_PAGE_SIZE));
      const clampedPage = Math.min(page, totalPages);
      const start = (clampedPage - 1) * HOME_PAGE_SIZE;
      return {
        ok: true,
        siteId,
        page: clampedPage,
        totalPages,
        items: allItems.slice(start, start + HOME_PAGE_SIZE),
      };
    } catch (err) {
      if (isAbortError(err, signal)) {
        return { ok: false, aborted: true, siteId, page, totalPages: 1, items: [] };
      }
      return { ok: false, error: String(err?.message || err) };
    }
  }

  return {
    SITE_ID: siteId,
    LABEL: label,
    DOMAIN: normalizedDomain,
    service,
    load: (url, options) => service.load(url, options),
    downloadChapter: (payload, connector) => service.downloadChapter(payload, connector || label),
    fetchChapterImages: (chapterUrl, referer, options) =>
      service.fetchChapterImages(chapterUrl, referer, options),
    fetchLatestUpdates,
  };
}

module.exports = { createGigaViewerConnectorService };
