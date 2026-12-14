const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const axios = require('axios');
const AdmZip = require('adm-zip');

const mockTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mission80-test-'));
const mockHttpsGet = jest.fn();

jest.mock('electron', () => ({
  app: {
    getPath: jest.fn(() => mockTmpRoot),
  },
  dialog: {
    showOpenDialog: jest.fn(async () => ({ canceled: true, filePaths: [] })),
  },
}));

jest.mock('https', () => ({
  get: (...args) => mockHttpsGet(...args),
}));

const { ModelManager } = require('../../translate/ModelManager');
const { TranslateCache } = require('../../translate/TranslateCache');
const AutoProcessor = require('../../translate/AutoProcessor');
const JsPluginConnector = require('../../plugins/JsPluginConnector');

afterAll(() => {
  fs.rmSync(mockTmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  jest.restoreAllMocks();
  mockHttpsGet.mockReset();
});

describe('Mission 80 — ModelManager.js security hardening', () => {
  test('importModelFile, deleteModel, getModelPath, and _executeDownloadModel enforce symlink, control-char, and redirect guards', async () => {
    const modelsRoot = path.join(mockTmpRoot, 'mm-root');
    const outsideDir = path.join(mockTmpRoot, 'mm-outside');
    fs.mkdirSync(modelsRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'ext.onnx'), 'EXT_ONNX');
    fs.writeFileSync(path.join(outsideDir, 'keep.txt'), 'KEEP_EXT');

    const mm = new ModelManager(modelsRoot);

    const symSource = path.join(mockTmpRoot, 'sym-src.onnx');
    fs.symlinkSync(path.join(outsideDir, 'ext.onnx'), symSource);
    await expect(mm.importModelFile('comic-text-detector', symSource)).rejects.toThrow();
    await expect(mm.importModelFile('comic-text-detector', 'rel.onnx')).rejects.toThrow();
    await expect(mm.importModelFile('comic-text-detector', `${path.join(outsideDir, 'ext.onnx')}\n`)).rejects.toThrow();

    expect(() => mm.getModelPath('comic-text-detector', 'detector.onnx\r\n')).toThrow();

    // Symlinked model directory must NOT delete external target
    fs.symlinkSync(outsideDir, path.join(modelsRoot, 'comic-text-detector'));
    await expect(mm.deleteModel('comic-text-detector')).rejects.toThrow();
    expect(fs.existsSync(path.join(outsideDir, 'keep.txt'))).toBe(true);
    fs.unlinkSync(path.join(modelsRoot, 'comic-text-detector'));

    // Symlinked destPath inside model dir must block download
    const detDir = path.join(modelsRoot, 'comic-text-detector');
    fs.mkdirSync(detDir, { recursive: true });
    fs.symlinkSync(path.join(outsideDir, 'ext.onnx'), path.join(detDir, 'detector.onnx'));
    await expect(mm.downloadModel('comic-text-detector')).rejects.toThrow();
    fs.unlinkSync(path.join(detDir, 'detector.onnx'));

    // Redirect to loopback/private host after axios.get must fail and clean up
    jest.spyOn(axios, 'get').mockResolvedValueOnce({
      headers: { 'content-length': '10' },
      request: { res: { responseUrl: 'http://127.0.0.1:8080/evil.onnx' } },
      data: Object.assign(new EventEmitter(), { pipe: jest.fn(), destroy: jest.fn() }),
    });
    await expect(mm.downloadModel('comic-text-detector')).rejects.toThrow();
  });
});

describe('Mission 80 — TranslateCache.js security hardening', () => {
  test('get, getDetections, getOcr, set, and deleteImage reject symlinks and unsafe paths', () => {
    const cacheDir = path.join(mockTmpRoot, 'tc-dir');
    const outsideDir = path.join(mockTmpRoot, 'tc-outside');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'secret.json'), JSON.stringify({ translations: [{ t: 'leak' }] }));
    fs.writeFileSync(path.join(outsideDir, 'secret.png'), 'SECRET_PNG');

    const cache = new TranslateCache(cacheDir);
    const imgBuf = Buffer.from('page-image-1');
    const settings = { translationProvider: 'gemini', sourceLanguage: 'ja', targetLanguage: 'vi' };
    const key = cache._makeKey(imgBuf, settings);

    fs.symlinkSync(path.join(outsideDir, 'secret.json'), path.join(cacheDir, `${key}.json`));
    fs.symlinkSync(path.join(outsideDir, 'secret.png'), path.join(cacheDir, `${key}.png`));

    expect(cache.get(imgBuf, settings).hit).toBe(false);

    // Writing over symlinked cache files must not modify outsideDir files
    cache.set(imgBuf, settings, Buffer.from('NEW_DATA'), [], {});
    expect(fs.readFileSync(path.join(outsideDir, 'secret.png'), 'utf8')).toBe('SECRET_PNG');

    const detKey = cache._makeDetectionKey(imgBuf, settings);
    fs.symlinkSync(path.join(outsideDir, 'secret.json'), path.join(cacheDir, `${detKey}.json`));
    expect(cache.getDetections(imgBuf, settings).hit).toBe(false);

    const ocrKey = cache._makeOcrKey(imgBuf, [], settings);
    fs.symlinkSync(path.join(outsideDir, 'secret.json'), path.join(cacheDir, `${ocrKey}.json`));
    expect(cache.getOcr(imgBuf, [], settings).hit).toBe(false);

    expect(cache.deleteImage('relative.png')).toBe(0);
    expect(cache.deleteImage(path.join(cacheDir, `${key}.png`))).toBe(0);
  });
});

