/**
 * PluginCodeGenerator - Generates plugin JavaScript source code from analysis results
 *
 * Produces validated, connector-grade plugin source code supporting:
 * - Lazy image attributes & relative / protocol-relative URL resolution
 * - Referer headers & automatic Chromium fallback in JsPluginConnector
 * - Nav-shortcut chapter filtering & smart chapter ordering (asc vs desc)
 * - Optional Madara /ajax/chapters/ POST fallback, MangaStream ts_reader JSON, and fetchLatestUpdates
 */

'use strict';

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SAFE_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const MAX_DOMAINS = 20;
const MAX_SELECTOR_LEN = 512;
const MAX_NAME_LEN = 200;
const MAX_ID_LEN = 64;

function _isPrivateOrUnsafeHost(host) {
  let h = String(host || '').trim().toLowerCase();
  if (!h) return true;
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
    return true;
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h)) {
    const parts = h.split('.').map(Number);
    if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return true; // disallow raw IPv4 literals in plugin domains/templates
  }
  if (h.includes(':')) return true; // disallow raw IPv6 literals
  return false;
}

class PluginCodeGenerator {
  /**
   * Generate plugin source code from analysis results.
   * @param {Object} params
   * @param {Object} params.siteInfo - { id, name, baseUrl, hostname, domains }
   * @param {Object} params.detected - Selector and feature metadata from PluginAutoGenerator
   * @param {boolean} [params.includeLatestUpdates=true]
   * @returns {string} Plugin source code
   */
  generate(params) {
    const safeParams = params && typeof params === 'object' ? params : {};
    const siteInfo = safeParams.siteInfo && typeof safeParams.siteInfo === 'object' ? safeParams.siteInfo : {};
    const detected = safeParams.detected && typeof safeParams.detected === 'object' ? safeParams.detected : {};
    const includeLatestUpdates = safeParams.includeLatestUpdates !== false;

    const id = this._sanitizeId(siteInfo.id).slice(0, MAX_ID_LEN) || 'unknown';
    const rawName = String(siteInfo.name || 'Unknown Plugin').slice(0, MAX_NAME_LEN);
    const name = this._escapeString(rawName);
    const rawDomains = Array.isArray(siteInfo.domains) ? siteInfo.domains : [siteInfo.hostname];
    const seenDomains = new Set();
    const domains = [];
    for (const rawDom of rawDomains) {
      const cleanDom = this._sanitizeDomain(rawDom);
      if (cleanDom && !seenDomains.has(cleanDom)) {
        seenDomains.add(cleanDom);
        domains.push(cleanDom);
        if (domains.length >= MAX_DOMAINS) break;
      }
    }
    if (domains.length === 0) {
      const fallbackDom = this._sanitizeDomain(siteInfo.hostname);
      domains.push(fallbackDom || 'example.com');
    }

    const sanitizedBase = this._sanitizeBaseUrl(siteInfo.baseUrl);
    const normalizedBaseUrl = sanitizedBase || `https://${domains[0]}`;

    const asSelector = (val, fallback = null) =>
      typeof val === 'string' && !CONTROL_CHAR_RE.test(val) && val.trim().length > 0
        ? val.trim().slice(0, MAX_SELECTOR_LEN)
        : fallback;

    const titleSelector = asSelector(detected.titleSelector, 'h1');
    const coverSelector = asSelector(detected.coverSelector, 'meta[property="og:image"]');
    const authorSelector = asSelector(detected.authorSelector, null);
    const descriptionSelector = asSelector(detected.descriptionSelector, null);
    const chapterSelector = asSelector(detected.chapterSelector, 'a[href*="chapter"]');
    const chapterOrder = detected.chapterOrder === 'asc' ? 'asc' : 'desc';
    const madaraAjaxChapters = Boolean(detected.madaraAjaxChapters);
    let chapterStrategy = asSelector(detected.chapterStrategy, 'html');
    const rawPag = detected.chapterPagination || null;
    const chapterPagination = rawPag && typeof rawPag === 'object'
      ? {
          ...rawPag,
          pageUrlTemplate: this._sanitizeUrlTemplate(rawPag.pageUrlTemplate),
          runtimeSuffixTemplate:
            typeof rawPag.runtimeSuffixTemplate === 'string' &&
            !CONTROL_CHAR_RE.test(rawPag.runtimeSuffixTemplate) &&
            !/\s/.test(rawPag.runtimeSuffixTemplate)
              ? rawPag.runtimeSuffixTemplate
              : null,
        }
      : null;
    const embeddedChapterConfig = detected.embeddedChapterConfig || null;
    const rawChapApi = detected.chapterApi || null;
    const safeChapApiTpl = rawChapApi ? this._sanitizeUrlTemplate(rawChapApi.urlTemplate) : null;
    const chapterApi = rawChapApi && safeChapApiTpl ? { ...rawChapApi, urlTemplate: safeChapApiTpl } : null;
    if (chapterStrategy === 'api-json' && !chapterApi) {
      chapterStrategy = 'html';
    }
    const imageContainerSelector = asSelector(detected.imageContainerSelector, null);
    const imageSelector = asSelector(detected.imageSelector, 'img');
    const usesTsReader = Boolean(detected.usesTsReader);
    let imageStrategy = asSelector(detected.imageStrategy, usesTsReader ? 'ts-reader' : 'html');
    const embeddedImageConfig = detected.embeddedImageConfig || null;
    const rawImgApi = detected.imageApi || null;
    const safeImgApiTpl = rawImgApi ? this._sanitizeUrlTemplate(rawImgApi.urlTemplate) : null;
    const imageApi = rawImgApi && safeImgApiTpl ? { ...rawImgApi, urlTemplate: safeImgApiTpl } : null;
    if (imageStrategy === 'api-json' && !imageApi) {
      imageStrategy = usesTsReader ? 'ts-reader' : 'html';
    }
    const latestUpdates = includeLatestUpdates && detected.latestUpdates?.detected
      ? {
          ...detected.latestUpdates,
          pageUrlTemplate:
            this._sanitizeUrlTemplate(detected.latestUpdates.pageUrlTemplate) || '{baseUrl}/?page={page}',
        }
      : null;

    const domainsStr = domains.map((d) => `    '${this._escapeString(d)}'`).join(',\n');
    const cleanBaseUrl = normalizedBaseUrl.replace(/\/+$/, '');
    const safeBaseUrl = this._escapeString(cleanBaseUrl);
    const commentName = this._escapeComment(rawName);
    const commentBaseUrl = this._escapeComment(cleanBaseUrl);

    const fetchMangaFn = this._buildFetchManga({
      titleSelector,
      coverSelector,
      authorSelector,
      descriptionSelector,
      chapterSelector,
      chapterOrder,
      madaraAjaxChapters,
      chapterStrategy,
      chapterPagination,
      embeddedChapterConfig,
      chapterApi,
    });
    const fetchChapterImagesFn = this._buildFetchChapterImages({
      containerSelector: imageContainerSelector,
      imageSelector,
      usesTsReader,
      imageStrategy,
      embeddedImageConfig,
      imageApi,
    });
    const fetchLatestUpdatesFn = latestUpdates
      ? `\n\n  // ── fetchLatestUpdates ──\n\n${this._buildFetchLatestUpdates(latestUpdates)}`
      : '';

    const tsReaderHelper = usesTsReader
      ? `
  _extractTsReaderImages: function(htmlBody) {
    var src = String(htmlBody || '');
    var marker = /ts_reader\\.run\\s*\\(\\s*(\\{)/i.exec(src);
    if (!marker) return [];
    var startIdx = marker.index + marker[0].length - 1;
    var depth = 0;
    var inStr = false;
    var escaped = false;
    var endIdx = -1;
    for (var i = startIdx; i < src.length; i++) {
      var ch = src.charAt(i);
      if (inStr) {
        if (escaped) escaped = false;
        else if (ch === '\\\\') escaped = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) { endIdx = i; break; }
      }
    }
    if (endIdx === -1) return [];
    try {
      var parsed = json.parse(src.slice(startIdx, endIdx + 1));
      var sources = parsed && parsed.sources ? parsed.sources : [];
      for (var s = 0; s < sources.length; s++) {
        if (sources[s] && sources[s].images && sources[s].images.length > 0) {
          return sources[s].images;
        }
      }
    } catch (e) {}
    return [];
  },`
      : '';

    return `/**
 * ${commentName} Plugin
 *
 * Auto-generated plugin for ${commentBaseUrl}
 * Generated by Plugin Auto-Generator
 */

var plugin = {
  // ── Metadata ──
  id: '${id}',
  name: '${name}',
  version: '1.0.0',
  author: 'Auto-Generator',
  description: 'Plugin tự động tạo cho ${name}',
  baseUrl: '${safeBaseUrl}',
  disabled: false,
  allowedDomains: [
${domainsStr}
  ],

  icon: '${safeBaseUrl}/favicon.ico',
  homepage: '${safeBaseUrl}',
  tags: ['auto-generated'],

  requestsPerSecond: 3,
  burstSize: 10,

  // ── Helpers ──

  _getImageSrc: function(img) {
    if (!img) return '';
    var attrs = ['data-lazy-src', 'data-original-src', 'data-original', 'data-src', 'data-sv1', 'data-sv2', 'data-cdn', 'data-url', 'src'];
    for (var i = 0; i < attrs.length; i++) {
      var val = (img.attr(attrs[i]) || '').trim();
      if (val && val.toLowerCase().indexOf('data:') !== 0) return val;
    }
    return '';
  },

  _isChapterImage: function(url) {
    if (!url) return false;
    var lower = String(url).toLowerCase();
    var blocked = ['/icon', '/logo', '/avatar', 'avatar.', 'loading.', 'noavatar', '/template/', 'favicon', '/ads/', '/ad/', 'advertisement', 'blogspot.com', 'bp.blogspot'];
    for (var i = 0; i < blocked.length; i++) {
      if (lower.indexOf(blocked[i]) !== -1) return false;
    }
    return true;
  },

  _isNavShortcut: function(text) {
    var clean = String(text || '').replace(/\\s+/g, ' ').trim();
    if (!clean) return true;
    if (/^(chapter|chap|chương)\\s*\\d+/i.test(clean)) return false;
    return /^(đọc\\s*(từ\\s*đầu|mới\\s*nhất|tiếp)|doc\\s*(tu\\s*dau|moi\\s*nhat|tiep)|read\\s*(first|latest|now)(\\s*chapter)?|start\\s*reading)\\b/i.test(clean) ||
      /đọc\\s*từ\\s*đầu|đọc\\s*mới\\s*nhất|đọc\\s*tiếp/i.test(clean);
  },

  _getByPath: function(obj, pathStr) {
    if (!obj || typeof obj !== 'object' || !pathStr) return undefined;
    var parts = String(pathStr).split('.');
    var blockedProto = '__pro' + 'to__';
    var blockedCtor = 'const' + 'ructor';
    var cur = obj;
    for (var i = 0; i < parts.length; i++) {
      var key = parts[i];
      if (cur == null || typeof cur !== 'object') return undefined;
      if (key === blockedProto || key === blockedCtor || key === 'prototype') return undefined;
      if (!Object.prototype.hasOwnProperty.call(cur, key)) return undefined;
      cur = cur[key];
    }
    return cur;
  },

  _extractUrlTokens: function(srcUrl) {
    var clean = String(srcUrl || '').split('#')[0].split('?')[0].replace(/\\/+$/, '');
    var pathOnly = clean.replace(/^https?:\\/\\/[^/]+/i, '');
    var parts = pathOnly.split('/');
    var slug = '';
    var id = '';
    for (var i = parts.length - 1; i >= 0; i--) {
      var seg = parts[i];
      if (!seg) continue;
      if (!id && /^\\d+$/.test(seg)) {
        id = seg;
        continue;
      }
      if (!slug && !/^(manga|truyen|truyen-tranh|comic|comics|series|title|read|chapter)$/i.test(seg)) {
        slug = seg.replace(/\\.(?:html?|php|aspx?)$/i, '') || seg;
      }
    }
    if (!id && slug) {
      var tail = /-(\\d+)$/.exec(slug);
      if (tail) id = tail[1];
    }
    return { slug: slug || id, id: id || slug };
  },${tsReaderHelper}

  // ── fetchManga ──

${fetchMangaFn}

  // ── fetchChapterImages ──

${fetchChapterImagesFn}${fetchLatestUpdatesFn}
};

// Export plugin object (required for validation)
plugin;
`;
  }

