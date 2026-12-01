import { describe, expect, it, vi } from 'vitest';
import {
  appNetworkDecision,
  createAppBrowserMethodTable,
  friendlyMiniAppLaunchError,
  MiniAppLaunchError,
  normalizeUserHostEntries,
} from '../bridge/app-browser';
import { parseMiniAppPanelRequest } from '../bridge/mini-app-panel';

const policy = (networkMode: 'sandboxed' | 'hosts' | 'full', allowedHosts: string[] = [], blockedHosts: string[] = []) => ({ networkMode, allowedHosts, blockedHosts });

describe('mini app network modes', () => {
  it('sandboxed refuses every remote URL, even one in allowedHosts', () => {
    const decision = appNetworkDecision(policy('sandboxed', ['api.example.com']), 'https://api.example.com/v1');
    expect(decision).toMatchObject({ allowed: false, code: 'NETWORK_SANDBOXED' });
  });

  it('full (the default) allows any http(s) site like a normal browser', () => {
    expect(appNetworkDecision(policy('full'), 'https://anything.example.org/path').allowed).toBe(true);
    expect(appNetworkDecision(policy('full'), 'http://plain.example.org/').allowed).toBe(true);
    expect(appNetworkDecision({ allowedHosts: [] } as any, 'https://default.example.org/').allowed).toBe(true);
  });

  it('hosts allows only the listed sites', () => {
    const p = policy('hosts', ['api.example.com', '*.cdn.example.net']);
    expect(appNetworkDecision(p, 'https://api.example.com/x').allowed).toBe(true);
    expect(appNetworkDecision(p, 'https://img.cdn.example.net/a.png').allowed).toBe(true);
    expect(appNetworkDecision(p, 'https://evil.example.org/').allowed).toBe(false);
  });

  it('blocked sites (and their subdomains) are refused in every mode', () => {
    const p = policy('full', [], ['tracker.com']);
    expect(appNetworkDecision(p, 'https://tracker.com/p').allowed).toBe(false);
    expect(appNetworkDecision(p, 'https://a.b.tracker.com:8443/p')).toMatchObject({ allowed: false, code: 'NETWORK_HOST_BLOCKED' });
    expect(appNetworkDecision(p, 'https://nottracker.com/').allowed).toBe(true);
  });

  it('refuses non-http schemes and invalid URLs', () => {
    expect(appNetworkDecision(policy('full'), 'file:///etc/passwd').allowed).toBe(false);
    expect(appNetworkDecision(policy('full'), 'not a url').allowed).toBe(false);
  });

  it('blocks a sandboxed app in http, transfer and browser.open before any native call', async () => {
    const nativeKit: any = {
      http: { request: vi.fn() },
      browser: { open: vi.fn() },
      transfer: { download: vi.fn(), upload: vi.fn() },
      filesystem: { stat: vi.fn(), mkdir: vi.fn() },
    };
    const methods = createAppBrowserMethodTable(nativeKit);
    const context = { app: { id: 'sandboxed.app' }, policy: { networkMode: 'sandboxed', allowedHosts: ['api.example.com'] } } as any;
    await expect(methods['http.request'].run(context, [{ url: 'https://api.example.com/' }])).rejects.toThrow(/sandboxed/);
    await expect(methods['browser.open'].run(context, ['https://api.example.com/'])).rejects.toThrow(/sandboxed/);
    await expect(methods['transfer.download'].run(context, [{ url: 'https://api.example.com/f', path: 'f.bin' }])).rejects.toThrow(/sandboxed/);
    await expect(methods['transfer.upload'].run(context, [{ url: 'https://api.example.com/u', path: 'f.bin' }])).rejects.toThrow(/sandboxed/);
    expect(nativeKit.http.request).not.toHaveBeenCalled();
    expect(nativeKit.browser.open).not.toHaveBeenCalled();
    expect(nativeKit.transfer.download).not.toHaveBeenCalled();
    expect(nativeKit.transfer.upload).not.toHaveBeenCalled();
  });
});

describe('user site lists', () => {
  it('reduces typed URLs to hosts and drops blanks', () => {
    expect(normalizeUserHostEntries(' https://API.Example.com/v1?q=1 \n\n *.cdn.net, example.org/path ')).toEqual(['api.example.com', '*.cdn.net', 'example.org']);
  });

  it('the panel accepts setAllowedHosts / setBlockedHosts with an optional mode', () => {
    expect(parseMiniAppPanelRequest('setBlockedHosts', { hosts: ['ads.com'] })).toEqual({ action: 'setBlockedHosts', hosts: ['ads.com'] });
    expect(parseMiniAppPanelRequest('setAllowedHosts', { hosts: 'a.com\nb.com', mode: 'hosts' })).toEqual({ action: 'setAllowedHosts', hosts: ['a.com', 'b.com'], mode: 'hosts' });
    expect(() => parseMiniAppPanelRequest('setAllowedHosts', { hosts: [], mode: 'open' })).toThrow();
  });
});

describe('launch failures', () => {
  it('turns internal errors into plain-language messages and keeps the detail', () => {
    const slots = friendlyMiniAppLaunchError(new Error('All mini-app slots are in use'), 'Notes');
    expect(slots).toBeInstanceOf(MiniAppLaunchError);
    expect(slots.code).toBe('TOO_MANY_APPS');
    expect(slots.message).not.toMatch(/slot/i);
    expect(slots.detail).toBe('All mini-app slots are in use');
    const other = friendlyMiniAppLaunchError(new Error('NullPointerException at x.y'), 'Notes');
    expect(other.code).toBe('LAUNCH_FAILED');
    expect(other.message).toBe("Notes couldn't start. Please try again, and reinstall it if this keeps happening.");
  });
});
