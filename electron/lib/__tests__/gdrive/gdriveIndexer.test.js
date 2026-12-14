const {
  FOLDER_MIME,
  SHORTCUT_MIME,
  parseFolderId,
  normalizeDriveFile,
  isRelevantFile,
  isGenericSubContainer,
  extractLooseSeriesTitle,
  detectSeries,
  assignSources,
  diffSeries,
  applyChanges,
  buildParentsQuery,
  buildSingleParentQuery,
} = require('../../gdrive/gdriveIndexer');

const T1 = '2026-01-01T00:00:00.000Z';
const T2 = '2026-02-01T00:00:00.000Z';

function folder(name, parentId, extra = {}) {
  return { name, mimeType: FOLDER_MIME, parentId, size: 0, md5: null, modifiedTime: T1, createdTime: T1, ...extra };
}
function file(name, parentId, extra = {}) {
  const mimeType = /\.(jpe?g|png|webp)$/i.test(name) ? 'image/jpeg' : 'application/octet-stream';
  return { name, mimeType, parentId, size: 100, md5: `md5-${name}`, modifiedTime: T1, createdTime: T1, ...extra };
}

describe('parseFolderId', () => {
  test('folders URL', () => {
    expect(parseFolderId('https://drive.google.com/drive/folders/1AbCdEfGhIjK?usp=sharing')).toBe('1AbCdEfGhIjK');
  });
  test('u/0 folders URL', () => {
    expect(parseFolderId('https://drive.google.com/drive/u/0/folders/1AbCdEfGhIjK_-x')).toBe('1AbCdEfGhIjK_-x');
  });
  test('open?id= URL', () => {
    expect(parseFolderId('https://drive.google.com/open?id=1AbCdEfGhIjK')).toBe('1AbCdEfGhIjK');
  });
  test('raw id', () => {
    expect(parseFolderId('  1AbCdEfGhIjK  ')).toBe('1AbCdEfGhIjK');
  });
  test('garbage', () => {
    expect(parseFolderId('hello world')).toBeNull();
    expect(parseFolderId('')).toBeNull();
    expect(parseFolderId(null)).toBeNull();
  });
});

describe('normalizeDriveFile / isRelevantFile', () => {
  test('normalizes fields', () => {
    const item = normalizeDriveFile({
      id: 'f1', name: 'a.cbz', mimeType: 'application/zip', parents: ['p'], size: '10',
      md5Checksum: 'm', modifiedTime: T1, createdTime: T2, ownedByMe: true, sharedWithMeTime: 'x',
    });
    expect(item).toEqual({
      name: 'a.cbz', mimeType: 'application/zip', parentId: 'p', size: 10, md5: 'm',
      modifiedTime: T1, createdTime: T2, ownedByMe: true, sharedWithMe: true,
    });
  });
  test('relevance', () => {
    expect(isRelevantFile({ name: 'X', mimeType: FOLDER_MIME })).toBe(true);
    expect(isRelevantFile({ name: 'a.cbz', mimeType: 'application/zip' })).toBe(true);
    expect(isRelevantFile({ name: 'A.CBZ', mimeType: 'application/x-cbz' })).toBe(true);
    expect(isRelevantFile({ name: 'x.mobi', mimeType: 'application/x-mobipocket' })).toBe(true);
    expect(isRelevantFile({ name: 'x.pdf', mimeType: 'application/pdf' })).toBe(true);
    expect(isRelevantFile({ name: 'x.epub', mimeType: 'application/epub+zip' })).toBe(true);
    expect(isRelevantFile({ name: 'x.zip', mimeType: 'application/zip' })).toBe(true);
    expect(isRelevantFile({ name: 'x.cbr', mimeType: 'application/x-cbr' })).toBe(true);
    expect(isRelevantFile({ name: 'cover.jpg', mimeType: 'image/jpeg' })).toBe(true);
    expect(isRelevantFile({ name: 'readme.txt', mimeType: 'text/plain' })).toBe(false);
    expect(isRelevantFile({ name: 'Doc', mimeType: 'application/vnd.google-apps.document' })).toBe(false);
    expect(isRelevantFile({ name: 'Link Folder', mimeType: SHORTCUT_MIME, shortcutDetails: { targetId: 'F1', targetMimeType: FOLDER_MIME } })).toBe(true);
    expect(isRelevantFile({ name: 'Link Vol', mimeType: SHORTCUT_MIME, shortcutDetails: { targetId: 'V1', targetMimeType: 'application/pdf' } })).toBe(true);
    expect(isRelevantFile({ name: 'Link Doc', mimeType: SHORTCUT_MIME, shortcutDetails: { targetId: 'D1', targetMimeType: 'application/vnd.google-apps.document' } })).toBe(false);
    expect(isRelevantFile({ name: 'a.cbz', mimeType: 'application/zip', trashed: true })).toBe(false);
    expect(isRelevantFile(null)).toBe(false);
  });
});

