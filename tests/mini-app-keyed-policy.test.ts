import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  capabilityForMiniAppPolicyKey,
  MINI_APP_CONTROL_METHODS,
  MINI_APP_KEYED_METHODS,
  MINI_APP_METHOD_CAPABILITIES,
  miniAppPolicyKey,
  parseMiniAppPolicyKey,
} from '../bridge/mini-app-native-policy';
import { explicitRateLimitTier } from '../bridge/mini-app-rate-limit';

// Shared vectors: the TypeScript reference and the native gates must agree on every one.
const CHANNEL = 'nativekit-app-browser-v1';
const request = (method: string, args: unknown[]) => JSON.stringify({ channel: CHANNEL, direction: 'request', id: 'r1', method, args });
const CLASSIFY_VECTORS: Array<{ appId: string; method: string; args: unknown[]; expected: string }> = [
  { appId: 'edu.fees', method: 'apps.send', args: ['edu.results', 'fees.dues', {}], expected: 'CALL|msg:edu.fees>edu.results:fees.dues|messaging' },
  { appId: 'edu.fees', method: 'apps.request', args: ['edu.results', 'fees.dues', {}], expected: 'CALL|msg:edu.fees>edu.results:fees.dues|messaging' },
  // A page cannot inject a different sender or a key separator through the arguments.
  { appId: 'edu.fees', method: 'apps.send', args: ['edu.results>x', 'fees.dues'], expected: 'UNKNOWN|apps.send|' },
  { appId: 'edu.fees', method: 'apps.send', args: ['edu.results', 'fees:dues'], expected: 'UNKNOWN|apps.send|' },
  { appId: 'edu.fees', method: 'apps.send', args: ['*', 'fees.dues'], expected: 'UNKNOWN|apps.send|' },
  { appId: 'edu.fees', method: 'apps.send', args: [42, 'fees.dues'], expected: 'UNKNOWN|apps.send|' },
  { appId: 'edu.fees', method: 'identity.getToken', args: ['fees'], expected: 'CALL|identity:fees|identity' },
  { appId: 'edu.fees', method: 'identity.request', args: ['fees', { url: 'https://api.fees.example.edu/' }], expected: 'CALL|identity:fees|identity' },
  { appId: 'edu.fees', method: 'identity.request', args: ['Fees'], expected: 'UNKNOWN|identity.request|' },
  { appId: 'edu.fees', method: 'identity.status', args: [], expected: 'CALL|identity.status|identity' },
  { appId: 'edu.fees', method: 'apps.reply', args: ['req', {}], expected: 'CONTROL|apps.reply|broker' },
  { appId: 'edu.fees', method: '@subscribe', args: ['apps.message'], expected: 'CALL|events.apps.message|messaging' },
  // Shared data: the reader is always the calling app; it cannot name itself or inject separators.
  { appId: 'edu.results', method: 'data.read', args: ['edu.fees', 'fees.summary'], expected: 'CALL|share:edu.results>edu.fees:fees.summary|dataSharing' },
  { appId: 'edu.results', method: 'data.read', args: ['edu.results', 'fees.summary'], expected: 'UNKNOWN|data.read|' },
  { appId: 'edu.results', method: 'data.read', args: ['edu.fees>edu.results', 'fees.summary'], expected: 'UNKNOWN|data.read|' },
  { appId: 'edu.results', method: 'data.read', args: ['edu.fees', 'fees:summary'], expected: 'UNKNOWN|data.read|' },
  { appId: 'edu.results', method: 'data.read', args: ['edu.fees'], expected: 'UNKNOWN|data.read|' },
  { appId: 'edu.fees', method: 'data.publish', args: ['fees.summary', {}], expected: 'CALL|data.publish|dataSharing' },
  // Key-based shared storage: the reader is always the caller; owner + store come from args.
  { appId: 'edu.results', method: 'data.sharedGet', args: ['edu.fees', 'notes', 'a'], expected: 'CALL|sread:edu.results>edu.fees:notes|dataSharing' },
  { appId: 'edu.results', method: 'data.sharedList', args: ['edu.fees', 'notes'], expected: 'CALL|sread:edu.results>edu.fees:notes|dataSharing' },
  { appId: 'edu.results', method: 'data.sharedSet', args: ['edu.fees', 'notes', 'a', 1], expected: 'CALL|swrite:edu.results>edu.fees:notes|dataSharing' },
  { appId: 'edu.results', method: 'data.sharedDelete', args: ['edu.fees', 'notes', 'a'], expected: 'CALL|swrite:edu.results>edu.fees:notes|dataSharing' },
  { appId: 'edu.results', method: 'data.sharedGet', args: ['edu.results', 'notes', 'a'], expected: 'UNKNOWN|data.sharedGet|' },
  { appId: 'edu.results', method: 'data.sharedSet', args: ['edu.fees', 'Notes', 'a', 1], expected: 'UNKNOWN|data.sharedSet|' },
  { appId: 'edu.results', method: 'data.sharedGet', args: ['edu.fees>x', 'notes', 'a'], expected: 'UNKNOWN|data.sharedGet|' },
  { appId: 'edu.results', method: 'data.redeemKey', args: ['ABCD-EFGH-JKMN'], expected: 'CALL|data.redeemKey|dataSharing' },
  { appId: 'edu.fees', method: 'data.createKey', args: ['notes', { access: 'read' }], expected: 'CALL|data.createKey|dataSharing' },
  { appId: 'edu.fees', method: 'data.storeSet', args: ['notes', 'a', 1], expected: 'CALL|data.storeSet|dataSharing' },
];

