/**
 * Host-mediated shared data between mini apps (plan item 5: "share saved data").
 *
 * Mini apps never get raw access to each other's storage, cookies, WebView profile, files or
 * databases. Instead an owner app explicitly PUBLISHES a named JSON snapshot into a host-only
 * store, and a reader app READS a copy of it through the broker. This module is that store;
 * bridge/app-browser.ts wires it to sessions, policy and audit.
 *
 * Rules enforced here (each one closes a specific attack):
 *  - Both sides declare it in their manifests, exactly, with no wildcards:
 *      owner:  sharing.offers: [{ key, to: [readerId, ...] }]
 *      reader: sharing.reads:  [{ from: ownerId, key }]
 *    A reader the owner did not list gets nothing, even if it declares a read. (confused deputy)
 *  - The user decides every read route under share:<reader>><owner>:<key>, decided natively
 *    before this store runs (mini-app-native-policy.ts). Undeclared keys are blocked by native
 *    without even a prompt.                                                    (consent)
 *  - The reader id is always the calling session's app id, never an argument. (spoofing)
 *  - Reads return a structural JSON copy; nothing is live, nothing is writable by the reader.
 *    Only the owner can publish, replace or remove its entries.               (integrity)
 *  - Owner not installed, disabled, blocked from dataSharing, no longer offering the key to
 *    this reader, or nothing published: all fail with the same DATA_UNAVAILABLE, so a reader
 *    cannot probe which apps the user has installed or what they hold.        (enumeration)
 *  - Entries are size-bounded per key and per owner, and the number of keys is capped. (DoS)
 *  - The host storage namespace is not under the per-app preferences prefix, so no mini app
 *    can name it through preferences.* or secureStorage.*. Uninstalling or clearing the owner
 *    deletes its entries; an offer dropped by an update makes the entry unreadable and it is
 *    pruned on the next access.                                               (dangling data)
 *  - Shared data is for non-secret data the user agrees to share. Tokens and credentials stay
 *    in the identity broker / secureStorage and are never meant to be published.
 */

import { isMiniAppId, isMiniAppTopic, sharePolicyKey } from './mini-app-native-policy';

export type SharingOffer = { key: string; to: string[] };
export type SharingRead = { from: string; key: string };
export type SharingAccess = 'read' | 'write' | 'readwrite';
/** A named storage area the owner may hand out access keys for (key-based shared storage). */
export type SharingStoreDecl = { name: string; access: SharingAccess };
export type ManifestSharing = {
  offers: SharingOffer[];
  reads: SharingRead[];
  /** Owner: storage areas it may generate access keys for, with the most a key may grant. */
  stores?: SharingStoreDecl[];
  /** Reader: it may redeem access keys from apps it does not know yet, up to this access. */
  keyAccess?: SharingAccess;
};
export const SHARING_MAX_STORES = 16;
const SHARING_ACCESS: readonly string[] = ['read', 'write', 'readwrite'];

export const SHARING_MAX_ENTRIES = 32;
export const SHARING_MAX_READERS_PER_OFFER = 16;
export const SHARING_MAX_VALUE_BYTES = 65_536;
export const SHARING_MAX_OWNER_BYTES = 262_144;
/** Host-only namespace; app storage lives under nativekit.appBrowser.v2.<id>. and cannot reach it. */
export const SHARING_STORAGE_PREFIX = 'nativekit.appBrowser.shared.v1.';

export function sharingError(code: string, message: string): Error {
  return Object.assign(new Error(message), { name: 'NativeKitSharingError', code });
}

function plainObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

