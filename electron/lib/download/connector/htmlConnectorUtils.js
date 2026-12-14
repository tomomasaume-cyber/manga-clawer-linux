/**
 * Helpers tương đương ConnectorServicesImp + MangaUtils (ảnh) cho connector HTML.
 */
const cheerio = require('cheerio');
const { isNavShortcutChapter } = require('../../shared/mangaUtils');

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

/** Khớp Jsoup.connect().get() — ConnectorServicesImp dùng UA mặc định của Jsoup, không phải Chrome đầy đủ. */
const { app } = require('electron');


const IMAGE_EXT_ALLOW = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif']);

const MAX_HTML_BYTES = 15 * 1024 * 1024;
const DEFAULT_HTML_TIMEOUT_MS = 30_000;

function isValidHttpUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

const VPN_REQUIRED_HINT = ' — Trang web này có thể bị nhà mạng chặn. Vui lòng bật VPN (như 1.1.1.1) trước khi tải.';

function resolveUrl(base, href) {
  if (!href) return '';
  const t = String(href).trim();
  if (!t) return '';
  try {
    return new URL(t, base).href;
  } catch {
    return '';
  }
}

function isValidImgSrc(url) {
  if (!url) return false;
  const u = String(url).toLowerCase();
  if (u.includes('googleusercontent.com/') || u.includes('ggpht.com/')) return true;
  for (const ext of IMAGE_EXT_ALLOW) {
    if (u.includes(`.${ext}`)) return true;
  }
  return false;
}

function getFileExt(imageSrc) {
  if (!imageSrc) return '';
  const noQuery = String(imageSrc).split('?')[0];
  const seg = noQuery.split('/').pop() || '';
  const dot = seg.lastIndexOf('.');
  if (dot <= 0) {
    // Blogger / googleusercontent URLs often have no extension
    if (imageSrc.includes('googleusercontent.com/') || imageSrc.includes('ggpht.com/')) {
      return 'jpg';
    }
    return '';
  }
  const ext = seg.slice(dot + 1).toLowerCase();
  if (IMAGE_EXT_ALLOW.has(ext)) return ext;
  if (imageSrc.includes('googleusercontent.com/') || imageSrc.includes('ggpht.com/')) {
    return 'jpg';
  }
  return '';
}

function getImageSrcFromEl($el) {
  const src = ($el.attr('src') || '').trim();
  const dataSrc = ($el.attr('data-src') || '').trim();
  // Lazy placeholders (e.g. Mòe Truyện): tiny data: URI in src, real URL in data-src
  if (dataSrc && (!src || /^data:/i.test(src))) {
    return dataSrc;
  }
  return src || dataSrc;
}

function getDefaultUserAgent() {
  const { app } = require('electron');
  return app?.userAgentFallback || 
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36';
}

/**
 * Prefer session.defaultSession.fetch (Chromium TLS). Fall back to net.fetch, then global fetch.
 */
function getChromiumFetch() {
  try {
    const electron = require('electron');
    const session_fetch = electron?.session?.defaultSession?.fetch;
    if (typeof session_fetch === 'function') {
      return session_fetch.bind(electron.session.defaultSession);
    }
    if (electron?.net?.fetch) return electron.net.fetch.bind(electron.net);
  } catch {
    /* not in Electron */
  }
  return typeof globalThis.fetch === 'function' ? globalThis.fetch : null;
}

/**
 * Cloudflare "Just a moment…" (managed/JS challenge) trả header `cf-mitigated: challenge`.
 * Trang chặn cứng ("Sorry, you have been blocked") không có header này → không thể vượt.
 */
function isCloudflareChallengeResponse(res) {
  if (!res || (res.status !== 403 && res.status !== 503)) return false;
  try {
    return String(res.headers?.get?.('cf-mitigated') || '').toLowerCase() === 'challenge';
  } catch {
    return false;
  }
}

/** Host đã vượt challenge bằng BrowserWindow → có cf_clearance trong defaultSession. */
const cfClearedHosts = new Set();
/** Host đang được giải challenge (tránh mở nhiều cửa sổ cùng lúc cho một site). */
const cfSolvingHosts = new Map();

