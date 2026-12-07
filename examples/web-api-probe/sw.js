'use strict';
// Real service worker of the probe (WEB_API_TODO.md item 20): served from the app bundle by the
// native host's ServiceWorkerClient. Fetch + Cache Storage work; Push / Sync do not exist in WebView.
const CACHE = 'web-api-probe-v1';
const SHELL = ['./', './index.html', './probe-worker.js', './probe-module-worker.js', './probe-module-dep.js'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || event.request.method !== 'GET') return;
  if (url.pathname.endsWith('/__sw_probe')) {
    event.respondWith(new Response('answered by the service worker', { headers: { 'Content-Type': 'text/plain' } }));
    return;
  }
  // Offline first for the app shell, network (the app bundle) for everything else.
  event.respondWith(caches.match(event.request).then((hit) => hit || fetch(event.request)));
});
