const {
  DOMAIN,
  parseComicvnChaptersHtml,
  load,
} = require('../../../platform/connectors/services/comicvnService');

function makeChaptersHtml(start, count) {
  let html = '';
  for (let i = 0; i < count; i += 1) {
    const num = start - i;
    html += `
      <li>
        <a href="/tuyet-dai-song-kieu/chapter-${num}-${String(num).padStart(24, 'a')}.html">
          <span class="titleComic">
            Chapter ${num}
            <div class="vip-chapter"><p class="point_vip">900</p></div>
          </span>
        </a>
      </li>
    `;
  }
  return html;
}

const MANGA_URL = `${DOMAIN}tuyet-dai-song-kieu-6074aac5ba02f0365569f0ae.html`;
const MANGA_ID = '6074aac5ba02f0365569f0ae';
const MANGA_HTML = `
  <html>
    <head><title>Tuyệt Đại Song Kiêu</title></head>
    <body>
      <h1>Tuyệt Đại Song Kiêu</h1>
      <div class="cover"><img data-src="https://cdn5.comicvn19.net/cdn/manga/cover.jpg" /></div>
    </body>
  </html>
`;

function jsonResponse(payload) {
  return {
    ok: true,
    status: 200,
    headers: { getSetCookie: () => [], get: () => null },
    json: async () => payload,
  };
}

function htmlResponse(html) {
  return {
    ok: true,
    status: 200,
    headers: { getSetCookie: () => [], get: () => null },
    text: async () => html,
  };
}

describe('ComicVN parseComicvnChaptersHtml', () => {
  test('parses chapters, strips child tags inside span.titleComic, and resolves relative URLs', () => {
    const html = `
      <ul>
        <li>
          <a href="/tuyet-dai-song-kieu/chapter-10-aaaaaaaaaaaaaaaaaaaaaaaa.html">
            <span class="titleComic">Chapter 10 <div class="vip-chapter"><p>900</p></div></span>
          </a>
        </li>
        <li>
          <a href="https://comicvn19.net/tuyet-dai-song-kieu/chapter-9-bbbbbbbbbbbbbbbbbbbbbbbb.html">
            <span class="titleComic">Chapter 9</span>
          </a>
        </li>
      </ul>
    `;

    expect(parseComicvnChaptersHtml(html)).toEqual([
      {
        url: `${DOMAIN}tuyet-dai-song-kieu/chapter-10-aaaaaaaaaaaaaaaaaaaaaaaa.html`,
        title: 'Chapter 10',
      },
      {
        url: `${DOMAIN}tuyet-dai-song-kieu/chapter-9-bbbbbbbbbbbbbbbbbbbbbbbb.html`,
        title: 'Chapter 9',
      },
    ]);
  });
});

