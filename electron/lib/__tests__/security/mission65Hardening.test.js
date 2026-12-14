'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const AdmZip = require('adm-zip');

const kindleGenManager = require('../../export/tools/kindleGenManager');
const formatConverter = require('../../export/converter/formatConverter');
const {
  createSendToKindleService,
  MAX_SEND_PARTS,
  READY_FILE_EXTS,
} = require('../../export/kindle/SendToKindleService');
const gdriveXlsxReader = require('../../gdrive/gdriveXlsxReader');
const sheetParser = require('../../gdrive/metadata/sheetParser');

const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function buildXlsxWithRows(rowsXml, { extraRelsTarget = 'worksheets/sheet1.xml', extraSheets = [] } = {}) {
  const zip = new AdmZip();
  const sheetEntries =
    extraSheets.length > 0
      ? extraSheets
      : '<sheet name="Sheet1" sheetId="1" r:id="rId1"/>';
  zip.addFile(
    'xl/workbook.xml',
    Buffer.from(
      `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheetEntries}</sheets></workbook>`
    )
  );
  zip.addFile(
    'xl/_rels/workbook.xml.rels',
    Buffer.from(
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${extraRelsTarget}"/></Relationships>`
    )
  );
  zip.addFile(
    'xl/worksheets/sheet1.xml',
    Buffer.from(
      `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowsXml}</sheetData></worksheet>`
    )
  );
  return zip.toBuffer();
}

describe('Mission 65: kindleGenManager hardening', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm65-kg-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('exports security limits and replaces shell execSync + Math.random with execFileSync + crypto.randomBytes', () => {
    expect(typeof kindleGenManager.MAX_DOWNLOAD_BYTES).toBe('number');
    expect(typeof kindleGenManager.DOWNLOAD_TIMEOUT_MS).toBe('number');
    expect(kindleGenManager.MAX_WALK_DEPTH).toBe(10);

    const src = fs.readFileSync(
      path.join(__dirname, '../../export/tools/kindleGenManager.js'),
      'utf8'
    );
    expect(src).not.toMatch(/\bexecSync\b/);
    expect(src).toMatch(/\bexecFileSync\b/);
    expect(src).toMatch(/crypto\.randomBytes/);
    expect(src).not.toMatch(/Math\.random\(\)/);
  });

  test('handles null options and NUL-byte paths cleanly across detect/status/import/repair', async () => {
    expect(() => kindleGenManager.detectKindleCompiler(null)).not.toThrow();
    expect(() => kindleGenManager.getKindleCompilerStatus(null)).not.toThrow();
    const detectedNul = kindleGenManager.detectKindleCompiler({
      customDir: `${tmpDir}\0evil`,
      skipSystemPath: true,
    });
    expect(detectedNul.available).toBe(false);

    const badImportSource = await kindleGenManager.importKindleCompiler(`${tmpDir}/kg\0evil`, {
      customToolsDir: tmpDir,
    });
    expect(badImportSource.ok).toBe(false);

    const validSrc = path.join(tmpDir, 'kindlegen');
    fs.writeFileSync(validSrc, '#!/bin/sh\necho ok\n');
    const badImportDest = await kindleGenManager.importKindleCompiler(validSrc, {
      customToolsDir: `${tmpDir}\0evil`,
    });
    expect(badImportDest.ok).toBe(false);

    expect(await kindleGenManager.repairKindleCompilerIfZip(null)).toBe(false);
    expect(await kindleGenManager.repairKindleCompilerIfZip('')).toBe(false);
    expect(await kindleGenManager.repairKindleCompilerIfZip(`${tmpDir}\0evil`)).toBe(false);
  });

  test('downloadKindleCompiler rejects NUL customToolsDir, non-HTTPS redirects, and handles non-function onProgress', async () => {
    const nulRes = await kindleGenManager.downloadKindleCompiler('not-a-fn', {
      customToolsDir: `${tmpDir}\0bad`,
    });
    expect(nulRes.ok).toBe(false);

    const origFetch = global.fetch;
    const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      url: 'http://downgraded.example.com/kindlegen.zip',
      headers: new Map(),
      body: { getReader: () => ({ read: async () => ({ done: true }) }) },
    });
    try {
      const downgradeRes = await kindleGenManager.downloadKindleCompiler('not-a-fn', {
        customToolsDir: tmpDir,
      });
      expect(downgradeRes.ok).toBe(false);
      expect(downgradeRes.error).toMatch(/HTTPS/i);
    } finally {
      global.fetch = origFetch;
      if (origPlatformDesc) {
        Object.defineProperty(process, 'platform', origPlatformDesc);
      }
    }
  });
});

