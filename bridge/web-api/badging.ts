/**
 * Item 13: Badging (navigator.setAppBadge(contents?), navigator.clearAppBadge()).
 *
 * No native backing: host JS stores the badge per app id (localStorage) and the More screen's
 * installed-app icons draw it (Home lists no mini apps; the launcher icon is not badged). `setAppBadge()` with no argument is a flag badge
 * (a dot), `setAppBadge(0)` clears it.
 */
import { requireSession, webApiError, type WebApiFeature } from './types';

export const APP_BADGES_KEY = 'nativekit.appBadges';
export const APP_BADGES_EVENT = 'nativekit:appbadges';
export type AppBadge = number | 'flag';

export function readAppBadges(): Record<string, AppBadge> {
  try {
    const parsed = JSON.parse(globalThis.localStorage?.getItem(APP_BADGES_KEY) ?? '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

export function setAppBadgeValue(appId: string, badge: AppBadge | null): void {
  const badges = readAppBadges();
  if (badge === null || badge === 0) delete badges[appId]; else badges[appId] = badge;
  try { globalThis.localStorage?.setItem(APP_BADGES_KEY, JSON.stringify(badges)); } catch { /* storage full: badge is cosmetic */ }
  try { globalThis.dispatchEvent?.(new CustomEvent(APP_BADGES_EVENT, { detail: { appId, badge: badges[appId] ?? null } })); } catch { /* no DOM */ }
}

/** Validates the contents argument: undefined = flag, 0 = clear, else a non-negative integer. */
export function normalizeBadge(contents: unknown): AppBadge | null {
  if (contents === undefined || contents === null || contents === 'flag') return 'flag';
  const number = Number(contents);
  if (!Number.isFinite(number) || number < 0 || !Number.isInteger(number) || number > Number.MAX_SAFE_INTEGER) throw webApiError('TYPE', 'The badge must be a non-negative integer');
  return number === 0 ? null : number;
}

export const badgingFeature: WebApiFeature = {
  id: 'badging',
  shims: ['navigator.setAppBadge', 'navigator.clearAppBadge'],
  methods: () => ({
    'badging.set': {
      capability: 'badging',
      run: async (context, [options]) => {
        requireSession(context);
        const badge = normalizeBadge(options?.flag ? undefined : options?.contents);
        setAppBadgeValue(context.app.id, badge);
        return {};
      },
    },
    'badging.clear': {
      capability: 'badging',
      run: async (context) => {
        requireSession(context);
        setAppBadgeValue(context.app.id, null);
        return {};
      },
    },
  }),
  shim: String.raw`
    {
      const toContents = (contents) => {
        if (contents === undefined) return { flag: true };
        const number = Number(contents);
        if (typeof contents === 'bigint' || !Number.isFinite(number) || number < 0 || number > Number.MAX_SAFE_INTEGER) throw new TypeError("Failed to execute 'setAppBadge' on 'Navigator': Value is outside the 'unsigned long long' value range.");
        return { contents: Math.trunc(number) };
      };
      define(Navigator.prototype, 'setAppBadge', function setAppBadge(contents) {
        return Promise.resolve().then(async () => {
          const args = toContents(contents);
          if (!isTop()) throw dom('InvalidStateError', 'Badging is only available to the top-level document');
          if (args.contents === 0) { await callDom('badging.clear', [], 'NotAllowedError'); return; }
          await callDom('badging.set', [args], 'NotAllowedError');
        });
      });
      define(Navigator.prototype, 'clearAppBadge', function clearAppBadge() {
        return Promise.resolve().then(async () => {
          if (!isTop()) throw dom('InvalidStateError', 'Badging is only available to the top-level document');
          await callDom('badging.clear', [], 'NotAllowedError');
        });
      });
    }`,
};
