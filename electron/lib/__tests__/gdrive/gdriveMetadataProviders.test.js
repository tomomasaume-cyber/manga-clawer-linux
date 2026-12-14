const archiver = require('archiver');
const {
  DEFAULT_SHEET_URL,
  parseGoogleSheetUrl,
  parseCsv,
  cleanTitleForMatch,
  titleSimilarity,
  normalizeStatus,
  parseRating,
  parseGenres,
  sanitizeMetadataEntry,
  mergeMetadataSources,
  parseSheetRows,
  matchSheetRow,
  fetchGoogleSheetCsv,
  fetchGoogleSheetRows,
  parseTitleBlock,
  coverUrlFromCell,
  httpUrlFromCell,
  searchMangaDex,
  searchAniList,
} = require('../../gdrive/gdriveMetadataProviders');
const { parseXlsxBuffer } = require('../../gdrive/gdriveXlsxReader');

test('parseGoogleSheetUrl extracts spreadsheetId and optional gid', () => {
  expect(parseGoogleSheetUrl(DEFAULT_SHEET_URL)).toEqual({
    spreadsheetId: '1tD42IQu_DUp2BMWJ6-S-uHIVBpFSbmM4xS0cV2sJ0SM',
    gid: '1195986209',
  });
  expect(parseGoogleSheetUrl('https://docs.google.com/spreadsheets/d/1abcDEF_1234567890/edit')).toEqual({
    spreadsheetId: '1abcDEF_1234567890',
    gid: null,
  });
  expect(parseGoogleSheetUrl('1abcDEF_1234567890')).toEqual({
    spreadsheetId: '1abcDEF_1234567890',
    gid: null,
  });
  expect(parseGoogleSheetUrl('not a url')).toBeNull();
});

test('parseCsv handles BOM, escaped quotes, embedded newlines and CRLF', () => {
  const csv = '\uFEFF"Tên truyện","Tác giả","Mô tả"\r\n"Doraemon, Vol 1","Fujiko ""F"" Fujio","Line 1\nLine 2"\r\n';
  expect(parseCsv(csv)).toEqual([
    ['Tên truyện', 'Tác giả', 'Mô tả'],
    ['Doraemon, Vol 1', 'Fujiko "F" Fujio', 'Line 1\nLine 2'],
  ]);
});

test('cleanTitleForMatch strips format tags, volume ranges, index prefixes and diacritics', () => {
  expect(cleanTitleForMatch('01. [CBZ] Thám Tử Lừng Danh Conan (Full) Vol. 1-100')).toBe('tham tu lung danh conan');
  expect(cleanTitleForMatch('Dragon Ball [PDF] (VN)')).toBe('dragon ball');
  expect(cleanTitleForMatch('Full')).toBe('full');
  expect(titleSimilarity('Doraemon (CBZ)', 'Doraemon')).toBe(1);
  expect(titleSimilarity('Shingeki no Kyojin', 'Shingeki no Kyojjin')).toBeGreaterThan(0.8);
});

test('normalizeStatus, parseRating, parseGenres normalize varied formats', () => {
  expect(normalizeStatus('Hoàn thành')).toBe('completed');
  expect(normalizeStatus('Đang tiến hành')).toBe('ongoing');
  expect(normalizeStatus('Tạm ngưng')).toBe('hiatus');
  expect(normalizeStatus('Drop')).toBe('cancelled');
  expect(normalizeStatus('unknown xyz')).toBe('');

  expect(parseRating('8,7')).toBe(8.7);
  expect(parseRating('8.5/10')).toBe(8.5);
  expect(parseRating('4.5/5')).toBe(9);
  expect(parseRating('87%')).toBe(8.7);
  expect(parseRating('86')).toBe(8.6);
  expect(parseRating('')).toBeNull();

  expect(parseGenres('Action, Comedy; Action | Slice of Life')).toEqual(['Action', 'Comedy', 'Slice of Life']);
  expect(parseRating('-5')).toBeNull();
  expect(cleanTitleForMatch('Naruto [CBZ Full]')).toBe('naruto');
});