  _buildFetchManga({
    titleSelector,
    coverSelector,
    authorSelector,
    descriptionSelector,
    chapterSelector,
    chapterOrder,
    madaraAjaxChapters,
    chapterStrategy,
    chapterPagination,
    embeddedChapterConfig,
    chapterApi,
  }) {
    const coverLogic =
      coverSelector === 'meta[property="og:image"]'
        ? `    var coverMeta = doc.querySelector('meta[property="og:image"]');
    var coverUrl = coverMeta ? coverMeta.attr('content') : null;
    if (coverUrl) coverUrl = utils.resolveUrl(url, coverUrl);`
        : `    var coverUrl = null;
    var coverImg = doc.querySelector('${this._escapeSelector(coverSelector)}');
    if (coverImg) {
      var coverSrc = plugin._getImageSrc(coverImg);
      if (coverSrc) coverUrl = utils.resolveUrl(url, coverSrc);
    }`;

    const authorLogic = authorSelector
      ? `    var authorEl = doc.querySelector('${this._escapeSelector(authorSelector)}');
    var author = authorEl ? authorEl.text().replace(/\\s+/g, ' ').trim() : '';`
      : `    var author = '';`;

    const descLogic = descriptionSelector
      ? descriptionSelector.startsWith('meta[')
        ? `    var descEl = doc.querySelector('${this._escapeSelector(descriptionSelector)}');
    var description = descEl ? (descEl.attr('content') || '').trim() : '';`
        : `    var descEl = doc.querySelector('${this._escapeSelector(descriptionSelector)}');
    var description = descEl ? descEl.text().replace(/\\s+/g, ' ').trim() : '';`
      : `    var description = '';`;

    const htmlPageLoop =
      chapterStrategy === 'html-paginated' && (chapterPagination?.runtimeSuffixTemplate || chapterPagination?.pageUrlTemplate)
        ? `
    var pagMaxPages = ${Math.min(50, Math.max(2, Number(chapterPagination.maxPagesDetected) || 20))};
    var pagBaseUrl = url.split('#')[0].split('?')[0].replace(/\\/+$/, '');
    for (var pg = 2; pg <= pagMaxPages; pg++) {
      var nextPageUrl = ${
        chapterPagination.runtimeSuffixTemplate
          ? `pagBaseUrl + '${this._escapeString(chapterPagination.runtimeSuffixTemplate)}'.replace('{page}', String(pg));`
          : `'${this._escapeString(chapterPagination.pageUrlTemplate)}'.replace('{page}', String(pg));`
      }
      try {
        var pgRes = await http.get(nextPageUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Referer': url
          }
        });
        if (!pgRes || pgRes.status !== 200 || !pgRes.body) break;
        var pgDoc = html.parse(pgRes.body);
        var pgLinks = pgDoc.querySelectorAll('${this._escapeSelector(chapterSelector)}');
        var addedInPage = 0;
        for (var k = 0; k < pgLinks.length; k++) {
          var pLink = pgLinks[k];
          var pHref = (pLink.attr('href') || '').trim();
          var pTitle = (pLink.text() || '').replace(/\\s+/g, ' ').trim();
          if (!pHref || pHref.charAt(0) === '#' || pHref.toLowerCase().indexOf('javascript:') === 0) continue;
          if (!pTitle || plugin._isNavShortcut(pTitle)) continue;
          var pFull = utils.resolveUrl(nextPageUrl, pHref);
          if (!pFull || (pFull.indexOf('http://') !== 0 && pFull.indexOf('https://') !== 0)) continue;
          if (Object.prototype.hasOwnProperty.call(seenUrls, pFull)) continue;
          seenUrls[pFull] = true;
          chapters.push({ title: pTitle, url: pFull });
          addedInPage++;
        }
        if (addedInPage === 0) break;
      } catch (e) {
        break;
      }
    }`
        : '';

    const ajaxFallback = madaraAjaxChapters
      ? `
    if (chapters.length === 0) {
      try {
        var cleanMangaUrl = url.split('#')[0].split('?')[0].replace(/\\/+$/, '');
        var ajaxUrl = cleanMangaUrl + '/ajax/chapters/';
        console.log('[PLUGIN DEBUG] Trying Madara AJAX chapters:', ajaxUrl);
        var ajaxRes = await http.post(ajaxUrl, '', {
          headers: {
            'Referer': url,
            'X-Requested-With': 'XMLHttpRequest'
          }
        });
        if (ajaxRes && ajaxRes.body) {
          var ajaxDoc = html.parse(ajaxRes.body);
          var ajaxLinks = ajaxDoc.querySelectorAll('${this._escapeSelector(chapterSelector)}');
          for (var j = 0; j < ajaxLinks.length; j++) {
            var aLink = ajaxLinks[j];
            var aHref = (aLink.attr('href') || '').trim();
            var aTitle = (aLink.text() || '').replace(/\\s+/g, ' ').trim();
            if (!aHref || aHref.charAt(0) === '#' || aHref.toLowerCase().indexOf('javascript:') === 0) continue;
            if (!aTitle || plugin._isNavShortcut(aTitle)) continue;
            var aFull = utils.resolveUrl(url, aHref);
            if (!aFull || (aFull.indexOf('http://') !== 0 && aFull.indexOf('https://') !== 0)) continue;
            if (Object.prototype.hasOwnProperty.call(seenUrls, aFull)) continue;
            seenUrls[aFull] = true;
            chapters.push({ title: aTitle, url: aFull });
          }
        }
      } catch (e) {
        console.log('[PLUGIN DEBUG] Madara AJAX fallback failed:', e.message);
      }
    }`
      : '';

    const buildJsonItemMapper = (cfg) => {
      const arrayPathEsc = this._escapeString(cfg.arrayPath || '');
      const urlFieldEsc = this._escapeString(cfg.urlField || '');
      const titleFieldEsc = this._escapeString(cfg.titleField || '');
      const numberFieldEsc = this._escapeString(cfg.numberField || '');
      const slugFieldEsc = this._escapeString(cfg.slugField || '');
      const idFieldEsc = this._escapeString(cfg.idField || '');
      const chTplEsc = this._escapeString(cfg.chapterUrlTemplate || '');
      return `{
          var rawArr = plugin._getByPath(jsonData, '${arrayPathEsc}');
          if (Array.isArray(rawArr)) {
            var tokens = plugin._extractUrlTokens(url);
            var addedJson = 0;
            for (var x = 0; x < rawArr.length; x++) {
              var item = rawArr[x];
              if (!item || typeof item !== 'object') continue;
              var rawChUrl = '${urlFieldEsc}' && item['${urlFieldEsc}'] != null ? String(item['${urlFieldEsc}']).trim() : '';
              if (!rawChUrl && '${chTplEsc}') {
                rawChUrl = '${chTplEsc}'
                  .replace(/\\{mangaSlug\\}/g, tokens.slug)
                  .replace(/\\{mangaId\\}/g, tokens.id)
                  .replace(/\\{chapterSlug\\}/g, '${slugFieldEsc}' && item['${slugFieldEsc}'] != null ? String(item['${slugFieldEsc}']).trim() : '')
                  .replace(/\\{chapterId\\}/g, '${idFieldEsc}' && item['${idFieldEsc}'] != null ? String(item['${idFieldEsc}']).trim() : '');
              }
              if (!rawChUrl || rawChUrl.charAt(0) === '#' || rawChUrl.toLowerCase().indexOf('javascript:') === 0) continue;
              var fullChUrl = utils.resolveUrl(url, rawChUrl);
              if (!fullChUrl || (fullChUrl.indexOf('http://') !== 0 && fullChUrl.indexOf('https://') !== 0) || Object.prototype.hasOwnProperty.call(seenUrls, fullChUrl)) continue;
              var chTitleVal = '${titleFieldEsc}' && item['${titleFieldEsc}'] != null ? String(item['${titleFieldEsc}']).replace(/\\s+/g, ' ').trim() : '';
              if (!chTitleVal && '${numberFieldEsc}' && item['${numberFieldEsc}'] != null) {
                chTitleVal = 'Chapter ' + item['${numberFieldEsc}'];
              }
              if (!chTitleVal) chTitleVal = 'Chapter ' + (chapters.length + 1);
              if (plugin._isNavShortcut(chTitleVal)) continue;
              seenUrls[fullChUrl] = true;
              chapters.push({ title: chTitleVal, url: fullChUrl });
              addedJson++;
            }
          }
        }`;
    };

    let chapterExtractionBlock;
    if (chapterStrategy === 'embedded-json' && embeddedChapterConfig) {
      const selEsc = this._escapeSelector(embeddedChapterConfig.selector || 'script#__NEXT_DATA__');
      chapterExtractionBlock = `    var scriptEl = doc.querySelector('${selEsc}');
    if (scriptEl) {
      try {
        var jsonData = json.parse(scriptEl.text() || scriptEl.html() || '');
        ${buildJsonItemMapper(embeddedChapterConfig)}
      } catch (e) {
        console.log('[PLUGIN DEBUG] Embedded JSON parse error:', e.message);
      }
    }`;
    } else if (chapterStrategy === 'api-json' && chapterApi?.urlTemplate) {
      const apiTplEsc = this._escapeString(chapterApi.urlTemplate);
      const maxApiPages = chapterApi.paginated ? 50 : 1;
      const rawOffsetStep = Number(chapterApi.offsetStep);
      const offsetStep = Number.isFinite(rawOffsetStep) && rawOffsetStep > 0
        ? Math.min(500, Math.floor(rawOffsetStep))
        : 50;
      const totalPagesPathEsc = this._escapeString(chapterApi.totalPagesPath || '');
      chapterExtractionBlock = `    var apiTokens = plugin._extractUrlTokens(url);
    var maxApiPages = ${maxApiPages};
    for (var ap = 1; ap <= maxApiPages; ap++) {
      var apiUrl = '${apiTplEsc}'
        .replace(/\\{mangaSlug\\}/g, apiTokens.slug)
        .replace(/\\{mangaId\\}/g, apiTokens.id)
        .replace(/\\{page\\}/g, String(ap))
        .replace(/\\{offset\\}/g, String((ap - 1) * ${offsetStep}));
      try {
        var apiRes = await http.get(apiUrl, {
          headers: {
            'Accept': 'application/json, text/plain, */*',
            'Referer': url
          }
        });
        if (!apiRes || apiRes.status !== 200 || !apiRes.body) break;
        var jsonData = json.parse(apiRes.body);
        var beforeCount = chapters.length;
        ${buildJsonItemMapper(chapterApi)}
        var totalFromApi = '${totalPagesPathEsc}' ? parseInt(plugin._getByPath(jsonData, '${totalPagesPathEsc}'), 10) : 0;
        if (totalFromApi > 0 && ap >= totalFromApi) break;
        if (chapters.length === beforeCount) break;
      } catch (e) {
        console.log('[PLUGIN DEBUG] API chapter page fetch failed:', e.message);
        break;
      }
    }`;
    } else {
      chapterExtractionBlock = `    console.log('[PLUGIN DEBUG] Testing Chapter selector:', '${this._escapeSelector(chapterSelector)}');
    var chapterLinks = doc.querySelectorAll('${this._escapeSelector(chapterSelector)}');
    console.log('[PLUGIN DEBUG] Total raw chapter links matched:', chapterLinks.length);

    for (var i = 0; i < chapterLinks.length; i++) {
      var link = chapterLinks[i];
      var href = (link.attr('href') || '').trim();
      var chTitle = (link.text() || '').replace(/\\s+/g, ' ').trim();
      if (!href || href.charAt(0) === '#' || href.toLowerCase().indexOf('javascript:') === 0) continue;
      if (!chTitle || plugin._isNavShortcut(chTitle)) continue;

      var fullUrl = utils.resolveUrl(url, href);
      if (!fullUrl || (fullUrl.indexOf('http://') !== 0 && fullUrl.indexOf('https://') !== 0)) continue;
      if (Object.prototype.hasOwnProperty.call(seenUrls, fullUrl)) continue;
      seenUrls[fullUrl] = true;

      chapters.push({ title: chTitle, url: fullUrl });
    }${ajaxFallback}${htmlPageLoop}`;
    }

    const reverseBlock =
      chapterOrder === 'asc'
        ? `    // Ascending order detected — preserve natural chapter order`
        : `    // Reverse newest-first chapter list to ascending order
    chapters.reverse();`;

    return `  fetchManga: async function(url) {
    console.log('[PLUGIN DEBUG] fetchManga -> url:', url);

    var response = await http.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Referer': plugin.baseUrl
      }
    });

    console.log('[PLUGIN DEBUG] HTTP status:', response.status);
    if (response.status !== 200) {
      throw new Error('HTTP ' + response.status);
    }

    var doc = html.parse(response.body);

    // Title
    console.log('[PLUGIN DEBUG] Testing Title selector:', '${this._escapeSelector(titleSelector)}');
    var titleEl = doc.querySelector('${this._escapeSelector(titleSelector)}');
    var title = titleEl ? titleEl.text().replace(/\\s+/g, ' ').trim() : 'Unknown';
    if (!title) title = 'Unknown';
    console.log('[PLUGIN DEBUG] Found Title:', title);

    // Cover
    console.log('[PLUGIN DEBUG] Testing Cover selector:', '${this._escapeSelector(coverSelector)}');
${coverLogic}
    console.log('[PLUGIN DEBUG] Found Cover URL:', coverUrl);

${authorLogic}
${descLogic}

    // Chapters (${this._escapeComment(chapterStrategy || 'html')})
    var chapters = [];
    var seenUrls = {};
${chapterExtractionBlock}

${reverseBlock}

    console.log('[PLUGIN DEBUG] Filtered valid chapters count:', chapters.length);
    if (chapters.length > 0) {
      console.log('[PLUGIN DEBUG] Sample Chapter #1:', chapters[0].title, '->', chapters[0].url);
    }

    return {
      title: title,
      coverUrl: coverUrl || null,
      author: author || '',
      description: description || '',
      chapters: chapters
    };
  },`;
  }

