/*
 * The Store's agent tools: store_skill, store_catalog, store_check, store_publish, store_remove.
 * Registered next to miniapp_* by the agent chat page (AppBrowser.agentTools.registerWithAgent).
 * Publishing and removing ask the user every time (StorePublisherDeps.approve); reading does not
 * change anything and asks nothing.
 */
import skill from './store/SKILL.md';
import type { UiToolRegistrar } from './mini-app-agent-tools';
import { STORE_CATEGORIES, storeErrorResult, type StorePublisher } from './store-publish';

export const STORE_SKILL: string = skill;
export const STORE_TOOL_NAMES = ['store_skill', 'store_catalog', 'store_check', 'store_publish', 'store_remove'] as const;

const packageSchema = {
  type: 'object',
  required: ['category'],
  properties: {
    category: { type: 'string', enum: [...STORE_CATEGORIES], description: 'Where it goes: app-home-widget, phone-mini-ui, phone-widget or mini-app.' },
    files: { type: 'array', description: 'Package files: { path, text } or { path, base64 }.', items: { type: 'object', required: ['path'], properties: { path: { type: 'string' }, text: { type: 'string' }, base64: { type: 'string' } } } },
    zipBase64: { type: 'string', description: 'A whole package as a base64 ZIP, instead of files.' },
    manifest: { type: 'object', description: 'nativekit.store.json fields when files has only the HTML (id, name, version, size / surface / widthPx+heightPx).' },
    replaceExisting: { type: 'boolean', description: 'Take over an id that something the Store did not publish already uses. Tell the user first.' },
  },
};

function toolError(result: ReturnType<typeof storeErrorResult>) {
  const text = `${result.code}: ${result.error}${result.details?.length ? `\n- ${result.details.join('\n- ')}` : ''}`;
  return { content: [{ type: 'text', text }], structuredContent: result, isError: true };
}

const guard = (fn: () => Promise<unknown>) => fn().catch((error) => toolError(storeErrorResult(error)));

export async function registerStoreTools(registry: UiToolRegistrar, publisher: StorePublisher): Promise<() => Promise<void>> {
  const pkgArgs = (args: Record<string, unknown>) => ({
    category: args.category,
    files: Array.isArray(args.files) ? (args.files as any[]) : undefined,
    zipBase64: typeof args.zipBase64 === 'string' ? args.zipBase64 : undefined,
    manifest: args.manifest && typeof args.manifest === 'object' ? (args.manifest as Record<string, unknown>) : undefined,
    replaceExisting: args.replaceExisting === true,
  });
  const settled = await Promise.allSettled([
    registry.register({
      name: 'store_skill',
      description: 'Read how to publish to the Store (the four categories, their package formats and rules). Read it before store_publish.',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => ({ skill: STORE_SKILL }),
    }),
    registry.register({
      name: 'store_catalog',
      description: 'List everything in the Store\'s four categories (app home widgets, phone mini UI, phone widgets, mini apps) from every source, with versions and status.',
      inputSchema: { type: 'object', properties: { category: { type: 'string', enum: [...STORE_CATEGORIES] } } },
      execute: (args) => guard(async () => {
        const catalog = await publisher.catalog();
        if (typeof args.category === 'string' && args.category) return { ...catalog, items: catalog.items.filter((item) => item.category === args.category) };
        return catalog;
      }),
    }),
    registry.register({
      name: 'store_check',
      description: 'Validate a package for one Store category without publishing it. Returns the plan (create, update or unchanged) or the errors to fix.',
      inputSchema: packageSchema,
      execute: (args) => guard(() => publisher.check(pkgArgs(args))),
    }),
    registry.register({
      name: 'store_publish',
      description: 'Publish a package to one Store category. The user must approve it. The result says where it appeared and anything the user must still tap.',
      inputSchema: { ...packageSchema, properties: { ...packageSchema.properties, place: { type: 'boolean', description: 'Place it right away (pin the phone widget, show the overlay). Default true.' } } },
      execute: (args) => guard(() => publisher.publish({ ...pkgArgs(args), place: args.place !== false, by: 'agent' })),
    }),
    registry.register({
      name: 'store_remove',
      description: 'Remove an item the Store published (by id). The user must approve it.',
      inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, category: { type: 'string', enum: [...STORE_CATEGORIES] } } },
      execute: (args) => guard(() => publisher.remove({ id: args.id, category: args.category || undefined, by: 'agent' })),
    }),
  ]);
  const handles = settled.filter((r): r is PromiseFulfilledResult<{ unregister: () => Promise<void> }> => r.status === 'fulfilled').map((r) => r.value);
  const unregisterAll = async () => { await Promise.all(handles.map((handle) => handle.unregister().catch(() => undefined))); };
  const failed = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) { await unregisterAll(); throw failed.reason instanceof Error ? failed.reason : new Error(String(failed.reason)); }
  return unregisterAll;
}