test('parseSheetRows resolves longest header alias first so extended alt-title headers do not collide', () => {
  const csv = [
    'Tên truyện,Tên truyện khác (EN),Tác giả',
    'Thám Tử Conan,"Case Closed, Detective Conan",Gosho Aoyama',
  ].join('\n');
  const rows = parseSheetRows(csv);
  expect(rows[0]).toMatchObject({
    title: 'Thám Tử Conan',
    altTitles: ['Case Closed', 'Detective Conan'],
    author: 'Gosho Aoyama',
  });
});

test('sanitizeMetadataEntry rejects javascript: and data: URLs and strips HTML', () => {
  const clean = sanitizeMetadataEntry({
    title: 'Test',
    description: '<p>Hello<br/><b>World</b></p>',
    coverUrl: 'javascript:alert(1)',
    externalUrl: 'https://mangadex.org/title/123',
    source: 'bad-source',
    rating: '9.1',
  }, { now: () => 500 });
  expect(clean).toEqual({
    title: 'Test',
    altTitles: [],
    author: '',
    rating: 9.1,
    status: '',
    year: null,
    volumeCount: '',
    genres: [],
    description: 'Hello\nWorld',
    coverUrl: '',
    externalUrl: 'https://mangadex.org/title/123',
    source: 'manual',
    manual: false,
    updatedAt: 500,
  });
});

test('parseSheetRows auto-detects Vietnamese & English columns and extracts folderIds', () => {
  const csv = [
    'Metadata Sheet Export',
    'Tên truyện,Tên khác,Tác giả,Điểm,Trạng thái,Thể loại,Năm,Link Drive,Mô tả',
    'One Piece,"Vua Hải Tặc, OP",Eiichiro Oda,9.2,Đang ra,"Action, Adventure",1997,https://drive.google.com/drive/folders/FOLDER_OP_123456,Câu chuyện hải tặc',
    'Naruto,,Masashi Kishimoto,8.4,Hoàn thành,Shonen,1999,,Ninja làng Lá',
  ].join('\n');
  const rows = parseSheetRows(csv);
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({
    title: 'One Piece',
    altTitles: ['Vua Hải Tặc', 'OP'],
    author: 'Eiichiro Oda',
    rating: 9.2,
    status: 'ongoing',
    genres: ['Action', 'Adventure'],
    year: 1997,
    folderIds: ['FOLDER_OP_123456'],
  });
  expect(rows[1].status).toBe('completed');

  const byFolder = matchSheetRow({ id: 'FOLDER_OP_123456', folderId: 'FOLDER_OP_123456', title: 'Random Folder Name' }, rows);
  expect(byFolder).toMatchObject({ title: 'One Piece', author: 'Eiichiro Oda', source: 'sheet', manual: false });

  const byAlt = matchSheetRow({ id: 'OTHER', folderId: 'OTHER', title: 'Vua Hai Tac (CBZ)' }, rows);
  expect(byAlt).toMatchObject({ title: 'One Piece', source: 'sheet' });

  const byTitle = matchSheetRow({ id: 'OTHER2', folderId: 'OTHER2', title: 'Naruto [Full]' }, rows);
  expect(byTitle).toMatchObject({ author: 'Masashi Kishimoto', rating: 8.4, source: 'sheet' });

  expect(matchSheetRow({ id: 'X', folderId: 'X', title: 'Unrelated Comic Name' }, rows)).toBeNull();
});

test('fetchGoogleSheetCsv uses OAuth token first, falls back to Drive API export, and detects login HTML', async () => {
  const calls = [];
  const auth = {
    status: () => ({ connected: true }),
    getValidToken: async () => 'tok-123',
  };
  const csv = await fetchGoogleSheetCsv({
    sheetUrl: DEFAULT_SHEET_URL,
    auth,
    fetchImpl: async (url, opts) => {
      calls.push({ url, headers: opts.headers });
      if (url.includes('docs.google.com/spreadsheets')) {
        return { ok: true, status: 200, headers: { get: () => 'text/html' }, text: async () => '<!doctype html><html>Login</html>' };
      }
      return { ok: true, status: 200, headers: { get: () => 'text/csv' }, text: async () => 'Title,Author\nNaruto,Kishimoto' };
    },
  });
  expect(csv).toContain('Naruto,Kishimoto');
  expect(calls).toHaveLength(2);
  expect(calls[0].headers.Authorization).toBe('Bearer tok-123');
  expect(calls[1].url).toContain('www.googleapis.com/drive/v3/files/1tD42IQu_DUp2BMWJ6-S-uHIVBpFSbmM4xS0cV2sJ0SM/export');

  await expect(fetchGoogleSheetCsv({
    sheetUrl: DEFAULT_SHEET_URL,
    auth: { status: () => ({ connected: false }) },
    fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => 'text/html' }, text: async () => '<html>Sign in</html>' }),
  })).rejects.toMatchObject({ code: 'SHEET_AUTH_REQUIRED' });
});

