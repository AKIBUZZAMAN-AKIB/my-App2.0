/**
 * Per-mini-app identity (Architecture Paper section 8, audit gap #2).
 *
 * The user signs in once, in the host (tier 1), with OAuth 2.0 authorization code + PKCE
 * (RFC 7636, RFC 9700 "OAuth 2.0 Security Best Current Practice"). The host keeps the
 * refresh token in its own secure storage, under a key no mini app can name (mini-app
 * secure storage is prefixed per app). A mini app never sees the user's session. When it
 * needs to call its own back end it asks the broker for a token for one named *service*;
 * the broker exchanges the host session for a short-lived, audience-restricted token that
 * names the mini app (RFC 8693 token exchange, or a refresh grant with an RFC 8707
 * resource indicator), and either hands that token to the app or, by default, attaches it
 * itself to requests that may only go to that service's API hosts.
 *
 * What stops one app from getting another's (or the user's whole) access:
 *  - A service must be configured by the host (app.config.json appBrowser.identity.services)
 *    AND declared by the package (manifest identity.services); the host may further pin
 *    which app ids may use it. Scopes = requested ∩ declared ∩ host-allowed.
 *  - The user consents per service under the policy key identity:<service>, decided by the
 *    native gate before this code runs.
 *  - Every exchanged token is minted for one (app, service, scopes) triple, carries the app
 *    id to the IdP (appIdParameter) so the IdP can put it in a claim, and is cached in
 *    memory only, keyed by that triple. Nothing is persisted per app.
 *  - If the IdP returns a JWT, its `aud` must name the service and `scope` must not be wider
 *    than requested; otherwise the token is discarded (defence against an IdP misconfig).
 *  - tokenDelivery "broker" (default): identity.getToken is refused; identity.request adds
 *    the Authorization header only for https URLs on the service's apiHosts, with
 *    redirects disabled, so the token never enters the mini app's process at all.
 *  - Sign-out, app removal, app disable, or revoking identity drops cached tokens at once.
 *
 * The back end remains the final authority: it must validate issuer, audience, expiry and
 * the mini-app claim on every request (see docs/MINI-APP-IDENTITY-AND-MESSAGING.md).
 */

import { isMiniAppId, isMiniAppService } from './mini-app-native-policy';

export type IdentityTokenDelivery = 'broker' | 'app';
export type IdentityServiceConfig = {
  audience: string;
  resource?: string;
  apiHosts: string[];
  scopes: string[];
  /** When set, only these mini-app ids may use the service. */
  apps?: string[];
  tokenDelivery: IdentityTokenDelivery;
};
export type IdentityConfig = {
  enabled: boolean;
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  clientId: string;
  redirectUri: string;
  scopes: string[];
  exchange: 'token-exchange' | 'refresh-resource';
  appIdParameter: string;
  maxTokenLifetimeSeconds: number;
  services: Record<string, IdentityServiceConfig>;
};

export type ManifestIdentity = { services: Array<{ service: string; scopes: string[] }> };

export type IdentityHttp = (options: {
  url: string;
  method: string;
  headers: Record<string, string>;
  data?: unknown;
  responseType?: string;
  disableRedirects: true;
  connectTimeout?: number;
  readTimeout?: number;
}) => Promise<{ status: number; data: unknown; headers?: Record<string, string>; url?: string }>;

export type IdentitySecureStore = {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
};

export const IDENTITY_REFRESH_TOKEN_KEY = 'nativekit.hostIdentity.v1.refreshToken';
const SCOPE_RE = /^[\x21\x23-\x5B\x5D-\x7E]{1,128}$/; // RFC 6749 scope-token
const PARAM_RE = /^[a-z][a-z0-9_]{0,39}$/;
const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const MAX_TOKEN_CHARS = 16_384;
const EXPIRY_SKEW_MS = 30_000;
const SIGN_IN_TTL_MS = 10 * 60_000;
const FORBIDDEN_REQUEST_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization', 'host', 'dpop']);

