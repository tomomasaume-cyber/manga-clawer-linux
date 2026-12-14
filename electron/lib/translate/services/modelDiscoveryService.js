'use strict';

const axios = require('axios');
const logger = require('../../shared/logger');
const { formatProviderError } = require('../providers');
const { parseApiKeys } = require('../TranslateSettings');

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_KEY_LEN = 512;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

// Các pattern model đã bị khai tử hoặc là modality chuyên biệt không phù hợp cho dịch văn bản truyện tranh
const GEMINI_EXCLUDED_PATTERNS = /gemini-1\.5|gemini-2\.0|gemini-2\.5|tts|transcribe|audio|image|banana|lyria|robotics|computer-use|embedding|aqa|antigravity|deep-research/i;

/**
 * Lọc và chuẩn hóa danh sách model từ Google Gemini API
 * @param {Array} models
 * @returns {Array<{ id: string, name: string, description?: string }>}
 */
function filterAndFormatGeminiModels(models = []) {
  if (!Array.isArray(models)) return [];
  return models
    .filter((m) => m && typeof m === 'object' && Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
    .map((m) => {
      const cleanId = String(m.name || '').replace(/^models\//, '');
      return {
        id: cleanId,
        name: m.displayName || cleanId,
        description: m.description || '',
      };
    })
    .filter((m) => m.id && !GEMINI_EXCLUDED_PATTERNS.test(m.id))
    .sort((a, b) => {
      // Đánh trọng số ưu tiên các model đã xác thực hoạt động ổn định và có Free Tier
      const getPriority = (id) => {
        if (id === 'gemini-3.5-flash') return 100;
        if (id === 'gemini-3.5-flash-lite') return 90;
        if (id === 'gemini-3.6-flash') return 80;
        if (id === 'gemini-flash-lite-latest') return 75;
        if (id === 'gemini-3.1-flash-lite') return 70;
        if (id.includes('flash')) return 50;
        if (id.includes('gemma')) return 30;
        if (id.includes('pro')) return 20;
        return 10;
      };
      const diff = getPriority(b.id) - getPriority(a.id);
      if (diff !== 0) return diff;
      return a.id.localeCompare(b.id);
    });
}

/**
 * Lọc và chuẩn hóa danh sách model cho các engine chuẩn OpenAI / OpenRouter / DeepSeek / Local
 * @param {Array} models
 * @returns {Array<{ id: string, name: string }>}
 */
function filterAndFormatOpenAiModels(models = []) {
  if (!Array.isArray(models)) return [];
  const excludedPatterns = /dall-e|whisper|tts|embedding|embed|moderation|babbage|davinci|audio|realtime/i;
  return models
    .filter((m) => typeof m === 'string' || (m && typeof m === 'object'))
    .map((m) => (typeof m === 'string' ? { id: m, name: m } : { id: m.id, name: m.id }))
    .filter((m) => typeof m.id === 'string' && m.id && !excludedPatterns.test(m.id))
    .sort((a, b) => a.id.localeCompare(b.id));
}

function isBlockedMetadataOrUnspecifiedHost(hostname) {
  let h = String(hostname || '').trim().toLowerCase();
  if (!h) return true;
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (
    h === '0.0.0.0' ||
    h === '::' ||
    h === '0:0:0:0:0:0:0:0' ||
    h === 'metadata.google.internal' ||
    h === 'metadata.goog' ||
    h === 'metadata.azure.internal' ||
    h === '100.100.100.200'
  ) {
    return true;
  }
  if (h.startsWith('169.254.') || /^fe[89ab][0-9a-f]?:/i.test(h)) return true;
  if (h.startsWith('::ffff:')) {
    const rest = h.slice(7);
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(rest)) {
      return rest === '0.0.0.0' || rest.startsWith('169.254.') || rest === '100.100.100.200';
    }
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(rest);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      const a = (hi >> 8) & 0xff;
      const b = hi & 0xff;
      const c = (lo >> 8) & 0xff;
      const d = lo & 0xff;
      if ((a === 169 && b === 254) || (a === 0 && b === 0 && c === 0 && d === 0) || (a === 100 && b === 100 && c === 100 && d === 200)) {
        return true;
      }
    }
  }
  return false;
}

function validateCustomBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || CONTROL_CHAR_RE.test(rawUrl)) {
    return { valid: false, error: 'Base URL không hợp lệ' };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { valid: false, error: 'Base URL không hợp lệ' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, error: `Giao thức Base URL không được hỗ trợ: ${parsed.protocol}` };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, error: 'Base URL không được chứa thông tin đăng nhập nhúng' };
  }
  if (isBlockedMetadataOrUnspecifiedHost(parsed.hostname)) {
    return { valid: false, error: 'Base URL trỏ đến địa chỉ metadata nội bộ không được phép' };
  }
  return { valid: true };
}