function hostOf(url) {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return '';
  }
}

function canUseBrowserChallengeFallback(url, opts) {
  if (opts.noBrowserChallengeFallback || typeof opts.fetchImpl === 'function') return false;
  if (String(opts.method || 'GET').toUpperCase() !== 'GET') return false;
  if (!process.versions?.electron || process.type !== 'browser') return false;
  return Boolean(hostOf(url));
}

/** Gọi lại qua Chromium session (mang theo cf_clearance) với đúng UA của BrowserWindow. */
function fetchHtmlViaClearedSession(url, opts) {
  const chromiumFetch = getChromiumFetch();
  if (!chromiumFetch) return Promise.resolve({ ok: false, error: 'No Chromium fetch' });
  return fetchHtmlDirect(url, {
    ...opts,
    userAgent: getDefaultUserAgent(),
    fetchImpl: chromiumFetch,
  });
}

async function solveCloudflareChallenge(url, opts) {
  const host = hostOf(url);
  const pending = cfSolvingHosts.get(host);
  if (pending) {
    try {
      await pending;
    } catch {
      /* window failed — fall through and try ourselves */
    }
    if (cfClearedHosts.has(host)) {
      const again = await fetchHtmlViaClearedSession(url, opts);
      if (again.ok) return again;
    }
  }

  const { fetchRenderedHtml } = require('../../platform/renderedFetch');
  const solving = fetchRenderedHtml(url, {
    timeout: Number(opts.challengeTimeoutMs) || 25_000,
    waitAfterLoad: 300,
    ...(opts.cookie ? { cookie: String(opts.cookie) } : {}),
  });
  cfSolvingHosts.set(host, solving);
  try {
    const html = await solving;
    if (typeof html === 'string' && html.length > 0) {
      cfClearedHosts.add(host);
      return { ok: true, html, finalUrl: url, viaBrowser: true };
    }
  } catch {
    /* interactive Turnstile / timeout — caller keeps the original 403 */
  } finally {
    if (cfSolvingHosts.get(host) === solving) cfSolvingHosts.delete(host);
  }
  return null;
}

/**
 * Tải HTML. Nếu gặp Cloudflare JS challenge ("Just a moment…") khi chạy trong Electron,
 * tự mở BrowserWindow ẩn để vượt challenge rồi tái sử dụng cookie cf_clearance cho các
 * request sau (qua session.defaultSession.fetch).
 */
async function fetchHtml(url, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const browserFallback = canUseBrowserChallengeFallback(url, opts);

  if (browserFallback && cfClearedHosts.has(hostOf(url))) {
    const viaSession = await fetchHtmlViaClearedSession(url, opts);
    if (viaSession.ok || !viaSession.cfChallenge) return stripInternalFlags(viaSession);
    cfClearedHosts.delete(hostOf(url));
  }

  const first = await fetchHtmlDirect(url, opts);
  if (!first.cfChallenge || !browserFallback || opts.signal?.aborted) {
    return stripInternalFlags(first);
  }
  const solved = await solveCloudflareChallenge(url, opts);
  if (solved) return stripInternalFlags(solved);
  return {
    ok: false,
    error: `${first.error} (Cloudflare challenge — hãy lấy cookie cho trang này)`,
  };
}

function stripInternalFlags(result) {
  if (result && typeof result === 'object' && 'cfChallenge' in result) {
    const { cfChallenge: _ignored, ...rest } = result;
    return rest;
  }
  return result;
}

