import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RATE_LIMITS,
  MiniAppRateLimiter,
  RATE_LIMIT_TIERS,
  classifiedRateLimitMethods,
  explicitRateLimitTier,
  rateLimitTierFor,
  resolveRateLimits,
} from '../bridge/mini-app-rate-limit';
import { APP_BROWSER_BOOTSTRAP_METHODS, createAppBrowserMethodTable } from '../bridge/app-browser';

function clock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => { now += ms; } };
}

describe('mini-app rate-limit tiers', () => {
  it('ships the agreed default tiers', () => {
    expect(DEFAULT_RATE_LIMITS.defaultTier).toBe('medium');
    expect(DEFAULT_RATE_LIMITS.tiers.light).toEqual({ perMinute: 3000, burst: 200 });
    expect(DEFAULT_RATE_LIMITS.tiers.medium.perMinute).toBeGreaterThanOrEqual(300);
    expect(DEFAULT_RATE_LIMITS.tiers.medium.perMinute).toBeLessThanOrEqual(600);
    expect(DEFAULT_RATE_LIMITS.tiers.userVisible.perMinute).toBeGreaterThanOrEqual(5);
    expect(DEFAULT_RATE_LIMITS.tiers.userVisible.perMinute).toBeLessThanOrEqual(10);
  });

  it('classifies cheap local calls as light', () => {
    for (const method of ['preferences.get', 'preferences.set', 'secureStorage.get', 'sqlite.query', 'sqlite.run', 'filesystem.readFile', 'filesystem.stat', 'app.info', 'network.status', '@capabilities', '@unsubscribe']) {
      expect(rateLimitTierFor(method)).toBe('light');
    }
  });

  it('classifies network and file writes as medium', () => {
    for (const method of ['http.request', 'http.get', 'http.post', 'transfer.download', 'transfer.upload', 'filesystem.writeFile', 'filesystem.appendFile', 'filesystem.deleteFile']) {
      expect(rateLimitTierFor(method)).toBe('medium');
    }
  });

  it('classifies user-visible calls as userVisible', () => {
    for (const method of ['notifications.schedule', 'haptics.vibrate', 'haptics.impact', 'share.show', 'browser.open', 'permissions.requestCamera', 'camera.getPhoto', 'alarms.schedule', 'floatingUI.show', 'homeWidget.requestPin']) {
      expect(rateLimitTierFor(method)).toBe('userVisible');
    }
  });

  it('charges only the subscribe call to the subscription tier', () => {
    expect(rateLimitTierFor('@subscribe')).toBe('subscription');
  });

  it('uses the default tier for unclassified methods', () => {
    expect(explicitRateLimitTier('future.method')).toBeUndefined();
    expect(rateLimitTierFor('future.method')).toBe('medium');
    expect(rateLimitTierFor('future.method', { defaultTier: 'userVisible' })).toBe('userVisible');
  });

  it('classifies every method the in-app NativeKit object exposes', () => {
    const missing = APP_BROWSER_BOOTSTRAP_METHODS.filter((method) => !explicitRateLimitTier(method));
    expect(missing).toEqual([]);
  });

  it('classifies every broker method in the method table', () => {
    const table = createAppBrowserMethodTable({ config: { features: {} } } as any);
    const missing = Object.keys(table).filter((method) => !explicitRateLimitTier(method));
    expect(missing).toEqual([]);
  });

  it('puts each classified method in exactly one tier', () => {
    const all = Object.values(classifiedRateLimitMethods()).flat();
    expect(new Set(all).size).toBe(all.length);
    expect(Object.keys(classifiedRateLimitMethods()).sort()).toEqual([...RATE_LIMIT_TIERS].sort());
  });
});

