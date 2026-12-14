/**
 * Chapter images come from either the signed API JSON, React Fiber page data
 * (when /api/v2/chapters/{id} returns encrypted binary), or segment-stepping DOM fallback.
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
  fetchChapterPage,
  buildMangaFireChapterImagesScript,
} = require('../../../platform/connectors/api-clients/mangaFireClient');

function mock_chapter_browser({ page_title, api_urls, dom_urls } = {}) {
  BrowserWindow.mockImplementation(() => {
    const handlers = {};
    const win = {
      webContents: {
        setUserAgent: jest.fn(),
        getURL: jest.fn(
          () => 'https://mangafire.to/title/rjn5n-ase-to-sekkenn/chapter/9052169',
        ),
        session: session.defaultSession,
        executeJavaScript: jest.fn(async (script) => {
          const src = String(script);
          if (src.trim() === 'document.title') return page_title;
          if (src.includes('/api/')) {
            return { urls: api_urls || [] };
          }
          return { urls: dom_urls || [] };
        }),
        on: jest.fn((event, cb) => {
          handlers[event] = cb;
        }),
      },
      isDestroyed: jest.fn(() => false),
      destroy: jest.fn(),
      loadURL: jest.fn(() => {
        queueMicrotask(() => {
          if (typeof handlers['did-finish-load'] === 'function') {
            handlers['did-finish-load']();
          }
        });
      }),
    };
    return win;
  });
}

describe('mangafire chapter images via in-page signed API and React Fiber', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('fetchChapterPage returns the full API page list, not the lazy swiper subset', async () => {
    const api_urls = [];
    for (let index = 1; index <= 41; index += 1) {
      api_urls.push(`https://k99.mfcdn3.xyz/mf/page${index}/h/p.jpg`);
    }
    mock_chapter_browser({
      page_title: 'Ase to Sekken - Chapter 111',
      api_urls,
      dom_urls: api_urls.slice(0, 6),
    });

    const images = await fetchChapterPage(
      'https://mangafire.to/title/rjn5n-ase-to-sekkenn/chapter/9052169',
    );

    expect(images).toHaveLength(41);
    expect(images[0].imageUrl).toBe('https://k99.mfcdn3.xyz/mf/page1/h/p.jpg');
    expect(images[40].imageUrl).toBe('https://k99.mfcdn3.xyz/mf/page41/h/p.jpg');
    expect(BrowserWindow).toHaveBeenCalledTimes(1);
  });

  test('fetchChapterPage accepts alphanumeric v2 chapter IDs', async () => {
    const api_urls = [
      'https://q73.mfcdn3.xyz/mf/1/h/p.jpg',
      'https://q73.mfcdn3.xyz/mf/2/h/p.jpg',
    ];
    mock_chapter_browser({
      page_title: 'Weapon Creation - Chapter 105',
      api_urls,
    });

    const images = await fetchChapterPage(
      'https://mangafire.to/title/j2non-the-regressed-genius-players-mythical-rank-weapon-creation/chapter/epe119w',
    );

    expect(images).toHaveLength(2);
    expect(images[0].imageUrl).toBe('https://q73.mfcdn3.xyz/mf/1/h/p.jpg');
  });

  test('chapter images script extracts full page list from React Fiber without minified key names', async () => {
    const all_urls = Array.from({ length: 41 }, (_, i) => `https://o48.mfcdn1.xyz/mf/page_${i + 1}/h/p.jpg`);
    // Simulate minified React Fiber prop keys (e.g. arbitrary `x9` for URL)
    const fiber_pages = all_urls.map((u, idx) => ({ x9: u, w1: 1080, h1: 1500 + idx }));
    const root_el = {
      __reactContainer$xyz: {
        memoizedProps: null,
        child: {
          memoizedProps: { randomProp: fiber_pages },
          child: null,
          sibling: null,
        },
        sibling: null,
      },
    };
    const dom_imgs = all_urls.slice(0, 6).map((src) => ({
      src,
      dataset: {},
      naturalWidth: 1080,
      className: 'reader-page__image',
    }));
    const segments = [
      { getAttribute: (a) => (a === 'aria-label' ? 'Page 1 of 41' : null), click: () => {} },
    ];
    const ctx = {
      document: {
        title: 'Weapon Creation - Chapter 105',
        getElementById: (id) => (id === 'root' ? root_el : null),
        querySelector: (sel) => {
          if (sel === '.reader-progress__segment') return segments[0];
          if (sel === 'img.reader-page__image') return dom_imgs[0];
          return null;
        },
        querySelectorAll: (sel) => {
          if (sel === '.reader-progress__segment') return segments;
          if (sel.includes('img')) return dom_imgs;
          return [];
        },
      },
      performance: { getEntriesByType: () => [] },
      setTimeout,
      clearTimeout,
    };

    const script = buildMangaFireChapterImagesScript('epe119w');
    const res = await vm.runInNewContext(script, ctx);

    expect(res.urls).toEqual(all_urls);
  });

  test('chapter images script does not repeatedly re-fetch binary v2 API URL on poll ticks', async () => {
    const all_urls = Array.from({ length: 10 }, (_, i) => `https://o48.mfcdn1.xyz/mf/p_${i + 1}/h/p.jpg`);
    const fiber_pages = all_urls.map((u) => ({ url: u }));
    const root_el = {
      __reactContainer$test: {
        memoizedProps: null,
        child: null,
        sibling: null,
      },
    };
    let fetch_calls = 0;
    let tick = 0;
    const segments = [
      { getAttribute: (a) => (a === 'aria-label' ? 'Page 1 of 10' : null), click: () => {} },
    ];
    const ctx = {
      document: {
        title: 'Weapon Creation - Chapter 105',
        getElementById: (id) => (id === 'root' ? root_el : null),
        querySelector: (sel) => {
          tick += 1;
          // Hydrate React Fiber on the 3rd poll cycle
          if (tick >= 6) {
            root_el.__reactContainer$test.child = {
              memoizedProps: { pages: fiber_pages },
              child: null,
              sibling: null,
            };
          }
          if (sel === '.reader-progress__segment') return segments[0];
          if (sel === 'img.reader-page__image') return { src: all_urls[0] };
          return null;
        },
        querySelectorAll: (sel) => {
          if (sel === '.reader-progress__segment') return segments;
          if (sel.includes('img')) return [{ src: all_urls[0], dataset: {}, naturalWidth: 1080 }];
          return [];
        },
      },
      fetch: async () => {
        fetch_calls += 1;
        return {
          ok: true,
          json: async () => {
            throw new SyntaxError('Unexpected token D');
          },
        };
      },
      performance: {
        getEntriesByType: () => [
          { name: 'https://mangafire.to/api/v2/chapters/epe119w?vrf=tok' },
        ],
      },
      setTimeout,
      clearTimeout,
    };

    const script = buildMangaFireChapterImagesScript('epe119w');
    const res = await vm.runInNewContext(script, ctx);

    expect(res.urls).toEqual(all_urls);
    expect(fetch_calls).toBe(1);
  });
});
