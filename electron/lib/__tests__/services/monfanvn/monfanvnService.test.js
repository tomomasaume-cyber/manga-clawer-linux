const connectors = require('../../../platform/connectors');
const { getIconPath } = require('../../../platform/connectors/iconPath');
const { getCatalogEntry } = require('../../../platform/connectors/tester/catalog');
const { getImageRefererForUrl } = require('../../../download/connector/connectorReferer');
const monfanvn = require('../../../platform/connectors/monfanvn');
const monfanvnService = require('../../../platform/connectors/services/monfanvnService');

const SAMPLE_CATALOG = [
  {
    id: 'scan-library-fujiko',
    folder: '04_fujiko',
    title: 'Câu chuyện Doraemon – Bóng lưng thầy Fujiko F. Fujio',
    category: 'Hồi ký · Tác giả',
    synopsis: 'Hồi ký truyện tranh về cố họa sĩ Fujiko F. Fujio.',
    cover: 'https://pub-dfc75fe8c9fc451fb46b53169859bb2d.r2.dev/04_fujiko/0001.avif',
    pages: [
      'https://pub-dfc75fe8c9fc451fb46b53169859bb2d.r2.dev/04_fujiko/0001.avif',
      'https://pub-dfc75fe8c9fc451fb46b53169859bb2d.r2.dev/04_fujiko/0002.avif',
      'https://pub-dfc75fe8c9fc451fb46b53169859bb2d.r2.dev/04_fujiko/0003.avif',
      'https://pub-dfc75fe8c9fc451fb46b53169859bb2d.r2.dev/04_fujiko/0004.avif',
      'https://pub-dfc75fe8c9fc451fb46b53169859bb2d.r2.dev/04_fujiko/0005.avif',
    ],
    chapters: [
      { page: 1, title: 'Bìa & Giới thiệu' },
      { page: 3, title: 'Mở đầu câu chuyện' },
    ],
  },
  {
    id: 'scan-library-bi-mat-bach-khoa',
    folder: '06_bi-mat-bach-khoa',
    title: 'Bách khoa toàn thư bí mật Doraemon',
    category: 'Bách khoa · Điều tra',
    synopsis: 'Bách khoa toàn thư Doraemon.',
    cover: 'https://pub-dfc75fe8c9fc451fb46b53169859bb2d.r2.dev/06_bi-mat-bach-khoa/0001.avif',
    pages: [
      'https://pub-dfc75fe8c9fc451fb46b53169859bb2d.r2.dev/06_bi-mat-bach-khoa/0001.avif',
      'https://pub-dfc75fe8c9fc451fb46b53169859bb2d.r2.dev/06_bi-mat-bach-khoa/0002.avif',
      'https://pub-dfc75fe8c9fc451fb46b53169859bb2d.r2.dev/06_bi-mat-bach-khoa/0003.avif',
      'https://pub-dfc75fe8c9fc451fb46b53169859bb2d.r2.dev/06_bi-mat-bach-khoa/0004.avif',
    ],
    chapters: [
      { page: 3, title: 'Giới thiệu nhân vật' },
    ],
  },
  {
    id: 'comic-dorabase-01',
    folder: '17_dorabase-01',
    title: 'Doraemon Bóng Chày (Dorabase) – Tập 01',
    category: 'Doraemon Bóng Chày',
    synopsis: 'Bộ truyện bóng chày Dorabase.',
    cover: 'https://pub-dfc75fe8c9fc451fb46b53169859bb2d.r2.dev/17_dorabase-01/0001.avif',
    pages: [
      'https://pub-dfc75fe8c9fc451fb46b53169859bb2d.r2.dev/17_dorabase-01/0001.avif',
      'https://pub-dfc75fe8c9fc451fb46b53169859bb2d.r2.dev/17_dorabase-01/0002.avif',
    ],
    chapters: [],
  },
];

