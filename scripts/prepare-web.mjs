#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { rootDir, resolveInsideRoot, validateConfig } from './config-lib.mjs';

const BRIDGE_MARKER = 'data-nativekit-bridge';
// In a frame of the shell the native side answers plugin calls on the TOP window's Capacitor object
// only, so the frame uses that very object (same origin). Runs before the bridge, which reads it.
const CAP_ALIAS = '<script src="./shell/capalias.js" data-nativekit-bridge></script>';
const BRIDGE_TAG = CAP_ALIAS + '<script src="./nativekit.js" data-nativekit-bridge></script>';
// A page that opts in with <meta name="nativekit-bridge" content="defer"> gets the bridge as a
// deferred script: the HTML (and an inline first-paint skeleton) is painted before the ~650 KB
// bridge is parsed, instead of a blank screen. Deferred scripts still run in document order,
// before the page's own deferred/module scripts and before DOMContentLoaded, so code that
// runs from those (and from the shell's deferred nav/runtime scripts) still finds NativeKit.
// Only for pages whose inline/sync scripts never touch NativeKit at parse time.
const BRIDGE_TAG_DEFER = CAP_ALIAS + '<script defer src="./nativekit.js" data-nativekit-bridge></script>';
const wantsDeferredBridge = (html) => /<meta[^>]+name=["']nativekit-bridge["'][^>]+content=["']defer["']/i.test(html);
const bridgeTagFor = (html) => (wantsDeferredBridge(html) ? BRIDGE_TAG_DEFER : BRIDGE_TAG);
// The 5-button bottom bar lives in the shared shell and is injected at build time,
// so every main app page ships unmodified yet still has the app's navigation.
const NAV_MARKER = 'data-myapp-nav';
// The shell ships the bar AND the shared runtime: safe-area resolution for the
// pages' own env() rules, keyboard-aware layout, deep links, the hardware back
// button and one honest "open this link" path. Both are injected, so no
// uploaded app file has to be touched.
const NAV_TAGS = [
  // Blocking, first in the head: repaints the canvas in the previous page's
  // colour so an app switch never flashes an empty frame.
  '<script src="./shell/theme-boot.js" data-myapp-nav></script>',
  '<link rel="stylesheet" href="./shell/runtime.css" data-myapp-nav>',
  '<link rel="stylesheet" href="./shell/nav.css" data-myapp-nav>',
  // One dropdown, checkbox, radio, switch and selection circle for every app.
  '<link rel="stylesheet" href="./shell/controls.css" data-myapp-nav>',
  '<script defer src="./shell/controls.js" data-myapp-nav></script>',
  '<script defer src="./shell/runtime.js" data-myapp-nav></script>',
  // Blocking, last in the head: mounts the bar the instant <body> exists, so it
  // is in the first frame of every app and never blinks while switching apps.
  '<script src="./shell/nav.js" data-myapp-nav></script>',
  // Inside the persistent shell (index.html) the page is a kept-alive frame:
  // hands tab links to the shell and reports its colour. Does nothing standalone.
  '<script defer src="./shell/child.js" data-myapp-nav></script>',
].join('\n    ');

/** Insert tags just before </head>. The bridge is injected right after <head>, so it
    always stays the first script on the page (the shell may not run before it). */
export function injectHeadEnd(html, tag, marker) {
  const oldTag = new RegExp(`<[^>]+${marker}[^>]*>(?:</\\s*script>)?`, 'gi');
  const cleaned = html.replace(oldTag, '');
  if (/<\/head>/i.test(cleaned)) return cleaned.replace(/<\/head>/i, `    ${tag}\n  </head>`);
  return cleaned;
}
const SW_MARKER = 'data-nativekit-sw-register';

export function injectHeadAsset(html, tag, marker) {
  const oldTag = new RegExp(`<[^>]+${marker}[^>]*>(?:<\\/script>)?`, 'gi');
  const cleaned = html.replace(oldTag, '');
  const head = /<head(?:\s[^>]*)?>/i;
  if (head.test(cleaned)) return cleaned.replace(head, (match) => `${match}\n    ${tag}`);
  const htmlTag = /<html(?:\s[^>]*)?>/i;
  if (htmlTag.test(cleaned)) return cleaned.replace(htmlTag, (match) => `${match}\n  <head>\n    ${tag}\n  </head>`);
  return `<!doctype html>\n<html><head>${tag}</head><body>${cleaned}</body></html>`;
}

export function injectCsp(html, policy) {
  // Only a real CSP <meta> in the <head> counts as "this page already has
  // one" (profit.html ships its own stricter policy). The old check matched
  // the string anywhere in the file, so agent/home/store — whose inline JS
  // builds sandboxed frames with a CSP string in a template — shipped with
  // NO page CSP at all. A commented-out meta is not a policy either.
  // Our own previously injected meta is refreshed (and moved back to the
  // top of <head>, before the bridge scripts staging re-injects above it);
  // only a page-authored policy is kept as-is.
  html = html.replace(/<meta\b[^>]*\bdata-nativekit-csp\b[^>]*>\s*/i, '');
  const head = /<head(?:\s[^>]*)?>([\s\S]*?)<\/head>/i.exec(html);
  const headHtml = (head?.[1] ?? '').replace(/<!--[\s\S]*?-->/g, '');
  const own = /<meta\b[^>]*\bhttp-equiv\s*=\s*["']?Content-Security-Policy\b[^>]*>/i.exec(headHtml);
  if (own) {
    // Keep the page's policy, but move it to the top of <head>: staging
    // injects the bridge scripts above where the author put it, and a CSP
    // only governs what follows it.
    const at = html.indexOf(own[0], head.index);
    const without = at >= 0 ? html.slice(0, at) + html.slice(at + own[0].length) : html;
    return injectHeadAsset(without, own[0], 'data-nativekit-csp-never-matches');
  }
  const escaped = policy.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
  return injectHeadAsset(
    html,
    `<meta http-equiv="Content-Security-Policy" content="${escaped}" data-nativekit-csp>`,
    'data-nativekit-csp',
  );
}

async function run(command, cwd) {
  await new Promise((resolve, reject) => {
    const child = spawn(command, { cwd, shell: true, stdio: 'inherit', env: process.env });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Web build ব্যর্থ (exit=${code}, signal=${signal ?? 'none'}): ${command}`));
    });
  });
}

async function assertNoSymlinks(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true, recursive: true });
  const symlink = entries.find((entry) => entry.isSymbolicLink());
  if (symlink) throw new Error(`Web source-এ symlink অনুমোদিত নয়: ${symlink.name}`);
}

async function copyClean(source, destination) {
  const stat = await fs.stat(source).catch(() => null);
  if (!stat?.isDirectory()) throw new Error(`Web output directory পাওয়া যায়নি: ${path.relative(rootDir, source)}`);
  await assertNoSymlinks(source);
  await fs.rm(destination, { recursive: true, force: true });
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.cp(source, destination, {
    recursive: true,
    force: true,
    filter: (src) => !['node_modules', '.git', '.nativekit'].includes(path.basename(src)),
  });
}

async function listFiles(directory) {
  const result = [];
  async function walk(current) {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(absolute);
      else if (entry.isFile()) result.push(path.relative(directory, absolute).split(path.sep).join('/'));
    }
  }
  await walk(directory);
  return result.sort();
}

export async function contentRevision(directory, files) {
  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(file);
    hash.update('\0');
    hash.update(await fs.readFile(path.join(directory, file)));
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 12);
}

function createServiceWorker(cacheName, files, fallback, revision) {
  const cache = `${cacheName}-${revision}`;
  const urls = files.filter((file) => !file.startsWith('nativekit-sw')).map((file) => `./${file}`);
  return `/* Generated by NativeKit. Web/PWA target only; this cannot bypass CORS. */
const CACHE = ${JSON.stringify(cache)};
const PRECACHE = ${JSON.stringify(urls, null, 2)};
const FALLBACK = ${JSON.stringify(`./${fallback}`)};
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(PRECACHE)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== CACHE && key.startsWith(${JSON.stringify(cacheName)})).map((key) => caches.delete(key)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).then((response) => {
      const copy = response.clone();
      caches.open(CACHE).then((cache) => cache.put(request, copy));
      return response;
    }).catch(() => caches.match(request).then((hit) => hit || caches.match(FALLBACK))));
    return;
  }
  event.respondWith(caches.match(request).then((hit) => hit || fetch(request).then((response) => {
    if (response.ok) caches.open(CACHE).then((cache) => cache.put(request, response.clone()));
    return response;
  })));
});
`;
}

async function main() {
  const targetArg = process.argv.find((item) => item.startsWith('--target='));
  const targetIndex = process.argv.indexOf('--target');
  const target = targetArg?.split('=')[1] ?? (targetIndex >= 0 ? process.argv[targetIndex + 1] : 'native');
  if (!['native', 'web'].includes(target)) throw new Error('--target native অথবা --target web হতে হবে');

  const { config, warnings } = await validateConfig();
  for (const warning of warnings) console.warn(`⚠ ${warning}`);

  let source;
  if (config.web.mode === 'framework') {
    const workDir = resolveInsideRoot(config.web.framework.workDir);
    console.log(`→ Framework build: ${config.web.framework.buildCommand}`);
    await run(config.web.framework.buildCommand, workDir);
    source = path.resolve(workDir, config.web.framework.outputDir);
    const rel = path.relative(rootDir, source);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('Framework output project root-এর ভিতরে হতে হবে');
  } else {
    source = resolveInsideRoot(config.web.staticDir);
  }

  const destination = resolveInsideRoot(target === 'native' ? config.web.nativeStagingDir : config.web.webOutputDir);
  if (path.resolve(source) === path.resolve(destination)) throw new Error('Source ও destination একই directory হতে পারবে না');
  await copyClean(source, destination);

  const indexPath = path.join(destination, 'index.html');
  const agentPath = path.join(destination, 'agent.html');
  let indexHtml = await fs.readFile(indexPath, 'utf8').catch(() => null);
  let agentHtml = await fs.readFile(agentPath, 'utf8').catch(() => null);
  if (!indexHtml) throw new Error(`${path.relative(rootDir, source)}/index.html পাওয়া যায়নি`);
  if (!agentHtml) throw new Error(`${path.relative(rootDir, source)}/agent.html পাওয়া যায়নি`);
  if (!/<html[\s>]/i.test(indexHtml)) throw new Error('index.html-এ বৈধ <html> element নেই');
  if (!/<html[\s>]/i.test(agentHtml)) throw new Error('agent.html-এ বৈধ <html> element নেই');

  if (config.web.injectBridge) {
    const bridgeScript = path.join(rootDir, 'scripts', 'build-bridge.mjs');
    await import(`${pathToFileURL(bridgeScript).href}?t=${Date.now()}`);
    await fs.copyFile(path.join(rootDir, '.nativekit', 'bridge', 'nativekit.js'), path.join(destination, 'nativekit.js'));
    indexHtml = injectHeadAsset(indexHtml, BRIDGE_TAG, BRIDGE_MARKER);
    agentHtml = injectHeadAsset(agentHtml, BRIDGE_TAG, BRIDGE_MARKER);
  }
  indexHtml = injectCsp(indexHtml, config.security.contentSecurityPolicy);
  agentHtml = injectCsp(agentHtml, config.security.contentSecurityPolicy);
  // Keep every user-facing native page self-sufficient: direct navigation to
  // agent.html must have the same generated bridge and CSP as the home page.
  await fs.writeFile(agentPath, agentHtml);

  if (target === 'web' && config.web.serviceWorker.enabledForWebTarget) {
    const register = `if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {\n  addEventListener('load', () => navigator.serviceWorker.register('./nativekit-sw.js').catch((error) => console.warn('NativeKit SW registration failed', error)));\n}\n`;
    await fs.writeFile(path.join(destination, 'nativekit-sw-register.js'), register);
    indexHtml = injectHeadAsset(indexHtml, '<script defer src="./nativekit-sw-register.js" data-nativekit-sw-register></script>', SW_MARKER);
    await fs.writeFile(indexPath, indexHtml);
    const files = await listFiles(destination);
    const revision = await contentRevision(destination, files);
    const worker = createServiceWorker(config.web.serviceWorker.cacheName, files, config.web.serviceWorker.offlineFallback, revision);
    await fs.writeFile(path.join(destination, 'nativekit-sw.js'), worker);
  } else {
    indexHtml = indexHtml.replace(new RegExp(`<[^>]+${SW_MARKER}[^>]*>(?:<\\/script>)?`, 'gi'), '');
    await fs.rm(path.join(destination, 'nativekit-sw.js'), { force: true });
    await fs.rm(path.join(destination, 'nativekit-sw-register.js'), { force: true });
    await fs.writeFile(indexPath, indexHtml);
  }

  // Every root page — the tab shell, agent.html and every mini app — ships the same
  // generated bridge and the same CSP. A page opened directly therefore behaves
  // exactly like the same page opened inside the shell's frame, and no mini app has
  // to carry a hand-written <script src="./nativekit.js"> tag in source control.
  const rootPages = (await listFiles(destination)).filter((file) => file.endsWith('.html') && !file.includes('/'));
  for (const page of rootPages) {
    const file = path.join(destination, page);
    let html = await fs.readFile(file, 'utf8');
    if (config.web.injectBridge) html = injectHeadAsset(html, bridgeTagFor(html), BRIDGE_MARKER);
    html = injectCsp(html, config.security.contentSecurityPolicy);
    await fs.writeFile(file, html);
  }
  console.log(`  · ${rootPages.length} page(s) tagged with the bridge + CSP`);

  // Every main app page (the launcher redirect excepted) also gets the shared
  // bottom bar. Full-document navigation keeps each page in the top frame, which
  // is the only frame Capacitor injects the native bridge and safe-area vars into.
  const navPages = rootPages.filter((page) => page !== 'index.html');
  for (const page of navPages) {
    const file = path.join(destination, page);
    const html = await fs.readFile(file, 'utf8');
    await fs.writeFile(file, injectHeadEnd(html, NAV_TAGS, NAV_MARKER));
  }
  console.log(`  · ${navPages.length} page(s) tagged with the shared bottom bar`);

  const files = await listFiles(destination);
  const hasUserServiceWorkerCode = /serviceWorker\s*\.\s*register\s*\(/.test(indexHtml) && !indexHtml.includes(SW_MARKER);
  if (target === 'native' && hasUserServiceWorkerCode) {
    console.warn('⚠ Native index.html-এ user-defined Service Worker registration দেখা গেছে; iOS local bundle-এ এটি নির্ভরযোগ্য নয়।');
  }
  console.log(`✓ ${target} web output প্রস্তুত: ${path.relative(rootDir, destination)} (${files.length} files)`);
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (invokedDirectly) {
  main().catch((error) => {
    console.error(`✗ ${error.message}`);
    process.exitCode = 1;
  });
}
