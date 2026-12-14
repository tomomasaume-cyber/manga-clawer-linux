'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

describe('mainWindowSecurity helpers & main.js wiring', () => {
  const security = require('../../shared/mainWindowSecurity');

  describe('resolveSafeMaterializeDir', () => {
    const tempRoot = path.join(os.tmpdir(), 'crawler-pc-materialize-root');

    it('allows normal relative chapter folder basenames', () => {
      expect(security.resolveSafeMaterializeDir(tempRoot, 'Chapter 1')).toBe(
        path.resolve(tempRoot, 'Chapter 1')
      );
      expect(security.resolveSafeMaterializeDir(tempRoot, '_pdf_pages')).toBe(
        path.resolve(tempRoot, '_pdf_pages')
      );
      expect(security.resolveSafeMaterializeDir(tempRoot, 'Vol 1/Ch 01')).toBe(
        path.resolve(tempRoot, 'Vol 1/Ch 01')
      );
    });

    it('rejects empty, NUL-byte, dot, traversal, and absolute paths', () => {
      const invalidCases = [
        '',
        '   ',
        null,
        undefined,
        '.',
        '..',
        'ch\0evil',
        '../../outside',
        'sub/../../outside',
        '/etc/passwd',
        'C:\\Windows\\System32',
        'D:/evil',
      ];
      for (const candidate of invalidCases) {
        expect(security.resolveSafeMaterializeDir(tempRoot, candidate)).toBeNull();
      }
    });
  });

  describe('isAllowedAppNavigation', () => {
    const distIndexPath = path.join(os.tmpdir(), 'app-dist', 'dist', 'index.html');

    it('allows dev Vite server URLs only on port 5173 when isDev is true', () => {
      expect(
        security.isAllowedAppNavigation('http://localhost:5173/', { isDev: true, distIndexPath })
      ).toBe(true);
      expect(
        security.isAllowedAppNavigation('http://localhost:5173/#/reader', { isDev: true, distIndexPath })
      ).toBe(true);
      expect(
        security.isAllowedAppNavigation('http://127.0.0.1:5173/index.html', { isDev: true, distIndexPath })
      ).toBe(true);

      const blockedDev = [
        'http://localhost:8080/',
        'https://evil.example/',
        'file:///etc/passwd',
        'javascript:alert(1)',
        '',
        'not a url',
      ];
      for (const u of blockedDev) {
        expect(security.isAllowedAppNavigation(u, { isDev: true, distIndexPath })).toBe(false);
      }
    });

    it('allows only the exact packaged dist/index.html file URL when isDev is false', () => {
      const { pathToFileURL } = require('url');
      const baseFileUrl = pathToFileURL(distIndexPath).toString();
      const siblingFileUrl = pathToFileURL(
        path.join(path.dirname(distIndexPath), 'other.html')
      ).toString();
      const parentFileUrl = pathToFileURL(
        path.join(path.dirname(path.dirname(distIndexPath)), 'index.html')
      ).toString();

      expect(security.isAllowedAppNavigation(baseFileUrl, { isDev: false, distIndexPath })).toBe(true);
      expect(
        security.isAllowedAppNavigation(`${baseFileUrl}#/reader`, { isDev: false, distIndexPath })
      ).toBe(true);
      expect(
        security.isAllowedAppNavigation(`${baseFileUrl}?tab=explore`, { isDev: false, distIndexPath })
      ).toBe(true);

      const blockedProd = [
        siblingFileUrl,
        parentFileUrl,
        'http://localhost:5173/',
        'https://evil.example/',
        'data:text/html,<h1>hi</h1>',
        'javascript:alert(1)',
        '',
        'not a url',
      ];
      for (const u of blockedProd) {
        expect(security.isAllowedAppNavigation(u, { isDev: false, distIndexPath })).toBe(false);
      }
    });
  });

  describe('shouldOpenExternalPopupUrl', () => {
    it('allows only http and https URLs', () => {
      expect(security.shouldOpenExternalPopupUrl('http://example.com')).toBe(true);
      expect(security.shouldOpenExternalPopupUrl('https://example.com/path?a=1')).toBe(true);
    });

    it('rejects non-http(s), empty, and malformed URLs', () => {
      const blocked = [
        'file:///etc/passwd',
        'javascript:alert(1)',
        'data:text/plain,hello',
        'vbscript:msgbox(1)',
        'about:blank',
        '',
        null,
        'not a url',
      ];
      for (const u of blocked) {
        expect(security.shouldOpenExternalPopupUrl(u)).toBe(false);
      }
    });
  });

  describe('electron/main.js wiring', () => {
    const mainSource = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'main.js'), 'utf8');

    it('imports and uses sendToWindowSafe across window IPC senders', () => {
      expect(mainSource).toMatch(/require\(['"]\.\/ipc\/ipcGuards['"]\)/);
      expect(mainSource).toContain('sendToWindowSafe');
      expect(mainSource).toMatch(/function sendLog[\s\S]*?sendToWindowSafe\(/);
      expect(mainSource).toMatch(/setPluginConsoleSender\(\(payload\)\s*=>\s*\{[\s\S]*?sendToWindowSafe\(/);
      expect(mainSource).toMatch(/function sendDownloadProgress[\s\S]*?sendToWindowSafe\(/);
      expect(mainSource).toMatch(/function sendCbzLoadProgress[\s\S]*?sendToWindowSafe\(/);
    });

    it('wires mainWindowSecurity guards in createWindow and materializeIfSession', () => {
      expect(mainSource).toMatch(/require\(['"]\.\/lib\/shared\/mainWindowSecurity['"]\)/);
      expect(mainSource).toContain('setWindowOpenHandler');
      expect(mainSource).toContain("'will-navigate'");
      expect(mainSource).toContain('resolveSafeMaterializeDir(tempRoot, fb)');
      expect(mainSource).not.toContain('const destDir = path.join(tempRoot, fb)');
    });
  });
});

describe('brandingStorage hardening', () => {
  let tempDir;
  let brandingStorage;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'branding-hardening-'));
    jest.resetModules();
    jest.doMock('electron', () => ({
      app: {
        getPath: jest.fn().mockReturnValue(tempDir),
      },
      nativeImage: {
        createFromBuffer: jest.fn((buf) => ({
          isEmpty: () => !buf || buf.length === 0,
          toPNG: () => buf,
          toDataURL: () => 'data:image/png;base64,mock',
        })),
        createFromPath: jest.fn((p) => ({
          isEmpty: () => !fs.existsSync(p),
          toPNG: () => Buffer.from('mock'),
          toDataURL: () => 'data:image/png;base64,mock',
        })),
        createEmpty: jest.fn(() => ({
          isEmpty: () => true,
        })),
      },
    }));

    brandingStorage = require('../../platform/storage/brandingStorage');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch (_) {
      /* ignore cleanup errors */
    }
  });

  it('recovers with defaults when branding.json has null, primitive, array, or corrupt JSON', () => {
    const brandingDir = path.join(tempDir, 'branding');
    fs.mkdirSync(brandingDir, { recursive: true });
    const configFile = path.join(brandingDir, 'branding.json');

    for (const rawContent of ['null', '123', '"text"', '[]', '{broken']) {
      fs.writeFileSync(configFile, rawContent, 'utf8');
      const cfg = brandingStorage.getBrandingConfig();
      expect(cfg.appName).toBe(brandingStorage.DEFAULT_APP_NAME);
      expect(cfg.iconType).toBe(brandingStorage.DEFAULT_ICON_TYPE);
      expect(cfg.showTitleBarIcon).toBe(true);
    }
  });

  it('handles null and undefined arguments safely in saveBrandingConfig and resolveNativeIcon', () => {
    const savedNull = brandingStorage.saveBrandingConfig(null);
    expect(savedNull.appName).toBe(brandingStorage.DEFAULT_APP_NAME);
    expect(savedNull.iconType).toBe(brandingStorage.DEFAULT_ICON_TYPE);

    const savedUndef = brandingStorage.saveBrandingConfig(undefined);
    expect(savedUndef.appName).toBe(brandingStorage.DEFAULT_APP_NAME);

    expect(() => brandingStorage.resolveNativeIcon(null)).not.toThrow();
    expect(() => brandingStorage.resolveNativeIcon(undefined)).not.toThrow();
  });

  it('writes branding.json and custom_icon.png atomically without leaving temp files', () => {
    const brandingDir = path.join(tempDir, 'branding');
    const saved = brandingStorage.saveBrandingConfig({
      appName: 'Atomic Test',
      iconType: 'custom',
      iconBuffer: Buffer.from('fake-png-bytes'),
    });
    expect(saved.appName).toBe('Atomic Test');

    const filesAfterSuccess = fs.readdirSync(brandingDir);
    expect(filesAfterSuccess.some((name) => name.includes('.tmp-'))).toBe(false);

    // Simulate rename failure and verify existing config remains intact & temp file cleaned up
    const configFile = path.join(brandingDir, 'branding.json');
    const previousRaw = fs.readFileSync(configFile, 'utf8');
    const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('simulated rename failure');
    });

    expect(() =>
      brandingStorage.saveBrandingConfig({ appName: 'Should Fail', iconType: 'electron' })
    ).toThrow('simulated rename failure');

    renameSpy.mockRestore();
    expect(fs.readFileSync(configFile, 'utf8')).toBe(previousRaw);
    const filesAfterFailure = fs.readdirSync(brandingDir);
    expect(filesAfterFailure.some((name) => name.includes('.tmp-'))).toBe(false);
  });
});