/** Validates the manifest `sharing` block. Undefined when the app neither offers nor reads. */
export function parseManifestSharing(value: unknown, selfId: string): ManifestSharing | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = plainObject(value, 'sharing');
  const unknownKeys = Object.keys(raw).filter((key) => !['offers', 'reads', 'stores', 'keyAccess'].includes(key));
  if (unknownKeys.length) throw new Error(`Unknown sharing fields: ${unknownKeys.join(', ')}`);

  const offers: SharingOffer[] = [];
  if (raw.offers !== undefined) {
    if (!Array.isArray(raw.offers)) throw new Error('sharing.offers must be an array');
    if (raw.offers.length > SHARING_MAX_ENTRIES) throw new Error(`sharing.offers lists more than ${SHARING_MAX_ENTRIES} keys`);
    const seen = new Set<string>();
    for (const entry of raw.offers) {
      const offer = plainObject(entry, 'sharing.offers entries');
      const extra = Object.keys(offer).filter((key) => key !== 'key' && key !== 'to');
      if (extra.length) throw new Error(`Unknown sharing.offers fields: ${extra.join(', ')}`);
      if (!isMiniAppTopic(offer.key)) throw new Error('sharing.offers[].key must be a lowercase key like "profile.basic"');
      if (seen.has(offer.key)) throw new Error(`sharing.offers lists ${offer.key} twice`);
      seen.add(offer.key);
      if (!Array.isArray(offer.to) || !offer.to.length) throw new Error('sharing.offers[].to must list the reader app ids (no wildcards)');
      if (offer.to.length > SHARING_MAX_READERS_PER_OFFER) throw new Error(`sharing.offers[].to lists more than ${SHARING_MAX_READERS_PER_OFFER} apps`);
      const readers = new Set<string>();
      for (const reader of offer.to) {
        if (!isMiniAppId(reader)) throw new Error('sharing.offers[].to entries must be mini-app ids');
        if (reader === selfId) throw new Error('sharing.offers[].to cannot be the app itself');
        readers.add(reader);
      }
      offers.push({ key: offer.key, to: Array.from(readers).sort() });
    }
  }

  const reads: SharingRead[] = [];
  if (raw.reads !== undefined) {
    if (!Array.isArray(raw.reads)) throw new Error('sharing.reads must be an array');
    if (raw.reads.length > SHARING_MAX_ENTRIES) throw new Error(`sharing.reads lists more than ${SHARING_MAX_ENTRIES} entries`);
    const seen = new Set<string>();
    for (const entry of raw.reads) {
      const read = plainObject(entry, 'sharing.reads entries');
      const extra = Object.keys(read).filter((key) => key !== 'from' && key !== 'key');
      if (extra.length) throw new Error(`Unknown sharing.reads fields: ${extra.join(', ')}`);
      if (!isMiniAppId(read.from)) throw new Error('sharing.reads[].from must be a mini-app id');
      if (read.from === selfId) throw new Error('sharing.reads[].from cannot be the app itself');
      if (!isMiniAppTopic(read.key)) throw new Error('sharing.reads[].key must be a lowercase key like "profile.basic"');
      const id = `${read.from}\u0000${read.key}`;
      if (seen.has(id)) continue;
      seen.add(id);
      reads.push({ from: read.from, key: read.key });
    }
  }
  const stores: SharingStoreDecl[] = [];
  if (raw.stores !== undefined) {
    if (!Array.isArray(raw.stores)) throw new Error('sharing.stores must be an array');
    if (raw.stores.length > SHARING_MAX_STORES) throw new Error(`sharing.stores lists more than ${SHARING_MAX_STORES} stores`);
    const seen = new Set<string>();
    for (const entry of raw.stores) {
      const store = plainObject(entry, 'sharing.stores entries');
      const extra = Object.keys(store).filter((key) => key !== 'name' && key !== 'access');
      if (extra.length) throw new Error(`Unknown sharing.stores fields: ${extra.join(', ')}`);
      if (!isMiniAppTopic(store.name)) throw new Error('sharing.stores[].name must be a lowercase name like "notes"');
      if (seen.has(store.name)) throw new Error(`sharing.stores lists ${store.name} twice`);
      seen.add(store.name);
      if (typeof store.access !== 'string' || !SHARING_ACCESS.includes(store.access)) throw new Error('sharing.stores[].access must be "read", "write" or "readwrite"');
      stores.push({ name: store.name, access: store.access as SharingAccess });
    }
  }
  let keyAccess: SharingAccess | undefined;
  if (raw.keyAccess !== undefined) {
    if (typeof raw.keyAccess !== 'string' || !SHARING_ACCESS.includes(raw.keyAccess)) throw new Error('sharing.keyAccess must be "read", "write" or "readwrite"');
    keyAccess = raw.keyAccess as SharingAccess;
  }
  if (!offers.length && !reads.length && !stores.length && !keyAccess) return undefined;
  return { offers, reads, ...(stores.length ? { stores } : {}), ...(keyAccess ? { keyAccess } : {}) };
}

/** The share:<reader>><owner>:<key> policy keys a manifest declares (its reads). */
export function declaredSharePolicyKeys(appId: string, sharing: ManifestSharing | undefined): string[] {
  return (sharing?.reads ?? []).map((read) => sharePolicyKey(appId, read.from, read.key));
}

function base64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

/** Owner namespace; the id is base64url-encoded (no dots), so no owner prefixes another. */
export function sharingOwnerPrefix(ownerId: string): string {
  return `${SHARING_STORAGE_PREFIX}${base64Url(ownerId)}.`;
}

export function sharingStorageKey(ownerId: string, key: string): string {
  return `${sharingOwnerPrefix(ownerId)}${key}`;
}

export type SharedEntry = { v: 1; owner: string; key: string; value: unknown; bytes: number; updatedAt: string };

export type SharingStorage = {
  get(key: string): Promise<string | null | undefined>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
  keys(): Promise<string[]>;
};

