'use strict';

const { ipcMain } = require('electron');
const logger = require('../../lib/shared/logger');
const {
  loadSettings,
  saveSettings,
  resetSettings,
  SOURCE_LANGUAGES,
  TARGET_LANGUAGES,
} = require('../../lib/translate/TranslateSettings');
const { PROVIDER_INFO, createProvider, formatProviderError } = require('../../lib/translate/providers/index');
const { fetchAvailableModels } = require('../../lib/translate/services/modelDiscoveryService');
const { removeHandlerSafe, sendToWebContentsSafe } = require('./helpers');

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const PROVIDER_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const OLLAMA_MODEL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const LOOPBACK_IPV4_RE = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const MAX_URL_LENGTH = 2048;
const MAX_STREAM_BUFFER_BYTES = 1024 * 1024;
const MAX_CONCURRENT_PULLS = 8;

function hasControlChars(raw) {
  return typeof raw === 'string' && CONTROL_CHAR_RE.test(raw);
}

function isValidProviderId(raw) {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed || FORBIDDEN_KEYS.has(trimmed)) return false;
  return PROVIDER_ID_RE.test(trimmed);
}

function isLinkLocalOrMetadataHost(hostname) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return true;
  if (host === '0.0.0.0' || host === '::' || host === '0:0:0:0:0:0:0:0') return true;
  if (host === 'metadata.google.internal' || host === 'metadata.goog') return true;
  if (host.startsWith('169.254.')) return true;
  if (/^fe[89ab][0-9a-f]:/i.test(host)) return true;
  if (host.startsWith('::ffff:')) {
    const tail = host.slice('::ffff:'.length);
    if (tail.startsWith('169.254.') || tail === '0.0.0.0') return true;
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(tail);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      const a = (hi >> 8) & 0xff;
      const b = hi & 0xff;
      const c = (lo >> 8) & 0xff;
      const d = lo & 0xff;
      if (a === 169 && b === 254) return true;
      if (a === 0 && b === 0 && c === 0 && d === 0) return true;
    }
  }
  return false;
}

function isLoopbackHost(hostname) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  if (LOOPBACK_IPV4_RE.test(host)) {
    return host.split('.').every((p) => Number(p) >= 0 && Number(p) <= 255);
  }
  return false;
}

function isSafeEndpointUrl(raw, { loopbackOnly = false } = {}) {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  if (!parsed.hostname || isLinkLocalOrMetadataHost(parsed.hostname)) return false;
  if (loopbackOnly && !isLoopbackHost(parsed.hostname)) return false;
  return true;
}

function sanitizeDeepPlainObject(val, depth = 0) {
  if (depth > 12 || val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) {
    return val.map((item) => sanitizeDeepPlainObject(item, depth + 1));
  }
  const clean = {};
  for (const key of Object.keys(val)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    clean[key] = sanitizeDeepPlainObject(val[key], depth + 1);
  }
  return clean;
}

function isValidOllamaModelName(raw) {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('..')) return false;
  return OLLAMA_MODEL_NAME_RE.test(trimmed);
}

