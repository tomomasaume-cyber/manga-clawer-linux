'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { EventEmitter } = require('events');

describe('updater security & atomic download hardening', () => {
  let tmpDir;
  let updater;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'updater-hardening-'));
    jest.resetModules();
    jest.doMock('electron', () => ({
      app: {
        getPath: (name) => (name === 'temp' ? tmpDir : tmpDir),
        getVersion: () => '3.0.57',
      },
      shell: { openPath: jest.fn() },
    }));
    updater = require('../../platform/connectors/api-clients/updater');
  });

  afterEach(() => {
    jest.dontMock('electron');
    jest.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('isTrustedGitHubUrl', () => {
    it('accepts trusted GitHub API and release CDN HTTPS URLs', () => {
      expect(updater.isTrustedGitHubUrl('https://api.github.com/repos/a/b/releases/latest')).toBe(true);
      expect(
        updater.isTrustedGitHubUrl('https://api.github.com/repos/a/b/releases/latest', { allowCdn: true })
      ).toBe(true);
      expect(
        updater.isTrustedGitHubUrl('https://github.com/org/repo/releases/download/v1.0.0/app.dmg', {
          allowCdn: true,
        })
      ).toBe(true);
      expect(
        updater.isTrustedGitHubUrl('https://objects.githubusercontent.com/github-production-release-asset/app.exe', {
          allowCdn: true,
        })
      ).toBe(true);
      expect(
        updater.isTrustedGitHubUrl('https://release-assets.githubusercontent.com/app.dmg', {
          allowCdn: true,
        })
      ).toBe(true);
      expect(
        updater.isTrustedGitHubUrl('https://github-releases.githubusercontent.com/app.dmg', {
          allowCdn: true,
        })
      ).toBe(true);
    });

    it('rejects plaintext HTTP, file://, untrusted hosts, and lookalike domains', () => {
      const blocked = [
        'http://github.com/org/repo/releases/download/v1.0.0/app.exe',
        'http://api.github.com/repos/a/b/releases/latest',
        'file:///etc/passwd',
        'https://evil.example/file.exe',
        'https://api.github.com.evil.example/releases/latest',
        'https://raw.githubusercontent.com/org/repo/main/app.exe',
        '',
        null,
        'not a url',
      ];
      for (const candidate of blocked) {
        expect(updater.isTrustedGitHubUrl(candidate, { allowCdn: false })).toBe(false);
        expect(updater.isTrustedGitHubUrl(candidate, { allowCdn: true })).toBe(false);
      }
    });
  });

  describe('resolveSafeUpdateFilePath', () => {
    const updateDir = '/tmp/manga-crawler-update';

    it('accepts single-basename installer filenames', () => {
      for (const name of [
        'Manga Crawler Setup 3.0.57.exe',
        'Manga Crawler-3.0.57-arm64.dmg',
        'app.AppImage',
        'app.deb',
      ]) {
        expect(updater.resolveSafeUpdateFilePath(updateDir, name)).toBe(path.resolve(updateDir, name));
      }
    });

    it('rejects traversal, NUL bytes, nested paths, empty strings, and disallowed extensions', () => {
      for (const bad of [
        '../../evil.exe',
        'sub/evil.exe',
        'sub\\evil.exe',
        'app\0.exe',
        '',
        '   ',
        '.',
        '..',
        'evil.bat',
        'evil.sh',
        'evil.js',
        'evil.txt',
      ]) {
        expect(() => updater.resolveSafeUpdateFilePath(updateDir, bad)).toThrow();
      }
    });
  });

  describe('checkForUpdate hardening', () => {
    function spyHttpsGet(onReq) {
      const httpsMod = require('https');
      return jest.spyOn(httpsMod, 'get').mockImplementation((url, options, cb) => {
        const callback = typeof options === 'function' ? options : cb;
        const req = new EventEmitter();
        req.destroy = jest.fn((err) => {
          if (err) req.emit('error', err);
        });
        process.nextTick(() => onReq(String(url), callback, req));
        return req;
      });
    }

    it('falls back to GITHUB_LATEST_API when customUrl is untrusted', async () => {
      const seenUrls = [];
      spyHttpsGet((url, _cb, req) => {
        seenUrls.push(url);
        req.emit('error', new Error('network blocked'));
      });

      await expect(updater.checkForUpdate('http://127.0.0.1:8080/release.json')).rejects.toThrow();
      await expect(updater.checkForUpdate('https://evil.example/release.json')).rejects.toThrow();

      expect(seenUrls).toEqual([updater.GITHUB_LATEST_API, updater.GITHUB_LATEST_API]);
    });

    it('rejects oversized release JSON responses (> 2 MB) and destroys request', async () => {
      let destroyCalled = false;
      spyHttpsGet((_url, cb, req) => {
        req.destroy.mockImplementation(() => {
          destroyCalled = true;
        });
        const res = new EventEmitter();
        res.statusCode = 200;
        res.headers = {};
        res.resume = jest.fn();
        process.nextTick(() => {
          cb(res);
          res.emit('data', 'a'.repeat(1.5 * 1024 * 1024));
          res.emit('data', 'b'.repeat(1.0 * 1024 * 1024));
        });
      });

      await expect(updater.checkForUpdate()).rejects.toThrow(/size|large|bytes/i);
      expect(destroyCalled).toBe(true);
    });

    it('rejects redirects to untrusted or plaintext http hosts', async () => {
      spyHttpsGet((_url, cb) => {
        const res = new EventEmitter();
        res.statusCode = 302;
        res.headers = { location: 'http://evil.example/release.json' };
        res.resume = jest.fn();
        process.nextTick(() => cb(res));
      });

      await expect(updater.checkForUpdate()).rejects.toThrow();
    });
  });

  describe('downloadUpdate atomic write & validation', () => {
    it('rejects untrusted URLs and path-traversal filenames', async () => {
      await expect(
        updater.downloadUpdate({
          url: 'https://evil.example/app.exe',
          filename: 'app.exe',
        })
      ).rejects.toThrow();

      await expect(
        updater.downloadUpdate({
          url: 'http://github.com/org/repo/releases/download/v1.0.0/app.exe',
          filename: 'app.exe',
        })
      ).rejects.toThrow();

      await expect(
        updater.downloadUpdate({
          url: 'https://github.com/org/repo/releases/download/v1.0.0/app.exe',
          filename: '../../outside.exe',
        })
      ).rejects.toThrow();
      expect(fs.existsSync(path.join(tmpDir, 'outside.exe'))).toBe(false);
    });

    it('writes atomically via .part temp file and cleans up temp file on error', async () => {
      const httpsMod = require('https');
      const updateDir = path.join(tmpDir, 'manga-crawler-update');
      const destFile = path.join(updateDir, 'Manga Crawler-3.0.57-arm64.dmg');

      // 1. Successful atomic download
      jest.spyOn(httpsMod, 'request').mockImplementationOnce((_opts, cb) => {
        const req = new EventEmitter();
        req.end = jest.fn(() => {
          const res = new EventEmitter();
          res.statusCode = 200;
          res.headers = { 'content-length': '11' };
          res.pipe = (out) => {
            res.emit('data', Buffer.from('dmg-payload'));
            out.end(Buffer.from('dmg-payload'));
          };
          res.resume = jest.fn();
          process.nextTick(() => cb(res));
        });
        req.destroy = jest.fn();
        return req;
      });

      const savedPath = await updater.downloadUpdate({
        url: 'https://objects.githubusercontent.com/org/repo/Manga%20Crawler-3.0.57-arm64.dmg',
        filename: 'Manga Crawler-3.0.57-arm64.dmg',
      });
      expect(savedPath).toBe(destFile);
      expect(fs.readFileSync(destFile, 'utf8')).toBe('dmg-payload');
      expect(fs.readdirSync(updateDir).some((n) => n.includes('.part'))).toBe(false);

      // 2. Failing download preserves existing file and removes .part temp file
      jest.spyOn(httpsMod, 'request').mockImplementationOnce((_opts, cb) => {
        const req = new EventEmitter();
        req.end = jest.fn(() => {
          const res = new EventEmitter();
          res.statusCode = 200;
          res.headers = {};
          res.pipe = () => {
            res.emit('error', new Error('stream drop'));
          };
          res.resume = jest.fn();
          process.nextTick(() => cb(res));
        });
        req.destroy = jest.fn();
        return req;
      });

      await expect(
        updater.downloadUpdate({
          url: 'https://objects.githubusercontent.com/org/repo/Manga%20Crawler-3.0.57-arm64.dmg',
          filename: 'Manga Crawler-3.0.57-arm64.dmg',
        })
      ).rejects.toThrow('stream drop');

      expect(fs.readFileSync(destFile, 'utf8')).toBe('dmg-payload');
      expect(fs.readdirSync(updateDir).some((n) => n.includes('.part'))).toBe(false);
    });
  });

  describe('installUpdate confinement & platform extension validation', () => {
    it('rejects files outside manga-crawler-update or with wrong extension', async () => {
      const updateDir = path.join(tmpDir, 'manga-crawler-update');
      fs.mkdirSync(updateDir, { recursive: true });
      const outsideDmg = path.join(tmpDir, 'outside.dmg');
      fs.writeFileSync(outsideDmg, 'x');
      const wrongExt = path.join(updateDir, 'bad.sh');
      fs.writeFileSync(wrongExt, '#!/bin/sh');

      await expect(updater.installUpdate('/usr/bin/sh')).rejects.toThrow();
      await expect(updater.installUpdate(outsideDmg)).rejects.toThrow();
      await expect(updater.installUpdate(wrongExt)).rejects.toThrow();
      await expect(updater.installUpdate(path.join(updateDir, 'missing.dmg'))).rejects.toThrow();

      if (process.platform === 'darwin') {
        const exeInUpdate = path.join(updateDir, 'setup.exe');
        fs.writeFileSync(exeInUpdate, 'mz');
        await expect(updater.installUpdate(exeInUpdate)).rejects.toThrow();
      }
    });
  });
});