function tsClassify(appId: string, method: string, args: unknown[]): string {
  if (MINI_APP_CONTROL_METHODS.includes(method)) return `CONTROL|${method}|broker`;
  if (MINI_APP_KEYED_METHODS[method]) {
    const key = miniAppPolicyKey(appId, method, args);
    return key ? `CALL|${key}|${MINI_APP_METHOD_CAPABILITIES[method]}` : `UNKNOWN|${method}|`;
  }
  if (method === '@subscribe') return `CALL|events.${args[0]}|${capabilityForMiniAppPolicyKey(`events.${args[0]}`)}`;
  return `CALL|${method}|${MINI_APP_METHOD_CAPABILITIES[method]}`;
}

const CAP_VECTORS: Array<[string, string]> = [
  ['identity:fees', 'identity'],
  ['identity:', '-'],
  ['identity:FEES', '-'],
  ['msg:edu.fees>edu.results:fees.dues', 'messaging'],
  ['msg:edu.fees>edu.results:', '-'],
  ['msg:>edu.results:t', '-'],
  ['msg:edu.fees:edu.results>t', '-'],
  [`msg:edu.fees>edu.results:${'a'.repeat(65)}`, '-'],
  ['share:edu.results>edu.fees:fees.summary', 'dataSharing'],
  ['share:edu.fees>edu.fees:fees.summary', '-'],
  ['share:edu.results>edu.fees:', '-'],
  ['share:>edu.fees:k', '-'],
  ['share:edu.results:edu.fees>k', '-'],
  ['data.read', 'dataSharing'],
  ['sread:edu.results>edu.fees:notes', 'dataSharing'],
  ['swrite:edu.results>edu.fees:notes', 'dataSharing'],
  ['sread:edu.fees>edu.fees:notes', '-'],
  ['swrite:edu.results>edu.fees:', '-'],
  ['sread:>edu.fees:notes', '-'],
  ['sread:edu.results>edu.fees:Notes', '-'],
  ['sdelete:edu.results>edu.fees:notes', '-'],
  ['data.redeemKey', 'dataSharing'],
  ['data.sharedSet', 'dataSharing'],
  ['apps.send', 'messaging'],
  ['events.apps.message', 'messaging'],
];

