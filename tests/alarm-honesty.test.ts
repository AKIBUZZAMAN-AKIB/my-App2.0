import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';

// Alarm honesty: Android 14+ denies "Alarms & reminders" to new installs, so
// an alarm can be stored yet armed inexactly. setAlarmClock requires that
// permission too — no mode is exempt — and revoking it deletes exact alarms
// already armed. The pure helpers in
// bridge/nativekit.ts are the single reading of exact / platformMode /
// exactPermissionGranted / batteryOptimized; reminder.html and home.html
// mirror them, so their wiring is pinned here too.

vi.mock('@capacitor/core', async (orig) => {
  const real: any = await orig();
  return { ...real, Capacitor: { ...real.Capacitor, isNativePlatform: () => true, getPlatform: () => 'android' } };
});
vi.mock('capacitor-native-agent', () => ({
  NativeAgent: new Proxy({}, { get: () => vi.fn(async () => ({})) }),
}));
vi.mock('@nativekit/custom-native', () => ({
  NativeKitCustom: {
    addListener: vi.fn(async () => ({ remove: async () => undefined })),
    // Android native resolves void here; the bridge must still answer caps.
    requestExactAlarmAccess: vi.fn(async () => undefined),
    checkAlarmCapabilities: vi.fn(async () => ({
      platform: 'android', exact: false, fullScreen: false, alarmKit: false,
      exactPermissionGranted: false, mode: 'inexact-fallback',
    })),
  },
}));

let helpers: any;
const read = (rel: string) => readFileSync(path.resolve(__dirname, '..', rel), 'utf8');

beforeAll(async () => {
  const config = JSON.parse(read('app.config.json'));
  const globals: Record<string, unknown> = {
    __NATIVEKIT_CONFIG__: config,
    window: globalThis,
    location: new URL('https://shell.test/index.html'),
    navigator: {},
    document: { readyState: 'complete', addEventListener: () => undefined },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => true,
  };
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  }
  if (!globalThis.CustomEvent) {
    class TestCustomEvent<T = unknown> extends Event {
      detail: T;
      constructor(type: string, init?: CustomEventInit<T>) { super(type); this.detail = init?.detail as T; }
    }
    Object.assign(globalThis, { CustomEvent: TestCustomEvent });
  }
  helpers = await import('../bridge/nativekit');
});

describe('isInexactAlarm', () => {
  it('flags exact:false and inexact platform modes', () => {
    expect(helpers.isInexactAlarm({ exact: false })).toBe(true);
    expect(helpers.isInexactAlarm({ platformMode: 'inexact-fallback' })).toBe(true);
    expect(helpers.isInexactAlarm({ platformMode: 'local-notification-fallback' })).toBe(true);
  });
  it('does not flag exact alarms or unknown shapes', () => {
    expect(helpers.isInexactAlarm({ exact: true, platformMode: 'alarm-clock' })).toBe(false);
    expect(helpers.isInexactAlarm({ exact: true, platformMode: 'exact-and-allow-while-idle' })).toBe(false);
    expect(helpers.isInexactAlarm({})).toBe(false);
    expect(helpers.isInexactAlarm(null)).toBe(false);
    expect(helpers.isInexactAlarm(undefined)).toBe(false);
  });
  it('exempts the deliberate iOS reminder notification, keyed on platformMode not kind', () => {
    // iOS kind:'reminder' is a notification by design: exact:false there is
    // not a degraded fallback and there is nothing to fix.
    const iosReminder = { kind: 'reminder', exact: false, platformMode: 'local-notification' };
    expect(helpers.isDeliberateNotificationReminder(iosReminder)).toBe(true);
    expect(helpers.isInexactAlarm(iosReminder)).toBe(false);
    // Android reminders share the exact AlarmManager path, so one armed
    // inexactly for lack of the permission can genuinely arrive late.
    expect(helpers.isInexactAlarm({ kind: 'reminder', exact: false, platformMode: 'inexact-fallback' })).toBe(true);
    expect(helpers.isInexactAlarm({ kind: 'reminder', exact: false })).toBe(true);
    // An iOS alarm that wanted AlarmKit and fell back still warns, even if
    // a record were mislabelled kind:'reminder'.
    expect(helpers.isInexactAlarm({ kind: 'reminder', exact: false, platformMode: 'local-notification-fallback' })).toBe(true);
    expect(helpers.isDeliberateNotificationReminder({ kind: 'reminder', exact: false })).toBe(false);
    expect(helpers.isDeliberateNotificationReminder(null)).toBe(false);
  });
});

