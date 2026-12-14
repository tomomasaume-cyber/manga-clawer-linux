/**
 * MangaFire catalog load must use defaultSession (login/CF cookies) and
 * paginate across every page (both v2 nav.pagination DOM and legacy API/npager).
 */
const vm = require('vm');

jest.mock('electron', () => ({
  app: {
    userAgentFallback:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36',
  },
  BrowserWindow: jest.fn(),
  session: {
    defaultSession: {},
  },
}));

const { BrowserWindow, session } = require('electron');
const {
  fetchMangaPage,
  buildMangaFireChaptersScrapeScript,
} = require('../../../platform/connectors/api-clients/mangaFireClient');

function mock_manga_browser({ page_title, payload, url } = {}) {
  let last_loaded_url = null;
  BrowserWindow.mockImplementation(() => {
    const handlers = {};
    const win = {
      webContents: {
        setUserAgent: jest.fn(),
        getURL: jest.fn(() => url || last_loaded_url || 'https://mangafire.to/title/rjn5n-ase-to-sekkenn'),
        executeJavaScript: jest.fn(async (script) => {
          const src = String(script);
          if (src.trim() === 'document.title') return page_title;
          if (src.includes('/chapters') && src.includes('titles/')) {
            return payload;
          }
          return null;
        }),
        on: jest.fn((event, cb) => {
          handlers[event] = cb;
        }),
      },
      isDestroyed: jest.fn(() => false),
      destroy: jest.fn(),
      loadURL: jest.fn((target_url) => {
        last_loaded_url = target_url;
        queueMicrotask(() => {
          if (typeof handlers['did-finish-load'] === 'function') {
            handlers['did-finish-load']();
          }
        });
      }),
    };
    return win;
  });
  return () => last_loaded_url;
}

/**
 * Minimal in-memory MangaFire mf24 catalog DOM simulator for testing
 * buildMangaFireChaptersScrapeScript in Node's vm module.
 */
function createMf24CatalogDom({ title, cover, pages }) {
  let current_page = 1;
  const last_page = pages.length;

  const make_page_buttons = () => {
    if (last_page <= 1) return [];
    const half = 2;
    let start = current_page - half;
    let end = current_page + half;
    if (start < 1) {
      end += 1 - start;
      start = 1;
    }
    if (end > last_page) {
      start -= end - last_page;
      end = last_page;
    }
    start = Math.max(1, start);
    const buttons = [];
    if (start > 1) {
      buttons.push({
        textContent: '',
        disabled: false,
        getAttribute: (a) => (a === 'aria-label' ? 'First page' : null),
        scrollIntoView: () => {},
        dispatchEvent: () => { current_page = 1; },
        click: () => { current_page = 1; },
      });
    }
    for (let p = start; p <= end; p++) {
      const target = p;
      buttons.push({
        textContent: String(target),
        disabled: false,
        getAttribute: (a) => (a === 'aria-current' && target === current_page ? 'page' : null),
        scrollIntoView: () => {},
        dispatchEvent: () => { current_page = target; },
        click: () => { current_page = target; },
      });
    }
    if (end < last_page) {
      buttons.push({
        textContent: '',
        disabled: false,
        getAttribute: (a) => (a === 'aria-label' ? 'Next page' : null),
        scrollIntoView: () => {},
        dispatchEvent: () => { current_page = Math.min(last_page, current_page + 1); },
        click: () => { current_page = Math.min(last_page, current_page + 1); },
      });
      buttons.push({
        textContent: '',
        disabled: false,
        getAttribute: (a) => (a === 'aria-label' ? 'Last page' : null),
        scrollIntoView: () => {},
        dispatchEvent: () => { current_page = last_page; },
        click: () => { current_page = last_page; },
      });
    }
    return buttons;
  };

  const make_chapter_anchors = () => {
    const rows = pages[current_page - 1] || [];
    return rows.map((row) => ({
      href: `https://mangafire.to/title/j2non-test/chapter/${row.id}`,
      textContent: `${row.label}${row.name ? ` - ${row.name}` : ''}`,
      getAttribute: (attr) => (attr === 'href' ? `/title/j2non-test/chapter/${row.id}` : null),
      querySelector: (sel) => {
        if (sel === '.chapter__label') return { textContent: row.label };
        if (sel === '.chapter__name') return row.name ? { textContent: row.name } : null;
        if (sel === '.chapter__vol') return row.vol ? { textContent: row.vol } : null;
        return null;
      },
    }));
  };

  const list_el = {
    getAttribute: () => 'false',
    querySelectorAll: (sel) => (sel.includes('/chapter/') ? make_chapter_anchors() : []),
  };

  const doc = {
    title,
    querySelector: (sel) => {
      if (sel.includes('h1')) return { textContent: title };
      if (sel === 'img.hero__img') return { src: cover, className: 'hero__img' };
      if (sel === '.chapters__list') return list_el;
      if (sel === 'nav.pagination button.pagination__page[aria-current="page"]') {
        return make_page_buttons().find((b) => b.getAttribute('aria-current') === 'page') || null;
      }
      if (sel.includes('nav.pagination') && sel.includes('Next page')) {
        return make_page_buttons().find((b) => b.getAttribute('aria-label') === 'Next page') || null;
      }
      if (sel.includes('nav.pagination') && sel.includes('Last page')) {
        return make_page_buttons().find((b) => b.getAttribute('aria-label') === 'Last page') || null;
      }
      if (sel.includes('nav.pagination') && sel.includes('First page')) {
        return make_page_buttons().find((b) => b.getAttribute('aria-label') === 'First page') || null;
      }
      return null;
    },
    querySelectorAll: (sel) => {
      if (sel.includes('pagination__page')) {
        return make_page_buttons().filter((b) => /^\d+$/.test(b.textContent));
      }
      if (sel.includes('.chapters__list') && sel.includes('/chapter/')) {
        return make_chapter_anchors();
      }
      if (sel === 'img') {
        return [{ src: cover, className: 'hero__img' }];
      }
      return [];
    },
  };

  const win_ctx = {
    document: doc,
    fetch: async () => ({ ok: false }),
    XMLHttpRequest: function () {},
    MouseEvent: function (type) { this.type = type; },
    performance: { getEntriesByType: () => [] },
    setTimeout,
    clearTimeout,
  };
  win_ctx.XMLHttpRequest.prototype = { open: function () {} };
  win_ctx.window = win_ctx;
  return win_ctx;
}

