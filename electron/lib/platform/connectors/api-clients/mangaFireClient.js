/**
 * MangaFire API Client
 *
 * Cloudflare blocks main-process HTTP. Hidden BrowserWindow uses
 * session.defaultSession (same jar as the login popup). MangaFire mf24
 * serves encrypted binary /api/v2/* payloads, so catalog pagination
 * drives nav.pagination in-DOM (with legacy /api/ & .npager fallbacks)
 * and chapter pages extract full image lists from React Fiber or segments.
 */

const SITE_BASE = 'https://mangafire.to';
const IMG_REFERER = 'https://mangafire.to/';

// ─── URL helpers ──────────────────────────────────────────────────────────────

function extractMangaHid(url) {
  if (!url) return null;
  const s = String(url).trim();
  const newMatch = s.match(/\/title\/([a-z0-9]+)-/i);
  if (newMatch) return newMatch[1];
  const oldMatch = s.match(/\/(?:manga|read)\/[^/]+\.([a-z0-9]+)/i);
  if (oldMatch) return oldMatch[1];
  return null;
}

function extractChapterId(url) {
  if (!url) return null;
  const m = String(url).trim().match(/\/chapter\/([a-z0-9_-]+)/i);
  return m ? m[1] : null;
}

function extractNumericChapterId(url) {
  return extractChapterId(url);
}

function inferImageExt(imageUrl) {
  const m = String(imageUrl || '').match(/\.(jpe?g|png|webp|avif|gif)(?:\?|$)/i);
  return m ? m[1].toLowerCase().replace('jpeg', 'jpg') : 'jpg';
}

function isMangaFireChallengeTitle(title) {
  return /just a moment|attention required|checking your browser|please wait/i.test(
    String(title || ''),
  );
}

function getMangaFireUserAgent() {
  try {
    const { app } = require('electron');
    if (app && app.userAgentFallback) return app.userAgentFallback;
  } catch {
    /* not in Electron */
  }
  return 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36';
}

