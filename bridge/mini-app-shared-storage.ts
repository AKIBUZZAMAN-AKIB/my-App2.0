/**
 * Key-based shared storage between mini apps (extends the `dataSharing` capability).
 *
 * Problem it solves: `sharing.offers[].to` needs the reader's id in the owner's manifest, so an
 * app published later cannot be given access without re-publishing the owner. Here the owner
 * declares named storage areas ("stores") and, at run time, generates short access keys for one
 * store with one permission: read, write or readwrite.
 *
 * Security model (see docs/mini-app-shared-storage.md for the research behind it):
 *
 *  - A key is an invitation / pairing code, not a password. A reader redeems it once
 *    (`data.redeemKey`), the user confirms in native trusted UI, and the result is a *grant*
 *    bound to the reader's session-derived app id (like Android's grantUriPermission, bound
 *    to a package, or a holder-of-key token). After that the key is never sent again, so a key
 *    that leaks from logs or analytics later is useless (single use by default, short expiry).
 *  - Keys: 12 Crockford base32 characters (60 bits), shown as XXXX-XXXX-XXXX. Only an
 *    HMAC-SHA-256 digest (with a host pepper kept in native secure storage) is stored, so the
 *    preference file alone does not reveal or allow brute-forcing keys. The digest is compared
 *    in constant time. Failed redemptions are rate limited per reader and globally, persisted,
 *    and every failure answers the same KEY_INVALID (malformed, unknown, expired, used up,
 *    revoked, owner gone: indistinguishable).
 *  - Permissions are enforced twice: here, and natively (sread:/swrite: policy keys that
 *    exist only as share grants the user confirmed).
 *  - Shared data lives in a host-only namespace per owner store. A writer can never reach the
 *    owner's private preferences/secureStorage/WebView profile. Writers have byte quotas.
 *  - Owners list and revoke keys and grants; uninstall / clear data / dataSharing block drop
 *    everything the owner shared; a reader's grants go when it is uninstalled or blocked.
 */
import { isMiniAppId, isMiniAppTopic } from './mini-app-native-policy';
import { sharingError, type ManifestSharing, type SharingAccess, type SharingStorage } from './mini-app-data-sharing';

export const STORE_STORAGE_PREFIX = 'nativekit.appBrowser.sharedStore.v1.';
export const STORE_KEY_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const STORE_KEY_CHARS = 12; // 12 x 5 bits = 60 bits
export const STORE_KEY_DEFAULT_TTL_SECONDS = 24 * 3600;
export const STORE_KEY_MIN_TTL_SECONDS = 60;
export const STORE_KEY_MAX_TTL_SECONDS = 30 * 24 * 3600;
export const STORE_KEY_MAX_USES = 100;
export const STORE_MAX_LIVE_KEYS_PER_OWNER = 32;
export const STORE_MAX_GRANTS_PER_STORE = 64;
export const STORE_MAX_ITEMS = 256;
export const STORE_MAX_VALUE_BYTES = 65_536;
export const STORE_MAX_STORE_BYTES = 524_288;
export const STORE_MAX_OWNER_BYTES = 1_048_576;
export const STORE_MAX_WRITER_BYTES = 131_072;
export const REDEEM_WINDOW_MS = 15 * 60_000;
export const REDEEM_MAX_FAILURES_PER_APP = 5;
export const REDEEM_MAX_FAILURES_GLOBAL = 30;
const DEAD_KEY_RETENTION_MS = 7 * 24 * 3600_000;
const ITEM_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export type StoreKeyStatus = 'active' | 'expired' | 'used' | 'revoked';

type KeyRecord = {
  v: 1; id: string; owner: string; store: string; access: SharingAccess; digest: string;
  createdAt: string; expiresAt: string; maxUses: number; uses: number;
  label?: string; grantTtlSeconds?: number; revokedAt?: string;
};
type GrantRecord = {
  v: 1; owner: string; store: string; reader: string; access: SharingAccess; keyId: string;
  grantedAt: string; expiresAt?: string;
};
type ItemRecord = { v: 1; value: unknown; bytes: number; updatedAt: string; by: string };
type FailureRecord = { v: 1; at: number[] };

export type StoreAppState = { name?: string; sharing?: ManifestSharing; enabled: boolean; dataSharingBlocked: boolean };
/** The calling app, always from the host session. `context` is passed through to confirmGrant. */
export type StoreCaller = { id: string; name?: string; sharing?: ManifestSharing; context?: unknown };

export type StoreAuditEvent = {
  owner: string;
  reader?: string;
  store: string;
  item?: string;
  keyId?: string;
  action: 'createKey' | 'revokeKey' | 'redeem' | 'revokeGrant' | 'releaseGrant' | 'expireGrant' | 'get' | 'list' | 'set' | 'delete' | 'prune';
  outcome: 'ok' | 'unavailable' | 'denied' | 'invalid' | 'locked' | 'declined';
  bytes?: number;
};