describe('Mission 65: formatConverter hardening', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm65-fc-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('exports MAX_BATCH_ITEMS and uses crypto.randomBytes instead of Math.random', () => {
    expect(formatConverter.MAX_BATCH_ITEMS).toBe(1000);
    const src = fs.readFileSync(
      path.join(__dirname, '../../export/converter/formatConverter.js'),
      'utf8'
    );
    expect(src).toMatch(/crypto\.randomBytes/);
    expect(src).not.toMatch(/Math\.random\(\)/);
  });

  test('convertSingleBook guards null params, NUL paths, and non-function onProgress', async () => {
    expect(await formatConverter.convertSingleBook(null)).toMatchObject({ ok: false });
    expect(
      await formatConverter.convertSingleBook({
        inputPath: `${tmpDir}/a.cbz\0evil`,
        targetFormat: 'epub',
        outputDir: tmpDir,
        onProgress: 'nope',
      })
    ).toMatchObject({ ok: false });

    const validCbz = path.join(tmpDir, 'book.cbz');
    const zip = new AdmZip();
    zip.addFile('01.png', Buffer.from(TINY_PNG_B64, 'base64'));
    zip.writeZip(validCbz);

    expect(
      await formatConverter.convertSingleBook({
        inputPath: validCbz,
        targetFormat: 'epub',
        outputDir: `${tmpDir}\0bad`,
        onProgress: 123,
      })
    ).toMatchObject({ ok: false });
  });

  test('batchConvertBooks handles non-function onItemProgress, non-string items, and oversized batches', async () => {
    const resNonStrings = await formatConverter.batchConvertBooks({
      inputPaths: [null, 42],
      targetFormat: 'epub',
      outputDir: tmpDir,
      onItemProgress: 'bad',
    });
    expect(resNonStrings).toHaveLength(2);
    expect(resNonStrings.every((r) => r.ok === false)).toBe(true);

    const hugeList = new Array(formatConverter.MAX_BATCH_ITEMS + 1).fill(
      path.join(tmpDir, 'x.cbz')
    );
    const resHuge = await formatConverter.batchConvertBooks({
      inputPaths: hugeList,
      targetFormat: 'epub',
      outputDir: tmpDir,
    });
    expect(resHuge).toHaveLength(1);
    expect(resHuge[0].ok).toBe(false);
  });

  test('unlinks pre-existing symlink at target outputPath when converting to CBZ', async () => {
    const folderIn = path.join(tmpDir, 'folder_in');
    fs.mkdirSync(folderIn);
    fs.writeFileSync(path.join(folderIn, '01.png'), Buffer.from(TINY_PNG_B64, 'base64'));

    const outDir = path.join(tmpDir, 'out');
    fs.mkdirSync(outDir);
    const sentinel = path.join(tmpDir, 'sentinel.txt');
    fs.writeFileSync(sentinel, 'untouched');
    const targetCbz = path.join(outDir, 'folder_in.cbz');
    fs.symlinkSync(sentinel, targetCbz);

    const res = await formatConverter.convertSingleBook({
      inputPath: folderIn,
      targetFormat: 'cbz',
      outputDir: outDir,
    });
    expect(res.ok).toBe(true);
    expect(fs.lstatSync(targetCbz).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('untouched');
  });
});

