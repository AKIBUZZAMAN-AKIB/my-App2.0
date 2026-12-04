/*
 * Terminal widget for the Code Runner: a lightweight, touch-friendly terminal
 * (ANSI colours, \r progress lines, clear, history, Tab completion, Ctrl+C,
 * inline plot images, Node and Python REPLs). Everything the agent runs shows
 * here live, tagged "agent", so the user can watch and stop it.
 */
import { COMMAND_NAMES } from './runtime.js';

const SGR_COLORS = ['#3b3b3b', '#ff6b6b', '#51cf66', '#ffd43b', '#4dabf7', '#cc5de8', '#22b8cf', '#e9ecef'];
const SGR_BRIGHT = ['#868e96', '#ff8787', '#69db7c', '#ffe066', '#74c0fc', '#da77f2', '#3bc9db', '#ffffff'];
const MAX_LINES = 4000;

const STYLE = `
.nkt{display:flex;flex-direction:column;height:100%;min-height:0;background:#0d1117;color:#e6edf3;font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;}
.nkt-bar{display:flex;align-items:center;gap:6px;padding:6px 8px;background:#161b22;border-bottom:1px solid #30363d;flex:none}
.nkt-title{font-weight:600;font-size:12px;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:#c9d1d9}
.nkt-status{font-size:11px;color:#8b949e;white-space:nowrap}
.nkt-status.busy{color:#ffd43b}
.nkt-btn{background:#21262d;color:#c9d1d9;border:1px solid #30363d;border-radius:6px;padding:4px 8px;font:inherit;font-size:12px;cursor:pointer;min-height:28px}
.nkt-btn:active{background:#30363d}
.nkt-btn.danger{color:#ff7b72;border-color:#6e2a2a}
.nkt-out{flex:1;min-height:0;overflow:auto;padding:8px 10px;white-space:pre-wrap;word-break:break-word;-webkit-overflow-scrolling:touch}
.nkt-line{min-height:1.45em}
.nkt-cmd{color:#7ee787}
.nkt-agent{display:inline-block;background:#1f6feb;color:#fff;border-radius:4px;padding:0 5px;margin-right:6px;font-size:11px}
.nkt-img{display:block;max-width:100%;margin:6px 0;border-radius:6px;background:#fff}
.nkt-in{display:flex;align-items:center;gap:6px;padding:6px 10px;border-top:1px solid #30363d;background:#0d1117;flex:none}
.nkt-prompt{color:#7ee787;white-space:nowrap;max-width:45%;overflow:hidden;text-overflow:ellipsis}
.nkt-input{flex:1;min-width:0;background:transparent;border:0;outline:0;color:#e6edf3;font:inherit;font-size:16px;padding:4px 0}
.nkt-keys{display:flex;gap:6px;padding:6px 8px;overflow-x:auto;background:#161b22;border-top:1px solid #30363d;flex:none}
.nkt-keys .nkt-btn{flex:none}
.nkt-link{color:#58a6ff;text-decoration:underline;cursor:pointer}
`;

function escapeHtml(s) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