describe('detectSeries', () => {
  const baseItems = () => ({
    R: folder('Manga', null),
    N: folder('Naruto', 'R'),
    NC: folder('Naruto (CBZ)', 'N'),
    NM: folder('Naruto (Mobi)', 'N'),
    v2: file('Naruto T02.cbz', 'NC', { modifiedTime: T2 }),
    v1: file('Naruto T01.cbz', 'NC'),
    v10: file('Naruto T10.cbz', 'NC'),
    m1: file('Naruto T01.mobi', 'NM'),
    cov: file('cover.jpg', 'N'),
  });

  test('standard structure groups multi-format containers into parent folder', () => {
    const series = detectSeries(baseItems());
    expect(series).toHaveLength(1);
    const s = series[0];
    expect(s.id).toBe('N');
    expect(s.folderId).toBe('N');
    expect(s.title).toBe('Naruto');
    expect(s.formats).toEqual(['cbz', 'mobi']);
    expect(s.volumes.map((v) => [v.fileId, v.format])).toEqual([
      ['v1', 'cbz'],
      ['m1', 'mobi'],
      ['v2', 'cbz'],
      ['v10', 'cbz'],
    ]);
    expect(s.coverFileId).toBe('cov');
    expect(s.updatedAt).toBe(T2);
  });

  test('container without (CBZ) becomes the series itself', () => {
    const series = detectSeries({ R: folder('Manga', null), O: folder('One Piece', 'R'), a: file('v01.cbz', 'O') });
    expect(series).toHaveLength(1);
    expect(series[0].id).toBe('O');
    expect(series[0].title).toBe('One Piece');
  });

  test('[cbz] and ( CBZ ) variants match', () => {
    const items = {
      A: folder('Bleach', null), AC: folder('Bleach [cbz]', 'A'), a: file('1.cbz', 'AC'),
      B: folder('Gintama', null), BC: folder('Gintama ( CBZ )', 'B'), b: file('1.cbz', 'BC'),
    };
    const ids = detectSeries(items).map((s) => s.id).sort();
    expect(ids).toEqual(['A', 'B']);
  });

  test('(CBZ) folder at root without parent stays as its own series', () => {
    const items = { C: folder('Solo (CBZ)', null), c: file('1.cbz', 'C') };
    const s = detectSeries(items);
    expect(s[0].id).toBe('C');
    expect(s[0].title).toBe('Solo');
  });

  test('cover preference and fallbacks', () => {
    const items = baseItems();
    items.other = file('aaa.jpg', 'N');
    expect(detectSeries(items)[0].coverFileId).toBe('cov');
    delete items.cov;
    expect(detectSeries(items)[0].coverFileId).toBe('other');
    delete items.other;
    items.inner = file('p.png', 'NC');
    expect(detectSeries(items)[0].coverFileId).toBe('inner');
    delete items.inner;
    expect(detectSeries(items)[0].coverFileId).toBeNull();
  });

  test('updatedAt uses createdTime when newer', () => {
    const items = baseItems();
    items.v1.createdTime = '2026-03-01T00:00:00.000Z';
    expect(detectSeries(items)[0].updatedAt).toBe('2026-03-01T00:00:00.000Z');
  });

  test('tagged CBZ container variants group into parent folder and pick parent cover', () => {
    const items = {
      R: folder('Root', null),
      F: folder('Foo', 'R'), FC: folder('Foo (Upscale CBZ)', 'F'), f1: file('1.cbz', 'FC'), fc: file('cover.jpg', 'F'),
      B: folder('Bar', 'R'), BC: folder('Bar (Scan CBZ)', 'B'), b1: file('1.cbz', 'BC'), bc: file('Bar.jpg', 'B'),
      Z: folder('Baz', 'R'), ZC: folder('Baz (FULL HD CBZ)', 'Z'), z1: file('1.cbz', 'ZC'), zc: file('cover.png', 'Z'),
      Q: folder('Qux', 'R'), QC: folder('Qux [Doujinshi CBZ]', 'Q'), q1: file('1.cbz', 'QC'), qc: file('cover.webp', 'Q'),
    };
    const byId = new Map(detectSeries(items).map((s) => [s.id, s]));
    expect([...byId.keys()].sort()).toEqual(['B', 'F', 'Q', 'Z']);
    expect(byId.get('F').coverFileId).toBe('fc');
    expect(byId.get('B').coverFileId).toBe('bc');
    expect(byId.get('Z').coverFileId).toBe('zc');
    expect(byId.get('Q').coverFileId).toBe('qc');
  });

  test('sub-part folder falls back to parent-title-matching image without matching unrelated root images', () => {
    const items = {
      R: folder('Manga', null),
      unrelated: file('random.jpg', 'R'),
      P: folder('Cuu Long Thanh Trai', 'R'),
      pCover: file('Cuu Long Thanh Trai.jpg', 'P'),
      p1: folder('Cuu Long Thanh Trai Phan 1', 'P'),
      v1: file('01.cbz', 'p1'),
      U: folder('Unrelated Child', 'R'),
      u1: file('01.cbz', 'U'),
    };
    const byId = new Map(detectSeries(items).map((s) => [s.id, s]));
    expect(byId.get('p1').coverFileId).toBe('pCover');
    expect(byId.get('U').coverFileId).toBeNull();
  });

  test('collection folder never swallows unrelated direct CBZ child folders', () => {
    const items = {
      COL: folder('Danh sách truyện 2025', null),
      S1: folder('Đại Quản Gia Là Ma Hoàng (Upscale CBZ)', 'COL'),
      v1: file('01.cbz', 'S1'),
      S2: folder('Solo Leveling Ragnarok (Upscale CBZ)', 'COL'),
      v2: file('01.cbz', 'S2'),
      S3: folder('Đứa Con Thần Chết (CBZ)', 'COL'),
      v3: file('01.cbz', 'S3'),
      N1: folder('Sân Cỏ Ước Mơ', 'COL'),
      N1C: folder('Sân Cỏ Ước Mơ (CBZ)', 'N1'),
      nv1: file('01.cbz', 'N1C'),
    };
    const series = detectSeries(items);
    const byId = new Map(series.map((s) => [s.id, s]));
    expect(byId.has('COL')).toBe(false);
    expect(byId.get('S1').title).toBe('Đại Quản Gia Là Ma Hoàng');
    expect(byId.get('S2').title).toBe('Solo Leveling Ragnarok');
    expect(byId.get('S3').title).toBe('Đứa Con Thần Chết');
    expect(byId.get('N1').title).toBe('Sân Cỏ Ước Mơ');
  });

  test('single unrelated CBZ child under generic root folder is not absorbed into parent', () => {
    const items = {
      ROOT: folder('Truyện 2026', null),
      S1: folder('Solo Leveling (CBZ)', 'ROOT'),
      v1: file('01.cbz', 'S1'),
    };
    const series = detectSeries(items);
    expect(series).toHaveLength(1);
    expect(series[0].id).toBe('S1');
    expect(series[0].title).toBe('Solo Leveling');
  });

  test('multi-level nested CBZ wrappers climb to root series and fall back across wrappers for covers', () => {
    const items = {
      ROOT: folder('Danh sách', null),
      H: folder('Dũng Sĩ HESMAN', 'ROOT'),
      HC: folder('Dũng Sĩ HESMAN (CBZ)', 'H'),
      H1: folder('Dũng Sĩ HESMAN T01-50 (Upscale CBZ)', 'HC'),
      H2: folder('Dũng Sĩ HESMAN T51-100 (Upscale CBZ)', 'HC'),
      hv1: file('T01.cbz', 'H1'),
      hv2: file('T51.cbz', 'H2'),
      hCov: file('Dũng Sĩ HESMAN.jpg', 'H'),
      P: folder('Series Wrapper', 'ROOT'),
      PC: folder('Series Wrapper (CBZ)', 'P'),
      P1: folder('Series Wrapper Part 1 (Upscale CBZ)', 'PC'),
      pv1: file('01.cbz', 'P1'),
      pMidCov: file('cover.jpg', 'PC'),
    };
    const byId = new Map(detectSeries(items).map((s) => [s.id, s]));
    expect(byId.get('H').title).toBe('Dũng Sĩ HESMAN');
    expect(byId.get('H').volumes.map((v) => v.fileId)).toEqual(['hv1', 'hv2']);
    expect(byId.get('H').coverFileId).toBe('hCov');
    expect(byId.get('P').title).toBe('Series Wrapper');
    expect(byId.get('P').coverFileId).toBe('pMidCov');
  });

  test('translated alternate name with sibling format folder and CBZ parent wrapper both climb cleanly', () => {
    const items = {
      ROOT: folder('Share', null),
      SNK: folder('Shingeki no Kyojin', 'ROOT'),
      SNK_CBZ: folder('Attack on Titan (CBZ)', 'SNK'),
      SNK_MOBI: folder('Attack on Titan (MOBI)', 'SNK'),
      sv1: file('01.cbz', 'SNK_CBZ'),
      PH: folder('Phoenix - Chim Lửa', 'ROOT'),
      PH_C: folder('Phoenix - Chim Lửa (CBZ)', 'PH'),
      PH_SUB: folder('Hi no Tori (Upscale CBZ)', 'PH_C'),
      pv1: file('01.cbz', 'PH_C'),
      pv2: file('02.cbz', 'PH_SUB'),
    };
    const byId = new Map(detectSeries(items).map((s) => [s.id, s]));
    expect(byId.get('SNK').title).toBe('Shingeki no Kyojin');
    expect(byId.get('SNK').volumes).toHaveLength(1);
    expect(byId.get('PH').title).toBe('Phoenix - Chim Lửa');
    expect(byId.get('PH').volumes.map((v) => v.fileId)).toEqual(['pv1', 'pv2']);
  });

  test('Vietnamese diacritic variants and subtitle parent names match cleanly', () => {
    const items = {
      HP: folder('Hỏa Phụng Liêu Nguyên', null),
      HP_C: folder('Hoả Phụng Liêu Nguyên (CBZ)', 'HP'),
      hv1: file('01.cbz', 'HP_C'),
      CD: folder('Con Diệc Đen P3 - Shin Kurosagi', null),
      CD_C: folder('Shin Kurosagi (CBZ)', 'CD'),
      cv1: file('01.cbz', 'CD_C'),
    };
    const byId = new Map(detectSeries(items).map((s) => [s.id, s]));
    expect(byId.get('HP').title).toBe('Hỏa Phụng Liêu Nguyên');
    expect(byId.get('CD').title).toBe('Con Diệc Đen P3 - Shin Kurosagi');
  });

  test('bare CBZ folder name groups into parent series', () => {
    const items = {
      B: folder('Bleach', null),
      BC: folder('CBZ', 'B'),
      v1: file('01.cbz', 'BC'),
    };
    const series = detectSeries(items);
    expect(series).toHaveLength(1);
    expect(series[0].id).toBe('B');
    expect(series[0].title).toBe('Bleach');
  });

  test('detects all 6 supported formats (.cbz, .mobi, .pdf, .epub, .zip, .cbr) with canonical format order', () => {
    const items = {
      M: folder('Multi Format Series', null),
      f6: file('v06.zip', 'M'),
      f5: file('v05.cbr', 'M'),
      f4: file('v04.epub', 'M'),
      f3: file('v03.pdf', 'M'),
      f2: file('v02.mobi', 'M'),
      f1: file('v01.cbz', 'M'),
    };
    const series = detectSeries(items);
    expect(series).toHaveLength(1);
    expect(series[0].formats).toEqual(['cbz', 'mobi', 'pdf', 'epub', 'cbr', 'zip']);
    expect(series[0].volumes.map((v) => [v.fileId, v.format])).toEqual([
      ['f1', 'cbz'],
      ['f2', 'mobi'],
      ['f3', 'pdf'],
      ['f4', 'epub'],
      ['f5', 'cbr'],
      ['f6', 'zip'],
    ]);
  });

  test('multi-level CBZ + MOBI with untagged sub-part folders merge into one series', () => {
    const items = {
      ROOT: folder('Danh sách', null),
      H: folder('Dũng Sĩ HESMAN', 'ROOT'),
      HC: folder('Dũng Sĩ HESMAN (CBZ)', 'H'),
      HC1: folder('Dũng Sĩ HESMAN T01-50 (Upscale CBZ)', 'HC'),
      HM: folder('Dũng Sĩ HESMAN (MOBI)', 'H'),
      HM1: folder('Dũng Sĩ HESMAN T01-50 (Upscale)', 'HM'),
      c1: file('T01.cbz', 'HC1'),
      m1: file('T01.mobi', 'HM1'),
      cov: file('Dũng Sĩ HESMAN.jpg', 'H'),
    };
    const series = detectSeries(items);
    expect(series).toHaveLength(1);
    expect(series[0].id).toBe('H');
    expect(series[0].title).toBe('Dũng Sĩ HESMAN');
    expect(series[0].formats).toEqual(['cbz', 'mobi']);
    expect(series[0].volumes.map((v) => v.fileId)).toEqual(['c1', 'm1']);
    expect(series[0].coverFileId).toBe('cov');
  });

  test('translated parent folder with matching Attack on Titan (CBZ) and (MOBI) both containing volumes merges into 1 series', () => {
    const items = {
      ROOT: folder('Shared', null),
      SNK: folder('Shingeki no Kyojin', 'ROOT'),
      C: folder('Attack on Titan (CBZ)', 'SNK'),
      M: folder('Attack on Titan (MOBI)', 'SNK'),
      cv: file('01.cbz', 'C'),
      mv: file('01.mobi', 'M'),
    };
    const series = detectSeries(items);
    expect(series).toHaveLength(1);
    expect(series[0].id).toBe('SNK');
    expect(series[0].title).toBe('Shingeki no Kyojin');
    expect(series[0].formats).toEqual(['cbz', 'mobi']);
  });

  test('collection folder with direct CBZ and MOBI unrelated series keeps them separate', () => {
    const items = {
      COL: folder('Danh sách truyện 2025', null),
      S1: folder('Solo Leveling (CBZ)', 'COL'),
      v1: file('01.cbz', 'S1'),
      S2: folder('Đại Quản Gia (MOBI)', 'COL'),
      v2: file('01.mobi', 'S2'),
    };
    const byId = new Map(detectSeries(items).map((s) => [s.id, s]));
    expect(byId.has('COL')).toBe(false);
    expect(byId.get('S1').title).toBe('Solo Leveling');
    expect(byId.get('S2').title).toBe('Đại Quản Gia');
  });

  test('recognizes Vietnamese/English generic sub-containers without breaking genuine manga titles', () => {
    expect(isGenericSubContainer('Trọn Bộ PDF Tiếng Việt')).toBe(true);
    expect(isGenericSubContainer('Trọn Bộ PDF')).toBe(true);
    expect(isGenericSubContainer('Season 1 (Trọn Bộ)')).toBe(true);
    expect(isGenericSubContainer('Phần 1 (Vol 01 - 05)')).toBe(true);
    expect(isGenericSubContainer('Phần 2 (Vol 06 - 10)')).toBe(true);
    expect(isGenericSubContainer('Bản Đóng Góp - ( Bạn Chung Dang Anh )')).toBe(true);
    expect(isGenericSubContainer('Bản Kim Đồng 199x')).toBe(true);
    expect(isGenericSubContainer('Bản Akira Toriyama (34 Tập)')).toBe(true);
    expect(isGenericSubContainer('Bản Kanzenban Có Trang Màu (35 Tập PDF) - ( Bạn charlie brown )')).toBe(true);
    expect(isGenericSubContainer('Vol 01 - 10')).toBe(true);
    expect(isGenericSubContainer('Tập 1-5')).toBe(true);

    // Must NOT misclassify genuine series titles
    expect(isGenericSubContainer('69 (Trọn Bộ 11 Chương Tiếng Việt)')).toBe(false);
    expect(isGenericSubContainer('Full House')).toBe(false);
    expect(isGenericSubContainer('Special A')).toBe(false);
    expect(isGenericSubContainer('Raw Hero')).toBe(false);
    expect(isGenericSubContainer('All You Need Is Kill')).toBe(false);
    expect(isGenericSubContainer('21st Century Boys')).toBe(false);
  });

  test('messy community share merges multi-part, edition, duplicate nested folders & isolates stray root files', () => {
    const items = {
      ROOT: folder('Truyện Tranh', null),
      stray: file('00_NHOM_ZALO.pdf', 'ROOT'),

      BUG: folder('#Bug_Ego (Trọn Bộ 49 Chương Tiếng Việt)', 'ROOT'),
      BUG_SUB: folder('Trọn Bộ PDF Tiếng Việt', 'BUG'),
      bv1: file('#Bug_Ego Vol 01.pdf', 'BUG_SUB'),
      bv2: file('#Bug_Ego Vol 02.pdf', 'BUG_SUB'),

      GHOST: folder('07-Ghost - Bảy Bóng Ma (Trọn Bộ 100 Chương Full)', 'ROOT'),
      GP1: folder('Phần 1 (Vol 01 - 05)', 'GHOST'),
      GP2: folder('Phần 2 (Vol 06 - 10)', 'GHOST'),
      gv1: file('07-Ghost Vol 01.pdf', 'GP1'),
      gv2: file('07-Ghost Vol 06.pdf', 'GP2'),

      ANIMA: folder('+Anima - ( Bạn Chung Dang Anh )', 'ROOT'),
      ADG: folder('Bản Đóng Góp - ( Bạn Chung Dang Anh )', 'ANIMA'),
      AS1: folder('Season 1 (Trọn Bộ)', 'ANIMA'),
      av1: file('+Anima 1.pdf', 'ADG'),
      av2: file('+Anima 2.pdf', 'AS1'),

      DB: folder('7 Viên Ngọc Rồng - Dragon Ball (Tuyển Tập Đầy Đủ)', 'ROOT'),
      DB1: folder('Bản Kim Đồng 199x', 'DB'),
      DB2: folder('Bản Akira Toriyama (34 Tập)', 'DB'),
      DB3: folder('Bản Kanzenban Có Trang Màu (35 Tập PDF) - ( Bạn charlie brown )', 'DB'),
      DB4: folder('Phần 1 - Dragon Ball Kanzenban (Trọn Bộ 34 Tập Full Bản Đẹp Nhất)', 'DB'),
      dbv1: file('DB 01.pdf', 'DB1'),
      dbv2: file('DB 02.pdf', 'DB2'),
      dbv3: file('DB 03.pdf', 'DB3'),
      dbv4: file('DB 04.pdf', 'DB4'),

      CENT: folder('5 Centimet Trên Giây - 5 Centimeters Per Second', 'ROOT'),
      CENT_SUB: folder('Trọn Bộ PDF', 'CENT'),
      cv1: file('5 Centimeters Per Second.pdf', 'CENT'),
      cv2: file('5cm Part 1.pdf', 'CENT_SUB'),

      BOY21: folder('21st Century Boys - ( Bạn Chung Dang Anh )', 'ROOT'),
      BOY21_DUP: folder('21st Century Boys', 'BOY21'),
      BOY21_S1: folder('Season 1 (Trọn Bộ)', 'BOY21'),
      by1: file('21st Century Boys.pdf', 'BOY21_DUP'),
      by2: file('21st Vol 2.pdf', 'BOY21_S1'),

      S69: folder('69 (Trọn Bộ 11 Chương Tiếng Việt)', 'ROOT'),
      S69_SUB: folder('Trọn Bộ PDF Tiếng Việt', 'S69'),
      s69v: file('69.pdf', 'S69_SUB'),
    };

    const byId = new Map(detectSeries(items).map((s) => [s.id, s]));
    expect(byId.has('ROOT')).toBe(false);
    expect(byId.has('BUG_SUB')).toBe(false);
    expect(byId.has('GP1')).toBe(false);
    expect(byId.has('ADG')).toBe(false);
    expect(byId.has('BOY21_DUP')).toBe(false);

    expect(byId.get('BUG').title).toBe('#Bug_Ego (Trọn Bộ 49 Chương Tiếng Việt)');
    expect(byId.get('BUG').volumes.map((v) => v.fileId)).toEqual(['bv1', 'bv2']);

    expect(byId.get('GHOST').volumes.map((v) => v.fileId)).toEqual(['gv1', 'gv2']);
    expect(byId.get('ANIMA').volumes.map((v) => v.fileId)).toEqual(['av1', 'av2']);
    expect(byId.get('DB').volumes).toHaveLength(4);
    expect(byId.get('CENT').volumes.map((v) => v.fileId)).toEqual(['cv1', 'cv2']);
    expect(byId.get('BOY21').volumes.map((v) => v.fileId)).toEqual(['by1', 'by2']);
    expect(byId.get('S69').title).toBe('69 (Trọn Bộ 11 Chương Tiếng Việt)');
    expect(byId.get('S69').volumes.map((v) => v.fileId)).toEqual(['s69v']);

    const strayEntry = [...byId.values()].find((s) => s.volumes.some((v) => v.fileId === 'stray'));
    expect(strayEntry).toBeDefined();
    expect(strayEntry.folderId).toBe('ROOT');
    expect(strayEntry.id).not.toBe('ROOT');
    expect(assignSources(detectSeries(items), items, [{ id: 'src', type: 'root', rootFolderId: 'ROOT' }]).length).toBe(byId.size);
  });

  test('extractLooseSeriesTitle & flat chaotic folder split into per-series entries without breaking uniform folders', () => {
    expect(extractLooseSeriesTitle('Berserk Vol 01.cbz')).toBe('Berserk');
    expect(extractLooseSeriesTitle('One Piece Tập 12 (Scan).pdf')).toBe('One Piece');
    expect(extractLooseSeriesTitle('v01.cbz')).toBe('');
    expect(extractLooseSeriesTitle('01.cbz')).toBe('');

    const flatMessy = {
      FLAT: folder('Kho Hỗn Hợp', null),
      f1: file('Berserk Vol 01.cbz', 'FLAT'),
      f2: file('Berserk Vol 02.cbz', 'FLAT'),
      f3: file('One Piece Tập 01.pdf', 'FLAT'),
      f4: file('One Piece Tập 02.pdf', 'FLAT'),
      imgB: file('Berserk.jpg', 'FLAT'),
    };
    const res = detectSeries(flatMessy);
    expect(res.map((s) => s.title)).toEqual(['Berserk', 'One Piece']);
    const berserk = res.find((s) => s.title === 'Berserk');
    expect(berserk.volumes.map((v) => v.fileId)).toEqual(['f1', 'f2']);
    expect(berserk.coverFileId).toBe('imgB');
    expect(berserk.folderId).toBe('FLAT');
    expect(assignSources(res, flatMessy, [{ id: 'r1', type: 'root', rootFolderId: 'FLAT' }])).toHaveLength(2);

    // Uniform single-series folder must NOT split even if files lack series prefix
    const uniform = {
      OP: folder('One Piece', null),
      v1: file('v01.cbz', 'OP'),
      v2: file('Tập 2.cbz', 'OP'),
    };
    expect(detectSeries(uniform)).toHaveLength(1);
    expect(detectSeries(uniform)[0].id).toBe('OP');
  });
});