describe('Mission 65: SendToKindleService hardening', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm65-stk-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('exports MAX_SEND_PARTS and READY_FILE_EXTS, and tolerates null deps', () => {
    expect(MAX_SEND_PARTS).toBe(100);
    expect(READY_FILE_EXTS).toBeInstanceOf(Set);
    expect(() => createSendToKindleService(null)).not.toThrow();
  });

  test('send rejects NUL tempRoot and oversized prepared part lists (> MAX_SEND_PARTS)', async () => {
    const auth = { isLoggedIn: async () => true, login: async () => true };
    const uploadFile = jest.fn().mockResolvedValue({ ok: true });

    const badRootSvc = createSendToKindleService({
      auth,
      uploadClient: { uploadFile },
      prepareKindleFiles: jest.fn(),
      tempRoot: `${tmpDir}\0evil`,
    });
    const nulRootRes = await badRootSvc.send({
      absoluteMangaDir: tmpDir,
      mangaTitle: 'Test',
      chapters: [{ title: 'c1', folderBasename: 'c1' }],
    });
    expect(nulRootRes.ok).toBe(false);

    const tooManyFiles = Array.from({ length: MAX_SEND_PARTS + 1 }, (_, i) =>
      path.join(tmpDir, `part-${i}.epub`)
    );
    const capSvc = createSendToKindleService({
      auth,
      uploadClient: { uploadFile },
      prepareKindleFiles: jest.fn().mockResolvedValue({ ok: true, files: tooManyFiles }),
      tempRoot: tmpDir,
    });
    const capRes = await capSvc.send({
      absoluteMangaDir: tmpDir,
      mangaTitle: 'Test',
      chapters: [{ title: 'c1', folderBasename: 'c1' }],
      onProgress: 'not-a-fn',
    });
    expect(capRes.ok).toBe(false);
    expect(uploadFile).not.toHaveBeenCalled();
  });

  test('sendFile rejects NUL filePath and strips control chars / bounds title & author', async () => {
    const auth = { isLoggedIn: async () => true, login: async () => true };
    const uploadFile = jest.fn().mockResolvedValue({ ok: true });
    const svc = createSendToKindleService({ auth, uploadClient: { uploadFile } });

    const badPathRes = await svc.sendFile({ filePath: `${tmpDir}/doc.epub\0evil` });
    expect(badPathRes.ok).toBe(false);
    expect(uploadFile).not.toHaveBeenCalled();

    const goodFile = path.join(tmpDir, 'doc.epub');
    fs.writeFileSync(goodFile, 'epub-data');
    const longTitle = `A\x00\x07\nTitle_${'X'.repeat(400)}`;
    const longAuthor = `B\x1bAuthor_${'Y'.repeat(300)}`;
    const okRes = await svc.sendFile({
      filePath: goodFile,
      title: longTitle,
      author: longAuthor,
    });
    expect(okRes.ok).toBe(true);
    const calledArg = uploadFile.mock.calls[0][0];
    expect(calledArg.title).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(calledArg.author).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(calledArg.title.length).toBeLessThanOrEqual(256);
    expect(calledArg.author.length).toBeLessThanOrEqual(128);
  });
});

