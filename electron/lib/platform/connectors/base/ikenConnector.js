/**
 * Shared Iken / Next.js Manga Connector Factory (used by HiveToons, Vortex Scans, etc.).
 */
const cheerio = require('cheerio');
const { HtmlConnectorService } = require('./HtmlConnectorService');
const { USER_AGENT, resolveUrl, getFileExt } = require('../../../download/connector/htmlConnectorUtils');

const DEFAULT_PAGE_SIZE = 24;

function isAbortError(err, signal) {
  return Boolean(signal?.aborted || err?.name === 'AbortError');
}

function parseChapterNum(href, title) {
  const m = String(href || '').match(/chapter-(\d+(?:\.\d+)?)/i) || String(title || '').match(/(\d+(?:\.\d+)?)/);
  return m ? parseFloat(m[1]) : Number.MAX_SAFE_INTEGER;
}

function unquoteJsString(rawLiteral) {
  if (!rawLiteral || rawLiteral === 'null') return '';
  try {
    return String(JSON.parse(rawLiteral)).trim();
  } catch {
    return String(rawLiteral)
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
      .trim();
  }
}

function formatIkenChapterTitle(num, rawTitleLiteral) {
  const numStr = Number.isFinite(num) && num < Number.MAX_SAFE_INTEGER ? String(num) : '';
  const decoded = unquoteJsString(rawTitleLiteral);
  if (!decoded) return numStr ? `Chapter ${numStr}` : 'Chapter';
  if (!numStr) return decoded;
  const escapedNum = numStr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const redundantPrefixRe = new RegExp(`^(?:Ep\\.?|Chapter|Ch\\.?)\\s*${escapedNum}\\b\\s*[:\\-–]?\\s*`, 'i');
  const subtitle = decoded.replace(redundantPrefixRe, '').trim();
  return subtitle ? `Chapter ${numStr}: ${subtitle}` : `Chapter ${numStr}`;
}

