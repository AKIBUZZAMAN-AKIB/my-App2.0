/**
 * Plan fixes (mini-app design plan): File System Access readwrite consent, StorageManager
 * estimate total, and the Bluetooth MTU timeout. Source-level checks: the native halves run
 * only on a device.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { WEB_API_POLICY_ITEMS } from '../bridge/web-api/policy';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

describe('File System Access readwrite', () => {
  const source = read('bridge/web-api/file-system-access.ts');

  it('has requestPermission as a handle method that waits for the user', () => {
    const item = WEB_API_POLICY_ITEMS.find((entry) => entry.capability === 'fileSystemAccess');
    expect(item?.methods['fileSystem.requestPermission']?.kind).toBe('handle');
    expect(source).toContain("'fileSystem.requestPermission']");
  });

  it('never upgrades an opened file to readwrite without the picker', () => {
    expect(source).not.toContain("if (entry.canWrite && entry.kind === 'file') { entry.writable = true;");
    expect(source).toContain("mode: 'open', multiple: false, mimeTypes: [], initialUri: entry.uri");
  });

  it('refuses create and remove in a folder held read-only', () => {
    expect(source).toMatch(/if \(create && !dir\.writable\) throw webApiError\('NOT_ALLOWED'/);
    expect(source).toMatch(/if \(!dir\.writable\) throw webApiError\('NOT_ALLOWED'/);
  });

  it('reports prompt, not denied, for readwrite not held yet', () => {
    expect(source).toContain("? 'granted' : 'prompt'");
  });

  it('opens the open-mode picker at initialUri on Android', () => {
    const java = read('plugins/isolated-browser/android/src/main/java/dev/nativekit/isolatedbrowser/WebFileSystem.java');
    expect(java).toMatch(/!"save"\.equals\(mode\) && initial != null/);
  });
});

describe('StorageManager estimate', () => {
  it('counts the bundle with data and cache, as the Storage page does', () => {
    expect(read('bridge/web-api/storage-manager.ts')).toContain('usage: usage.bundle + usage.data + usage.cache');
  });
});

describe('Web Bluetooth MTU timeout', () => {
  it('keeps the connection when only the MTU exchange times out', () => {
    const java = read('plugins/isolated-browser/android/src/main/java/dev/nativekit/isolatedbrowser/WebBluetooth.java');
    const at = java.indexOf('if (op.kind == OpKind.MTU) {');
    expect(at).toBeGreaterThan(0);
    expect(java.indexOf('pump(device);', at)).toBeLessThan(java.indexOf('close(device);', at));
  });
});
