const fs = require('fs');
const os = require('os');
const path = require('path');
const archiver = require('archiver');

let mockElectronUserData = os.tmpdir();
jest.mock('electron', () => ({
  app: {
    getPath: () => mockElectronUserData,
  },
}));

const PluginValidator = require('../../plugins/PluginValidator');
const safeExtractZipMod = require('../../extras/safeExtractZip');
const mainWindowSecurity = require('../../shared/mainWindowSecurity');
const gdriveCoverProtocol = require('../../gdrive/gdriveCoverProtocol');
const sessionPaths = require('../../translate/session/paths');

function createZipBuffer(buildFn) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const archive = archiver('zip', { zlib: { level: 1 } });
    archive.on('data', (c) => chunks.push(c));
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    archive.on('error', reject);
    buildFn(archive);
    archive.finalize();
  });
}

function createRawSingleEntryZip(fileName, fileContent) {
  const fnBuf = Buffer.from(fileName, 'utf8');
  const dataBuf = Buffer.from(fileContent, 'utf8');

  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt32LE(dataBuf.length, 18);
  lfh.writeUInt32LE(dataBuf.length, 22);
  lfh.writeUInt16LE(fnBuf.length, 26);
  const lfhRecord = Buffer.concat([lfh, fnBuf, dataBuf]);

  const cdh = Buffer.alloc(46);
  cdh.writeUInt32LE(0x02014b50, 0);
  cdh.writeUInt16LE(20, 4);
  cdh.writeUInt16LE(20, 6);
  cdh.writeUInt32LE(dataBuf.length, 20);
  cdh.writeUInt32LE(dataBuf.length, 24);
  cdh.writeUInt16LE(fnBuf.length, 28);
  const cdhRecord = Buffer.concat([cdh, fnBuf]);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdhRecord.length, 12);
  eocd.writeUInt32LE(lfhRecord.length, 16);

  return Buffer.concat([lfhRecord, cdhRecord, eocd]);
}

const BASE_PLUGIN = `
var plugin = {
  id: 'safe-demo',
  name: 'Safe Demo',
  version: '1.0.0',
  author: 'tester',
  description: 'demo plugin',
  baseUrl: 'https://example.com',
  allowedDomains: ['example.com'],
  fetchManga: async function() { return { ok: true }; },
  fetchChapterImages: async function() { return []; },
};
`;

