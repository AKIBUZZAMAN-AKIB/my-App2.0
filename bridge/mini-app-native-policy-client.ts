/**
 * Host-JS client for the native mini-app policy store.
 *
 * JS is a reader and a requester here, never the decider: it reads the native record to
 * draw UI and to mirror decisions into `@capabilities`, asks native to register an app
 * (which never produces an allow), asks native to change a decision (lowering applies at
 * once; raising waits for the user in native trusted UI), and checks that a call it is
 * about to run was authorized by the native gate for exactly that method.
 */

import { MINI_APP_CONTROL_METHODS, MINI_APP_HANDLE_POLICY_KEYS } from './mini-app-native-policy';
import { declaredPolicyKeys } from './mini-app-messaging';

export type NativePolicyDecision = 'allow' | 'ask' | 'block';

export type NativeCallGrant = {
  authorization: string;
  policyMethod: string;
  policyCapability: string;
};

export type NativePolicyView = {
  appId: string;
  integrity: string;
  enabled: boolean;
  capabilityDecisions: Record<string, NativePolicyDecision>;
  methodDecisions: Record<string, NativePolicyDecision>;
  requested: string[];
  /** Keyed policy keys (identity:<service>, msg:<from>><to>:<topic>) the package declares. */
  declared: string[];
  /** Key-based shared-storage grants (sread:/swrite:) the user confirmed natively. */
  shareGrants: string[];
  failClosed: boolean;
};

export type NativePolicyPlugin = {
  policyRegister(options: { appId: string; integrity: string; requestedCapabilities: string[]; declaredKeys?: string[]; legacy?: Record<string, unknown> }): Promise<{ policy: NativePolicyView }>;
  policyGet(options: { appId: string }): Promise<{ policy: NativePolicyView | null }>;
  policySetDecision(options: { appId: string; appName?: string; capability?: string; method?: string; decision: string }): Promise<{ policy: NativePolicyView }>;
  policySetEnabled(options: { appId: string; appName?: string; enabled: boolean }): Promise<{ policy: NativePolicyView }>;
  authorizeCall(options: { appId: string; appName?: string; method: string; argumentSummary?: string }): Promise<{ authorization: string; capability: string }>;
  policyAddShareGrant(options: { appId: string; appName?: string; owner: string; ownerName?: string; store: string; access: string }): Promise<{ policy: NativePolicyView }>;
  policyRemoveShareGrant(options: { appId: string; owner: string; store: string; access?: string }): Promise<{ policy: NativePolicyView | null }>;
};

type PolicyApp = { id: string; integrity: string; manifest: { name: string; requestedCapabilities: string[] }; declaredKeys?: string[] };
type LocalPolicy = { enabled?: boolean; capabilityDecisions?: Record<string, string>; methodDecisions?: Record<string, string> };

/** Authorizations the native gate issues for a call it let through. */
export const NATIVE_CALL_AUTHORIZATIONS: ReadonlySet<string> = new Set(['stored_allow', 'allow_once', 'allow_always']);
const CONTROL_METHODS: ReadonlySet<string> = new Set(MINI_APP_CONTROL_METHODS);
const HANDLE_KEYS: ReadonlySet<string> = new Set(MINI_APP_HANDLE_POLICY_KEYS);

function policyError(code: string, message: string): Error {
  return Object.assign(new Error(message), { name: 'NativeKitPermissionError', code });
}

function isDecision(value: unknown): value is NativePolicyDecision {
  return value === 'allow' || value === 'ask' || value === 'block';
}

function decisionMap(value: unknown): Record<string, NativePolicyDecision> {
  const out: Record<string, NativePolicyDecision> = {};
  if (!value || typeof value !== 'object') return out;
  for (const [key, decision] of Object.entries(value as Record<string, unknown>)) if (isDecision(decision)) out[key] = decision;
  return out;
}