describe('exactPermissionMissing', () => {
  it('reads exactPermissionGranted when reported', () => {
    expect(helpers.exactPermissionMissing({ platform: 'android', exact: true, exactPermissionGranted: false })).toBe(true);
    expect(helpers.exactPermissionMissing({ platform: 'android', exact: false, exactPermissionGranted: true })).toBe(false);
  });
  it('falls back for older native builds; alarm-clock mode is NOT exempt', () => {
    expect(helpers.exactPermissionMissing({ platform: 'android', exact: false })).toBe(true);
    // Old-native shape: setAlarmClock needs SCHEDULE_EXACT_ALARM, so this
    // exact:false means the permission is missing, whatever the mode says.
    expect(helpers.exactPermissionMissing({ platform: 'android', exact: false, mode: 'alarm-clock' })).toBe(true);
    expect(helpers.exactPermissionMissing({ platform: 'android', exact: true, mode: 'alarm-clock' })).toBe(false);
    expect(helpers.exactPermissionMissing({ platform: 'ios', exact: false })).toBe(false);
    expect(helpers.exactPermissionMissing(null)).toBe(false);
  });
});

describe('alarmMayRingLate', () => {
  const denied = { platform: 'android', exact: false, exactPermissionGranted: false };
  it('an inexact alarm may ring late regardless of capabilities', () => {
    expect(helpers.alarmMayRingLate({ exact: false, platformMode: 'inexact-fallback' }, null)).toBe(true);
  });
  it('a known-exact record is at risk once the permission is revoked (revoking deletes exact alarms)', () => {
    expect(helpers.alarmMayRingLate({ exact: true, platformMode: 'alarm-clock' }, denied)).toBe(true);
    expect(helpers.alarmMayRingLate({ exact: true, platformMode: 'exact-and-allow-while-idle' }, denied)).toBe(true);
    // Old-native caps shape {exact:false, mode:'alarm-clock'} must warn too.
    expect(helpers.alarmMayRingLate(
      { exact: false, platformMode: 'alarm-clock' },
      { platform: 'android', exact: false, mode: 'alarm-clock' },
    )).toBe(true);
    expect(helpers.alarmMayRingLate({}, { platform: 'android', exact: false, mode: 'alarm-clock' })).toBe(true);
  });
  it('a known-exact alarm with the permission granted is not late', () => {
    expect(helpers.alarmMayRingLate(
      { exact: true, platformMode: 'alarm-clock' },
      { platform: 'android', exact: true, exactPermissionGranted: true },
    )).toBe(false);
    // iOS AlarmKit: no Android permission field, exact:false caps alone
    // (AlarmKit unauthorised for new alarms) does not make this one late.
    expect(helpers.alarmMayRingLate({ exact: true, platformMode: 'alarmkit' }, { platform: 'ios', exact: false })).toBe(false);
  });
  it('unknown exactness plus a missing permission may ring late', () => {
    expect(helpers.alarmMayRingLate({}, denied)).toBe(true);
    expect(helpers.alarmMayRingLate({}, { platform: 'android', exact: true, exactPermissionGranted: true })).toBe(false);
    expect(helpers.alarmMayRingLate({}, null)).toBe(false);
  });
  it('a deliberate iOS reminder notification is never late; an inexact Android reminder is', () => {
    const iosReminder = { kind: 'reminder', exact: false, platformMode: 'local-notification' };
    expect(helpers.alarmMayRingLate(iosReminder, { platform: 'ios', exact: false })).toBe(false);
    // Even against (impossible same-device) denied Android caps: no fix exists.
    expect(helpers.alarmMayRingLate(iosReminder, denied)).toBe(false);
    expect(helpers.alarmMayRingLate(
      { kind: 'reminder', exact: false, platformMode: 'inexact-fallback' }, denied,
    )).toBe(true);
    expect(helpers.alarmMayRingLate(
      { kind: 'reminder', exact: true, platformMode: 'alarm-clock' }, denied,
    )).toBe(true);
  });
});

