/**
 * The host's voice pack sheet: shown when a mini-app starts voice in a
 * language whose pack is not downloaded yet, or when a mini-app asks the
 * user to choose a voice (NativeKit.voice.choosePack). It is host UI, never
 * mini-app UI: the mini-app cannot download silently, fake a selection, or
 * see anything beyond the resulting status. The same selection is shown in
 * Settings > Voice (settings voicePackId is the one source of truth).
 *
 * Minimal surface: language name, size, Download / Use this / Selected,
 * one short status line, "Use system voice" and Cancel. Everything
 * explanatory (including the honest not-offline-yet boundary and the
 * attribution) lives behind the (i) toggle, collapsed by default.
 */
import { VOICE_ATTRIBUTION, type VoiceStatus, type VoiceStatusPack } from './voice-packs';

export type VoiceSheetChoice =
  | { action: 'pack'; packId: string }
  | { action: 'system' }
  | { action: 'cancelled' };

export interface VoiceSheetOptions {
  /** Current status; the sheet renders from it and re-renders on change. */
  status: VoiceStatus;
  /** Pack for the language that triggered the sheet, pinned first. */
  requestedPackId?: string | null;
  /** App asking, for the title line ("<app> wants to use voice"). */
  appName?: string;
  /** Download + verify a pack; resolves when installed. Progress 0..1. */
  downloadPack: (packId: string, onProgress: (fraction: number) => void) => Promise<void>;
  /** Persist the selection (null = no pack, phone recognizer). */
  selectPack: (packId: string | null) => void;
  doc?: Document;
  /** Idle auto-cancel; paused while a download runs. */
  timeoutMs?: number;
}

/** Row order: requested pack, selected, downloaded, then the rest. */
export function voiceSheetRows(status: VoiceStatus, requestedPackId?: string | null): VoiceStatusPack[] {
  const rank = (p: VoiceStatusPack) =>
    p.id === requestedPackId ? 0 : p.selected ? 1 : p.installed ? 2 : 3;
  return [...status.packs].sort((a, b) => rank(a) - rank(b));
}

export function voiceSheetMatches(pack: VoiceStatusPack, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return pack.label.toLowerCase().includes(q)
    || pack.id.includes(q)
    || pack.languages.some((l) => l.toLowerCase().startsWith(q));
}

/** The one short status line, honest about the engine that will run. */
export function voiceStatusLine(status: VoiceStatus): string {
  const selected = status.packs.find((p) => p.selected);
  if (!selected) return 'Using: phone recognizer';
  return status.offlineAvailable
    ? `Using: ${selected.label} · offline on this phone`
    : `Using: ${selected.label} · phone recognizer`;
}

const MB = (bytes: number) => `${(bytes / 1048576).toFixed(1)} MB`;

