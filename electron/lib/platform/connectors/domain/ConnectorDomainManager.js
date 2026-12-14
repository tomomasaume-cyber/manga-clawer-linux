/**
 * Centralized Dynamic Domain Manager for Connectors.
 * Tracks active domains, resolves relative URLs, handles automatic redirect updates,
 * and performs numeric domain probing when sites rotate numbers.
 */
'use strict';

const logger = require('../../../shared/logger');

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SITE_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const MAX_URL_LENGTH = 2048;
const MAX_DOMAIN_INPUT_LENGTH = 512;

function isValidSiteId(raw) {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed || FORBIDDEN_KEYS.has(trimmed)) return false;
  return SITE_ID_RE.test(trimmed);
}

function parseIpv4Octets(hostname) {
  const parts = hostname.split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    octets.push(n);
  }
  return octets;
}

function isBlockedIpv4Octets(octets) {
  if (!octets) return false;
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

function isBlockedHost(hostname) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === 'metadata.google.internal' || host === 'metadata.goog') return true;
  const v4 = parseIpv4Octets(host);
  if (v4) return isBlockedIpv4Octets(v4);
  if (host === '::1' || host === '::' || host === '0:0:0:0:0:0:0:1' || host === '0:0:0:0:0:0:0:0') {
    return true;
  }
  if (/^f[cd][0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)) {
    return true;
  }
  if (host.startsWith('::ffff:')) {
    const tail = host.slice('::ffff:'.length);
    const mappedV4 = parseIpv4Octets(tail);
    if (mappedV4) return isBlockedIpv4Octets(mappedV4);
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(tail);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      return isBlockedIpv4Octets([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
    }
    return true;
  }
  return false;
}

function isSafePublicHttpUrl(raw) {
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
  if (isBlockedHost(parsed.hostname)) return false;
  return true;
}