describe('MonfanVN Registration & Metadata', () => {
  test('is registered in connectors registry with expected metadata and icon', () => {
    const connector = connectors.get('monfanvn');
    expect(connector).toBeDefined();
    expect(connector.id).toBe('monfanvn');
    expect(connector.label).toBe('MonfanVN');
    expect(connector.domain).toBe('https://monfanvn.blogspot.com/');
    expect(connector.supportsApiFetch).toBe(true);
    expect(connector.supportsLatestUpdates).toBe(true);
    expect(connector.supportsLatestUpdatesSearch).toBe(true);
    expect(connector.requiresCookie).toBe(false);
    expect(getIconPath('monfanvn')).toBe('data/site-icons/monfanvn.png');
    expect(getCatalogEntry('monfanvn')).toBeDefined();
    expect(monfanvn.id).toBe('monfanvn');
  });

  test('detects monfanvn.blogspot.com URLs and resolves R2 image referer', () => {
    expect(
      connectors.detectSiteIdFromUrl('https://monfanvn.blogspot.com/p/oc-truyen-dorapocket.html')
    ).toBe('monfanvn');
    expect(
      connectors.detectSiteIdFromUrl('https://monfanvn.blogspot.com/p/oc-truyen-dorapocket.html?book=17_dorabase-01')
    ).toBe('monfanvn');
    expect(
      getImageRefererForUrl('https://pub-dfc75fe8c9fc451fb46b53169859bb2d.r2.dev/04_fujiko/0001.avif')
    ).toBe('https://monfanvn.blogspot.com/');
  });
});

describe('MonfanVN chapter slicing & sanitization', () => {
  test('prepends Bìa & Giới thiệu when first chapter starts after page 1', () => {
    const slices = monfanvnService.buildBookChapterSlices(SAMPLE_CATALOG[1]);
    expect(slices).toHaveLength(2);
    expect(slices[0].title).toBe('Bìa & Giới thiệu');
    expect(slices[0].pages).toHaveLength(2);
    expect(slices[1].title).toBe('Giới thiệu nhân vật');
    expect(slices[1].pages).toHaveLength(2);
  });

  test('creates a single full chapter when chapters array is empty', () => {
    const slices = monfanvnService.buildBookChapterSlices(SAMPLE_CATALOG[2]);
    expect(slices).toHaveLength(1);
    expect(slices[0].title).toBe('Doraemon Bóng Chày (Dorabase) – Tập 01');
    expect(slices[0].pages).toHaveLength(2);
  });

  test('filters out unsafe non-http(s) or private image URLs', () => {
    const slices = monfanvnService.buildBookChapterSlices({
      folder: 'bad',
      title: 'Test',
      pages: [
        'https://pub-dfc75fe8c9fc451fb46b53169859bb2d.r2.dev/good/0001.avif',
        'file:///etc/passwd',
        'http://127.0.0.1/secret.png',
        'javascript:alert(1)',
      ],
      chapters: [],
    });
    expect(slices[0].pages).toEqual([
      'https://pub-dfc75fe8c9fc451fb46b53169859bb2d.r2.dev/good/0001.avif',
    ]);
  });
});

