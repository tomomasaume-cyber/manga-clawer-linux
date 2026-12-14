'use strict';

/**
 * Google OAuth2 (installed app, loopback redirect) — ported from
 * televault-desktop/electron/lib/gdrive/gdriveAuth.js with the SQLite
 * dependency replaced by an injected credential store.
 */

const http = require('http');
const crypto = require('crypto');
const { URL } = require('url');

const REQUIRED_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const SCOPES = REQUIRED_SCOPE;
const ACCEPTED_SCOPES = new Set([
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/drive',
]);
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DRIVE_ABOUT_URL = 'https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)';
const AUTH_TIMEOUT_MS = 5 * 60 * 1000;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const TRUSTED_GOOGLE_API_HOSTS = new Set(['oauth2.googleapis.com', 'www.googleapis.com']);
const MAX_CREDENTIAL_LENGTH = 2048;
const MAX_TOKEN_LENGTH = 8192;
const MAX_AUTH_CODE_LENGTH = 4096;
const MAX_EMAIL_LENGTH = 320;
const MAX_STATE_LENGTH = 512;
const MAX_JSON_RESPONSE_BYTES = 1 * 1024 * 1024;
const MIN_EXPIRES_IN_SEC = 60;
const MAX_EXPIRES_IN_SEC = 30 * 24 * 3600;
const CALLBACK_SECURITY_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'",
  Connection: 'close',
};

function hasRequiredScope(scopeStr) {
  if (typeof scopeStr !== 'string') return false;
  return scopeStr.trim().split(/\s+/).some((s) => ACCEPTED_SCOPES.has(s));
}

function codedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function isValidTokenString(token) {
  return (
    typeof token === 'string'
    && !CONTROL_CHAR_RE.test(token)
    && token.trim().length > 0
    && token.length <= MAX_TOKEN_LENGTH
  );
}

function clampExpiresInSec(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 3600;
  return Math.min(MAX_EXPIRES_IN_SEC, Math.max(MIN_EXPIRES_IN_SEC, Math.floor(n)));
}

function validateCredentialValue(raw, label) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') throw new Error(`Invalid ${label}`);
  if (CONTROL_CHAR_RE.test(raw)) throw new Error(`Invalid ${label}: contains control characters`);
  const trimmed = raw.trim();
  if (trimmed.length > MAX_CREDENTIAL_LENGTH) {
    throw new Error(`Invalid ${label}: exceeds maximum length`);
  }
  return trimmed;
}

function assertTrustedGoogleUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl || CONTROL_CHAR_RE.test(rawUrl)) {
    throw new Error('Untrusted Google API URL');
  }
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error('Untrusted Google API URL');
  }
  if (
    u.protocol !== 'https:'
    || !TRUSTED_GOOGLE_API_HOSTS.has(u.hostname.toLowerCase())
    || u.username
    || u.password
  ) {
    throw new Error('Untrusted Google API URL');
  }
  return u.toString();
}

function assertLoopbackRedirectUri(rawUri) {
  if (typeof rawUri !== 'string' || !rawUri || CONTROL_CHAR_RE.test(rawUri)) {
    throw new Error('Invalid loopback redirect URI');
  }
  let u;
  try {
    u = new URL(rawUri);
  } catch {
    throw new Error('Invalid loopback redirect URI');
  }
  const host = u.hostname.toLowerCase();
  if (
    u.protocol !== 'http:'
    || (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]')
    || u.username
    || u.password
  ) {
    throw new Error('Invalid loopback redirect URI');
  }
  return u.toString();
}

async function readBoundedJson(res) {
  const lenHeader = res && res.headers && typeof res.headers.get === 'function'
    ? Number(res.headers.get('content-length'))
    : NaN;
  if (Number.isFinite(lenHeader) && lenHeader > MAX_JSON_RESPONSE_BYTES) {
    throw new Error('Google API response exceeds size limit');
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_JSON_RESPONSE_BYTES) {
    throw new Error('Google API response exceeds size limit');
  }
  return JSON.parse(text);
}

async function defaultHttpPost(url, body) {
  assertTrustedGoogleUrl(url);
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  return readBoundedJson(res);
}