function normalizeDomain(domain) {
  if (typeof domain !== 'string' || CONTROL_CHAR_RE.test(domain)) return '';
  let d = domain.trim();
  if (!d || d.length > MAX_DOMAIN_INPUT_LENGTH) return '';
  if (SCHEME_PREFIX_RE.test(d)) {
    if (!/^https?:\/\//i.test(d)) return '';
  } else {
    d = `https://${d}`;
  }
  let parsed;
  try {
    parsed = new URL(d);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (parsed.username || parsed.password) return '';
  if (isBlockedHost(parsed.hostname)) return '';
  return `${parsed.origin}/`;
}

class ConnectorDomainManager {
  constructor() {
    this._activeDomains = new Map();
    this._patterns = new Map();
  }

  /**
   * Get active domain for a site, fallback to provided fallback or connector default.
   * @param {string} siteId
   * @param {string} [fallbackDomain]
   * @returns {string} Fully qualified domain ending with /
   */
  getDomain(siteId, fallbackDomain = '') {
    if (!isValidSiteId(siteId)) {
      return normalizeDomain(fallbackDomain);
    }
    const key = siteId.trim().toLowerCase();
    if (this._activeDomains.has(key)) {
      return this._activeDomains.get(key);
    }
    return normalizeDomain(fallbackDomain);
  }

  /**
   * Set/update active domain for a site.
   * @param {string} siteId
   * @param {string} newDomain
   */
  setDomain(siteId, newDomain) {
    if (!isValidSiteId(siteId) || !newDomain) return;
    const normalized = normalizeDomain(newDomain);
    if (!normalized) return;
    const key = siteId.trim().toLowerCase();
    const old = this._activeDomains.get(key);
    if (old !== normalized) {
      this._activeDomains.set(key, normalized);
      logger.info(`[ConnectorDomainManager] Cập nhật domain cho ${key}: ${old || '(default)'} -> ${normalized}`);
    }
  }

  /**
   * Resolve a relative path or return an absolute URL against active domain.
   * @param {string} siteId
   * @param {string} pathOrUrl
   * @param {string} [fallbackDomain]
   * @returns {string}
   */
  resolveUrl(siteId, pathOrUrl, fallbackDomain = '') {
    if (typeof pathOrUrl !== 'string' || CONTROL_CHAR_RE.test(pathOrUrl)) return '';
    const trimmed = pathOrUrl.trim();
    if (!trimmed || trimmed.length > MAX_URL_LENGTH) return '';
    if (trimmed.startsWith('//')) {
      return isSafePublicHttpUrl(`https:${trimmed}`) ? trimmed : '';
    }
    if (trimmed.startsWith('/')) {
      const base = this.getDomain(siteId, fallbackDomain);
      if (!base) return trimmed;
      const cleanBase = base.endsWith('/') ? base.slice(0, -1) : base;
      return `${cleanBase}${trimmed}`;
    }
    return isSafePublicHttpUrl(trimmed) ? trimmed : '';
  }

  /**
   * Register a numeric pattern for a site (e.g. /^(https?:\/\/(?:www\.)?luottruyen)(\d+)(\.com\/?)$/i).
   * @param {string} siteId
   * @param {RegExp} pattern
   */
  registerPattern(siteId, pattern) {
    if (!isValidSiteId(siteId) || !(pattern instanceof RegExp)) return;
    this._patterns.set(siteId.trim().toLowerCase(), pattern);
  }

  /**
   * Probe candidate domains ($N+1, $N+2) when a domain encounters network/DNS failure.
   * @param {string} siteId
   * @param {string} currentDomain
   * @param {Function} [fetcher] Optional custom fetcher for testing: async (url) => ({ ok, status })
   * @returns {Promise<string | null>} The new working domain or null if probing failed
   */
  async probeNewDomain(siteId, currentDomain, fetcher = null) {
    if (!isValidSiteId(siteId)) return null;
    const key = siteId.trim().toLowerCase();
    const pattern = this._patterns.get(key);
    if (!pattern) return null;

    const domainToTest = currentDomain || this.getDomain(key);
    if (typeof domainToTest !== 'string' || CONTROL_CHAR_RE.test(domainToTest) || domainToTest.length > MAX_DOMAIN_INPUT_LENGTH) {
      return null;
    }
    const match = pattern.exec(domainToTest);
    if (!match || match.length < 4) return null;

    const prefix = match[1];
    const currentNum = parseInt(match[2], 10);
    const suffix = match[3];
    if (!Number.isInteger(currentNum) || currentNum < 0 || currentNum >= 1e9) return null;

    const candidates = [currentNum + 1, currentNum + 2];

    const probeFn = fetcher || (async (probeUrl) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2500);
      try {
        const res = await fetch(probeUrl, {
          method: 'GET',
          headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
          signal: controller.signal,
          redirect: 'follow',
        });
        return { ok: res.ok, status: res.status };
      } catch {
        return { ok: false, status: 0 };
      } finally {
        clearTimeout(timer);
      }
    });

    for (const num of candidates) {
      const candidateUrl = normalizeDomain(`${prefix}${num}${suffix}`);
      if (!candidateUrl) continue;
      try {
        const res = await probeFn(candidateUrl);
        if (res && res.ok) {
          logger.info(`[ConnectorDomainManager] Dò thành công domain mới cho ${siteId}: ${candidateUrl}`);
          this.setDomain(key, candidateUrl);
          return candidateUrl;
        }
      } catch (err) {
        logger.debug(`[ConnectorDomainManager] Thử domain ${candidateUrl} thất bại: ${err?.message || err}`);
      }
    }

    return null;
  }
}

const connectorDomainManager = new ConnectorDomainManager();

// Register known default patterns for frequent rebranders
connectorDomainManager.registerPattern('luottruyen', /^(https?:\/\/(?:www\.)?luottruyen)(\d+)(\.com\/?)$/i);
connectorDomainManager.registerPattern('toptruyenzone2', /^(https?:\/\/(?:www\.)?toptruyenzone)(\d+)(\.com\/?)$/i);
connectorDomainManager.registerPattern('comicvn', /^(https?:\/\/(?:www\.)?comicvn)(\d+)(\.net\/?)$/i);
connectorDomainManager.registerPattern('nettruyenviet', /^(https?:\/\/(?:www\.)?nettruyenviet)(\d+)(\.com\/?)$/i);
connectorDomainManager.registerPattern('manhwatv', /^(https?:\/\/(?:www\.)?manhwatv)(\d+)(\.com\/?)$/i);
connectorDomainManager.registerPattern('zettruyen', /^(https?:\/\/(?:www\.)?zettruyen)(\d+)(\.com\/?)$/i);

module.exports = {
  ConnectorDomainManager,
  connectorDomainManager,
};
