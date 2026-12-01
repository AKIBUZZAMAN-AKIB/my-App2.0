import { describe, expect, it } from 'vitest';
import { parseManifestSharing, type SharingAccess } from '../bridge/mini-app-data-sharing';
import {
  createSharedStorage,
  normalizeStoreKey,
  timingSafeEqualHex,
  REDEEM_MAX_FAILURES_PER_APP,
  REDEEM_MAX_FAILURES_GLOBAL,
  REDEEM_WINDOW_MS,
  STORE_KEY_ALPHABET,
  STORE_MAX_WRITER_BYTES,
  STORE_MAX_LIVE_KEYS_PER_OWNER,
  STORE_STORAGE_PREFIX,
  type StoreAppState,
  type StoreAuditEvent,
} from '../bridge/mini-app-shared-storage';
import { appKeyPrefix } from '../bridge/app-browser';
import { declaredPolicyKeys } from '../bridge/mini-app-messaging';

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

const ownerSharing = parseManifestSharing({ stores: [{ name: 'notes', access: 'readwrite' }, { name: 'scores', access: 'read' }] }, 'edu.fees')!;
const owner = { id: 'edu.fees', name: 'Fees', sharing: ownerSharing };
const reader = { id: 'edu.later', name: 'Later App', sharing: parseManifestSharing({ keyAccess: 'readwrite' }, 'edu.later')! };
const readOnlyReader = { id: 'edu.viewer', sharing: parseManifestSharing({ keyAccess: 'read' }, 'edu.viewer')! };
const thief = { id: 'evil.app', sharing: parseManifestSharing({ keyAccess: 'readwrite' }, 'evil.app')! };
const undeclared = { id: 'edu.plain', sharing: undefined };

function setup(overrides: { decline?: boolean; ownerState?: Partial<StoreAppState> | null } = {}) {
  const storage = memoryStorage();
  const events: StoreAuditEvent[] = [];
  const nativeGrants = new Set<string>();
  const consents: Array<{ reader: string; owner: string; store: string; access: SharingAccess }> = [];
  let clock = Date.parse('2026-12-01T07:00:00Z');
  const state = { ownerState: overrides.ownerState === null ? undefined : { name: 'Fees', sharing: ownerSharing, enabled: true, dataSharingBlocked: false, ...overrides.ownerState } as StoreAppState | undefined };
  let decline = !!overrides.decline;
  const store = createSharedStorage({
    storage,
    resolveApp: async (id) => (id === 'edu.fees' ? state.ownerState : id.startsWith('edu.') || id === 'evil.app' ? { enabled: true, dataSharingBlocked: false } : undefined),
    pepper: async () => new Uint8Array(32).fill(7),
    confirmGrant: async (who, ownerInfo, storeName, access) => {
      consents.push({ reader: who.id, owner: ownerInfo.id, store: storeName, access });
      if (decline) throw new Error('declined');
      if (access !== 'write') nativeGrants.add(`sread:${who.id}>${ownerInfo.id}:${storeName}`);
      if (access !== 'read') nativeGrants.add(`swrite:${who.id}>${ownerInfo.id}:${storeName}`);
    },
    removeNativeGrant: async (readerId, ownerId, storeName) => {
      nativeGrants.delete(`sread:${readerId}>${ownerId}:${storeName}`);
      nativeGrants.delete(`swrite:${readerId}>${ownerId}:${storeName}`);
    },
    audit: (event) => events.push(event),
    now: () => new Date(clock),
  });
  return {
    storage, events, store, nativeGrants, consents, state,
    advance: (ms: number) => { clock += ms; },
    setDecline: (value: boolean) => { decline = value; },
  };
}

const code = (error: unknown) => (error as { code?: string }).code;
async function rejectsWith(promise: Promise<unknown> | (() => unknown), expected: string) {
  try { await (typeof promise === 'function' ? promise() : promise); } catch (error) { expect(code(error)).toBe(expected); return; }
  throw new Error(`expected ${expected}`);
}

