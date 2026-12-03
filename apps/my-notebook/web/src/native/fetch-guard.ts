/*
 * Capacitor's CapacitorHttp patch replaces window.fetch and sends every URL
 * that does not start with the app's server URL (https://localhost/) to the
 * native HTTP stack. blob: and data: URLs cannot be read there and fail with
 * "TypeError: Failed to fetch" (the error seen only inside the app, never in
 * a normal browser). Route those back to the webview's own fetch.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
const win = globalThis as any;

if (win.window && typeof win.CapacitorWebFetch === "function") {
  const patched = win.fetch;
  const webFetch = win.CapacitorWebFetch;
  win.fetch = (resource: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof resource === "string"
        ? resource
        : resource instanceof URL
        ? resource.href
        : (resource as Request)?.url || "";
    if (/^(blob|data|file|capacitor):/i.test(url)) return webFetch(resource, init);
    return patched(resource, init);
  };
}

export {};
