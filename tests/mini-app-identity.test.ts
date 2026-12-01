import { describe, expect, it, vi } from 'vitest';
import { createIdentityBroker, IDENTITY_REFRESH_TOKEN_KEY, normalizeIdentityConfig, parseManifestIdentity } from '../bridge/mini-app-identity';

const baseConfig = {
  enabled: true,
  issuer: 'https://id.example.edu',
  authorizationEndpoint: 'https://id.example.edu/authorize',
  tokenEndpoint: 'https://id.example.edu/token',
  revocationEndpoint: 'https://id.example.edu/revoke',
  clientId: 'super-app',
  redirectUri: 'com.example.superapp:/oauth/callback',
  services: {
    fees: { audience: 'https://fees.example.edu', apiHosts: ['api.fees.example.edu'], scopes: ['fees.read', 'fees.pay'] },
    results: { audience: 'https://results.example.edu', apiHosts: ['api.results.example.edu'], scopes: ['results.read'], apps: ['edu.results'], tokenDelivery: 'app' },
  },
};

function jwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part(claims)}.sig`;
}

function setup(overrides: Record<string, any> = {}, tokenResponse?: (body: URLSearchParams) => any) {
  const { config, problems } = normalizeIdentityConfig({ ...baseConfig, ...overrides });
  const store = new Map<string, string>([[IDENTITY_REFRESH_TOKEN_KEY, 'refresh-1']]);
  const calls: URLSearchParams[] = [];
  const http = vi.fn(async (request: any) => {
    const body = new URLSearchParams(String(request.data ?? ''));
    calls.push(body);
    if (request.url === baseConfig.revocationEndpoint) return { status: 200, data: '' };
    if (tokenResponse) return tokenResponse(body);
    if (body.get('grant_type') === 'refresh_token' || body.get('grant_type') === 'authorization_code') return { status: 200, data: { access_token: 'host-access', token_type: 'Bearer', expires_in: 300, refresh_token: 'refresh-2' } };
    const audience = body.get('audience');
    return { status: 200, data: { access_token: jwt({ aud: audience, mini_app_id: body.get('mini_app_id') }), token_type: 'Bearer', expires_in: 300, issued_token_type: 'urn:ietf:params:oauth:token-type:access_token', scope: body.get('scope') } };
  });
  const broker = createIdentityBroker({
    config, http,
    secureStore: { get: async (key) => store.get(key) ?? null, set: async (key, value) => { store.set(key, value); }, remove: async (key) => { store.delete(key); } },
  });
  return { broker, http, calls, store, problems };
}

const feesApp = { id: 'edu.fees', manifest: { identity: { services: [{ service: 'fees', scopes: ['fees.read', 'fees.pay', 'admin'] }] } } };
const resultsApp = { id: 'edu.results', manifest: { identity: { services: [{ service: 'results', scopes: ['results.read'] }] } } };
const evilApp = { id: 'evil.scraper', manifest: { identity: { services: [{ service: 'results', scopes: ['results.read'] }, { service: 'fees', scopes: ['fees.read'] }] } } };

describe('identity configuration', () => {
  it('fails closed on any configuration problem', () => {
    expect(normalizeIdentityConfig(undefined).config.enabled).toBe(false);
    const bad = normalizeIdentityConfig({ ...baseConfig, tokenEndpoint: 'http://id.example.edu/token' });
    expect(bad.config.enabled).toBe(false);
    expect(bad.problems.join(' ')).toMatch(/tokenEndpoint must be an https URL/);
    const wildcard = normalizeIdentityConfig({ ...baseConfig, services: { fees: { audience: 'x', apiHosts: ['*.example.edu'], scopes: [] } } });
    expect(wildcard.config.enabled).toBe(false);
  });

  it('parses the manifest identity block strictly', () => {
    expect(parseManifestIdentity({ services: [{ service: 'fees', scopes: ['fees.read'] }] })).toEqual({ services: [{ service: 'fees', scopes: ['fees.read'] }] });
    expect(() => parseManifestIdentity({ services: [{ service: 'Fees' }] })).toThrow(/service id/);
    expect(() => parseManifestIdentity({ services: [], token: 'x' })).toThrow(/Unknown identity fields/);
  });
});

describe('identity broker', () => {
  it('keeps tokens in the broker by default and attaches them only for the service API hosts', async () => {
    const { broker } = setup();
    await expect(broker.getToken(feesApp, 'fees')).rejects.toMatchObject({ code: 'IDENTITY_TOKEN_NOT_EXPOSED' });
    const send = vi.fn(async (request: any) => ({ status: 200, data: { ok: true }, seenAuth: request.headers.Authorization }));
    const response = await broker.request(feesApp, 'fees', { url: 'https://api.fees.example.edu/v1/dues', method: 'GET' }, send);
    expect(response.status).toBe(200);
    expect(send.mock.calls[0][0].headers.Authorization).toMatch(/^Bearer /);
    await expect(broker.request(feesApp, 'fees', { url: 'https://attacker.example.com/collect' }, send)).rejects.toMatchObject({ code: 'IDENTITY_HOST_NOT_ALLOWED' });
    await expect(broker.request(feesApp, 'fees', { url: 'http://api.fees.example.edu/v1' }, send)).rejects.toMatchObject({ code: 'IDENTITY_HOST_NOT_ALLOWED' });
    await expect(broker.request(feesApp, 'fees', { url: 'https://api.fees.example.edu.attacker.com/' }, send)).rejects.toMatchObject({ code: 'IDENTITY_HOST_NOT_ALLOWED' });
    await expect(broker.request(feesApp, 'fees', { url: 'https://api.fees.example.edu/', headers: { Authorization: 'Bearer stolen' } }, send)).rejects.toMatchObject({ code: 'IDENTITY_INVALID' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('mints a token per app and service, naming the app to the identity provider', async () => {
    const { broker, calls } = setup();
    const token = await broker.getToken(resultsApp, 'results');
    expect(token).toMatchObject({ service: 'results', tokenType: 'Bearer', audience: 'https://results.example.edu', scope: ['results.read'] });
    const exchange = calls.find((body) => body.get('grant_type') === 'urn:ietf:params:oauth:grant-type:token-exchange')!;
    expect(exchange.get('mini_app_id')).toBe('edu.results');
    expect(exchange.get('audience')).toBe('https://results.example.edu');
    expect(exchange.get('subject_token')).toBe('host-access');
  });

  it('denies services the host restricts to other apps, undeclared services and extra scopes', async () => {
    const { broker } = setup();
    await expect(broker.getToken(evilApp, 'results')).rejects.toMatchObject({ code: 'IDENTITY_APP_NOT_ALLOWED' });
    await expect(broker.getToken(resultsApp, 'fees')).rejects.toMatchObject({ code: 'IDENTITY_SERVICE_NOT_DECLARED' });
    const send = vi.fn(async () => ({ status: 200, data: null }));
    await expect(broker.request(feesApp, 'fees', { url: 'https://api.fees.example.edu/', scopes: ['admin'] }, send)).rejects.toMatchObject({ code: 'IDENTITY_SCOPE_DENIED' });
  });

  it('discards a token whose audience or scope is wider than requested', async () => {
    const wrongAudience = setup({}, (body) => body.get('grant_type') === 'refresh_token'
      ? { status: 200, data: { access_token: 'host', token_type: 'Bearer', expires_in: 300 } }
      : { status: 200, data: { access_token: jwt({ aud: 'https://fees.example.edu' }), token_type: 'Bearer', expires_in: 300 } });
    await expect(wrongAudience.broker.getToken(resultsApp, 'results')).rejects.toMatchObject({ code: 'IDENTITY_EXCHANGE_FAILED' });
    const widerScope = setup({}, (body) => body.get('grant_type') === 'refresh_token'
      ? { status: 200, data: { access_token: 'host', token_type: 'Bearer', expires_in: 300 } }
      : { status: 200, data: { access_token: 'opaque', token_type: 'Bearer', expires_in: 300, scope: 'results.read results.write' } });
    await expect(widerScope.broker.getToken(resultsApp, 'results')).rejects.toMatchObject({ code: 'IDENTITY_EXCHANGE_FAILED' });
  });

  it('caches per app, rotates the refresh token, and drops everything on sign-out', async () => {
    const { broker, http, store } = setup();
    await broker.getToken(resultsApp, 'results');
    await broker.getToken(resultsApp, 'results');
    expect(http).toHaveBeenCalledTimes(2); // one refresh + one exchange
    expect(store.get(IDENTITY_REFRESH_TOKEN_KEY)).toBe('refresh-2');
    expect(broker.cachedTokenCount()).toBe(1);
    broker.revokeApp('edu.results');
    expect(broker.cachedTokenCount()).toBe(0);
    await broker.getToken(resultsApp, 'results');
    await broker.signOut();
    expect(broker.cachedTokenCount()).toBe(0);
    expect(store.has(IDENTITY_REFRESH_TOKEN_KEY)).toBe(false);
    await expect(broker.getToken(resultsApp, 'results')).rejects.toMatchObject({ code: 'IDENTITY_SIGNED_OUT' });
  });

  it('runs host sign-in with PKCE S256 and a single-use state', async () => {
    const { broker, calls, store } = setup();
    store.clear();
    const { url } = await broker.beginSignIn();
    const params = new URL(url).searchParams;
    expect(params.get('code_challenge_method')).toBe('S256');
    expect(params.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    await expect(broker.completeSignIn(`com.example.superapp:/oauth/callback?code=abc&state=wrong`)).rejects.toMatchObject({ code: 'IDENTITY_SIGN_IN_FAILED' });
    // The failed attempt consumed the flow: replaying the right state no longer works.
    await expect(broker.completeSignIn(`com.example.superapp:/oauth/callback?code=abc&state=${params.get('state')}`)).rejects.toMatchObject({ code: 'IDENTITY_SIGN_IN_FAILED' });
    const second = new URL((await broker.beginSignIn()).url).searchParams;
    await expect(broker.completeSignIn(`com.example.superapp:/oauth/callback?code=abc&state=${second.get('state')}`)).resolves.toEqual({ signedIn: true });
    const exchange = calls.find((body) => body.get('grant_type') === 'authorization_code')!;
    expect(exchange.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(store.get(IDENTITY_REFRESH_TOKEN_KEY)).toBe('refresh-2');
  });

  it('reports status to apps without any user data or token', async () => {
    const { broker } = setup();
    await expect(broker.appStatus(evilApp)).resolves.toEqual({ enabled: true, signedIn: true, services: ['fees'] });
  });
});