function buildMangaFireTitlePath(page_url, hid) {
  const title_match = String(page_url || '').match(/\/title\/([^/?#]+)/i);
  if (title_match) return title_match[1];
  const old_match = String(page_url || '').match(/\/(?:manga|read)\/([^/.]+)\.([a-z0-9]+)/i);
  if (old_match) return `${old_match[2]}-${old_match[1]}`;
  return hid;
}

function buildMangaFireCatalogPageUrl(url, hid) {
  if (String(url || '').includes('/title/')) {
    return `${SITE_BASE}/title/${buildMangaFireTitlePath(url, hid)}`;
  }
  return `${SITE_BASE}/manga/${String(url || '').split('/manga/').pop() || String(url || '').split('/read/').pop() || ''}`;
}

/**
 * Hidden BrowserWindow on defaultSession (same jar as the login popup).
 * persist:mangafire never sees cf_clearance from cookieExtractor.
 */
async function runMangaFireBrowserWindow(page_url, options, on_ready) {
  const timeout_ms = options.timeout || 180000;
  const wait_after_load_ms =
    options.waitAfterLoad != null ? Number(options.waitAfterLoad) : 1500;

  let BrowserWindow;
  let electron_session;
  try {
    ({ BrowserWindow, session: electron_session } = require('electron'));
  } catch {
    return { ok: false, error: 'BrowserWindow không khả dụng (không chạy trong Electron).' };
  }

  return new Promise((resolve) => {
    let win = null;
    let settled = false;
    let main_timeout_id = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (main_timeout_id) clearTimeout(main_timeout_id);
      if (win && typeof win.isDestroyed === 'function' && !win.isDestroyed()) {
        try {
          win.destroy();
        } catch {
          /* ignore */
        }
      }
      resolve(result);
    };

    main_timeout_id = setTimeout(() => {
      finish({
        ok: false,
        error: 'Timeout — Cloudflare challenge không giải được hoặc trang load quá lâu.',
      });
    }, timeout_ms);

    try {
      win = new BrowserWindow({
        show: false,
        width: 1280,
        height: 900,
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
          backgroundThrottling: false,
          session: electron_session && electron_session.defaultSession,
        },
      });

      win.webContents.setUserAgent(getMangaFireUserAgent());

      win.webContents.on('dom-ready', () => {
        if (settled) return;
        win.webContents.executeJavaScript(MANGAFIRE_API_CAPTURE_SCRIPT).catch(() => {});
      });

      win.webContents.on(
        'did-fail-load',
        (_event, error_code, error_description, _validated_url, is_main_frame) => {
          if (error_code === -3) return;
          if (is_main_frame === false) return;
          finish({ ok: false, error: `Không tải được trang: ${error_description} (${error_code})` });
        },
      );

      win.webContents.on('did-finish-load', async () => {
        if (settled) return;
        let page_title = '';
        try {
          page_title = await win.webContents.executeJavaScript('document.title');
        } catch {
          /* ignore */
        }
        if (!String(page_title || '').trim() || isMangaFireChallengeTitle(page_title)) {
          return;
        }
        if (wait_after_load_ms > 0) {
          await new Promise((r) => setTimeout(r, wait_after_load_ms));
        }
        if (settled) return;
        try {
          finish(await on_ready(win));
        } catch (err) {
          finish({ ok: false, error: err && err.message ? err.message : 'scrape-failed' });
        }
      });

      win.loadURL(page_url);
    } catch (err) {
      finish({ ok: false, error: err && err.message ? err.message : 'BrowserWindow error' });
    }
  });
}

const CATALOG_HYDRATE_MAX_ATTEMPTS = 40;
const CATALOG_POLL_DELAY_MS = 150;
const CATALOG_PAGE_WAIT_ATTEMPTS = 60;
const CATALOG_PAGINATION_MIN_GUARD = 200;

/** Hooks fetch/XHR so signed chapter API URLs are captured during pagination. */
const MANGAFIRE_API_CAPTURE_SCRIPT = `
(function() {
  if (window.__mfCapturedApiUrls) return;
  window.__mfCapturedApiUrls = [];
  const remember_url = (url) => {
    if (typeof url !== 'string') return;
    if (!url.includes('/api/') || !url.includes('vrf=')) return;
    if (!window.__mfCapturedApiUrls.includes(url)) {
      window.__mfCapturedApiUrls.push(url);
    }
  };
  const original_fetch = window.fetch;
  if (typeof original_fetch === 'function') {
    window.fetch = function(input, init) {
      remember_url(typeof input === 'string' ? input : (input && input.url));
      return original_fetch.apply(this, arguments);
    };
  }
  const original_open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url) {
    remember_url(url);
    return original_open.apply(this, arguments);
  };
})();
`;

function buildMangaFireChaptersScrapeScript(hid) {
  return `(async () => {
    ${MANGAFIRE_API_CAPTURE_SCRIPT}
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const hid_id = ${JSON.stringify(hid)};
    const chapters_re = new RegExp('/api/(?:v2/)?titles/' + hid_id + '/chapters\\\\?');
    const seen_api_urls = new Set();
    const seen_ids = new Set();
    const items = [];

    const normalize_chapter_number = (raw) => {
      const text = String(raw || '').replace(/\\s+/g, ' ').trim();
      if (!text) return '';
      return text.replace(/^(?:ch\\.?|chapter)\\s*/i, '').trim();
    };

    const collect_matching_api_urls = (pattern) => {
      const found = [];
      const seen = new Set();
      const consider = (url) => {
        if (!url || typeof url !== 'string') return;
        if (!pattern.test(url) || !url.includes('vrf=') || seen.has(url)) return;
        seen.add(url);
        found.push(url);
      };
      if (Array.isArray(window.__mfCapturedApiUrls)) {
        for (const url of window.__mfCapturedApiUrls) consider(url);
      }
      for (const entry of performance.getEntriesByType('resource')) consider(entry.name);
      return found;
    };

    const merge_meta = (current_meta, next_meta) => {
      if (!next_meta || typeof next_meta !== 'object') {
        return current_meta && typeof current_meta === 'object' ? current_meta : {};
      }
      const base = current_meta && typeof current_meta === 'object' ? current_meta : {};
      const merged = { ...base, ...next_meta };
      const base_total = Number(base.total);
      const next_total = Number(next_meta.total);
      if (Number.isFinite(base_total) && Number.isFinite(next_total)) {
        merged.total = Math.max(base_total, next_total);
      }
      const base_last = Number(base.lastPage || base.last_page);
      const next_last = Number(next_meta.lastPage || next_meta.last_page);
      if (Number.isFinite(base_last) && Number.isFinite(next_last)) {
        merged.lastPage = Math.max(base_last, next_last);
      } else if (Number.isFinite(next_last)) {
        merged.lastPage = next_last;
      }
      return merged;
    };

    const is_button_enabled = (btn) =>
      !!(btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true');

    const simulate_click = (element) => {
      if (!element) return false;
      try {
        element.scrollIntoView({ block: 'center', inline: 'nearest' });
      } catch (_) {}
      try {
        element.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true, view: window }),
        );
      } catch (_) {
        element.click();
      }
      return true;
    };

    const read_active_chapter_page = () => {
      const active_btn =
        document.querySelector('nav.pagination button.pagination__page[aria-current="page"]') ||
        document.querySelector('.npager__num.is-active');
      const current_page = active_btn
        ? parseInt(String(active_btn.textContent || '').trim(), 10)
        : NaN;
      return Number.isFinite(current_page) ? current_page : 1;
    };

    const get_page_number_buttons = () =>
      Array.from(
        document.querySelectorAll('nav.pagination button.pagination__page, .npager__num'),
      );

    const find_page_button = (target_page) =>
      get_page_number_buttons().find((btn) => {
        const page_number = parseInt(String(btn.textContent || '').trim(), 10);
        return Number.isFinite(page_number) && page_number === target_page && is_button_enabled(btn);
      }) || null;

    const find_first_page_button = () => {
      const first_nav =
        document.querySelector('nav.pagination [aria-label="First page"]') ||
        document.querySelector('.npager__nav[aria-label="First page"]');
      if (is_button_enabled(first_nav)) return first_nav;
      return find_page_button(1);
    };

    const find_next_page_button = () => {
      const scoped_selectors = [
        'nav.pagination [aria-label="Next page"]',
        '.npager__nav[aria-label="Next page"]',
        'nav.npager [aria-label="Next page"]',
      ];
      for (const sel of scoped_selectors) {
        const btn = document.querySelector(sel);
        if (is_button_enabled(btn)) return btn;
      }
      if (document.querySelector('nav.pagination, .npager')) {
        return null;
      }
      const fallback_selectors = [
        '[aria-label="Next page"]',
        '[aria-label="Trang sau"]',
        '.pagination .next:not(.disabled) a',
        '.pagination li.next:not(.disabled) a',
        'button[aria-label="Next page"]',
      ];
      for (const sel of fallback_selectors) {
        const btn = document.querySelector(sel);
        if (is_button_enabled(btn)) return btn;
      }
      return null;
    };

    const read_last_known_page = () => {
      let max_page = meta && Number.isFinite(Number(meta.lastPage || meta.last_page))
        ? Number(meta.lastPage || meta.last_page)
        : 0;
      for (const btn of get_page_number_buttons()) {
        const page_number = parseInt(String(btn.textContent || '').trim(), 10);
        if (Number.isFinite(page_number) && page_number > max_page) {
          max_page = page_number;
        }
      }
      return max_page;
    };

    const read_pagination_guard_limit = () => {
      const last_page = read_last_known_page();
      const total = meta && Number.isFinite(Number(meta.total)) ? Number(meta.total) : 0;
      const estimated_pages = total > 0 ? Math.ceil(total / 10) : 0;
      return Math.max(
        ${CATALOG_PAGINATION_MIN_GUARD},
        last_page + 20,
        estimated_pages + 20,
      );
    };

    const read_dom_chapter_rows = () => {
      let anchors = Array.from(
        document.querySelectorAll('.chapters__list a[href*="/chapter/"]'),
      );
      if (!anchors.length) {
        anchors = Array.from(
          document.querySelectorAll(
            '.title-detail__list a[href*="/chapter/"], .title-detail__row-link[href*="/chapter/"], a[href*="/chapter/"]',
          ),
        );
      }
      const rows = [];
      for (const anchor of anchors) {
        const raw_href =
          (typeof anchor.getAttribute === 'function' && anchor.getAttribute('href')) ||
          anchor.href ||
          '';
        const id_match = String(raw_href).match(/\\/chapter\\/([a-z0-9_-]+)/i);
        if (!id_match) continue;
        const chapter_id = id_match[1];
        const label_el =
          typeof anchor.querySelector === 'function'
            ? anchor.querySelector('.chapter__label')
            : null;
        const name_el =
          typeof anchor.querySelector === 'function'
            ? anchor.querySelector('.chapter__name')
            : null;
        const raw_label = label_el
          ? String(label_el.textContent || '')
          : String(anchor.textContent || '');
        const number = normalize_chapter_number(raw_label);
        const name = name_el
          ? String(name_el.textContent || '').replace(/\\s+/g, ' ').trim()
          : '';
        rows.push({ id: chapter_id, number, name });
      }
      return rows;
    };

    const collect_dom_chapters = () => {
      let added = 0;
      for (const row of read_dom_chapter_rows()) {
        const key = String(row.id);
        if (seen_ids.has(key)) continue;
        seen_ids.add(key);
        items.push(row);
        added++;
      }
      return added;
    };

    const is_catalog_hydrating = () => {
      const list_el = document.querySelector('.chapters__list');
      if (list_el && typeof list_el.getAttribute === 'function' && list_el.getAttribute('aria-busy') === 'true') {
        return true;
      }
      return !!document.querySelector('.chapter--placeholder');
    };

    const ingest_api_urls = async (api_urls) => {
      let page_meta = {};
      for (const api_url of api_urls) {
        if (seen_api_urls.has(api_url)) continue;
        try {
          const res = await fetch(api_url, {
            credentials: 'include',
            headers: { Accept: 'application/json' },
          });
          if (!res.ok) continue;
          seen_api_urls.add(api_url);
          const json = await res.json();
          const list = Array.isArray(json && json.items)
            ? json.items
            : (Array.isArray(json && json.data) ? json.data : []);
          for (const item of list) {
            if (!item || item.id == null) continue;
            const key = String(item.id);
            if (seen_ids.has(key)) continue;
            seen_ids.add(key);
            items.push({
              id: item.id,
              number: item.number != null ? normalize_chapter_number(item.number) : '',
              name: item.name ? String(item.name).trim() : '',
            });
          }
          page_meta = merge_meta(page_meta, (json && json.meta) || {});
        } catch (_) {
          // Encrypted v2 responses throw on .json(); mark seen so we don't retry the same URL.
          seen_api_urls.add(api_url);
        }
      }
      return page_meta;
    };

    let meta = {};
    meta = merge_meta(meta, await ingest_api_urls(collect_matching_api_urls(chapters_re)));

    for (let i = 0; i < ${CATALOG_HYDRATE_MAX_ATTEMPTS}; i++) {
      if (items.length) break;
      const dom_rows = read_dom_chapter_rows();
      if (dom_rows.length && !is_catalog_hydrating()) break;
      if (document.querySelector('.chapters__empty')) break;
      await sleep(${CATALOG_POLL_DELAY_MS});
      meta = merge_meta(meta, await ingest_api_urls(collect_matching_api_urls(chapters_re)));
    }

    const using_api_mode = items.length > 0;
    const has_pagination =
      get_page_number_buttons().length > 0 || !!find_next_page_button();

    const wait_for_page_transition = async (target_page, prev_sig) => {
      for (let w = 0; w < ${CATALOG_PAGE_WAIT_ATTEMPTS}; w++) {
        if (using_api_mode) {
          const fresh_urls = collect_matching_api_urls(chapters_re).filter(
            (url) => !seen_api_urls.has(url),
          );
          if (fresh_urls.length) return fresh_urls;
        } else {
          const dom_rows = read_dom_chapter_rows();
          const next_sig = dom_rows.map((r) => r.id).join(',');
          const active_matches = target_page == null || read_active_chapter_page() === target_page;
          if (!is_catalog_hydrating() && active_matches && next_sig && next_sig !== prev_sig) {
            return [];
          }
        }
        await sleep(${CATALOG_POLL_DELAY_MS});
      }
      return [];
    };

    if (has_pagination && read_active_chapter_page() > 1) {
      const first_btn = find_first_page_button();
      if (first_btn) {
        const prev_sig = read_dom_chapter_rows().map((r) => r.id).join(',');
        simulate_click(first_btn);
        const fresh_urls = await wait_for_page_transition(1, prev_sig);
        if (using_api_mode && fresh_urls.length) {
          meta = merge_meta(meta, await ingest_api_urls(fresh_urls));
        }
      }
    }

    if (!using_api_mode) {
      collect_dom_chapters();
    }

    let guard = 0;
    while (guard++ < read_pagination_guard_limit()) {
      const current_page = read_active_chapter_page();
      const target_page = current_page + 1;
      const next_btn = find_page_button(target_page) || find_next_page_button();
      if (!next_btn) {
        break;
      }

      const before_count = items.length;
      const prev_sig = read_dom_chapter_rows().map((r) => r.id).join(',');
      simulate_click(next_btn);
      const fresh_urls = await wait_for_page_transition(target_page, prev_sig);

      if (using_api_mode) {
        if (!fresh_urls.length) break;
        meta = merge_meta(meta, await ingest_api_urls(fresh_urls));
        const has_more_api =
          meta.hasNext ||
          (Number(meta.lastPage || meta.last_page) > current_page + 1);
        if (items.length <= before_count && !has_more_api && !find_next_page_button()) {
          break;
        }
      } else {
        const added = collect_dom_chapters();
        const next_sig = read_dom_chapter_rows().map((r) => r.id).join(',');
        if (!added && next_sig === prev_sig) {
          break;
        }
      }
    }

    if (!items.length) {
      collect_dom_chapters();
    }

    const title_el = document.querySelector('h1, .title-detail__title, .title');
    const title = title_el ? title_el.textContent.trim().split('\\n')[0] : '';
    let cover = '';
    const hero_img = document.querySelector('img.hero__img');
    if (hero_img && hero_img.src) {
      cover = hero_img.src;
    } else {
      const cover_el = Array.from(document.querySelectorAll('img')).find(
        (img) =>
          (img.src || '').includes('mfcdn') &&
          !String(img.className).includes('banner') &&
          !(img.src || '').includes('logo'),
      );
      if (cover_el) cover = cover_el.src;
    }

    return { title, cover, items };
  })()`;
}

function buildMangaFireChapterImagesScript(chapterId) {
  return `(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const chapter_id = ${JSON.stringify(chapterId)};
    const api_re = new RegExp('/api/(?:v2/)?chapters/' + chapter_id + '\\\\?vrf=');

    const is_image_url = (val) =>
      typeof val === 'string' &&
      /^https?:\\/\\//i.test(val) &&
      (val.includes('mfcdn') || /\\.(jpe?g|png|webp|avif|gif)(\\?|$)/i.test(val));

    const extract_urls_from_array = (arr) => {
      if (!Array.isArray(arr) || arr.length === 0) return null;
      const urls = [];
      for (const item of arr) {
        if (!item || typeof item !== 'object') return null;
        const found = Object.values(item).find(is_image_url);
        if (!found) return null;
        urls.push(found);
      }
      return urls;
    };

    const read_expected_total = () => {
      const segs = document.querySelectorAll('.reader-progress__segment');
      const first_seg = segs[0] || document.querySelector('.reader-progress__segment');
      const label = first_seg && typeof first_seg.getAttribute === 'function'
        ? (first_seg.getAttribute('aria-label') || '')
        : '';
      const match = label.match(/\\bof\\s+(\\d+)/i);
      if (match) return parseInt(match[1], 10);
      return segs.length > 1 ? segs.length : 0;
    };

    const extract_from_react_fiber = (expected_total, dom_img) => {
      const root = document.getElementById('root');
      if (!root) return null;
      const fiber_key = Object.keys(root).find(
        (k) => k.startsWith('__reactContainer') || k.startsWith('__reactFiber'),
      );
      if (!fiber_key || !root[fiber_key]) return null;

      const visited = new Set();
      const queue = [root[fiber_key]];
      let best = null;
      let steps = 0;

      const consider_candidate = (val) => {
        const urls = extract_urls_from_array(val);
        if (!urls) return false;
        if (expected_total > 0 && urls.length < expected_total) return false;
        if (dom_img && urls.includes(dom_img)) {
          best = urls;
          return true;
        }
        if (!best || urls.length > best.length) {
          best = urls;
        }
        return false;
      };

      while (queue.length && steps++ < 8000) {
        const node = queue.shift();
        if (!node || typeof node !== 'object' || visited.has(node)) continue;
        visited.add(node);

        const props = node.memoizedProps;
        if (props && typeof props === 'object') {
          for (const val of Object.values(props)) {
            if (consider_candidate(val)) return best;
          }
        }

        let state_node = node.memoizedState;
        let state_guard = 0;
        while (state_node && state_guard++ < 25) {
          const sv = state_node.memoizedState;
          if (sv && typeof sv === 'object') {
            if (Array.isArray(sv)) {
              if (consider_candidate(sv)) return best;
            } else {
              for (const val of Object.values(sv)) {
                if (consider_candidate(val)) return best;
              }
            }
          }
          state_node = state_node.next;
        }

        if (node.child) queue.push(node.child);
        if (node.sibling) queue.push(node.sibling);
      }
      return best;
    };

    const collect_dom_urls = (into_set) => {
      const target = into_set || new Set();
      document
        .querySelectorAll('img.reader-page__image, img.reader-img, img.reader-swiper__img, img')
        .forEach((img) => {
          const src = img.src || (img.dataset && img.dataset.src) || '';
          if (
            src &&
            !src.includes('logo') &&
            !src.includes('favicon') &&
            !src.startsWith('data:') &&
            !src.includes('/assets/') &&
            (src.includes('mfcdn') || img.naturalWidth > 200)
          ) {
            target.add(src);
          }
        });
      return Array.from(target);
    };

    const try_extract_fiber = () => {
      const expected_total = read_expected_total();
      const first_reader_img = document.querySelector('img.reader-page__image');
      const dom_img = (first_reader_img && first_reader_img.src) || '';
      const fiber_urls = extract_from_react_fiber(expected_total, dom_img);
      return { expected_total, fiber_urls };
    };

    let api_url = '';
    let api_attempted = false;
    let latest_expected_total = 0;

    for (let i = 0; i < 60; i++) {
      const page_title = document.title || '';
      if (/just a moment|attention required|checking your browser/i.test(page_title)) {
        await sleep(500);
        continue;
      }
      if (!api_url) {
        const resource_entry = performance.getEntriesByType('resource').find((entry) =>
          api_re.test(entry.name),
        );
        if (resource_entry) {
          api_url = resource_entry.name;
        }
      }
      if (api_url && !api_attempted) {
        api_attempted = true;
        try {
          const res = await fetch(api_url, {
            credentials: 'include',
            headers: { Accept: 'application/json' },
          });
          if (res.ok) {
            const json = await res.json();
            const raw_pages = (json && json.data && json.data.pages) || [];
            const page_items = Array.isArray(raw_pages)
              ? raw_pages
              : (Array.isArray(raw_pages.items) ? raw_pages.items : []);
            const urls = page_items.map((page) => page && page.url).filter(Boolean);
            if (urls.length) return { urls };
          }
        } catch (_) {
          // v2 returns binary encrypted octet-stream; fall through to React Fiber / DOM.
        }
      }

      const { expected_total, fiber_urls } = try_extract_fiber();
      latest_expected_total = expected_total;
      if (fiber_urls && fiber_urls.length) {
        return { urls: fiber_urls };
      }

      if (expected_total === 0 && collect_dom_urls().length > 0 && i >= 8) {
        break;
      }
      await sleep(250);
    }

    const final_fiber = try_extract_fiber();
    if (final_fiber.fiber_urls && final_fiber.fiber_urls.length) {
      return { urls: final_fiber.fiber_urls };
    }
    const expected_total = final_fiber.expected_total || latest_expected_total;

    const seen_urls = new Set();
    collect_dom_urls(seen_urls);
    const segments = Array.from(document.querySelectorAll('.reader-progress__segment'));
    if (expected_total > 0 && seen_urls.size < expected_total && segments.length > 1) {
      for (const seg of segments) {
        if (typeof seg.click === 'function') seg.click();
        await sleep(150);
        collect_dom_urls(seen_urls);
        if (seen_urls.size >= expected_total) break;
      }
    }

    return { urls: Array.from(seen_urls) };
  })()`;
}

// ─── High-level functions (browser-based) ─────────────────────────────────────

async function fetchMangaPage(url, options = {}) {
  try {
    const hid = extractMangaHid(url);
    if (!hid) {
      return { ok: false, error: `Cannot extract manga ID from URL: ${url}` };
    }

    const page_url = buildMangaFireCatalogPageUrl(url, hid);

    return runMangaFireBrowserWindow(
      page_url,
      { timeout: 300000, waitAfterLoad: 1500, ...options },
      async (win) => {
        const payload = await win.webContents.executeJavaScript(
          buildMangaFireChaptersScrapeScript(hid),
        );
        const title = payload && payload.title ? String(payload.title).trim() : '';
        if (!title || isMangaFireChallengeTitle(title)) {
          return { ok: false, error: 'Cloudflare chặn trang trong BrowserWindow.' };
        }
        const items = (payload && payload.items) || [];
        if (!items.length) {
          return { ok: false, error: 'Không tìm thấy danh sách chương.', title };
        }
        const title_path = buildMangaFireTitlePath(win.webContents.getURL() || page_url, hid);
        const chapters = items.map((item) => {
          const chapter_id = String(item.id);
          const chapter_number =
            item.number != null && String(item.number).trim() !== ''
              ? String(item.number).trim()
              : '';
          const chapter_name = item.name ? String(item.name).trim() : '';
          const display_title = chapter_number
            ? `Ch. ${chapter_number}${chapter_name ? ' ' + chapter_name : ''}`
            : chapter_name || `Chapter ${chapter_id}`;
          return {
            url: `${SITE_BASE}/title/${title_path}/chapter/${chapter_id}`,
            title: display_title,
            chapterNumber: chapter_number,
            numericChapterId: chapter_id,
          };
        });
        return {
          ok: true,
          manga: {
            title,
            coverUrl: (payload && payload.cover) || '',
            mangaUrl: url,
            mangaId: hid,
            siteId: 'mangafire',
            sourceLabel: 'MangaFire',
          },
          chapters,
        };
      },
    );
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
}

async function fetchChapterPage(chapterUrl, options = {}) {
  const chapter_id = extractChapterId(chapterUrl);
  if (!chapter_id) {
    throw new Error(`Cannot extract chapter ID from URL: ${chapterUrl}`);
  }

  const result = await runMangaFireBrowserWindow(
    chapterUrl,
    { timeout: 120000, waitAfterLoad: 0, ...options },
    async (win) => {
      const payload = await win.webContents.executeJavaScript(
        buildMangaFireChapterImagesScript(chapter_id),
      );
      const urls = (payload && payload.urls) || [];
      if (!urls.length) {
        return { ok: false, error: 'No images found in chapter' };
      }
      return {
        ok: true,
        images: urls.map((image_url) => ({
          imageUrl: image_url,
          ext: inferImageExt(image_url),
        })),
      };
    },
  );

  if (!result.ok || !result.images || !result.images.length) {
    throw new Error(result.error || 'No images found in chapter');
  }
  return result.images;
}

// ─── API Client class ─────────────────────────────────────────────────────────

class MangaFireApiClient {
  async load(url, options = {}) {
    return fetchMangaPage(url, options);
  }

  async fetchChapterImages(chapterUrl) {
    return fetchChapterPage(chapterUrl);
  }
}

// ─── Exports ──────────────────────────────────────────────────────────────────

module.exports = {
  MangaFireApiClient,
  IMG_REFERER,
  extractMangaHid,
  extractChapterId,
  extractNumericChapterId,
  inferImageExt,
  fetchMangaPage,
  fetchChapterPage,
  buildMangaFireChaptersScrapeScript,
  buildMangaFireChapterImagesScript,
  MANGAFIRE_API_CAPTURE_SCRIPT,
};