describe('MonfanVN Service load, fetchChapterImages & fetchLatestUpdates', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    monfanvnService.clearCatalogCache();
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  test('reuses cached catalog across chapter fetches and validates malformed ch query param', async () => {
    const fetchMock = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => SAMPLE_CATALOG,
    }));
    global.fetch = fetchMock;

    await monfanvnService.fetchChapterImages(
      'https://monfanvn.blogspot.com/p/oc-truyen-dorapocket.html?book=04_fujiko&ch=1'
    );
    await monfanvnService.fetchChapterImages(
      'https://monfanvn.blogspot.com/p/oc-truyen-dorapocket.html?book=04_fujiko&ch=2'
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await expect(
      monfanvnService.fetchChapterImages(
        'https://monfanvn.blogspot.com/p/oc-truyen-dorapocket.html?book=04_fujiko&ch=0'
      )
    ).rejects.toThrow('không hợp lệ');
    await expect(
      monfanvnService.fetchChapterImages(
        'https://monfanvn.blogspot.com/p/oc-truyen-dorapocket.html?book=04_fujiko&ch=abc'
      )
    ).rejects.toThrow('không hợp lệ');
  });

  test('load() on root DoraPocket URL returns full collection as selectable book chapters', async () => {
    global.fetch = jest.fn(async (url) => {
      if (String(url) === monfanvnService.DEFAULT_CATALOG_URL) {
        return {
          ok: true,
          status: 200,
          json: async () => SAMPLE_CATALOG,
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const res = await monfanvnService.load(
      'https://monfanvn.blogspot.com/p/oc-truyen-dorapocket.html'
    );
    expect(res.ok).toBe(true);
    expect(res.manga.siteId).toBe('monfanvn');
    expect(res.manga.title).toContain('DoraPocket');
    expect(res.chapters).toHaveLength(3);
    expect(res.chapters[0].url).toBe(
      'https://monfanvn.blogspot.com/p/oc-truyen-dorapocket.html?book=04_fujiko'
    );

    const bookImages = await monfanvnService.fetchChapterImages(res.chapters[0].url);
    expect(bookImages).toHaveLength(5);
    expect(bookImages[0]).toEqual({
      imageUrl: 'https://pub-dfc75fe8c9fc451fb46b53169859bb2d.r2.dev/04_fujiko/0001.avif',
      ext: 'avif',
    });
  });

  test('load() on ?book=<folder> returns sliced TOC chapters and fetchChapterImages returns exact slice', async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => SAMPLE_CATALOG,
    }));

    const res = await monfanvnService.load(
      'https://monfanvn.blogspot.com/p/oc-truyen-dorapocket.html?book=04_fujiko'
    );
    expect(res.ok).toBe(true);
    expect(res.manga.title).toBe('Câu chuyện Doraemon – Bóng lưng thầy Fujiko F. Fujio');
    expect(res.chapters).toEqual([
      {
        url: 'https://monfanvn.blogspot.com/p/oc-truyen-dorapocket.html?book=04_fujiko&ch=1',
        title: 'Bìa & Giới thiệu',
      },
      {
        url: 'https://monfanvn.blogspot.com/p/oc-truyen-dorapocket.html?book=04_fujiko&ch=2',
        title: 'Mở đầu câu chuyện',
      },
    ]);

    const ch1 = await monfanvnService.fetchChapterImages(res.chapters[0].url);
    const ch2 = await monfanvnService.fetchChapterImages(res.chapters[1].url);
    expect(ch1.map((x) => x.imageUrl)).toEqual(SAMPLE_CATALOG[0].pages.slice(0, 2));
    expect(ch2.map((x) => x.imageUrl)).toEqual(SAMPLE_CATALOG[0].pages.slice(2, 5));
  });

  test('discovers catalog URL dynamically from page + dp-reader.js if default URL fails', async () => {
    const newCatalogUrl = 'https://cdn.example.r2.dev/v2/catalog.json';
    global.fetch = jest.fn(async (url) => {
      const u = String(url);
      if (u === monfanvnService.DEFAULT_CATALOG_URL) {
        return { ok: false, status: 404 };
      }
      if (u === monfanvnService.DORAPOCKET_PAGE_URL) {
        return {
          ok: true,
          status: 200,
          text: async () => `<script defer src="https://cdn.example.r2.dev/dp-reader.js"></script>`,
        };
      }
      if (u === 'https://cdn.example.r2.dev/dp-reader.js') {
        return {
          ok: true,
          status: 200,
          text: async () => `const R2_CATALOG_URL = '${newCatalogUrl}';`,
        };
      }
      if (u === newCatalogUrl) {
        return {
          ok: true,
          status: 200,
          json: async () => SAMPLE_CATALOG,
        };
      }
      return { ok: false, status: 404 };
    });

    const res = await monfanvnService.load(monfanvnService.DORAPOCKET_PAGE_URL);
    expect(res.ok).toBe(true);
    expect(res.chapters).toHaveLength(3);
  });

  test('fetchLatestUpdates supports pagination, search filtering, and AbortSignal', async () => {
    const bigCatalog = Array.from({ length: 30 }, (_, i) => ({
      ...SAMPLE_CATALOG[2],
      id: `book-${i + 1}`,
      folder: `folder-${i + 1}`,
      title: i === 27 ? 'Doraemon Đặc Biệt Tìm Kiếm' : `Dorabase Tập ${i + 1}`,
    }));
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => bigCatalog,
    }));

    const p2 = await monfanvnService.fetchLatestUpdates({ page: 2 });
    expect(p2.ok).toBe(true);
    expect(p2.totalPages).toBe(2);
    expect(p2.items).toHaveLength(6);

    const search = await monfanvnService.fetchLatestUpdates({
      page: 1,
      latestUpdatesSearch: 'Đặc Biệt',
    });
    expect(search.ok).toBe(true);
    expect(search.totalPages).toBe(1);
    expect(search.items).toHaveLength(1);
    expect(search.items[0].title).toBe('Doraemon Đặc Biệt Tìm Kiếm');

    const ac = new AbortController();
    ac.abort();
    expect(await monfanvnService.fetchLatestUpdates({ signal: ac.signal })).toMatchObject({
      ok: false,
      aborted: true,
    });
  });
});
