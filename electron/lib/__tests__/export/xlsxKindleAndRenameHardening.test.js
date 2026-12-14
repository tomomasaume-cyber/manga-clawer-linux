'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const AdmZip = require('adm-zip');

const { parseXlsxBuffer, colLettersToIndex } = require('../../gdrive/gdriveXlsxReader');
const { createUploadClient, makeDefaultPutFile } = require('../../export/kindle/KindleUploadClient');
const { createSendToKindleService } = require('../../export/kindle/SendToKindleService');
const { applyRenamePlan, applyUndoOps } = require('../../export/rename/renameApply');

function buildTinyXlsxBuffer(cellRef = 'A1', extraXmlCount = 0) {
  const zip = new AdmZip();
  zip.addFile(
    'xl/workbook.xml',
    Buffer.from(
      '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>'
    )
  );
  zip.addFile(
    'xl/_rels/workbook.xml.rels',
    Buffer.from(
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'
    )
  );
  zip.addFile(
    'xl/worksheets/sheet1.xml',
    Buffer.from(
      `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="${cellRef}" t="inlineStr"><is><t>Name</t></is></c></row></sheetData></worksheet>`
    )
  );
  for (let i = 0; i < extraXmlCount; i += 1) {
    zip.addFile(`xl/extra/e${i}.xml`, Buffer.from('<x/>'));
  }
  return zip.toBuffer();
}

describe('Mission 38: gdriveXlsxReader hardening', () => {
  it('bounds colLettersToIndex at Excel XFD (16383) to block sparse array OOM', () => {
    expect(colLettersToIndex('A1')).toBe(0);
    expect(colLettersToIndex('XFD1')).toBe(16383);
    expect(colLettersToIndex('XFE1')).toBe(-1);
    expect(colLettersToIndex('ZZZZZZ1')).toBe(-1);
  });

  it('rejects null/invalid buffers cleanly and prevents over-wide sparse rows', async () => {
    await expect(parseXlsxBuffer(null)).rejects.toThrow(/Invalid XLSX/i);
    await expect(parseXlsxBuffer(undefined)).rejects.toThrow(/Invalid XLSX/i);

    const buf = buildTinyXlsxBuffer('XFE1');
    const parsed = await parseXlsxBuffer(buf);
    expect(parsed.sheets[0].rows).toEqual([]);
  });

  it('rejects XLSX archives containing excessive XML entries (> 500)', async () => {
    const zipBomb = buildTinyXlsxBuffer('A1', 505);
    await expect(parseXlsxBuffer(zipBomb)).rejects.toThrow(/too many/i);
  });
});

describe('Mission 38: KindleUploadClient & SendToKindleService hardening', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kindle-hardening-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('makeDefaultPutFile rejects non-HTTP(S) upload URLs without invoking http/https', async () => {
    const filePath = path.join(tmpRoot, 'doc.pdf');
    fs.writeFileSync(filePath, 'pdf-bytes');
    const reqSpy = jest.spyOn(http, 'request');
    const putFile = makeDefaultPutFile();

    await expect(
      putFile('file:///etc/passwd', { filePath, contentType: 'application/pdf', size: 9 })
    ).rejects.toThrow(/protocol/i);
    await expect(
      putFile('ftp://example.com/doc.pdf', { filePath, contentType: 'application/pdf', size: 9 })
    ).rejects.toThrow(/protocol/i);
    expect(reqSpy).not.toHaveBeenCalled();
  });

  it('uploadFile rejects non-HTTPS uploadUrl returned by /sendtokindle/init', async () => {
    const filePath = path.join(tmpRoot, 'doc.pdf');
    fs.writeFileSync(filePath, 'pdf-bytes');
    const putFile = jest.fn();
    const auth = {
      getCsrfToken: jest.fn().mockResolvedValue('csrf'),
      fetch: jest.fn().mockResolvedValueOnce({
        status: 200,
        ok: true,
        json: async () => ({ uploadUrl: 'http://insecure.example.com/put', stkToken: 'tok' }),
      }),
    };

    const client = createUploadClient({ auth, putFile });
    await expect(client.uploadFile({ filePath })).rejects.toThrow(/uploadUrl/i);
    expect(putFile).not.toHaveBeenCalled();
  });

  it('makeDefaultPutFile destroys ReadStream when request fails', async () => {
    const filePath = path.join(tmpRoot, 'doc.pdf');
    fs.writeFileSync(filePath, 'pdf-bytes');

    let capturedStream = null;
    const origCreateReadStream = fs.createReadStream.bind(fs);
    jest.spyOn(fs, 'createReadStream').mockImplementation((...args) => {
      capturedStream = origCreateReadStream(...args);
      return capturedStream;
    });

    const putFile = makeDefaultPutFile();
    await expect(
      putFile('http://127.0.0.1:1/unreachable-port', {
        filePath,
        contentType: 'application/pdf',
        size: 9,
      })
    ).rejects.toThrow();

    expect(capturedStream).not.toBeNull();
    expect(capturedStream.destroyed).toBe(true);
  });

  it('SendToKindleService guards null params and rejects directories or 0-byte files', async () => {
    const uploadFile = jest.fn();
    const svc = createSendToKindleService({
      auth: { isLoggedIn: async () => true, login: async () => true, logout: async () => {}, getAccountLabel: async () => '' },
      uploadClient: { uploadFile },
      prepareKindleFiles: jest.fn(),
    });

    expect(await svc.send(null)).toMatchObject({ ok: false });
    expect(await svc.sendFile(null)).toMatchObject({ ok: false });

    const dirAsEpub = path.join(tmpRoot, 'folder.epub');
    fs.mkdirSync(dirAsEpub);
    expect(await svc.sendFile({ filePath: dirAsEpub })).toMatchObject({ ok: false });

    const emptyPdf = path.join(tmpRoot, 'empty.pdf');
    fs.writeFileSync(emptyPdf, '');
    expect(await svc.sendFile({ filePath: emptyPdf })).toMatchObject({ ok: false });

    expect(uploadFile).not.toHaveBeenCalled();
  });
});

describe('Mission 38: renameApply hardening', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rename-hardening-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('handles null/undefined inputs in applyRenamePlan and applyUndoOps cleanly', async () => {
    expect(await applyRenamePlan(null)).toMatchObject({ ok: true, renamed: 0, cancelled: false, undoOps: [] });
    expect(await applyUndoOps(null)).toMatchObject({ ok: true, renamed: 0, cancelled: false, undoOps: [] });
  });

  it('rejects malformed ops or filesystem root ops before mutating disk or trashing', async () => {
    const validFile = path.join(tmpRoot, 'keep.txt');
    fs.writeFileSync(validFile, 'keep');
    const rootPath = path.parse(tmpRoot).root;
    const trashSpy = jest.fn();

    const resRoot = await applyRenamePlan({
      ops: [
        { opType: 'delete', fromAbs: validFile },
        { opType: 'delete', fromAbs: rootPath },
      ],
      trashItem: trashSpy,
    });
    expect(resRoot.ok).toBe(false);
    expect(trashSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(validFile)).toBe(true);

    const resMissingTo = await applyRenamePlan({
      ops: [{ fromAbs: validFile, toAbs: '' }],
    });
    expect(resMissingTo.ok).toBe(false);
    expect(fs.existsSync(validFile)).toBe(true);
  });
});
