'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { readSpineItem } = require('../../reader/loaders/loadTextEpub');
const { completedPagesMatchDisk } = require('../../reader/loaders/loadOfflineMangaFromDisk');
const { _validateOnnxDir, _ensureOnnxCommonInExtras } = require('../../translate/pipeline/ortLoader');
const { pdfjsAssetDir } = require('../../shared/pdfjsAssets');
const { prepareKindleFiles } = require('../../export/kindle/prepareKindleFiles');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Mission 108: Remaining path containment & symlink parity hardening', () => {
  const tempRoots = [];

  afterEach(() => {
    jest.restoreAllMocks();
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop();
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  });

  test('loadTextEpub.readSpineItem allows ..-prefixed XHTML spine files inside extractDir', async () => {
    const root = makeTempDir('m108-epub-');
    tempRoots.push(root);
    const chapterFile = path.join(root, '..chapter.xhtml');
    fs.writeFileSync(chapterFile, '<html><body><p>Hello</p></body></html>', 'utf8');

    const res = await readSpineItem(root, '..chapter.xhtml');
    expect(res.ok).toBe(true);
    expect(res.html).toContain('Hello');

    const escapeRes = await readSpineItem(root, '../outside.xhtml');
    expect(escapeRes.ok).toBe(false);
  });

  test('loadOfflineMangaFromDisk.completedPagesMatchDisk allows ..-prefixed image filenames inside chapterDir', () => {
    const root = makeTempDir('m108-offline-');
    tempRoots.push(root);
    const chDir = path.join(root, 'Ch1');
    fs.mkdirSync(chDir, { recursive: true });
    fs.writeFileSync(path.join(chDir, '..001.jpg'), Buffer.from('jpg-bytes'));

    expect(
      completedPagesMatchDisk(chDir, {
        pages: [{ status: 'completed', fileName: '..001.jpg', fileSize: 9 }],
      })
    ).toBe(true);
  });

  test('ortLoader validates ..-prefixed entry files inside onnxDir and blocks symlinked node_modules in ensureOnnxCommonInExtras', () => {
    const root = makeTempDir('m108-ort-');
    tempRoots.push(root);
    const onnxDir = path.join(root, 'onnxruntime-node');
    const outsideDir = path.join(root, 'outside');
    fs.mkdirSync(onnxDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(onnxDir, '..ort-entry.js'), 'module.exports = {};');
    fs.writeFileSync(
      path.join(onnxDir, 'package.json'),
      JSON.stringify({ name: 'onnxruntime-node', main: '..ort-entry.js' })
    );

    expect(_validateOnnxDir(onnxDir)).toBe(fs.realpathSync(onnxDir));

    fs.symlinkSync(outsideDir, path.join(onnxDir, 'node_modules'), 'dir');
    expect(() => _ensureOnnxCommonInExtras(onnxDir)).not.toThrow();
    expect(fs.existsSync(path.join(outsideDir, 'onnxruntime-common'))).toBe(false);
  });

  test('pdfjsAssets.pdfjsAssetDir allows ..-prefixed folder names inside pdfjs-dist root', () => {
    const dirPath = pdfjsAssetDir('..custom_cmaps');
    expect(path.basename(dirPath)).toBe('..custom_cmaps');
    expect(() => pdfjsAssetDir('../outside')).toThrow();
  });

  test('prepareKindleFiles uses segment-safe containment check when single-part output renames', async () => {
    const root = makeTempDir('m108-kindle-');
    tempRoots.push(root);
    const baseSaveDir = path.join(root, 'library');
    const outDir = path.join(root, 'out');
    const chDir = path.join(baseSaveDir, 'Story', 'Ch1');
    fs.mkdirSync(chDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(chDir, '01.jpg'), Buffer.from('jpg'));

    const res = await prepareKindleFiles(
      {
        absoluteMangaDir: path.join(baseSaveDir, 'Story'),
        mangaTitle: '..Manga',
        chapters: [{ title: 'Ch1', folderBasename: 'Ch1' }],
        format: 'epub',
        outputDir: outDir,
      },
      {
        exportChaptersToEpub: async ({ outputDir }) => {
          const partFile = path.join(outputDir, 'part-01.epub');
          fs.writeFileSync(partFile, 'epub-data');
          return [partFile];
        },
      }
    );

    expect(res.ok).toBe(true);
    const src = fs.readFileSync(
      path.join(__dirname, '../../export/kindle/prepareKindleFiles.js'),
      'utf8'
    );
    expect(src).not.toMatch(/rel\.startsWith\(['"]\.\.['"]\)/);
  });
});
