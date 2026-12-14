/**
 * MonfanVN (DoraPocket) Connector Service — https://monfanvn.blogspot.com/p/oc-truyen-dorapocket.html
 *
 * Reads the DoraPocket R2 JSON catalog (with dynamic discovery fallback from dp-reader.js).
 * Supports both:
 * - Root DoraPocket URL (/p/oc-truyen-dorapocket.html) -> all catalog volumes as selectable chapters
 * - Specific Book URL (?book=<folder>) -> TOC chapter slices from that volume
 */
const { HtmlConnectorService } = require('../base/HtmlConnectorService');
const { USER_AGENT, resolveUrl, getFileExt } = require('../../../download/connector/htmlConnectorUtils');

const SITE_ID = 'monfanvn';
const LABEL = 'MonfanVN';
const DOMAIN = 'https://monfanvn.blogspot.com/';
const EXTRA_DOMAINS = ['https://www.monfanvn.blogspot.com/'];
const DORAPOCKET_PAGE_URL = 'https://monfanvn.blogspot.com/p/oc-truyen-dorapocket.html';
const DEFAULT_CATALOG_URL = 'https://pub-dfc75fe8c9fc451fb46b53169859bb2d.r2.dev/catalog.json';
const COLLECTION_TITLE = 'Tủ truyện DoraPocket — MonfanVN';
const COLLECTION_DESCRIPTION =
  'Tủ truyện DoraPocket trên MonfanVN — bộ sưu tập Doraemon & Fujiko F. Fujio.';
const LATEST_UPDATES_PAGE_SIZE = 24;
const CATALOG_CACHE_TTL_MS = 60 * 1000;
const MAX_URL_LENGTH = 2048;

function isPrivateOrLocalHostname(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h === '0.0.0.0' || h === '::1' || h.endsWith('.local') || h.endsWith('.internal')) {
    return true;
  }
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) {
    return true;
  }
  const m172 = h.match(/^172\.(\d+)\./);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  if (/^(?:fc|fd)[0-9a-f:]*:/i.test(h) || /^fe80:/i.test(h) || /^::ffff:127\./i.test(h)) {
    return true;
  }
  return false;
}

function isSafePublicHttpUrl(rawUrl, requireHttps = false) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    if (requireHttps) {
      if (parsed.protocol !== 'https:') return false;
    } else if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return false;
    }
    if (isPrivateOrLocalHostname(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

function isAbortError(err, signal) {
  return Boolean(signal?.aborted || err?.name === 'AbortError');
}

function buildBookUrl(folderOrId) {
  return `${DORAPOCKET_PAGE_URL}?book=${encodeURIComponent(String(folderOrId || '').trim())}`;
}

function parseMonfanvnUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed, DOMAIN);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'monfanvn.blogspot.com' && host !== 'www.monfanvn.blogspot.com') {
      return null;
    }
    const book = (parsed.searchParams.get('book') || '').trim();
    const rawCh = (parsed.searchParams.get('ch') || '').trim();
    const validChSyntax = /^\d+$/.test(rawCh);
    const chNum = validChSyntax ? Number(rawCh) : NaN;
    const hasInvalidCh = Boolean(rawCh) && (!validChSyntax || chNum < 1);
    return {
      url: parsed.toString(),
      book: book || null,
      chIndex: !hasInvalidCh && Number.isFinite(chNum) && chNum >= 1 ? chNum : null,
      hasInvalidCh,
    };
  } catch {
    return null;
  }
}

function sanitizeBookPages(pages) {
  if (!Array.isArray(pages)) return [];
  return pages
    .map((u) => (typeof u === 'string' ? u.trim() : ''))
    .filter((u) => isSafePublicHttpUrl(u, false));
}

/**
 * Split a DoraPocket book's pages into ordered chapters using its 1-based TOC markers.
 */