describe('assignSources', () => {
  const items = {
    R: folder('Manga', null),
    N: folder('Naruto', 'R'),
    NC: folder('Naruto (CBZ)', 'N'),
    v1: file('1.cbz', 'NC'),
    S: folder('Shared', null, { sharedWithMe: true }),
    B: folder('Bleach', 'S'),
    b1: file('1.cbz', 'B'),
    M: folder('Mine', null, { ownedByMe: true }),
    m1: file('1.cbz', 'M'),
    loopA: folder('LoopA', 'loopB'),
    loopB: folder('LoopB', 'loopA'),
    l1: file('1.cbz', 'loopA'),
  };
  const series = detectSeries(items);

  test('root source', () => {
    const out = assignSources(series, items, [{ id: 'src-root', type: 'root', rootFolderId: 'R' }]);
    expect(out.map((s) => s.id)).toEqual(['N']);
    expect(out[0].sourceIds).toEqual(['src-root']);
  });
  test('sharedWithMe source', () => {
    const out = assignSources(series, items, [{ id: 'swm', type: 'sharedWithMe' }]);
    expect(out.map((s) => s.id)).toEqual(['B']);
  });
  test('myDrive source', () => {
    const out = assignSources(series, items, [{ id: 'md', type: 'myDrive' }]);
    expect(out.map((s) => s.id)).toEqual(['M']);
  });
  test('cycles do not hang and unmatched series dropped', () => {
    const out = assignSources(series, items, [{ id: 'x', type: 'root', rootFolderId: 'nope' }]);
    expect(out).toEqual([]);
  });
});

