import { describe, expect, it } from 'vitest';
import {
  createSharedDataStore,
  parseManifestSharing,
  declaredSharePolicyKeys,
  sharingOwnerPrefix,
  SHARING_MAX_ENTRIES,
  SHARING_MAX_VALUE_BYTES,
  SHARING_STORAGE_PREFIX,
  type SharingAuditEvent,
  type SharingOwnerState,
} from '../bridge/mini-app-data-sharing';
import { declaredPolicyKeys } from '../bridge/mini-app-messaging';
import { appKeyPrefix } from '../bridge/app-browser';

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    get: async (key: string) => map.get(key) ?? null,
    set: async (key: string, value: string) => { map.set(key, value); },
    remove: async (key: string) => { map.delete(key); },
    keys: async () => Array.from(map.keys()),
  };
}

const fees = { id: 'edu.fees', sharing: parseManifestSharing({ offers: [{ key: 'fees.summary', to: ['edu.results'] }, { key: 'fees.private', to: ['edu.other'] }] }, 'edu.fees')! };
const results = { id: 'edu.results', sharing: parseManifestSharing({ reads: [{ from: 'edu.fees', key: 'fees.summary' }, { from: 'edu.fees', key: 'fees.private' }] }, 'edu.results')! };
const stranger = { id: 'evil.app', sharing: parseManifestSharing({ reads: [{ from: 'edu.fees', key: 'fees.summary' }] }, 'evil.app')! };

function setup(ownerState?: Partial<SharingOwnerState> | null) {
  const storage = memoryStorage();
  const events: SharingAuditEvent[] = [];
  const state = ownerState === null ? undefined : { sharing: fees.sharing, enabled: true, dataSharingBlocked: false, ...ownerState };
  const store = createSharedDataStore({ storage, resolveOwner: async (id) => (id === 'edu.fees' ? state : undefined), audit: (event) => events.push(event), now: () => new Date('2026-12-01T07:00:00Z') });
  return { storage, events, store, state };
}

describe('manifest sharing block', () => {
  it('accepts exact offers and reads and rejects wildcards, self and unknown fields', () => {
    expect(fees.sharing.offers).toEqual([{ key: 'fees.summary', to: ['edu.results'] }, { key: 'fees.private', to: ['edu.other'] }]);
    expect(parseManifestSharing(undefined, 'a.b')).toBeUndefined();
    expect(parseManifestSharing({}, 'a.b')).toBeUndefined();
    expect(() => parseManifestSharing({ offers: [{ key: 'x', to: ['*'] }] }, 'a.b')).toThrow();
    expect(() => parseManifestSharing({ offers: [{ key: 'x', to: [] }] }, 'a.b')).toThrow();
    expect(() => parseManifestSharing({ offers: [{ key: 'x', to: ['a.b'] }] }, 'a.b')).toThrow();
    expect(() => parseManifestSharing({ offers: [{ key: 'X:y', to: ['c.d'] }] }, 'a.b')).toThrow();
    expect(() => parseManifestSharing({ reads: [{ from: 'a.b', key: 'x' }] }, 'a.b')).toThrow();
    expect(() => parseManifestSharing({ storage: 'all' }, 'a.b')).toThrow();
    expect(() => parseManifestSharing({ offers: [{ key: 'x', to: ['c.d'], write: true }] }, 'a.b')).toThrow();
  });

  it('declares share keys for reads only, so native blocks anything else without a prompt', () => {
    expect(declaredSharePolicyKeys(results.id, results.sharing)).toEqual(['share:edu.results>edu.fees:fees.summary', 'share:edu.results>edu.fees:fees.private']);
    expect(declaredPolicyKeys({ id: fees.id, sharing: fees.sharing })).toEqual([]);
    expect(declaredPolicyKeys({ id: results.id, sharing: results.sharing })).toContain('share:edu.results>edu.fees:fees.summary');
  });

  it('keeps the shared namespace out of every app storage namespace', () => {
    expect(appKeyPrefix('edu.fees').startsWith(SHARING_STORAGE_PREFIX)).toBe(false);
    expect(SHARING_STORAGE_PREFIX.startsWith(appKeyPrefix('edu.fees'))).toBe(false);
    expect(sharingOwnerPrefix('edu.fees').startsWith(sharingOwnerPrefix('edu'))).toBe(false);
  });
});