describe('mangafire catalog load uses defaultSession + full pagination', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('hidden BrowserWindow uses defaultSession, not persist:mangafire', async () => {
    mock_manga_browser({
      page_title: 'Ase to Sekken',
      payload: {
        title: 'Ase to Sekken',
        cover: 'https://cdn.example/cover.jpg',
        items: [{ id: 9052169, number: 111, name: 'What Came Next: Part II' }],
      },
    });

    await fetchMangaPage('https://mangafire.to/manga/ase-to-sekkenn.rjn5n');

    expect(BrowserWindow).toHaveBeenCalledTimes(1);
    const window_prefs = BrowserWindow.mock.calls[0][0].webPreferences;
    expect(window_prefs.session).toBe(session.defaultSession);
    expect(window_prefs.partition).toBeUndefined();
  });

  test('fetchMangaPage returns chapters from the in-page signed API', async () => {
    mock_manga_browser({
      page_title: 'Ase to Sekken',
      payload: {
        title: 'Ase to Sekken',
        cover: 'https://cdn.example/cover.jpg',
        items: [
          { id: 9052169, number: 111, name: 'What Came Next: Part II' },
          { id: 9052168, number: 110, name: 'Part I' },
        ],
      },
    });

    const result = await fetchMangaPage(
      'https://mangafire.to/manga/ase-to-sekkenn.rjn5n',
    );

    expect(result.ok).toBe(true);
    expect(result.chapters).toHaveLength(2);
    expect(result.chapters[0].url).toBe(
      'https://mangafire.to/title/rjn5n-ase-to-sekkenn/chapter/9052169',
    );
    expect(result.manga.title).toBe('Ase to Sekken');
  });

  test('fetchMangaPage normalizes a chapter URL back to the title catalog URL', async () => {
    const get_loaded_url = mock_manga_browser({
      page_title: 'Weapon Creation',
      url: 'https://mangafire.to/title/j2non-the-regressed-genius-players-mythical-rank-weapon-creation',
      payload: {
        title: 'Weapon Creation',
        cover: 'https://s.mfcdn.nl/images/poster/cover.webp',
        items: [{ id: 'epe119w', number: '105', name: '' }],
      },
    });

    const result = await fetchMangaPage(
      'https://mangafire.to/title/j2non-the-regressed-genius-players-mythical-rank-weapon-creation/chapter/epe119w',
    );

    expect(result.ok).toBe(true);
    expect(get_loaded_url()).toBe(
      'https://mangafire.to/title/j2non-the-regressed-genius-players-mythical-rank-weapon-creation',
    );
    expect(result.chapters[0].url).toBe(
      'https://mangafire.to/title/j2non-the-regressed-genius-players-mythical-rank-weapon-creation/chapter/epe119w',
    );
  });

  test('Cloudflare challenge title is not a successful empty catalog', async () => {
    mock_manga_browser({
      page_title: 'Just a moment...',
      payload: { title: 'Just a moment...', cover: '', items: [] },
    });

    const result = await fetchMangaPage(
      'https://mangafire.to/manga/ase-to-sekkenn.rjn5n',
      { timeout: 80 },
    );

    expect(result.ok).toBe(false);
    expect(result.chapters || []).toHaveLength(0);
  });

  test('scrape script collects all chapters across 6 mf24 nav.pagination pages even when Next page hides on final pages', async () => {
    const pages = Array.from({ length: 6 }, (_, page_idx) => [
      { id: `id${page_idx}a`, label: `Ch. ${12 - page_idx * 2}`, name: page_idx === 5 ? 'Origin' : '' },
      { id: `id${page_idx}b`, label: `Ch. ${11 - page_idx * 2}`, name: '' },
    ]);
    const ctx = createMf24CatalogDom({
      title: 'Weapon Creation',
      cover: 'https://s.mfcdn.nl/images/poster/test.webp',
      pages,
    });
    const script = buildMangaFireChaptersScrapeScript('j2non');
    const result = await vm.runInNewContext(script, ctx);

    expect(result.title).toBe('Weapon Creation');
    expect(result.cover).toBe('https://s.mfcdn.nl/images/poster/test.webp');
    expect(result.items).toHaveLength(12);
    expect(result.items[0]).toEqual({ id: 'id0a', number: '12', name: '' });
    expect(result.items[10]).toEqual({ id: 'id5a', number: '2', name: 'Origin' });
    expect(result.items[11]).toEqual({ id: 'id5b', number: '1', name: '' });
  });

  test('scrape script collects all chapters on 2-page manga where Next page button is absent', async () => {
    const pages = [
      [{ id: 'abc1', label: 'Ch. 25', name: '' }],
      [{ id: 'abc2', label: 'Ch. 1', name: 'Pilot' }],
    ];
    const ctx = createMf24CatalogDom({
      title: 'Morino-san',
      cover: 'https://s.mfcdn.nl/images/poster/m.webp',
      pages,
    });
    const script = buildMangaFireChaptersScrapeScript('5xmm0');
    const result = await vm.runInNewContext(script, ctx);

    expect(result.items).toHaveLength(2);
    expect(result.items.map((item) => item.id)).toEqual(['abc1', 'abc2']);
    expect(result.items[1].number).toBe('1');
    expect(result.items[1].name).toBe('Pilot');
  });

  test('scrape script ignores unrelated Next page buttons outside nav.pagination', async () => {
    const pages = [
      [{ id: 'only1', label: 'Ch. 1', name: '' }],
    ];
    const ctx = createMf24CatalogDom({
      title: 'Oneshot',
      cover: 'https://s.mfcdn.nl/images/poster/o.webp',
      pages,
    });
    let unrelated_clicked = false;
    const orig_qs = ctx.document.querySelector;
    ctx.document.querySelector = (sel) => {
      if (sel === 'nav.pagination, .npager') return { nodeName: 'NAV' };
      if (sel === '[aria-label="Next page"]' || sel === 'button[aria-label="Next page"]') {
        return {
          disabled: false,
          getAttribute: () => 'Next page',
          scrollIntoView: () => {},
          dispatchEvent: () => { unrelated_clicked = true; },
          click: () => { unrelated_clicked = true; },
        };
      }
      return orig_qs(sel);
    };

    const script = buildMangaFireChaptersScrapeScript('one1');
    const result = await vm.runInNewContext(script, ctx);

    expect(result.items).toHaveLength(1);
    expect(unrelated_clicked).toBe(false);
  });
});