async function fetchHtmlDirect(url, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.signal?.aborted) {
    return { ok: false, aborted: true, error: 'Aborted' };
  }
  if (!isValidHttpUrl(url)) {
    return { ok: false, error: 'URL không hợp lệ.' };
  }
  const ua = opts.userAgent || getDefaultUserAgent();
  const method = String(opts.method || 'GET').toUpperCase();
  const headers = {
    'User-Agent': ua,
    Accept:
      opts.accept ||
      'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'vi,en-US;q=0.9,en;q=0.8',
  };
  if (opts.preferChromiumNet) {
    const platformStr = require('../../shared/platformPaths').getSecChUaPlatform();
    headers['upgrade-insecure-requests'] = '1';
    headers['sec-ch-ua'] = '"Chromium";v="133", "Not?A_Brand";v="24", "Google Chrome";v="133"';
    headers['sec-ch-ua-mobile'] = '?0';
    headers['sec-ch-ua-platform'] = platformStr;
    headers['sec-fetch-dest'] = 'document';
    headers['sec-fetch-mode'] = 'navigate';
    headers['sec-fetch-site'] = 'none';
    headers['sec-fetch-user'] = '?1';
  }
  const ref = opts.referer && String(opts.referer).trim();
  if (ref) {
    headers.Referer = ref;
  }
  const cookie = opts.cookie && String(opts.cookie).trim();
  if (cookie) {
    headers.Cookie = cookie;
    if (opts.preferChromiumNet) {
      try {
        const electron = require('electron');
        const cookieStore = electron?.session?.defaultSession?.cookies;
        if (cookieStore && typeof cookieStore.set === 'function') {
          const cookiePairs = String(cookie).split(';').map((s) => s.trim()).filter(Boolean);
          const parsedUrl = new URL(url);
          const cookieUrl = `${parsedUrl.protocol}//${parsedUrl.host}`;
          for (const pair of cookiePairs) {
            const eqIdx = pair.indexOf('=');
            if (eqIdx <= 0) continue;
            const cookieName = pair.slice(0, eqIdx).trim();
            const cookieValue = pair.slice(eqIdx + 1).trim();
            if (!cookieName) continue;
            // Chromium refuses to overwrite an HttpOnly jar cookie and then
            // session.fetch sends that stale value instead of the Cookie header.
            if (typeof cookieStore.remove === 'function') {
              try {
                await cookieStore.remove(cookieUrl, cookieName);
              } catch {
                /* still try to set the saved value */
              }
            }
            try {
              await cookieStore.set({
                url: cookieUrl,
                name: cookieName,
                value: cookieValue,
              });
            } catch {
              /* one rejected cookie must not drop the rest of the header */
            }
          }
        }
      } catch {
        /* ignore */
      }
    }
  }

  const has_body =
    opts.body != null &&
    String(opts.body) !== '' &&
    !['GET', 'HEAD'].includes(method);
  if (has_body) {
    headers['Content-Type'] =
      String(opts.contentType || '').trim() || 'application/x-www-form-urlencoded';
  }
  if (opts.headers && typeof opts.headers === 'object') {
    for (const [header_key, header_val] of Object.entries(opts.headers)) {
      if (header_val == null || header_val === '') continue;
      headers[header_key] = String(header_val);
    }
  }
  const fetch_opts = {
    method,
    headers,
    redirect: 'follow',
  };
  if (has_body) {
    fetch_opts.body = String(opts.body);
  }
  let timeoutController = null;
  let timeoutTimer = null;
  let onExternalAbort = null;
  if (opts.signal && opts.timeoutMs === undefined) {
    fetch_opts.signal = opts.signal;
  } else {
    const rawTimeout = Number(opts.timeoutMs);
    const timeoutMs = Number.isFinite(rawTimeout) ? Math.min(120_000, Math.max(1000, rawTimeout)) : DEFAULT_HTML_TIMEOUT_MS;
    timeoutController = new AbortController();
    if (opts.signal) {
      if (opts.signal.aborted) {
        timeoutController.abort();
      } else if (typeof opts.signal.addEventListener === 'function') {
        onExternalAbort = () => timeoutController.abort();
        opts.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    timeoutTimer = setTimeout(() => timeoutController.abort(), timeoutMs);
    timeoutTimer.unref?.();
    fetch_opts.signal = timeoutController.signal;
  }
  const cleanupTimer = () => {
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    if (opts.signal && onExternalAbort && typeof opts.signal.removeEventListener === 'function') {
      opts.signal.removeEventListener('abort', onExternalAbort);
      onExternalAbort = null;
    }
  };
  if (opts.signal?.aborted) {
    cleanupTimer();
    return { ok: false, aborted: true, error: 'Aborted' };
  }
  const fetchFn =
    typeof opts.fetchImpl === 'function'
      ? opts.fetchImpl
      : (opts.preferChromiumNet ? getChromiumFetch() : null) || globalThis.fetch || fetch;
  let res;
  let html;
  try {
    try {
      res = await fetchFn(url, fetch_opts);
    } catch (err) {
      if (opts.signal?.aborted || err?.name === 'AbortError') {
        return { ok: false, aborted: true, error: 'Aborted' };
      }
      return { ok: false, error: err.message || 'Lỗi mạng khi tải trang.' };
    }

    if (!res.ok) {
      const failed = { ok: false, error: `HTTP ${res.status}` };
      if (isCloudflareChallengeResponse(res)) failed.cfChallenge = true;
      return failed;
    }

    const declaredLength = Number(res.headers?.get?.('content-length') || 0);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_HTML_BYTES) {
      return { ok: false, error: 'Phản hồi vượt quá dung lượng cho phép.' };
    }

    try {
      html = await res.text();
    } catch (err) {
      if (opts.signal?.aborted || err?.name === 'AbortError') {
        return { ok: false, aborted: true, error: 'Aborted' };
      }
      return { ok: false, error: 'Không thể đọc nội dung phản hồi.' };
    }
    if (typeof html === 'string' && Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES) {
      return { ok: false, error: 'Phản hồi vượt quá dung lượng cho phép.' };
    }
  } finally {
    cleanupTimer();
  }
  const result = { ok: true, html, finalUrl: res.url || url };
  if (opts.includeSetCookie) {
    let setCookies = [];
    if (typeof res.headers.getSetCookie === 'function') {
      setCookies = res.headers.getSetCookie() || [];
    } else {
      const raw = res.headers.get('set-cookie');
      if (raw) setCookies = [raw];
    }
    result.cookie = setCookies
      .filter(Boolean)
      .map((entry) => String(entry).split(';')[0].trim())
      .filter(Boolean)
      .join('; ');
  }
  return result;
}