describe('manifest: stores and keyAccess', () => {
  it('accepts named stores with a maximum access and a reader keyAccess, rejects anything loose', () => {
    expect(ownerSharing.stores).toEqual([{ name: 'notes', access: 'readwrite' }, { name: 'scores', access: 'read' }]);
    expect(reader.sharing.keyAccess).toBe('readwrite');
    expect(() => parseManifestSharing({ stores: [{ name: '*', access: 'read' }] }, 'a.b')).toThrow();
    expect(() => parseManifestSharing({ stores: [{ name: 'notes', access: 'admin' }] }, 'a.b')).toThrow();
    expect(() => parseManifestSharing({ stores: [{ name: 'notes', access: 'read' }, { name: 'notes', access: 'read' }] }, 'a.b')).toThrow();
    expect(() => parseManifestSharing({ stores: [{ name: 'notes', access: 'read', public: true }] }, 'a.b')).toThrow();
    expect(() => parseManifestSharing({ keyAccess: 'all' }, 'a.b')).toThrow();
  });

  it('declares no native keys for stores: grants come only from redemption', () => {
    expect(declaredPolicyKeys({ id: owner.id, sharing: ownerSharing })).toEqual([]);
    expect(declaredPolicyKeys({ id: reader.id, sharing: reader.sharing })).toEqual([]);
  });

  it('keeps the shared-storage namespace out of every app storage namespace', () => {
    expect(appKeyPrefix('edu.fees').startsWith(STORE_STORAGE_PREFIX)).toBe(false);
    expect(STORE_STORAGE_PREFIX.startsWith(appKeyPrefix('edu.fees'))).toBe(false);
  });
});

describe('access keys', () => {
  it('are short (XXXX-XXXX-XXXX, 60 bits), normalise typos and store only an HMAC digest', async () => {
    const { store, storage } = setup();
    const created = await store.createKey(owner, 'notes', { access: 'read' });
    expect(created.key).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(STORE_KEY_ALPHABET).toHaveLength(32);
    const plain = created.key.replaceAll('-', '');
    for (const value of storage.map.values()) expect(value.includes(plain)).toBe(false);
    for (const key of storage.map.keys()) expect(key.includes(plain)).toBe(false);
    expect(normalizeStoreKey(created.key.toLowerCase().replaceAll('-', ' '))).toBe(plain);
    expect(normalizeStoreKey('OIL0-0000-0000')).toBe('011000000000');
    expect(normalizeStoreKey('ABCD-EFGH-JKM')).toBeUndefined();
    expect(normalizeStoreKey('ABCD-EFGH-JKMU')).toBeUndefined();
    expect(timingSafeEqualHex('abcd', 'abcd')).toBe(true);
    expect(timingSafeEqualHex('abcd', 'abce')).toBe(false);
    expect(timingSafeEqualHex('abcd', 'abc')).toBe(false);
  });

  it('cannot exceed what the manifest allows for the store, and only declared stores', async () => {
    const { store } = setup();
    await rejectsWith(() => store.createKey(owner, 'scores', { access: 'write' }), 'DATA_NOT_DECLARED');
    await rejectsWith(() => store.createKey(owner, 'other', { access: 'read' }), 'DATA_NOT_DECLARED');
    await rejectsWith(() => store.createKey(owner, 'notes', { access: 'admin' }), 'DATA_INVALID');
    await rejectsWith(() => store.createKey(owner, 'notes', { maxUses: 0 }), 'DATA_INVALID');
    await rejectsWith(() => store.createKey(owner, 'notes', { expiresInSeconds: 10 }), 'DATA_INVALID');
    await rejectsWith(() => store.createKey(owner, 'notes', { scope: 'all' }), 'DATA_INVALID');
    await rejectsWith(() => store.createKey(reader, 'notes', {}), 'DATA_NOT_DECLARED');
  });

  it('lists metadata only and caps the number of active keys', async () => {
    const { store } = setup();
    const created = await store.createKey(owner, 'notes', { access: 'readwrite', label: 'for the timetable app' });
    const listed = await store.listKeys(owner);
    expect(listed).toEqual([expect.objectContaining({ keyId: created.keyId, store: 'notes', access: 'readwrite', status: 'active', uses: 0, maxUses: 1, label: 'for the timetable app' })]);
    expect(JSON.stringify(listed)).not.toContain(created.key);
    for (let index = 1; index < STORE_MAX_LIVE_KEYS_PER_OWNER; index += 1) await store.createKey(owner, 'notes', {});
    await rejectsWith(() => store.createKey(owner, 'notes', {}), 'DATA_QUOTA');
  });
});