test('searchMangaDex sends Accept-only headers, fetches statistics rating, and ignores weak matches', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, headers: opts.headers });
    if (url.includes('/manga?')) {
      return {
        ok: true,
        json: async () => ({
          data: [
            {
              id: 'md-1',
              attributes: {
                title: { en: 'Berserk' },
                altTitles: [{ vi: 'Kiếm Sĩ Đen' }],
                description: { en: 'Dark fantasy manga.' },
                status: 'ongoing',
                year: 1989,
                tags: [{ attributes: { name: { en: 'Action' } } }],
              },
              relationships: [
                { type: 'author', attributes: { name: 'Kentaro Miura' } },
                { type: 'artist', attributes: { name: 'Kentaro Miura' } },
                { type: 'cover_art', attributes: { fileName: 'cover.jpg' } },
              ],
            },
          ],
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        statistics: { 'md-1': { rating: { bayesian: 9.46, average: 9.5 } } },
      }),
    };
  };

  const hit = await searchMangaDex('Berserk [CBZ]', { fetchImpl });
  expect(calls[0].headers).toEqual({ Accept: 'application/json' });
  expect(hit).toMatchObject({
    title: 'Berserk',
    author: 'Kentaro Miura',
    rating: 9.5,
    status: 'ongoing',
    year: 1989,
    genres: ['Action'],
    coverUrl: 'https://uploads.mangadex.org/covers/md-1/cover.jpg.256.jpg',
    externalUrl: 'https://mangadex.org/title/md-1',
    source: 'mangadex',
    manual: false,
  });

  const miss = await searchMangaDex('Completely Different Title', { fetchImpl });
  expect(miss).toBeNull();
});

test('searchAniList maps GraphQL manga payload and scales averageScore to 0-10', async () => {
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({
      data: {
        Page: {
          media: [
            {
              id: 30002,
              siteUrl: 'https://anilist.co/manga/30002',
              title: { romaji: 'Berserk', english: 'Berserk', native: 'ベルセルク' },
              synonyms: [],
              description: '<p>Guts seeks revenge.</p>',
              genres: ['Action', 'Drama'],
              averageScore: 93,
              status: 'RELEASING',
              startDate: { year: 1989 },
              coverImage: { large: 'https://s4.anilist.co/file/anilistcdn/media/manga/cover/medium/b30002.jpg' },
              staff: { edges: [{ role: 'Story & Art', node: { name: { full: 'Kentarou Miura' } } }] },
            },
          ],
        },
      },
    }),
  });

  const hit = await searchAniList('Berserk', { fetchImpl });
  expect(hit).toMatchObject({
    title: 'Berserk',
    author: 'Kentarou Miura',
    rating: 9.3,
    status: 'ongoing',
    year: 1989,
    genres: ['Action', 'Drama'],
    description: 'Guts seeks revenge.',
    source: 'anilist',
    manual: false,
  });
});

function buildZipBuffer(entries) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const archive = archiver('zip');
    archive.on('data', (c) => chunks.push(c));
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    archive.on('error', reject);
    for (const [name, data] of entries) archive.append(data, { name });
    archive.finalize();
  });
}