describe('shared data store', () => {
  it('lets an offered reader read a copy, and audits it on both sides', async () => {
    const { store, events } = setup();
    const value = { due: 1200, items: ['tuition'] };
    await store.publish(fees, 'fees.summary', value);
    value.due = 0; // the stored entry is a copy, not a live reference
    const read = await store.read(results, 'edu.fees', 'fees.summary');
    expect(read).toEqual({ from: 'edu.fees', key: 'fees.summary', value: { due: 1200, items: ['tuition'] }, updatedAt: '2026-12-01T07:00:00.000Z' });
    (read.value as any).due = 1;
    expect((await store.read(results, 'edu.fees', 'fees.summary')).value).toEqual({ due: 1200, items: ['tuition'] });
    expect(events.some((event) => event.action === 'read' && event.reader === 'edu.results' && event.outcome === 'ok')).toBe(true);
  });

  it('gives the same DATA_UNAVAILABLE for every reason a reader may not have it', async () => {
    const published = async (state?: Partial<SharingOwnerState> | null) => { const ctx = setup(state); await ctx.store.publish(fees, 'fees.summary', 1); await ctx.store.publish(fees, 'fees.private', 2); return ctx; };
    // Not listed in the owner's offer.
    await expect((await published()).store.read(results, 'edu.fees', 'fees.private')).rejects.toMatchObject({ code: 'DATA_UNAVAILABLE' });
    // Declares a read but the owner never offered it to this app.
    await expect((await published()).store.read(stranger, 'edu.fees', 'fees.summary')).rejects.toMatchObject({ code: 'DATA_UNAVAILABLE' });
    // Owner disabled, blocked, or not installed.
    await expect((await published({ enabled: false })).store.read(results, 'edu.fees', 'fees.summary')).rejects.toMatchObject({ code: 'DATA_UNAVAILABLE' });
    await expect((await published({ dataSharingBlocked: true })).store.read(results, 'edu.fees', 'fees.summary')).rejects.toMatchObject({ code: 'DATA_UNAVAILABLE' });
    await expect((await published(null)).store.read(results, 'edu.fees', 'fees.summary')).rejects.toMatchObject({ code: 'DATA_UNAVAILABLE' });
    // Nothing published yet.
    await expect(setup().store.read(results, 'edu.fees', 'fees.summary')).rejects.toMatchObject({ code: 'DATA_UNAVAILABLE' });
  });

  it('rejects undeclared reads, self reads and malformed arguments', async () => {
    const { store } = setup();
    await expect(store.read(results, 'edu.fees', 'fees.other')).rejects.toMatchObject({ code: 'DATA_NOT_DECLARED' });
    await expect(store.read(results, 'edu.results', 'fees.summary')).rejects.toMatchObject({ code: 'DATA_INVALID' });
    await expect(store.read(results, 'edu.fees>x', 'fees.summary')).rejects.toMatchObject({ code: 'DATA_INVALID' });
    await expect(store.read(results, 'edu.fees', '../x')).rejects.toMatchObject({ code: 'DATA_INVALID' });
  });

  it('only lets the owner publish keys it offers, plain JSON, within quota', async () => {
    const { store } = setup();
    await expect(store.publish(fees, 'fees.undeclared', 1)).rejects.toMatchObject({ code: 'DATA_NOT_DECLARED' });
    await expect(store.publish(results, 'fees.summary', 1)).rejects.toMatchObject({ code: 'DATA_NOT_DECLARED' });
    await expect(store.publish(fees, 'fees.summary', 'x'.repeat(SHARING_MAX_VALUE_BYTES))).rejects.toMatchObject({ code: 'DATA_TOO_LARGE' });
    await expect(store.publish(fees, 'fees.summary', { n: 1n })).rejects.toMatchObject({ code: 'DATA_INVALID' });
    const many = { id: 'big.app', sharing: parseManifestSharing({ offers: Array.from({ length: SHARING_MAX_ENTRIES }, (_, index) => ({ key: `k${index}`, to: ['c.d'] })) }, 'big.app')! };
    const chunk = 'x'.repeat(30_000);
    let quotaHit = false;
    for (let index = 0; index < SHARING_MAX_ENTRIES; index += 1) {
      try { await store.publish(many, `k${index}`, chunk); } catch (error: any) { quotaHit = error.code === 'DATA_QUOTA'; break; }
    }
    expect(quotaHit).toBe(true);
  });

  it('prunes an entry whose offer an owner update withdrew, and drops all on uninstall', async () => {
    const ctx = setup();
    await ctx.store.publish(fees, 'fees.summary', 1);
    ctx.state!.sharing = parseManifestSharing({ offers: [{ key: 'fees.private', to: ['edu.other'] }] }, 'edu.fees')!;
    await expect(ctx.store.read(results, 'edu.fees', 'fees.summary')).rejects.toMatchObject({ code: 'DATA_UNAVAILABLE' });
    expect(Array.from(ctx.storage.map.keys()).some((key) => key.endsWith('.fees.summary'))).toBe(false);
    ctx.state!.sharing = fees.sharing;
    await ctx.store.publish(fees, 'fees.summary', 1);
    await ctx.store.publish(fees, 'fees.private', 2);
    expect(await ctx.store.dropOwner('edu.fees')).toBe(2);
    expect(ctx.storage.map.size).toBe(0);
  });

  it('lists the owner entries with who they are offered to, and unpublishes', async () => {
    const { store } = setup();
    await store.publish(fees, 'fees.summary', { a: 1 });
    expect(await store.listPublished(fees)).toEqual([{ key: 'fees.summary', bytes: 7, updatedAt: '2026-12-01T07:00:00.000Z', offeredTo: ['edu.results'] }]);
    expect(await store.unpublish(fees, 'fees.summary')).toBe(true);
    expect(await store.unpublish(fees, 'fees.summary')).toBe(false);
    await expect(store.read(results, 'edu.fees', 'fees.summary')).rejects.toMatchObject({ code: 'DATA_UNAVAILABLE' });
  });
});