describe('redeeming a key binds a grant to the reader', () => {
  it('asks the user once, then the reader works without the key; the key is single use', async () => {
    const { store, consents, nativeGrants, events } = setup();
    await store.storeSet(owner, 'notes', 'today', { text: 'hello' });
    const { key } = await store.createKey(owner, 'notes', { access: 'read' });
    const grant = await store.redeemKey(reader, key);
    expect(grant).toEqual(expect.objectContaining({ owner: 'edu.fees', ownerName: 'Fees', store: 'notes', access: 'read' }));
    expect(consents).toEqual([{ reader: 'edu.later', owner: 'edu.fees', store: 'notes', access: 'read' }]);
    expect(nativeGrants).toEqual(new Set(['sread:edu.later>edu.fees:notes']));
    expect((await store.sharedGet(reader, 'edu.fees', 'notes', 'today'))?.value).toEqual({ text: 'hello' });
    expect(await store.sharedList(reader, 'edu.fees', 'notes')).toEqual([expect.objectContaining({ item: 'today', by: 'edu.fees' })]);
    expect(await store.myGrants(reader)).toEqual([expect.objectContaining({ owner: 'edu.fees', store: 'notes', access: 'read' })]);
    // A leaked, already-used key is worth nothing to anyone else.
    await rejectsWith(store.redeemKey(thief, key), 'KEY_INVALID');
    await rejectsWith(store.sharedGet(thief, 'edu.fees', 'notes', 'today'), 'DATA_UNAVAILABLE');
    expect(events.some((event) => event.action === 'redeem' && event.outcome === 'ok' && event.reader === 'edu.later')).toBe(true);
  });

  it('enforces read / write / readwrite on every call', async () => {
    const { store } = setup();
    await store.storeSet(owner, 'notes', 'a', 1);
    await store.redeemKey(reader, (await store.createKey(owner, 'notes', { access: 'write' })).key);
    await rejectsWith(store.sharedGet(reader, 'edu.fees', 'notes', 'a'), 'DATA_UNAVAILABLE');
    await rejectsWith(store.sharedList(reader, 'edu.fees', 'notes'), 'DATA_UNAVAILABLE');
    expect(await store.sharedSet(reader, 'edu.fees', 'notes', 'b', { from: 'later' })).toEqual(expect.objectContaining({ item: 'b' }));
    expect((await store.storeGet(owner, 'notes', 'b'))).toEqual(expect.objectContaining({ value: { from: 'later' }, by: 'edu.later' }));
    // A second key adds read; the grant becomes readwrite after a new consent.
    await store.redeemKey(reader, (await store.createKey(owner, 'notes', { access: 'read' })).key);
    expect((await store.myGrants(reader))[0].access).toBe('readwrite');
    expect((await store.sharedGet(reader, 'edu.fees', 'notes', 'a'))?.value).toBe(1);
    expect(await store.sharedDelete(reader, 'edu.fees', 'notes', 'a')).toBe(true);
  });

  it('a reader that declared only read access cannot redeem a write key', async () => {
    const { store } = setup();
    await rejectsWith(store.redeemKey(readOnlyReader, (await store.createKey(owner, 'notes', { access: 'readwrite' })).key), 'KEY_INVALID');
    await rejectsWith(store.redeemKey(undeclared, (await store.createKey(owner, 'notes', { access: 'read' })).key), 'DATA_NOT_DECLARED');
    await rejectsWith(store.redeemKey({ ...owner, sharing: { ...ownerSharing, keyAccess: 'read' } }, (await store.createKey(owner, 'notes', { access: 'read' })).key), 'KEY_INVALID');
  });

  it('a declined consent creates no grant and gives the use back', async () => {
    const harness = setup({ decline: true });
    const { key, keyId } = await harness.store.createKey(owner, 'notes', { access: 'read' });
    await rejectsWith(harness.store.redeemKey(reader, key), 'DATA_GRANT_DECLINED');
    expect(await harness.store.myGrants(reader)).toEqual([]);
    expect((await harness.store.listKeys(owner)).find((item) => item.keyId === keyId)?.uses).toBe(0);
    harness.setDecline(false);
    expect((await harness.store.redeemKey(reader, key)).access).toBe('read');
  });

  it('uniform KEY_INVALID for malformed, unknown, expired and revoked keys', async () => {
    const { store, advance } = setup();
    const expiring = await store.createKey(owner, 'notes', { access: 'read', expiresInSeconds: 60 });
    const revoked = await store.createKey(owner, 'notes', { access: 'read' });
    await store.revokeKey(owner, revoked.keyId);
    advance(61_000);
    const errors: string[] = [];
    for (const attempt of ['nope', 'ZZZZ-ZZZZ-ZZZZ', expiring.key, revoked.key]) {
      try { await store.redeemKey(reader, attempt); } catch (error) { errors.push(`${code(error)}:${(error as Error).message}`); }
    }
    expect(new Set(errors)).toEqual(new Set(['KEY_INVALID:This access key is not valid']));
  });

  it('locks a reader out after repeated failures, then globally, and the lock expires', async () => {
    const { store, advance } = setup();
    const good = await store.createKey(owner, 'notes', { access: 'read', maxUses: 10 });
    for (let index = 0; index < REDEEM_MAX_FAILURES_PER_APP; index += 1) await rejectsWith(store.redeemKey(thief, `AAAA-AAAA-AA${STORE_KEY_ALPHABET[index]}0`), 'KEY_INVALID');
    // Even the right key is refused while locked: guessing gets no signal.
    await rejectsWith(store.redeemKey(thief, good.key), 'RATE_LIMITED');
    expect((await store.redeemKey(reader, good.key)).access).toBe('read');
    advance(REDEEM_WINDOW_MS + 1);
    expect((await store.redeemKey(thief, good.key)).access).toBe('read');
    // Global ceiling across many reader ids.
    for (let index = 0; index < REDEEM_MAX_FAILURES_GLOBAL; index += 1) {
      await store.redeemKey({ id: `edu.x${index}`, sharing: reader.sharing }, 'AAAA-AAAA-AAAA').catch(() => undefined);
    }
    // Any app with a recent failure is now locked, even with the right key...
    await rejectsWith(store.redeemKey({ id: 'edu.x0', sharing: reader.sharing }, good.key), 'RATE_LIMITED');
    // ...but an honest app redeeming its first key correctly is not locked out by the attack.
    expect((await store.redeemKey({ id: 'edu.fresh', sharing: reader.sharing }, good.key)).access).toBe('read');
  });

  it('honours maxUses and a grant lifetime', async () => {
    const { store, advance, nativeGrants } = setup();
    const shared = await store.createKey(owner, 'notes', { access: 'read', maxUses: 2, grantTtlSeconds: 3600 });
    await store.redeemKey(reader, shared.key);
    await store.redeemKey(readOnlyReader, shared.key);
    await rejectsWith(store.redeemKey(thief, shared.key), 'KEY_INVALID');
    advance(3601_000);
    await rejectsWith(store.sharedList(reader, 'edu.fees', 'notes'), 'DATA_UNAVAILABLE');
    expect(nativeGrants.has('sread:edu.later>edu.fees:notes')).toBe(false);
    expect(await store.myGrants(readOnlyReader)).toEqual([]);
  });

  it('two readers racing for one single-use key: only one gets it', async () => {
    const { store } = setup();
    const { key } = await store.createKey(owner, 'notes', { access: 'read' });
    const results = await Promise.allSettled([store.redeemKey(reader, key), store.redeemKey(thief, key)]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  });
});

describe('owner control, quotas and isolation', () => {
  it('revoking a key with its grants, or one grant, cuts the reader off at once (native too)', async () => {
    const { store, nativeGrants } = setup();
    const created = await store.createKey(owner, 'notes', { access: 'readwrite', maxUses: 2 });
    await store.redeemKey(reader, created.key);
    await store.redeemKey(readOnlyReader, (await store.createKey(owner, 'notes', { access: 'read' })).key);
    expect((await store.listGrants(owner, 'notes')).map((grant) => grant.reader).sort()).toEqual(['edu.later', 'edu.viewer']);
    expect(await store.revokeKey(owner, created.keyId, { revokeGrants: true })).toEqual({ revoked: true, grantsRevoked: 1 });
    await rejectsWith(store.sharedList(reader, 'edu.fees', 'notes'), 'DATA_UNAVAILABLE');
    expect([...nativeGrants]).toEqual(['sread:edu.viewer>edu.fees:notes']);
    expect(await store.revokeGrant(owner, 'notes', 'edu.viewer')).toBe(true);
    await rejectsWith(store.sharedList(readOnlyReader, 'edu.fees', 'notes'), 'DATA_UNAVAILABLE');
    expect(nativeGrants.size).toBe(0);
  });

  it('a reader can release its own grant and never sees anyone else\'s', async () => {
    const { store } = setup();
    await store.redeemKey(reader, (await store.createKey(owner, 'notes', { access: 'read' })).key);
    expect(await store.myGrants(thief)).toEqual([]);
    expect(await store.releaseGrant(thief, 'edu.fees', 'notes')).toBe(false);
    expect(await store.releaseGrant(reader, 'edu.fees', 'notes')).toBe(true);
    expect(await store.myGrants(reader)).toEqual([]);
  });

  it('writers stay inside the shared store and under their own quota', async () => {
    const { store, storage } = setup();
    await store.redeemKey(reader, (await store.createKey(owner, 'notes', { access: 'write' })).key);
    await rejectsWith(() => store.sharedSet(reader, 'edu.fees', 'notes', '../preferences.x', 1), 'DATA_INVALID');
    await rejectsWith(() => store.sharedSet(reader, 'edu.fees', 'notes', 'a/b', 1), 'DATA_INVALID');
    await rejectsWith(store.sharedSet(reader, 'edu.fees', 'scores', 'a', 1), 'DATA_UNAVAILABLE');
    const chunk = 'x'.repeat(60_000);
    await store.sharedSet(reader, 'edu.fees', 'notes', 'one', chunk);
    await store.sharedSet(reader, 'edu.fees', 'notes', 'two', chunk);
    await rejectsWith(store.sharedSet(reader, 'edu.fees', 'notes', 'three', chunk), 'DATA_QUOTA');
    expect(STORE_MAX_WRITER_BYTES).toBeLessThan(3 * 60_002);
    for (const key of storage.map.keys()) expect(key.startsWith(STORE_STORAGE_PREFIX)).toBe(true);
  });

  it('owner gone, disabled or blocked: uniform DATA_UNAVAILABLE; withdrawn store is deleted', async () => {
    const harness = setup();
    await harness.store.storeSet(owner, 'notes', 'a', 1);
    await harness.store.redeemKey(reader, (await harness.store.createKey(owner, 'notes', { access: 'read' })).key);
    harness.state.ownerState = { ...harness.state.ownerState!, enabled: false };
    await rejectsWith(harness.store.sharedGet(reader, 'edu.fees', 'notes', 'a'), 'DATA_UNAVAILABLE');
    harness.state.ownerState = { ...harness.state.ownerState!, enabled: true, dataSharingBlocked: true };
    await rejectsWith(harness.store.sharedGet(reader, 'edu.fees', 'notes', 'a'), 'DATA_UNAVAILABLE');
    await rejectsWith(harness.store.sharedGet(reader, 'edu.nobody', 'notes', 'a'), 'DATA_UNAVAILABLE');
    harness.state.ownerState = { name: 'Fees', enabled: true, dataSharingBlocked: false, sharing: parseManifestSharing({ stores: [{ name: 'scores', access: 'read' }] }, 'edu.fees') };
    await rejectsWith(harness.store.sharedGet(reader, 'edu.fees', 'notes', 'a'), 'DATA_UNAVAILABLE');
    expect([...harness.storage.map.keys()].some((key) => key.includes('notes/'))).toBe(false);
  });

  it('owner uninstall drops stores, keys and grants; reader uninstall drops its grants', async () => {
    const { store, storage, nativeGrants } = setup();
    await store.storeSet(owner, 'notes', 'a', 1);
    const { key } = await store.createKey(owner, 'notes', { access: 'read', maxUses: 3 });
    await store.redeemKey(reader, key);
    await store.redeemKey(readOnlyReader, key);
    await store.dropReader('edu.viewer');
    expect(await store.myGrants(readOnlyReader)).toEqual([]);
    expect(nativeGrants).toEqual(new Set(['sread:edu.later>edu.fees:notes']));
    await store.dropOwner('edu.fees');
    expect([...storage.map.keys()].filter((path) => store.ownerOfPath(path) === 'edu.fees')).toEqual([]);
    expect(nativeGrants.size).toBe(0);
  });

  it('returns copies, never live references', async () => {
    const { store } = setup();
    const value = { list: [1, 2] };
    await store.storeSet(owner, 'notes', 'a', value);
    value.list.push(3);
    const first = await store.storeGet(owner, 'notes', 'a');
    (first!.value as { list: number[] }).list.push(9);
    expect((await store.storeGet(owner, 'notes', 'a'))!.value).toEqual({ list: [1, 2] });
  });
});