function registerProvidersIpc(runtime) {
  const { getWebContents, disposePipeline } = runtime;

  // --- Settings ---
  removeHandlerSafe(ipcMain, 'translate:getSettings');
  ipcMain.handle('translate:getSettings', () => {
    return loadSettings();
  });

  removeHandlerSafe(ipcMain, 'translate:saveSettings');
  ipcMain.handle('translate:saveSettings', (_event, settings) => {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      return { success: false, error: 'Cấu hình không hợp lệ' };
    }
    try {
      const sanitized = sanitizeDeepPlainObject(settings);
      saveSettings(sanitized);
      disposePipeline();
      return { success: true };
    } catch (err) {
      const msg = String(err?.message || err);
      logger.error('[TranslateIPC] Failed to save settings:', msg);
      return { success: false, error: msg };
    }
  });

  removeHandlerSafe(ipcMain, 'translate:resetSettings');
  ipcMain.handle('translate:resetSettings', (_event, payload) => {
    try {
      const { keepApiKeys = true } = payload && typeof payload === 'object' ? payload : {};
      const reset = resetSettings(keepApiKeys);
      disposePipeline();
      return { success: true, settings: reset };
    } catch (err) {
      const msg = String(err?.message || err);
      logger.error('[TranslateIPC] Failed to reset settings:', msg);
      return { success: false, error: msg };
    }
  });

  removeHandlerSafe(ipcMain, 'translate:getLanguages');
  ipcMain.handle('translate:getLanguages', () => {
    return { source: SOURCE_LANGUAGES, target: TARGET_LANGUAGES };
  });

  // --- Providers ---
  removeHandlerSafe(ipcMain, 'translate:getProviders');
  ipcMain.handle('translate:getProviders', () => {
    return PROVIDER_INFO;
  });

  removeHandlerSafe(ipcMain, 'translate:testProvider');
  ipcMain.handle('translate:testProvider', async (_event, payload) => {
    const startTime = Date.now();
    const { provider: rawProvider, apiKey, endpoint, model } = payload && typeof payload === 'object' ? payload : {};
    if (!isValidProviderId(rawProvider)) {
      return { success: false, error: 'Provider không hợp lệ', latencyMs: 0 };
    }
    if (hasControlChars(apiKey) || hasControlChars(model)) {
      return { success: false, error: 'Tham số không hợp lệ', latencyMs: 0 };
    }
    if (endpoint !== undefined && endpoint !== null && endpoint !== '' && !isSafeEndpointUrl(endpoint, { loopbackOnly: false })) {
      return { success: false, error: 'Endpoint không hợp lệ', latencyMs: 0 };
    }
    const provider = rawProvider.trim();
    const cleanEndpoint = typeof endpoint === 'string' && endpoint.trim() ? endpoint.trim() : '';
    try {
      const settings = loadSettings();
      const testSettings = {
        ...settings,
        activeModel: model || settings.activeModel,
        providers: {
          ...(settings.providers || {}),
          [provider]: {
            type:
              settings.providers?.[provider]?.type ||
              (provider === 'ollama' || provider === 'lmstudio'
                ? 'local'
                : provider === 'gemini'
                ? 'gemini'
                : provider === 'claude'
                ? 'claude'
                : provider === 'deepl'
                ? 'deepl'
                : provider === 'openai'
                ? 'openai'
                : 'openai_compatible'),
            ...(settings.providers?.[provider] || {}),
            id: provider,
            credential:
              apiKey ||
              settings.providers?.[provider]?.credential ||
              (provider === 'lmstudio' ? 'lm-studio' : provider === 'ollama' ? 'ollama' : ''),
            baseUrl:
              cleanEndpoint ||
              settings.providers?.[provider]?.baseUrl ||
              (provider === 'lmstudio'
                ? 'http://localhost:1234/v1'
                : provider === 'ollama'
                ? 'http://localhost:11434/v1'
                : ''),
            defaultModel:
              model ||
              settings.providers?.[provider]?.defaultModel ||
              (provider === 'lmstudio' ? 'local-model' : provider === 'ollama' ? 'qwen2.5:7b' : ''),
          },
        },
        apiKeys: {
          ...settings.apiKeys,
          [provider]: apiKey || settings.apiKeys?.[provider],
          ...(provider === 'openai_compatible' || provider === 'ollama' || provider === 'lmstudio'
            ? {
                openaiCompatible: {
                  endpoint:
                    cleanEndpoint ||
                    settings.apiKeys?.openaiCompatible?.endpoint ||
                    (provider === 'lmstudio' ? 'http://localhost:1234/v1' : 'http://localhost:11434/v1'),
                  key:
                    apiKey ||
                    settings.apiKeys?.openaiCompatible?.key ||
                    (provider === 'lmstudio' ? 'lm-studio' : 'ollama'),
                  model:
                    model ||
                    settings.apiKeys?.openaiCompatible?.model ||
                    (provider === 'lmstudio' ? 'local-model' : 'qwen2.5:7b'),
                },
              }
            : {}),
        },
      };
      const providerInstance = createProvider(provider, testSettings);
      const res = await providerInstance.testConnection();
      return {
        ...res,
        error: res.error
          ? typeof res.error === 'string'
            ? res.error
            : formatProviderError(res.error, { model })
          : undefined,
        latencyMs: Date.now() - startTime,
      };
    } catch (err) {
      return {
        success: false,
        error: formatProviderError(err, { model }),
        latencyMs: Date.now() - startTime,
      };
    }
  });

  removeHandlerSafe(ipcMain, 'translate:testProviderConnection');
  ipcMain.handle('translate:testProviderConnection', async (_event, payload) => {
    const startTime = Date.now();
    const config = payload && typeof payload === 'object' ? payload : {};
    const { id, type, credential, baseUrl } = config;
    const model = config.defaultModel || config.model || '';
    const testId = id === undefined || id === null || id === '' ? 'test_provider' : id;
    if (!isValidProviderId(testId)) {
      return { success: false, error: 'Provider ID không hợp lệ', latencyMs: 0 };
    }
    if (hasControlChars(credential) || hasControlChars(model) || hasControlChars(type)) {
      return { success: false, error: 'Tham số không hợp lệ', latencyMs: 0 };
    }
    if (baseUrl !== undefined && baseUrl !== null && baseUrl !== '' && !isSafeEndpointUrl(baseUrl, { loopbackOnly: false })) {
      return { success: false, error: 'Endpoint không hợp lệ', latencyMs: 0 };
    }
    const cleanId = testId.trim();
    const cleanBaseUrl = typeof baseUrl === 'string' ? baseUrl.trim() : '';
    try {
      const testSettings = {
        activeModel: model,
        providers: {
          [cleanId]: {
            id: cleanId,
            type: type || 'openai_compatible',
            credential: credential || '',
            baseUrl: cleanBaseUrl,
            defaultModel: model,
            model,
          },
        },
      };
      const providerInstance = createProvider(cleanId, testSettings);
      const res = await providerInstance.testConnection();
      return {
        ...res,
        error: res.error
          ? typeof res.error === 'string'
            ? res.error
            : formatProviderError(res.error, { model })
          : undefined,
        latencyMs: Date.now() - startTime,
      };
    } catch (err) {
      return {
        success: false,
        error: formatProviderError(err, { model }),
        latencyMs: Date.now() - startTime,
      };
    }
  });

  removeHandlerSafe(ipcMain, 'translate:fetchAvailableModels');
  ipcMain.handle('translate:fetchAvailableModels', async (_event, config = {}) => {
    const safeConfig = config && typeof config === 'object' && !Array.isArray(config) ? sanitizeDeepPlainObject(config) : {};
    const ep = safeConfig.baseUrl || safeConfig.endpoint;
    if (ep !== undefined && ep !== null && ep !== '' && !isSafeEndpointUrl(ep, { loopbackOnly: false })) {
      return { success: false, models: [], error: 'Endpoint không hợp lệ' };
    }
    return await fetchAvailableModels(safeConfig);
  });

  // --- Local LLM Engine Discovery ---
  removeHandlerSafe(ipcMain, 'translate:detectLocalEngines');
  ipcMain.handle('translate:detectLocalEngines', async (_event, options = {}) => {
    const axios = require('axios');
    const safeOptions = options && typeof options === 'object' ? options : {};
    const rawCustomEndpoint = safeOptions.endpoint || safeOptions.baseUrl;
    const validCustomEndpoint =
      rawCustomEndpoint && isSafeEndpointUrl(rawCustomEndpoint, { loopbackOnly: true })
        ? rawCustomEndpoint.trim()
        : '';
    const results = {
      ollama: { online: false, endpoint: 'http://localhost:11434/v1', models: [] },
      lmstudio: { online: false, endpoint: 'http://localhost:1234/v1', models: [] },
      custom: { online: false, endpoint: validCustomEndpoint, models: [] },
      detectedModels: [],
      koharuModels: [],
      activeEngine: null,
    };

    try {
      const res = await axios.get('http://localhost:11434/api/tags', { timeout: 2000, maxRedirects: 0 });
      if (res.status === 200 && Array.isArray(res.data?.models)) {
        results.ollama.online = true;
        results.ollama.models = res.data.models.map((m) => ({
          id: m.name,
          name: m.name,
          size: m.size ? `${(m.size / (1024 * 1024 * 1024)).toFixed(1)} GB` : '',
          engine: 'Ollama',
        }));
        results.activeEngine = 'ollama';
      }
    } catch {
      try {
        const resV1 = await axios.get('http://localhost:11434/v1/models', { timeout: 2000, maxRedirects: 0 });
        if (resV1.status === 200 && Array.isArray(resV1.data?.data)) {
          results.ollama.online = true;
          results.ollama.models = resV1.data.data.map((m) => ({
            id: m.id,
            name: m.id,
            engine: 'Ollama',
          }));
          results.activeEngine = 'ollama';
        }
      } catch {}
    }

    try {
      const resLm = await axios.get('http://localhost:1234/v1/models', { timeout: 2000, maxRedirects: 0 });
      if (resLm.status === 200 && Array.isArray(resLm.data?.data)) {
        results.lmstudio.online = true;
        results.lmstudio.models = resLm.data.data.map((m) => ({
          id: m.id,
          name: m.id,
          size: 'LM Studio',
          engine: 'LM Studio',
        }));
        if (!results.activeEngine) results.activeEngine = 'lmstudio';
      }
    } catch {}

    if (validCustomEndpoint) {
      const epTrimmed = validCustomEndpoint.replace(/\/+$/, '');
      if (!epTrimmed.includes('11434') && !epTrimmed.includes('1234')) {
        try {
          const targetUrl = epTrimmed.endsWith('/v1') ? `${epTrimmed}/models` : `${epTrimmed}/v1/models`;
          const resCust = await axios.get(targetUrl, { timeout: 2000, maxRedirects: 0 });
          if (resCust.status === 200 && Array.isArray(resCust.data?.data)) {
            results.custom.online = true;
            results.custom.models = resCust.data.data.map((m) => ({
              id: m.id,
              name: m.id,
              size: 'Custom Local',
              engine: 'Custom Local',
            }));
            if (!results.activeEngine) results.activeEngine = 'custom';
          }
        } catch {}
      }
    }

    const combined = new Map();
    for (const m of results.ollama.models) {
      combined.set(m.id, { ...m, engine: 'Ollama', endpoint: 'http://localhost:11434/v1' });
    }
    for (const m of results.lmstudio.models) {
      if (!combined.has(m.id)) {
        combined.set(m.id, { ...m, engine: 'LM Studio', endpoint: 'http://localhost:1234/v1' });
      }
    }
    for (const m of results.custom.models) {
      if (!combined.has(m.id)) {
        combined.set(m.id, { ...m, engine: 'Custom Local', endpoint: validCustomEndpoint });
      }
    }

    results.detectedModels = Array.from(combined.values());
    return results;
  });

  // --- Ollama Pull & Stream Progress ---
  const activeOllamaPulls = new Map();

  removeHandlerSafe(ipcMain, 'translate:pullOllamaModel');
  ipcMain.handle('translate:pullOllamaModel', async (event, payload) => {
    const { modelName } = payload && typeof payload === 'object' ? payload : {};
    if (!isValidOllamaModelName(modelName)) {
      return { success: false, error: 'Tên model không hợp lệ' };
    }
    const trimmed = modelName.trim();
    const emitProgress = (progressPayload) => {
      sendToWebContentsSafe(getWebContents, event?.sender, 'translate:ollamaPullProgress', progressPayload);
    };

    const prevController = activeOllamaPulls.get(trimmed);
    if (prevController) {
      try {
        prevController.abort();
      } catch {
        /* ignore */
      }
      activeOllamaPulls.delete(trimmed);
    } else if (activeOllamaPulls.size >= MAX_CONCURRENT_PULLS) {
      return { success: false, error: 'Quá nhiều tiến trình tải model đang chạy đồng thời.' };
    }

    const axios = require('axios');
    const abortController = new AbortController();
    activeOllamaPulls.set(trimmed, abortController);

    try {
      const response = await axios({
        method: 'POST',
        url: 'http://localhost:11434/api/pull',
        data: { name: trimmed, stream: true },
        responseType: 'stream',
        signal: abortController.signal,
        timeout: 0,
      });

      return await new Promise((resolve) => {
        let settled = false;
        let buffer = '';
        const finish = (res) => {
          if (settled) return;
          settled = true;
          if (activeOllamaPulls.get(trimmed) === abortController) {
            activeOllamaPulls.delete(trimmed);
          }
          resolve(res);
        };

        response.data.on('data', (chunk) => {
          if (settled) return;
          buffer += chunk.toString();
          if (buffer.length > MAX_STREAM_BUFFER_BYTES) {
            try {
              abortController.abort();
            } catch {}
            try {
              response.data.destroy?.();
            } catch {}
            const msg = 'Stream buffer limit exceeded';
            emitProgress({
              modelName: trimmed,
              status: `Lỗi: ${msg}`,
              error: msg,
              done: true,
            });
            finish({ success: false, error: msg });
            return;
          }
          const lines = buffer.split('\n');
          buffer = lines.pop();

          for (const line of lines) {
            const trimmedLine = line.trim();
            if (!trimmedLine) continue;
            try {
              const data = JSON.parse(trimmedLine);
              const percent =
                data.total && data.completed
                  ? Math.min(100, Math.round((data.completed / data.total) * 100))
                  : data.status === 'success'
                  ? 100
                  : null;

              emitProgress({
                modelName: trimmed,
                status: data.status || 'Đang tải...',
                total: data.total || 0,
                completed: data.completed || 0,
                percent,
                done: data.status === 'success',
              });
            } catch {}
          }
        });

        response.data.on('end', () => {
          emitProgress({
            modelName: trimmed,
            status: 'Hoàn tất tải model!',
            percent: 100,
            done: true,
          });
          finish({ success: true, modelName: trimmed });
        });

        response.data.on('error', (err) => {
          const msg = String(err?.message || err);
          emitProgress({
            modelName: trimmed,
            status: `Lỗi: ${msg}`,
            error: msg,
            done: true,
          });
          finish({ success: false, error: msg });
        });
      });
    } catch (err) {
      if (activeOllamaPulls.get(trimmed) === abortController) {
        activeOllamaPulls.delete(trimmed);
      }
      const errorMsg = err.response?.data?.error || String(err?.message || err);
      return { success: false, error: errorMsg };
    }
  });

  removeHandlerSafe(ipcMain, 'translate:cancelOllamaPull');
  ipcMain.handle('translate:cancelOllamaPull', (_event, payload) => {
    const { modelName } = payload && typeof payload === 'object' ? payload : {};
    if (!isValidOllamaModelName(modelName)) {
      return { success: false, error: 'Tên model không hợp lệ' };
    }
    const trimmed = modelName.trim();
    if (activeOllamaPulls.has(trimmed)) {
      try {
        activeOllamaPulls.get(trimmed).abort();
        activeOllamaPulls.delete(trimmed);
        return { success: true };
      } catch (err) {
        return { success: false, error: String(err?.message || err) };
      }
    }
    return { success: false, error: 'Không tìm thấy tiến trình tải tương ứng' };
  });
}

module.exports = { registerProvidersIpc };