function parseMangaPage(html, pageUrl, selectors) {
  if (!html || typeof html !== 'string' || !selectors || typeof selectors !== 'object') {
    return { title: '', coverUrl: '', chapters: [] };
  }
  const $ = cheerio.load(html);
  const title =
    (selectors.title && $(selectors.title).first().text().trim()) || $('title').first().text().trim() || '';
  let coverUrl = '';
  if (selectors.cover) {
    const $img = $(selectors.cover).first();
    if ($img.length) {
      const raw = getImageSrcFromEl($img);
      coverUrl = resolveUrl(pageUrl, raw);
    }
  }
  const chapters = [];
  const seenUrls = new Set();
  if (selectors.chapterLinks) {
    $(selectors.chapterLinks).each((_, el) => {
      const $a = $(el);
      let href = ($a.attr('href') || '').trim();
      const text = $a.text().trim();
      if (!href) return;
      if (isNavShortcutChapter($a) || isNavShortcutChapter(text)) return;
      href = resolveUrl(pageUrl, href);
      if (seenUrls.has(href)) return;
      seenUrls.add(href);
      chapters.push({ url: href, title: text || href });
    });
  }
  return { title, coverUrl, chapters };
}

function collectChapterImages(html, refererBase) {
  const $ = cheerio.load(html);
  const out = [];
  $('img').each((_, el) => {
    const $el = $(el);
    let src = getImageSrcFromEl($el);
    if (!src || !isValidImgSrc(src)) return;
    src = resolveUrl(refererBase, src);
    const ext = getFileExt(src);
    if (!ext) return;
    out.push({ imageUrl: src, ext });
  });
  return out;
}