function identityError(code: string, message: string): Error {
  return Object.assign(new Error(message), { name: 'NativeKitIdentityError', code });
}

function httpsUrl(value: unknown, label: string, problems: string[]): string {
  if (typeof value !== 'string' || !value) { problems.push(`${label} is required`); return ''; }
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) { problems.push(`${label} must be an https URL without credentials or fragment`); return ''; }
    return url.toString();
  } catch {
    problems.push(`${label} is not a URL`);
    return '';
  }
}

function scopeList(value: unknown, label: string, problems: string[]): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) { problems.push(`${label} must be an array`); return []; }
  const out = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' || !SCOPE_RE.test(item)) { problems.push(`${label} has an invalid scope`); continue; }
    out.add(item);
  }
  return Array.from(out);
}

/**
 * Validates the host identity configuration. Any problem disables identity entirely
 * (fail closed) and the problems are returned for the developer.
 */
export function normalizeIdentityConfig(raw: unknown): { config: IdentityConfig; problems: string[] } {
  const problems: string[] = [];
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, any> : {};
  const disabled = (): IdentityConfig => ({
    enabled: false, issuer: '', authorizationEndpoint: '', tokenEndpoint: '', clientId: '', redirectUri: '',
    scopes: [], exchange: 'token-exchange', appIdParameter: 'mini_app_id', maxTokenLifetimeSeconds: 600, services: {},
  });
  if (value.enabled !== true) return { config: disabled(), problems };
  const issuer = httpsUrl(value.issuer, 'identity.issuer', problems);
  const authorizationEndpoint = httpsUrl(value.authorizationEndpoint, 'identity.authorizationEndpoint', problems);
  const tokenEndpoint = httpsUrl(value.tokenEndpoint, 'identity.tokenEndpoint', problems);
  const revocationEndpoint = value.revocationEndpoint ? httpsUrl(value.revocationEndpoint, 'identity.revocationEndpoint', problems) : undefined;
  const clientId = typeof value.clientId === 'string' && value.clientId.length > 0 && value.clientId.length <= 200 ? value.clientId : (problems.push('identity.clientId is required'), '');
  let redirectUri = '';
  try {
    const url = new URL(String(value.redirectUri ?? ''));
    if (url.hash || url.username || url.password || url.protocol === 'http:' || url.protocol === 'javascript:' || url.protocol === 'data:') throw new Error('bad');
    redirectUri = url.toString();
  } catch {
    problems.push('identity.redirectUri must be an https or private-use scheme URI (RFC 8252)');
  }
  const exchange = value.exchange === 'refresh-resource' ? 'refresh-resource' : value.exchange === undefined || value.exchange === 'token-exchange' ? 'token-exchange' : (problems.push('identity.exchange must be token-exchange or refresh-resource'), 'token-exchange');
  const appIdParameter = value.appIdParameter === undefined ? 'mini_app_id' : PARAM_RE.test(String(value.appIdParameter)) ? String(value.appIdParameter) : (problems.push('identity.appIdParameter is invalid'), 'mini_app_id');
  const lifetime = value.maxTokenLifetimeSeconds === undefined ? 600 : Number(value.maxTokenLifetimeSeconds);
  if (!Number.isInteger(lifetime) || lifetime < 30 || lifetime > 3600) problems.push('identity.maxTokenLifetimeSeconds must be an integer from 30 to 3600');
  const scopes = scopeList(value.scopes ?? ['openid', 'offline_access'], 'identity.scopes', problems);

  const services: Record<string, IdentityServiceConfig> = {};
  const rawServices = value.services && typeof value.services === 'object' && !Array.isArray(value.services) ? value.services as Record<string, any> : {};
  for (const [id, svc] of Object.entries(rawServices)) {
    const label = `identity.services.${id}`;
    if (!isMiniAppService(id)) { problems.push(`${label}: service ids are lowercase letters, digits and dashes`); continue; }
    if (!svc || typeof svc !== 'object') { problems.push(`${label} must be an object`); continue; }
    const audience = typeof svc.audience === 'string' && svc.audience.length > 0 && svc.audience.length <= 500 ? svc.audience : (problems.push(`${label}.audience is required`), '');
    const resource = svc.resource === undefined ? undefined : httpsUrl(svc.resource, `${label}.resource`, problems);
    const apiHosts: string[] = [];
    if (!Array.isArray(svc.apiHosts) || svc.apiHosts.length === 0) problems.push(`${label}.apiHosts must list at least one host`);
    else for (const host of svc.apiHosts) {
      const normalized = String(host).toLowerCase();
      if (!HOST_RE.test(normalized)) problems.push(`${label}.apiHosts has an invalid host (exact hostnames only, no wildcards)`);
      else apiHosts.push(normalized);
    }
    const serviceScopes = scopeList(svc.scopes, `${label}.scopes`, problems);
    let apps: string[] | undefined;
    if (svc.apps !== undefined) {
      if (!Array.isArray(svc.apps) || svc.apps.some((item: unknown) => !isMiniAppId(item))) problems.push(`${label}.apps must list mini-app ids`);
      else apps = Array.from(new Set(svc.apps as string[]));
    }
    const tokenDelivery: IdentityTokenDelivery = svc.tokenDelivery === 'app' ? 'app' : svc.tokenDelivery === undefined || svc.tokenDelivery === 'broker' ? 'broker' : (problems.push(`${label}.tokenDelivery must be broker or app`), 'broker');
    services[id] = { audience, resource, apiHosts, scopes: serviceScopes, apps, tokenDelivery };
  }
  if (problems.length) return { config: disabled(), problems };
  return {
    config: { enabled: true, issuer, authorizationEndpoint, tokenEndpoint, revocationEndpoint, clientId, redirectUri, scopes, exchange, appIdParameter, maxTokenLifetimeSeconds: lifetime, services },
    problems,
  };
}