describe('Mission 80 — AutoProcessor.js security hardening', () => {
  test('scanImagesRecursive, computeDestinationPath, and process enforce symlink & control-char guards', async () => {
    const apRoot = path.join(mockTmpRoot, 'ap-root');
    const apOutside = path.join(mockTmpRoot, 'ap-outside');
    const inDir = path.join(apRoot, 'manga');
    const outDir = path.join(apRoot, 'out');
    fs.mkdirSync(inDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });
    fs.mkdirSync(apOutside, { recursive: true });
    fs.writeFileSync(path.join(inDir, '01.png'), Buffer.from('IMG'));
    fs.writeFileSync(path.join(apOutside, 'victim.png'), 'KEEP_VICTIM');

    const symDir = path.join(apRoot, 'sym-in');
    fs.symlinkSync(inDir, symDir);
    expect(AutoProcessor.scanImagesRecursive(symDir)).toEqual([]);
    expect(AutoProcessor.scanImagesRecursive(`${inDir}\r\n`)).toEqual([]);

    expect(() => AutoProcessor.computeDestinationPath(`${inDir}\0`, outDir, path.join(inDir, '01.png'))).toThrow();
    expect(() => AutoProcessor.computeDestinationPath(inDir, `${outDir}\n`, path.join(inDir, '01.png'))).toThrow();

    const proc = new AutoProcessor({ translatePage: jest.fn(async (b) => ({ finalImage: b })) });
    await expect(proc.process(symDir, outDir, {}, () => {})).rejects.toThrow();

    const symOut = path.join(apRoot, 'sym-out');
    fs.symlinkSync(apOutside, symOut);
    await expect(proc.process(inDir, symOut, {}, () => {})).rejects.toThrow();

    // Symlinked destination file inside outDir must not overwrite apOutside/victim.png
    const expectedDest = AutoProcessor.computeDestinationPath(inDir, outDir, path.join(inDir, '01.png'));
    fs.mkdirSync(path.dirname(expectedDest), { recursive: true });
    fs.symlinkSync(path.join(apOutside, 'victim.png'), expectedDest);

    const res = await proc.process(inDir, outDir, { autoProcessing: { skipExisting: false } }, () => {});
    expect(res.stats.error).toBe(1);
    expect(fs.readFileSync(path.join(apOutside, 'victim.png'), 'utf8')).toBe('KEEP_VICTIM');
  });
});

describe('Mission 80 — JsPluginManager.js security hardening', () => {
  test('blocks SSRF URLs, symlink ZIP/export overwrite, zip-slip entries, and invalid pluginIds', async () => {
    const pm = require('../../plugins/JsPluginManager');

    const ssrfUrls = [
      'https://127.0.0.1/plugin.js',
      'https://localhost/plugin.js',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.1/plugin.js',
      'https://user:pass@example.com/plugin.js',
      'https://example.com/plugin.js\r\n',
    ];
    for (const url of ssrfUrls) {
      const r = await pm.importFromUrl(url);
      expect(r.success).toBe(false);
    }
    expect(mockHttpsGet).not.toHaveBeenCalled();

    expect(() => pm._assertSafePluginId('demo\r\n')).toThrow();
    expect(() => pm._assertSafePluginId('__proto__')).toThrow();
    expect(() => pm._assertSafePluginId('constructor')).toThrow();

    // restoreFromBackup guards
    await expect(pm.restoreFromBackup('relative/backup.zip')).rejects.toThrow();
    await expect(pm.restoreFromBackup(`${path.join(mockTmpRoot, 'b.zip')}\n`)).rejects.toThrow();
    const notZip = path.join(mockTmpRoot, 'not-zip.txt');
    fs.writeFileSync(notZip, 'x');
    await expect(pm.restoreFromBackup(notZip)).rejects.toThrow();

    const outsideZip = path.join(mockTmpRoot, 'outside-backup.zip');
    fs.writeFileSync(outsideZip, 'PK');
    const symZip = path.join(mockTmpRoot, 'sym-backup.zip');
    fs.symlinkSync(outsideZip, symZip);
    await expect(pm.restoreFromBackup(symZip)).rejects.toThrow();

    const badZip = new AdmZip();
    badZip.addFile('placeholder.js', Buffer.from('const plugin = {};'));
    const badZipPath = path.join(mockTmpRoot, 'traversal.zip');
    const rawZipBuf = Buffer.from(badZip.toBuffer().toString('latin1').replace(/placeholder\.js/g, '../../evil_.js'), 'latin1');
    fs.writeFileSync(badZipPath, rawZipBuf);
    const errs = await pm.restoreFromBackup(badZipPath);
    expect(errs.length).toBe(1);
    expect(errs[0]).toMatch(/traversal|invalid|path|hợp lệ/i);

    // exportAllPlugins refuses symlinked backup zip
    const backupTarget = path.join(mockTmpRoot, 'js_plugins_backup.zip');
    const victimZip = path.join(mockTmpRoot, 'victim-keep.zip');
    fs.writeFileSync(victimZip, 'KEEP');
    fs.symlinkSync(victimZip, backupTarget);
    await expect(pm.exportAllPlugins()).rejects.toThrow();
    expect(fs.readFileSync(victimZip, 'utf8')).toBe('KEEP');
  });
});