describe('diffSeries', () => {
  const mk = (vols) => [{ id: 'N', title: 'Naruto', volumes: vols }];
  const v = (fileId, md5 = 'a', modifiedTime = T1) => ({ fileId, name: `${fileId}.cbz`, md5, modifiedTime });

  test('no change', () => {
    expect(diffSeries(mk([v('1')]), mk([v('1')]), 5)).toEqual([]);
  });
  test('added and replaced', () => {
    const out = diffSeries(mk([v('1'), v('2')]), mk([v('1'), v('2', 'b', T2), v('3')]), 5);
    expect(out.map((u) => [u.fileId, u.kind])).toEqual([['2', 'replaced'], ['3', 'added']]);
    expect(out[0]).toMatchObject({ seriesId: 'N', seriesTitle: 'Naruto', detectedAt: 5, seen: false, id: `2:${T2}` });
  });
  test('new series → all added', () => {
    const out = diffSeries([], mk([v('1'), v('2')]), 1);
    expect(out.map((u) => u.kind)).toEqual(['added', 'added']);
  });
});

describe('applyChanges', () => {
  const items = { a: file('a.cbz', 'P'), b: file('b.cbz', 'P') };
  test('removes, upserts, ignores irrelevant, immutable', () => {
    const next = applyChanges(items, [
      { fileId: 'a', removed: true },
      { fileId: 'b', removed: false, file: { id: 'b', name: 'b.txt', mimeType: 'text/plain', parents: ['P'] } },
      { fileId: 'c', removed: false, file: { id: 'c', name: 'c.cbz', mimeType: 'application/zip', parents: ['P'], size: '5' } },
      { fileId: 'd', removed: false, file: { id: 'd', name: 'd.cbz', mimeType: 'application/zip', trashed: true } },
    ]);
    expect(Object.keys(next).sort()).toEqual(['c']);
    expect(next.c.size).toBe(5);
    expect(Object.keys(items).sort()).toEqual(['a', 'b']);
  });
});

