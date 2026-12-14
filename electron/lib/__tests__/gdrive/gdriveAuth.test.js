const { GDriveAuth, SCOPES, REQUIRED_SCOPE, hasRequiredScope } = require('../../gdrive/gdriveAuth');

function memStore(init = {}) {
  const data = { ...init };
  return {
    get: (k) => (k in data ? data[k] : null),
    set: (k, v) => { data[k] = v; },
    delete: (k) => { delete data[k]; },
    clear: () => { for (const k of Object.keys(data)) delete data[k]; },
    data,
  };
}

test('status never exposes secrets', () => {
  const auth = new GDriveAuth({ store: memStore({ client_id: 'cid', client_secret: 'sec', refresh_token: 'r', email: 'a@b.c' }) });
  const st = auth.status();
  expect(st).toEqual({ hasCredentials: true, connected: true, email: 'a@b.c', clientId: 'cid' });
  expect(JSON.stringify(st)).not.toContain('sec');
});

test('getValidToken returns cached token when not expired', async () => {
  const store = memStore({ access_token: 'tok', expiry: String(Date.now() + 3600_000) });
  const httpPost = jest.fn();
  const auth = new GDriveAuth({ store, httpPost });
  await expect(auth.getValidToken()).resolves.toBe('tok');
  expect(httpPost).not.toHaveBeenCalled();
});

test('getValidToken refreshes when expired', async () => {
  const store = memStore({ client_id: 'cid', client_secret: 'sec', refresh_token: 'r', access_token: 'old', expiry: '1' });
  const httpPost = jest.fn().mockResolvedValue({ access_token: 'new', expires_in: 3600 });
  const auth = new GDriveAuth({ store, httpPost });
  await expect(auth.getValidToken()).resolves.toBe('new');
  expect(store.data.access_token).toBe('new');
  expect(httpPost.mock.calls[0][1]).toContain('grant_type=refresh_token');
});

test('concurrent refreshes are single-flight', async () => {
  const store = memStore({ client_id: 'cid', client_secret: 'sec', refresh_token: 'r', expiry: '1' });
  const httpPost = jest.fn().mockResolvedValue({ access_token: 'new', expires_in: 3600 });
  const auth = new GDriveAuth({ store, httpPost });
  await Promise.all([auth.getValidToken(), auth.getValidToken()]);
  expect(httpPost).toHaveBeenCalledTimes(1);
});

test('refresh without refresh token throws NOT_CONNECTED', async () => {
  const auth = new GDriveAuth({ store: memStore({ client_id: 'cid', client_secret: 'sec' }) });
  await expect(auth.getValidToken()).rejects.toMatchObject({ code: 'GDRIVE_NOT_CONNECTED' });
});

test('buildAuthUrl includes offline access, state and scope', () => {
  const auth = new GDriveAuth({ store: memStore({ client_id: 'cid' }) });
  const url = auth.buildAuthUrl({ redirectUri: 'http://127.0.0.1:5555', state: 'abc' });
  expect(url).toContain('access_type=offline');
  expect(url).toContain('state=abc');
  expect(url).toContain(encodeURIComponent(SCOPES));
  expect(url).toContain('client_id=cid');
});

test('disconnect keeps credentials by default', () => {
  const store = memStore({ client_id: 'cid', client_secret: 'sec', refresh_token: 'r', access_token: 'a', email: 'e' });
  const auth = new GDriveAuth({ store });
  auth.disconnect();
  expect(store.data).toEqual({ client_id: 'cid', client_secret: 'sec' });
});

test('saveCredentials trims and resets tokens when client changes', () => {
  const store = memStore({ client_id: 'old', client_secret: 'sec', refresh_token: 'r' });
  const auth = new GDriveAuth({ store });
  auth.saveCredentials(' new ', ' s2 ');
  expect(store.data.client_id).toBe('new');
  expect(store.data.client_secret).toBe('s2');
  expect(store.data.refresh_token).toBeUndefined();
});