describe('ComicVN multi-page chapter loading', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  test('loads single page without calling /load-chapters-ajax when chaptersHasMore is false', async () => {
    const calls = [];
    global.fetch = jest.fn(async (url) => {
      calls.push(String(url));
      if (String(url).includes('/thong-tin-ca-nhan')) {
        return jsonResponse({
          status: true,
          data: {
            chaptersHtml: makeChaptersHtml(2, 2),
            chaptersTotal: 2,
            chaptersHasMore: false,
          },
        });
      }
      return htmlResponse(MANGA_HTML);
    });

    const result = await load(MANGA_URL);
    expect(result.ok).toBe(true);
    expect(result.chapters).toHaveLength(2);
    expect(result.chapters[0].title).toBe('Chapter 2');
    expect(result.chapters[1].title).toBe('Chapter 1');
    expect(calls.some((u) => u.includes('/load-chapters-ajax'))).toBe(false);
  });

  test('fetches all pages via /load-chapters-ajax when chaptersHasMore is true and deduplicates URLs', async () => {
    global.fetch = jest.fn(async (url) => {
      const u = String(url);
      if (u.includes('/thong-tin-ca-nhan')) {
        return jsonResponse({
          status: true,
          data: {
            chaptersHtml: makeChaptersHtml(120, 50),
            chaptersTotal: 120,
            chaptersHasMore: true,
          },
        });
      }
      if (u.includes(`/load-chapters-ajax?manga_id=${MANGA_ID}&page=2`)) {
        return jsonResponse({
          status: true,
          data: {
            chaptersHtml: makeChaptersHtml(70, 50),
            hasMore: true,
            total: 120,
            page: 2,
          },
        });
      }
      if (u.includes(`/load-chapters-ajax?manga_id=${MANGA_ID}&page=3`)) {
        // Include a duplicate of Chapter 70 to verify URL deduplication
        return jsonResponse({
          status: true,
          data: {
            chaptersHtml: makeChaptersHtml(70, 1) + makeChaptersHtml(20, 20),
            hasMore: false,
            total: 120,
            page: 3,
          },
        });
      }
      return htmlResponse(MANGA_HTML);
    });

    const result = await load(MANGA_URL);
    expect(result.ok).toBe(true);
    expect(result.chapters).toHaveLength(120);
    expect(result.chapters[0].title).toBe('Chapter 120');
    expect(result.chapters[49].title).toBe('Chapter 71');
    expect(result.chapters[50].title).toBe('Chapter 70');
    expect(result.chapters[119].title).toBe('Chapter 1');
  });

  test('falls back to sequential hasMore probing when chaptersTotal is missing', async () => {
    global.fetch = jest.fn(async (url) => {
      const u = String(url);
      if (u.includes('/thong-tin-ca-nhan')) {
        return jsonResponse({
          status: true,
          data: {
            chaptersHtml: makeChaptersHtml(65, 50),
            chaptersHasMore: true,
          },
        });
      }
      if (u.includes('page=2')) {
        return jsonResponse({
          status: true,
          data: {
            chaptersHtml: makeChaptersHtml(15, 15),
            hasMore: false,
            page: 2,
          },
        });
      }
      return htmlResponse(MANGA_HTML);
    });

    const result = await load(MANGA_URL);
    expect(result.ok).toBe(true);
    expect(result.chapters).toHaveLength(65);
    expect(result.chapters[64].title).toBe('Chapter 1');
  });

  test('retries transient failure on a paginated request', async () => {
    let page2Attempts = 0;
    global.fetch = jest.fn(async (url) => {
      const u = String(url);
      if (u.includes('/thong-tin-ca-nhan')) {
        return jsonResponse({
          status: true,
          data: {
            chaptersHtml: makeChaptersHtml(60, 50),
            chaptersTotal: 60,
            chaptersHasMore: true,
          },
        });
      }
      if (u.includes('page=2')) {
        page2Attempts += 1;
        if (page2Attempts === 1) {
          throw new Error('temporary network error');
        }
        return jsonResponse({
          status: true,
          data: {
            chaptersHtml: makeChaptersHtml(10, 10),
            hasMore: false,
            total: 60,
            page: 2,
          },
        });
      }
      return htmlResponse(MANGA_HTML);
    });

    const result = await load(MANGA_URL);
    expect(result.ok).toBe(true);
    expect(page2Attempts).toBe(2);
    expect(result.chapters).toHaveLength(60);
  });

  test('probes page 2 when chaptersTotal undercounts page 1 size but chaptersHasMore is true', async () => {
    global.fetch = jest.fn(async (url) => {
      const u = String(url);
      if (u.includes('/thong-tin-ca-nhan')) {
        return jsonResponse({
          status: true,
          data: {
            chaptersHtml: makeChaptersHtml(55, 50),
            chaptersTotal: 50,
            chaptersHasMore: true,
          },
        });
      }
      if (u.includes('page=2')) {
        return jsonResponse({
          status: true,
          data: {
            chaptersHtml: makeChaptersHtml(5, 5),
            hasMore: false,
            total: 55,
            page: 2,
          },
        });
      }
      return htmlResponse(MANGA_HTML);
    });

    const result = await load(MANGA_URL);
    expect(result.ok).toBe(true);
    expect(result.chapters).toHaveLength(55);
    expect(result.chapters[54].title).toBe('Chapter 1');
  });

  test('respects AbortSignal cancellation', async () => {
    const controller = new AbortController();
    global.fetch = jest.fn(async (url) => {
      const u = String(url);
      if (u.includes('/thong-tin-ca-nhan')) {
        controller.abort();
        return jsonResponse({
          status: true,
          data: {
            chaptersHtml: makeChaptersHtml(100, 50),
            chaptersTotal: 100,
            chaptersHasMore: true,
          },
        });
      }
      if (u.includes('page=2')) {
        throw new Error('should not fetch page 2 when aborted');
      }
      return htmlResponse(MANGA_HTML);
    });

    const result = await load(MANGA_URL, { signal: controller.signal });
    expect(result.ok).toBe(false);
    expect(result.aborted).toBe(true);
  });
});