const record = (methodDecisions: Record<string, string>, declared: string[]) => JSON.stringify({
  enabled: true, capabilityDecisions: { messaging: 'allow', identity: 'allow' }, methodDecisions, declared,
});
const grantRecord = (dataSharing: string, shareGrants: string[]) => JSON.stringify({
  appId: 'edu.results', enabled: true, capabilityDecisions: { dataSharing }, methodDecisions: {}, declared: [], shareGrants,
});
const shareRecord = (methodDecisions: Record<string, string>, declared: string[]) => JSON.stringify({
  enabled: true, capabilityDecisions: { dataSharing: 'ask', messaging: 'allow' }, methodDecisions, declared,
});
const EFFECTIVE_VECTORS: Array<[string, string, string, string]> = [
  // Undeclared keyed keys are blocked even when the whole capability is allowed.
  [record({}, []), 'msg:edu.fees>edu.results:fees.dues', 'messaging', 'block'],
  [record({}, ['msg:edu.fees>edu.results:fees.dues']), 'msg:edu.fees>edu.results:fees.dues', 'messaging', 'allow'],
  [record({ 'msg:edu.fees>edu.results:fees.dues': 'ask' }, ['msg:edu.fees>edu.results:fees.dues']), 'msg:edu.fees>edu.results:fees.dues', 'messaging', 'ask'],
  // A keyed key decided under the wrong capability is blocked.
  [record({}, ['identity:fees']), 'identity:fees', 'messaging', 'block'],
  [record({}, ['identity:fees']), 'identity:fees', 'identity', 'allow'],
  // Share keys follow the same rules: undeclared = blocked, capability must match.
  [shareRecord({}, []), 'share:edu.results>edu.fees:fees.summary', 'dataSharing', 'block'],
  [shareRecord({}, ['share:edu.results>edu.fees:fees.summary']), 'share:edu.results>edu.fees:fees.summary', 'dataSharing', 'ask'],
  [shareRecord({}, ['share:edu.results>edu.fees:fees.summary']), 'share:edu.results>edu.fees:fees.summary', 'messaging', 'block'],
  // Store grants: allowed only for the record's own reader, only with the exact grant, and
  // never while dataSharing is blocked. A declared key or a method decision cannot stand in.
  [grantRecord('ask', []), 'sread:edu.results>edu.fees:notes', 'dataSharing', 'block'],
  [grantRecord('ask', ['sread:edu.results>edu.fees:notes']), 'sread:edu.results>edu.fees:notes', 'dataSharing', 'allow'],
  [grantRecord('ask', ['sread:edu.results>edu.fees:notes']), 'swrite:edu.results>edu.fees:notes', 'dataSharing', 'block'],
  [grantRecord('block', ['sread:edu.results>edu.fees:notes']), 'sread:edu.results>edu.fees:notes', 'dataSharing', 'block'],
  [grantRecord('allow', ['swrite:edu.results>edu.fees:notes']), 'swrite:edu.results>edu.fees:notes', 'dataSharing', 'allow'],
  [grantRecord('allow', ['swrite:edu.results>edu.fees:notes']), 'swrite:edu.results>edu.fees:notes', 'messaging', 'block'],
  [grantRecord('allow', ['sread:edu.other>edu.fees:notes']), 'sread:edu.other>edu.fees:notes', 'dataSharing', 'block'],
  [JSON.stringify({ appId: 'edu.results', enabled: true, capabilityDecisions: { dataSharing: 'allow' }, methodDecisions: { 'sread:edu.results>edu.fees:notes': 'allow' }, declared: ['sread:edu.results>edu.fees:notes'], shareGrants: [] }), 'sread:edu.results>edu.fees:notes', 'dataSharing', 'block'],
];