/** URL ảnh nhiễu (comment, emoji, logo) — dùng khi fallback lọc sau collectChapterImages. */
function isTruyenQQExcludedImageUrl(url) {
  const u = String(url || '').toLowerCase();
  if (!u) return true;
  if (u.includes('blogspot.com') || u.includes('bp.blogspot')) return true;
  if (u.includes('avatar.truyenvua.com') && u.includes('/160x160/')) return true;
  if (/st\.truyenqq(no|ko)\.com\/template\//.test(u)) return true;
  if (u.includes('noavatar.png') || u.includes('logo-icon.png')) return true;
  return false;
}

/**
 * TruyenQQ: ảnh trang nằm trong {@code div.chapter_content div.page-chapter} (img.lazy).
 * Không dùng toàn bộ {@code img} — tránh avatar/emoji comment ({@code lazy-image}, blogspot GIF).
 */
function collectTruyenQQChapterImages(html, refererBase) {
  const $ = cheerio.load(html);
  const $imgs = $('div.chapter_content div.page-chapter img');
  if (!$imgs.length) {
    const raw = collectChapterImages(html, refererBase);
    return raw.filter((item) => !isTruyenQQExcludedImageUrl(item.imageUrl));
  }
  const rows = [];
  $imgs.each((i, el) => {
    const $el = $(el);
    const $page = $el.closest('div.page-chapter');
    const id = ($page.attr('id') || '').trim();
    let sort = i;
    const m = /^page_(\d+)$/i.exec(id);
    if (m) sort = parseInt(m[1], 10);
    let src = getImageSrcFromEl($el);
    if (!src || /^data:/i.test(src)) {
      src =
        ($el.attr('data-original') || $el.attr('data-cdn') || $el.attr('data-src') || '').trim();
    }
    if (!src || !isValidImgSrc(src)) return;
    src = resolveUrl(refererBase, src);
    if (isTruyenQQExcludedImageUrl(src)) return;
    const ext = getFileExt(src);
    if (!ext) return;
    rows.push({ sort, imageUrl: src, ext });
  });
  rows.sort((a, b) => a.sort - b.sort);
  return rows.map(({ imageUrl, ext }) => ({ imageUrl, ext }));
}

/**
 * Reader pages (Mòe Truyện, v.v.): {@code img.page-media} trong khung đọc (tránh trùng bản trong {@code noscript}).
 * Sắp theo {@code data-page-index}. Không có → fallback {@code img.page-media} rồi collectChapterImages.
 */
function collectReaderPageImages(html, refererBase) {
  const $ = cheerio.load(html);
  let $imgs = $('[data-reader-lazy-pages] img.page-media');
  if (!$imgs.length) {
    $imgs = $('img.page-media');
  }
  if (!$imgs.length) {
    return collectChapterImages(html, refererBase);
  }
  const rows = [];
  $imgs.each((i, el) => {
    const $el = $(el);
    const raw = ($el.attr('data-page-index') || '').trim();
    let sort = Number.MAX_SAFE_INTEGER;
    if (raw !== '') {
      const n = parseInt(raw, 10);
      if (!Number.isNaN(n)) sort = n;
    } else {
      sort = i;
    }
    rows.push({ el, sort });
  });
  rows.sort((a, b) => a.sort - b.sort);
  const out = [];
  for (const { el } of rows) {
    const $el = $(el);
    let src = getImageSrcFromEl($el);
    if (!src || !isValidImgSrc(src)) continue;
    src = resolveUrl(refererBase, src);
    const ext = getFileExt(src);
    if (!ext) continue;
    out.push({ imageUrl: src, ext });
  }
  return out.length ? out : collectChapterImages(html, refererBase);
}

module.exports = {
  USER_AGENT,
  get USER_AGENT_JSOUP() {
    return getDefaultUserAgent();
  },
  resolveUrl,
  isValidImgSrc,
  getFileExt,
  getImageSrcFromEl,
  fetchHtml,
  parseMangaPage,
  collectChapterImages,
  collectTruyenQQChapterImages,
  collectReaderPageImages,
  getChromiumFetch,
  VPN_REQUIRED_HINT,
};