async function defaultHttpGetJson(url, token) {
  assertTrustedGoogleUrl(url);
  if (!isValidTokenString(token)) {
    throw new Error('Invalid access token');
  }
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  return readBoundedJson(res);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

class GDriveAuth {
  constructor({ store, httpPost = defaultHttpPost, httpGetJson = defaultHttpGetJson, openExternal = null } = {}) {
    this.store = store;
    this.httpPost = httpPost;
    this.httpGetJson = httpGetJson;
    this.openExternal = openExternal;
    this._refreshing = null;
    this._pending = null;
  }

  get clientId() { return this.store.get('client_id'); }
  get clientSecret() { return this.store.get('client_secret'); }

  status() {
    return {
      hasCredentials: Boolean(this.clientId && this.clientSecret),
      connected: Boolean(this.store.get('refresh_token') || this.store.get('access_token')),
      email: this.store.get('email') || null,
      clientId: this.clientId || null,
    };
  }

  saveCredentials(clientId, clientSecret) {
    const id = validateCredentialValue(clientId, 'client_id');
    const secret = validateCredentialValue(clientSecret, 'client_secret');
    const changed = id !== (this.clientId || '');
    if (id) this.store.set('client_id', id); else this.store.delete('client_id');
    if (secret) this.store.set('client_secret', secret); else this.store.delete('client_secret');
    if (changed) this.disconnect();
  }

  disconnect({ keepCredentials = true } = {}) {
    if (!keepCredentials) {
      this.store.clear();
      return;
    }
    for (const k of ['access_token', 'refresh_token', 'expiry', 'email']) this.store.delete(k);
  }

  buildAuthUrl({ redirectUri, state }) {
    const safeRedirect = assertLoopbackRedirectUri(redirectUri);
    if (
      typeof state !== 'string'
      || state.length === 0
      || state.length > MAX_STATE_LENGTH
      || CONTROL_CHAR_RE.test(state)
    ) {
      throw new Error('Invalid OAuth state');
    }
    return `${AUTH_URL}?client_id=${encodeURIComponent(this.clientId || '')}`
      + `&redirect_uri=${encodeURIComponent(safeRedirect)}`
      + `&response_type=code&scope=${encodeURIComponent(SCOPES)}`
      + '&access_type=offline&prompt=select_account%20consent'
      + `&state=${encodeURIComponent(state)}`;
  }

  cancelAuthorization(reason = 'Đã hủy phiên xác thực Google Drive') {
    if (this._pending) {
      const p = this._pending;
      this._pending = null;
      p.reject(new Error(reason));
    }
  }

  async authorize() {
    if (!this.clientId || !this.clientSecret) return { ok: false, error: 'Missing client credentials' };
    if (this._pending) this.cancelAuthorization('Bắt đầu phiên xác thực mới');
    const state = crypto.randomBytes(16).toString('hex');
    const { port, code } = await this._listenForCode(state);
    code.catch(() => {});
    const redirectUri = `http://127.0.0.1:${port}`;
    const authUrl = this.buildAuthUrl({ redirectUri, state });
    try {
      if (this.openExternal) await this.openExternal(authUrl);
      const authCode = await code;
      const data = await this.httpPost(TOKEN_URL, new URLSearchParams({
        code: authCode,
        client_id: this.clientId,
        client_secret: this.clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }).toString());
      if (!data || data.error) return { ok: false, error: (data && (data.error_description || data.error)) || 'Token exchange failed' };
      if (!isValidTokenString(data.access_token)) {
        return { ok: false, error: 'Token exchange returned invalid access_token' };
      }
      if (data.refresh_token != null && data.refresh_token !== '' && !isValidTokenString(data.refresh_token)) {
        return { ok: false, error: 'Token exchange returned invalid refresh_token' };
      }
      if (data.scope != null && !hasRequiredScope(String(data.scope))) {
        this.disconnect();
        return {
          ok: false,
          code: 'GDRIVE_INSUFFICIENT_SCOPE',
          error: 'Google Drive read permission (drive.readonly) was not granted. Please reconnect and allow Drive access.',
        };
      }
      this.store.set('access_token', data.access_token);
      if (data.refresh_token) this.store.set('refresh_token', data.refresh_token);
      this.store.set('expiry', String(Date.now() + clampExpiresInSec(data.expires_in) * 1000));
      let email = null;
      try {
        const info = await this.httpGetJson(DRIVE_ABOUT_URL, data.access_token);
        const rawEmail = info && info.user && info.user.emailAddress;
        if (
          typeof rawEmail === 'string'
          && !CONTROL_CHAR_RE.test(rawEmail)
          && rawEmail.trim().length > 0
          && rawEmail.trim().length <= MAX_EMAIL_LENGTH
        ) {
          email = rawEmail.trim();
        }
      } catch {
        /* ignore */
      }
      if (email) this.store.set('email', email);
      return { ok: true, email };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    } finally {
      this.cancelAuthorization('Phiên xác thực đã kết thúc');
    }
  }

  async getValidToken() {
    const token = this.store.get('access_token');
    const expiry = Number(this.store.get('expiry')) || 0;
    if (isValidTokenString(token) && expiry > Date.now() + 60_000) return token;
    if (!this._refreshing) {
      this._refreshing = this._refresh().finally(() => { this._refreshing = null; });
    }
    return this._refreshing;
  }

  async _refresh() {
    const refreshToken = this.store.get('refresh_token');
    if (!this.clientId || !this.clientSecret || !refreshToken) {
      throw codedError('GDRIVE_NOT_CONNECTED', 'Google Drive chưa được kết nối');
    }
    const data = await this.httpPost(TOKEN_URL, new URLSearchParams({
      client_id: this.clientId,
      client_secret: this.clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }).toString());
    if (!data || data.error) {
      if (data && data.error === 'invalid_grant') this.disconnect();
      throw codedError('GDRIVE_AUTH_FAILED', `Token refresh failed: ${(data && (data.error_description || data.error)) || 'unknown'}`);
    }
    if (!isValidTokenString(data.access_token)) {
      throw codedError('GDRIVE_AUTH_FAILED', 'Token refresh returned invalid access_token');
    }
    if (data.refresh_token != null && data.refresh_token !== '' && !isValidTokenString(data.refresh_token)) {
      throw codedError('GDRIVE_AUTH_FAILED', 'Token refresh returned invalid refresh_token');
    }
    if (data.scope != null && !hasRequiredScope(String(data.scope))) {
      this.disconnect();
      throw codedError(
        'GDRIVE_INSUFFICIENT_SCOPE',
        'Google Drive read permission (drive.readonly) was not granted. Please reconnect and allow Drive access.'
      );
    }
    this.store.set('access_token', data.access_token);
    this.store.set('expiry', String(Date.now() + clampExpiresInSec(data.expires_in) * 1000));
    if (data.refresh_token) this.store.set('refresh_token', data.refresh_token);
    return data.access_token;
  }

  _listenForCode(expectedState) {
    return new Promise((resolve, reject) => {
      const server = http.createServer();
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        const { port } = server.address();
        const allowedHosts = new Set([
          `127.0.0.1:${port}`,
          `localhost:${port}`,
          `[::1]:${port}`,
        ]);
        let settled = false;
        let timer = null;
        const code = new Promise((resolveCode, rejectCode) => {
          const finish = () => {
            if (settled) return false;
            settled = true;
            clearTimeout(timer);
            try { server.close(); if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch { /* ignore */ }
            return true;
          };
          this._pending = { reject: (err) => { if (finish()) rejectCode(err); } };
          timer = setTimeout(() => { if (finish()) rejectCode(new Error('OAuth timeout — vui lòng thử lại')); }, AUTH_TIMEOUT_MS);
          if (typeof timer.unref === 'function') timer.unref();
          server.on('request', (req, res) => {
            const hostHeader = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : '';
            if (!allowedHosts.has(hostHeader)) {
              res.writeHead(403, CALLBACK_SECURITY_HEADERS);
              res.end('<html><body><h2>Forbidden</h2></body></html>');
              return;
            }
            if (req.method !== 'GET') {
              res.writeHead(405, { ...CALLBACK_SECURITY_HEADERS, Allow: 'GET' });
              res.end('<html><body><h2>Method Not Allowed</h2></body></html>');
              return;
            }
            let url;
            try {
              url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
            } catch {
              res.writeHead(400, CALLBACK_SECURITY_HEADERS);
              res.end();
              return;
            }
            if (url.pathname !== '/') {
              res.writeHead(404, CALLBACK_SECURITY_HEADERS);
              res.end();
              return;
            }
            const received = Buffer.from(url.searchParams.get('state') || '');
            const expected = Buffer.from(expectedState);
            const validState = received.length === expected.length && crypto.timingSafeEqual(received, expected);
            if (!validState) {
              res.writeHead(400, CALLBACK_SECURITY_HEADERS);
              res.end('<html><body><h2>Lỗi: OAuth state mismatch</h2></body></html>');
              if (finish()) rejectCode(new Error('OAuth state mismatch'));
              return;
            }
            const authCode = url.searchParams.get('code');
            if (authCode) {
              if (authCode.length > MAX_AUTH_CODE_LENGTH || CONTROL_CHAR_RE.test(authCode)) {
                res.writeHead(400, CALLBACK_SECURITY_HEADERS);
                res.end('<html><body><h2>Lỗi: Mã xác thực không hợp lệ</h2></body></html>');
                if (finish()) rejectCode(new Error('Invalid OAuth authorization code'));
                return;
              }
              res.writeHead(200, CALLBACK_SECURITY_HEADERS);
              res.end('<html><body><h2>Đã kết nối Google Drive! Bạn có thể đóng tab này.</h2></body></html>');
              if (finish()) resolveCode(authCode);
            } else {
              const error = url.searchParams.get('error') || 'unknown';
              res.writeHead(400, CALLBACK_SECURITY_HEADERS);
              res.end(`<html><body><h2>Lỗi: ${escapeHtml(error)}</h2></body></html>`);
              if (finish()) rejectCode(new Error(error));
            }
          });
        });
        resolve({ port, code });
      });
    });
  }
}

module.exports = { GDriveAuth, SCOPES, REQUIRED_SCOPE, hasRequiredScope, defaultHttpPost, defaultHttpGetJson };