test('parseTitleBlock, coverUrlFromCell, httpUrlFromCell handle crawler-vercel-management cell formats', () => {
  expect(parseTitleBlock('Dũng Sĩ HESMAN\nTruyện tranh khoa học viễn tưởng\n160 tập')).toEqual({
    title: 'Dũng Sĩ HESMAN',
    description: 'Truyện tranh khoa học viễn tưởng\n160 tập',
  });
  expect(coverUrlFromCell('=IMAGE("https://drive.google.com/file/d/COVER_ID_12345/view")')).toBe(
    'https://drive.google.com/thumbnail?id=COVER_ID_12345&sz=w800',
  );
  expect(httpUrlFromCell('=HYPERLINK("https://drive.google.com/drive/folders/FOLDER_HESMAN_01","tải")')).toBe(
    'https://drive.google.com/drive/folders/FOLDER_HESMAN_01',
  );
});

test('parseSheetRows handles "Tên / Nội dung" header, multi-line title/desc, formulas, and NFD title matching', () => {
  const csv = [
    'STT,Ảnh bìa,Tên / Nội dung,Ghi chú,Số tập,Link tải,Trạng thái,Nguồn,Rate,Tác giả,Thể loại,Cập nhật',
    '1,"=IMAGE(""https://drive.google.com/file/d/COVER_HESMAN_123/view"")","Dũng Sĩ HESMAN\nPhiêu lưu robot bảo vệ Trái Đất",,160,"=HYPERLINK(""https://drive.google.com/drive/folders/FOLDER_HESMAN_01"",""tải"")",Full,Drive,9.5,Nguyễn Hùng Lân,"Sci-Fi, Action",2026-05-01',
  ].join('\n');
  const rows = parseSheetRows(csv);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    title: 'Dũng Sĩ HESMAN',
    description: 'Phiêu lưu robot bảo vệ Trái Đất',
    coverUrl: 'https://drive.google.com/thumbnail?id=COVER_HESMAN_123&sz=w800',
    externalUrl: 'https://drive.google.com/drive/folders/FOLDER_HESMAN_01',
    folderIds: ['FOLDER_HESMAN_01'],
    rating: 9.5,
    status: 'completed',
    volumeCount: '160',
    author: 'Nguyễn Hùng Lân',
    genres: ['Sci-Fi', 'Action'],
  });
  // Match using NFD decomposed Vietnamese ("Dũng Sĩ HESMAN")
  const matched = matchSheetRow({ id: 'OTHER', folderId: 'OTHER', title: 'Du\u0303ng Si\u0303 HESMAN' }, rows);
  expect(matched).toMatchObject({
    title: 'Dũng Sĩ HESMAN',
    author: 'Nguyễn Hùng Lân',
    volumeCount: '160',
    rating: 9.5,
    source: 'sheet',
  });
});

test('parseSheetRows falls back to positional A2:M layout when headers are unrecognized', () => {
  const csv = [
    'Col1,Col2,Col3,Col4,Col5,Col6,Col7,Col8,Col9,Col10,Col11,Col12',
    '1,https://drive.google.com/file/d/COV_POS_999999/view,"Dũng Sĩ HESMAN\nMô tả ngắn",x,160,https://drive.google.com/drive/folders/FOLDER_POS_999,Đang ra,Drive,8.8,Hùng Lân,"Mecha, Action",2026-05-02',
  ].join('\n');
  const rows = parseSheetRows(csv);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    title: 'Dũng Sĩ HESMAN',
    description: 'Mô tả ngắn',
    coverUrl: 'https://drive.google.com/thumbnail?id=COV_POS_999999&sz=w800',
    folderIds: ['FOLDER_POS_999'],
    volumeCount: '160',
    rating: 8.8,
    author: 'Hùng Lân',
    genres: ['Mecha', 'Action'],
  });
});