export type SharedStorageOptions = {
  storage: SharingStorage;
  resolveApp(appId: string): Promise<StoreAppState | undefined>;
  /** Returns the host pepper (>= 32 random bytes) kept outside preferences. */
  pepper(): Promise<Uint8Array>;
  /** Native trusted-UI confirmation that adds the reader's grant; throws when declined. */
  confirmGrant(reader: StoreCaller, owner: { id: string; name: string }, store: string, access: SharingAccess): Promise<void>;
  /** Removes the reader's native sread:/swrite: grant for one owner store. */
  removeNativeGrant(readerId: string, ownerId: string, store: string): Promise<void>;
  audit?(event: StoreAuditEvent): void;
  now?(): Date;
  random?(bytes: Uint8Array): Uint8Array;
};

const canRead = (access: SharingAccess | undefined) => access === 'read' || access === 'readwrite';
const canWrite = (access: SharingAccess | undefined) => access === 'write' || access === 'readwrite';
const covers = (have: SharingAccess | undefined, want: SharingAccess) => (!canRead(want) || canRead(have)) && (!canWrite(want) || canWrite(have));
function union(a: SharingAccess, b: SharingAccess): SharingAccess {
  const read = canRead(a) || canRead(b);
  const write = canWrite(a) || canWrite(b);
  return read && write ? 'readwrite' : read ? 'read' : 'write';
}

function b64(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}
function unb64(input: string): string | undefined {
  try {
    const binary = atob(input.replaceAll('-', '+').replaceAll('_', '/'));
    return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
  } catch { return undefined; }
}

const P = STORE_STORAGE_PREFIX;
const keyPath = (owner: string, id: string) => `${P}k.${b64(owner)}.${id}`;
const digestPath = (digest: string) => `${P}d.${digest}`;
const grantPrefix = (owner: string) => `${P}g.${b64(owner)}.`;
const grantPath = (owner: string, store: string, reader: string) => `${grantPrefix(owner)}${store}.${b64(reader)}`;
const itemPrefix = (owner: string, store: string) => `${P}i.${b64(owner)}.${store}/`;
const ownerItemPrefix = (owner: string) => `${P}i.${b64(owner)}.`;
const failurePath = (reader: string) => `${P}f.${b64(reader)}`;
const GLOBAL_FAILURES = `${P}f.*`;

/** Uppercases, drops spaces and dashes, maps I/L to 1 and O to 0. Undefined when malformed. */
export function normalizeStoreKey(input: unknown): string | undefined {
  if (typeof input !== 'string' || input.length > 64) return undefined;
  const value = input.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
  return value.length === STORE_KEY_CHARS && [...value].every((char) => STORE_KEY_ALPHABET.includes(char)) ? value : undefined;
}

export function formatStoreKey(normalized: string): string {
  return normalized.match(/.{1,4}/g)!.join('-');
}

/** Constant-time comparison of two equal-length hex digests. */
export function timingSafeEqualHex(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return diff === 0;
}

function parse<T>(raw: string | null | undefined): T | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && value.v === 1 ? value as T : undefined;
  } catch { return undefined; }
}

function encodeValue(value: unknown): { text: string; copy: unknown; bytes: number } {
  let text: string | undefined;
  try { text = JSON.stringify(value === undefined ? null : value); } catch { text = undefined; }
  if (text === undefined) throw sharingError('DATA_INVALID', 'Stored value must be plain JSON');
  const bytes = new TextEncoder().encode(text).byteLength;
  if (bytes > STORE_MAX_VALUE_BYTES) throw sharingError('DATA_TOO_LARGE', `Stored value exceeds ${STORE_MAX_VALUE_BYTES} bytes`);
  return { text, copy: JSON.parse(text), bytes };
}

const invalidKey = () => sharingError('KEY_INVALID', 'This access key is not valid');
const unavailable = () => sharingError('DATA_UNAVAILABLE', 'This shared storage is not available');

