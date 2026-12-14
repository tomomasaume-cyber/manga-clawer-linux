'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');

const cookieFeedback = require('../../platform/cookies/cookieExtractFeedback');
const { filterExistingPaths } = require('../../library/filterExistingPaths');
const pathCompare = require('../../export/rename/pathCompare');
const carrier = require('../../download/connector/moetruyenImgxCarrier');
const imgxV4 = require('../../download/connector/moetruyenImgxV4');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Mission 73 — Backend Security & Robustness Hardening', () => {
  const tempDirs = [];
  const origPlatform = process.platform;

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: origPlatform });
    while (tempDirs.length) {
      const d = tempDirs.pop();
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch (_) {}
    }
  });

  describe('cookieExtractFeedback hardening', () => {
    test('buildCookieExtractFeedback handles non-finite cookieCount and sanitizes/caps error messages', () => {
      const fbInf = cookieFeedback.buildCookieExtractFeedback({ cookieCount: Infinity });
      expect(fbInf.type).toBe('error');
      expect(fbInf.title).toBe('sidebar.cookie.extractEmptyTitle');

      const fbNaN = cookieFeedback.buildCookieExtractFeedback({ cookieCount: Number.NaN });
      expect(fbNaN.type).toBe('error');

      const rawErr =
        'Bad \x1b[31merr\x1b[0m\r\n<private>secretCookie=1</private> Bearer tok123 Cookie: sid=xyz ' +
        'x'.repeat(600);
      const fbErr = cookieFeedback.buildCookieExtractFeedback({ error: rawErr });
      expect(fbErr.type).toBe('error');
      expect(fbErr.message).not.toContain('\x1b');
      expect(fbErr.message).not.toMatch(/[\r\n]/);
      expect(fbErr.message).not.toContain('secretCookie=1');
      expect(fbErr.message).not.toContain('tok123');
      expect(fbErr.message).not.toContain('sid=xyz');
      expect(fbErr.message.length).toBeLessThanOrEqual(520);
    });

    test('resolveCookieExtractTargetUrl blocks non-http(s), credentials, control chars, and private/loopback hosts', () => {
      const home = 'https://comicvn19.net/';
      expect(
        cookieFeedback.resolveCookieExtractTargetUrl('', 'javascript:alert(1)', ['comicvn'])
      ).toBe('');
      expect(
        cookieFeedback.resolveCookieExtractTargetUrl('https://other.example/ch1', 'file:///etc/passwd', ['comicvn'])
      ).toBe('');
      expect(
        cookieFeedback.resolveCookieExtractTargetUrl('https://user:pass@comicvn19.net/ch1', home, ['comicvn'])
      ).toBe(home);
      expect(
        cookieFeedback.resolveCookieExtractTargetUrl('https://comicvn19.net/ch1\r\nX: 1', home, ['comicvn'])
      ).toBe(home);
      expect(
        cookieFeedback.resolveCookieExtractTargetUrl('http://comicvn.localhost/ch1', home, ['comicvn'])
      ).toBe(home);
      expect(
        cookieFeedback.resolveCookieExtractTargetUrl('http://127.0.0.1/comicvn', home, ['127.0.0.1'])
      ).toBe(home);
      expect(
        cookieFeedback.resolveCookieExtractTargetUrl('http://169.254.169.254/comicvn', home, ['169.254'])
      ).toBe(home);
    });
  });

  describe('filterExistingPaths hardening', () => {
    test('rejects relative paths, NUL/control chars, overly long paths, symlinks, and caps scan bound', async () => {
      const dir = makeTempDir('m73-fep-');
      tempDirs.push(dir);

      const realFile = path.join(dir, 'real.cbz');
      fs.writeFileSync(realFile, 'ok');
      const linkFile = path.join(dir, 'link.cbz');
      fs.symlinkSync(realFile, linkFile);

      const res = await filterExistingPaths([
        realFile,
        linkFile,
        './package.json',
        '../etc/passwd',
        `${realFile}\0evil`,
        `${realFile}\nevil`,
        path.join(dir, 'a'.repeat(4200)),
      ]);
      expect(res).toEqual([realFile]);

      // Scan cap: 2100 empty entries followed by realFile should not scan unboundedly
      const padded = new Array(2100).fill('   ');
      padded.push(realFile);
      expect(await filterExistingPaths(padded)).toEqual([]);
    });
  });

  describe('pathCompare hardening', () => {
    test('handles null/non-string/Symbol/NUL inputs without throwing and normalizes win32 backslashes', () => {
      expect(pathCompare.pathsEqual(null, '/a')).toBe(false);
      expect(pathCompare.pathsEqual('/a', undefined)).toBe(false);
      expect(pathCompare.pathsEqual(123, '123')).toBe(false);
      expect(pathCompare.pathsEqual('/a\0b', '/a\0b')).toBe(false);
      expect(() => pathCompare.normalizeKey(Symbol('k'))).not.toThrow();
      expect(() => pathCompare.namesEqual(Symbol('a'), Symbol('b'))).not.toThrow();
      expect(() => pathCompare.displayNamesDiffer(Symbol('a'), 'a')).not.toThrow();

      Object.defineProperty(process, 'platform', { value: 'win32' });
      expect(pathCompare.pathsEqual('C:\\Foo\\\\Bar', 'c:\\foo\\bar')).toBe(true);
    });
  });

  describe('moetruyenImgxCarrier hardening', () => {
    test('handles null/invalid types safely across exports', async () => {
      expect(carrier.isPngCarrier(null)).toBe(false);
      expect(carrier.isPngCarrier(undefined)).toBe(false);
      expect(carrier.isPngCarrier(123)).toBe(false);
      expect(carrier.extractImx4Chunk(null)).toBeNull();
      expect(carrier.extractImx4Chunk('RIFF1234WEBP')).toBeNull();
      await expect(carrier.unwrapPngCarrier(null)).rejects.toThrow(/binary/i);
      await expect(carrier.unwrapPngCarrier('not-binary')).rejects.toThrow(/binary/i);
    });

    test('rejects 1-channel grayscale PNG carriers and 0-length payloads', async () => {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('sharp', () => () => ({
          raw() {
            return {
              toBuffer: async () => ({
                data: Buffer.alloc(32 * 32),
                info: { width: 32, height: 32, channels: 1 },
              }),
            };
          },
        }));
        const isolatedCarrier = require('../../download/connector/moetruyenImgxCarrier');
        const minimalPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
        await expect(isolatedCarrier.unwrapPngCarrier(minimalPng)).rejects.toThrow(/channels invalid/i);
        jest.dontMock('sharp');
      });

      // Build PNG carrier with length = 0
      const emptyPayload = Buffer.alloc(0);
      const digest = crypto.createHash('sha256').update(emptyPayload).digest();
      const lenBE = Buffer.alloc(4);
      lenBE.writeUInt32BE(0);
      const stream = Buffer.concat([
        Buffer.from(carrier.PNG_CARRIER_MARKER, 'latin1'),
        lenBE,
        digest,
      ]);
      const rgb = Buffer.alloc(16 * 16 * 3);
      stream.copy(rgb, 0);
      const zeroPng = await sharp(rgb, {
        raw: { width: 16, height: 16, channels: 3 },
      })
        .png()
        .toBuffer();
      await expect(carrier.unwrapPngCarrier(zeroPng)).rejects.toThrow(/length is invalid/i);
    });
  });

  describe('moetruyenImgxV4 hardening', () => {
    test('rejects non-binary inputs cleanly and blocks control chars in buildV4Context', async () => {
      expect(() => imgxV4.parseV4Header(null)).toThrow(/binary input invalid/i);
      expect(() => imgxV4.openV4Envelope('bad', Buffer.alloc(32), {})).toThrow(
        /binary input invalid/i
      );
      await expect(
        imgxV4.decodeImgxV4(null, { wrappedV4Key: 'x', imageId: 'a'.repeat(32) }, 'k')
      ).rejects.toThrow(/binary input invalid/i);

      expect(() => imgxV4.buildV4Context('a'.repeat(32), 'chapters/1\r\n')).toThrow(/context invalid/i);
      expect(() => imgxV4.buildV4Context('a'.repeat(32), 'chapters/1\0')).toThrow(/context invalid/i);
    });

    test('decodeV4Body validates key length, plainBytes, and body length before cipher/MAC slicing', async () => {
      const validKey = Buffer.alloc(32, 1);
      const validAad = Buffer.alloc(10, 2);

      await expect(
        imgxV4.decodeV4Body('p01', Buffer.alloc(30), Buffer.alloc(16), validAad, 2)
      ).rejects.toThrow(/key invalid/i);

      await expect(
        imgxV4.decodeV4Body('p01', Buffer.alloc(28), validKey, validAad, 0)
      ).rejects.toThrow(/size invalid/i);

      await expect(
        imgxV4.decodeV4Body('p01', Buffer.alloc(5), validKey, validAad, 16)
      ).rejects.toThrow(/payload length invalid/i);
    });
  });
});