test('parseXlsxBuffer & fetchGoogleSheetRows extract correct gid=1195986209 worksheet with formulas and hyperlinks', async () => {
  const workbookXml = `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Hướng dẫn" sheetId="1" r:id="rId1"/>
    <sheet name="Danh sách truyện" sheetId="1195986209" r:id="rId2"/>
  </sheets>
</workbook>`;
  const wbRels = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>`;
  const sharedStrings = `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <si><t>Chào mừng</t></si>
  <si><r><t>Dũng Sĩ HESMAN</t></r><r><t>
Siêu anh hùng Việt</t></r></si>
  <si><t>Full</t></si>
  <si><t>Hùng Lân</t></si>
  <si><t>Sci-Fi, Mecha</t></si>
  <si><t>tải</t></si>
</sst>`;
  const sheet1Xml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData>
</worksheet>`;
  const sheet2Xml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheetData>
    <row r="2">
      <c r="A2"><v>1</v></c>
      <c r="B2"><f>IMAGE("https://drive.google.com/file/d/XLSX_COV_12345/view")</f><v></v></c>
      <c r="C2" t="s"><v>1</v></c>
      <c r="E2"><v>160</v></c>
      <c r="F2" t="s"><v>5</v></c>
      <c r="G2" t="s"><v>2</v></c>
      <c r="I2"><v>9.4</v></c>
      <c r="J2" t="s"><v>3</v></c>
      <c r="K2" t="s"><v>4</v></c>
    </row>
  </sheetData>
  <hyperlinks>
    <hyperlink ref="F2" r:id="rLink1"/>
  </hyperlinks>
</worksheet>`;
  const sheet2Rels = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rLink1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://drive.google.com/drive/folders/FOLDER_XLSX_HESMAN" TargetMode="External"/>
</Relationships>`;

  const xlsxBuf = await buildZipBuffer([
    ['xl/workbook.xml', workbookXml],
    ['xl/_rels/workbook.xml.rels', wbRels],
    ['xl/sharedStrings.xml', sharedStrings],
    ['xl/worksheets/sheet1.xml', sheet1Xml],
    ['xl/worksheets/sheet2.xml', sheet2Xml],
    ['xl/worksheets/_rels/sheet2.xml.rels', sheet2Rels],
  ]);

  const parsed = await parseXlsxBuffer(xlsxBuf, { gid: '1195986209' });
  expect(parsed.matchedByGid).toBe(true);
  expect(parsed.sheets[0].name).toBe('Danh sách truyện');

  const rows = await fetchGoogleSheetRows({
    sheetUrl: DEFAULT_SHEET_URL,
    auth: { status: () => ({ connected: true }), getValidToken: async () => 'tok-xlsx' },
    fetchImpl: async (url) => {
      if (url.includes('openxmlformats-officedocument.spreadsheetml.sheet')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
          arrayBuffer: async () => xlsxBuf,
        };
      }
      throw new Error(`Unexpected fallback call: ${url}`);
    },
  });

  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    title: 'Dũng Sĩ HESMAN',
    description: 'Siêu anh hùng Việt',
    coverUrl: 'https://drive.google.com/thumbnail?id=XLSX_COV_12345&sz=w800',
    externalUrl: 'https://drive.google.com/drive/folders/FOLDER_XLSX_HESMAN',
    folderIds: ['FOLDER_XLSX_HESMAN'],
    status: 'completed',
    volumeCount: '160',
    rating: 9.4,
    author: 'Hùng Lân',
    genres: ['Sci-Fi', 'Mecha'],
  });
});

test('mergeMetadataSources prioritizes Sheet description and MangaDex/AniList structured fields, falling back to full Sheet when absent online', () => {
  const sheet = sanitizeMetadataEntry({
    title: 'Thám Tử Conan',
    description: 'Bản dịch tiếng Việt đầy đủ trên Sheet.',
    volumeCount: '105+',
    author: 'Gosho Aoyama',
    rating: 9.0,
    genres: ['Trinh thám'],
    coverUrl: 'https://sheet.example/cover.jpg',
    externalUrl: 'https://drive.google.com/drive/folders/ABC',
    source: 'sheet',
  }, { now: () => 100 });

  const online = sanitizeMetadataEntry({
    title: 'Detective Conan',
    altTitles: ['Meitantei Conan'],
    description: 'English synopsis from MangaDex.',
    author: 'Aoyama Gosho',
    rating: 9.3,
    status: 'ongoing',
    year: 1994,
    genres: ['Mystery', 'Action'],
    coverUrl: 'https://uploads.mangadex.org/covers/conan/c.jpg',
    externalUrl: 'https://mangadex.org/title/conan',
    source: 'mangadex',
  }, { now: () => 200 });

  const hybrid = mergeMetadataSources(sheet, online, { now: () => 300 });
  expect(hybrid).toMatchObject({
    title: 'Detective Conan',
    description: 'Bản dịch tiếng Việt đầy đủ trên Sheet.',
    volumeCount: '105+',
    author: 'Aoyama Gosho',
    rating: 9.3,
    status: 'ongoing',
    year: 1994,
    genres: ['Mystery', 'Action'],
    coverUrl: 'https://uploads.mangadex.org/covers/conan/c.jpg',
    externalUrl: 'https://mangadex.org/title/conan',
    source: 'sheet+mangadex',
    manual: false,
  });

  // When series is not on MangaDex/AniList, all Sheet fields are preserved
  const sheetOnly = mergeMetadataSources(sheet, null, { now: () => 400 });
  expect(sheetOnly).toMatchObject({
    title: 'Thám Tử Conan',
    description: 'Bản dịch tiếng Việt đầy đủ trên Sheet.',
    volumeCount: '105+',
    author: 'Gosho Aoyama',
    rating: 9.0,
    genres: ['Trinh thám'],
    source: 'sheet',
  });
});