describe('nextAlarmOccurrence', () => {
  const H = 3600e3, D = 24 * H, now = 1_800_000_000_000;
  it('future one-shot and native nextAt win', () => {
    expect(helpers.nextAlarmOccurrence({ scheduledAt: now + H }, now)).toBe(now + H);
    expect(helpers.nextAlarmOccurrence({ scheduledAt: now - D, nextAt: now + 2 * H, repeatIntervalMinutes: 1440 }, now)).toBe(now + 2 * H);
  });
  it('past one-shot / no repeat is finished', () => {
    expect(helpers.nextAlarmOccurrence({ scheduledAt: now - H }, now)).toBeNull();
    expect(helpers.nextAlarmOccurrence({ scheduledAt: now - H, repeatIntervalMinutes: 0 }, now)).toBeNull();
    expect(helpers.nextAlarmOccurrence({ scheduledAt: now - H, repeatIntervalMinutes: 60, repeatMode: 'none' }, now)).toBeNull();
    expect(helpers.nextAlarmOccurrence(null, now)).toBeNull();
    expect(helpers.nextAlarmOccurrence({}, now)).toBeNull();
  });
  it('recurring alarm whose first occurrence is past steps to the next run', () => {
    // iOS daily record: scheduledAt stays the first occurrence.
    expect(helpers.nextAlarmOccurrence(
      { scheduledAt: now - 3 * D - H, repeatIntervalMinutes: 1440, repeatMode: 'daily' }, now,
    )).toBe(now + 23 * H);
    expect(helpers.nextAlarmOccurrence(
      { scheduledAt: now - 90 * 60e3, repeatIntervalMinutes: 60 }, now,
    )).toBe(now + 30 * 60e3);
    // Exactly on a run boundary: that run is not "next".
    expect(helpers.nextAlarmOccurrence({ scheduledAt: now - H, repeatIntervalMinutes: 60 }, now)).toBe(now + H);
  });
  it('weekly steps by calendar week', () => {
    expect(helpers.nextAlarmOccurrence(
      { scheduledAt: now - 8 * D, repeatIntervalMinutes: 10080, repeatMode: 'weekly' }, now,
    )).toBe(now + 6 * D);
  });
  it('series cap ends the repeat (count and until)', () => {
    const series = {
      scheduledAt: now - 15 * H, repeatIntervalMinutes: 60, repeatMode: 'series',
      repeatScheduledCount: 16, repeatUntil: now,
    };
    // 16th (last) occurrence is exactly now: nothing after it.
    expect(helpers.nextAlarmOccurrence(series, now)).toBeNull();
    expect(helpers.nextAlarmOccurrence({ ...series, scheduledAt: now - 14 * H - 30 * 60e3, repeatUntil: now + H + 30 * 60e3 }, now))
      .toBe(now + 30 * 60e3);
    // Count alone caps it even without repeatUntil.
    expect(helpers.nextAlarmOccurrence(
      { scheduledAt: now - 20 * H, repeatIntervalMinutes: 60, repeatMode: 'series', repeatScheduledCount: 16 }, now,
    )).toBeNull();
  });
});