export class TerminalUI {
  /**
   * @param {HTMLElement} host
   * @param {import('./runtime.js').CodeRunner} runner
   */
  constructor(host, runner, { title = 'Terminal', onClose = null, onOpenHtml = null } = {}) {
    this.runner = runner;
    this.onOpenHtml = onOpenHtml;
    this.mode = 'shell'; // shell | node | python
    this.busy = false;
    this.current = null; // { abort, job }
    this.histIdx = -1;
    this.pyMore = false;
    this.nodeRepl = null;
    this.style = { fg: null, bold: false, dim: false };
    if (!document.getElementById('nkt-style')) {
      const st = document.createElement('style');
      st.id = 'nkt-style';
      st.textContent = STYLE;
      document.head.appendChild(st);
    }
    host.innerHTML = '';
    const root = document.createElement('div');
    root.className = 'nkt';
    root.innerHTML = `
      <div class="nkt-bar">
        <div class="nkt-title"></div>
        <span class="nkt-status">ready</span>
        <button class="nkt-btn danger" data-act="stop" title="Stop the running program">Stop</button>
        <button class="nkt-btn" data-act="clear">Clear</button>
        ${onClose ? '<button class="nkt-btn" data-act="close" aria-label="Close terminal">✕</button>' : ''}
      </div>
      <div class="nkt-out" role="log" aria-live="polite"></div>
      <div class="nkt-in"><span class="nkt-prompt"></span><input class="nkt-input" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false" enterkeyhint="send" aria-label="Command"></div>
      <div class="nkt-keys">
        <button class="nkt-btn" data-key="tab">Tab</button>
        <button class="nkt-btn" data-key="up">↑</button>
        <button class="nkt-btn" data-key="down">↓</button>
        <button class="nkt-btn" data-key="ctrlc">Ctrl+C</button>
        <button class="nkt-btn" data-key="ins" data-text="/">/</button>
        <button class="nkt-btn" data-key="ins" data-text="-">-</button>
        <button class="nkt-btn" data-key="ins" data-text="|">|</button>
        <button class="nkt-btn" data-key="ins" data-text="&quot;">"</button>
        <button class="nkt-btn" data-key="ins" data-text="~">~</button>
        <button class="nkt-btn" data-cmd="ls -la">ls</button>
        <button class="nkt-btn" data-cmd="help">help</button>
      </div>`;
    host.appendChild(root);
    this.root = root;
    this.out = root.querySelector('.nkt-out');
    this.input = root.querySelector('.nkt-input');
    this.promptEl = root.querySelector('.nkt-prompt');
    this.statusEl = root.querySelector('.nkt-status');
    root.querySelector('.nkt-title').textContent = title;
    this.lineEl = null;
    this.newLine();

    root.querySelector('[data-act="clear"]').onclick = () => this.clear();
    root.querySelector('[data-act="stop"]').onclick = () => this.interrupt();
    if (onClose) root.querySelector('[data-act="close"]').onclick = onClose;
    root.querySelector('.nkt-keys').addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.cmd) { this.input.value = b.dataset.cmd; this.submit(); return; }
      const key = b.dataset.key;
      if (key === 'tab') this.complete();
      else if (key === 'up') this.historyMove(-1);
      else if (key === 'down') this.historyMove(1);
      else if (key === 'ctrlc') this.interrupt();
      else if (key === 'ins') {
        const s = this.input.selectionStart ?? this.input.value.length;
        this.input.value = this.input.value.slice(0, s) + b.dataset.text + this.input.value.slice(this.input.selectionEnd ?? s);
        this.input.setSelectionRange(s + 1, s + 1);
      }
      this.input.focus();
    });
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); this.submit(); }
      else if (e.key === 'Tab') { e.preventDefault(); this.complete(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); this.historyMove(-1); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); this.historyMove(1); }
      else if (e.key === 'c' && e.ctrlKey) { e.preventDefault(); this.interrupt(); }
      else if (e.key === 'l' && e.ctrlKey) { e.preventDefault(); this.clear(); }
      else if (e.key === 'd' && e.ctrlKey && this.mode !== 'shell') { e.preventDefault(); this.leaveRepl(); }
    });
    this.out.addEventListener('click', (e) => {
      const a = e.target.closest('[data-open]');
      if (a && this.onOpenHtml) this.onOpenHtml(a.dataset.open);
    });

    // Agent activity streams in live.
    this.unsub = [
      runner.on('command', ({ line, source }) => {
        if (source !== 'agent') return;
        this.ensureFreshLine();
        this.lineEl.innerHTML = `<span class="nkt-agent">agent</span><span class="nkt-cmd">${escapeHtml(this.shortCwd())}$ ${escapeHtml(line)}</span>`;
        this.newLine();
        this.setBusy(true, 'agent running…');
      }),
      runner.on('output', ({ stream, data, source }) => { if (source === 'agent') this.write(data, stream); }),
      runner.on('command-done', ({ source, code }) => {
        if (source !== 'agent') return;
        if (code !== 0) this.write(`\x1b[2m[exit ${code}]\x1b[0m\n`);
        this.setBusy(false);
      }),
      runner.on('image', (img) => this.image(img)),
      runner.on('cwd', () => this.renderPrompt()),
    ];
    this.renderPrompt();
    runner.ready.then(() => {
      this.write(`\x1b[1mCode Runner\x1b[0m — Node-style JS + Python (Pyodide) on your phone. Type \x1b[36mhelp\x1b[0m.\n`);
      this.renderPrompt();
    });
  }

  destroy() { for (const u of this.unsub) u(); }

  shortCwd() {
    const c = this.runner.cwd;
    return c === '/home/user' ? '~' : c.startsWith('/home/user/') ? `~${c.slice(10)}` : c;
  }

  renderPrompt() {
    if (this.mode === 'node') this.promptEl.textContent = '>';
    else if (this.mode === 'python') this.promptEl.textContent = this.pyMore ? '...' : '>>>';
    else this.promptEl.textContent = `${this.shortCwd()} $`;
  }

  setBusy(busy, label) {
    this.busy = busy;
    this.statusEl.textContent = busy ? (label || 'running…') : (this.mode === 'shell' ? 'ready' : `${this.mode} REPL`);
    this.statusEl.classList.toggle('busy', busy);
  }

  focus() { this.input.focus(); }

  /* ---------- output ---------- */
  newLine() {
    this.lineEl = document.createElement('div');
    this.lineEl.className = 'nkt-line';
    this.out.appendChild(this.lineEl);
    while (this.out.childElementCount > MAX_LINES) this.out.firstElementChild.remove();
  }

  ensureFreshLine() {
    if (this.lineEl && this.lineEl.textContent.length) this.newLine();
  }

  clear() {
    this.out.innerHTML = '';
    this.newLine();
  }

  spanStyle(stream) {
    const s = this.style;
    const css = [];
    if (s.fg) css.push(`color:${s.fg}`);
    else if (stream === 'stderr') css.push('color:#ffa198');
    if (s.bold) css.push('font-weight:700');
    if (s.dim) css.push('opacity:.65');
    return css.join(';');
  }

  appendText(text, stream) {
    if (!text) return;
    const span = document.createElement('span');
    const css = this.spanStyle(stream);
    if (css) span.style.cssText = css;
    span.textContent = text;
    this.lineEl.appendChild(span);
  }

  write(data, stream = 'stdout') {
    const atBottom = this.out.scrollHeight - this.out.scrollTop - this.out.clientHeight < 40;
    const re = /\x1b\[([0-9;?]*)([A-Za-z])|\r\n|\r|\n/g;
    let last = 0;
    let m;
    const text = String(data);
    while ((m = re.exec(text))) {
      this.appendText(text.slice(last, m.index), stream);
      last = re.lastIndex;
      const tok = m[0];
      if (tok === '\n' || tok === '\r\n') this.newLine();
      else if (tok === '\r') { this.lineEl.textContent = ''; }
      else if (m[2] === 'm') this.sgr(m[1]);
      else if (m[2] === 'J' && (m[1] === '2' || m[1] === '3')) this.clear();
      else if (m[2] === 'K') { this.lineEl.textContent = ''; }
    }
    this.appendText(text.slice(last), stream);
    this.linkify();
    if (atBottom) this.out.scrollTop = this.out.scrollHeight;
  }

  linkify() {
    // Make written .html paths clickable to open in the viewer.
    const line = this.lineEl.previousElementSibling;
    if (!line || line.dataset.linked) return;
    line.dataset.linked = '1';
    const txt = line.textContent;
    const m = /(\/home\/user\/[^\s'"]+\.html?)\b/.exec(txt);
    if (m && this.onOpenHtml) {
      const a = document.createElement('span');
      a.className = 'nkt-link';
      a.dataset.open = m[1];
      a.textContent = ' [open]';
      line.appendChild(a);
    }
  }

  sgr(params) {
    const codes = params === '' ? [0] : params.split(';').map(Number);
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i];
      if (c === 0) this.style = { fg: null, bold: false, dim: false };
      else if (c === 1) this.style.bold = true;
      else if (c === 2) this.style.dim = true;
      else if (c === 22) { this.style.bold = false; this.style.dim = false; }
      else if (c >= 30 && c <= 37) this.style.fg = SGR_COLORS[c - 30];
      else if (c >= 90 && c <= 97) this.style.fg = SGR_BRIGHT[c - 90];
      else if (c === 39) this.style.fg = null;
      else if (c === 38 && codes[i + 1] === 5) { this.style.fg = xterm256(codes[i + 2]); i += 2; }
      else if (c === 38 && codes[i + 1] === 2) { this.style.fg = `rgb(${codes[i + 2]},${codes[i + 3]},${codes[i + 4]})`; i += 4; }
    }
  }

  image({ dataUrl, path }) {
    this.ensureFreshLine();
    const img = document.createElement('img');
    img.className = 'nkt-img';
    img.alt = path || 'plot';
    img.src = dataUrl;
    this.lineEl.appendChild(img);
    this.newLine();
    this.write(`\x1b[2m${path || ''}\x1b[0m\n`);
    this.out.scrollTop = this.out.scrollHeight;
  }

  /* ---------- input ---------- */
  historyMove(dir) {
    const h = this.runner.history;
    if (!h.length) return;
    if (this.histIdx === -1) this.histIdx = h.length;
    this.histIdx = Math.max(0, Math.min(h.length, this.histIdx + dir));
    this.input.value = h[this.histIdx] || '';
  }

  complete() {
    const value = this.input.value;
    const parts = value.split(/\s+/);
    const word = parts[parts.length - 1] || '';
    let candidates;
    let prefix = '';
    if (parts.length === 1 && this.mode === 'shell' && !word.includes('/')) {
      candidates = COMMAND_NAMES.filter((c) => c.startsWith(word));
    } else {
      const slash = word.lastIndexOf('/');
      prefix = slash >= 0 ? word.slice(0, slash + 1) : '';
      const dir = this.runner.resolve(prefix || '.');
      const base = word.slice(slash + 1);
      candidates = this.runner.mem.list(dir).filter((n) => n.startsWith(base)).map((n) => (this.runner.mem.isDir(`${dir === '/' ? '' : dir}/${n}`) ? `${n}/` : n));
    }
    if (!candidates.length) return;
    if (candidates.length === 1) {
      parts[parts.length - 1] = prefix + candidates[0];
      this.input.value = parts.join(' ') + (candidates[0].endsWith('/') ? '' : ' ');
      return;
    }
    let common = candidates[0];
    for (const c of candidates) while (!c.startsWith(common)) common = common.slice(0, -1);
    parts[parts.length - 1] = prefix + common;
    this.input.value = parts.join(' ');
    this.write(`${candidates.join('  ')}\n`);
  }

  interrupt() {
    if (this.current) {
      this.current.abort.abort();
      this.write('^C\n');
    } else if (this.mode === 'python' && this.pyMore) {
      this.pyMore = false;
      this.runner.python({ type: 'repl', line: '' }, { io: this.io() }).catch(() => {});
      this.write('KeyboardInterrupt\n');
      this.renderPrompt();
    } else {
      const killed = this.runner.listJobs().length;
      if (killed) { this.runner.killAll('stopped by user'); this.write('^C (stopped running jobs)\n'); }
      else this.input.value = '';
    }
  }

  io() {
    return {
      source: 'user',
      stdout: (d) => this.write(d, 'stdout'),
      stderr: (d) => this.write(d, 'stderr'),
      image: () => {},
    };
  }

  leaveRepl() {
    if (this.nodeRepl) { this.nodeRepl.kill(); this.nodeRepl = null; }
    this.mode = 'shell';
    this.pyMore = false;
    this.renderPrompt();
    this.setBusy(false);
  }

  async submit() {
    const line = this.input.value;
    this.input.value = '';
    this.histIdx = -1;
    if (this.current && this.current.job) {
      // A program is running: the line goes to its stdin.
      this.write(`${line}\n`);
      this.current.job.stdin(`${line}\n`);
      return;
    }
    if (this.busy && this.mode === 'shell') { this.write('\x1b[33m(busy — press Stop or Ctrl+C first)\x1b[0m\n'); return; }
    if (this.mode === 'node') return this.submitNode(line);
    if (this.mode === 'python') return this.submitPython(line);

    this.ensureFreshLine();
    this.lineEl.innerHTML = `<span class="nkt-cmd">${escapeHtml(this.shortCwd())}$ </span>${escapeHtml(line)}`;
    this.newLine();
    if (!line.trim()) return;
    if (line.trim() === 'exit') return;
    const abort = new AbortController();
    this.current = { abort, job: null };
    this.setBusy(true);
    try {
      const words = line.trim().split(/\s+/);
      if ((words[0] === 'node' && words.length === 1) || ((words[0] === 'python' || words[0] === 'python3') && words.length === 1)) {
        this.runner.history.push(line.trim());
        await this.enterRepl(words[0] === 'node' ? 'node' : 'python');
        return;
      }
      const result = await this.runner.exec(line, this.io(), {
        signal: abort.signal,
        timeoutMs: 0,
        interactive: true,
        onJob: (job) => { if (this.current) this.current.job = job; },
      });
      if (result.code !== 0 && result.code !== 130) this.write(`\x1b[2m[exit ${result.code}]\x1b[0m\n`);
    } finally {
      this.current = null;
      this.setBusy(false);
      this.renderPrompt();
    }
  }

  async enterRepl(kind) {
    if (kind === 'node') {
      const { job, done } = this.runner.runNode({ repl: true, io: this.io(), timeoutMs: 0, label: 'node (REPL)' });
      this.nodeRepl = job;
      done.then(() => { if (this.nodeRepl === job) this.leaveRepl(); });
      this.write('Welcome to Node.js-style REPL (WebView engine). Ctrl+D or .exit to leave.\n');
    } else {
      this.write('\x1b[2mStarting Python (first start downloads ~10 MB, then it is cached)...\x1b[0m\n');
      const r = await this.runner.python({ type: 'exec', code: 'import sys; print("Python", sys.version.split()[0], "(Pyodide). Ctrl+D or exit() to leave.")' }, { io: this.io(), timeoutMs: 0, label: 'python (REPL)' });
      if (r.code !== 0) return;
    }
    this.mode = kind;
    this.renderPrompt();
    this.setBusy(false);
  }

  async submitNode(line) {
    this.write(`\x1b[32m>\x1b[0m ${line}\n`);
    if (line.trim() === '.exit') { this.leaveRepl(); return; }
    if (!line.trim()) return;
    this.runner.history.push(line);
    this.setBusy(true);
    const abort = new AbortController();
    this.current = { abort, job: null };
    abort.signal.addEventListener('abort', () => this.leaveRepl());
    try {
      const r = await this.nodeRepl.eval(line);
      if (r && r.value !== undefined) this.write(`\x1b[33m${r.value}\x1b[0m\n`);
    } finally {
      this.current = null;
      this.setBusy(false);
    }
  }

  async submitPython(line) {
    this.write(`\x1b[32m${this.pyMore ? '...' : '>>>'}\x1b[0m ${line}\n`);
    if (!this.pyMore && (line.trim() === 'exit()' || line.trim() === 'quit()' || line.trim() === 'exit')) { this.leaveRepl(); return; }
    if (line.trim()) this.runner.history.push(line);
    this.setBusy(true);
    const abort = new AbortController();
    this.current = { abort, job: null };
    try {
      const r = await this.runner.python({ type: 'repl', line, cwd: this.runner.cwd }, { io: this.io(), timeoutMs: 0, signal: abort.signal, label: 'python (REPL)' });
      this.pyMore = r.value === 'more';
      if (r.code === 130 || r.code === 137) this.leaveRepl();
    } finally {
      this.current = null;
      this.setBusy(false);
      this.renderPrompt();
    }
  }
}

function xterm256(n) {
  if (n < 8) return SGR_COLORS[n];
  if (n < 16) return SGR_BRIGHT[n - 8];
  if (n >= 232) { const v = 8 + (n - 232) * 10; return `rgb(${v},${v},${v})`; }
  const i = n - 16;
  const conv = (x) => (x ? x * 40 + 55 : 0);
  return `rgb(${conv(Math.floor(i / 36))},${conv(Math.floor(i / 6) % 6)},${conv(i % 6)})`;
}