/** Only the restrictive parts of a pre-native IndexedDB policy may carry over. */
export function legacyRestrictions(local: LocalPolicy | undefined): Record<string, unknown> | undefined {
  if (!local) return undefined;
  const capabilityDecisions = Object.fromEntries(Object.entries(local.capabilityDecisions ?? {}).filter(([, decision]) => decision === 'block'));
  const methodDecisions = Object.fromEntries(Object.entries(local.methodDecisions ?? {}).filter(([, decision]) => decision === 'block'));
  return { enabled: local.enabled !== false, capabilityDecisions, methodDecisions };
}

export function sanitizeNativePolicy(policy: NativePolicyView | null | undefined, appId: string): NativePolicyView {
  if (!policy || policy.appId !== appId) throw policyError('POLICY_DENIED', `The native policy for ${appId} is unavailable`);
  return {
    appId,
    integrity: typeof policy.integrity === 'string' ? policy.integrity : '',
    enabled: policy.enabled === true,
    capabilityDecisions: decisionMap(policy.capabilityDecisions),
    methodDecisions: decisionMap(policy.methodDecisions),
    requested: Array.isArray(policy.requested) ? policy.requested.filter((item): item is string => typeof item === 'string') : [],
    declared: Array.isArray(policy.declared) ? policy.declared.filter((item): item is string => typeof item === 'string') : [],
    shareGrants: Array.isArray(policy.shareGrants) ? policy.shareGrants.filter((item): item is string => typeof item === 'string') : [],
    failClosed: policy.failClosed === true,
  };
}

function sameKeys(stored: unknown, expected: string[]): boolean {
  if (!Array.isArray(stored) || stored.length !== expected.length) return false;
  const sorted = stored.map(String).sort();
  return sorted.every((key, index) => key === expected[index]);
}

function rethrow(error: unknown, fallbackCode: string): never {
  const value = error as { code?: unknown; message?: unknown } | undefined;
  const code = typeof value?.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(value.code) ? value.code : fallbackCode;
  const message = typeof value?.message === 'string' && value.message ? value.message : String(error);
  throw policyError(code, message);
}

