/*
 * Code Runner panel: a slide-up sheet with the live terminal and an interactive
 * HTML viewer. Used on the agent page (so the user can watch every command the
 * agent runs, and stop it) and full-screen on terminal.html.
 *
 * Generated HTML is shown in a sandboxed srcdoc iframe (scripts on, no
 * same-origin, no Capacitor), so a figure can be interactive without touching
 * the app.
 */
import { getRunner } from './runtime.js';
import { TerminalUI } from './terminal-ui.js';

const STYLE = `
.nkcr-sheet{position:fixed;left:0;right:0;bottom:0;height:min(78vh,720px);z-index:2147483000;display:flex;flex-direction:column;background:#0d1117;border-radius:14px 14px 0 0;box-shadow:0 -10px 40px rgba(0,0,0,.45);transform:translateY(105%);transition:transform .22s ease;padding-bottom:env(safe-area-inset-bottom)}
.nkcr-sheet.open{transform:none}
.nkcr-sheet.full{position:fixed;inset:0;height:auto;border-radius:0;transform:none;padding-top:env(safe-area-inset-top)}
.nkcr-tabs{display:flex;gap:4px;padding:6px 8px 0;background:#161b22;flex:none}
.nkcr-tab{background:transparent;border:0;color:#8b949e;font:600 13px system-ui,sans-serif;padding:8px 12px;border-radius:8px 8px 0 0;cursor:pointer}
.nkcr-tab.on{background:#0d1117;color:#e6edf3}
.nkcr-tab .dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:#ffd43b;margin-left:6px;vertical-align:middle;visibility:hidden}
.nkcr-tab.busy .dot{visibility:visible}
.nkcr-spacer{flex:1}
.nkcr-x{background:transparent;border:0;color:#c9d1d9;font-size:18px;padding:4px 10px;cursor:pointer}
.nkcr-body{flex:1;min-height:0;position:relative}
.nkcr-pane{position:absolute;inset:0;display:none;flex-direction:column}
.nkcr-pane.on{display:flex}
.nkcr-viewbar{display:flex;align-items:center;gap:6px;padding:6px 8px;background:#161b22;color:#c9d1d9;font:12px ui-monospace,monospace;border-bottom:1px solid #30363d}
.nkcr-viewbar .p{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.nkcr-viewbar button{background:#21262d;color:#c9d1d9;border:1px solid #30363d;border-radius:6px;padding:4px 8px;font:inherit}
.nkcr-frame{flex:1;border:0;width:100%;background:#fff}
.nkcr-empty{color:#8b949e;font:14px system-ui,sans-serif;padding:24px;text-align:center}
.nkcr-fab{position:fixed;right:14px;bottom:calc(84px + env(safe-area-inset-bottom));z-index:2147482999;width:46px;height:46px;border-radius:50%;border:0;background:#0d1117;color:#7ee787;font:700 15px ui-monospace,monospace;box-shadow:0 4px 16px rgba(0,0,0,.35);cursor:pointer;display:none}
.nkcr-fab.show{display:block}
.nkcr-fab.busy{color:#ffd43b;animation:nkcrpulse 1s infinite}
@keyframes nkcrpulse{50%{opacity:.6}}
`;

