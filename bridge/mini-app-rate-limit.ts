/**
 * Tiered, per-capability rate limiting for mini-app broker calls.
 *
 * Every running mini-app session owns one token bucket per tier. A bucket holds at
 * most `burst` tokens and refills continuously at `perMinute / 60` tokens per
 * second. A call takes one token from its tier's bucket; when the bucket is empty
 * the call fails with RATE_LIMITED and takes nothing (a rejected call never
 * drains the budget further). Tiers are independent, so a chatty storage loop can
 * never starve a network call, and a cheap local read is never throttled by the
 * strict budget for user-visible calls.
 *
 * Tiers:
 * - light:       cheap local reads/writes that never leave the device and are not
 *                visible to the user (preferences, secureStorage, SQL, filesystem
 *                reads, device/app/network info, artifact list/get, control calls).
 * - medium:      network, file writes, downloads/uploads and other calls with real
 *                I/O or device cost. Also the default for anything unclassified.
 * - userVisible: calls the user sees or feels (notifications, vibration/haptics,
 *                share sheet, opening a URL, OS permission dialogs, camera/picker,
 *                floating window, widget pin prompt, alarms).
 * - subscription: `@subscribe`. Only the subscribe call is counted; events that
 *                are delivered on an open subscription are never counted.
 */

import { WEB_API_POLICY_ITEMS } from './web-api/policy';

export const RATE_LIMIT_TIERS = Object.freeze(['light', 'medium', 'userVisible', 'subscription'] as const);
export type RateLimitTier = typeof RATE_LIMIT_TIERS[number];

export type RateLimitTierConfig = { perMinute: number; burst: number };
export type RateLimitConfig = {
  /** Tier for any broker method that is not listed in the classification table. */
  defaultTier: RateLimitTier;
  tiers: Record<RateLimitTier, RateLimitTierConfig>;
};

/** Shipped defaults (used for every value app.config.json leaves out). */
export const DEFAULT_RATE_LIMITS: RateLimitConfig = Object.freeze({
  defaultTier: 'medium',
  tiers: Object.freeze({
    light: Object.freeze({ perMinute: 3000, burst: 200 }),
    medium: Object.freeze({ perMinute: 600, burst: 60 }),
    userVisible: Object.freeze({ perMinute: 10, burst: 3 }),
    subscription: Object.freeze({ perMinute: 60, burst: 20 }),
  }),
}) as RateLimitConfig;

const LIGHT_METHODS = [
  // Control calls handled by the broker itself.
  '@capabilities', '@unsubscribe',
  'permissions.check',
  'notifications.check',
  'alarms.capabilities', 'alarms.list',
  'background.checkPermissions',
  'backgroundLocation.status',
  'preferences.set', 'preferences.get', 'preferences.remove', 'preferences.setJSON', 'preferences.getJSON',
  'secureStorage.set', 'secureStorage.get', 'secureStorage.remove',
  'sqlite.open', 'sqlite.execute', 'sqlite.run', 'sqlite.query', 'sqlite.close',
  'filesystem.readFile', 'filesystem.readdir', 'filesystem.stat',
  'share.canShare',
  'network.status', 'app.info', 'app.state',
  'miniUI.list', 'miniUI.get',
  'floatingUI.list', 'floatingUI.get', 'floatingUI.checkPermission',
  'homeWidget.list', 'homeWidget.get',
  'identity.status', 'apps.reply',
  'data.listPublished', 'data.read',
  'data.storeGet', 'data.storeList', 'data.listKeys', 'data.listGrants', 'data.myGrants',
  'data.sharedGet', 'data.sharedList',
] as const;

