const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  GDRIVE_COVER_SCHEME,
  coverFilePathToUrl,
  resolveCoverProtocolPath,
  registerGDriveCoverProtocol,
} = require('../../gdrive/gdriveCoverProtocol');

describe('gdriveCoverProtocol', () => {
  const coversDir = path.join('/tmp', 'manga-crawler-test', 'gdrive', 'covers');

  describe('coverFilePathToUrl', () => {
    test('maps drive cover path to gdrive-cover://drive/<id>.jpg preserving case', () => {
      const p = path.join(coversDir, 'drive', '1AbCdEfGhIjK.jpg');
      expect(coverFilePathToUrl(coversDir, p)).toBe(`${GDRIVE_COVER_SCHEME}://drive/1AbCdEfGhIjK.jpg`);
    });

    test('maps catalog cover path to gdrive-cover://catalog/<catalogId>/<seriesId>.jpg', () => {
      const p = path.join(coversDir, 'catalog-cat_1234567890abcdef', 'seriesAbc123.jpg');
      expect(coverFilePathToUrl(coversDir, p)).toBe(
        `${GDRIVE_COVER_SCHEME}://catalog/cat_1234567890abcdef/seriesAbc123.jpg`
      );
    });

    test('returns null for invalid, missing, outside, or non-jpg paths', () => {
      expect(coverFilePathToUrl(coversDir, null)).toBeNull();
      expect(coverFilePathToUrl(coversDir, '')).toBeNull();
      expect(coverFilePathToUrl(null, path.join(coversDir, 'drive', '1AbC.jpg'))).toBeNull();
      expect(coverFilePathToUrl(coversDir, path.join('/etc', 'passwd'))).toBeNull();
      expect(coverFilePathToUrl(coversDir, path.join(coversDir, 'drive', '..', 'secret.jpg'))).toBeNull();
      expect(coverFilePathToUrl(coversDir, path.join(coversDir, 'drive', '1AbC.png'))).toBeNull();
      expect(coverFilePathToUrl(coversDir, path.join(coversDir, 'other', '1AbC.jpg'))).toBeNull();
      expect(coverFilePathToUrl(coversDir, path.join(coversDir, 'drive', 'bad id!.jpg'))).toBeNull();
    });
  });

  describe('resolveCoverProtocolPath', () => {
    test('resolves drive cover URL preserving case', () => {
      expect(resolveCoverProtocolPath(coversDir, 'gdrive-cover://drive/1AbCdEfGhIjK.jpg')).toBe(
        path.resolve(coversDir, 'drive', '1AbCdEfGhIjK.jpg')
      );
    });

    test('resolves catalog cover URL', () => {
      expect(
        resolveCoverProtocolPath(coversDir, 'gdrive-cover://catalog/cat_1234567890abcdef/seriesAbc123.jpg')
      ).toBe(path.resolve(coversDir, 'catalog-cat_1234567890abcdef', 'seriesAbc123.jpg'));
    });

    test('rejects traversal, wrong protocol, wrong host, extra segments, non-jpg, and invalid IDs', () => {
      const badUrls = [
        'file:///etc/passwd',
        'https://drive/1AbC.jpg',
        'gdrive-cover://unknown/1AbC.jpg',
        'gdrive-cover://drive/../secret.jpg',
        'gdrive-cover://drive/%2e%2e/secret.jpg',
        'gdrive-cover://drive/a/b.jpg',
        'gdrive-cover://drive/1AbC.png',
        'gdrive-cover://catalog/cat_1/series_1/extra.jpg',
        'gdrive-cover://catalog/../series_1.jpg',
        'gdrive-cover://drive/bad%20id.jpg',
        'not-a-url',
      ];
      for (const u of badUrls) {
        expect(resolveCoverProtocolPath(coversDir, u)).toBeNull();
      }
    });
  });

  describe('registerGDriveCoverProtocol', () => {
    let dir;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gdcov-'));
      fs.mkdirSync(path.join(dir, 'drive'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'drive', '1AbCdEf.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    });
    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    test('registers handler and serves 200 JPEG, 404 on ENOENT, and 403 on traversal/invalid URL', async () => {
      let registeredScheme = null;
      let registeredHandler = null;
      const protocol = {
        handle: jest.fn((scheme, handler) => {
          registeredScheme = scheme;
          registeredHandler = handler;
        }),
      };
      registerGDriveCoverProtocol({ protocol, coversDir: dir });
      expect(registeredScheme).toBe(GDRIVE_COVER_SCHEME);
      expect(typeof registeredHandler).toBe('function');

      const okRes = await registeredHandler({ url: 'gdrive-cover://drive/1AbCdEf.jpg' });
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get('Content-Type')).toBe('image/jpeg');
      const buf = Buffer.from(await okRes.arrayBuffer());
      expect(buf).toEqual(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

      const missingRes = await registeredHandler({ url: 'gdrive-cover://drive/MissingId.jpg' });
      expect(missingRes.status).toBe(404);

      const forbiddenRes = await registeredHandler({ url: 'gdrive-cover://drive/%2e%2e/secret.jpg' });
      expect(forbiddenRes.status).toBe(403);
    });
  });
});
