const fs = require('fs');
const os = require('os');
const path = require('path');
const { filterExistingPaths } = require('../../library/filterExistingPaths');

describe('filterExistingPaths', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fep-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('returns only existing files and directories, preserving trimmed strings', async () => {
    const filePath = path.join(tmpDir, 'vol1.cbz');
    const subDir = path.join(tmpDir, 'extracted');
    const missingFile = path.join(tmpDir, 'missing.cbz');
    fs.writeFileSync(filePath, 'cbz');
    fs.mkdirSync(subDir);

    const result = await filterExistingPaths([`  ${filePath}  `, missingFile, subDir]);
    expect(result).toEqual([filePath, subDir]);
  });

  test('handles empty, non-array, whitespace, and duplicate inputs safely', async () => {
    const filePath = path.join(tmpDir, 'a.epub');
    fs.writeFileSync(filePath, 'epub');

    expect(await filterExistingPaths(null)).toEqual([]);
    expect(await filterExistingPaths(undefined)).toEqual([]);
    expect(await filterExistingPaths('not-an-array')).toEqual([]);
    expect(await filterExistingPaths(['', '   ', null, 123, filePath, filePath])).toEqual([filePath]);
  });

  test('caps checked paths at 200 unique entries', async () => {
    const existing = [];
    const input = [];
    for (let i = 0; i < 205; i += 1) {
      const p = path.join(tmpDir, `item-${i}.cbz`);
      if (i === 0 || i === 199 || i === 204) {
        fs.writeFileSync(p, 'x');
        if (i < 200) existing.push(p);
      }
      input.push(p);
    }

    const result = await filterExistingPaths(input);
    expect(result).toEqual(existing);
  });
});