describe('MiniAppRateLimiter token bucket', () => {
  it('allows a full burst, then refuses without draining further', () => {
    const time = clock();
    const limiter = new MiniAppRateLimiter(resolveRateLimits({}), time.now);
    for (let index = 0; index < 200; index++) expect(limiter.take('preferences.get').allowed).toBe(true);
    const refused = limiter.take('preferences.get');
    expect(refused.allowed).toBe(false);
    expect(refused.tier).toBe('light');
    expect(refused.retryAfterMs).toBeGreaterThan(0);
    expect(limiter.take('preferences.get').allowed).toBe(false);
    expect(limiter.available('light')).toBeLessThan(1);
  });

  it('refills at perMinute / 60 tokens per second up to the burst', () => {
    const time = clock();
    const limiter = new MiniAppRateLimiter(resolveRateLimits({}), time.now);
    for (let index = 0; index < 200; index++) limiter.take('sqlite.query');
    expect(limiter.take('sqlite.query').allowed).toBe(false);
    time.advance(1_000); // 3000/min = 50 tokens per second
    let allowed = 0;
    while (limiter.take('sqlite.query').allowed) allowed++;
    expect(allowed).toBe(50);
    time.advance(10 * 60_000);
    expect(limiter.available('light')).toBe(200);
  });

  it('sustains about perMinute calls per minute after the burst', () => {
    const time = clock();
    const limiter = new MiniAppRateLimiter(resolveRateLimits({}), time.now);
    let allowed = 0;
    for (let ms = 0; ms < 60_000; ms += 10) { if (limiter.take('http.get').allowed) allowed++; time.advance(10); }
    // burst 60 + 600 refilled in one minute
    expect(allowed).toBeGreaterThanOrEqual(655);
    expect(allowed).toBeLessThanOrEqual(661);
  });

  it('keeps tiers independent', () => {
    const time = clock();
    const limiter = new MiniAppRateLimiter(resolveRateLimits({}), time.now);
    for (let index = 0; index < 3; index++) expect(limiter.take('haptics.vibrate').allowed).toBe(true);
    expect(limiter.take('notifications.schedule').allowed).toBe(false);
    expect(limiter.take('preferences.get').allowed).toBe(true);
    expect(limiter.take('http.request').allowed).toBe(true);
    time.advance(6_000); // 10/min = one token per 6 s
    expect(limiter.take('share.show').allowed).toBe(true);
    expect(limiter.take('share.show').allowed).toBe(false);
  });

  it('counts subscribe calls, not delivered events', () => {
    const time = clock();
    const limiter = new MiniAppRateLimiter(resolveRateLimits({}), time.now);
    for (let index = 0; index < 20; index++) expect(limiter.take('@subscribe').allowed).toBe(true);
    expect(limiter.take('@subscribe').allowed).toBe(false);
    // Events are delivered by the broker without passing through the limiter, so
    // other tiers are untouched by any number of events.
    expect(limiter.available('light')).toBe(200);
    expect(limiter.take('@unsubscribe').tier).toBe('light');
  });
});

describe('rate-limit config', () => {
  it('merges partial tier overrides with the defaults', () => {
    const limits = resolveRateLimits({ rateLimits: { tiers: { medium: { perMinute: 300 }, userVisible: { burst: 5 } } } });
    expect(limits.tiers.medium).toEqual({ perMinute: 300, burst: 60 });
    expect(limits.tiers.userVisible).toEqual({ perMinute: 10, burst: 5 });
    expect(limits.tiers.light).toEqual({ perMinute: 3000, burst: 200 });
  });

  it('ignores invalid values and unknown default tiers', () => {
    const limits = resolveRateLimits({ rateLimits: { defaultTier: 'nope', tiers: { light: { perMinute: 'x', burst: -4 } } } });
    expect(limits.defaultTier).toBe('medium');
    expect(limits.tiers.light).toEqual({ perMinute: 3000, burst: 1 });
  });

  it('falls back to legacy maxRequestsPerMinute when rateLimits is absent', () => {
    const limits = resolveRateLimits({ maxRequestsPerMinute: 120 });
    expect(limits.tiers.medium.perMinute).toBe(120);
    expect(limits.tiers.medium.burst).toBeLessThanOrEqual(120);
    expect(limits.tiers.light).toEqual({ perMinute: 3000, burst: 200 });
    expect(limits.tiers.userVisible.perMinute).toBe(10);
  });

  it('caps stricter tiers at a very small legacy limit', () => {
    const limits = resolveRateLimits({ maxRequestsPerMinute: 4 });
    expect(limits.tiers.medium).toEqual({ perMinute: 4, burst: 4 });
    expect(limits.tiers.userVisible.perMinute).toBe(4);
    expect(limits.tiers.subscription.perMinute).toBe(4);
  });

  it('ignores the legacy key once rateLimits is configured', () => {
    const limits = resolveRateLimits({ maxRequestsPerMinute: 120, rateLimits: {} });
    expect(limits.tiers.medium.perMinute).toBe(600);
  });

  it('uses shipped defaults with no config at all', () => {
    expect(resolveRateLimits(undefined)).toEqual({ defaultTier: 'medium', tiers: { ...DEFAULT_RATE_LIMITS.tiers } });
  });
});