describe('Mission 65: gdriveXlsxReader hardening', () => {
  test('exports all hardening limits and handles null options', async () => {
    expect(gdriveXlsxReader.MAX_ZIP_ENTRIES).toBe(10000);
    expect(gdriveXlsxReader.MAX_ROWS_PER_SHEET).toBe(50000);
    expect(gdriveXlsxReader.MAX_CELLS_PER_SHEET).toBe(500000);
    expect(gdriveXlsxReader.MAX_SHEETS).toBe(100);
    expect(gdriveXlsxReader.MAX_XLSX_BUFFER_BYTES).toBe(100 * 1024 * 1024);

    const buf = buildXlsxWithRows('<row r="1"><c r="A1" t="inlineStr"><is><t>Hi</t></is></c></row>');
    const parsed = await gdriveXlsxReader.parseXlsxBuffer(buf, null);
    expect(parsed.sheets[0].rows).toEqual([['Hi']]);
  });

  test('blocks .. traversal targets escaping xl/ in relationships and caps sparse-cell OOM', async () => {
    const zip = new AdmZip();
    zip.addFile(
      'xl/workbook.xml',
      Buffer.from(
        '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets></workbook>'
      )
    );
    zip.addFile(
      'xl/_rels/workbook.xml.rels',
      Buffer.from(
        '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="../../secret.xml"/></Relationships>'
      )
    );
    zip.addFile(
      'secret.xml',
      Buffer.from(
        '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>LEAKED</t></is></c></row></sheetData></worksheet>'
      )
    );

    const parsed = await gdriveXlsxReader.parseXlsxBuffer(zip.toBuffer());
    expect(parsed.sheets).toEqual([]);
    expect(JSON.stringify(parsed)).not.toContain('LEAKED');

    // 40 rows each jumping straight to column XFD (16384 columns -> > 500_000 allocated cells)
    const sparseRows = Array.from({ length: 40 }, (_, idx) => {
      const r = idx + 1;
      return `<row r="${r}"><c r="XFD${r}" t="inlineStr"><is><t>V${r}</t></is></c></row>`;
    }).join('');
    const sparseBuf = buildXlsxWithRows(sparseRows);
    const sparseParsed = await gdriveXlsxReader.parseXlsxBuffer(sparseBuf);
    // Should halt before allocating all 40 * 16384 = 655,360 elements
    expect(sparseParsed.sheets[0].rows.length).toBeLessThan(40);
  });

  test('caps parsed sheets at MAX_SHEETS', async () => {
    const sheetsXml = Array.from(
      { length: 120 },
      (_, i) => `<sheet name="S${i + 1}" sheetId="${i + 1}" r:id="rId1"/>`
    ).join('');
    const buf = buildXlsxWithRows(
      '<row r="1"><c r="A1" t="inlineStr"><is><t>Ok</t></is></c></row>',
      { extraSheets: sheetsXml }
    );
    const parsed = await gdriveXlsxReader.parseXlsxBuffer(buf);
    expect(parsed.sheets).toHaveLength(gdriveXlsxReader.MAX_SHEETS);
  });
});

describe('Mission 65: sheetParser hardening', () => {
  test('exports CSV limits and handles null/oversized inputs cleanly', () => {
    expect(sheetParser.MAX_CSV_CHARS).toBe(25 * 1024 * 1024);
    expect(sheetParser.MAX_CSV_ROWS).toBe(50000);
    expect(sheetParser.MAX_CSV_COLS).toBe(512);

    expect(sheetParser.parseCsv(null)).toEqual([]);
    expect(sheetParser.parseCsv(12345)).toEqual([]);

    const oversizedCsv = 'a'.repeat(sheetParser.MAX_CSV_CHARS + 1);
    expect(() => sheetParser.parseCsv(oversizedCsv)).toThrow(/size/i);
  });

  test('extractFormulaUrl escapes regex metacharacters in fnNames cleanly', () => {
    expect(
      sheetParser.extractFormulaUrl('=IMAGE("https://cdn.example.com/a.jpg")', ['IMAGE', 'A+B[0]'])
    ).toBe('https://cdn.example.com/a.jpg');
    expect(sheetParser.extractFormulaUrl('=IMAGE("https://x.test/1")', null)).toBe('');
  });

  test('extractFolderIds tolerates non-array input and caps at 50 IDs', () => {
    expect(sheetParser.extractFolderIds(null)).toEqual([]);
    const cells = Array.from(
      { length: 70 },
      (_, i) => `https://drive.google.com/drive/folders/1FolderIdExample_${String(i).padStart(4, '0')}`
    );
    expect(sheetParser.extractFolderIds(cells)).toHaveLength(50);
  });

  test('parseSheetGrid, parsePositionalCatalogGrid, and matchSheetRow tolerate malformed rows', () => {
    const grid = [
      null,
      { broken: true },
      ['Title', 'Author', 'Drive Link'],
      null,
      'corrupt-row',
      ['One Piece', 'Oda', 'https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQr'],
    ];
    const rows = sheetParser.parseSheetGrid(grid);
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe('One Piece');

    const posGrid = [null, { bad: 1 }, ['=IMAGE("https://a.test/1.jpg")', 'Series A']];
    expect(() => sheetParser.parsePositionalCatalogGrid(posGrid)).not.toThrow();

    const matched = sheetParser.matchSheetRow(
      { id: '1AbCdEfGhIjKlMnOpQr', name: 'One Piece' },
      [null, 'bad', {}, ...rows]
    );
    expect(matched).toBeTruthy();
    expect(matched.title).toBe('One Piece');
  });
});
