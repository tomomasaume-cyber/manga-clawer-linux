'use strict';

/**
 * ClaudeProvider — Anthropic Claude API cho Manga Translation.
 *
 * Hỗ trợ các mô hình Claude 3.5 Sonnet, Claude 3 Opus, Claude 3.5 Haiku.
 * Hoạt động với endpoint chính hãng https://api.anthropic.com hoặc proxy tương thích.
 */
const axios = require('axios');
const { BaseProvider } = require('./index');
const logger = require('../../shared/logger');

const ANTHROPIC_API_BASE = 'https://api.anthropic.com';
const DEFAULT_MODEL = 'claude-3-5-sonnet-20240620';
const BATCH_SIZE = 25;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_KEY_LEN = 512;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_BODY_BYTES = 10 * 1024 * 1024;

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

function validateBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || CONTROL_CHAR_RE.test(rawUrl)) {
    return { valid: false, error: 'Base URL Claude không hợp lệ' };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { valid: false, error: 'Base URL Claude không hợp lệ' };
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

class ClaudeProvider extends BaseProvider {
  constructor(config = {}) {
    super(config);
    this._activeKeyIdx = 0;
  }

  get name() { return 'Anthropic Claude'; }
  get id() { return 'claude'; }
  get type() { return 'cloud'; }
  get requiresApiKey() { return true; }
  get hasFreeOption() { return false; }
  get supportsOCR() { return true; }

  _getBaseUrl() {
    return String(this.config.baseUrl || ANTHROPIC_API_BASE).trim().replace(/\/$/, '');
  }

  _parseKeys() {
    const raw = this.config.apiKey || this.config.credential || '';
    if (Array.isArray(raw)) {
      return raw
        .filter((k) => typeof k === 'string' && !CONTROL_CHAR_RE.test(k))
        .map((k) => k.trim())
        .filter((k) => Boolean(k) && k.length <= MAX_KEY_LEN);
    }
    return String(raw)
      .split(/[\r\n,]+/)
      .map((k) => k.trim())
      .filter((k) => Boolean(k) && !CONTROL_CHAR_RE.test(k) && k.length <= MAX_KEY_LEN);
  }

  _redactSecrets(text, activeKey = '') {
    let out = String(text || '').replace(/(x-api-key\s*[:=]?\s*)\S+/gi, '$1[REDACTED]');
    const secrets = [activeKey, ...this._parseKeys()].filter(Boolean);
    for (const s of secrets) {
      out = out.split(s).join('[REDACTED]');
    }
    return out;
  }

  _getApiKey() {
    const keys = this._parseKeys();
    if (keys.length === 0) return '';
    return keys[this._activeKeyIdx % keys.length];
  }

  _rotateKey() {
    const keys = this._parseKeys();
    if (keys.length > 1) {
      this._activeKeyIdx = (this._activeKeyIdx + 1) % keys.length;
    }
  }

  _getModel() {
    return this.config.model || DEFAULT_MODEL;
  }

  _getHeaders() {
    return {
      'x-api-key': this._getApiKey(),
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    };
  }

  async translate(regions, sourceLang, targetLang, customPrompt) {
    if (!Array.isArray(regions) || regions.length === 0) return [];
    if (!this._getApiKey()) {
      throw new Error('Chưa cấu hình API Key cho Claude.');
    }
    const baseUrl = this._getBaseUrl();
    const urlCheck = validateBaseUrl(baseUrl);
    if (!urlCheck.valid) {
      throw new Error(urlCheck.error);
    }

    const langNames = { ja: 'Japanese', zh: 'Chinese', ko: 'Korean', en: 'English', vi: 'Vietnamese', auto: 'Japanese' };
    const srcName = langNames[sourceLang] || sourceLang;
    const tgtName = langNames[targetLang] || targetLang;
    const isTargetVi = !targetLang || /^(vi|vietnamese)$/i.test(targetLang);

    const systemPrompt = customPrompt || (isTargetVi ? [
      `Bạn là một dịch giả manga chuyên nghiệp hàng đầu dịch từ tiếng Nhật sang tiếng Việt.`,
      `Nhiệm vụ: Dịch TOÀN BỘ các câu thoại tiếng Nhật (${srcName}) sang tiếng Việt (${tgtName}) tự nhiên, biểu cảm, đúng văn phong manga.`,
      `QUY TẮC:`,
      `1. ĐẦU RA 100% TIẾNG VIỆT: Tuyệt đối không giữ chữ Hán, chữ Nhật, tiếng Trung hay Hàn.`,
      `2. Giữ nguyên tính cách, ngữ điệu nhân vật và vừa vặn khung thoại manga.`,
      `3. Định dạng đầu ra: JSON duy nhất có dạng:`,
      `{"translations": [{"id": <id_tương_ứng>, "text": "<câu_dịch_tiếng_Việt>"}, ...]}`,
    ].join('\n') : [
      `You are a professional manga translator translating from ${srcName} to ${tgtName}.`,
      `Return ONLY a JSON object: {"translations": [{"id": 0, "text": "..."}, ...]}.`,
    ].join('\n'));

    const allTranslations = new Map();

    const validRegions = regions.filter((r) => r && typeof r === 'object');

    for (let i = 0; i < validRegions.length; i += BATCH_SIZE) {
      const batch = validRegions.slice(i, i + BATCH_SIZE);
      const segments = batch.map((r) => ({ id: r.index, text: r.text }));

      try {
        const response = await axios.post(
          `${this._getBaseUrl()}/v1/messages`,
          {
            model: this._getModel(),
            max_tokens: 4096,
            system: systemPrompt,
            messages: [
              {
                role: 'user',
                content: `Translate these ${segments.length} dialogue segments:\n${JSON.stringify({ segments })}`,
              },
            ],
            temperature: 0.2,
          },
          {
            headers: this._getHeaders(),
            timeout: 60_000,
            maxRedirects: 0,
            maxContentLength: MAX_RESPONSE_BYTES,
            maxBodyLength: MAX_BODY_BYTES,
          }
        );

        const contentBlocks = response.data?.content || [];
        const textBlock = contentBlocks.find((b) => b.type === 'text')?.text || '';
        const cleaned = textBlock.replace(/```json/gi, '').replace(/```/g, '').trim();
        let parsed = null;
        try {
          parsed = JSON.parse(cleaned);
        } catch {
          const match = cleaned.match(/\{[\s\S]*\}/);
          if (match) {
            try {
              parsed = JSON.parse(match[0]);
            } catch {
              parsed = null;
            }
          }
        }
        const list = parsed && Array.isArray(parsed.translations) ? parsed.translations : [];

        list.forEach((item) => {
          if (item && item.id !== undefined && item.text) {
            allTranslations.set(Number(item.id), String(item.text).trim());
          }
        });
      } catch (err) {
        logger.warn(`[ClaudeProvider] Lỗi dịch batch: ${this._redactSecrets(err.message)}`);
      }
    }

    return regions.map((r) => ({
      index: r?.index,
      translatedText: (r && allTranslations.get(r.index)) || r?.text || '',
    }));
  }

  async testConnection() {
    const key = this._getApiKey();
    if (!key) {
      return { success: false, error: 'Chưa cấu hình API Key cho Claude.' };
    }
    const baseUrl = this._getBaseUrl();
    const urlCheck = validateBaseUrl(baseUrl);
    if (!urlCheck.valid) {
      return { success: false, error: urlCheck.error };
    }

    try {
      await axios.post(
        `${this._getBaseUrl()}/v1/messages`,
        {
          model: this._getModel(),
          max_tokens: 5,
          messages: [{ role: 'user', content: 'Hi' }],
        },
        {
          headers: this._getHeaders(),
          timeout: 10_000,
          maxRedirects: 0,
          maxContentLength: MAX_RESPONSE_BYTES,
          maxBodyLength: MAX_BODY_BYTES,
        }
      );
      return { success: true };
    } catch (err) {
      const { formatProviderError } = require('./index');
      return { success: false, error: this._redactSecrets(formatProviderError(err, { model: this._getModel() }), key) };
    }
  }
}

module.exports = ClaudeProvider;
