const connectors = require('../../platform/connectors');
const { getIconPath } = require('../../platform/connectors/iconPath');
const { getCatalogEntry } = require('../../platform/connectors/tester/catalog');
const { getImageRefererForUrl } = require('../../download/connector/connectorReferer');

const EXPECTED_SITES = [
  { id: 'weebcentral', label: 'Weeb Central', domain: 'https://weebcentral.com/', search: true },
  { id: 'mangakatana', label: 'MangaKatana', domain: 'https://mangakatana.com/', search: true },
  { id: 'mgeko', label: 'MangaGeko', domain: 'https://www.mgeko.cc/', search: true },
  { id: 'hivetoons', label: 'HiveToons', domain: 'https://hivetoons.org/', search: true },
  { id: 'vortexscans', label: 'Vortex Scans', domain: 'https://vortexscans.org/', search: true },
  { id: 'demonicscans', label: 'Demonic Scans', domain: 'https://demonicscans.org/', search: false },
  { id: 'dynastyscans', label: 'Dynasty Reader', domain: 'https://dynasty-scans.com/', search: true },
  { id: 'tonarinoyj', label: 'Tonari no Young Jump', domain: 'https://tonarinoyj.jp/', search: false },
  { id: 'shonenjumpplus', label: 'Shonen Jump+', domain: 'https://shonenjumpplus.com/', search: false },
];

describe('New Connectors Batch Registration', () => {
  test.each(EXPECTED_SITES)(
    '$id is registered with icon, catalog entry, and URL detection',
    ({ id, label, domain, search }) => {
      const c = connectors.get(id);
      expect(c).toBeDefined();
      expect(c.id).toBe(id);
      expect(c.label).toBe(label);
      expect(c.domain).toBe(domain);
      expect(c.supportsLatestUpdates).toBe(true);
      expect(Boolean(c.supportsLatestUpdatesSearch)).toBe(search);
      expect(getIconPath(id)).toBe(`data/site-icons/${id}.png`);
      expect(getCatalogEntry(id)).toBeDefined();
      expect(connectors.detectSiteIdFromUrl(domain)).toBe(id);
    }
  );

  test('resolves image referers for new CDN hosts', () => {
    expect(getImageRefererForUrl('https://scans.lastation.us/manga/x/001.png')).toBeTruthy();
    expect(getImageRefererForUrl('https://i1.mangakatana.com/token/abc/0.jpg')).toBe(
      'https://mangakatana.com/'
    );
    expect(getImageRefererForUrl('https://storage.hivetoon.com/public/upload/01.webp')).toBe(
      'https://hivetoons.org/'
    );
    expect(getImageRefererForUrl('https://storage.vortexscans.org/upload/01.webp')).toBe(
      'https://vortexscans.org/'
    );
    expect(getImageRefererForUrl('https://dynasty-scans.com/system/releases/00.webp')).toBe(
      'https://dynasty-scans.com/'
    );
    expect(getImageRefererForUrl('https://cdn-ak-img.shonenjumpplus.com/public/page.jpg')).toBe(
      'https://shonenjumpplus.com/'
    );
  });
});