test('parseSheetRows extracts volumeCount from Column E even with blank/short headers like Tập or SL', () => {
  const blankHeaderCsv = [
    'STT,Ảnh bìa,Tên truyện,Ghi chú,,Link tải,Trạng thái,Nguồn,Rate,Tác giả,Thể loại',
    '1,,Doraemon,,45,https://drive.google.com/drive/folders/FOLDER_DOR_001,Hoàn thành,Drive,9.1,Fujiko,Comedy',
  ].join('\n');
  const rows1 = parseSheetRows(blankHeaderCsv);
  expect(rows1[0]).toMatchObject({ title: 'Doraemon', volumeCount: '45' });

  const shortHeaderCsv = [
    'STT,Ảnh bìa,Tên truyện,Ghi chú,SL,Link tải,Trạng thái,Nguồn,Rate,Tác giả,Thể loại',
    '1,,7 Viên Ngọc Rồng,,42 tập,https://drive.google.com/drive/folders/FOLDER_DB_0001,Full,Drive,9.0,Toriyama,Action',
  ].join('\n');
  const rows2 = parseSheetRows(shortHeaderCsv);
  expect(rows2[0]).toMatchObject({ title: '7 Viên Ngọc Rồng', volumeCount: '42 tập' });
});

test('parseSheetRows skips Row 0 banner rows and handles merged D1:E1 + bare "-" placeholders in Column E', () => {
  const { normalizeVolumeCount } = require('../../gdrive/gdriveMetadataProviders');
  expect(normalizeVolumeCount('-')).toBe('');
  expect(normalizeVolumeCount('—')).toBe('');
  expect(normalizeVolumeCount('  Full 42 tập\n(Bản đẹp)  ')).toBe('Full 42 tập (Bản đẹp)');

  // Row 0 is a banner containing "TRUYỆN" (would match title=0 if parser stopped on first match),
  // Row 1 has the real A..L headers with D1:E1 merged on index 3 ("Số lượng") while values sit in Column E (index 4).
  const bannerAndMergedCsv = [
    'DANH SÁCH TRUYỆN TRANH TỔNG HỢP,,,,,,,,,,,',
    'STT,Ảnh bìa,Tên / Nội dung,Số lượng,,Link tải,Trạng thái,Nguồn,Rate,Tác giả,Thể loại,Cập nhật',
    '1,,"Berserk - Kiếm Sĩ Đen\nHành trình báo thù",,Full 42 tập (Bản đẹp),https://drive.google.com/drive/folders/FOLDER_BK_01,Đang ra,Drive,9.4,Miura Kentarou,"Action, Fantasy",2026-05-01',
    '2,,"Vagabond\nKiếm khách Musashi",,- ,https://drive.google.com/drive/folders/FOLDER_VG_01,Tạm ngưng,Drive,9.2,Inoue Takehiko,Historical,2026-05-01',
    '3,,"Naruto\nNinja làng Lá",,"200 tập + 2 ngoại truyện",https://drive.google.com/drive/folders/FOLDER_NR_01,Full,Drive,8.9,Kishimoto,Action,2026-05-01',
  ].join('\n');

  const rows = parseSheetRows(bannerAndMergedCsv);
  expect(rows).toHaveLength(3);
  expect(rows[0]).toMatchObject({
    title: 'Berserk - Kiếm Sĩ Đen',
    volumeCount: 'Full 42 tập (Bản đẹp)',
    author: 'Miura Kentarou',
    status: 'ongoing',
  });
  expect(rows[1]).toMatchObject({
    title: 'Vagabond',
    volumeCount: '',
    status: 'hiatus',
  });
  expect(rows[2]).toMatchObject({
    title: 'Naruto',
    volumeCount: '200 tập + 2 ngoại truyện',
    status: 'completed',
  });

  // Leading-segment match: Drive folder "Berserk" matches Sheet row "Berserk - Kiếm Sĩ Đen"
  const leadMatched = matchSheetRow({ id: 'DRV_OTHER', folderId: 'DRV_OTHER', title: 'Berserk' }, rows);
  expect(leadMatched).toMatchObject({
    title: 'Berserk - Kiếm Sĩ Đen',
    volumeCount: 'Full 42 tập (Bản đẹp)',
    source: 'sheet',
  });

  // extraTitles match
  const altMatched = matchSheetRow(
    { id: 'DRV_NR', folderId: 'DRV_NR', title: 'Naruto Shippuuden Unmatched' },
    rows,
    ['Naruto'],
  );
  expect(altMatched).toMatchObject({
    volumeCount: '200 tập + 2 ngoại truyện',
    source: 'sheet',
  });

  // Sheet volumeCount always wins over online volumeCount in mergeMetadataSources
  const merged = mergeMetadataSources(
    sanitizeMetadataEntry({ title: 'Naruto', volumeCount: '72 tập (bản Việt)' }),
    sanitizeMetadataEntry({ title: 'Naruto', volumeCount: '72', source: 'mangadex' }),
  );
  expect(merged.volumeCount).toBe('72 tập (bản Việt)');
});