export function createSharedStorage(options: SharedStorageOptions) {
  const { storage } = options;
  const now = () => options.now?.() ?? new Date();
  const random = options.random ?? ((bytes: Uint8Array) => crypto.getRandomValues(bytes));
  const audit = (event: StoreAuditEvent) => { try { options.audit?.(event); } catch { /* audit never breaks a call */ } };
  const chains = new Map<string, Promise<void>>();
  const pendingRedemptions = new Set<string>();
  let hmacKey: Promise<CryptoKey> | undefined;

  function serial<T>(lane: string, run: () => Promise<T>): Promise<T> {
    const previous = chains.get(lane) ?? Promise.resolve();
    const next = previous.then(run, run);
    const settled = next.then(() => undefined, () => undefined);
    chains.set(lane, settled);
    void settled.then(() => { if (chains.get(lane) === settled) chains.delete(lane); });
    return next;
  }

  async function digest(normalized: string): Promise<string> {
    hmacKey ??= (async () => {
      const pepper = await options.pepper();
      if (!(pepper instanceof Uint8Array) || pepper.byteLength < 32) throw sharingError('DATA_UNAVAILABLE', 'Shared storage keys are unavailable on this device');
      return crypto.subtle.importKey('raw', new Uint8Array(pepper), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    })();
    let key: CryptoKey;
    try { key = await hmacKey; } catch (error) { hmacKey = undefined; throw error; }
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`nk.share.key.v1:${normalized}`)));
    return Array.from(mac, (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  function randomCode(chars: number): string {
    // 32 divides 256, so byte & 31 is exactly uniform.
    return Array.from(random(new Uint8Array(chars)), (byte) => STORE_KEY_ALPHABET[byte & 31]).join('');
  }

  async function keysWithPrefix(prefix: string): Promise<string[]> {
    return (await storage.keys()).filter((key) => typeof key === 'string' && key.startsWith(prefix));
  }

  function declaredStore(sharing: ManifestSharing | undefined, store: string) {
    return sharing?.stores?.find((item) => item.name === store);
  }

  function assertStoreName(store: unknown): asserts store is string {
    if (!isMiniAppTopic(store)) throw sharingError('DATA_INVALID', 'Store name must be a lowercase name like "notes"');
  }
  function assertItem(item: unknown): asserts item is string {
    if (typeof item !== 'string' || !ITEM_RE.test(item)) throw sharingError('DATA_INVALID', 'Item name must be 1-128 letters, digits, dots, dashes or underscores');
  }
  function assertOwnStore(owner: StoreCaller, store: unknown): asserts store is string {
    assertStoreName(store);
    if (!declaredStore(owner.sharing, store)) throw sharingError('DATA_NOT_DECLARED', `sharing.stores does not declare ${store}`);
  }

  function keyStatus(record: KeyRecord, at: number): StoreKeyStatus {
    if (record.revokedAt) return 'revoked';
    if (Date.parse(record.expiresAt) <= at) return 'expired';
    if (record.uses >= record.maxUses) return 'used';
    return 'active';
  }

  async function ownerKeyRecords(owner: string): Promise<Array<{ path: string; record: KeyRecord }>> {
    const result: Array<{ path: string; record: KeyRecord }> = [];
    for (const path of await keysWithPrefix(`${P}k.${b64(owner)}.`)) {
      const record = parse<KeyRecord>(await storage.get(path));
      if (record && record.owner === owner) result.push({ path, record });
    }
    return result;
  }

  async function deleteKey(path: string, record: KeyRecord | undefined): Promise<void> {
    if (record?.digest) await storage.remove(digestPath(record.digest));
    await storage.remove(path);
  }

  async function grantRecords(owner: string): Promise<Array<{ path: string; record: GrantRecord }>> {
    const result: Array<{ path: string; record: GrantRecord }> = [];
    for (const path of await keysWithPrefix(grantPrefix(owner))) {
      const record = parse<GrantRecord>(await storage.get(path));
      if (record && record.owner === owner && path === grantPath(owner, record.store, record.reader)) result.push({ path, record });
    }
    return result;
  }

  async function removeGrant(record: GrantRecord, action: StoreAuditEvent['action'], removeNative = true): Promise<void> {
    await storage.remove(grantPath(record.owner, record.store, record.reader));
    if (removeNative) await options.removeNativeGrant(record.reader, record.owner, record.store).catch(() => undefined);
    audit({ owner: record.owner, reader: record.reader, store: record.store, keyId: record.keyId, action, outcome: 'ok' });
  }

  async function storeItems(owner: string, store: string): Promise<Array<{ item: string; record: ItemRecord }>> {
    const prefix = itemPrefix(owner, store);
    const result: Array<{ item: string; record: ItemRecord }> = [];
    for (const path of await keysWithPrefix(prefix)) {
      const record = parse<ItemRecord>(await storage.get(path));
      if (record) result.push({ item: path.slice(prefix.length), record });
    }
    return result;
  }

  async function ownerBytes(owner: string): Promise<number> {
    let total = 0;
    for (const path of await keysWithPrefix(ownerItemPrefix(owner))) total += parse<ItemRecord>(await storage.get(path))?.bytes ?? 0;
    return total;
  }

  /** Deletes one store of an owner: items, keys and grants (store withdrawn by an update). */
  async function dropStore(owner: string, store: string): Promise<void> {
    for (const path of await keysWithPrefix(itemPrefix(owner, store))) await storage.remove(path);
    for (const { path, record } of await ownerKeyRecords(owner)) if (record.store === store) await deleteKey(path, record);
    for (const { record } of await grantRecords(owner)) if (record.store === store) await removeGrant(record, 'prune');
    audit({ owner, store, action: 'prune', outcome: 'ok' });
  }

  async function resolve(appId: string): Promise<StoreAppState | undefined> {
    try { return await options.resolveApp(appId); } catch { return undefined; }
  }

  /**
   * Every reader access: the reader's declaration, its own bound grant, the grant's access
   * and expiry, and the owner's current state and declaration. Any miss is DATA_UNAVAILABLE.
   */
  async function assertGrant(reader: StoreCaller, ownerId: unknown, store: unknown, want: SharingAccess, action: StoreAuditEvent['action']): Promise<GrantRecord> {
    if (!isMiniAppId(ownerId)) throw sharingError('DATA_INVALID', 'Owner must be a mini-app id');
    assertStoreName(store);
    if (ownerId === reader.id) throw sharingError('DATA_INVALID', 'Use data.storeGet / data.storeSet for your own stores');
    if (!covers(reader.sharing?.keyAccess, want)) {
      audit({ owner: ownerId, reader: reader.id, store, action, outcome: 'denied' });
      throw sharingError('DATA_NOT_DECLARED', `sharing.keyAccess does not allow ${want}`);
    }
    const grant = parse<GrantRecord>(await storage.get(grantPath(ownerId, store, reader.id)));
    const owner = await resolve(ownerId);
    const declared = declaredStore(owner?.sharing, store);
    let ok = !!grant && grant.reader === reader.id && grant.owner === ownerId && grant.store === store && covers(grant.access, want)
      && !!owner && owner.enabled && !owner.dataSharingBlocked && !!declared && covers(declared.access, want);
    if (grant && grant.expiresAt && Date.parse(grant.expiresAt) <= now().getTime()) {
      ok = false;
      await serial(ownerId, () => removeGrant(grant, 'expireGrant')).catch(() => undefined);
    }
    if (owner && !declared) await serial(ownerId, () => dropStore(ownerId, store)).catch(() => undefined);
    if (!ok) {
      audit({ owner: ownerId, reader: reader.id, store, action, outcome: 'unavailable' });
      throw unavailable();
    }
    return grant!;
  }

  async function writeItem(owner: string, store: string, item: string, value: unknown, by: string, writerLimited: boolean) {
    const encoded = encodeValue(value);
    const items = await storeItems(owner, store);
    const existing = items.find((entry) => entry.item === item);
    if (!existing && items.length >= STORE_MAX_ITEMS) throw sharingError('DATA_QUOTA', `At most ${STORE_MAX_ITEMS} items per store`);
    const storeBytes = items.reduce((sum, entry) => sum + (entry.item === item ? 0 : entry.record.bytes), 0) + encoded.bytes;
    if (storeBytes > STORE_MAX_STORE_BYTES) throw sharingError('DATA_QUOTA', `A store is limited to ${STORE_MAX_STORE_BYTES} bytes`);
    const total = (await ownerBytes(owner)) - (existing?.record.bytes ?? 0) + encoded.bytes;
    if (total > STORE_MAX_OWNER_BYTES) throw sharingError('DATA_QUOTA', `Shared stores of one app are limited to ${STORE_MAX_OWNER_BYTES} bytes`);
    if (writerLimited) {
      const writerBytes = items.reduce((sum, entry) => sum + (entry.item !== item && entry.record.by === by ? entry.record.bytes : 0), 0) + encoded.bytes;
      if (writerBytes > STORE_MAX_WRITER_BYTES) throw sharingError('DATA_QUOTA', `Another app may write at most ${STORE_MAX_WRITER_BYTES} bytes into one store`);
    }
    const record: ItemRecord = { v: 1, value: encoded.copy, bytes: encoded.bytes, updatedAt: now().toISOString(), by };
    await storage.set(`${itemPrefix(owner, store)}${item}`, JSON.stringify(record));
    return { store, item, bytes: encoded.bytes, updatedAt: record.updatedAt };
  }

  async function readItem(owner: string, store: string, item: string) {
    const record = parse<ItemRecord>(await storage.get(`${itemPrefix(owner, store)}${item}`));
    if (!record) return null;
    // A fresh structural copy every time: no caller ever holds a live reference.
    return { store, item, value: JSON.parse(JSON.stringify(record.value ?? null)), bytes: record.bytes, updatedAt: record.updatedAt, by: record.by };
  }

  async function listItems(owner: string, store: string) {
    return (await storeItems(owner, store)).sort((a, b) => (a.item < b.item ? -1 : a.item > b.item ? 1 : 0))
      .map(({ item, record }) => ({ item, bytes: record.bytes, updatedAt: record.updatedAt, by: record.by }));
  }

  async function failures(path: string, at: number): Promise<number[]> {
    return (parse<FailureRecord>(await storage.get(path))?.at ?? []).filter((time) => typeof time === 'number' && time > at - REDEEM_WINDOW_MS && time <= at);
  }

  async function recordFailure(readerId: string, at: number): Promise<void> {
    for (const path of [failurePath(readerId), GLOBAL_FAILURES]) {
      const list = [...await failures(path, at), at].slice(-64);
      await storage.set(path, JSON.stringify({ v: 1, at: list }));
    }
  }

  return {
    // ---------- owner: its own stores ----------
    async storeGet(owner: StoreCaller, store: unknown, item: unknown) {
      assertOwnStore(owner, store);
      assertItem(item);
      return readItem(owner.id, store, item);
    },

    storeSet(owner: StoreCaller, store: unknown, item: unknown, value: unknown) {
      assertOwnStore(owner, store);
      assertItem(item);
      return serial(owner.id, async () => {
        const result = await writeItem(owner.id, store, item, value, owner.id, false);
        audit({ owner: owner.id, store, item, action: 'set', outcome: 'ok', bytes: result.bytes });
        return result;
      });
    },

    storeDelete(owner: StoreCaller, store: unknown, item: unknown) {
      assertOwnStore(owner, store);
      assertItem(item);
      return serial(owner.id, async () => {
        const path = `${itemPrefix(owner.id, store)}${item}`;
        if (!parse<ItemRecord>(await storage.get(path))) return false;
        await storage.remove(path);
        audit({ owner: owner.id, store, item, action: 'delete', outcome: 'ok' });
        return true;
      });
    },

    async storeList(owner: StoreCaller, store: unknown) {
      assertOwnStore(owner, store);
      return listItems(owner.id, store);
    },

    // ---------- owner: access keys and grants ----------
    /**
     * Generates one access key for one store. The plain key is returned exactly once; only its
     * HMAC digest is stored. `access` may not exceed what the manifest declares for the store.
     */
    createKey(owner: StoreCaller, store: unknown, input: unknown = {}) {
      assertOwnStore(owner, store);
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw sharingError('DATA_INVALID', 'Key options must be an object');
      const raw = input as Record<string, unknown>;
      const extra = Object.keys(raw).filter((key) => !['access', 'expiresInSeconds', 'maxUses', 'label', 'grantTtlSeconds'].includes(key));
      if (extra.length) throw sharingError('DATA_INVALID', `Unknown key options: ${extra.join(', ')}`);
      const access = (raw.access ?? 'read') as SharingAccess;
      if (!['read', 'write', 'readwrite'].includes(access)) throw sharingError('DATA_INVALID', 'access must be "read", "write" or "readwrite"');
      const declared = declaredStore(owner.sharing, store)!;
      if (!covers(declared.access, access)) throw sharingError('DATA_NOT_DECLARED', `sharing.stores allows at most "${declared.access}" for ${store}`);
      const ttl = raw.expiresInSeconds ?? STORE_KEY_DEFAULT_TTL_SECONDS;
      if (!Number.isInteger(ttl) || (ttl as number) < STORE_KEY_MIN_TTL_SECONDS || (ttl as number) > STORE_KEY_MAX_TTL_SECONDS) throw sharingError('DATA_INVALID', `expiresInSeconds must be ${STORE_KEY_MIN_TTL_SECONDS}-${STORE_KEY_MAX_TTL_SECONDS}`);
      const maxUses = raw.maxUses ?? 1;
      if (!Number.isInteger(maxUses) || (maxUses as number) < 1 || (maxUses as number) > STORE_KEY_MAX_USES) throw sharingError('DATA_INVALID', `maxUses must be 1-${STORE_KEY_MAX_USES}`);
      const grantTtl = raw.grantTtlSeconds;
      if (grantTtl !== undefined && (!Number.isInteger(grantTtl) || (grantTtl as number) < STORE_KEY_MIN_TTL_SECONDS || (grantTtl as number) > 365 * 24 * 3600)) throw sharingError('DATA_INVALID', 'grantTtlSeconds must be 60 seconds to 1 year');
      if (raw.label !== undefined && (typeof raw.label !== 'string' || raw.label.length > 80)) throw sharingError('DATA_INVALID', 'label must be a string of at most 80 characters');
      return serial(owner.id, async () => {
        const at = now();
        let live = 0;
        for (const { path, record } of await ownerKeyRecords(owner.id)) {
          const status = keyStatus(record, at.getTime());
          if (status === 'active') { live += 1; continue; }
          // Dead keys (revoked, expired, used up) are kept a week for listKeys, then dropped.
          const deadSince = Date.parse(record.revokedAt ?? (status === 'used' ? record.createdAt : record.expiresAt));
          if (at.getTime() - deadSince > DEAD_KEY_RETENTION_MS) await deleteKey(path, record);
        }
        if (live >= STORE_MAX_LIVE_KEYS_PER_OWNER) throw sharingError('DATA_QUOTA', `At most ${STORE_MAX_LIVE_KEYS_PER_OWNER} active keys per app; revoke some first`);
        let normalized = '';
        let hash = '';
        for (let attempt = 0; attempt < 4; attempt += 1) {
          normalized = randomCode(STORE_KEY_CHARS);
          hash = await digest(normalized);
          if (!(await storage.get(digestPath(hash)))) break;
          hash = '';
        }
        if (!hash) throw sharingError('DATA_UNAVAILABLE', 'Could not generate a key; try again');
        const id = `k_${randomCode(10).toLowerCase()}`;
        const record: KeyRecord = {
          v: 1, id, owner: owner.id, store, access, digest: hash, createdAt: at.toISOString(),
          expiresAt: new Date(at.getTime() + (ttl as number) * 1000).toISOString(), maxUses: maxUses as number, uses: 0,
          ...(raw.label !== undefined ? { label: raw.label as string } : {}),
          ...(grantTtl !== undefined ? { grantTtlSeconds: grantTtl as number } : {}),
        };
        await storage.set(keyPath(owner.id, id), JSON.stringify(record));
        await storage.set(digestPath(hash), JSON.stringify({ v: 1, owner: owner.id, id }));
        audit({ owner: owner.id, store, keyId: id, action: 'createKey', outcome: 'ok' });
        return { key: formatStoreKey(normalized), keyId: id, store, access, expiresAt: record.expiresAt, maxUses: record.maxUses, ...(record.label ? { label: record.label } : {}), ...(record.grantTtlSeconds ? { grantTtlSeconds: record.grantTtlSeconds } : {}) };
      });
    },

    /** Key metadata only (never the key or its digest). */
    async listKeys(owner: StoreCaller, store?: unknown) {
      if (store !== undefined) assertStoreName(store);
      const at = now().getTime();
      return (await ownerKeyRecords(owner.id)).map(({ record }) => record).filter((record) => store === undefined || record.store === store)
        .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
        .map((record) => ({ keyId: record.id, store: record.store, access: record.access, status: keyStatus(record, at), createdAt: record.createdAt, expiresAt: record.expiresAt, maxUses: record.maxUses, uses: record.uses, ...(record.label ? { label: record.label } : {}), ...(record.grantTtlSeconds ? { grantTtlSeconds: record.grantTtlSeconds } : {}) }));
    },

    /** Stops a key from being redeemed again; `revokeGrants: true` also removes the grants it made. */
    revokeKey(owner: StoreCaller, keyId: unknown, input: unknown = {}) {
      if (typeof keyId !== 'string' || !/^k_[0-9a-z]{10}$/.test(keyId)) throw sharingError('DATA_INVALID', 'keyId must come from data.createKey or data.listKeys');
      const revokeGrants = !!(input && typeof input === 'object' && (input as Record<string, unknown>).revokeGrants === true);
      return serial(owner.id, async () => {
        const path = keyPath(owner.id, keyId);
        const record = parse<KeyRecord>(await storage.get(path));
        if (!record || record.owner !== owner.id) return { revoked: false, grantsRevoked: 0 };
        if (!record.revokedAt) {
          record.revokedAt = now().toISOString();
          await storage.set(path, JSON.stringify(record));
          await storage.remove(digestPath(record.digest));
        }
        let grantsRevoked = 0;
        if (revokeGrants) {
          for (const { record: grant } of await grantRecords(owner.id)) {
            if (grant.keyId !== keyId) continue;
            await removeGrant(grant, 'revokeGrant');
            grantsRevoked += 1;
          }
        }
        audit({ owner: owner.id, store: record.store, keyId, action: 'revokeKey', outcome: 'ok' });
        return { revoked: true, grantsRevoked };
      });
    },

    async listGrants(owner: StoreCaller, store?: unknown) {
      if (store !== undefined) assertStoreName(store);
      const at = now().getTime();
      return (await grantRecords(owner.id)).map(({ record }) => record)
        .filter((record) => (store === undefined || record.store === store) && (!record.expiresAt || Date.parse(record.expiresAt) > at))
        .sort((a, b) => (a.grantedAt < b.grantedAt ? -1 : a.grantedAt > b.grantedAt ? 1 : 0))
        .map((record) => ({ store: record.store, reader: record.reader, access: record.access, keyId: record.keyId, grantedAt: record.grantedAt, ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}) }));
    },

    revokeGrant(owner: StoreCaller, store: unknown, readerId: unknown) {
      assertStoreName(store);
      if (!isMiniAppId(readerId)) throw sharingError('DATA_INVALID', 'Reader must be a mini-app id');
      return serial(owner.id, async () => {
        const grant = parse<GrantRecord>(await storage.get(grantPath(owner.id, store, readerId)));
        if (!grant) return false;
        await removeGrant(grant, 'revokeGrant');
        return true;
      });
    },

    // ---------- reader ----------
    /**
     * Redeems an access key. Uniform KEY_INVALID for every failure, rate limited, then the
     * user confirms natively, then a grant bound to this reader's session id is stored.
     */
    async redeemKey(reader: StoreCaller, code: unknown) {
      if (!reader.sharing?.keyAccess) throw sharingError('DATA_NOT_DECLARED', 'sharing.keyAccess is not declared');
      if (pendingRedemptions.has(reader.id)) throw sharingError('RATE_LIMITED', 'Another key redemption is in progress');
      pendingRedemptions.add(reader.id);
      try {
        const reserved = await serial('redeem', async () => {
          const at = now().getTime();
          // Per app: 5 failures in 15 minutes locks that app. Globally (many app ids guessing
          // together): past 30 failures, any app with even one recent failure is locked, while
          // an app redeeming its first, correct key still works, so an attacker cannot lock
          // honest apps out.
          const own = (await failures(failurePath(reader.id), at)).length;
          if (own >= REDEEM_MAX_FAILURES_PER_APP || (own > 0 && (await failures(GLOBAL_FAILURES, at)).length >= REDEEM_MAX_FAILURES_GLOBAL)) {
            audit({ owner: reader.id, reader: reader.id, store: '-', action: 'redeem', outcome: 'locked' });
            throw sharingError('RATE_LIMITED', 'Too many invalid access keys; try again later');
          }
          const fail = async (): Promise<never> => {
            await recordFailure(reader.id, at);
            audit({ owner: reader.id, reader: reader.id, store: '-', action: 'redeem', outcome: 'invalid' });
            throw invalidKey();
          };
          const normalized = normalizeStoreKey(code);
          // Hash even malformed input so every failure costs the same.
          const hash = await digest(normalized ?? 'X'.repeat(STORE_KEY_CHARS));
          if (!normalized) return fail();
          const pointer = parse<{ v: 1; owner: string; id: string }>(await storage.get(digestPath(hash)));
          if (!pointer || !isMiniAppId(pointer.owner)) return fail();
          return serial(pointer.owner, async () => {
            const path = keyPath(pointer.owner, pointer.id);
            const record = parse<KeyRecord>(await storage.get(path));
            if (!record || record.owner !== pointer.owner || !timingSafeEqualHex(record.digest, hash) || keyStatus(record, at) !== 'active') return fail();
            const owner = await resolve(record.owner);
            const declared = declaredStore(owner?.sharing, record.store);
            if (!owner || !owner.enabled || owner.dataSharingBlocked || !declared || !covers(declared.access, record.access)
              || record.owner === reader.id || !covers(reader.sharing?.keyAccess, record.access)) return fail();
            const grants = (await grantRecords(record.owner)).filter((item) => item.record.store === record.store && item.record.reader !== reader.id);
            if (grants.length >= STORE_MAX_GRANTS_PER_STORE) throw sharingError('DATA_QUOTA', 'This store is shared with too many apps');
            record.uses += 1; // reserved before consent, so two readers cannot both use a single-use key
            await storage.set(path, JSON.stringify(record));
            return { record, ownerName: owner.name || record.owner };
          });
        });
        const { record, ownerName } = reserved;
        const release = () => serial(record.owner, async () => {
          const path = keyPath(record.owner, record.id);
          const current = parse<KeyRecord>(await storage.get(path));
          if (current && current.uses > 0) { current.uses -= 1; await storage.set(path, JSON.stringify(current)); }
        }).catch(() => undefined);
        const existing = parse<GrantRecord>(await storage.get(grantPath(record.owner, record.store, reader.id)));
        const access = existing && (!existing.expiresAt || Date.parse(existing.expiresAt) > now().getTime()) ? union(existing.access, record.access) : record.access;
        try {
          await options.confirmGrant(reader, { id: record.owner, name: ownerName }, record.store, access);
        } catch {
          await release();
          audit({ owner: record.owner, reader: reader.id, store: record.store, keyId: record.id, action: 'redeem', outcome: 'declined' });
          throw sharingError('DATA_GRANT_DECLINED', 'The user did not allow access to this shared storage');
        }
        return serial(record.owner, async () => {
          const current = parse<KeyRecord>(await storage.get(keyPath(record.owner, record.id)));
          if (!current || current.revokedAt) {
            // Revoked while the user was deciding: undo the native grant too.
            await options.removeNativeGrant(reader.id, record.owner, record.store).catch(() => undefined);
            throw invalidKey();
          }
          const at = now();
          const grant: GrantRecord = {
            v: 1, owner: record.owner, store: record.store, reader: reader.id, access, keyId: record.id, grantedAt: at.toISOString(),
            ...(record.grantTtlSeconds ? { expiresAt: new Date(at.getTime() + record.grantTtlSeconds * 1000).toISOString() } : {}),
          };
          await storage.set(grantPath(record.owner, record.store, reader.id), JSON.stringify(grant));
          await storage.remove(failurePath(reader.id));
          audit({ owner: record.owner, reader: reader.id, store: record.store, keyId: record.id, action: 'redeem', outcome: 'ok' });
          return { owner: record.owner, ownerName, store: record.store, access, grantedAt: grant.grantedAt, ...(grant.expiresAt ? { expiresAt: grant.expiresAt } : {}) };
        });
      } finally {
        pendingRedemptions.delete(reader.id);
      }
    },

    /** The grants this reader holds (its own only). */
    async myGrants(reader: StoreCaller) {
      const suffix = `.${b64(reader.id)}`;
      const at = now().getTime();
      const result: Array<{ owner: string; store: string; access: SharingAccess; grantedAt: string; expiresAt?: string }> = [];
      for (const path of await keysWithPrefix(`${P}g.`)) {
        if (!path.endsWith(suffix)) continue;
        const record = parse<GrantRecord>(await storage.get(path));
        if (!record || record.reader !== reader.id || path !== grantPath(record.owner, record.store, reader.id)) continue;
        if (record.expiresAt && Date.parse(record.expiresAt) <= at) continue;
        result.push({ owner: record.owner, store: record.store, access: record.access, grantedAt: record.grantedAt, ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}) });
      }
      return result.sort((a, b) => (`${a.owner}/${a.store}` < `${b.owner}/${b.store}` ? -1 : 1));
    },

    releaseGrant(reader: StoreCaller, ownerId: unknown, store: unknown) {
      if (!isMiniAppId(ownerId)) throw sharingError('DATA_INVALID', 'Owner must be a mini-app id');
      assertStoreName(store);
      return serial(ownerId, async () => {
        const grant = parse<GrantRecord>(await storage.get(grantPath(ownerId, store, reader.id)));
        if (!grant || grant.reader !== reader.id) return false;
        await removeGrant(grant, 'releaseGrant');
        return true;
      });
    },

    async sharedGet(reader: StoreCaller, ownerId: unknown, store: unknown, item: unknown) {
      assertItem(item);
      const grant = await assertGrant(reader, ownerId, store, 'read', 'get');
      const result = await readItem(grant.owner, grant.store, item);
      audit({ owner: grant.owner, reader: reader.id, store: grant.store, item, action: 'get', outcome: 'ok', ...(result ? { bytes: result.bytes } : {}) });
      return result;
    },

    async sharedList(reader: StoreCaller, ownerId: unknown, store: unknown) {
      const grant = await assertGrant(reader, ownerId, store, 'read', 'list');
      audit({ owner: grant.owner, reader: reader.id, store: grant.store, action: 'list', outcome: 'ok' });
      return listItems(grant.owner, grant.store);
    },

    async sharedSet(reader: StoreCaller, ownerId: unknown, store: unknown, item: unknown, value: unknown) {
      assertItem(item);
      encodeValue(value);
      const grant = await assertGrant(reader, ownerId, store, 'write', 'set');
      return serial(grant.owner, async () => {
        // Re-check under the owner lane so a concurrent revoke wins.
        const current = parse<GrantRecord>(await storage.get(grantPath(grant.owner, grant.store, reader.id)));
        if (!current || !canWrite(current.access)) throw unavailable();
        const result = await writeItem(grant.owner, grant.store, item, value, reader.id, true);
        audit({ owner: grant.owner, reader: reader.id, store: grant.store, item, action: 'set', outcome: 'ok', bytes: result.bytes });
        return result;
      });
    },

    async sharedDelete(reader: StoreCaller, ownerId: unknown, store: unknown, item: unknown) {
      assertItem(item);
      const grant = await assertGrant(reader, ownerId, store, 'write', 'delete');
      return serial(grant.owner, async () => {
        const current = parse<GrantRecord>(await storage.get(grantPath(grant.owner, grant.store, reader.id)));
        if (!current || !canWrite(current.access)) throw unavailable();
        const path = `${itemPrefix(grant.owner, grant.store)}${item}`;
        if (!parse<ItemRecord>(await storage.get(path))) return false;
        await storage.remove(path);
        audit({ owner: grant.owner, reader: reader.id, store: grant.store, item, action: 'delete', outcome: 'ok' });
        return true;
      });
    },

    // ---------- lifecycle ----------
    /** Owner uninstalled, cleared or blocked dataSharing: every store, key and grant goes. */
    dropOwner(ownerId: string) {
      return serial(ownerId, async () => {
        const errors: unknown[] = [];
        const attempt = async (run: () => Promise<void>) => { try { await run(); } catch (error) { errors.push(error); } };
        for (const path of await keysWithPrefix(ownerItemPrefix(ownerId))) await attempt(() => storage.remove(path));
        for (const { path, record } of await ownerKeyRecords(ownerId)) await attempt(() => deleteKey(path, record));
        for (const { record } of await grantRecords(ownerId)) await attempt(() => removeGrant(record, 'prune'));
        if (errors.length) throw new AggregateError(errors, `Some shared storage of ${ownerId} could not be deleted`);
      });
    },

    /** Reader uninstalled or blocked dataSharing: its grants go (native too unless uninstalled). */
    async dropReader(readerId: string, removeNative = true) {
      const suffix = `.${b64(readerId)}`;
      for (const path of await keysWithPrefix(`${P}g.`)) {
        if (!path.endsWith(suffix)) continue;
        const record = parse<GrantRecord>(await storage.get(path));
        if (!record || record.reader !== readerId) continue;
        await serial(record.owner, () => removeGrant(record, 'prune', removeNative));
      }
      await storage.remove(failurePath(readerId));
    },

    /** Test / debug helper: the owner id encoded in a storage path, if any. */
    ownerOfPath(path: string): string | undefined {
      const match = /^nativekit\.appBrowser\.sharedStore\.v1\.[ikg]\.([A-Za-z0-9_-]+)\./.exec(path);
      return match ? unb64(match[1]) : undefined;
    },
  };
}

export type SharedStorage = ReturnType<typeof createSharedStorage>;