describe('Iken shared engine (HiveToons & Vortex Scans)', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  test('hivetoons & vortexscans query /api/query and extract reader images', async () => {
    const hivetoonsService = require('../../platform/connectors/services/hivetoonsService');
    const vortexscansService = require('../../platform/connectors/services/vortexscansService');

    global.fetch = jest.fn(async (url) => {
      const u = String(url);
      if (u.includes('/api/query')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            totalCount: 30,
            posts: [
              {
                slug: 'solo-hero',
                postTitle: 'Solo Hero',
                featuredImage: 'https://storage.vortexscans.org/cover.webp',
                chapters: [{ number: 12 }],
              },
            ],
          }),
        };
      }
      if (u.endsWith('/series/solo-hero')) {
        return {
          ok: true,
          status: 200,
          text: async () => `
            <html>
              <head><meta property="og:image" content="https://storage.hivetoon.com/cover.webp"></head>
              <body>
                <h1>Solo Hero</h1>
            <a href="/series/solo-hero/chapter-2">Chapter 2</a>
            <a href="/series/solo-hero/chapter-1">Start Reading Chapter 1</a>
              </body>
            </html>
          `,
        };
      }
      if (u.endsWith('/chapter-1')) {
        return {
          ok: true,
          status: 200,
          text: async () => `
            <header><img class="h-10 w-10" src="https://storage.hivetoon.com/nav-thumb.webp"></header>
            <div class="comic-images-wrapper">
              <div class="image-container"><img src="https://storage.hivetoon.com/series/p1.webp"></div>
              <div class="image-container"><img src="https://storage.hivetoon.com/series/p2.webp"></div>
            </div>
          `,
        };
      }
      return { ok: false, status: 404, text: async () => '' };
    });

    const lu = await hivetoonsService.fetchLatestUpdates({ page: 1, latestUpdatesSearch: 'solo' });
    expect(lu.ok).toBe(true);
    expect(lu.totalPages).toBe(2);
    expect(lu.items[0].mangaUrl).toBe('https://hivetoons.org/series/solo-hero');

    const loaded = await vortexscansService.load('https://vortexscans.org/series/solo-hero');
    expect(loaded.ok).toBe(true);
    expect(loaded.chapters.map((c) => c.title)).toEqual(['Chapter 1', 'Chapter 2']);

    const imgs = await hivetoonsService.fetchChapterImages(
      'https://hivetoons.org/series/solo-hero/chapter-1'
    );
    expect(imgs.map((x) => x.imageUrl)).toEqual([
      'https://storage.hivetoon.com/series/p1.webp',
      'https://storage.hivetoon.com/series/p2.webp',
    ]);
  });

  test('extracts all hydrated $R[...] chapters hidden behind Show All and filters by primary mangaPostId', async () => {
    const hivetoonsService = require('../../platform/connectors/services/hivetoonsService');
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => `
        <html>
          <head><meta property="og:image" content="https://storage.hivetoon.com/cover.webp"></head>
          <body>
            <h1>Lookism</h1>
            <a href="/series/lookism/chapter-636">Chapter 636</a>
            <script>
              $R[0]={id:9000,slug:"prologue",number:0,title:"Prologue",mangaPostId:15};
              $R[1]={id:9001,slug:"chapter-636",number:636,title:"Gapryong Kim [27]",mangaPostId:15};
              $R[2]={id:9002,slug:"chapter-100-5",number:100.5,title:"Bonus \\"Special\\"",mangaPostId:15};
              $R[3]={id:9003,slug:"chapter-1",number:1,title:"Ep. 1",mangaPostId:15};
              $R[4]={id:9004,slug:"chapter-2",number:2,title:null,mangaPostId:15};
              $R[5]={id:9999,slug:"chapter-999",number:999,title:"Other Manga",mangaPostId:888};
            </script>
          </body>
        </html>
      `,
    }));

    const loaded = await hivetoonsService.load('https://hivetoons.org/series/lookism');
    expect(loaded.ok).toBe(true);
    expect(loaded.chapters).toEqual([
      { url: 'https://hivetoons.org/series/lookism/prologue', title: 'Chapter 0: Prologue' },
      { url: 'https://hivetoons.org/series/lookism/chapter-1', title: 'Chapter 1' },
      { url: 'https://hivetoons.org/series/lookism/chapter-2', title: 'Chapter 2' },
      { url: 'https://hivetoons.org/series/lookism/chapter-100-5', title: 'Chapter 100.5: Bonus "Special"' },
      { url: 'https://hivetoons.org/series/lookism/chapter-636', title: 'Chapter 636: Gapryong Kim [27]' },
    ]);
  });
});

