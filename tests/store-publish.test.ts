import { describe, expect, it, vi } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import {
  compareVersions, createStorePublisher, externalReferences, parseRegistry, toStoreFiles, validateStorePackage,
  type StoreFileInput, type StorePublisherDeps,
} from '../bridge/store-publish';
import { registerStoreTools, STORE_TOOL_NAMES } from '../bridge/store-agent-tools';

const HTML = '<!doctype html><html><body><div id="x">Hi</div><script>x.textContent = "ok"</script></body></html>';
const storeJson = (fields: Record<string, unknown>) => ({ path: 'nativekit.store.json', text: JSON.stringify(fields) });
const widget = (category: string, extra: Record<string, unknown> = {}, html = HTML): StoreFileInput[] => [
  storeJson({ category, id: 'battery-ring', name: 'Battery ring', version: '1.0.0', entry: 'widget.html', ...extra }),
  { path: 'widget.html', text: html },
];
const miniApp = (manifest: Record<string, unknown> = {}, more: StoreFileInput[] = []): StoreFileInput[] => [
  { path: 'nativekit.manifest.json', text: JSON.stringify({ id: 'com.akib.notes', name: 'Notes', version: '1.0.0', entry: 'index.html', ...manifest }) },
  { path: 'index.html', text: HTML },
  ...more,
];
const validate = (files: StoreFileInput[], category?: string, extra: Record<string, unknown> = {}) => validateStorePackage(toStoreFiles({ files }), { category, ...extra });

function fakeDeps(overrides: Partial<StorePublisherDeps> = {}) {
  let home: string | null = null;
  let registry: string | null = null;
  const apps = new Map<string, any>();
  const artifacts = new Map<string, any>();
  const activations = { home: [] as any[], floating: null as any, miniUI: [] as any[] };
  const deps: StorePublisherDeps = {
    appBrowser: {
      list: async () => [...apps.values()],
      install: vi.fn(async (pkg: any) => {
        const manifest = JSON.parse(new TextDecoder().decode(pkg.files.find((f: any) => f.path === 'nativekit.manifest.json').data));
        const app = { id: manifest.id, manifest, policy: { enabled: true } };
        apps.set(app.id, app);
        return app;
      }),
      remove: vi.fn(async (id: string) => { apps.delete(id); }),
      artifacts: {
        publish: vi.fn(async (kind: string, input: any) => { const record = { id: input.id, kind, title: input.title, config: input.config, source: { type: 'host', id: 'dev.nativekit.shell' } }; artifacts.set(`${kind}:${input.id}`, { record, html: input.html }); return record; }),
        list: async (filter: any = {}) => (filter.sourceType === 'host' ? [...artifacts.values()].map((v) => v.record) : []),
        read: async (input: any) => { const v = artifacts.get(`${input.kind}:${input.artifactId}`); if (!v) throw new Error('Artifact not found'); return v; },
        remove: vi.fn(async (input: any) => { artifacts.delete(`${input.kind}:${input.artifactId}`); }),
        activations: async () => activations,
        requestPinHomeWidget: vi.fn(async () => ({ requested: true })),
        showFloatingUI: vi.fn(async () => ({ shown: true })),
      },
    },
    home: { read: () => home, write: (json) => { home = json; } },
    registry: { get: () => registry, set: (json) => { registry = json; } },
    platform: () => 'android',
    widgetEnabled: () => true,
    checkFloatingPermission: async () => ({ granted: true }),
    builtinPages: () => [{ appId: 'com.akib.profit', name: 'ProFit Habits', page: 'profit.html' }],
    reservedAppIds: ['com.akib.profit', 'dev.nativekit.shell'],
    capabilities: ['filesystem', 'storage', 'notifications'],
    approve: vi.fn(async () => true),
    now: () => new Date('2026-12-02T02:00:00Z'),
    ...overrides,
  };
  return { deps, apps, artifacts, activations, homeJson: () => home, registryJson: () => registry };
}