describe('buildParentsQuery', () => {
  test('basic', () => {
    expect(buildParentsQuery(['a', 'b'])).toBe(
      "('a' in parents or 'b' in parents) and trashed = false and (mimeType = 'application/vnd.google-apps.folder' or mimeType = 'application/vnd.google-apps.shortcut' or not mimeType contains 'application/vnd.google-apps.')"
    );
  });
  test('since + escaping', () => {
    const q = buildParentsQuery(["x'y"], { since: Date.parse(T1) });
    expect(q).toContain("'x\\'y' in parents");
    expect(q).toContain(`and (modifiedTime > '${T1}' or createdTime > '${T1}')`);
  });
});

describe('buildSingleParentQuery', () => {
  test('builds clean single-parent folder-listing clause with escaping and optional since', () => {
    expect(buildSingleParentQuery('abc123')).toBe("'abc123' in parents and trashed = false");
    const q = buildSingleParentQuery("x'y", { since: Date.parse(T1) });
    expect(q).toBe(`'x\\'y' in parents and trashed = false and (modifiedTime > '${T1}' or createdTime > '${T1}')`);
  });
});

describe('review fixes — indexer', () => {
  test('relevant clause does not rely on name contains (prefix matching)', () => {
    const q = buildParentsQuery(['a']);
    expect(q).not.toContain("name contains '.cbz'");
    expect(q).toContain("not mimeType contains 'application/vnd.google-apps.'");
  });
  test('diffSeries ignores modifiedTime-only change when md5 equal', () => {
    const mk = (modifiedTime) => [{ id: 'N', title: 'N', volumes: [{ fileId: '1', name: '1.cbz', md5: 'same', modifiedTime }] }];
    expect(diffSeries(mk(T1), mk(T2), 1)).toEqual([]);
  });
});