describe('GigaViewer shared engine (TonariNoYJ & ShonenJumpPlus)', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  test('tonarinoyj & shonenjumpplus parse episode-json, paginate episodes, and parse home cards', async () => {
    const tonariService = require('../../platform/connectors/services/tonarinoyjService');
    const sjplusService = require('../../platform/connectors/services/shonenjumpplusService');

    const epJson = JSON.stringify({
      readableProduct: {
        id: '1001',
        title: '第1話',
        series: {
          id: '999',
          title: 'Sample Jump Manga',
          thumbnailUri: 'https://cdn-ak-img.shonenjumpplus.com/cover.jpg',
        },
        pageStructure: {
          pages: [
            { type: 'main', src: 'https://cdn-ak-img.shonenjumpplus.com/p1.jpg' },
            { type: 'other', src: 'https://cdn-ak-img.shonenjumpplus.com/ad.jpg' },
          ],
        },
      },
    });

    global.fetch = jest.fn(async (url) => {
      const u = String(url);
      if (u.includes('/api/viewer/pagination_readable_products')) {
        return {
          ok: true,
          status: 200,
          json: async () => [
            {
              viewer_uri: 'https://tonarinoyj.jp/episode/1001',
              title: '第1話',
              status: { label: 'is_free' },
            },
          ],
        };
      }
      if (u.includes('/episode/')) {
        return {
          ok: true,
          status: 200,
          text: async () => `<script id="episode-json" data-value='${epJson}'></script>`,
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => `
          <a href="https://shonenjumpplus.com/episode/1001">
            <img src="https://cdn-ak-img.shonenjumpplus.com/thumb.jpg" alt="Sample Jump Manga" />
            <span>Sample Jump Manga</span>
          </a>
        `,
      };
    });

    const loaded = await tonariService.load('https://tonarinoyj.jp/episode/1001');
    expect(loaded.ok).toBe(true);
    expect(loaded.manga.title).toBe('Sample Jump Manga');
    expect(loaded.chapters).toHaveLength(1);

    const imgs = await tonariService.fetchChapterImages('https://tonarinoyj.jp/episode/1001');
    expect(imgs).toEqual([
      {
        imageUrl: 'https://cdn-ak-img.shonenjumpplus.com/p1.jpg',
        ext: 'jpg',
        needsDescrambling: true,
      },
    ]);

    const lu = await sjplusService.fetchLatestUpdates({ page: 1 });
    expect(lu.ok).toBe(true);
    expect(lu.items[0].mangaUrl).toBe('https://shonenjumpplus.com/episode/1001');
  });
});