describe('store package validation', () => {
  it('accepts each category with its own manifest fields', async () => {
    expect((await validate(widget('app-home-widget', { size: 's' }), 'app-home-widget')).size).toBe('s');
    expect((await validate(widget('phone-widget', { widthPx: 200, heightPx: 100 }), 'phone-widget')).widthPx).toBe(200);
    expect((await validate(widget('phone-mini-ui', { surface: 'inline' }), 'phone-mini-ui')).surface).toBe('inline');
    const app = await validate(miniApp(), 'mini-app');
    expect(app.category).toBe('mini-app');
    expect(app.id).toBe('com.akib.notes');
  });

  it('rejects a package published to the wrong category', async () => {
    await expect(validate(widget('phone-widget'), 'app-home-widget')).rejects.toMatchObject({ code: 'CATEGORY_MISMATCH' });
    await expect(validate(miniApp(), 'phone-mini-ui')).rejects.toMatchObject({ code: 'CATEGORY_MISMATCH' });
  });

  it('rejects fields that belong to another category', async () => {
    await expect(validate(widget('phone-widget', { surface: 'floating' }))).rejects.toMatchObject({ code: 'CATEGORY_MISMATCH' });
    await expect(validate(widget('app-home-widget', { requestedCapabilities: ['filesystem'] }))).rejects.toMatchObject({ code: 'CATEGORY_MISMATCH' });
  });

  it('rejects a store manifest that claims a widget next to a mini-app manifest', async () => {
    await expect(validate([...miniApp(), storeJson({ category: 'phone-widget', id: 'x', name: 'X', version: '1.0.0' })])).rejects.toMatchObject({ code: 'CATEGORY_MISMATCH' });
  });

  it('needs a manifest, an id, a version and the entry file', async () => {
    await expect(validate([{ path: 'widget.html', text: HTML }], 'phone-widget')).rejects.toMatchObject({ code: 'NO_MANIFEST' });
    await expect(validate(widget('phone-widget', { id: 'Bad.Id' }))).rejects.toMatchObject({ code: 'BAD_ID' });
    await expect(validate(widget('phone-widget', { version: 'v1' }))).rejects.toMatchObject({ code: 'BAD_VERSION' });
    await expect(validate(widget('phone-widget', { entry: 'missing.html' }))).rejects.toMatchObject({ code: 'NO_ENTRY' });
    await expect(validate(miniApp({ id: undefined }))).rejects.toMatchObject({ code: 'BAD_ID' });
  });

  it('wants widgets self-contained', async () => {
    await expect(validate([...widget('phone-widget'), { path: 'app.js', text: '1' }])).rejects.toMatchObject({ code: 'EXTRA_FILES' });
    await expect(validate(widget('phone-widget', {}, '<script src="app.js"></script>'))).rejects.toMatchObject({ code: 'EXTERNAL_REFERENCES' });
    expect(externalReferences('<img src="data:image/png;base64,AA"><a href="https://x">x</a>')).toEqual([]);
    await expect(validate(widget('app-home-widget', {}, `<p>${'x'.repeat(21_000)}</p>`))).rejects.toMatchObject({ code: 'TOO_LARGE' });
  });

  it('checks a mini app agent manifest and its reserved ids', async () => {
    await expect(validate(miniApp({}, [{ path: 'nativekit.agent.json', text: JSON.stringify({ appId: 'com.other.app' }) }]))).rejects.toMatchObject({ code: 'INVALID_PACKAGE' });
    await expect(validate(miniApp({ id: 'com.akib.profit' }), 'mini-app', { reservedAppIds: ['com.akib.profit'] })).rejects.toMatchObject({ code: 'ID_RESERVED' });
    await expect(validate(miniApp({ requestedCapabilities: ['telepathy'] }), 'mini-app', { capabilities: ['filesystem'] })).rejects.toMatchObject({ code: 'INVALID_PACKAGE' });
  });

  it('builds the manifest for a single HTML file from fields', async () => {
    const pkg = await validate([{ path: 'card.html', text: HTML }], 'app-home-widget', { manifest: { id: 'card', name: 'Card', version: '1.0.0' } });
    expect(pkg).toMatchObject({ category: 'app-home-widget', id: 'card', size: 'm' });
  });

  it('reads a zipped folder', () => {
    const zip = zipSync({ 'pkg/widget.html': strToU8(HTML), 'pkg/nativekit.store.json': strToU8('{}') });
    expect(toStoreFiles({ zip }).map((f) => f.path).sort()).toEqual(['nativekit.store.json', 'widget.html']);
  });

  it('compares versions', () => {
    expect(compareVersions('1.2.0', '1.10.0')).toBe(-1);
    expect(compareVersions('2.0.0', '2.0.0-beta')).toBe(1);
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
  });
});