const MEDIUM_METHODS = [
  'http.request', 'http.get', 'http.post',
  'transfer.download', 'transfer.upload',
  'filesystem.writeFile', 'filesystem.appendFile', 'filesystem.deleteFile', 'filesystem.mkdir', 'filesystem.rmdir',
  'sqlite.delete',
  'location.current',
  'backgroundLocation.start', 'backgroundLocation.stop',
  'notifications.cancel',
  'alarms.cancel', 'alarms.stop',
  'background.dispatch', 'background.runSyncNow',
  'miniUI.publish', 'miniUI.remove',
  'floatingUI.publish', 'floatingUI.remove', 'floatingUI.hide',
  'homeWidget.publish', 'homeWidget.remove', 'homeWidget.activate',
  'identity.getToken', 'identity.request',
  'apps.send', 'apps.request',
  'data.publish', 'data.unpublish',
  'data.storeSet', 'data.storeDelete', 'data.revokeKey', 'data.revokeGrant', 'data.releaseGrant',
  'data.sharedSet', 'data.sharedDelete',
] as const;

const USER_VISIBLE_METHODS = [
  'permissions.requestCamera', 'permissions.requestLocation', 'permissions.requestNotifications', 'permissions.openAppSettings',
  'haptics.impact', 'haptics.notification', 'haptics.vibrate',
  'notifications.request', 'notifications.schedule',
  'alarms.requestExactAccess', 'alarms.requestFullScreenAccess', 'alarms.schedule',
  'background.requestPermissions',
  'browser.open',
  'share.show',
  'camera.getPhoto', 'camera.pickImages',
  'floatingUI.requestPermission', 'floatingUI.show',
  'homeWidget.requestPin',
  // Key-based shared storage: generating keys and redeeming them (which can prompt the user)
  // sit in the strict tier; redeemKey also has its own persisted failure lockout.
  'data.createKey', 'data.redeemKey',
] as const;

const METHOD_TIERS: ReadonlyMap<string, RateLimitTier> = new Map<string, RateLimitTier>([
  ...LIGHT_METHODS.map((method) => [method, 'light'] as const),
  ...MEDIUM_METHODS.map((method) => [method, 'medium'] as const),
  ...USER_VISIBLE_METHODS.map((method) => [method, 'userVisible'] as const),
  ['@subscribe', 'subscription'],
  // Web-platform APIs (WEB_API_TODO.md): pickers / prompts / sheets are userVisible, follow-up
  // calls on a granted handle are light or medium (declared per method in web-api/policy.ts).
  ...WEB_API_POLICY_ITEMS.flatMap((item) => Object.entries(item.methods).map(([method, entry]) => [method, entry.tier] as const)),
]);

/** The explicit tier of a broker method, or undefined when it is not classified. */
export function explicitRateLimitTier(method: string): RateLimitTier | undefined {
  return METHOD_TIERS.get(method);
}

/** The tier a broker call is charged to. Unknown methods use `defaultTier` (still limited). */
export function rateLimitTierFor(method: string, limits: Pick<RateLimitConfig, 'defaultTier'> = DEFAULT_RATE_LIMITS): RateLimitTier {
  return METHOD_TIERS.get(method) ?? limits.defaultTier;
}

/** Every classified method by tier (for docs, the control panel and tests). */
export function classifiedRateLimitMethods(): Record<RateLimitTier, string[]> {
  const result: Record<RateLimitTier, string[]> = { light: [], medium: [], userVisible: [], subscription: [] };
  for (const [method, tier] of METHOD_TIERS) result[tier].push(method);
  return result;
}

function positiveInteger(value: unknown, minimum: number, maximum: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const rounded = Math.floor(value);
  if (rounded < minimum) return minimum;
  return Math.min(maximum, rounded);
}

/**
 * Resolves the effective tier table from app.config.json `appBrowser`.
 *
 * - `rateLimits` (new): `{ defaultTier?, tiers?: { light?: { perMinute?, burst? }, ... } }`.
 *   Any value it leaves out comes from DEFAULT_RATE_LIMITS.
 * - `maxRequestsPerMinute` (legacy, deprecated): honoured only when `rateLimits` is
 *   absent. Old configs then keep their number for the default (medium) tier, so an
 *   unclassified or medium call is never looser than the owner configured, while
 *   cheap local calls move to the light tier and user-visible calls stay at their
 *   stricter tier (min of the two). When `rateLimits` is present the legacy key is ignored.
 */
