/*
 * External links open in the system in-app browser (NativeKit.browser),
 * not inside the notebook's webview frame.
 */
import { getNativeKit } from "./bridge";

function isExternal(url: string) {
  try {
    const parsed = new URL(url, location.href);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.origin !== location.origin
    );
  } catch {
    return false;
  }
}

export function installNativeLinks() {
  const nk = getNativeKit();
  if (!nk?.browser?.open) return;

  const original = window.open.bind(window);
  window.open = ((url?: string | URL, target?: string, features?: string) => {
    const href = url ? String(url) : "";
    if (href && isExternal(href)) {
      nk.browser.open(new URL(href, location.href).toString()).catch(() =>
        original(href, target, features)
      );
      return null;
    }
    return original(url, target, features);
  }) as typeof window.open;

  document.addEventListener(
    "click",
    (event) => {
      const anchor = (event.target as Element | null)?.closest?.("a[href]");
      if (!(anchor instanceof HTMLAnchorElement)) return;
      if (anchor.hasAttribute("download") || !isExternal(anchor.href)) return;
      // editor links are handled by the editor itself
      if (anchor.closest(".ProseMirror") && !event.ctrlKey && !event.metaKey)
        return;
      event.preventDefault();
      nk.browser.open(anchor.href).catch(() => undefined);
    },
    true
  );
}