test('SCOPES requests only drive.readonly and not userinfo.email', () => {
  expect(REQUIRED_SCOPE).toBe('https://www.googleapis.com/auth/drive.readonly');
  expect(SCOPES).toBe('https://www.googleapis.com/auth/drive.readonly');
  expect(SCOPES).not.toContain('userinfo.email');
});

test('hasRequiredScope accepts drive.readonly or drive and rejects partial scopes', () => {
  expect(hasRequiredScope('https://www.googleapis.com/auth/drive.readonly')).toBe(true);
  expect(hasRequiredScope('https://www.googleapis.com/auth/drive')).toBe(true);
  expect(hasRequiredScope('email https://www.googleapis.com/auth/drive.readonly openid')).toBe(true);
  expect(hasRequiredScope('email https://www.googleapis.com/auth/userinfo.email openid')).toBe(false);
  expect(hasRequiredScope('')).toBe(false);
  expect(hasRequiredScope(null)).toBe(false);
});

test('authorize rejects and disconnects when exchanged token lacks drive.readonly scope', async () => {
  const store = memStore({
    client_id: 'cid',
    client_secret: 'sec',
    access_token: 'old_tok',
    refresh_token: 'old_ref',
    email: 'old@b.c',
  });
  const httpPost = jest.fn().mockResolvedValue({
    access_token: 'partial_tok',
    refresh_token: 'partial_ref',
    expires_in: 3600,
    scope: 'email https://www.googleapis.com/auth/userinfo.email openid',
  });
  const httpGetJson = jest.fn();
  const auth = new GDriveAuth({
    store,
    httpPost,
    httpGetJson,
    openExternal: async (url) => {
      const u = new URL(url);
      const redirectUri = u.searchParams.get('redirect_uri');
      const state = u.searchParams.get('state');
      await fetch(`${redirectUri}?code=testcode&state=${encodeURIComponent(state)}`);
    },
  });
  const res = await auth.authorize();
  expect(res).toMatchObject({ ok: false, code: 'GDRIVE_INSUFFICIENT_SCOPE' });
  expect(httpGetJson).not.toHaveBeenCalled();
  expect(store.data).toEqual({ client_id: 'cid', client_secret: 'sec' });
});

test('authorize succeeds with drive.readonly and fetches email from drive about endpoint', async () => {
  const store = memStore({ client_id: 'cid', client_secret: 'sec' });
  const httpPost = jest.fn().mockResolvedValue({
    access_token: 'good_tok',
    refresh_token: 'good_ref',
    expires_in: 3600,
    scope: 'https://www.googleapis.com/auth/drive.readonly',
  });
  const httpGetJson = jest.fn().mockResolvedValue({
    user: { emailAddress: 'reader@example.com' },
  });
  const auth = new GDriveAuth({
    store,
    httpPost,
    httpGetJson,
    openExternal: async (url) => {
      const u = new URL(url);
      const redirectUri = u.searchParams.get('redirect_uri');
      const state = u.searchParams.get('state');
      await fetch(`${redirectUri}?code=testcode&state=${encodeURIComponent(state)}`);
    },
  });
  const res = await auth.authorize();
  expect(res).toEqual({ ok: true, email: 'reader@example.com' });
  expect(httpGetJson).toHaveBeenCalledWith(
    'https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)',
    'good_tok'
  );
  expect(store.data.access_token).toBe('good_tok');
  expect(store.data.refresh_token).toBe('good_ref');
  expect(store.data.email).toBe('reader@example.com');
});

test('refresh throws GDRIVE_INSUFFICIENT_SCOPE and disconnects if scope lacks drive.readonly', async () => {
  const store = memStore({
    client_id: 'cid',
    client_secret: 'sec',
    refresh_token: 'r',
    access_token: 'old',
    expiry: '1',
    email: 'a@b.c',
  });
  const httpPost = jest.fn().mockResolvedValue({
    access_token: 'new_partial',
    expires_in: 3600,
    scope: 'email openid',
  });
  const auth = new GDriveAuth({ store, httpPost });
  await expect(auth.getValidToken()).rejects.toMatchObject({ code: 'GDRIVE_INSUFFICIENT_SCOPE' });
  expect(store.data).toEqual({ client_id: 'cid', client_secret: 'sec' });
});