describe('alarmRepeatCap', () => {
  it('reports the iOS series cap, nothing for uncapped repeats', () => {
    expect(helpers.alarmRepeatCap({ repeatMode: 'series', repeatScheduledCount: 16, repeatUntil: 123 }))
      .toEqual({ count: 16, until: 123 });
    expect(helpers.alarmRepeatCap({ repeatScheduledCount: 16 })).toEqual({ count: 16, until: null });
    expect(helpers.alarmRepeatCap({ repeatMode: 'daily', repeatIntervalMinutes: 1440 })).toBeNull();
    expect(helpers.alarmRepeatCap({ repeatMode: 'weekly', repeatIntervalMinutes: 10080 })).toBeNull();
    expect(helpers.alarmRepeatCap({ repeatIntervalMinutes: 60 })).toBeNull();
    expect(helpers.alarmRepeatCap(null)).toBeNull();
  });
});

describe('shouldShowBatteryNotice', () => {
  it('shows only while optimised, with alarms set, and not dismissed', () => {
    expect(helpers.shouldShowBatteryNotice({ optimized: true, alarmCount: 1 })).toBe(true);
    expect(helpers.shouldShowBatteryNotice({ optimized: true, alarmCount: 0 })).toBe(false);
    expect(helpers.shouldShowBatteryNotice({ optimized: true, alarmCount: 2, dismissed: true })).toBe(false);
    expect(helpers.shouldShowBatteryNotice({ optimized: false, alarmCount: 2 })).toBe(false);
    expect(helpers.shouldShowBatteryNotice({ optimized: null, alarmCount: 2 })).toBe(false);
    expect(helpers.shouldShowBatteryNotice({ alarmCount: 2 })).toBe(false);
  });
});

describe('normalizeAlarmCapabilities', () => {
  it('passes the new fields through', () => {
    const caps = helpers.normalizeAlarmCapabilities({
      platform: 'android', exact: false, fullScreen: true, alarmKit: false,
      exactPermissionGranted: false, batteryOptimized: true, mode: 'alarm-clock', fallback: 'none',
    });
    expect(caps).toMatchObject({
      platform: 'android', exact: false, exactPermissionGranted: false,
      batteryOptimized: true, mode: 'alarm-clock',
    });
  });
  it('never invents facts: unreported fields stay undefined', () => {
    const caps = helpers.normalizeAlarmCapabilities({ platform: 'ios', exact: true });
    expect(caps.exact).toBe(true);
    expect(caps.fullScreen).toBe(false);
    expect(caps.exactPermissionGranted).toBeUndefined();
    expect(caps.batteryOptimized).toBeUndefined();
    expect(caps.mode).toBeUndefined();
    expect(helpers.normalizeAlarmCapabilities(null).exact).toBe(false);
    expect(helpers.normalizeAlarmCapabilities('junk').exactPermissionGranted).toBeUndefined();
  });
});