export function createNativePolicyAuthority(plugin: unknown, isActive: () => boolean) {
  const native = plugin as NativePolicyPlugin;

  return {
    active: (): boolean => isActive(),

    /** Reads (registering on first sight) the native record for an installed app. */
    async read(app: PolicyApp, local?: LocalPolicy): Promise<NativePolicyView> {
      let { policy } = await native.policyGet({ appId: app.id });
      const declaredKeys = [...(app.declaredKeys ?? declaredPolicyKeys({ ...(app.manifest as any), id: app.id }))].sort();
      if (!policy) {
        ({ policy } = await native.policyRegister({ appId: app.id, integrity: app.integrity, requestedCapabilities: app.manifest.requestedCapabilities, declaredKeys, legacy: legacyRestrictions(local) }));
      } else if (policy.integrity !== app.integrity) {
        // New package bytes: native drops every allow back to ask; a changed package also
        // stays off until the user turns it back on in native trusted UI.
        const packageChanged = policy.integrity !== '';
        ({ policy } = await native.policyRegister({ appId: app.id, integrity: app.integrity, requestedCapabilities: app.manifest.requestedCapabilities, declaredKeys }));
        if (packageChanged && policy?.enabled) ({ policy } = await native.policySetEnabled({ appId: app.id, appName: app.manifest.name, enabled: false }));
      } else if (!sameKeys(policy.declared, declaredKeys)) {
        // A record written before keyed policies existed (or by an older build): register
        // again so native learns the declared keys. Registering never grants anything.
        ({ policy } = await native.policyRegister({ appId: app.id, integrity: app.integrity, requestedCapabilities: app.manifest.requestedCapabilities, declaredKeys }));
      }
      return sanitizeNativePolicy(policy, app.id);
    },

    async setCapability(app: PolicyApp, capability: string, decision: NativePolicyDecision): Promise<NativePolicyView> {
      try {
        return sanitizeNativePolicy((await native.policySetDecision({ appId: app.id, appName: app.manifest.name, capability, decision })).policy, app.id);
      } catch (error) { rethrow(error, 'POLICY_CHANGE_FAILED'); }
    },

    async setMethod(app: PolicyApp, method: string, decision: NativePolicyDecision | 'inherit'): Promise<NativePolicyView> {
      try {
        return sanitizeNativePolicy((await native.policySetDecision({ appId: app.id, appName: app.manifest.name, method, decision })).policy, app.id);
      } catch (error) { rethrow(error, 'POLICY_CHANGE_FAILED'); }
    },

    async setEnabled(app: PolicyApp, enabled: boolean): Promise<NativePolicyView> {
      try {
        return sanitizeNativePolicy((await native.policySetEnabled({ appId: app.id, appName: app.manifest.name, enabled })).policy, app.id);
      } catch (error) { rethrow(error, 'POLICY_CHANGE_FAILED'); }
    },

    /**
     * Key-based shared storage: asks native trusted UI to confirm, then native stores the
     * reader's sread:/swrite: grants. Native builds the keys itself from the validated ids.
     */
    async addShareGrant(app: PolicyApp, owner: string, ownerName: string, store: string, access: string): Promise<NativePolicyView> {
      try {
        return sanitizeNativePolicy((await native.policyAddShareGrant({ appId: app.id, appName: app.manifest.name, owner, ownerName, store, access })).policy, app.id);
      } catch (error) { rethrow(error, 'DATA_GRANT_DECLINED'); }
    },

    /** Removes a reader's grants for one owner store. Lowering, so native never prompts. */
    async removeShareGrant(appId: string, owner: string, store: string, access = 'readwrite'): Promise<void> {
      try {
        await native.policyRemoveShareGrant({ appId, owner, store, access });
      } catch (error) { rethrow(error, 'POLICY_CHANGE_FAILED'); }
    },

    /** Iframe fallback: the native gate decides (and prompts) for this call now. */
    async authorizeCall(app: PolicyApp, method: string, argumentSummary: string): Promise<string> {
      let result: { authorization?: unknown };
      try {
        result = await native.authorizeCall({ appId: app.id, appName: app.manifest.name, method, argumentSummary: argumentSummary.slice(0, 300) });
      } catch (error) { rethrow(error, 'POLICY_DENIED'); }
      const authorization = String(result?.authorization ?? '');
      if (!NATIVE_CALL_AUTHORIZATIONS.has(authorization)) throw policyError('POLICY_DENIED', `Native policy gate did not authorize ${method}`);
      return authorization;
    },

    /** The native gate's stamp on an isolated request event, or undefined when it has none. */
    grantFromEvent(event: Record<string, unknown>): NativeCallGrant | undefined {
      const authorization = event.authorization;
      const policyMethod = event.policyMethod;
      const policyCapability = event.policyCapability;
      if (typeof authorization !== 'string' || typeof policyMethod !== 'string' || typeof policyCapability !== 'string') return undefined;
      if (authorization === 'control') return CONTROL_METHODS.has(policyMethod) ? { authorization, policyMethod, policyCapability } : undefined;
      if (authorization === 'handle') return HANDLE_KEYS.has(policyMethod) ? { authorization, policyMethod, policyCapability } : undefined;
      return NATIVE_CALL_AUTHORIZATIONS.has(authorization) ? { authorization, policyMethod, policyCapability } : undefined;
    },

    /** Checks the native stamp covers exactly the call about to run. */
    acceptGrant(grant: NativeCallGrant | undefined, method: string, capability: string): string {
      if (!grant || !NATIVE_CALL_AUTHORIZATIONS.has(grant.authorization)) throw policyError('POLICY_DENIED', `Native policy gate did not authorize ${method}`);
      if (grant.policyMethod !== method || grant.policyCapability !== capability) throw policyError('POLICY_DENIED', `Native policy gate authorized a different call than ${method}`);
      return grant.authorization;
    },
  };
}

export type NativePolicyAuthority = ReturnType<typeof createNativePolicyAuthority>;