  _buildFetchChapterImages({
    containerSelector,
    imageSelector,
    usesTsReader,
    imageStrategy,
    embeddedImageConfig,
    imageApi,
  }) {
    const buildJsonImagesMapper = (cfg) => {
      const arrayPathEsc = this._escapeString(cfg.arrayPath || '');
      const imgFieldEsc = this._escapeString(cfg.imageField || '');
      const prefixPathEsc = this._escapeString(cfg.prefixPath || '');
      return `    var rawImgs = plugin._getByPath(imgJson, '${arrayPathEsc}');
    var imgPrefix = '${prefixPathEsc}' ? String(plugin._getByPath(imgJson, '${prefixPathEsc}') || '').replace(/\\/+$/, '') : '';
    if (Array.isArray(rawImgs)) {
      for (var m = 0; m < rawImgs.length; m++) {
        var entry = rawImgs[m];
        var rawSrc = '${imgFieldEsc}' && entry && typeof entry === 'object' ? String(entry['${imgFieldEsc}'] || '').trim() : String(entry || '').trim();
        if (!rawSrc) continue;
        var candidate = (imgPrefix && rawSrc.indexOf('http') !== 0 && rawSrc.indexOf('//') !== 0)
          ? imgPrefix + (rawSrc.charAt(0) === '/' ? '' : '/') + rawSrc
          : rawSrc;
        var resolvedImg = utils.resolveUrl(url, candidate);
        if (!resolvedImg || (resolvedImg.indexOf('http://') !== 0 && resolvedImg.indexOf('https://') !== 0)) continue;
        if (!plugin._isChapterImage(resolvedImg) || Object.prototype.hasOwnProperty.call(seenUrls, resolvedImg)) continue;
        seenUrls[resolvedImg] = true;
        images.push(resolvedImg);
      }
    }`;
    };

    if (imageStrategy === 'api-json' && imageApi?.urlTemplate) {
      const apiTplEsc = this._escapeString(imageApi.urlTemplate);
      return `  fetchChapterImages: async function(url) {
    console.log('[PLUGIN DEBUG] fetchChapterImages (api-json) -> url:', url);
    var chTokens = plugin._extractUrlTokens(url);
    var apiUrl = '${apiTplEsc}'
      .replace(/\\{chapterSlug\\}/g, chTokens.slug)
      .replace(/\\{chapterId\\}/g, chTokens.id);
    var response = await http.get(apiUrl, {
      headers: {
        'Accept': 'application/json, text/plain, */*',
        'Referer': url
      }
    });
    if (response.status !== 200) {
      throw new Error('HTTP ' + response.status);
    }
    var imgJson = json.parse(response.body);
    var images = [];
    var seenUrls = {};
${buildJsonImagesMapper(imageApi)}
    if (images.length === 0) {
      throw new Error('Không tìm thấy ảnh trong chapter');
    }
    return images;
  },`;
    }

    if (imageStrategy === 'embedded-json' && embeddedImageConfig) {
      const selEsc = this._escapeSelector(embeddedImageConfig.selector || 'script#__NEXT_DATA__');
      return `  fetchChapterImages: async function(url) {
    console.log('[PLUGIN DEBUG] fetchChapterImages (embedded-json) -> url:', url);
    var response = await http.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Referer': plugin.baseUrl
      }
    });
    if (response.status !== 200) {
      throw new Error('HTTP ' + response.status);
    }
    var doc = html.parse(response.body);
    var images = [];
    var seenUrls = {};
    var scriptEl = doc.querySelector('${selEsc}');
    if (scriptEl) {
      var imgJson = json.parse(scriptEl.text() || scriptEl.html() || '');
${buildJsonImagesMapper(embeddedImageConfig)}
    }
    if (images.length === 0) {
      throw new Error('Không tìm thấy ảnh trong chapter');
    }
    return images;
  },`;
    }

    const imgQuery =
      imageSelector ||
      (containerSelector ? `${containerSelector} img` : 'img');

    const tsReaderFallback = usesTsReader
      ? `
    if (images.length === 0 && typeof plugin._extractTsReaderImages === 'function') {
      var tsImgs = plugin._extractTsReaderImages(response.body);
      for (var t = 0; t < tsImgs.length; t++) {
        var resolvedTs = utils.resolveUrl(url, tsImgs[t]);
        if (!resolvedTs || (resolvedTs.indexOf('http://') !== 0 && resolvedTs.indexOf('https://') !== 0)) continue;
        if (!plugin._isChapterImage(resolvedTs) || Object.prototype.hasOwnProperty.call(seenUrls, resolvedTs)) continue;
        seenUrls[resolvedTs] = true;
        images.push(resolvedTs);
      }
    }`
      : '';

    return `  fetchChapterImages: async function(url) {
    console.log('[PLUGIN DEBUG] fetchChapterImages -> url:', url);

    var response = await http.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Referer': plugin.baseUrl
      }
    });

    console.log('[PLUGIN DEBUG] HTTP status:', response.status);
    if (response.status !== 200) {
      throw new Error('HTTP ' + response.status);
    }

    var doc = html.parse(response.body);
    console.log('[PLUGIN DEBUG] Testing Image selector:', '${this._escapeSelector(imgQuery)}');
    var imgs = doc.querySelectorAll('${this._escapeSelector(imgQuery)}');
    console.log('[PLUGIN DEBUG] Total <img> elements matched:', imgs.length);
    var images = [];
    var seenUrls = {};

    for (var i = 0; i < imgs.length; i++) {
      var img = imgs[i];
      var src = plugin._getImageSrc(img);
      if (!src) continue;

      var fullUrl = utils.resolveUrl(url, src);
      if (!fullUrl || (fullUrl.indexOf('http://') !== 0 && fullUrl.indexOf('https://') !== 0)) continue;
      if (!plugin._isChapterImage(fullUrl)) continue;
      if (Object.prototype.hasOwnProperty.call(seenUrls, fullUrl)) continue;
      seenUrls[fullUrl] = true;

      images.push(fullUrl);
    }${tsReaderFallback}

    if (images.length === 0) {
      console.log('[PLUGIN DEBUG] ERROR: No valid images found after filtering!');
      throw new Error('Không tìm thấy ảnh trong chapter');
    }

    console.log('[PLUGIN DEBUG] Returning', images.length, 'valid chapter images');
    if (images.length > 0) {
      console.log('[PLUGIN DEBUG] Sample Image #1:', images[0]);
    }

    return images;
  },`;
  }