export function resolveRateLimits(appBrowserConfig: { rateLimits?: unknown; maxRequestsPerMinute?: unknown } | undefined): RateLimitConfig {
  const raw = appBrowserConfig?.rateLimits;
  const tiers = Object.fromEntries(RATE_LIMIT_TIERS.map((tier) => [tier, { ...DEFAULT_RATE_LIMITS.tiers[tier] }])) as Record<RateLimitTier, RateLimitTierConfig>;
  let defaultTier: RateLimitTier = DEFAULT_RATE_LIMITS.defaultTier;
  if (raw && typeof raw === 'object') {
    const value = raw as { defaultTier?: unknown; tiers?: Record<string, unknown> };
    if (typeof value.defaultTier === 'string' && (RATE_LIMIT_TIERS as readonly string[]).includes(value.defaultTier)) defaultTier = value.defaultTier as RateLimitTier;
    for (const tier of RATE_LIMIT_TIERS) {
      const entry = value.tiers?.[tier] as { perMinute?: unknown; burst?: unknown } | undefined;
      if (!entry || typeof entry !== 'object') continue;
      const perMinute = positiveInteger(entry.perMinute, 1, 100_000);
      const burst = positiveInteger(entry.burst, 1, 10_000);
      if (perMinute !== undefined) tiers[tier].perMinute = perMinute;
      if (burst !== undefined) tiers[tier].burst = burst;
    }
  } else {
    const legacy = positiveInteger(appBrowserConfig?.maxRequestsPerMinute, 1, 100_000);
    if (legacy !== undefined) {
      tiers[defaultTier].perMinute = legacy;
      tiers[defaultTier].burst = Math.max(1, Math.min(tiers[defaultTier].burst, legacy));
      for (const tier of RATE_LIMIT_TIERS) {
        if (tier === defaultTier || tier === 'light') continue;
        if (tiers[tier].perMinute > legacy) tiers[tier].perMinute = legacy;
        if (tiers[tier].burst > legacy) tiers[tier].burst = legacy;
      }
    }
  }
  return { defaultTier, tiers };
}

type Bucket = { tokens: number; updatedAt: number };

/** One limiter per running session. `now` is injectable for tests. */
export class MiniAppRateLimiter {
  private readonly buckets = new Map<RateLimitTier, Bucket>();

  constructor(private readonly limits: RateLimitConfig, private readonly now: () => number = () => Date.now()) {}

  /** Takes one token for `method`. Returns the tier and whether the call may run. */
  take(method: string): { allowed: boolean; tier: RateLimitTier; retryAfterMs: number } {
    const tier = rateLimitTierFor(method, this.limits);
    const { perMinute, burst } = this.limits.tiers[tier];
    const now = this.now();
    const refillPerMs = perMinute / 60_000;
    const bucket = this.buckets.get(tier) ?? { tokens: burst, updatedAt: now };
    const elapsed = Math.max(0, now - bucket.updatedAt);
    bucket.tokens = Math.min(burst, bucket.tokens + elapsed * refillPerMs);
    bucket.updatedAt = now;
    this.buckets.set(tier, bucket);
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { allowed: true, tier, retryAfterMs: 0 };
    }
    return { allowed: false, tier, retryAfterMs: Math.ceil((1 - bucket.tokens) / refillPerMs) };
  }

  /** Tokens left in a tier right now (after refill), for diagnostics and tests. */
  available(tier: RateLimitTier): number {
    const { perMinute, burst } = this.limits.tiers[tier];
    const bucket = this.buckets.get(tier);
    if (!bucket) return burst;
    const elapsed = Math.max(0, this.now() - bucket.updatedAt);
    return Math.min(burst, bucket.tokens + elapsed * (perMinute / 60_000));
  }
}