/** What the store needs to know about the owner at read time. Undefined = not installed. */
export type SharingOwnerState = { sharing?: ManifestSharing; enabled: boolean; dataSharingBlocked: boolean };

export type SharingAuditEvent = {
  owner: string;
  reader?: string;
  key: string;
  action: 'publish' | 'unpublish' | 'read' | 'prune';
  outcome: 'ok' | 'unavailable' | 'denied' | 'error';
  bytes?: number;
};

export type SharedDataStoreOptions = {
  storage: SharingStorage;
  resolveOwner(ownerId: string): Promise<SharingOwnerState | undefined>;
  audit?(event: SharingAuditEvent): void;
  now?(): Date;
};

function encodeValue(value: unknown): { text: string; copy: unknown; bytes: number } {
  let text: string | undefined;
  try {
    text = JSON.stringify(value === undefined ? null : value);
  } catch {
    throw sharingError('DATA_INVALID', 'Shared value must be plain JSON');
  }
  if (text === undefined) throw sharingError('DATA_INVALID', 'Shared value must be plain JSON');
  const bytes = new TextEncoder().encode(text).byteLength;
  if (bytes > SHARING_MAX_VALUE_BYTES) throw sharingError('DATA_TOO_LARGE', `Shared value exceeds ${SHARING_MAX_VALUE_BYTES} bytes`);
  return { text, copy: JSON.parse(text), bytes };
}

function parseEntry(raw: string | null | undefined, owner: string, key: string): SharedEntry | undefined {
  if (typeof raw !== 'string' || !raw) return undefined;
  try {
    const entry = JSON.parse(raw) as SharedEntry;
    if (!entry || entry.v !== 1 || entry.owner !== owner || entry.key !== key || typeof entry.updatedAt !== 'string') return undefined;
    return entry;
  } catch {
    return undefined;
  }
}

