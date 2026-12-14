'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const axios = require('axios');
const { ModelManager } = require('../../translate/ModelManager');
const { loadTextEpubFromFilePath, readSpineItem } = require('../../reader/loaders/loadTextEpub');

describe('ModelManager security hardening', () => {
  let tmpDir;
  let modelsRoot;
  let keepSiblingDir;
  let mm;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-sec-'));
    modelsRoot = path.join(tmpDir, 'models');
    keepSiblingDir = path.join(tmpDir, 'keep-me');
    fs.mkdirSync(modelsRoot, { recursive: true });
    fs.mkdirSync(keepSiblingDir, { recursive: true });
    fs.writeFileSync(path.join(keepSiblingDir, 'important.txt'), 'keep');
    mm = new ModelManager(modelsRoot);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects arbitrary/traversal/unknown/prototype modelIds in deleteModel without deleting sibling dirs', async () => {
    for (const badId of ['../keep-me', '..', 'unknown-id', 'toString', 'constructor', null, '']) {
      await expect(mm.deleteModel(badId)).rejects.toThrow(/Unknown model/i);
    }

    expect(fs.existsSync(keepSiblingDir)).toBe(true);
    expect(fs.existsSync(path.join(keepSiblingDir, 'important.txt'))).toBe(true);
    expect(fs.existsSync(modelsRoot)).toBe(true);
  });

  it('deletes only the registered canonical model directory for direct id and alias', async () => {
    const detectorDir = path.join(modelsRoot, 'comic-text-detector');
    fs.mkdirSync(detectorDir, { recursive: true });
    fs.writeFileSync(path.join(detectorDir, 'detector.onnx'), 'mock');

    await mm.deleteModel('koharu-rf-detr');
    expect(fs.existsSync(detectorDir)).toBe(false);
    expect(fs.existsSync(modelsRoot)).toBe(true);

    fs.mkdirSync(detectorDir, { recursive: true });
    await mm.deleteModel('comic-text-detector');
    expect(fs.existsSync(detectorDir)).toBe(false);
  });

  it('uses prototype-safe registry lookups and rejects filename traversal in getModelPath', async () => {
    for (const protoKey of ['toString', 'constructor', '__proto__', null]) {
      expect(mm.isModelInstalled(protoKey)).toBe(false);
      expect(mm.getModelInfo(protoKey)).toBeNull();
      expect(() => mm.getModelPath(protoKey)).toThrow(/Unknown model/i);
      expect(() => mm.getModelPaths(protoKey)).toThrow(/Unknown model/i);
    }

    await expect(mm.downloadModel('../escape')).rejects.toThrow(/Unknown model/i);
    await expect(mm.importModelFile('toString', '/tmp/fake.onnx')).rejects.toThrow();

    expect(() => mm.getModelPath('comic-text-detector', '../../outside.onnx')).toThrow(
      /Invalid model filename/i
    );
    expect(() => mm.getModelPath('comic-text-detector', 'dir/file.onnx')).toThrow(
      /Invalid model filename/i
    );
  });

  it('handles stream error during _executeDownloadModel cleanly and removes temp file', async () => {
    const spy = jest.spyOn(axios, 'get').mockImplementationOnce(async () => {
      const dataStream = new EventEmitter();
      dataStream.pipe = () => {
        dataStream.emit('error', new Error('network pipe broken'));
      };
      dataStream.destroy = jest.fn();
      return {
        headers: { 'content-length': '100' },
        data: dataStream,
      };
    });

    await expect(mm.downloadModel('comic-text-detector')).rejects.toThrow(/network pipe broken/i);
    spy.mockRestore();

    const modelDir = path.join(modelsRoot, 'comic-text-detector');
    const files = fs.existsSync(modelDir) ? fs.readdirSync(modelDir) : [];
    expect(files.some((f) => f.includes('.tmp'))).toBe(false);
  });
});

describe('loadTextEpub security hardening', () => {
  let tmpDir;
  let extractDir;
  let outsideSecret;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epub-sec-'));
    extractDir = path.join(tmpDir, 'extracted');
    outsideSecret = path.join(tmpDir, 'secret.txt');
    fs.mkdirSync(path.join(extractDir, 'OEBPS'), { recursive: true });
    fs.writeFileSync(path.join(extractDir, 'OEBPS', 'ch1.xhtml'), '<html><body>Chapter 1</body></html>');
    fs.writeFileSync(outsideSecret, 'TOP_SECRET_FILE');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reads legitimate spine items within extractDir', async () => {
    const direct = await readSpineItem(extractDir, 'OEBPS/ch1.xhtml');
    expect(direct.ok).toBe(true);
    expect(direct.html).toContain('Chapter 1');

    const fallback = await readSpineItem(extractDir, 'ch1.xhtml');
    expect(fallback.ok).toBe(true);
    expect(fallback.html).toContain('Chapter 1');
  });

  it('blocks traversal, absolute, NUL-byte, and symlink spineItemHref reads outside extractDir', async () => {
    for (const evilHref of [
      '../secret.txt',
      '../../secret.txt',
      '/etc/passwd',
      'OEBPS/../../secret.txt',
      'ch1\0.xhtml',
      '..\\secret.txt',
    ]) {
      const res = await readSpineItem(extractDir, evilHref);
      expect(res.ok).toBe(false);
      expect(res.html).toBeUndefined();
    }

    if (process.platform !== 'win32') {
      const symlinkPath = path.join(extractDir, 'OEBPS', 'escape.xhtml');
      fs.symlinkSync(outsideSecret, symlinkPath);
      const symRes = await readSpineItem(extractDir, 'OEBPS/escape.xhtml');
      expect(symRes.ok).toBe(false);
      expect(symRes.html).toBeUndefined();

      const symBaseRes = await readSpineItem(extractDir, 'escape.xhtml');
      expect(symBaseRes.ok).toBe(false);
    }
  });

  it('returns clean empty error for empty paths in loadTextEpubFromFilePath', async () => {
    for (const bad of ['', '   ', null, undefined]) {
      const res = await loadTextEpubFromFilePath(bad, { tempRoot: tmpDir });
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/empty|not found/i);
      expect(res.error).not.toMatch(/Not a file/i);
    }
  });
});