function parseHydratedIkenChapters(html, normalizedDomain, slug) {
  if (!html || !slug) return [];
  const rawHtml = String(html);
  const re = /\{id:\d+,slug:"([^"]+)",number:([0-9.]+)(?:,title:("(?:[^"\\]|\\.)*"|null))?/g;
  const matches = [...rawHtml.matchAll(re)];
  if (!matches.length) return [];

  const records = [];
  const pidCounts = new Map();
  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i];
    const chSlug = m[1];
    const num = parseFloat(m[2]);
    if (!chSlug || !Number.isFinite(num)) continue;

    const nextStart = i + 1 < matches.length ? matches[i + 1].index : m.index + 600;
    const sliceEnd = Math.min(nextStart, m.index + 600);
    const windowStr = rawHtml.slice(m.index, sliceEnd);
    const pidMatch = windowStr.match(/mangaPostId:(\d+)/);
    const mangaPostId = pidMatch ? pidMatch[1] : null;
    if (!mangaPostId && !/^(?:chapter|ch|ep)-/i.test(chSlug)) continue;
    if (mangaPostId) {
      pidCounts.set(mangaPostId, (pidCounts.get(mangaPostId) || 0) + 1);
    }
    records.push({ chSlug, num, rawTitle: m[3] || '', mangaPostId });
  }

  let primaryPostId = null;
  if (pidCounts.size > 1) {
    // Prefer manga object's exact id matching this series slug if present, else dominant count
    const seriesPidMatch = rawHtml.match(new RegExp(`\\{id:(\\d+),slug:"${slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
    if (seriesPidMatch && pidCounts.has(seriesPidMatch[1])) {
      primaryPostId = seriesPidMatch[1];
    } else {
      let bestCount = -1;
      for (const [pid, count] of pidCounts.entries()) {
        if (count > bestCount) {
          bestCount = count;
          primaryPostId = pid;
        }
      }
    }
  }

  const chapters = [];
  for (const rec of records) {
    if (primaryPostId && rec.mangaPostId && rec.mangaPostId !== primaryPostId) continue;
    const absUrl = `${normalizedDomain}series/${encodeURIComponent(slug)}/${rec.chSlug}`;
    chapters.push({
      url: absUrl,
      title: formatIkenChapterTitle(rec.num, rec.rawTitle),
      num: rec.num,
    });
  }
  return chapters;
}

function parseIkenChapters(html, $, normalizedDomain, slug) {
  const byUrl = new Map();

  for (const ch of parseHydratedIkenChapters(html, normalizedDomain, slug)) {
    if (!byUrl.has(ch.url)) byUrl.set(ch.url, ch);
  }

  $('a[href*="/chapter-"]').each((_, el) => {
    const rawHref = ($(el).attr('href') || '').trim();
    if (!rawHref) return;
    if (slug && !rawHref.includes(`/series/${slug}/`)) return;
    const absUrl = resolveUrl(normalizedDomain, rawHref.replace(/^\//, ''));
    if (byUrl.has(absUrl)) return;
    const chTitle = $(el)
      .text()
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^(?:Start Reading|Read First|Continue Reading)\s*/i, '')
      .trim();
    const num = parseChapterNum(absUrl, chTitle);
    byUrl.set(absUrl, {
      url: absUrl,
      title: chTitle || (Number.isFinite(num) && num < Number.MAX_SAFE_INTEGER ? `Chapter ${num}` : absUrl),
      num,
    });
  });

  const sorted = [...byUrl.values()].sort((a, b) => a.num - b.num);
  return sorted.map(({ url, title }) => ({ url, title }));
}

function createIkenConnectorService({ siteId, label, domain }) {
  const normalizedDomain = domain.endsWith('/') ? domain : `${domain}/`;

  class IkenService extends HtmlConnectorService {
    constructor() {
      super({
        domain: normalizedDomain,
        label,
        siteId,
        imageReferer: normalizedDomain,
        selectors: {},
      });
    }

    async load(url, options = {}) {
      const trimmed = String(url || '').trim();
      if (!trimmed) return { ok: false, error: 'URL trống.' };
      if (options.signal?.aborted) return { ok: false, aborted: true, error: 'Đã huỷ.' };

      const doFetch = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
      try {
        const res = await doFetch(trimmed, {
          headers: { 'User-Agent': options.userAgent || USER_AGENT, Referer: normalizedDomain },
          redirect: 'follow',
          ...(options.signal ? { signal: options.signal } : {}),
        });
        if (!res || !res.ok) {
          return { ok: false, error: `HTTP ${res?.status || 'error'}` };
        }
        const html = await res.text();
        const $ = cheerio.load(html);
        const title = $('h1').first().text().trim() || $('title').first().text().trim();
        if (!title) return { ok: false, error: `Không đọc được tiêu đề từ ${label}.` };

        let coverUrl =
          $('meta[property="og:image"]').attr('content') ||
          $('img[src*="featured"], img[src*="cover"]').first().attr('src') ||
          '';
        if (coverUrl && !/^https?:\/\//i.test(coverUrl)) {
          coverUrl = resolveUrl(trimmed, coverUrl);
        }

        let slug = '';
        try {
          const u = new URL(trimmed, normalizedDomain);
          const sm = u.pathname.match(/\/series\/([^/]+)/);
          if (sm) slug = decodeURIComponent(sm[1]);
        } catch {
          /* */
        }

        const chapters = parseIkenChapters(html, $, normalizedDomain, slug);

        return {
          ok: true,
          manga: {
            title,
            coverUrl,
            mangaUrl: trimmed,
            mangaId: slug,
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

    async fetchChapterImages(chapterUrl, referer, options = {}) {
      const trimmed = String(chapterUrl || '').trim();
      if (!trimmed) throw new Error('URL chương trống.');
      const doFetch = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
      const res = await doFetch(trimmed, {
        headers: { 'User-Agent': USER_AGENT, Referer: referer || normalizedDomain },
        redirect: 'follow',
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (!res || !res.ok) {
        throw new Error(`Không tải được trang chương (HTTP ${res?.status || '?'})`);
      }
      const html = await res.text();
      const $ = cheerio.load(html);
      const images = [];
      const seen = new Set();

      $('.comic-images-wrapper img, .image-container img').each((_, el) => {
        const src = ($(el).attr('src') || $(el).attr('data-src') || '').trim();
        if (!src || !/^https?:\/\//i.test(src) || seen.has(src)) return;
        seen.add(src);
        images.push({ imageUrl: src, ext: getFileExt(src) || 'webp' });
      });

      if (!images.length) {
        throw new Error(`Không tìm thấy ảnh chương trên ${label} (có thể chương bị khóa xu).`);
      }
      return images;
    }

    async fetchLatestUpdates(options = {}) {
      const signal = options.signal || null;
      if (signal?.aborted) {
        return { ok: false, aborted: true, siteId, page: 1, totalPages: 1, items: [] };
      }
      const page = Math.max(1, Math.floor(Number(options.page) || 1));
      const search = String(options.latestUpdatesSearch || '').trim();
      const doFetch = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
      const apiUrl =
        `${normalizedDomain}api/query?page=${page}&perPage=${DEFAULT_PAGE_SIZE}&orderBy=updatedAt&orderDirection=desc` +
        (search ? `&searchTerm=${encodeURIComponent(search)}` : '');

      try {
        const res = await doFetch(apiUrl, {
          headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', Referer: normalizedDomain },
          ...(signal ? { signal } : {}),
        });
        if (!res || !res.ok) {
          return { ok: false, error: `HTTP ${res?.status || 'error'}` };
        }
        const data = await res.json();
        const posts = Array.isArray(data?.posts) ? data.posts : [];
        const totalCount = Number(data?.totalCount || posts.length || 0);
        const totalPages = Math.max(1, Math.ceil(totalCount / DEFAULT_PAGE_SIZE));

        const items = posts
          .filter((p) => p && p.slug && p.postTitle)
          .map((p) => {
            const firstCh = Array.isArray(p.chapters) && p.chapters[0];
            const latestChapterLabel = firstCh?.number != null ? `Chapter ${firstCh.number}` : '';
            return {
              title: String(p.postTitle).trim(),
              mangaUrl: `${normalizedDomain}series/${encodeURIComponent(p.slug)}`,
              coverUrl: String(p.featuredImage || '').trim(),
              latestChapterLabel,
            };
          });

        return { ok: true, siteId, page, totalPages, items };
      } catch (err) {
        if (isAbortError(err, signal)) {
          return { ok: false, aborted: true, siteId, page, totalPages: 1, items: [] };
        }
        return { ok: false, error: String(err?.message || err) };
      }
    }
  }

  const service = new IkenService();
  return {
    SITE_ID: siteId,
    LABEL: label,
    DOMAIN: normalizedDomain,
    service,
    load: (url, options) => service.load(url, options),
    downloadChapter: (payload, connector) => service.downloadChapter(payload, connector || label),
    fetchChapterImages: (chapterUrl, referer, options) =>
      service.fetchChapterImages(chapterUrl, referer, options),
    fetchLatestUpdates: (options) => service.fetchLatestUpdates(options || {}),
  };
}

module.exports = { createIkenConnectorService, parseIkenChapters };