describe('keyed mini-app policy keys', () => {
  it('derives keys from arguments and the caller app id only', () => {
    for (const vector of CLASSIFY_VECTORS) expect(tsClassify(vector.appId, vector.method, vector.args), vector.method + JSON.stringify(vector.args)).toBe(vector.expected);
    for (const [key, capability] of CAP_VECTORS) expect(capabilityForMiniAppPolicyKey(key) ?? '-', key).toBe(capability);
    expect(parseMiniAppPolicyKey('msg:edu.fees>edu.results:fees.dues')).toEqual({ kind: 'message', capability: 'messaging', from: 'edu.fees', to: 'edu.results', topic: 'fees.dues' });
    expect(parseMiniAppPolicyKey('share:edu.results>edu.fees:fees.summary')).toEqual({ kind: 'share', capability: 'dataSharing', reader: 'edu.results', owner: 'edu.fees', key: 'fees.summary' });
    expect(parseMiniAppPolicyKey('swrite:edu.results>edu.fees:notes')).toEqual({ kind: 'swrite', capability: 'dataSharing', reader: 'edu.results', owner: 'edu.fees', store: 'notes' });
  });

  it('puts every new broker method in an explicit rate-limit tier', () => {
    expect(explicitRateLimitTier('identity.status')).toBe('light');
    expect(explicitRateLimitTier('apps.reply')).toBe('light');
    for (const method of ['identity.getToken', 'identity.request', 'apps.send', 'apps.request']) expect(explicitRateLimitTier(method), method).toBe('medium');
    expect(explicitRateLimitTier('data.read')).toBe('light');
    for (const method of ['data.publish', 'data.unpublish']) expect(explicitRateLimitTier(method), method).toBe('medium');
    for (const method of ['data.storeGet', 'data.storeList', 'data.listKeys', 'data.listGrants', 'data.myGrants', 'data.sharedGet', 'data.sharedList']) expect(explicitRateLimitTier(method), method).toBe('light');
    for (const method of ['data.storeSet', 'data.storeDelete', 'data.revokeKey', 'data.revokeGrant', 'data.releaseGrant', 'data.sharedSet', 'data.sharedDelete']) expect(explicitRateLimitTier(method), method).toBe('medium');
    for (const method of ['data.createKey', 'data.redeemKey']) expect(explicitRateLimitTier(method), method).toBe('userVisible');
  });
});

// Runs the same vectors through the real Android policy classes. Needs a JDK and an
// org.json jar: set ORG_JSON_JAR=/path/to/json.jar (CI downloads org.json:json).
const jar = process.env.ORG_JSON_JAR;
const hasJavac = spawnSync('javac', ['-version']).status === 0;
describe.skipIf(!jar || !hasJavac)('Android native gate parity (javac)', () => {
  it('classifies, maps and decides keyed calls exactly like the TypeScript reference', () => {
    const root = join(__dirname, '..');
    const src = join(root, 'plugins/isolated-browser/android/src/main/java/dev/nativekit/isolatedbrowser');
    const stubs = join(root, 'tests/native/android-stubs');
    const out = mkdtempSync(join(tmpdir(), 'policy-parity-'));
    const stubFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? stubFiles(join(dir, entry.name)) : entry.name.endsWith('.java') ? [join(dir, entry.name)] : []);
    execFileSync('javac', ['-d', out, '-cp', jar!, ...stubFiles(stubs),
      ...['MiniAppPolicyKeys', 'MiniAppPolicyGate', 'MiniAppMethodCapabilities', 'MiniAppPolicyStore'].map((name) => join(src, `${name}.java`)),
      join(root, 'tests/native/MiniAppPolicyParity.java')]);
    const lines = [
      ...CLASSIFY_VECTORS.map((vector) => `classify\t${vector.appId}\t${request(vector.method, vector.args)}`),
      ...CAP_VECTORS.map(([key]) => `cap\t${key}`),
      ...EFFECTIVE_VECTORS.map(([json, method, capability]) => `effective\t${json}\t${method}\t${capability}`),
    ];
    const output = execFileSync('java', ['-cp', `${out}:${jar}`, 'dev.nativekit.isolatedbrowser.MiniAppPolicyParity'], { input: lines.join('\n') + '\n' }).toString().trim().split('\n');
    const expected = [
      ...CLASSIFY_VECTORS.map((vector) => vector.expected),
      ...CAP_VECTORS.map(([, capability]) => capability),
      ...EFFECTIVE_VECTORS.map(([, , , decision]) => decision),
    ];
    expect(output).toEqual(expected);
  }, 60_000);
});
