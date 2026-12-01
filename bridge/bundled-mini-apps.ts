/**
 * Mini-app packages that ship inside the app (www/bundled-apps/<dir>/) and are installed into
 * App Browser on first use, so their nativekit.agent.json tools reach the agent without the user
 * uploading anything. Built-in *pages* do not need this: they offer agent tools through the
 * built-in provider registry (bridge/builtin-page-tools.ts) and keep their data in the main app.
 *
 * ProFit shipped here from 083a495 until it became a built-in provider again; the list is now
 * empty (see docs/BUILTIN-PAGE-TOOLS.md for why). The mechanism stays for real mini apps.
 *
 * An app that is already installed is left alone (the user may have a newer copy, and a
 * reinstall of changed bytes would disable it until the user re-enables it).
 */
export type BundledMiniApp = { id: string; base: string; files: string[] };

export const BUNDLED_MINI_APPS: BundledMiniApp[] = [];

export type BundledInstallHost = {
  isInstalled: (appId: string) => Promise<boolean>;
  install: (files: Array<{ path: string; bytes: Uint8Array }>) => Promise<unknown>;
};

export async function ensureBundledMiniApps(
  host: BundledInstallHost,
  fetchFile: (url: string) => Promise<Uint8Array> = defaultFetch,
  apps: BundledMiniApp[] = BUNDLED_MINI_APPS,
): Promise<Array<{ appId: string; status: 'installed' | 'present' | 'failed'; error?: string }>> {
  const results: Array<{ appId: string; status: 'installed' | 'present' | 'failed'; error?: string }> = [];
  for (const app of apps) {
    try {
      if (await host.isInstalled(app.id)) { results.push({ appId: app.id, status: 'present' }); continue; }
      const files = await Promise.all(app.files.map(async (path) => ({ path, bytes: await fetchFile(app.base + path) })));
      await host.install(files);
      results.push({ appId: app.id, status: 'installed' });
    } catch (error) {
      results.push({ appId: app.id, status: 'failed', error: String((error as Error)?.message ?? error) });
    }
  }
  return results;
}

async function defaultFetch(path: string): Promise<Uint8Array> {
  const base = typeof location !== 'undefined' ? location.href : 'http://localhost/';
  // Resolve against the web root, not the current page's folder.
  const url = new URL(path, new URL('/', base));
  const response = await fetch(url.toString(), { cache: 'no-store' });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}