function buildBookChapterSlices(book) {
  if (!book || typeof book !== 'object') return [];
  const pages = sanitizeBookPages(book.pages);
  if (pages.length === 0) return [];

  const rawChapters = Array.isArray(book.chapters) ? book.chapters : [];
  const markers = rawChapters
    .map((ch, i) => {
      const pageNum = Number(ch?.page);
      const startIdx = Number.isFinite(pageNum) && pageNum >= 1
        ? Math.min(pages.length - 1, Math.floor(pageNum) - 1)
        : -1;
      const title = String(ch?.title || '').trim() || `Chương ${i + 1}`;
      return { startIdx, title };
    })
    .filter((m) => m.startIdx >= 0)
    .sort((a, b) => a.startIdx - b.startIdx);

  // Deduplicate markers sharing the same starting page offset
  const uniqueMarkers = [];
  for (const m of markers) {
    if (uniqueMarkers.length > 0 && uniqueMarkers[uniqueMarkers.length - 1].startIdx === m.startIdx) {
      continue;
    }
    uniqueMarkers.push(m);
  }

  if (uniqueMarkers.length === 0) {
    return [{ title: String(book.title || '').trim() || 'Toàn bộ', pages }];
  }

  const slices = [];
  if (uniqueMarkers[0].startIdx > 0) {
    slices.push({
      title: 'Bìa & Giới thiệu',
      pages: pages.slice(0, uniqueMarkers[0].startIdx),
    });
  }

  for (let i = 0; i < uniqueMarkers.length; i += 1) {
    const start = uniqueMarkers[i].startIdx;
    const end = i + 1 < uniqueMarkers.length ? uniqueMarkers[i + 1].startIdx : pages.length;
    const slicePages = pages.slice(start, end);
    if (slicePages.length > 0) {
      slices.push({ title: uniqueMarkers[i].title, pages: slicePages });
    }
  }

  return slices.length > 0
    ? slices
    : [{ title: String(book.title || '').trim() || 'Toàn bộ', pages }];
}

function findBookInCatalog(catalog, queryBook) {
  if (!Array.isArray(catalog) || !queryBook) return null;
  const q = String(queryBook).trim();
  const qLower = q.toLowerCase();
  return (
    catalog.find((b) => String(b?.folder || '').trim() === q) ||
    catalog.find((b) => String(b?.id || '').trim() === q) ||
    catalog.find((b) => String(b?.folder || '').trim().toLowerCase() === qLower) ||
    catalog.find((b) => String(b?.id || '').trim().toLowerCase() === qLower) ||
    catalog.find((b) => String(b?.title || '').trim().toLowerCase() === qLower) ||
    null
  );
}

class MonfanvnService extends HtmlConnectorService {
  constructor() {
    super({
      domain: DOMAIN,
      label: LABEL,
      siteId: SITE_ID,
      imageReferer: DOMAIN,
      selectors: {},
    });
    this._catalogCache = null;
  }

  clearCatalogCache() {
    this._catalogCache = null;
  }