export function showVoicePackSheet(options: VoiceSheetOptions): Promise<VoiceSheetChoice> {
  const doc = options.doc ?? document;
  const view = doc.defaultView;
  const root = doc.documentElement;
  const dark = root.classList.contains('dark') || root.dataset?.theme === 'dark'
    || (root.dataset?.theme !== 'light' && !!view?.matchMedia?.('(prefers-color-scheme: dark)').matches);
  const c = dark
    ? { sheet: '#1c1c1e', text: '#f2f2f7', muted: '#a1a1aa', line: '#3a3a3c', primaryBg: '#f2f2f7', primaryText: '#111', btnBg: '#3a3a3c', btnText: '#f2f2f7', inputBg: '#2c2c2e' }
    : { sheet: '#fff', text: '#111', muted: '#666', line: '#e4e4e7', primaryBg: '#111', primaryText: '#fff', btnBg: '#eee', btnText: '#111', inputBg: '#f4f4f5' };
  const status = options.status;
  const installed = new Set(status.packs.filter((p) => p.installed).map((p) => p.id));
  let selectedId = status.selectedPackId;
  let downloading: string | null = null;
  let infoOpen = false;
  let query = '';

  return new Promise((resolve) => {
    const overlay = doc.createElement('div');
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('data-nativekit-voice-sheet', '');
    overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.5);display:flex;align-items:flex-end;justify-content:center;font:15px/1.4 system-ui,sans-serif;-webkit-text-size-adjust:100%';
    const card = doc.createElement('div');
    card.style.cssText = `background:${c.sheet};color:${c.text};border-radius:16px 16px 0 0;padding:16px 16px calc(16px + env(safe-area-inset-bottom, 0px));max-width:520px;width:100%;max-height:calc(100% - 12px);box-sizing:border-box;display:flex;flex-direction:column;overscroll-behavior:contain`;
    overlay.append(card);

    const header = doc.createElement('div');
    header.style.cssText = 'display:flex;align-items:flex-start;gap:8px;flex:none';
    const titleBox = doc.createElement('div');
    titleBox.style.cssText = 'flex:1;min-width:0';
    const title = doc.createElement('div');
    title.id = `nk-voice-title-${Math.random().toString(36).slice(2, 10)}`;
    overlay.setAttribute('aria-labelledby', title.id);
    title.style.cssText = 'font-weight:600;font-size:16px;overflow-wrap:anywhere';
    title.textContent = options.appName ? `${options.appName} — voice language` : 'Voice language';
    const statusLine = doc.createElement('div');
    statusLine.setAttribute('data-voice-status-line', '');
    statusLine.style.cssText = `color:${c.muted};font-size:13px;margin-top:2px;overflow-wrap:anywhere`;
    titleBox.append(title, statusLine);
    const infoBtn = doc.createElement('button');
    infoBtn.type = 'button';
    infoBtn.textContent = 'i';
    infoBtn.setAttribute('aria-label', 'About voice packs');
    infoBtn.setAttribute('aria-expanded', 'false');
    infoBtn.setAttribute('data-voice-info', '');
    infoBtn.style.cssText = `flex:none;width:36px;height:36px;border-radius:50%;border:1px solid ${c.line};background:transparent;color:${c.muted};font:italic 600 15px Georgia,serif;cursor:pointer`;
    header.append(titleBox, infoBtn);

    const info = doc.createElement('div');
    info.setAttribute('data-voice-info-body', '');
    info.style.cssText = `display:none;color:${c.muted};font-size:13px;margin-top:10px;flex:none`;
    info.textContent = status.offlineAvailable
      ? `The selected pack transcribes on this phone; audio does not leave the device. ${VOICE_ATTRIBUTION}`
      : `A downloaded pack is stored on this phone and verified. The on-device engine is not in this build yet, so voice still uses your phone's recognizer, which may send audio to its provider. ${VOICE_ATTRIBUTION}`;
    infoBtn.addEventListener('click', () => {
      infoOpen = !infoOpen;
      info.style.display = infoOpen ? 'block' : 'none';
      infoBtn.setAttribute('aria-expanded', String(infoOpen));
    });

    const search = doc.createElement('input');
    search.type = 'search';
    search.placeholder = 'Search languages';
    search.setAttribute('aria-label', 'Search languages');
    search.setAttribute('data-voice-search', '');
    search.style.cssText = `flex:none;width:100%;box-sizing:border-box;margin-top:12px;padding:10px 12px;border-radius:10px;border:1px solid ${c.line};background:${c.inputBg};color:${c.text};font:inherit`;
    search.addEventListener('input', () => { query = search.value; renderRows(); });

    const list = doc.createElement('div');
    list.setAttribute('data-voice-pack-list', '');
    list.style.cssText = 'overflow-y:auto;overscroll-behavior:contain;margin-top:8px;min-height:0';

    const footer = doc.createElement('div');
    footer.style.cssText = 'flex:none;display:flex;gap:8px;margin-top:12px';
    const systemBtn = doc.createElement('button');
    systemBtn.type = 'button';
    systemBtn.textContent = 'Use system voice';
    systemBtn.setAttribute('data-voice-system', '');
    systemBtn.style.cssText = `flex:1;min-height:44px;padding:10px 12px;border-radius:10px;border:0;font:inherit;background:${c.btnBg};color:${c.btnText};cursor:pointer`;
    systemBtn.addEventListener('click', () => finish({ action: 'system' }));
    const cancelBtn = doc.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.setAttribute('data-voice-cancel', '');
    cancelBtn.style.cssText = `flex:1;min-height:44px;padding:10px 12px;border-radius:10px;border:0;font:inherit;background:transparent;color:${c.muted};cursor:pointer`;
    cancelBtn.addEventListener('click', () => finish({ action: 'cancelled' }));
    footer.append(systemBtn, cancelBtn);

    card.append(header, info, search, list, footer);

    let settled = false;
    const previouslyFocused = doc.activeElement as HTMLElement | null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const armTimer = () => {
      clearTimeout(timer);
      if (!downloading) timer = setTimeout(() => finish({ action: 'cancelled' }), options.timeoutMs ?? 110_000);
    };
    function finish(choice: VoiceSheetChoice) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      overlay.remove();
      try { previouslyFocused?.focus?.(); } catch { /* element gone */ }
      resolve(choice);
    }
    overlay.addEventListener('pointerdown', (event) => {
      if (event.target === overlay) finish({ action: 'cancelled' });
    });
    overlay.addEventListener('keydown', (event) => {
      const e = event as KeyboardEvent;
      if (e.key === 'Escape') { finish({ action: 'cancelled' }); return; }
      if (e.key !== 'Tab') return;
      const focusable = [...card.querySelectorAll('button,input')]
        .filter((b) => !(b as HTMLButtonElement).disabled) as HTMLElement[];
      if (!focusable.length) return;
      const first = focusable[0], last = focusable[focusable.length - 1];
      if (e.shiftKey && doc.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && doc.activeElement === last) { e.preventDefault(); first.focus(); }
      else if (!card.contains(doc.activeElement)) { e.preventDefault(); first.focus(); }
    });

    const currentStatus = (): VoiceStatus => ({
      ...status,
      selectedPackId: selectedId,
      packs: status.packs.map((p) => ({ ...p, installed: installed.has(p.id), selected: p.id === selectedId })),
    });

    function renderRows() {
      statusLine.textContent = voiceStatusLine(currentStatus());
      const rows = voiceSheetRows(currentStatus(), options.requestedPackId)
        .filter((p) => voiceSheetMatches(p, query));
      list.replaceChildren(...rows.map((pack) => {
        const row = doc.createElement('div');
        row.setAttribute('data-voice-pack', pack.id);
        row.style.cssText = `display:flex;align-items:center;gap:8px;padding:10px 0;border-bottom:1px solid ${c.line}`;
        const text = doc.createElement('div');
        text.style.cssText = 'flex:1;min-width:0';
        const name = doc.createElement('div');
        name.style.cssText = 'overflow-wrap:anywhere';
        name.textContent = pack.label;
        const sub = doc.createElement('div');
        sub.setAttribute('data-voice-pack-sub', '');
        sub.style.cssText = `color:${c.muted};font-size:13px`;
        sub.textContent = MB(pack.sizeBytes);
        text.append(name, sub);
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.style.cssText = 'flex:none;min-height:40px;padding:8px 14px;border-radius:10px;border:0;font:inherit;cursor:pointer';
        if (pack.selected) {
          btn.textContent = '✓ Selected';
          btn.disabled = true;
          btn.style.background = c.primaryBg;
          btn.style.color = c.primaryText;
          btn.style.cursor = 'default';
        } else if (pack.installed) {
          btn.textContent = 'Use this';
          btn.style.background = c.btnBg;
          btn.style.color = c.btnText;
          btn.addEventListener('click', () => {
            selectedId = pack.id;
            options.selectPack(pack.id);
            finish({ action: 'pack', packId: pack.id });
          });
        } else if (downloading === pack.id) {
          btn.textContent = 'Downloading…';
          btn.disabled = true;
          btn.style.background = c.btnBg;
          btn.style.color = c.btnText;
        } else {
          btn.textContent = 'Download';
          btn.style.background = c.btnBg;
          btn.style.color = c.btnText;
          btn.disabled = !!downloading;
          btn.addEventListener('click', () => { void startDownload(pack, btn, sub); });
        }
        row.append(text, btn);
        return row;
      }));
      // Re-rendering rows can drop focus to <body> (e.g. the Download
      // button was replaced); pull it back so Escape/Tab keep working.
      if (!settled && overlay.isConnected && !card.contains(doc.activeElement)) cancelBtn.focus();
      if (!rows.length) {
        const empty = doc.createElement('div');
        empty.style.cssText = `color:${c.muted};padding:16px 0;text-align:center`;
        empty.textContent = 'No language matches.';
        list.append(empty);
      }
    }

    async function startDownload(pack: VoiceStatusPack, btn: HTMLButtonElement, sub: HTMLElement) {
      downloading = pack.id;
      armTimer();
      renderRows();
      try {
        await options.downloadPack(pack.id, (fraction) => {
          if (settled) return;
          const live = list.querySelector(`[data-voice-pack="${pack.id}"] button`) as HTMLButtonElement | null;
          if (live) live.textContent = `Downloading… ${Math.round(fraction * 100)}%`;
        });
        installed.add(pack.id);
        downloading = null;
        // Cancelled while downloading: the pack stays downloaded but the
        // selection does not change behind the user's back.
        if (settled) return;
        selectedId = pack.id;
        options.selectPack(pack.id);
        finish({ action: 'pack', packId: pack.id });
      } catch (error) {
        downloading = null;
        if (settled) return;
        renderRows();
        const liveSub = list.querySelector(`[data-voice-pack="${pack.id}"] [data-voice-pack-sub]`);
        if (liveSub) liveSub.textContent = 'Download did not finish. Tap Download to resume.';
        armTimer();
      }
    }

    renderRows();
    doc.body.append(overlay);
    armTimer();
    // Safe default focus; focusing search would pop the phone keyboard
    // over the sheet before the user has seen the choices.
    cancelBtn.focus();
  });
}