export const MANIFEST_IDENTITY_MAX_SERVICES = 8;

/** Validates the manifest `identity` block. Undefined when the app uses no identity. */
export function parseManifestIdentity(value: unknown): ManifestIdentity | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('identity must be an object');
  const raw = value as Record<string, unknown>;
  const unknownKeys = Object.keys(raw).filter((key) => key !== 'services');
  if (unknownKeys.length) throw new Error(`Unknown identity fields: ${unknownKeys.join(', ')}`);
  if (!Array.isArray(raw.services)) throw new Error('identity.services must be an array');
  if (raw.services.length > MANIFEST_IDENTITY_MAX_SERVICES) throw new Error(`identity.services lists more than ${MANIFEST_IDENTITY_MAX_SERVICES} services`);
  const services: ManifestIdentity['services'] = [];
  const seen = new Set<string>();
  for (const entry of raw.services) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('identity.services entries must be objects');
    const service = (entry as Record<string, unknown>).service;
    if (!isMiniAppService(service)) throw new Error('identity.services[].service must be a lowercase service id');
    if (seen.has(service)) throw new Error(`identity.services lists ${service} twice`);
    seen.add(service);
    const problems: string[] = [];
    const scopes = scopeList((entry as Record<string, unknown>).scopes ?? [], 'identity.services[].scopes', problems);
    if (problems.length) throw new Error(problems[0]);
    if (scopes.length > 32) throw new Error('identity.services[].scopes lists more than 32 scopes');
    services.push({ service, scopes });
  }
  return services.length ? { services } : undefined;
}

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomToken(bytes = 32): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

function formBody(fields: Record<string, string | undefined>): string {
  return Object.entries(fields)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== '')
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&');
}