  _buildFetchLatestUpdates(latestUpdates) {
    const itemSel = this._escapeSelector(latestUpdates.itemSelector || '.items .item');
    const linkSel = this._escapeSelector(latestUpdates.linkSelector || 'h3 a, a');
    const titleSel = this._escapeSelector(latestUpdates.titleSelector || 'h3 a, a');
    const coverSel = this._escapeSelector(latestUpdates.coverSelector || 'img');
    const chapSel = this._escapeSelector(latestUpdates.chapterSelector || '');
    const tplUrl = this._escapeString(latestUpdates.pageUrlTemplate || '{baseUrl}/?page={page}');

    return `  fetchLatestUpdates: async function(page) {
    var pageNum = Math.max(1, parseInt(page, 10) || 1);
    var baseClean = String(plugin.baseUrl || '').replace(/\\/+$/, '');
    var listUrl = '${tplUrl}'.replace('{baseUrl}', baseClean).replace('{page}', String(pageNum));
    var response = await http.get(listUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Referer': plugin.baseUrl
      }
    });
    if (response.status !== 200) {
      throw new Error('HTTP ' + response.status);
    }

    var doc = html.parse(response.body);
    var cards = doc.querySelectorAll('${itemSel}');
    var items = [];
    var seen = {};

    for (var i = 0; i < cards.length; i++) {
      var card = cards[i];
      var linkEl = card.querySelector('${linkSel}');
      if (!linkEl) continue;
      var href = (linkEl.attr('href') || '').trim();
      if (!href || href.charAt(0) === '#' || href.toLowerCase().indexOf('javascript:') === 0) continue;

      var mangaUrl = utils.resolveUrl(listUrl, href);
      if (!mangaUrl || (mangaUrl.indexOf('http://') !== 0 && mangaUrl.indexOf('https://') !== 0) || Object.prototype.hasOwnProperty.call(seen, mangaUrl)) continue;

      var titleEl = card.querySelector('${titleSel}') || linkEl;
      var cleanTitleText = (titleEl.text() || '').replace(/\\s+/g, ' ').trim();
      var title = cleanTitleText || (linkEl.attr('title') || '').replace(/\\s+/g, ' ').trim();
      if (!title) continue;
      seen[mangaUrl] = true;

      var coverUrl = '';
      var imgEl = card.querySelector('${coverSel}');
      if (imgEl) {
        var rawCover = plugin._getImageSrc(imgEl);
        if (rawCover) coverUrl = utils.resolveUrl(listUrl, rawCover);
      }

      var latestChapterLabel = '';
      ${chapSel ? `var chapEl = card.querySelector('${chapSel}'); if (chapEl) latestChapterLabel = (chapEl.text() || '').replace(/\\s+/g, ' ').trim();` : ''}

      items.push({
        title: title,
        mangaUrl: mangaUrl,
        coverUrl: coverUrl,
        latestChapterLabel: latestChapterLabel
      });
    }

    return {
      ok: true,
      page: pageNum,
      totalPages: items.length > 0 ? pageNum + 1 : pageNum,
      items: items
    };
  }`;
  }

