import type { PermissionAsk, PermissionChoice } from './mini-app-agent-tools';

/** Undecided asks are denied after this long, so no agent turn waits forever. */
export const PERMISSION_DIALOG_TIMEOUT_MS = 110_000;

export const PERMISSION_LABELS = (access: PermissionAsk['access']): Record<PermissionChoice, string> => ({
  allow_always: 'Always allow',
  allow_session: 'Allow for this chat',
  allow_once: access === 'read' ? 'Allow once' : 'Allow',
  deny: 'Don\'t allow',
});

export function permissionTitle(request: Pick<PermissionAsk, 'access' | 'appName'> & { title?: string }): string {
  if (typeof request.title === 'string' && request.title.trim()) return request.title.trim();
  if (request.access === 'read') return `Let the assistant read from ${request.appName}?`;
  if (request.access === 'undo') return `Let the assistant undo a change in ${request.appName}?`;
  return `Let the assistant change data in ${request.appName}?`;
}

/**
 * The host's own sheet that asks the user before a mini-app agent tool runs (used when the host
 * page sets no permission handler of its own). It fits narrow phones (320 px wide and up) and
 * short or landscape screens: the sheet never grows past the viewport, a long summary scrolls on
 * its own, every button is at least 44 px high and stays above the home indicator
 * (safe-area inset). Escape and the timeout answer "deny". Follows the system dark mode.
 */
export function showPermissionDialog(request: PermissionAsk, options: { doc?: Document; timeoutMs?: number } = {}): Promise<PermissionChoice> {
  const doc = options.doc ?? document;
  const view = doc.defaultView;
  const dark = !!view?.matchMedia?.('(prefers-color-scheme: dark)').matches;
  const colors = dark
    ? { sheet: '#1c1c1e', text: '#f2f2f7', primaryBg: '#f2f2f7', primaryText: '#111', denyBg: '#3a3a3c', denyText: '#f2f2f7' }
    : { sheet: '#fff', text: '#111', primaryBg: '#111', primaryText: '#fff', denyBg: '#eee', denyText: '#111' };
  return new Promise((resolve) => {
    const labels = PERMISSION_LABELS(request.access);
    const overlay = doc.createElement('div');
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('data-nativekit-permission', request.access);
    overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.5);display:flex;align-items:flex-end;justify-content:center;font:15px/1.4 system-ui,sans-serif;-webkit-text-size-adjust:100%';
    const card = doc.createElement('div');
    card.style.cssText = `background:${colors.sheet};color:${colors.text};border-radius:16px 16px 0 0;padding:16px 16px calc(16px + env(safe-area-inset-bottom, 0px));max-width:520px;width:100%;max-height:calc(100% - 12px);box-sizing:border-box;display:flex;flex-direction:column;overflow-y:auto;overscroll-behavior:contain`;
    const title = doc.createElement('div');
    title.id = `nk-perm-title-${Math.random().toString(36).slice(2, 10)}`;
    overlay.setAttribute('aria-labelledby', title.id);
    title.style.cssText = 'font-weight:600;font-size:16px;margin-bottom:8px;overflow-wrap:anywhere;flex:none';
    title.textContent = permissionTitle(request);
    const body = doc.createElement('div');
    body.id = `nk-perm-body-${Math.random().toString(36).slice(2, 10)}`;
    overlay.setAttribute('aria-describedby', body.id);
    body.setAttribute('data-part', 'summary');
    body.style.cssText = 'opacity:.8;margin-bottom:12px;overflow-wrap:anywhere;white-space:pre-wrap;max-height:40vh;overflow-y:auto;flex:0 1 auto;min-height:2.8em';
    body.textContent = request.summary;
    card.append(title, body);
    let settled = false;
    const previouslyFocused = doc.activeElement as HTMLElement | null;
    const timer = setTimeout(() => finish('deny'), options.timeoutMs ?? PERMISSION_DIALOG_TIMEOUT_MS);
    function finish(choice: PermissionChoice) {
      if (settled) return; settled = true; clearTimeout(timer); overlay.remove();
      // Focus goes back where it was, not to the top of the page.
      try { previouslyFocused?.focus?.(); } catch { /* element gone */ }
      resolve(choice);
    }
    overlay.addEventListener('keydown', (event) => {
      const e = event as KeyboardEvent;
      if (e.key === 'Escape') { finish('deny'); return; }
      if (e.key !== 'Tab') return;
      // aria-modal promises a trap: Tab cycles inside the sheet only.
      const focusable = [...card.querySelectorAll('button')].filter((b) => !(b as HTMLButtonElement).disabled);
      if (!focusable.length) return;
      const first = focusable[0], last = focusable[focusable.length - 1];
      if (e.shiftKey && doc.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && doc.activeElement === last) { e.preventDefault(); first.focus(); }
      else if (!card.contains(doc.activeElement)) { e.preventDefault(); first.focus(); }
    });
    for (const choice of request.choices) {
      const button = doc.createElement('button');
      button.type = 'button';
      button.textContent = labels[choice];
      button.setAttribute('data-choice', choice);
      button.style.cssText = `display:block;flex:none;width:100%;min-height:44px;margin-top:8px;padding:10px 12px;border-radius:10px;border:0;font:inherit;white-space:normal;overflow-wrap:anywhere;${choice === 'deny' ? `background:${colors.denyBg};color:${colors.denyText}` : `background:${colors.primaryBg};color:${colors.primaryText}`}`;
      button.addEventListener('click', () => finish(choice));
      card.append(button);
    }
    overlay.append(card);
    doc.body.append(overlay);
    (card.querySelector('button[data-choice="deny"]') as HTMLButtonElement | null)?.focus();
  });
}