describe('Mission 59 Security-Boundary Hardening', () => {
  describe('PluginValidator', () => {
    const validator = new PluginValidator();

    test('exports MAX_PLUGIN_ID_LENGTH and MAX_ALLOWED_DOMAINS constants', () => {
      expect(PluginValidator.MAX_PLUGIN_ID_LENGTH).toBe(64);
      expect(PluginValidator.MAX_ALLOWED_DOMAINS).toBe(50);
    });

    test('rejects Proxy, WebAssembly, process subscript access, and Object prototype introspection', () => {
      const payloads = [
        `${BASE_PLUGIN}\nvar p = new Proxy({}, {});`,
        `${BASE_PLUGIN}\nvar w = WebAssembly;`,
        `${BASE_PLUGIN}\nvar e = process['env'];`,
        `${BASE_PLUGIN}\nvar g = Object.getPrototypeOf({});`,
        `${BASE_PLUGIN}\nObject.setPrototypeOf({}, null);`,
      ];
      for (const src of payloads) {
        const res = validator.validate(src);
        expect(res.isValid).toBe(false);
        expect(res.errorMessage).toMatch(/forbidden/i);
      }
    });

    test('enforces id length, allowedDomains count, and domain syntax bounds', () => {
      const longIdSrc = BASE_PLUGIN.replace("id: 'safe-demo'", `id: '${'a'.repeat(65)}'`);
      expect(validator.validate(longIdSrc).isValid).toBe(false);

      const manyDomains = Array.from({ length: 51 }, (_, i) => `'d${i}.example.com'`).join(', ');
      const manyDomainsSrc = BASE_PLUGIN.replace("['example.com']", `[${manyDomains}]`);
      expect(validator.validate(manyDomainsSrc).isValid).toBe(false);

      for (const badDomain of ['https://example.com', 'bad/path.com', 'has space.com']) {
        const badSrc = BASE_PLUGIN.replace("['example.com']", `['${badDomain}']`);
        expect(validator.validate(badSrc).isValid).toBe(false);
      }
    });

    test('sanitizes optional URLs, rate limits, tags, changelog, and disabled flag', () => {
      const dirtyMetaSrc = BASE_PLUGIN.replace(
        "allowedDomains: ['example.com'],",
        `allowedDomains: ['example.com'],
        icon: 'javascript:alert(1)',
        homepage: 'file:///etc/passwd',
        supportUrl: 'https://support.example.com/help',
        requestsPerSecond: 999,
        burstSize: -5,
        tags: ['action', 123, '   ', 'comedy'],
        changelog: 12345,
        disabled: 'yes',`
      );
      const res = validator.validate(dirtyMetaSrc);
      expect(res.isValid).toBe(true);
      expect(res.metadata.icon).toBeNull();
      expect(res.metadata.homepage).toBeNull();
      expect(res.metadata.supportUrl).toBe('https://support.example.com/help');
      expect(res.metadata.requestsPerSecond).toBe(50);
      expect(res.metadata.burstSize).toBe(5);
      expect(res.metadata.tags).toEqual(['action', 'comedy']);
      expect(res.metadata.changelog).toBeNull();
      expect(res.metadata.disabled).toBe(true);
    });
  });

  describe('safeExtractZip', () => {
    let tempDir;

    beforeEach(() => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm59-zip-'));
    });

    afterEach(() => {
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('exports size and entry limit constants', () => {
      expect(safeExtractZipMod.MAX_ENTRIES).toBe(50_000);
      expect(safeExtractZipMod.MAX_FILE_BYTES).toBe(512 * 1024 * 1024);
      expect(safeExtractZipMod.MAX_TOTAL_BYTES).toBe(2 * 1024 * 1024 * 1024);
      expect(safeExtractZipMod.MAX_SYMLINK_BYTES).toBe(4096);
    });

    test('rejects invalid zipPath and opts.dir inputs with NUL bytes or non-strings', async () => {
      await expect(safeExtractZipMod.safeExtractZip('', { dir: tempDir })).rejects.toThrow(/zipPath/i);
      await expect(safeExtractZipMod.safeExtractZip('bad\0.zip', { dir: tempDir })).rejects.toThrow(/zipPath/i);
      await expect(safeExtractZipMod.safeExtractZip('/tmp/a.zip', { dir: path.join(tempDir, 'x\0y') })).rejects.toThrow(/opts\.dir/i);
    });

    test('enforces maxEntries, maxFileBytes, and maxTotalBytes limits', async () => {
      const zipMulti = path.join(tempDir, 'multi.zip');
      const bufMulti = await createZipBuffer((archive) => {
        archive.append('1234567890', { name: 'a.txt' });
        archive.append('1234567890', { name: 'b.txt' });
      });
      fs.writeFileSync(zipMulti, bufMulti);

      await expect(
        safeExtractZipMod.safeExtractZip(zipMulti, { dir: path.join(tempDir, 'out1'), maxEntries: 1 })
      ).rejects.toThrow(/entry count|entries/i);

      await expect(
        safeExtractZipMod.safeExtractZip(zipMulti, { dir: path.join(tempDir, 'out2'), maxTotalBytes: 15 })
      ).rejects.toThrow(/total/i);

      const zipBig = path.join(tempDir, 'big.zip');
      const bufBig = await createZipBuffer((archive) => {
        archive.append('A'.repeat(50), { name: 'big.txt' });
      });
      fs.writeFileSync(zipBig, bufBig);

      await expect(
        safeExtractZipMod.safeExtractZip(zipBig, { dir: path.join(tempDir, 'out3'), maxFileBytes: 10 })
      ).rejects.toThrow(/file/i);
    });

    test('rejects oversized symlink target and Windows-style backslash or drive traversal', async () => {
      const zipSym = path.join(tempDir, 'oversize-sym.zip');
      const bufSym = await createZipBuffer((archive) => {
        archive.symlink('link.txt', 'a'.repeat(5000));
      });
      fs.writeFileSync(zipSym, bufSym);

      await expect(
        safeExtractZipMod.safeExtractZip(zipSym, { dir: path.join(tempDir, 'out-sym') })
      ).rejects.toThrow(/symlink|out of bound/i);

      for (const badName of ['..\\escaped.txt', 'C:/evil.txt']) {
        const badZip = path.join(tempDir, 'bad-entry.zip');
        fs.writeFileSync(badZip, createRawSingleEntryZip(badName, 'evil'));
        await expect(
          safeExtractZipMod.safeExtractZip(badZip, { dir: path.join(tempDir, 'out-bad') })
        ).rejects.toThrow(/out of bound|invalid|absolute path/i);
      }
    });
  });

  describe('mainWindowSecurity', () => {
    test('exports MAX_URL_LENGTH and rejects unsafe materialize paths while keeping nested relative folders', () => {
      expect(mainWindowSecurity.MAX_URL_LENGTH).toBe(8192);
      const root = path.join(os.tmpdir(), 'm59-sec');
      expect(mainWindowSecurity.resolveSafeMaterializeDir(root, 'Vol 1/Ch 01')).toBe(
        path.resolve(root, 'Vol 1/Ch 01')
      );
      expect(mainWindowSecurity.resolveSafeMaterializeDir(`${root}\0`, 'Ch01')).toBeNull();
      expect(mainWindowSecurity.resolveSafeMaterializeDir(root, '..\\outside')).toBeNull();
      expect(mainWindowSecurity.resolveSafeMaterializeDir(root, '\\\\server\\share')).toBeNull();
      expect(mainWindowSecurity.resolveSafeMaterializeDir(root, '//server/share')).toBeNull();
      expect(mainWindowSecurity.resolveSafeMaterializeDir(root, 123)).toBeNull();
    });

    test('blocks credentials, control chars, oversized URLs, and null navigation options', () => {
      expect(mainWindowSecurity.shouldOpenExternalPopupUrl('https://user:pass@example.com/a')).toBe(false);
      expect(mainWindowSecurity.shouldOpenExternalPopupUrl('https://example.com/\r\nbad')).toBe(false);
      expect(mainWindowSecurity.shouldOpenExternalPopupUrl(`https://example.com/${'a'.repeat(8200)}`)).toBe(false);
      expect(mainWindowSecurity.shouldOpenExternalPopupUrl(null)).toBe(false);

      expect(mainWindowSecurity.isAllowedAppNavigation('http://localhost:5173/', null)).toBe(false);
      expect(mainWindowSecurity.isAllowedAppNavigation('http://user:pass@localhost:5173/', { isDev: true })).toBe(false);
      expect(
        mainWindowSecurity.isAllowedAppNavigation('file:///app/dist/index.html', {
          isDev: false,
          distIndexPath: '/app/dist/index.html\0',
        })
      ).toBe(false);
    });
  });

  describe('gdriveCoverProtocol', () => {
    let dir;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm59-cov-'));
      fs.mkdirSync(path.join(dir, 'drive'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'drive', '1AbCdEf.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    });
    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    test('exports MAX_COVER_BYTES and blocks embedded creds, ports, NUL, and non-string inputs', () => {
      expect(gdriveCoverProtocol.MAX_COVER_BYTES).toBe(20 * 1024 * 1024);
      expect(gdriveCoverProtocol.coverFilePathToUrl(dir, 123)).toBeNull();
      expect(gdriveCoverProtocol.coverFilePathToUrl(dir, `${dir}/drive/1AbC.jpg\0`)).toBeNull();

      expect(gdriveCoverProtocol.resolveCoverProtocolPath(dir, 'gdrive-cover://user:pass@drive/1AbC.jpg')).toBeNull();
      expect(gdriveCoverProtocol.resolveCoverProtocolPath(dir, 'gdrive-cover://drive:8080/1AbC.jpg')).toBeNull();
      expect(gdriveCoverProtocol.resolveCoverProtocolPath(dir, 'gdrive-cover://drive/1AbC.jpg%00')).toBeNull();
      expect(gdriveCoverProtocol.resolveCoverProtocolPath(dir, `gdrive-cover://drive/${'a'.repeat(2100)}.jpg`)).toBeNull();
    });

    test('sets nosniff header, enforces file size limit (413), and rejects non-files (403)', async () => {
      expect(() => gdriveCoverProtocol.registerGDriveCoverProtocol(null)).not.toThrow();

      let handler = null;
      const protocol = { handle: (_s, fn) => { handler = fn; } };
      gdriveCoverProtocol.registerGDriveCoverProtocol({ protocol, coversDir: dir });

      const okRes = await handler({ url: 'gdrive-cover://drive/1AbCdEf.jpg' });
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get('X-Content-Type-Options')).toBe('nosniff');

      let oversizedHandler = null;
      gdriveCoverProtocol.registerGDriveCoverProtocol({
        protocol: { handle: (_s, fn) => { oversizedHandler = fn; } },
        coversDir: dir,
        fsImpl: {
          promises: {
            realpath: (p) => fs.promises.realpath(p),
            stat: async () => ({ isFile: () => true, size: gdriveCoverProtocol.MAX_COVER_BYTES + 1 }),
            readFile: (p) => fs.promises.readFile(p),
          },
        },
      });
      const res413 = await oversizedHandler({ url: 'gdrive-cover://drive/1AbCdEf.jpg' });
      expect(res413.status).toBe(413);

      let nonFileHandler = null;
      gdriveCoverProtocol.registerGDriveCoverProtocol({
        protocol: { handle: (_s, fn) => { nonFileHandler = fn; } },
        coversDir: dir,
        fsImpl: {
          promises: {
            realpath: (p) => fs.promises.realpath(p),
            stat: async () => ({ isFile: () => false, size: 100 }),
            readFile: (p) => fs.promises.readFile(p),
          },
        },
      });
      const res403 = await nonFileHandler({ url: 'gdrive-cover://drive/1AbCdEf.jpg' });
      expect(res403.status).toBe(403);
    });
  });

  describe('translate/session/paths', () => {
    let tmpRoot;
    beforeEach(() => {
      tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm59-paths-'));
      mockElectronUserData = tmpRoot;
    });
    afterEach(() => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    test('exports walk limits and rejects Windows reserved names and trailing dots', () => {
      expect(sessionPaths.MAX_WALK_DEPTH).toBe(16);
      expect(sessionPaths.MAX_WALK_ENTRIES).toBe(50_000);
      for (const badId of ['CON', 'prn', 'AUX.txt', 'nul', 'COM1', 'LPT9', 'project.']) {
        expect(sessionPaths.isValidProjectId(badId)).toBe(false);
      }
      expect(sessionPaths.isValidProjectId('my-project_1')).toBe(true);
    });

    test('writeJsonAtomic rejects invalid paths and unserializable values without orphan tmp files', () => {
      const target = path.join(tmpRoot, 'out.json');
      expect(() => sessionPaths.writeJsonAtomic('', {})).toThrow(/Invalid filePath/i);
      expect(() => sessionPaths.writeJsonAtomic(`${target}\0`, {})).toThrow(/Invalid filePath/i);
      expect(() => sessionPaths.writeJsonAtomic(target, undefined)).toThrow(/JSON-serializable/i);
      expect(fs.readdirSync(tmpRoot)).toEqual([]);
    });

    test('getDiskUsage skips symlinks pointing outside session directory', () => {
      const sessDir = sessionPaths.getSessionDir();
      fs.mkdirSync(sessDir, { recursive: true });
      fs.writeFileSync(path.join(sessDir, 'real.bin'), Buffer.alloc(120, 1));

      const externalFile = path.join(tmpRoot, 'outside.bin');
      fs.writeFileSync(externalFile, Buffer.alloc(5000, 2));
      try {
        fs.symlinkSync(externalFile, path.join(sessDir, 'escape-link.bin'));
      } catch {
        // Ignore symlink permission failure on constrained systems
      }

      expect(sessionPaths.getDiskUsage()).toBe(120);
    });
  });
});