  async discoverCatalogUrl({ signal, fetchImpl }) {
    const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch;
    const pageRes = await doFetch(DORAPOCKET_PAGE_URL, {
      headers: { 'User-Agent': USER_AGENT, Referer: DOMAIN },
      ...(signal ? { signal } : {}),
    });
    if (!pageRes || !pageRes.ok) return null;
    const html = await pageRes.text();
    const scriptMatch = html.match(/<script\b[^>]+src=['"]([^'"]*dp-reader[^'"]*\.js(?:\?[^'"]*)?)['"]/i);
    if (!scriptMatch) return null;
    const scriptUrl = resolveUrl(DORAPOCKET_PAGE_URL, scriptMatch[1]);
    if (!isSafePublicHttpUrl(scriptUrl, true)) return null;

    const jsRes = await doFetch(scriptUrl, {
      headers: { 'User-Agent': USER_AGENT, Referer: DOMAIN },
      ...(signal ? { signal } : {}),
    });
    if (!jsRes || !jsRes.ok) return null;
    const js = await jsRes.text();
    const catMatch =
      js.match(/R2_CATALOG_URL\s*=\s*['"](https:\/\/[^'"]+)['"]/) ||
      js.match(/['"](https:\/\/[^'"]+\/catalog\.json(?:\?[^'"]*)?)['"]/);
    if (!catMatch) return null;
    return isSafePublicHttpUrl(catMatch[1], true) ? catMatch[1] : null;
  }

  async fetchCatalog({ signal, fetchImpl } = {}) {
    if (signal?.aborted) return { ok: false, aborted: true, items: [] };
    const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch;

    if (
      this._catalogCache &&
      this._catalogCache.fetchRef === doFetch &&
      Date.now() - this._catalogCache.ts < CATALOG_CACHE_TTL_MS
    ) {
      return { ok: true, items: this._catalogCache.items };
    }

    const tryFetchJson = async (url) => {
      const res = await doFetch(url, {
        headers: {
          'User-Agent': USER_AGENT,
          Referer: DOMAIN,
          Accept: 'application/json, */*',
        },
        ...(signal ? { signal } : {}),
      });
      if (!res || !res.ok) {
        return { ok: false, status: res?.status };
      }
      const data = await res.json();
      if (!Array.isArray(data)) {
        return { ok: false, error: 'Catalog không đúng định dạng mảng JSON.' };
      }
      const valid = data.filter(
        (item) => item && typeof item === 'object' && sanitizeBookPages(item.pages).length > 0
      );
      return { ok: true, items: valid };
    };

    try {
      let result = await tryFetchJson(DEFAULT_CATALOG_URL);
      if (!result.ok && !signal?.aborted) {
        const discoveredUrl = await this.discoverCatalogUrl({ signal, fetchImpl: doFetch });
        if (discoveredUrl && discoveredUrl !== DEFAULT_CATALOG_URL) {
          result = await tryFetchJson(discoveredUrl);
        }
      }
      if (signal?.aborted) return { ok: false, aborted: true, items: [] };
      if (!result.ok) {
        return {
          ok: false,
          error: result.error || `Không tải được catalog DoraPocket (HTTP ${result.status || '?'})`,
          items: [],
        };
      }
      this._catalogCache = { items: result.items, fetchRef: doFetch, ts: Date.now() };
      return { ok: true, items: result.items };
    } catch (err) {
      if (isAbortError(err, signal)) return { ok: false, aborted: true, items: [] };
      return { ok: false, error: String(err?.message || err), items: [] };
    }
  }

  async load(url, options = {}) {
    const trimmed = String(url || '').trim();
    if (!trimmed) return { ok: false, error: 'URL trống.' };
    if (options.signal?.aborted) return { ok: false, aborted: true, error: 'Đã huỷ.' };

    const parsed = parseMonfanvnUrl(trimmed);
    if (!parsed) {
      return { ok: false, error: 'URL không thuộc monfanvn.blogspot.com.' };
    }

    const catalogRes = await this.fetchCatalog({
      signal: options.signal,
      fetchImpl: options.fetchImpl,
    });
    if (catalogRes.aborted || options.signal?.aborted) {
      return { ok: false, aborted: true, error: 'Đã huỷ.' };
    }
    if (!catalogRes.ok) {
      return { ok: false, error: catalogRes.error || 'Không tải được danh mục truyện MonfanVN.' };
    }

    const catalog = catalogRes.items;
    if (!catalog.length) {
      return { ok: false, error: 'Danh mục DoraPocket trống.' };
    }

    if (parsed.book) {
      const book = findBookInCatalog(catalog, parsed.book);
      if (!book) {
        return { ok: false, error: `Không tìm thấy tập "${parsed.book}" trong DoraPocket.` };
      }
      const key = book.folder || book.id || book.title;
      const canonicalBookUrl = buildBookUrl(key);
      const slices = buildBookChapterSlices(book);
      const coverCandidate = isSafePublicHttpUrl(book.cover, false)
        ? book.cover
        : sanitizeBookPages(book.pages)[0] || '';
      return {
        ok: true,
        manga: {
          title: String(book.title || '').trim() || key,
          coverUrl: coverCandidate,
          description: String(book.synopsis || '').trim(),
          mangaUrl: canonicalBookUrl,
          mangaId: String(book.id || book.folder || key),
          siteId: SITE_ID,
          sourceLabel: LABEL,
        },
        chapters: slices.map((slice, idx) => ({
          url: `${canonicalBookUrl}&ch=${idx + 1}`,
          title: slice.title,
        })),
      };
    }

    const firstBook = catalog[0];
    const firstCover = isSafePublicHttpUrl(firstBook?.cover, false)
      ? firstBook.cover
      : sanitizeBookPages(firstBook?.pages)[0] || '';

    return {
      ok: true,
      manga: {
        title: COLLECTION_TITLE,
        coverUrl: firstCover,
        description: COLLECTION_DESCRIPTION,
        mangaUrl: DORAPOCKET_PAGE_URL,
        mangaId: 'dorapocket',
        siteId: SITE_ID,
        sourceLabel: LABEL,
      },
      chapters: catalog.map((book) => {
        const key = book.folder || book.id || book.title;
        return {
          url: buildBookUrl(key),
          title: String(book.title || '').trim() || key,
        };
      }),
    };
  }

  async fetchChapterImages(chapterUrl, referer, options = {}) {
    const parsed = parseMonfanvnUrl(chapterUrl);
    if (!parsed || !parsed.book || parsed.hasInvalidCh) {
      throw new Error('URL chương MonfanVN không hợp lệ.');
    }

    const catalogRes = await this.fetchCatalog({
      signal: options.signal,
      fetchImpl: options.fetchImpl,
    });
    if (catalogRes.aborted) {
      const err = new Error('Đã huỷ.');
      err.name = 'AbortError';
      throw err;
    }
    if (!catalogRes.ok) {
      throw new Error(catalogRes.error || 'Không tải được catalog MonfanVN.');
    }

    const book = findBookInCatalog(catalogRes.items, parsed.book);
    if (!book) {
      throw new Error(`Không tìm thấy truyện "${parsed.book}" trên MonfanVN.`);
    }

    let pages;
    if (parsed.chIndex !== null) {
      const slices = buildBookChapterSlices(book);
      const slice = slices[parsed.chIndex - 1];
      if (!slice) {
        throw new Error(`Không tìm thấy chương #${parsed.chIndex} của "${book.title || parsed.book}".`);
      }
      pages = slice.pages;
    } else {
      pages = sanitizeBookPages(book.pages);
    }

    if (!pages.length) {
      throw new Error('Không tìm thấy ảnh hợp lệ cho chương này.');
    }

    return pages.map((imageUrl) => ({
      imageUrl,
      ext: getFileExt(imageUrl) || 'avif',
    }));
  }

  async fetchLatestUpdates(options = {}) {
    const signal = options.signal || null;
    if (signal?.aborted) {
      return { ok: false, aborted: true, siteId: SITE_ID, page: 1, totalPages: 1, items: [] };
    }

    const catalogRes = await this.fetchCatalog({ signal, fetchImpl: options.fetchImpl });
    if (catalogRes.aborted || signal?.aborted) {
      return { ok: false, aborted: true, siteId: SITE_ID, page: 1, totalPages: 1, items: [] };
    }
    if (!catalogRes.ok) {
      return { ok: false, error: catalogRes.error || 'Không tải được danh sách MonfanVN.' };
    }

    const query = String(options.latestUpdatesSearch || '').trim().toLocaleLowerCase('vi');
    const filtered = query
      ? catalogRes.items.filter((book) => {
          const hay = `${book.title || ''} ${book.category || ''} ${book.synopsis || ''}`.toLocaleLowerCase('vi');
          return hay.includes(query);
        })
      : catalogRes.items;

    const totalPages = Math.max(1, Math.ceil(filtered.length / LATEST_UPDATES_PAGE_SIZE));
    const requestedPage = Math.max(1, Math.floor(Number(options.page) || 1));
    const page = Math.min(totalPages, requestedPage);
    const start = (page - 1) * LATEST_UPDATES_PAGE_SIZE;
    const pageItems = filtered.slice(start, start + LATEST_UPDATES_PAGE_SIZE);

    const items = pageItems.map((book) => {
      const key = book.folder || book.id || book.title;
      const pages = sanitizeBookPages(book.pages);
      const coverUrl = isSafePublicHttpUrl(book.cover, false) ? book.cover : pages[0] || '';
      const chCount = Array.isArray(book.chapters) && book.chapters.length > 0 ? book.chapters.length : 1;
      const latestChapterLabel = `${chCount} chương · ${pages.length} trang`;
      return {
        title: String(book.title || '').trim() || key,
        mangaUrl: buildBookUrl(key),
        coverUrl,
        latestChapterLabel,
      };
    });

    return {
      ok: true,
      siteId: SITE_ID,
      page,
      totalPages,
      items,
    };
  }
}

const service = new MonfanvnService();

module.exports = {
  SITE_ID,
  LABEL,
  DOMAIN,
  EXTRA_DOMAINS,
  DORAPOCKET_PAGE_URL,
  DEFAULT_CATALOG_URL,
  LATEST_UPDATES_PAGE_SIZE,
  MonfanvnService,
  service,
  isSafePublicHttpUrl,
  parseMonfanvnUrl,
  buildBookUrl,
  buildBookChapterSlices,
  findBookInCatalog,
  load: (url, options) => service.load(url, options),
  clearCatalogCache: () => service.clearCatalogCache(),
  downloadChapter: (payload, connector) => service.downloadChapter(payload, connector || LABEL),
  fetchChapterImages: (chapterUrl, referer, options) =>
    service.fetchChapterImages(chapterUrl, referer, options),
  fetchLatestUpdates: (options) => service.fetchLatestUpdates(options || {}),
};