export class CodeRunnerPanel {
  constructor({ fullscreen = false, mount = document.body } = {}) {
    this.runner = getRunner();
    this.fullscreen = fullscreen;
    if (!document.getElementById('nkcr-style')) {
      const st = document.createElement('style');
      st.id = 'nkcr-style';
      st.textContent = STYLE;
      document.head.appendChild(st);
    }
    const sheet = document.createElement('section');
    sheet.className = `nkcr-sheet${fullscreen ? ' full' : ''}`;
    sheet.setAttribute('aria-label', 'Code Runner');
    sheet.innerHTML = `
      <div class="nkcr-tabs" role="tablist">
        <button class="nkcr-tab on" data-tab="term" role="tab">Terminal<span class="dot"></span></button>
        <button class="nkcr-tab" data-tab="view" role="tab">Viewer</button>
        <span class="nkcr-spacer"></span>
        ${fullscreen ? '' : '<button class="nkcr-x" aria-label="Hide terminal">⌄</button>'}
      </div>
      <div class="nkcr-body">
        <div class="nkcr-pane on" data-pane="term"></div>
        <div class="nkcr-pane" data-pane="view">
          <div class="nkcr-viewbar"><span class="p">No page open</span><button data-act="reload">Reload</button></div>
          <div class="nkcr-empty">HTML that you or the agent open (open file.html, show_html) appears here, fully interactive.</div>
          <iframe class="nkcr-frame" title="Code Runner viewer" sandbox="allow-scripts allow-pointer-lock allow-modals allow-downloads" style="display:none"></iframe>
        </div>
      </div>`;
    mount.appendChild(sheet);
    this.sheet = sheet;
    this.frame = sheet.querySelector('.nkcr-frame');
    this.viewPath = sheet.querySelector('.nkcr-viewbar .p');
    this.viewEmpty = sheet.querySelector('.nkcr-empty');
    this.currentView = null;
    this.terminal = new TerminalUI(sheet.querySelector('[data-pane="term"]'), this.runner, {
      title: 'Code Runner · JS + Python',
      onOpenHtml: (p) => this.showHtml(p),
    });
    sheet.querySelector('.nkcr-tabs').addEventListener('click', (e) => {
      const t = e.target.closest('[data-tab]');
      if (t) this.tab(t.dataset.tab);
    });
    const x = sheet.querySelector('.nkcr-x');
    if (x) x.onclick = () => this.close();
    sheet.querySelector('[data-act="reload"]').onclick = () => { if (this.currentView) this.showHtml(this.currentView); };

    if (!fullscreen) {
      const fab = document.createElement('button');
      fab.className = 'nkcr-fab';
      fab.type = 'button';
      fab.textContent = '>_';
      fab.setAttribute('aria-label', 'Open the Code Runner terminal');
      fab.onclick = () => this.toggle();
      mount.appendChild(fab);
      this.fab = fab;
    }
    this.runner.on('show_html', ({ path }) => this.showHtml(path));
    this.runner.on('jobs', (jobs) => this.markBusy(jobs.length > 0));
    this.runner.on('command', ({ source }) => { if (source === 'agent') { this.revealFab(); this.markBusy(true); } });
    this.runner.on('command-done', ({ source }) => { if (source === 'agent') this.markBusy(this.runner.listJobs().length > 0); });
  }

  revealFab() { if (this.fab) this.fab.classList.add('show'); }

  markBusy(busy) {
    this.sheet.querySelector('[data-tab="term"]').classList.toggle('busy', busy);
    if (this.fab) this.fab.classList.toggle('busy', busy);
  }

  open(tab = 'term') {
    this.revealFab();
    this.sheet.classList.add('open');
    this.tab(tab);
  }

  close() { this.sheet.classList.remove('open'); }
  toggle() { if (this.sheet.classList.contains('open')) this.close(); else this.open(); }
  isOpen() { return this.fullscreen || this.sheet.classList.contains('open'); }

  tab(name) {
    for (const t of this.sheet.querySelectorAll('[data-tab]')) t.classList.toggle('on', t.dataset.tab === name);
    for (const p of this.sheet.querySelectorAll('[data-pane]')) p.classList.toggle('on', p.dataset.pane === name);
    if (name === 'term') setTimeout(() => this.terminal.focus(), 50);
  }

  /** Opens an HTML file from the workspace in the sandboxed viewer. */
  showHtml(path) {
    let html;
    try { html = this.runner.readText(path); } catch (e) {
      this.terminal.write(`\x1b[31mviewer: ${e.message}\x1b[0m\n`);
      return false;
    }
    this.currentView = path;
    this.viewPath.textContent = path;
    this.viewEmpty.style.display = 'none';
    this.frame.style.display = 'block';
    // Inline sibling CSS/JS referenced by relative paths so multi-file pages work too.
    const dir = this.runner.resolve(path).replace(/\/[^/]*$/, '');
    html = html.replace(/<script([^>]*?)\ssrc="(?!https?:|data:|\/\/)([^"]+)"([^>]*)><\/script>/g, (m, a, src, b) => {
      try { return `<script${a}${b}>${this.runner.readText(`${dir}/${src}`).replace(/<\/script/gi, '<\\/script')}</script>`; } catch { return m; }
    }).replace(/<link([^>]*?)href="(?!https?:|data:|\/\/)([^"]+\.css)"([^>]*)>/g, (m, a, href) => {
      try { return `<style>${this.runner.readText(`${dir}/${href}`)}</style>`; } catch { return m; }
    });
    this.frame.srcdoc = html;
    this.open('view');
    return true;
  }
}

let panel = null;
export function getPanel(opts) {
  if (!panel) panel = new CodeRunnerPanel(opts);
  return panel;
}