describe('store publisher', () => {
  it('puts an app home widget on Home and records it', async () => {
    const t = fakeDeps();
    const store = createStorePublisher(t.deps);
    const result = await store.publish({ category: 'app-home-widget', files: widget('app-home-widget') });
    expect(result).toMatchObject({ ok: true, action: 'create', placement: { status: 'on-home' } });
    const layout = JSON.parse(t.homeJson()!);
    expect(layout.widgets.find((w: any) => w.id === 'store-battery-ring')).toMatchObject({ type: 'html', config: { storeId: 'battery-ring', storeVersion: '1.0.0', html: HTML } });
    expect(parseRegistry(t.registryJson()).entries['battery-ring']).toMatchObject({ category: 'app-home-widget', version: '1.0.0', publishedBy: 'user' });
    const catalog = await store.catalog();
    expect(catalog.items.find((i) => i.id === 'battery-ring')).toMatchObject({ category: 'app-home-widget', source: 'store' });
  });

  it('handles versions: unchanged, not bumped, downgrade, update', async () => {
    const t = fakeDeps();
    const store = createStorePublisher(t.deps);
    await store.publish({ category: 'phone-widget', files: widget('phone-widget') });
    expect(await store.publish({ category: 'phone-widget', files: widget('phone-widget') })).toMatchObject({ action: 'unchanged' });
    await expect(store.publish({ category: 'phone-widget', files: widget('phone-widget', {}, '<p>new</p>') })).rejects.toMatchObject({ code: 'VERSION_NOT_BUMPED' });
    await expect(store.publish({ category: 'phone-widget', files: widget('phone-widget', { version: '0.9.0' }, '<p>old</p>') })).rejects.toMatchObject({ code: 'VERSION_DOWNGRADE' });
    const update = await store.publish({ category: 'phone-widget', files: widget('phone-widget', { version: '1.1.0' }, '<p>new</p>') });
    expect(update).toMatchObject({ action: 'update', previousVersion: '1.0.0', placement: { status: 'pin-requested' } });
    expect(t.artifacts.get('home-widget:battery-ring').html).toBe('<p>new</p>');
  });

  it('refreshes a phone widget already on the home screen instead of pinning again', async () => {
    const t = fakeDeps();
    t.activations.home.push({ sourceType: 'host', artifactId: 'battery-ring' });
    const store = createStorePublisher(t.deps);
    expect((await store.publish({ category: 'phone-widget', files: widget('phone-widget') })).placement.status).toBe('refreshed');
    expect(t.deps.appBrowser.artifacts.requestPinHomeWidget).not.toHaveBeenCalled();
  });

  it('keeps ids unique across categories and refuses duplicates', async () => {
    const t = fakeDeps();
    const store = createStorePublisher(t.deps);
    await store.publish({ category: 'phone-widget', files: widget('phone-widget') });
    await expect(store.publish({ category: 'phone-mini-ui', files: widget('phone-mini-ui') })).rejects.toMatchObject({ code: 'ID_COLLISION' });
    await expect(store.publish({ category: 'phone-widget', files: [storeJson({ category: 'phone-widget', id: 'battery-copy', name: 'Battery ring', version: '1.0.0', entry: 'widget.html' }), { path: 'widget.html', text: HTML }] })).resolves.toMatchObject({ action: 'create' });
  });

  it('refuses the exact same package under a second id', async () => {
    const t = fakeDeps();
    const store = createStorePublisher(t.deps);
    const files = widget('phone-mini-ui');
    await store.publish({ category: 'phone-mini-ui', files });
    // Same bytes, so same integrity: only possible through a raw registry copy; simulate it.
    const reg = parseRegistry(t.registryJson());
    reg.entries['other'] = { ...reg.entries['battery-ring'], id: 'other' };
    delete reg.entries['battery-ring'];
    t.deps.registry.set(JSON.stringify(reg));
    t.artifacts.clear();
    await expect(store.publish({ category: 'phone-mini-ui', files })).rejects.toMatchObject({ code: 'DUPLICATE' });
  });

  it('refuses an id that something else already uses unless replaceExisting', async () => {
    const t = fakeDeps();
    t.apps.set('com.akib.notes', { id: 'com.akib.notes', manifest: { id: 'com.akib.notes', name: 'Other notes', version: '3.0.0' } });
    const store = createStorePublisher(t.deps);
    await expect(store.publish({ category: 'mini-app', files: miniApp() })).rejects.toMatchObject({ code: 'ID_TAKEN' });
    await expect(store.publish({ category: 'mini-app', files: miniApp(), replaceExisting: true })).rejects.toMatchObject({ code: 'VERSION_DOWNGRADE' });
    expect(await store.publish({ category: 'mini-app', files: miniApp({ version: '3.1.0' }), replaceExisting: true })).toMatchObject({ action: 'update', takesOver: 'Other notes', placement: { status: 'installed' } });
  });

  it('asks the user before an agent publishes, and changes nothing on a denial', async () => {
    const approve = vi.fn(async () => false);
    const t = fakeDeps({ approve });
    const store = createStorePublisher(t.deps);
    await expect(store.publish({ category: 'mini-app', files: miniApp(), by: 'agent' })).rejects.toMatchObject({ code: 'DENIED' });
    expect(approve).toHaveBeenCalledTimes(1);
    expect((approve.mock.calls[0] as any)[0].summary).toContain('Mini app: Notes (com.akib.notes)');
    expect(t.deps.appBrowser.install).not.toHaveBeenCalled();
    expect(t.registryJson()).toBeNull();
    const noApproval = createStorePublisher(fakeDeps({ approve: undefined }).deps);
    await expect(noApproval.publish({ category: 'mini-app', files: miniApp(), by: 'agent' })).rejects.toMatchObject({ code: 'NO_APPROVAL' });
  });

  it('shows a floating mini UI, or says the overlay permission is missing', async () => {
    const t = fakeDeps({ checkFloatingPermission: async () => ({ granted: false }) });
    const store = createStorePublisher(t.deps);
    expect((await store.publish({ category: 'phone-mini-ui', files: widget('phone-mini-ui') })).placement.status).toBe('needs-overlay-permission');
    const t2 = fakeDeps();
    expect((await createStorePublisher(t2.deps).publish({ category: 'phone-mini-ui', files: widget('phone-mini-ui') })).placement.status).toBe('shown');
    expect(t2.artifacts.has('floating-ui:battery-ring')).toBe(true);
  });

  it('lists all four categories, including built-in pages and native widgets, and survives a broken source', async () => {
    const t = fakeDeps({ widgetConfigs: async () => ({ clock: { title: 'Clock' }, 'nativekit-miniapp-slot-1': {}, floating: {} }) });
    t.apps.set('com.x.app', { id: 'com.x.app', manifest: { name: 'X', version: '1.0.0' }, policy: { enabled: false } });
    const list = t.deps.appBrowser.artifacts.list;
    t.deps.appBrowser.artifacts.list = async (filter: any) => { if (filter?.appId === 'com.x.app') throw new Error('corrupt'); return list(filter); };
    const store = createStorePublisher(t.deps);
    await store.publish({ category: 'phone-widget', files: widget('phone-widget') });
    const catalog = await store.catalog();
    expect(catalog.categories.map((c) => c.id)).toEqual(['app-home-widget', 'phone-mini-ui', 'phone-widget', 'mini-app']);
    expect(catalog.items.filter((i) => i.category === 'phone-widget').map((i) => i.id).sort()).toEqual(['battery-ring', 'clock']);
    expect(catalog.items.find((i) => i.id === 'com.akib.profit')).toMatchObject({ source: 'builtin', removable: false });
    expect(catalog.items.find((i) => i.id === 'com.x.app')).toMatchObject({ status: 'installed, turned off' });
    expect(catalog.problems?.[0]).toContain('com.x.app');
  });

  it('removes only what it published', async () => {
    const t = fakeDeps();
    const store = createStorePublisher(t.deps);
    await store.publish({ category: 'app-home-widget', files: widget('app-home-widget') });
    await expect(store.remove({ id: 'clock-main' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await store.remove({ id: 'battery-ring' });
    expect(JSON.parse(t.homeJson()!).widgets.some((w: any) => w.id === 'store-battery-ring')).toBe(false);
    expect(parseRegistry(t.registryJson()).entries['battery-ring']).toBeUndefined();
  });
});

describe('store agent tools', () => {
  it('registers the five tools and returns errors as tool errors', async () => {
    const tools = new Map<string, any>();
    const t = fakeDeps();
    await registerStoreTools({ register: async (tool) => { tools.set(tool.name, tool); return { unregister: async () => { tools.delete(tool.name); } }; } }, createStorePublisher(t.deps));
    expect([...tools.keys()]).toEqual([...STORE_TOOL_NAMES]);
    expect((await tools.get('store_skill').execute({}, {})).skill).toContain('app-home-widget');
    const bad = await tools.get('store_check').execute({ category: 'app-home-widget', files: widget('phone-widget') }, {});
    expect(bad).toMatchObject({ isError: true, structuredContent: { code: 'CATEGORY_MISMATCH' } });
    const ok = await tools.get('store_publish').execute({ category: 'phone-widget', files: widget('phone-widget') }, {});
    expect(ok).toMatchObject({ ok: true, action: 'create' });
    expect(t.deps.approve).toHaveBeenCalledTimes(1);
  });
});