export function createSharedDataStore(options: SharedDataStoreOptions) {
  const { storage } = options;
  const now = options.now ?? (() => new Date());
  const audit = (event: SharingAuditEvent) => { try { options.audit?.(event); } catch { /* audit never breaks the call */ } };
  const unavailable = () => sharingError('DATA_UNAVAILABLE', 'That shared data is not available to this app');
  // One write at a time per owner, so the per-owner quota cannot be raced.
  const chains = new Map<string, Promise<unknown>>();
  function serial<T>(owner: string, run: () => Promise<T>): Promise<T> {
    const previous = chains.get(owner) ?? Promise.resolve();
    const next = previous.then(run, run);
    const settled = next.then(() => undefined, () => undefined);
    chains.set(owner, settled);
    void settled.then(() => { if (chains.get(owner) === settled) chains.delete(owner); });
    return next;
  }

  async function ownerKeys(owner: string): Promise<string[]> {
    const prefix = sharingOwnerPrefix(owner);
    return (await storage.keys()).filter((item) => typeof item === 'string' && item.startsWith(prefix)).map((item) => item.slice(prefix.length));
  }

  function assertOffered(sharing: ManifestSharing | undefined, key: unknown): asserts key is string {
    if (!isMiniAppTopic(key)) throw sharingError('DATA_INVALID', 'Shared key must be a lowercase key like "profile.basic"');
    if (!sharing?.offers.some((offer) => offer.key === key)) throw sharingError('DATA_NOT_DECLARED', `sharing.offers does not declare ${key}`);
  }

  return {
    /** Owner publishes (or replaces) one entry. Only keys in its own sharing.offers. */
    async publish(owner: { id: string; sharing?: ManifestSharing }, key: unknown, value: unknown): Promise<{ key: string; bytes: number; updatedAt: string }> {
      assertOffered(owner.sharing, key);
      const encoded = encodeValue(value);
      return serial(owner.id, async () => {
        const keys = await ownerKeys(owner.id);
        if (!keys.includes(key) && keys.length >= SHARING_MAX_ENTRIES) throw sharingError('DATA_QUOTA', `At most ${SHARING_MAX_ENTRIES} shared entries per app`);
        let total = encoded.bytes;
        for (const other of keys) {
          if (other === key) continue;
          total += parseEntry(await storage.get(sharingStorageKey(owner.id, other)), owner.id, other)?.bytes ?? 0;
        }
        if (total > SHARING_MAX_OWNER_BYTES) throw sharingError('DATA_QUOTA', `Shared data per app is limited to ${SHARING_MAX_OWNER_BYTES} bytes`);
        const entry: SharedEntry = { v: 1, owner: owner.id, key, value: encoded.copy, bytes: encoded.bytes, updatedAt: now().toISOString() };
        await storage.set(sharingStorageKey(owner.id, key), JSON.stringify(entry));
        audit({ owner: owner.id, key, action: 'publish', outcome: 'ok', bytes: encoded.bytes });
        return { key, bytes: encoded.bytes, updatedAt: entry.updatedAt };
      });
    },

    unpublish(owner: { id: string }, key: unknown): Promise<boolean> {
      if (!isMiniAppTopic(key)) return Promise.reject(sharingError('DATA_INVALID', 'Shared key must be a lowercase key like "profile.basic"'));
      return serial(owner.id, async () => {
        const keys = await ownerKeys(owner.id);
        if (!keys.includes(key)) return false;
        await storage.remove(sharingStorageKey(owner.id, key));
        audit({ owner: owner.id, key, action: 'unpublish', outcome: 'ok' });
        return true;
      });
    },

    /** The owner's own entries (metadata only) and who each one is offered to. */
    async listPublished(owner: { id: string; sharing?: ManifestSharing }): Promise<Array<{ key: string; bytes: number; updatedAt: string; offeredTo: string[] }>> {
      const result: Array<{ key: string; bytes: number; updatedAt: string; offeredTo: string[] }> = [];
      for (const key of (await ownerKeys(owner.id)).sort()) {
        const entry = parseEntry(await storage.get(sharingStorageKey(owner.id, key)), owner.id, key);
        if (!entry) continue;
        result.push({ key, bytes: entry.bytes, updatedAt: entry.updatedAt, offeredTo: owner.sharing?.offers.find((offer) => offer.key === key)?.to ?? [] });
      }
      return result;
    },

    /**
     * Reader reads a copy of one entry. The caller must already have passed the user's
     * policy decision for share:<reader>><owner>:<key>; this re-checks both manifests.
     */
    async read(reader: { id: string; sharing?: ManifestSharing }, ownerId: unknown, key: unknown): Promise<{ from: string; key: string; value: unknown; updatedAt: string }> {
      if (!isMiniAppId(ownerId)) throw sharingError('DATA_INVALID', 'Owner must be a mini-app id');
      if (!isMiniAppTopic(key)) throw sharingError('DATA_INVALID', 'Shared key must be a lowercase key like "profile.basic"');
      if (ownerId === reader.id) throw sharingError('DATA_INVALID', 'Read your own data with preferences/secureStorage, not data.read');
      if (!reader.sharing?.reads.some((read) => read.from === ownerId && read.key === key)) {
        audit({ owner: ownerId, reader: reader.id, key, action: 'read', outcome: 'denied' });
        throw sharingError('DATA_NOT_DECLARED', `sharing.reads does not declare ${ownerId} / ${key}`);
      }
      let owner: SharingOwnerState | undefined;
      try { owner = await options.resolveOwner(ownerId); } catch { owner = undefined; }
      const offer = owner?.sharing?.offers.find((item) => item.key === key);
      if (!owner || !owner.enabled || owner.dataSharingBlocked || !offer || !offer.to.includes(reader.id)) {
        // Offer withdrawn entirely by an owner update: prune the orphaned entry.
        if (owner && !owner.sharing?.offers.some((item) => item.key === key)) {
          await serial(ownerId, async () => {
            if ((await ownerKeys(ownerId)).includes(key)) {
              await storage.remove(sharingStorageKey(ownerId, key));
              audit({ owner: ownerId, key, action: 'prune', outcome: 'ok' });
            }
          }).catch(() => undefined);
        }
        audit({ owner: ownerId, reader: reader.id, key, action: 'read', outcome: 'unavailable' });
        throw unavailable();
      }
      const entry = parseEntry(await storage.get(sharingStorageKey(ownerId, key)), ownerId, key);
      if (!entry) {
        audit({ owner: ownerId, reader: reader.id, key, action: 'read', outcome: 'unavailable' });
        throw unavailable();
      }
      audit({ owner: ownerId, reader: reader.id, key, action: 'read', outcome: 'ok', bytes: entry.bytes });
      // A fresh structural copy every time: the reader can never hold a live reference.
      return { from: ownerId, key, value: JSON.parse(JSON.stringify(entry.value ?? null)), updatedAt: entry.updatedAt };
    },

    /** Deletes every entry an owner published (uninstall, clear data, dataSharing revoked). */
    dropOwner(ownerId: string): Promise<number> {
      return serial(ownerId, async () => {
        const keys = await ownerKeys(ownerId);
        const errors: unknown[] = [];
        for (const key of keys) {
          try { await storage.remove(sharingStorageKey(ownerId, key)); } catch (error) { errors.push(error); }
        }
        if (errors.length) throw new AggregateError(errors, `Some shared entries of ${ownerId} could not be deleted`);
        return keys.length;
      });
    },
  };
}

export type SharedDataStore = ReturnType<typeof createSharedDataStore>;