function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
  const parts = token.split('.');
  if (parts.length !== 3) return undefined;
  try {
    const json = atob(parts[1].replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(parts[1].length / 4) * 4, '='));
    const value = JSON.parse(json);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

type TokenResponse = { accessToken: string; refreshToken?: string; expiresAtMs: number; scope?: string[] };

export type MiniAppToken = {
  service: string;
  tokenType: 'Bearer';
  accessToken: string;
  expiresAt: string;
  scope: string[];
  audience: string;
};

export type IdentityApp = { id: string; manifest: { identity?: ManifestIdentity } };

export type IdentityBrokerOptions = {
  config: IdentityConfig;
  http: IdentityHttp;
  secureStore: IdentitySecureStore;
  now?: () => number;
  /** Opens the authorization URL in the system browser (RFC 8252); host-provided. */
  openAuthorizationUrl?: (url: string) => Promise<void>;
};

export function createIdentityBroker(options: IdentityBrokerOptions) {
  const { config, http, secureStore } = options;
  const now = options.now ?? (() => Date.now());
  let hostAccess: { token: string; expiresAtMs: number } | undefined;
  let pendingSignIn: { state: string; verifier: string; nonce: string; createdAt: number } | undefined;
  const appTokens = new Map<string, { token: MiniAppToken; expiresAtMs: number }>();
  const inflight = new Map<string, Promise<MiniAppToken>>();
  let tokenChain: Promise<unknown> = Promise.resolve();
  let generation = 0;

  /** Serializes refresh-token use so rotation never races (one refresh in flight). */
  function serialized<T>(operation: () => Promise<T>): Promise<T> {
    const run = tokenChain.then(operation, operation);
    tokenChain = run.catch(() => undefined);
    return run;
  }

  function assertEnabled(): void {
    if (!config.enabled) throw identityError('IDENTITY_DISABLED', 'Mini-app identity is not configured in this build');
  }

  async function postToken(fields: Record<string, string | undefined>): Promise<TokenResponse> {
    let response: Awaited<ReturnType<IdentityHttp>>;
    try {
      response = await http({
        url: config.tokenEndpoint,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        data: formBody(fields),
        responseType: 'json',
        disableRedirects: true,
        connectTimeout: 15_000,
        readTimeout: 15_000,
      });
    } catch {
      throw identityError('IDENTITY_EXCHANGE_FAILED', 'The identity provider could not be reached');
    }
    let data = response.data as any;
    if (typeof data === 'string') { try { data = JSON.parse(data); } catch { data = undefined; } }
    if (response.status < 200 || response.status >= 300 || !data || typeof data !== 'object') {
      // Only the RFC 6749 error code is surfaced; descriptions may echo request data.
      const code = typeof data?.error === 'string' && /^[a-z_]{1,64}$/.test(data.error) ? data.error : `http_${response.status}`;
      throw Object.assign(identityError(code === 'invalid_grant' ? 'IDENTITY_SIGNED_OUT' : 'IDENTITY_EXCHANGE_FAILED', `The identity provider refused the request (${code})`), { providerError: code });
    }
    const accessToken = data.access_token;
    if (typeof accessToken !== 'string' || !accessToken || accessToken.length > MAX_TOKEN_CHARS || /\s/.test(accessToken)) throw identityError('IDENTITY_EXCHANGE_FAILED', 'The identity provider returned no usable access token');
    if (typeof data.token_type !== 'string' || data.token_type.toLowerCase() !== 'bearer') throw identityError('IDENTITY_EXCHANGE_FAILED', 'The identity provider returned a non-Bearer token');
    if (data.issued_token_type !== undefined && data.issued_token_type !== 'urn:ietf:params:oauth:token-type:access_token' && data.issued_token_type !== 'urn:ietf:params:oauth:token-type:jwt') {
      throw identityError('IDENTITY_EXCHANGE_FAILED', 'The identity provider issued a token that is not an access token');
    }
    const expiresIn = Number(data.expires_in);
    const lifetimeMs = Math.min(config.maxTokenLifetimeSeconds, Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 300) * 1000;
    let expiresAtMs = now() + lifetimeMs;
    const claims = decodeJwtPayload(accessToken);
    if (claims && typeof claims.exp === 'number') expiresAtMs = Math.min(expiresAtMs, claims.exp * 1000);
    const scope = typeof data.scope === 'string' ? data.scope.split(' ').filter(Boolean) : undefined;
    const refreshToken = typeof data.refresh_token === 'string' && data.refresh_token.length <= MAX_TOKEN_CHARS ? data.refresh_token : undefined;
    return { accessToken, refreshToken, expiresAtMs, scope };
  }

  async function refreshHostAccess(): Promise<string> {
    return serialized(async () => {
      if (hostAccess && hostAccess.expiresAtMs - EXPIRY_SKEW_MS > now()) return hostAccess.token;
      const refreshToken = await secureStore.get(IDENTITY_REFRESH_TOKEN_KEY);
      if (!refreshToken) throw identityError('IDENTITY_SIGNED_OUT', 'The user is not signed in');
      const started = generation;
      const result = await postToken({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: config.clientId, scope: config.scopes.join(' ') });
      if (started !== generation) throw identityError('IDENTITY_SIGNED_OUT', 'The user signed out');
      if (result.refreshToken && result.refreshToken !== refreshToken) await secureStore.set(IDENTITY_REFRESH_TOKEN_KEY, result.refreshToken);
      hostAccess = { token: result.accessToken, expiresAtMs: result.expiresAtMs };
      return result.accessToken;
    });
  }

  function resolveService(app: IdentityApp, service: unknown, requestedScopes: unknown): { id: string; svc: IdentityServiceConfig; scopes: string[] } {
    assertEnabled();
    if (!isMiniAppService(service)) throw identityError('IDENTITY_INVALID', 'service must be a lowercase service id');
    const declared = app.manifest.identity?.services.find((entry) => entry.service === service);
    if (!declared) throw identityError('IDENTITY_SERVICE_NOT_DECLARED', `The app manifest does not declare identity service ${service}`);
    const svc = config.services[service];
    if (!svc) throw identityError('IDENTITY_SERVICE_UNKNOWN', `This build has no identity service ${service}`);
    if (svc.apps && !svc.apps.includes(app.id)) throw identityError('IDENTITY_APP_NOT_ALLOWED', `${app.id} is not allowed to use identity service ${service}`);
    const allowed = declared.scopes.filter((scope) => svc.scopes.includes(scope));
    let scopes = allowed;
    if (requestedScopes !== undefined) {
      if (!Array.isArray(requestedScopes) || requestedScopes.some((scope) => typeof scope !== 'string')) throw identityError('IDENTITY_INVALID', 'scopes must be an array of strings');
      const wanted = Array.from(new Set(requestedScopes as string[]));
      const denied = wanted.filter((scope) => !allowed.includes(scope));
      if (denied.length) throw identityError('IDENTITY_SCOPE_DENIED', `Scopes not allowed for ${service}: ${denied.join(' ').slice(0, 200)}`);
      scopes = wanted;
    }
    return { id: service, svc, scopes: scopes.slice().sort() };
  }

  async function mint(appId: string, serviceId: string, svc: IdentityServiceConfig, scopes: string[]): Promise<MiniAppToken> {
    const started = generation;
    const appParam = { [config.appIdParameter]: appId };
    let result: TokenResponse;
    if (config.exchange === 'token-exchange') {
      const subject = await refreshHostAccess();
      result = await postToken({
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        client_id: config.clientId,
        subject_token: subject,
        subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
        requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
        audience: svc.audience,
        resource: svc.resource,
        scope: scopes.join(' '),
        ...appParam,
      });
    } else {
      result = await serialized(async () => {
        const refreshToken = await secureStore.get(IDENTITY_REFRESH_TOKEN_KEY);
        if (!refreshToken) throw identityError('IDENTITY_SIGNED_OUT', 'The user is not signed in');
        const minted = await postToken({
          grant_type: 'refresh_token', refresh_token: refreshToken, client_id: config.clientId,
          resource: svc.resource ?? svc.audience, scope: scopes.join(' '), ...appParam,
        });
        if (started === generation && minted.refreshToken && minted.refreshToken !== refreshToken) await secureStore.set(IDENTITY_REFRESH_TOKEN_KEY, minted.refreshToken);
        return minted;
      });
    }
    if (started !== generation) throw identityError('IDENTITY_SIGNED_OUT', 'The user signed out');
    if (result.scope && result.scope.some((scope) => !scopes.includes(scope))) {
      throw identityError('IDENTITY_EXCHANGE_FAILED', 'The identity provider issued a token with wider scopes than requested');
    }
    const claims = decodeJwtPayload(result.accessToken);
    if (claims && claims.aud !== undefined) {
      const audiences = Array.isArray(claims.aud) ? claims.aud.map(String) : [String(claims.aud)];
      const expected = [svc.audience, svc.resource].filter(Boolean) as string[];
      if (!audiences.some((aud) => expected.includes(aud))) throw identityError('IDENTITY_EXCHANGE_FAILED', 'The identity provider issued a token for a different audience');
      if (audiences.length > 1 && audiences.some((aud) => !expected.includes(aud))) throw identityError('IDENTITY_EXCHANGE_FAILED', 'The identity provider issued a token valid for other audiences too');
    }
    return {
      service: serviceId,
      tokenType: 'Bearer',
      accessToken: result.accessToken,
      expiresAt: new Date(result.expiresAtMs).toISOString(),
      scope: result.scope ?? scopes,
      audience: svc.audience,
    };
  }

  async function tokenFor(app: IdentityApp, service: unknown, requestedScopes: unknown): Promise<{ token: MiniAppToken; svc: IdentityServiceConfig }> {
    const { id, svc, scopes } = resolveService(app, service, requestedScopes);
    const cacheKey = `${app.id}\u0000${id}\u0000${scopes.join(' ')}`;
    const cached = appTokens.get(cacheKey);
    if (cached && cached.expiresAtMs - EXPIRY_SKEW_MS > now()) return { token: cached.token, svc };
    let job = inflight.get(cacheKey);
    if (!job) {
      const started = generation;
      job = mint(app.id, id, svc, scopes).then((token) => {
        if (started === generation) appTokens.set(cacheKey, { token, expiresAtMs: Date.parse(token.expiresAt) });
        return token;
      }).finally(() => inflight.delete(cacheKey));
      inflight.set(cacheKey, job);
    }
    return { token: await job, svc };
  }

  function dropAppTokens(appId: string, service?: string): void {
    for (const key of Array.from(appTokens.keys())) {
      const [owner, svc] = key.split('\u0000');
      if (owner === appId && (!service || svc === service)) appTokens.delete(key);
    }
  }

  return {
    enabled: () => config.enabled,

    /** For the host UI. Never exposes tokens. */
    async hostStatus(): Promise<{ enabled: boolean; signedIn: boolean; issuer: string }> {
      if (!config.enabled) return { enabled: false, signedIn: false, issuer: '' };
      return { enabled: true, signedIn: Boolean(await secureStore.get(IDENTITY_REFRESH_TOKEN_KEY)), issuer: config.issuer };
    },

    /** Starts host sign-in: authorization code + PKCE (S256), state and nonce. */
    async beginSignIn(): Promise<{ url: string }> {
      assertEnabled();
      const verifier = randomToken(48);
      const state = randomToken(24);
      const nonce = randomToken(24);
      pendingSignIn = { state, verifier, nonce, createdAt: now() };
      const url = new URL(config.authorizationEndpoint);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('client_id', config.clientId);
      url.searchParams.set('redirect_uri', config.redirectUri);
      url.searchParams.set('scope', config.scopes.join(' '));
      url.searchParams.set('state', state);
      url.searchParams.set('nonce', nonce);
      url.searchParams.set('code_challenge', await pkceChallenge(verifier));
      url.searchParams.set('code_challenge_method', 'S256');
      if (options.openAuthorizationUrl) await options.openAuthorizationUrl(url.toString());
      return { url: url.toString() };
    },

    /** Finishes host sign-in from the redirect URI the system browser returned to. */
    async completeSignIn(callbackUrl: string): Promise<{ signedIn: true }> {
      assertEnabled();
      const flow = pendingSignIn;
      pendingSignIn = undefined; // single use, success or not
      if (!flow || now() - flow.createdAt > SIGN_IN_TTL_MS) throw identityError('IDENTITY_SIGN_IN_FAILED', 'No sign-in is in progress');
      let callback: URL;
      try { callback = new URL(callbackUrl); } catch { throw identityError('IDENTITY_SIGN_IN_FAILED', 'Invalid sign-in callback'); }
      const expected = new URL(config.redirectUri);
      if (callback.protocol !== expected.protocol || callback.host !== expected.host || callback.pathname !== expected.pathname) throw identityError('IDENTITY_SIGN_IN_FAILED', 'Sign-in callback does not match the redirect URI');
      const params = callback.searchParams;
      if (params.get('state') !== flow.state) throw identityError('IDENTITY_SIGN_IN_FAILED', 'Sign-in state does not match');
      if (params.get('iss') && params.get('iss') !== config.issuer && params.get('iss') !== config.issuer.replace(/\/$/, '')) throw identityError('IDENTITY_SIGN_IN_FAILED', 'Sign-in response came from a different issuer (RFC 9207)');
      const code = params.get('code');
      if (!code) throw identityError('IDENTITY_SIGN_IN_FAILED', `Sign-in was not completed (${(params.get('error') ?? 'no code').slice(0, 64)})`);
      const result = await postToken({ grant_type: 'authorization_code', code, redirect_uri: config.redirectUri, client_id: config.clientId, code_verifier: flow.verifier });
      if (!result.refreshToken) throw identityError('IDENTITY_SIGN_IN_FAILED', 'The identity provider issued no refresh token (request offline_access)');
      generation += 1;
      appTokens.clear();
      await secureStore.set(IDENTITY_REFRESH_TOKEN_KEY, result.refreshToken);
      hostAccess = { token: result.accessToken, expiresAtMs: result.expiresAtMs };
      return { signedIn: true };
    },

    /** Signs out: every cached mini-app token is dropped and the refresh token revoked. */
    async signOut(): Promise<void> {
      generation += 1;
      appTokens.clear();
      inflight.clear();
      hostAccess = undefined;
      pendingSignIn = undefined;
      const refreshToken = await secureStore.get(IDENTITY_REFRESH_TOKEN_KEY);
      await secureStore.remove(IDENTITY_REFRESH_TOKEN_KEY);
      if (refreshToken && config.revocationEndpoint) {
        try {
          await http({
            url: config.revocationEndpoint, method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            data: formBody({ token: refreshToken, token_type_hint: 'refresh_token', client_id: config.clientId }),
            disableRedirects: true,
          });
        } catch { /* best effort (RFC 7009); the local copy is already gone */ }
      }
    },

    /** identity.status for a mini app: whether identity can work, and its usable services. No PII. */
    async appStatus(app: IdentityApp): Promise<{ enabled: boolean; signedIn: boolean; services: string[] }> {
      if (!config.enabled) return { enabled: false, signedIn: false, services: [] };
      const services = (app.manifest.identity?.services ?? [])
        .filter((entry) => config.services[entry.service] && (!config.services[entry.service].apps || config.services[entry.service].apps!.includes(app.id)))
        .map((entry) => entry.service);
      return { enabled: true, signedIn: Boolean(await secureStore.get(IDENTITY_REFRESH_TOKEN_KEY)), services };
    },

    /** identity.getToken: only for services whose host config opts into tokenDelivery "app". */
    async getToken(app: IdentityApp, service: unknown, requestOptions?: unknown): Promise<MiniAppToken> {
      const opts = requestOptions && typeof requestOptions === 'object' && !Array.isArray(requestOptions) ? requestOptions as Record<string, unknown> : {};
      const { svc } = resolveService(app, service, opts.scopes);
      if (svc.tokenDelivery !== 'app') throw identityError('IDENTITY_TOKEN_NOT_EXPOSED', `Tokens for ${String(service)} stay in the broker; use identity.request`);
      const { token } = await tokenFor(app, service, opts.scopes);
      return { ...token, scope: [...token.scope] };
    },

    /**
     * identity.request: the broker attaches the service token itself. Only https URLs on the
     * service's apiHosts, never a redirect, and the app cannot set credential headers.
     */
    async request(app: IdentityApp, service: unknown, requestOptions: unknown, send: (request: { url: string; method: string; headers: Record<string, string>; data?: unknown; responseType?: string; connectTimeout?: number; readTimeout?: number }) => Promise<any>): Promise<any> {
      if (!requestOptions || typeof requestOptions !== 'object' || Array.isArray(requestOptions)) throw identityError('IDENTITY_INVALID', 'identity.request needs an options object with url');
      const opts = requestOptions as Record<string, any>;
      const { svc } = resolveService(app, service, opts.scopes);
      let url: URL;
      try { url = new URL(String(opts.url)); } catch { throw identityError('IDENTITY_INVALID', 'identity.request url is invalid'); }
      if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || !svc.apiHosts.includes(url.hostname.toLowerCase())) {
        throw identityError('IDENTITY_HOST_NOT_ALLOWED', `identity.request may only call https://${svc.apiHosts.join(', https://')}`);
      }
      const headers: Record<string, string> = {};
      if (opts.headers !== undefined) {
        if (!opts.headers || typeof opts.headers !== 'object' || Array.isArray(opts.headers)) throw identityError('IDENTITY_INVALID', 'headers must be an object');
        for (const [name, value] of Object.entries(opts.headers as Record<string, unknown>)) {
          if (FORBIDDEN_REQUEST_HEADERS.has(name.toLowerCase())) throw identityError('IDENTITY_INVALID', `identity.request cannot set the ${name} header`);
          headers[name] = String(value);
        }
      }
      const method = typeof opts.method === 'string' ? opts.method.toUpperCase() : 'GET';
      if (!/^(GET|POST|PUT|PATCH|DELETE|HEAD)$/.test(method)) throw identityError('IDENTITY_INVALID', 'Unsupported HTTP method');
      const attempt = async (token: MiniAppToken) => send({
        url: url.toString(), method,
        headers: { ...headers, Authorization: `Bearer ${token.accessToken}` },
        data: opts.data, responseType: opts.responseType,
        connectTimeout: opts.connectTimeout, readTimeout: opts.readTimeout,
      });
      let { token } = await tokenFor(app, service, opts.scopes);
      let response = await attempt(token);
      if (response && Number(response.status) === 401) {
        // Expired or revoked early: mint once more, then give the service's answer back.
        dropAppTokens(app.id, String(service));
        ({ token } = await tokenFor(app, service, opts.scopes));
        response = await attempt(token);
      }
      return response;
    },

    /** Drops cached tokens for one app (disable, removal, identity revoked) or one service. */
    revokeApp(appId: string, service?: string): void {
      dropAppTokens(appId, service);
    },

    cachedTokenCount: () => appTokens.size,
  };
}

export type IdentityBroker = ReturnType<typeof createIdentityBroker>;