function parseValidKeys(credential) {
  if (Array.isArray(credential)) {
    return credential
      .filter((k) => typeof k === 'string' && !CONTROL_CHAR_RE.test(k))
      .map((k) => k.trim())
      .filter((k) => Boolean(k) && k.length <= MAX_KEY_LEN);
  }
  return parseApiKeys(credential).filter((k) => !CONTROL_CHAR_RE.test(k) && k.length <= MAX_KEY_LEN);
}

function redactKeyFromText(text, extraKey = '') {
  let out = String(text || '')
    .replace(/([?&]key=)[^&\s'"]+/gi, '$1[REDACTED]')
    .replace(/(Bearer\s+)\S+/gi, '$1[REDACTED]')
    .replace(/(x-api-key\s*[:=]?\s*)\S+/gi, '$1[REDACTED]');
  if (extraKey && typeof extraKey === 'string') {
    out = out.split(extraKey).join('[REDACTED]');
    const encoded = encodeURIComponent(extraKey);
    if (encoded && encoded !== extraKey) {
      out = out.split(encoded).join('[REDACTED]');
    }
  }
  return out;
}

/**
 * Truy vấn danh sách model khả dụng từ API nhà cung cấp
 * @param {Object} config
 * @param {string} [config.id] - ID nhà cung cấp (gemini, openai, deepseek, ...)
 * @param {string} [config.type] - Loại provider (gemini, claude, openai_compatible, local, ...)
 * @param {string} [config.credential] - API key hoặc danh sách key
 * @param {string} [config.baseUrl] - Base URL tùy chỉnh
 * @returns {Promise<{ success: boolean, models: Array<{ id: string, name: string }>, error?: string }>}
 */
async function fetchAvailableModels(config = {}) {
  const safeConfig = config && typeof config === 'object' ? config : {};
  const { id, type, credential, baseUrl } = safeConfig;
  const keys = parseValidKeys(credential);
  const apiKey = keys[0] || '';

  const isNoKeyRequired = id === 'openrouter' || id === 'ollama' || id === 'lmstudio' || type === 'local';
  if (!apiKey && !isNoKeyRequired) {
    return { success: false, error: 'Chưa có API key để kiểm tra danh sách model', models: [] };
  }

  try {
    if (id === 'gemini' || type === 'gemini') {
      const url = `${GEMINI_API_BASE}/models?key=${encodeURIComponent(apiKey)}`;
      const res = await axios.get(url, {
        timeout: 15_000,
        maxRedirects: 0,
        maxContentLength: MAX_RESPONSE_BYTES,
      });
      const rawModels = res.data?.models || [];
      const models = filterAndFormatGeminiModels(rawModels);
      return { success: true, models };
    }

    if (id === 'claude' || type === 'claude') {
      const url = 'https://api.anthropic.com/v1/models';
      const res = await axios.get(url, {
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        timeout: 15_000,
        maxRedirects: 0,
        maxContentLength: MAX_RESPONSE_BYTES,
      });
      const rawModels = Array.isArray(res.data?.data) ? res.data.data : [];
      const models = rawModels
        .filter((m) => m && typeof m === 'object' && m.id)
        .map((m) => ({
          id: m.id,
          name: m.display_name || m.id,
        }));
      return { success: true, models };
    }

    // OpenAI, DeepSeek, OpenRouter & OpenAI-compatible
    let targetBase = baseUrl;
    if (targetBase) {
      const check = validateCustomBaseUrl(targetBase);
      if (!check.valid) {
        return { success: false, error: check.error, models: [] };
      }
      targetBase = targetBase.trim();
    }
    if (!targetBase) {
      if (id === 'openai') targetBase = 'https://api.openai.com/v1';
      else if (id === 'deepseek') targetBase = 'https://api.deepseek.com';
      else if (id === 'openrouter') targetBase = 'https://openrouter.ai/api/v1';
      else if (id === 'ollama') targetBase = 'http://localhost:11434/v1';
      else if (id === 'lmstudio') targetBase = 'http://localhost:1234/v1';
      else targetBase = 'https://api.openai.com/v1';
    }
    const cleanBase = targetBase.replace(/\/+$/, '');
    const url = cleanBase.endsWith('/models') ? cleanBase : `${cleanBase}/models`;

    const res = await axios.get(url, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      timeout: 15_000,
      maxRedirects: 0,
      maxContentLength: MAX_RESPONSE_BYTES,
    });
    const rawData = res.data?.data || res.data || [];
    const models = filterAndFormatOpenAiModels(Array.isArray(rawData) ? rawData : []);
    return { success: true, models };
  } catch (err) {
    if (err && typeof err.message === 'string') {
      err.message = redactKeyFromText(err.message, apiKey);
    }
    if (err?.config && typeof err.config.url === 'string') {
      err.config.url = redactKeyFromText(err.config.url, apiKey);
    }
    logger.warn(`[modelDiscoveryService] Failed to fetch models for ${id}:`, redactKeyFromText(err.message, apiKey));
    return {
      success: false,
      error: redactKeyFromText(formatProviderError(err, { provider: id }), apiKey),
      models: [],
    };
  }
}

module.exports = {
  fetchAvailableModels,
  filterAndFormatGeminiModels,
  filterAndFormatOpenAiModels,
};