describe('Standalone EN Connectors (WeebCentral, MangaKatana, MangaGeko, DemonicScans, DynastyScans)', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  test('WeebCentral parses series, reversed full-chapter-list, and HX images', async () => {
    const wc = require('../../platform/connectors/services/weebcentralService');
    global.fetch = jest.fn(async (url) => {
      const u = String(url);
      if (u.includes('/full-chapter-list')) {
        return {
          ok: true,
          status: 200,
          text: async () => `
            <a href="/chapters/AAA2"><span>Chapter 2</span><span>Last Read 2026</span></a>
            <a href="/chapters/AAA1"><span>Chapter 1</span></a>
          `,
        };
      }
      if (u.includes('/chapters/AAA1/images')) {
        return {
          ok: true,
          status: 200,
          text: async () => `<img src="https://scans.lastation.us/manga/foo/01.png">`,
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => `<h1>Birdy Evolution</h1><meta property="og:image" content="https://temp.compsci88.com/cover.jpg">`,
      };
    });

    const loaded = await wc.load('https://weebcentral.com/series/01ABC/Birdy-Evolution');
    expect(loaded.ok).toBe(true);
    expect(loaded.chapters.map((c) => c.title)).toEqual(['Chapter 1', 'Chapter 2']);
    const imgs = await wc.fetchChapterImages('https://weebcentral.com/chapters/AAA1');
    expect(imgs[0].imageUrl).toBe('https://scans.lastation.us/manga/foo/01.png');
  });

  test('MangaKatana parses chapters descending -> ascending and thzq image array', async () => {
    const mk = require('../../platform/connectors/services/mangakatanaService');
    global.fetch = jest.fn(async (url) => {
      const u = String(url);
      if (u.endsWith('/c1')) {
        return {
          ok: true,
          status: 200,
          text: async () => `<script>var thzq=['https://i1.mangakatana.com/token/a/0.jpg','https://i1.mangakatana.com/token/a/1.jpg'];</script>`,
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => `
          <h1 class="heading">Crazy Demon</h1>
          <div class="cover"><img src="https://mangakatana.com/imgs/cover.jpg"></div>
          <div class="chapters"><a href="/manga/crazy.1/c2">Chapter 2</a><a href="/manga/crazy.1/c1">Chapter 1</a></div>
        `,
      };
    });

    const loaded = await mk.load('https://mangakatana.com/manga/crazy.1');
    expect(loaded.ok).toBe(true);
    expect(loaded.chapters.map((c) => c.title)).toEqual(['Chapter 1', 'Chapter 2']);
    const imgs = await mk.fetchChapterImages('https://mangakatana.com/manga/crazy.1/c1');
    expect(imgs).toHaveLength(2);
  });

  test('MangaGeko, DemonicScans, and DynastyScans parse chapters and images cleanly', async () => {
    const mg = require('../../platform/connectors/services/mgekoService');
    const ds = require('../../platform/connectors/services/demonicscansService');
    const dy = require('../../platform/connectors/services/dynastyscansService');

    global.fetch = jest.fn(async (url) => {
      const u = String(url);
      if (u.includes('mgeko.cc') && u.includes('/all-chapters/')) {
        return {
          ok: true,
          status: 200,
          text: async () => `<ul class="chapter-list"><li><a href="/reader/en/x-2/"><strong class="chapter-title">2</strong></a></li><li><a href="/reader/en/x-1/"><strong class="chapter-title">1</strong></a></li></ul>`,
        };
      }
      if (u.includes('mgeko.cc') && u.includes('/reader/')) {
        return {
          ok: true,
          status: 200,
          text: async () => `<img class="mgr-page" src="https://imgsrv5.com/sv2/p1.jpg">`,
        };
      }
      if (u.includes('mgeko.cc')) {
        return {
          ok: true,
          status: 200,
          text: async () => `<h1>Space Marine</h1><div class="cover"><img data-src="https://imgsrv5.com/cover.jpg"></div>`,
        };
      }
      if (u.includes('demonicscans.org') && u.includes('chaptered.php')) {
        return {
          ok: true,
          status: 200,
          text: async () => `<img class="imgholder" src="/img/free_ads.jpg"><img class="imgholder" src="https://mangafirst.org/1/1.webp">`,
        };
      }
      if (u.includes('demonicscans.org')) {
        return {
          ok: true,
          status: 200,
          text: async () => `<h1>Damn Reincarnation</h1><div id="manga-info-left"><img src="https://readermc.org/cover.webp"></div><a href="/chaptered.php?manga=1&chapter=2">Chapter 2 2026-11-28</a><a href="/chaptered.php?manga=1&chapter=1">Chapter 1 2026-11-27</a>`,
        };
      }
      if (u.includes('dynasty-scans.com/chapters/')) {
        return {
          ok: true,
          status: 200,
          text: async () => `<script>var pages = [{"image":"/system/releases/00.webp"}];</script>`,
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => `<h2 class="tag-title"><b>Cat Town</b></h2><img class="thumbnail" src="/cover.jpg"><dl class="chapter-list"><dd><a class="name" href="/chapters/cat_1">Ch 1</a></dd></dl>`,
      };
    });

    const mgLoad = await mg.load('https://www.mgeko.cc/manga/x/');
    expect(mgLoad.chapters.map((c) => c.title)).toEqual(['Chapter 1', 'Chapter 2']);
    expect((await mg.fetchChapterImages(mgLoad.chapters[0].url))[0].imageUrl).toBe('https://imgsrv5.com/sv2/p1.jpg');

    const dsLoad = await ds.load('https://demonicscans.org/manga/Damn-Reincarnation');
    expect(dsLoad.chapters).toHaveLength(2);
    expect(dsLoad.chapters[0].title).toBe('Chapter 1');
    expect((await ds.fetchChapterImages(dsLoad.chapters[0].url)).map((x) => x.imageUrl)).toEqual([
      'https://mangafirst.org/1/1.webp',
    ]);

    const dyLoad = await dy.load('https://dynasty-scans.com/series/cat_town');
    expect(dyLoad.chapters).toHaveLength(1);
    expect((await dy.fetchChapterImages(dyLoad.chapters[0].url))[0].imageUrl).toBe(
      'https://dynasty-scans.com/system/releases/00.webp'
    );
  });
});