describe('Mission 80 — JsPluginConnector.js security hardening', () => {
  const baseMeta = {
    id: 'sec-plug',
    name: 'Sec Plug',
    version: '1.0.0',
    author: 't',
    description: 't',
    baseUrl: 'https://example.com',
    allowedDomains: ['example.com'],
  };

  test('rejects >2MB source, strips forbidden/CRLF headers, guards utils.resolveUrl, and filters unsafe output URLs', async () => {
    const bigSrc = `const plugin = { id: 'sec-plug' };\n//${'a'.repeat(2 * 1024 * 1024 + 16)}`;
    expect(() => new JsPluginConnector({ pluginId: 'sec-plug', metadata: baseMeta, source: bigSrc })).toThrow();

    const seenHeaders = [];
    const src = `
const plugin = {
  id: 'sec-plug',
  name: 'Sec Plug',
  version: '1.0.0',
  author: 't',
  description: 't',
  baseUrl: 'https://example.com',
  allowedDomains: ['example.com'],
  testResolve() {
    return [
      utils.resolveUrl('https://example.com', 'javascript:alert(1)'),
      utils.resolveUrl('https://example.com', 'file:///etc/passwd'),
      utils.resolveUrl('https://example.com', '/manga/1')
    ];
  },
  async fetchManga(url) {
    await http.get(url, {
      headers: {
        'Host': 'evil.com',
        'Proxy-Authorization': 'Basic abc',
        'X-CRLF': 'ok\\r\\nInjected: 1',
        'X-Custom': 'safe-val'
      }
    });
    return {
      title: 'Title',
      coverUrl: 'javascript:alert(1)',
      chapters: [
        { title: 'Bad1', url: 'http://127.0.0.1/c1' },
        { title: 'Bad2', url: 'file:///etc/passwd' },
        { title: 'Good', url: 'https://example.com/ch1' }
      ]
    };
  },
  async fetchChapterImages() {
    return [
      'http://169.254.169.254/img.png',
      'file:///etc/passwd',
      'https://cdn.example.com/1.jpg'
    ];
  }
};`;

    const conn = new JsPluginConnector({
      pluginId: 'sec-plug',
      metadata: baseMeta,
      source: src,
      fetchHtmlImpl: async (_url, opts) => {
        seenHeaders.push(opts.headers);
        return { ok: true, html: '<html>ok</html>' };
      },
    });

    const resolved = await conn._callPluginFunction('testResolve', []);
    expect(resolved).toEqual(['', '', 'https://example.com/manga/1']);

    const mangaRes = await conn.load('https://example.com/m/1');
    expect(mangaRes.ok).toBe(true);
    expect(mangaRes.manga.coverUrl).toBe('');
    expect(mangaRes.chapters).toEqual([{ title: 'Good', url: 'https://example.com/ch1' }]);

    expect(seenHeaders[0].Host).toBeUndefined();
    expect(seenHeaders[0]['Proxy-Authorization']).toBeUndefined();
    expect(seenHeaders[0]['X-CRLF']).toBeUndefined();
    expect(seenHeaders[0]['X-Custom']).toBe('safe-val');

    const imgs = await conn.fetchChapterImages('https://example.com/ch1');
    expect(imgs).toEqual([{ imageUrl: 'https://cdn.example.com/1.jpg', ext: 'jpg' }]);
  });
});