  // ── Sanitizers ──

  _sanitizeDomain(raw) {
    if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return null;
    const trimmed = raw.trim().toLowerCase().replace(/\.+$/, '');
    if (!trimmed || trimmed.length > 253) return null;
    if (!SAFE_DOMAIN_RE.test(trimmed) || _isPrivateOrUnsafeHost(trimmed)) return null;
    return trimmed;
  }

  _sanitizeBaseUrl(raw) {
    if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      if (parsed.username || parsed.password) return null;
      if (!parsed.hostname || _isPrivateOrUnsafeHost(parsed.hostname)) return null;
      return parsed.protocol === 'https:' ? trimmed : trimmed.replace(/^http:\/\//i, 'https://');
    } catch {
      return null;
    }
  }

  _sanitizeUrlTemplate(raw) {
    if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('{baseUrl}')) {
      return /\s/.test(trimmed) ? null : trimmed;
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      if (parsed.username || parsed.password) return null;
      if (!parsed.hostname || _isPrivateOrUnsafeHost(parsed.hostname)) return null;
      return trimmed;
    } catch {
      return null;
    }
  }

  _sanitizeId(id) {
    return (
      String(id || 'unknown')
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, '')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '') || 'unknown'
    );
  }

  _escapeString(str) {
    return String(str || '')
      .replace(/\\/g, '\\\\')
      .replace(/\0/g, '\\0')
      .replace(/'/g, "\\'")
      .replace(/\r/g, '\\r')
      .replace(/\n/g, '\\n')
      .replace(/\t/g, '\\t')
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029')
      .replace(/[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/g, (ch) =>
        `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`
      );
  }

  _escapeSelector(sel) {
    return this._escapeString(sel);
  }

  _escapeComment(str) {
    return String(str || '')
      .replace(/[\x00-\x1f\x7f\u2028\u2029]/g, ' ')
      .replace(/\*\//g, '* /');
  }
}

module.exports = new PluginCodeGenerator();