test('mergeMetadataSources prioritizes Sheet status, normalizeStatus handles Vietnamese phrases, and A..M layout falls back to Column G', () => {
  // Extended Vietnamese phrases
  expect(normalizeStatus('Đủ bộ')).toBe('completed');
  expect(normalizeStatus('Đã xong')).toBe('completed');
  expect(normalizeStatus('Đang cập nhật')).toBe('ongoing');
  expect(normalizeStatus('Chưa full')).toBe('ongoing');
  expect(normalizeStatus('Tạm hoãn')).toBe('hiatus');
  expect(normalizeStatus('Ngưng ra')).toBe('cancelled');
  expect(normalizeStatus('Bỏ dở')).toBe('cancelled');

  // Sheet status always wins over online status when present; falls back to online when empty
  const mergedSheetWins = mergeMetadataSources(
    sanitizeMetadataEntry({ title: 'Naruto', status: 'completed', source: 'sheet' }),
    sanitizeMetadataEntry({ title: 'Naruto', status: 'ongoing', source: 'mangadex' }),
  );
  expect(mergedSheetWins.status).toBe('completed');

  const mergedOnlineFallback = mergeMetadataSources(
    sanitizeMetadataEntry({ title: 'Naruto', status: '', source: 'sheet' }),
    sanitizeMetadataEntry({ title: 'Naruto', status: 'ongoing', source: 'mangadex' }),
  );
  expect(mergedOnlineFallback.status).toBe('ongoing');

  // A..M catalog layout reads Column G (index 6) as status even when G1 header is blank/custom
  const csvWithBlankStatusHeader = [
    'STT,Ảnh bìa,Tên / Nội dung,Ghi chú,Số lượng,Link tải,,Nguồn,Rate,Tác giả,Thể loại',
    '1,,"Berserk\nMô tả ngắn",,T44 (c383),https://drive.google.com/drive/folders/FOLDER_BK_99,Đủ bộ,Drive,9.7,Miura Kentarou,"Action, Fantasy"',
  ].join('\n');
  const rows = parseSheetRows(csvWithBlankStatusHeader);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    title: 'Berserk',
    volumeCount: 'T44 (c383)',
    status: 'completed',
    author: 'Miura Kentarou',
  });
});
