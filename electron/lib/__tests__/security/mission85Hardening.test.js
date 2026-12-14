'use strict';

const fs = require('fs');
const path = require('path');
const axios = require('axios');

jest.mock('axios');

const ClaudeProvider = require('../../translate/providers/ClaudeProvider');
const OpenAIProvider = require('../../translate/providers/OpenAIProvider');
const DeepLProvider = require('../../translate/providers/DeepLProvider');
const GeminiProvider = require('../../translate/providers/GeminiProvider');
const OpenAICompatibleProvider = require('../../translate/providers/OpenAICompatibleProvider');

const PROVIDERS_DIR = path.resolve(__dirname, '../../translate/providers');

describe('Mission 85 — Translation Providers Hardening', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('all five provider modules declare strict mode', () => {
    for (const file of [
      'ClaudeProvider.js',
      'OpenAIProvider.js',
      'DeepLProvider.js',
      'GeminiProvider.js',
      'OpenAICompatibleProvider.js',
    ]) {
      const src = fs.readFileSync(path.join(PROVIDERS_DIR, file), 'utf8');
      expect(src.startsWith("'use strict';")).toBe(true);
    }
  });

  describe('ClaudeProvider', () => {
    test('rejects unsafe baseUrls, filters CRLF keys, enforces axios bounds, and redacts keys in errors', async () => {
      const unsafeUrls = [
        'https://api.anthropic.com\r\nX-Inject: 1',
        'https://user:pass@api.anthropic.com',
        'http://[::ffff:169.254.169.254]',
        'http://[fe80::1]',
        'http://0.0.0.0',
        'http://100.100.100.200',
        'http://metadata.goog',
      ];
      for (const badUrl of unsafeUrls) {
        const p = new ClaudeProvider({ apiKey: 'sk-ant-valid', baseUrl: badUrl });
        const conn = await p.testConnection();
        expect(conn.success).toBe(false);
        await expect(p.translate([{ index: 0, text: 'hi' }], 'en', 'vi')).rejects.toThrow();
      }
      expect(axios.post).not.toHaveBeenCalled();

      // CRLF API key filtered
      const badKeyProvider = new ClaudeProvider({ apiKey: ['sk-ant-bad\r\nEvil: 1'] });
      expect(badKeyProvider._parseKeys()).toEqual([]);
      expect((await badKeyProvider.testConnection()).success).toBe(false);
      await expect(badKeyProvider.translate([{ index: 0, text: 'hi' }], 'en', 'vi')).rejects.toThrow();

      // Valid request includes maxRedirects: 0 and byte limits + handles null region safely
      const okProvider = new ClaudeProvider({ apiKey: 'sk-ant-secret-token-xyz' });
      axios.post.mockResolvedValueOnce({
        data: { content: [{ type: 'text', text: '{"translations":[{"id":0,"text":"Xin chào"}]}' }] },
      });
      const res = await okProvider.translate([null, { index: 0, text: 'Hello' }], 'en', 'vi');
      expect(res[1]).toEqual({ index: 0, translatedText: 'Xin chào' });
      const callOpts = axios.post.mock.calls[0][2];
      expect(callOpts.maxRedirects).toBe(0);
      expect(callOpts.maxContentLength).toBeGreaterThan(0);
      expect(callOpts.maxBodyLength).toBeGreaterThan(0);

      // Error redaction in testConnection
      axios.post.mockRejectedValueOnce(new Error('Failed with x-api-key sk-ant-secret-token-xyz'));
      const connFail = await okProvider.testConnection();
      expect(connFail.success).toBe(false);
      expect(connFail.error).not.toContain('sk-ant-secret-token-xyz');
      expect(axios.post.mock.calls[1][2].maxRedirects).toBe(0);
    });
  });

  describe('OpenAIProvider', () => {
    test('filters CRLF keys, validates relative endpoint, bounds OCR, redacts errors, and avoids prototype keys', async () => {
      const badKeyProvider = new OpenAIProvider({ apiKey: ['sk-bad\r\nEvil: 1'] });
      expect(badKeyProvider._parseKeys()).toEqual([]);
      expect((await badKeyProvider.testConnection()).success).toBe(false);

      const provider = new OpenAIProvider({ apiKey: 'sk-openai-supersecret-1234' });
      await expect(provider._postWithRetry('http://evil.com/x', {})).rejects.toThrow();
      await expect(provider._postWithRetry('//evil.com/x', {})).rejects.toThrow();
      await expect(provider._postWithRetry('/chat\r\n', {})).rejects.toThrow();
      expect(axios.post).not.toHaveBeenCalled();

      // Oversized OCR image rejected before request
      const bigBuf = Buffer.alloc(20 * 1024 * 1024 + 1);
      await expect(provider.ocr(bigBuf, 'ja')).rejects.toThrow();
      expect(axios.post).not.toHaveBeenCalled();

      // axios bounds + prototype-key guard in object fallback parsing
      axios.post.mockResolvedValueOnce({
        data: {
          choices: [{
            message: {
              content: '{"__proto__":{"polluted":true},"constructor":"bad","0":"Chào"}',
            },
          }],
        },
      });
      const res = await provider.translate([{ index: 0, text: 'Hi' }], 'en', 'vi');
      expect(res).toEqual([{ index: 0, translatedText: 'Chào' }]);
      expect(Object.prototype.polluted).toBeUndefined();
      const postOpts = axios.post.mock.calls[0][2];
      expect(postOpts.maxRedirects).toBe(0);
      expect(postOpts.maxContentLength).toBeGreaterThan(0);
      expect(postOpts.maxBodyLength).toBeGreaterThan(0);

      // Secret redaction on thrown error and testConnection
      const leakErr = new Error('Authorization: Bearer sk-openai-supersecret-1234 failed');
      leakErr.response = { status: 401, data: { error: { message: 'Invalid Bearer sk-openai-supersecret-1234' } } };
      leakErr.config = { headers: { Authorization: 'Bearer sk-openai-supersecret-1234' } };
      axios.post.mockRejectedValueOnce(leakErr);
      try {
        await provider._postWithRetry('/chat/completions', {}, 1);
        throw new Error('should have thrown');
      } catch (err) {
        expect(err.message).not.toContain('sk-openai-supersecret-1234');
        expect(err.config.headers.Authorization).not.toContain('sk-openai-supersecret-1234');
      }

      axios.post.mockRejectedValueOnce(new Error('Bad Bearer sk-openai-supersecret-1234'));
      const connFail = await provider.testConnection();
      expect(connFail.success).toBe(false);
      expect(connFail.error).not.toContain('sk-openai-supersecret-1234');
    });
  });

  describe('DeepLProvider', () => {
    test('filters CRLF keys, enforces axios bounds, handles null regions, and redacts auth secrets', async () => {
      const badKeyProvider = new DeepLProvider({ apiKey: ['bad-key\r\nX-Inject: 1:fx'] });
      expect(badKeyProvider._parseKeys()).toEqual([]);
      expect((await badKeyProvider.testConnection()).success).toBe(false);

      const provider = new DeepLProvider({ apiKey: 'deepl-secret-auth-key-999:fx' });
      axios.post.mockResolvedValueOnce({
        data: { translations: [{ text: '' }, { text: 'Xin chào' }] },
      });
      const res = await provider.translate([null, { index: 0, text: 'Hello' }], 'en', 'vi');
      expect(res[1]).toEqual({ index: 0, translatedText: 'Xin chào' });
      const postOpts = axios.post.mock.calls[0][2];
      expect(postOpts.maxRedirects).toBe(0);
      expect(postOpts.maxContentLength).toBeGreaterThan(0);
      expect(postOpts.maxBodyLength).toBeGreaterThan(0);

      axios.post.mockRejectedValueOnce(new Error('Error with DeepL-Auth-Key deepl-secret-auth-key-999:fx'));
      let caughtErr = null;
      try {
        await provider.translate([{ index: 0, text: 'Hello' }], 'en', 'vi');
      } catch (err) {
        caughtErr = err;
      }
      expect(caughtErr).not.toBeNull();
      expect(caughtErr.message).not.toContain('deepl-secret-auth-key-999');

      axios.get.mockRejectedValueOnce(new Error('Leak deepl-secret-auth-key-999:fx'));
      const connFail = await provider.testConnection();
      expect(connFail.success).toBe(false);
      expect(connFail.error).not.toContain('deepl-secret-auth-key-999');
      expect(axios.get.mock.calls[0][1].maxRedirects).toBe(0);
    });
  });

  describe('GeminiProvider', () => {
    test('filters CRLF keys, sanitizes model ID, bounds OCR/batch, sets axios limits, and redacts testConnection', async () => {
      const badKeyProvider = new GeminiProvider({ apiKey: ['AIzaBad\r\nKey'] });
      expect(badKeyProvider._parseKeys()).toEqual([]);
      expect((await badKeyProvider.testConnection()).success).toBe(false);

      const traversalProvider = new GeminiProvider({
        apiKey: 'AIzaSecretConnTestKey99',
        model: '../../evil?admin=true\r\n',
      });
      axios.post.mockResolvedValueOnce({
        data: { candidates: [{ content: { parts: [{ text: '["OK"]' }] } }] },
      });
      await traversalProvider.translate([{ index: 0, text: 'hi' }], 'en', 'vi');
      const reqUrl = axios.post.mock.calls[0][0];
      expect(reqUrl).toContain('/models/gemini-3.5-flash:generateContent');
      expect(reqUrl).not.toContain('evil');
      const postConfig = axios.post.mock.calls[0][2];
      expect(postConfig.maxRedirects).toBe(0);
      expect(postConfig.maxContentLength).toBeGreaterThan(0);
      expect(postConfig.maxBodyLength).toBeGreaterThan(0);

      // Oversized OCR / invalid ocrBatch rejected
      await expect(traversalProvider.ocr(Buffer.alloc(20 * 1024 * 1024 + 1), 'ja')).rejects.toThrow();
      await expect(traversalProvider.ocrBatch([null, Buffer.from('a')], 'ja')).rejects.toThrow();
      await expect(traversalProvider.ocrBatch(new Array(65).fill(Buffer.from('a')), 'ja')).rejects.toThrow();

      // testConnection redacts API key on error and enforces maxRedirects: 0
      axios.post.mockRejectedValueOnce(
        new Error('connect error for ?key=AIzaSecretConnTestKey99'),
      );
      const connFail = await traversalProvider.testConnection();
      expect(connFail.success).toBe(false);
      expect(connFail.error).not.toContain('AIzaSecretConnTestKey99');
      expect(axios.post.mock.calls[1][2].maxRedirects).toBe(0);
    });
  });

  describe('OpenAICompatibleProvider', () => {
    test('blocks unsafe metadata/credential endpoints while allowing localhost, guards prototype SFX keys, and redacts errors', async () => {
      const localOk = new OpenAICompatibleProvider({ endpoint: 'http://localhost:11434/v1' });
      expect(localOk.requiresApiKey).toBe(false);
      const loopbackOk = new OpenAICompatibleProvider({ endpoint: 'http://127.0.0.1:11434/v1' });
      expect(loopbackOk.requiresApiKey).toBe(false);

      const unsafeEndpoints = [
        'http://localhost:11434/v1\r\nX-Inject: 1',
        'http://user:pass@localhost:11434/v1',
        'http://[::ffff:169.254.169.254]/v1',
        'http://[fe80::1]/v1',
        'http://0.0.0.0:11434/v1',
        'http://[::]:11434/v1',
        'http://100.100.100.200/v1',
        'http://metadata.goog/v1',
      ];
      for (const badEp of unsafeEndpoints) {
        const p = new OpenAICompatibleProvider({ endpoint: badEp });
        expect((await p.testConnection()).success).toBe(false);
        await expect(p.translate([{ index: 0, text: 'hi' }], 'en', 'vi')).rejects.toThrow();
      }
      expect(axios.get).not.toHaveBeenCalled();
      expect(axios.post).not.toHaveBeenCalled();

      // Prototype keys do NOT match Object.prototype methods
      expect(localOk._lookupSfxDictionary('toString')).toBeNull();
      expect(localOk._lookupSfxDictionary('constructor')).toBeNull();
      expect(localOk._lookupSfxDictionary('__proto__')).toBeNull();

      // CRLF key filtering
      const badKey = new OpenAICompatibleProvider({ apiKey: ['sk-bad\r\nEvil: 1'] });
      expect(badKey._parseKeys()).toEqual([]);

      // axios bounds + Bearer redaction in testConnection
      const remote = new OpenAICompatibleProvider({
        endpoint: 'https://api.custom.example/v1',
        apiKey: 'sk-custom-secret-777',
      });
      axios.get.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
      axios.post.mockRejectedValueOnce(new Error('Unauthorized Bearer sk-custom-secret-777'));
      const connFail = await remote.testConnection();
      expect(connFail.success).toBe(false);
      expect(connFail.error).not.toContain('sk-custom-secret-777');
      expect(axios.get.mock.calls[0][1].maxRedirects).toBe(0);
      expect(axios.post.mock.calls[0][2].maxRedirects).toBe(0);
      expect(axios.post.mock.calls[0][2].maxContentLength).toBeGreaterThan(0);
    });
  });
});