describe('page wiring', () => {
  const reminder = read('www/reminder.html');
  const home = read('www/home.html');

  it('reminder page parses the new capability fields and offers both fixes', () => {
    expect(reminder).toContain('exactPermissionGranted');
    expect(reminder).toContain('batteryOptimized');
    expect(reminder).toContain("requestBatteryExemption");
    expect(reminder).toContain("case 'perm-battery'");
    expect(reminder).toContain("case 'battery-dismiss'");
    expect(reminder).toContain('shouldShowBatteryNotice(c.batteryOptimized, S.alarms.length, S.batteryDismissed)');
  });

  it('reminder page never understates lateness and puts Settings on the warning itself', () => {
    expect(reminder).not.toContain('a few minutes late');
    expect(reminder).toContain('may ring late');
    expect(reminder).toContain("action: { label: S.caps.platform === 'ios' ? 'Ask iOS' : 'Open Settings', act: 'perm-exact' }");
    expect(reminder).toContain('isInexactAlarm(r.v)');
    // Card chip/button use caps too: an exact record + revoked permission warns.
    expect(reminder).toContain('alarmMayRingLate(a, S.caps)');
  });

  it('reminder editor checks capabilities at set time', () => {
    expect(reminder).toContain('API.capabilities().then((c) => { S.caps = c;');
  });

  it('home widget reads capabilities, shows the late state, and tap-to-fix lands on the Reminders page', () => {
    expect(home).toContain('alarms?.capabilities?.()');
    expect(home).toContain('may ring late — tap to fix');
    expect(home).toContain('alarmMayRingLate(next)');
    // Opening Settings from Home stranded the user; the fix page is reminder.html.
    expect(home).toContain("next && alarmMayRingLate(next) ? './reminder.html' : './agent.html'");
    expect(home).not.toContain('requestExactAccess');
  });

  it('no page or type claims alarm-clock mode rings without the permission', () => {
    const bridge = read('bridge/nativekit.ts');
    const dts = read('plugins/custom-native/index.d.ts');
    for (const src of [reminder, home, bridge, dts]) {
      expect(src).not.toContain('ring on time through the system alarm clock');
      expect(src).not.toContain('rings on time without the permission');
      expect(src).not.toContain('still ring on time');
      expect(src).not.toContain("mode !== 'alarm-clock'");
      expect(src).not.toContain('starts one interval from now');
    }
  });

  it('pages compute the next occurrence and disclose the iOS series cap', () => {
    expect(reminder).toContain('function nextOccurrence(a');
    expect(reminder).toContain('repeatCapText(a)');
    expect(reminder).toContain('then stops');
    expect(reminder).toContain('repeats 16 times in total, then stops');
    expect(reminder).toContain('starts at the picked time');
    expect(home).toContain('function nextOccurrence(a');
    expect(home).toContain('nextAt: nextOccurrence(a)');
  });

  it('both pages exempt the deliberate iOS reminder notification (platformMode-keyed)', () => {
    for (const src of [reminder, home]) {
      expect(src).toContain("a.platformMode === 'local-notification'");
      expect(src).toContain('isDeliberateNotificationReminder(a)');
      // The exemption must not key on kind: Android reminders can ring late.
      expect(src).not.toContain("a.kind === 'reminder'");
    }
    expect(reminder).toContain("'local-notification': 'iOS reminder notification'");
  });

  it('template main-API requestFullScreenAccess resolves capabilities, like the bridge', () => {
    const template = read('types/nativekit.d.ts.template');
    expect(template).toContain('requestFullScreenAccess(): Promise<NativeKitAlarmCapabilities>');
    expect(template).toContain('requestFullScreenAccess(): Promise<NativeKitInstalledAlarmCapabilities>');
    expect(template).not.toContain('requestFullScreenAccess(): Promise<void>');
    expect(template).toContain('platform?: string; exactPermissionGranted?: boolean; batteryOptimized?: boolean; mode?: string');
  });

  it('plugin types carry the new fields', () => {
    const dts = read('plugins/custom-native/index.d.ts');
    expect(dts).toContain('exactPermissionGranted?: boolean');
    expect(dts).toContain('batteryOptimized?: boolean');
    expect(dts).toContain('platformMode?: string');
    expect(dts).toContain('checkAlarmCapabilities(): Promise<AlarmCapabilities>');
    expect(dts).toContain('scheduleAlarm(options: Record<string, any>): Promise<ScheduledAlarmRecord>');
    expect(dts).toContain('nextAt?: number');
    expect(dts).toContain('repeatScheduledCount?: number');
    expect(dts).toContain('repeatUntil?: number');
  });
});

describe('alarms.requestExactAccess', () => {
  it('resolves re-checked capabilities even when native resolves void (Android)', async () => {
    const { NativeKitCustom } = await import('@nativekit/custom-native');
    const caps = await (globalThis as any).NativeKit.alarms.requestExactAccess();
    expect(caps).toMatchObject({ platform: 'android', exact: false, exactPermissionGranted: false });
    const req = (NativeKitCustom as any).requestExactAlarmAccess;
    const chk = (NativeKitCustom as any).checkAlarmCapabilities;
    expect(req).toHaveBeenCalled();
    expect(chk).toHaveBeenCalled();
    expect(req.mock.invocationCallOrder[0]).toBeLessThan(chk.mock.invocationCallOrder[0]);
  });
});
