/* ==========================================================================
   Create agent: the one place in the UI where the user starts a new sub-agent.
   Every "New agent" entry point opens this panel: the Agents list (toolbar and
   empty state), the Explorer (toolbar and main-agent inspector) and "Fork into
   sub-agent" on a chat message (it opens here with Context = Fork set).
   The old creation surfaces (the Presets tab's Run dialog, the batch dialog and
   the fork dialog) are gone; saved presets are offered here under "Start from".

   It sends one engine call, the same one the agent's own spawn tool uses:
   NativeKit.agent.subagents({ action: 'spawn', ...spec }), always with
   `parentSessionKey`, so the agent is filed under the open chat and shows up
   everywhere (Agents list, Explorer, Diagram, Swarm, chat, workflows by name).
   Limits are validated against the engine's *spawn* limits (subagents.rs
   spawn_record_only / advanced.rs / lifetime.rs), not the wider `configure'
   limits: what the user sees is what the engine keeps. `temperature` and
   `maxChildDepth` are not spawn fields; they go in a `configure` call after.
   ========================================================================== */
const CreateAgent = (() => {
  const extraIcons = {
    bot: '<path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/>',
    play: '<polygon points="6 3 20 12 6 21 6 3"/>',
    'git-branch-plus': '<path d="M6 3v12"/><path d="M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"/><path d="M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"/><path d="M15 6a9 9 0 0 0-9 9"/><path d="M18 15v6"/><path d="M21 18h-6"/>',
    'triangle-alert': '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  };
  for (const [k, v] of Object.entries(extraIcons)) if (typeof ICONS !== 'undefined' && !ICONS[k]) ICONS[k] = v;

  // Engine spawn limits (keep in step with subagents.rs SpawnSpec handling).
  const LIM = {
    task: 8000, name: 40, title: 120, description: 1000, role: 200, systemPrompt: 8000,
    maxSteps: [1, 200], timeoutSeconds: [1, 3600], priority: [-10, 10], contextMessages: [1, 100],
    ttlSecs: [300, 2592000], temperature: [0, 2], maxChildDepth: [0, 3], after: 12,
    tokenMin: 1000, tokenMax: 5000000,
  };
  const MEMORY = [['', 'Default (from Limits)'], ['private', 'Private: its own memory only'], ['read_parent', 'Can read the main memory'], ['shared', 'Shares the main memory']];
  const LIFETIME = [['reusable', 'Reusable: kept until you delete it'], ['temp', 'One-off: deleted once it reports'], ['standby', 'Standby: deleted after it sits idle']];

  /** The engine's sanitize_name (subagents.rs): ASCII letters and digits, lower case, - for space _ . -, at most 40. */
  function engineName(raw) {
    let out = '';
    for (const c of String(raw || '').trim()) {
      if (/^[A-Za-z0-9]$/.test(c)) out += c.toLowerCase();
      else if ((c === '-' || c === '_' || c === ' ' || c === '.') && !out.endsWith('-')) out += '-';
      if (out.length >= 40) break;
    }
    return out.replace(/^-+|-+$/g, '');
  }
  const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
  const S = () => (typeof Subagents !== 'undefined' ? Subagents : null);

  let openRef = null;

  /**
   * Open the Create agent panel.
   * opts.ctx: Subagents.outsideCtx()-like context ({ call, upsert, notify, can, settings, chat, records, appRef, openAgent }).
   * opts.fork: { sessionKey, userTurns, label } to start with Context = Fork from a chat message.
   * opts.onCreated(record): what to do after it starts (default: open the agent).
   * opts.prefill: field values to start with ({ task, name, ... }).
   */
  function open(opts = {}) {
    const sub = S();
    const ctx = opts.ctx || sub?.outsideCtx?.();
    if (!ctx || !sub?.available?.()) { toast('Sub-agents need the newer app engine.', { type: 'error' }); return null; }
    if (openRef?.panel?.isConnected) { openRef.panel.querySelector('[data-slot="create-task"]')?.focus(); return openRef; }
    const settings = ctx.settings?.() || sub.settings || {};
    const appRef = ctx.appRef?.() || (typeof window !== 'undefined' ? window.__app : null);
    const chat = String(ctx.chat || appRef?.chat?.mainId || '');
    const fork = opts.fork && opts.fork.sessionKey ? opts.fork : null;
    const chatAgents = () => (ctx.records?.() || []).filter((r) => r && r.id);
    const pre = opts.prefill || {};
    const fields = []; // { key, el, setError, check() } in screen order
    let dialog = null;

    /* ---------- small builders ---------- */
    const fid = (k) => `ca-${k}-${uid(5)}`;
    function field(key, label, control, { hint = '', info = '', required = false, counter = 0 } = {}) {
      const id = control.id || (control.id = fid(key));
      const err = h('p', { class: 'ca-error', id: `${id}-err`, role: 'alert', hidden: true, 'data-slot': `create-${key}-error` });
      const hintEl = hint ? h('p', { class: 'field-hint ca-hint', id: `${id}-hint` }, hint) : null;
      const count = counter ? h('span', { class: 'ca-count', 'aria-hidden': 'true' }) : null;
      const syncCount = () => { if (count) { const n = control.value.length; count.textContent = `${n.toLocaleString()} / ${counter.toLocaleString()}`; count.dataset.near = String(n > counter * 0.9); } };
      control.setAttribute('aria-describedby', [hintEl ? hintEl.id : '', err.id].filter(Boolean).join(' '));
      if (required) control.setAttribute('aria-required', 'true');
      const lab = h('label', { class: 'field-label', for: id }, label, required ? h('span', { class: 'ca-req', 'aria-hidden': 'true' }, ' *') : h('span', { class: 'ca-opt' }, ' (optional)'));
      const head = h('div', { class: 'ca-label-row' }, lab, info ? AgentUiKit.infoTip(info, typeof label === 'string' ? label : key) : null, h('span', { class: 'sa-spacer' }), count);
      const el = h('div', { class: 'field ca-field', 'data-field': key }, head, control, hintEl, err);
      const setError = (msg) => { err.textContent = msg || ''; err.hidden = !msg; control.setAttribute('aria-invalid', String(!!msg)); el.dataset.invalid = String(!!msg); };
      control.addEventListener('input', () => { if (el.dataset.invalid === 'true') setError(''); syncCount(); });
      control.addEventListener('change', () => { if (el.dataset.invalid === 'true') setError(''); });
      syncCount();
      const f = { key, el, control, setError, syncCount };
      fields.push(f);
      return f;
    }
    const input = (key, attrs = {}) => h('input', { class: 'input', type: 'text', autocomplete: 'off', 'data-slot': `create-${key}`, ...attrs });
    const area = (key, rows, max, attrs = {}) => h('textarea', { class: 'textarea', rows: String(rows), maxlength: String(max), 'data-slot': `create-${key}`, ...attrs });
    const numIn = (key, [min, max], attrs = {}) => h('input', { class: 'input', type: 'number', inputmode: 'numeric', min: String(min), max: String(max), step: '1', 'data-slot': `create-${key}`, ...attrs });
    const sel = (key, options, value = '') => { const s = h('select', { class: 'select', 'data-slot': `create-${key}` }, ...options.map(([v, t]) => h('option', { value: v }, t))); s.value = value; return s; };
    const toggle = (key, label, hint) => {
      const cb = h('input', { type: 'checkbox', class: 'switch', role: 'switch', id: fid(key), 'data-slot': `create-${key}` });
      const el = h('div', { class: 'switch-row ca-switch' }, h('div', null, h('label', { class: 'field-label', for: cb.id }, label), hint ? h('p', { class: 'field-hint' }, hint) : null), cb);
      return { cb, el };
    };
    /** A collapsible section; its summary shows how many of its fields were changed. */
    function section(key, title, sub, ...kids) {
      const badge = h('span', { class: 'ca-badge', hidden: true, 'data-slot': `create-${key}-count` });
      const det = h('details', { class: 'ca-section ca-more', 'data-section': key },
        h('summary', { class: 'ca-summary' }, h('span', { class: 'ca-summary-text' }, h('span', { class: 'ca-summary-title' }, title), h('span', { class: 'ca-summary-sub' }, sub)), badge, icon('chevron-down', 'ca-chev')),
        h('div', { class: 'ca-section-body' }, ...kids));
      det._badge = badge;
      return det;
    }
    // A number field: '' = engine default; otherwise a whole number in range (refused, never clamped).
    function readNum(f, [min, max], label, { allowEmpty = true, decimal = false } = {}) {
      const raw = String(f.control.value).trim();
      if (raw === '') { if (allowEmpty) return undefined; f.setError(`${label} is required.`); return null; }
      const n = Number(raw);
      if (!Number.isFinite(n) || (!decimal && !Number.isInteger(n)) || n < min || n > max) { f.setError(`${label} must be ${decimal ? 'a number' : 'a whole number'} from ${min.toLocaleString()} to ${max.toLocaleString()}.`); return null; }
      return n;
    }

    /* ---------- Basics ---------- */
    const presets = (sub.loadPresets?.() || []);
    const startFrom = presets.length ? sel('preset', [['', 'Blank'], ...presets.map((p) => [p.id, p.name])]) : null;
    const startField = startFrom ? field('preset', 'Start from', startFrom, { info: 'Fill the form from a saved preset. You can still change every field before you create the agent.' }) : null;

    const task = area('task', 5, LIM.task, { placeholder: 'What should this agent do? Give it the whole brief: the goal, what to read, and what to send back.' });
    task.value = pre.task || '';
    const taskF = field('task', 'Task', task, { required: true, counter: LIM.task, info: 'The agent works on its own from this brief only (plus this chat, if Context is Fork), then sends back one report.' });

    const name = input('name', { maxlength: '60', placeholder: 'e.g. researcher', spellcheck: 'false', autocapitalize: 'off' });
    name.value = pre.name || '';
    const namePreview = h('p', { class: 'ca-name-preview', 'data-slot': 'create-name-preview', 'aria-live': 'polite' });
    const nameF = field('name', 'Name', name, { info: 'Used to find, message, reuse and chain this agent. Saved in English letters, digits and dashes (the engine\u2019s rule).' });
    nameF.el.insertBefore(namePreview, nameF.el.querySelector('.ca-error'));

    const mp = typeof SubagentModelPicker !== 'undefined' ? SubagentModelPicker.create({ provider: pre.provider || '', model: pre.model || '' }) : null;
    let modelBlock = null;
    if (mp) {
      mp.provider.button.id = fid('provider'); mp.model.button.id = fid('model');
      mp.provider.button.dataset.slot = 'create-provider'; mp.model.button.dataset.slot = 'create-model';
      modelBlock = h('div', { class: 'ca-grid' },
        h('div', { class: 'field ca-field' }, h('label', { class: 'field-label', for: mp.provider.button.id }, 'Provider'), mp.provider.button, mp.provider.input),
        h('div', { class: 'field ca-field' }, h('label', { class: 'field-label', for: mp.model.button.id }, 'Model'), mp.model.button, mp.model.input, mp.model.note));
    }

    /* ---------- Behaviour ---------- */
    const title = input('title', { maxlength: String(LIM.title), placeholder: 'Shown in lists instead of the name' });
    const titleF = field('title', 'Display title', title, { counter: LIM.title, info: 'Any language. Shown everywhere in place of the name.' });
    const role = input('role', { maxlength: String(LIM.role), placeholder: 'e.g. Careful code reviewer' });
    const roleF = field('role', 'Role', role, { counter: LIM.role });
    const desc = area('description', 2, LIM.description, { placeholder: 'What it is for (shown in the list)' });
    const descF = field('description', 'Description', desc, { counter: LIM.description });
    const prompt = area('instructions', 4, LIM.systemPrompt, { placeholder: 'Extra rules: tone, format of the report, what to avoid\u2026' });
    const promptF = field('instructions', 'Instructions', prompt, { counter: LIM.systemPrompt, info: 'Added to its system prompt, under \u201cInstructions from the delegating agent\u201d.' });
    const memory = sel('memory', MEMORY, '');
    const memoryF = field('memory', 'Memory', memory);

    /* ---------- Context ---------- */
    const context = sel('context', [['fresh', 'Fresh: only the task'], ['fork', fork ? `Fork: this chat up to ${fork.label || 'this message'}` : 'Fork: copy this chat so far']], fork ? 'fork' : 'fresh');
    const contextF = field('context', 'Context', context, { info: 'Fork gives the agent the recent messages of this chat as background.' });
    const ctxMsgs = numIn('contextMessages', LIM.contextMessages, { placeholder: '20' });
    const ctxMsgsF = field('contextMessages', 'Messages to copy', ctxMsgs, { hint: '1 to 100. Empty = 20.' });
    const forkNote = fork ? h('p', { class: 'ca-note', 'data-slot': 'create-fork-note' }, icon('git-branch-plus'), h('span', null, `Starts with this chat ${num(fork.userTurns) > 0 ? `up to ${fork.label || 'this message'} (${fork.userTurns} message${fork.userTurns === 1 ? '' : 's'} from you)` : 'so far'}. This chat goes on unchanged.`)) : null;
    const syncContext = () => { ctxMsgsF.el.hidden = context.value !== 'fork' || (fork && num(fork.userTurns) > 0); if (forkNote) forkNote.hidden = context.value !== 'fork'; };
    context.addEventListener('change', syncContext);

    /* ---------- Tools ---------- */
    const toolNames = (sub.knownToolNames?.(appRef) || []).filter((n) => !n.startsWith('ui__') && !(sub.SUBAGENT_TOOLS || []).includes(n));
    const chosenTools = new Set(Array.isArray(pre.tools) ? pre.tools : []);
    const toolSearch = h('input', { type: 'search', class: 'input ca-tool-search', placeholder: 'Filter tools', 'aria-label': 'Filter tools', autocomplete: 'off' });
    const toolBox = h('div', { class: 'ca-tools', role: 'group', 'aria-label': 'Allowed tools', 'data-slot': 'create-tools' });
    const toolCount = h('p', { class: 'field-hint', 'data-slot': 'create-tools-count', 'aria-live': 'polite' });
    const toolErr = h('p', { class: 'ca-error', role: 'alert', hidden: true, 'data-slot': 'create-tools-error' });
    function paintTools() {
      const q = toolSearch.value.trim().toLowerCase();
      const list = (toolNames.length ? toolNames : [...chosenTools]).filter((t) => !q || t.toLowerCase().includes(q));
      setChildren(toolBox, ...(list.length ? list.map((t) => {
        const cb = h('input', { type: 'checkbox', class: 'checkbox', checked: chosenTools.has(t), value: t, onchange: () => { if (cb.checked) chosenTools.add(t); else chosenTools.delete(t); toolErr.hidden = true; syncTools(); } });
        return h('label', { class: 'ca-tool' }, cb, h('code', { class: 'truncate' }, t));
      }) : [h('p', { class: 'field-hint' }, toolNames.length ? 'No tool matches.' : 'The tool list loads with the agent. None picked = the same tools as the main agent.')]));
    }
    const syncTools = () => { toolCount.textContent = chosenTools.size ? `${chosenTools.size} picked: it can use only these.` : 'None picked: the same tools as the main agent.'; updateBadges(); };
    toolSearch.addEventListener('input', paintTools);
    const toolsClear = h('button', { type: 'button', class: 'btn btn-ghost btn-xs', onclick: () => { chosenTools.clear(); paintTools(); syncTools(); } }, 'Clear');

    /* ---------- Limits ---------- */
    const budget = numIn('tokenBudget', [0, LIM.tokenMax], { placeholder: String(num(settings.defaultTokenBudget, 0)) });
    const budgetF = field('tokenBudget', 'Token budget', budget, { hint: `0 = no cap, otherwise 1,000 to 5,000,000. Empty = ${num(settings.defaultTokenBudget) ? num(settings.defaultTokenBudget).toLocaleString() : 'no cap'}.` });
    const steps = numIn('maxSteps', LIM.maxSteps, { placeholder: String(num(settings.defaultMaxSteps, 25)) });
    const stepsF = field('maxSteps', 'Max steps', steps, { hint: `1 to 200. Empty = ${num(settings.defaultMaxSteps, 25)}.` });
    const timeout = numIn('timeoutSeconds', LIM.timeoutSeconds, { placeholder: String(Math.min(3600, num(settings.timeoutSeconds, 600))) });
    const timeoutF = field('timeoutSeconds', 'Timeout (seconds)', timeout, { hint: `1 to 3,600. Empty = ${Math.min(3600, num(settings.timeoutSeconds, 600))}.` });
    const priority = numIn('priority', LIM.priority, { placeholder: '0' });
    const priorityF = field('priority', 'Queue priority', priority, { hint: '\u221210 to 10. Higher starts first when it has to wait.' });
    const temp = h('input', { class: 'input', type: 'number', inputmode: 'decimal', min: '0', max: '2', step: '0.1', placeholder: 'App setting', 'data-slot': 'create-temperature' });
    const tempF = field('temperature', 'Temperature', temp, { hint: '0 to 2. Empty = the app\u2019s setting.' });
    const childDepth = numIn('maxChildDepth', LIM.maxChildDepth, { placeholder: 'Chat limit' });
    const childDepthF = field('maxChildDepth', 'Levels below it', childDepth, { hint: '0 to 3: how deep its own sub-agents may go. Empty = the chat\u2019s limit.' });

    /* ---------- Lifetime & visibility ---------- */
    const lifetime = sel('lifetime', LIFETIME, 'reusable');
    const lifetimeF = field('lifetime', 'After it reports', lifetime);
    const ttl = numIn('ttlSecs', LIM.ttlSecs, { placeholder: '86400' });
    const ttlF = field('ttlSecs', 'Idle time before delete (seconds)', ttl, { hint: '300 (5 min) to 2,592,000 (30 days). Empty = your setting (24 hours).' });
    const syncLifetime = () => { ttlF.el.hidden = lifetime.value !== 'standby'; };
    lifetime.addEventListener('change', () => { syncLifetime(); updateBadges(); });
    const renderInChat = toggle('renderInChat', 'Show its answer in the chat', 'Its final report appears as its own message in this chat.');
    const shareable = toggle('shareable', 'Shareable', 'Other chats may find and reuse it.');
    const hidden = toggle('hidden', 'Hidden', 'Kept out of the agents\u2019 lists (you still see it here).');

    /* ---------- Order & team ---------- */
    const agentPick = (key, label) => {
      const box = h('div', { class: 'ca-tools ca-agents', role: 'group', 'aria-label': label, 'data-slot': `create-${key}` });
      const err = h('p', { class: 'ca-error', role: 'alert', hidden: true, 'data-slot': `create-${key}-error` });
      const picked = new Set();
      const paint = () => {
        const list = chatAgents();
        setChildren(box, ...(list.length ? list.map((r) => {
          const cb = h('input', { type: 'checkbox', class: 'checkbox', checked: picked.has(r.id), onchange: () => { if (cb.checked) picked.add(r.id); else picked.delete(r.id); err.hidden = true; updateBadges(); } });
          return h('label', { class: 'ca-tool' }, cb, h('span', { class: 'truncate' }, r.title || r.name), r.title && r.name ? h('code', { class: 'ca-dim truncate' }, r.name) : null);
        }) : [h('p', { class: 'field-hint' }, 'No other agents in this chat yet.')]));
      };
      paint();
      return { box, err, picked, paint };
    };
    const after = agentPick('after', 'Start after');
    const canMsg = agentPick('canMessage', 'May message');
    const handoff = toggle('handoff', 'Hand off', 'It takes over the work of the agents it waits for.');
    const canBroadcast = sel('canBroadcast', [['', 'By its role'], ['true', 'Yes'], ['false', 'No']], '');
    const canBroadcastF = field('canBroadcast', 'May broadcast', canBroadcast);
    const swarmOn = typeof AgentSwarm !== 'undefined' && ctx.can?.('subagentSwarm');
    const swarmF = swarmOn ? AgentSwarm.spawnFields({ call: ctx.call, can: ctx.can, chatKey: chat, chat, records: ctx.records }) : null;

    /* ---------- layout ---------- */
    const behaviour = section('behaviour', 'Behaviour', 'Title, role, instructions, memory', h('div', { class: 'ca-grid' }, titleF.el, roleF.el), descF.el, promptF.el, memoryF.el);
    const contextSec = section('context', 'Context', 'Fresh or a copy of this chat', forkNote, h('div', { class: 'ca-grid' }, contextF.el, ctxMsgsF.el));
    const toolsSec = section('tools', 'Tools', 'Which tools it may use', h('div', { class: 'ca-tool-head' }, toolSearch, toolsClear), toolBox, toolCount, toolErr);
    const limitsSec = section('limits', 'Limits', 'Budget, steps, timeout, priority', h('div', { class: 'ca-grid' }, budgetF.el, stepsF.el, timeoutF.el, priorityF.el, tempF.el, childDepthF.el));
    const lifeSec = section('lifetime', 'Lifetime & visibility', 'Kept, one-off or standby; sharing', h('div', { class: 'ca-grid' }, lifetimeF.el, ttlF.el), renderInChat.el, shareable.el, hidden.el);
    const orderSec = section('team', 'Order & team', 'Wait for other agents, who it may talk to',
      h('div', { class: 'field ca-field' }, h('p', { class: 'field-label' }, 'Start after ', h('span', { class: 'ca-opt' }, '(optional)')), after.box, h('p', { class: 'field-hint' }, 'It waits in the queue until these finish. At most 12.'), after.err),
      handoff.el,
      swarmF ? h('div', { class: 'field ca-field' }, swarmF.el) : null,
      h('div', { class: 'field ca-field' }, h('p', { class: 'field-label' }, 'May message ', h('span', { class: 'ca-opt' }, '(optional)')), canMsg.box, h('p', { class: 'field-hint' }, 'None picked = whatever the team\u2019s topology allows.'), canMsg.err),
      canBroadcastF.el);
    const sections = [behaviour, contextSec, toolsSec, limitsSec, lifeSec, orderSec];
    const isSet = (c) => c && String(c.value ?? '').trim() !== '';
    function updateBadges() {
      const n = {
        behaviour: [title, role, desc, prompt, memory].filter(isSet).length,
        context: context.value === 'fork' ? 1 : 0,
        tools: chosenTools.size ? 1 : 0,
        limits: [budget, steps, timeout, priority, temp, childDepth].filter(isSet).length,
        lifetime: (lifetime.value !== 'reusable' ? 1 : 0) + [renderInChat, shareable, hidden].filter((t) => t.cb.checked).length,
        team: (after.picked.size ? 1 : 0) + (canMsg.picked.size ? 1 : 0) + (handoff.cb.checked ? 1 : 0) + (canBroadcast.value ? 1 : 0),
      };
      for (const s of sections) { const c = n[s.dataset.section] || 0; s._badge.hidden = !c; s._badge.textContent = `${c} set`; }
    }
    for (const s of sections) s.addEventListener('input', updateBadges), s.addEventListener('change', updateBadges);

    // Status line: engine on/off and parallel slots, so the user knows if it will wait.
    const all = [...(sub.records?.values?.() || [])];
    const runningN = all.filter((r) => r.status === 'running' || r.status === 'waiting_approval').length;
    const queuedN = all.filter((r) => r.status === 'queued').length;
    const maxPar = num(settings.maxParallel, 3), maxQ = num(settings.maxQueue, 20);
    const off = settings.enabled === false;
    const full = queuedN >= maxQ && runningN >= maxPar;
    const status = h('p', { class: 'ca-status', 'data-slot': 'create-status', 'data-tone': off || full ? 'error' : runningN >= maxPar ? 'warn' : 'ok' },
      icon(off || full ? 'triangle-alert' : 'info'),
      h('span', null, off ? 'Sub-agents are turned off. Turn them on in the Limits tab first.' : full ? `The queue is full (${queuedN} waiting). Wait for an agent to finish.` : runningN >= maxPar ? `${runningN} of ${maxPar} slots busy: it will wait in the queue, then start.` : `${runningN} of ${maxPar} slots busy: it starts right away.`));
    const formErr = h('div', { class: 'ca-form-error', role: 'alert', hidden: true, 'data-slot': 'create-error' });

    const body = h('form', { class: 'ca-form', 'data-slot': 'create-agent', novalidate: true, onsubmit: (e) => { e.preventDefault(); submit(); } },
      h('section', { class: 'ca-section ca-basics', 'aria-label': 'Basics' },
        startField ? startField.el : null, taskF.el, nameF.el, modelBlock),
      h('div', { class: 'ca-more-list' }, ...sections),
      status, formErr);
    body.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); } });

    /* ---------- name preview ---------- */
    function syncName() {
      const raw = name.value.trim();
      const slug = engineName(raw);
      const nonAscii = /[^\x00-\x7F]/.test(raw);
      nameF.el.dataset.warn = 'false';
      if (!raw) { namePreview.textContent = 'Empty: it gets a name like agent-1a2b.'; return; }
      if (!slug) { nameF.el.dataset.warn = 'true'; namePreview.textContent = `Saved as agent-xxxx: the engine keeps only English letters and digits. \u201c${raw}\u201d is kept as its display title.`; return; }
      const clash = chatAgents().some((r) => r.name === slug);
      if (nonAscii) { nameF.el.dataset.warn = 'true'; namePreview.textContent = `Saved as \u201c${slug}\u201d (other letters are dropped). \u201c${raw}\u201d is kept as its display title.`; }
      else namePreview.textContent = slug === raw ? `Saved as \u201c${slug}\u201d.` : `Saved as \u201c${slug}\u201d.`;
      if (clash) { nameF.el.dataset.warn = 'true'; namePreview.textContent += ' An agent with this name is already in this chat; by name, the newest one is used.'; }
    }
    name.addEventListener('input', syncName);

    /* ---------- presets ---------- */
    function applyPreset(p) {
      if (!p) return;
      name.value = p.name || ''; role.value = p.role || ''; prompt.value = p.prompt || '';
      memory.value = p.memory || '';
      budget.value = num(p.tokenBudget) > 0 ? String(p.tokenBudget) : '';
      steps.value = num(p.maxSteps) > 0 ? String(p.maxSteps) : '';
      if (mp) { mp.inputs.model.value = p.model || ''; mp.inputs.model.dispatchEvent(new Event('input', { bubbles: true })); }
      chosenTools.clear(); for (const t of p.tools || []) chosenTools.add(t);
      for (const f of fields) f.syncCount();
      paintTools(); syncTools(); syncName(); updateBadges();
      if (role.value || prompt.value || memory.value) behaviour.open = true;
    }
    startFrom?.addEventListener('change', () => applyPreset(presets.find((p) => p.id === startFrom.value)));
    function saveAsPreset() {
      const n = name.value.trim();
      if (!n) { nameF.setError('Give it a name to save it as a preset.'); name.focus(); return; }
      let tb, ms;
      clearErrors();
      tb = readNum(budgetF, [0, LIM.tokenMax], 'Token budget'); ms = readNum(stepsF, LIM.maxSteps, 'Max steps');
      if (tb === null || ms === null || (tb && tb < LIM.tokenMin)) { if (tb && tb < LIM.tokenMin) budgetF.setError('Token budget: 0 = no cap, otherwise 1,000 to 5,000,000.'); limitsSec.open = true; return; }
      const list = sub.loadPresets?.() || [];
      const next = { name: n, role: role.value.trim(), prompt: prompt.value.trim(), model: mp?.inputs.model.value || '', memory: memory.value, tokenBudget: tb || 0, maxSteps: ms || 0, tools: [...chosenTools] };
      const ex = list.find((p) => p.name.toLowerCase() === n.toLowerCase());
      if (ex) Object.assign(ex, next); else list.unshift({ id: uid(10), ...next });
      toast(sub.savePresets?.(list) ? (ex ? `Preset ${n} updated.` : `Saved as preset ${n}.`) : 'Couldn\u2019t save the preset.', { type: sub.savePresets ? 'success' : 'error' });
    }

    /* ---------- validate + build the spawn request ---------- */
    function clearErrors() { for (const f of fields) f.setError(''); toolErr.hidden = after.err.hidden = canMsg.err.hidden = true; formErr.hidden = true; }
    function build() {
      clearErrors();
      const bad = [];
      const fail = (f, msg, sec) => { f.setError(msg); bad.push({ el: f.control, sec }); };
      const spec = {};
      const t = task.value.trim();
      if (!t) fail(taskF, 'Say what this agent should do.');
      else if (t.length > LIM.task) fail(taskF, `Keep the task under ${LIM.task.toLocaleString()} characters.`);
      spec.task = t;
      // Filed under the open chat (or the chat a fork comes from): without it the agent shows in no tree.
      spec.parentSessionKey = fork ? fork.sessionKey : chat;
      if (!spec.parentSessionKey) delete spec.parentSessionKey;
      const rawName = name.value.trim();
      if (rawName.length > 60) fail(nameF, 'Keep the name under 60 characters.');
      if (rawName) spec.name = rawName;
      const tt = title.value.trim();
      if (tt) spec.title = tt;
      else if (rawName && (/[^\x00-\x7F]/.test(rawName) || !engineName(rawName))) spec.title = rawName.slice(0, LIM.title);
      if (role.value.trim()) spec.role = role.value.trim();
      if (desc.value.trim()) spec.description = desc.value.trim();
      if (prompt.value.trim()) spec.systemPrompt = prompt.value.trim();
      if (memory.value) spec.memory = memory.value;
      if (mp) { if (mp.inputs.provider.value) spec.provider = mp.inputs.provider.value; if (mp.inputs.model.value) spec.model = mp.inputs.model.value; }
      // Context
      if (context.value === 'fork') {
        spec.context = 'fork';
        if (fork) { spec.forkSession = fork.sessionKey; if (num(fork.userTurns) > 0) spec.forkUserTurns = num(fork.userTurns); }
        if (!ctxMsgsF.el.hidden) { const v = readNum(ctxMsgsF, LIM.contextMessages, 'Messages to copy'); if (v === null) bad.push({ el: ctxMsgs, sec: contextSec }); else if (v !== undefined) spec.contextMessages = v; }
      }
      // Tools
      if (chosenTools.size) {
        const ok = toolNames.length ? [...chosenTools].filter((x) => toolNames.includes(x)) : [...chosenTools];
        if (!ok.length) { toolErr.textContent = 'None of the picked tools is available now. Pick another, or clear to use the main agent\u2019s.'; toolErr.hidden = false; bad.push({ el: toolSearch, sec: toolsSec }); }
        else spec.tools = ok;
      }
      // Limits (spawn ranges; refused, never clamped)
      const lim = (f, range, label, key, o) => { const v = readNum(f, range, label, o); if (v === null) bad.push({ el: f.control, sec: limitsSec }); else if (v !== undefined) spec[key] = v; };
      lim(budgetF, [0, LIM.tokenMax], 'Token budget', 'tokenBudget');
      if (num(spec.tokenBudget) > 0 && spec.tokenBudget < LIM.tokenMin) { fail(budgetF, 'Token budget: 0 = no cap, otherwise 1,000 to 5,000,000.', limitsSec); delete spec.tokenBudget; }
      lim(stepsF, LIM.maxSteps, 'Max steps', 'maxSteps');
      lim(timeoutF, LIM.timeoutSeconds, 'Timeout', 'timeoutSeconds');
      lim(priorityF, LIM.priority, 'Priority', 'priority');
      const after2 = {};
      const tv = readNum(tempF, LIM.temperature, 'Temperature', { decimal: true }); if (tv === null) bad.push({ el: temp, sec: limitsSec }); else if (tv !== undefined) after2.temperature = tv;
      const dv = readNum(childDepthF, LIM.maxChildDepth, 'Levels below it'); if (dv === null) bad.push({ el: childDepth, sec: limitsSec }); else if (dv !== undefined) after2.maxChildDepth = dv;
      // Lifetime
      if (lifetime.value !== 'reusable') spec.lifetime = lifetime.value;
      if (lifetime.value === 'standby') { const v = readNum(ttlF, LIM.ttlSecs, 'Idle time'); if (v === null) bad.push({ el: ttl, sec: lifeSec }); else if (v !== undefined) spec.ttlSecs = v; }
      if (renderInChat.cb.checked) spec.renderInChat = true;
      if (shareable.cb.checked) spec.shareable = true;
      if (hidden.cb.checked) spec.hidden = true;
      // Order & team
      const live = new Set(chatAgents().map((r) => r.id));
      const deps = [...after.picked].filter((id) => live.has(id));
      if (deps.length > LIM.after) { after.err.textContent = `Pick at most ${LIM.after} agents to wait for.`; after.err.hidden = false; bad.push({ el: after.box, sec: orderSec }); }
      else if (deps.length) spec.after = deps;
      if (handoff.cb.checked) { if (!deps.length) { after.err.textContent = 'Hand off needs at least one agent to wait for.'; after.err.hidden = false; bad.push({ el: after.box, sec: orderSec }); } else spec.handoff = true; }
      const msgTo = [...canMsg.picked].filter((id) => live.has(id));
      if (msgTo.length) spec.canMessage = msgTo;
      if (canBroadcast.value) spec.canBroadcast = canBroadcast.value === 'true';
      if (swarmF) swarmF.apply(spec);
      if (bad.length) {
        const first = bad[0];
        if (first.sec) first.sec.open = true;
        first.el?.focus?.({ preventScroll: false });
        first.el?.scrollIntoView?.({ block: 'center' });
        return null;
      }
      return { spec, after: after2 };
    }

    /* ---------- submit ---------- */
    const createBtn = h('button', { type: 'button', class: 'btn btn-default ca-create', 'data-slot': 'create-submit', disabled: off || full, onclick: () => submit() }, icon(fork ? 'git-branch-plus' : 'play'), fork ? 'Fork and start' : 'Create agent');
    let busy = false;
    async function submit() {
      if (busy || createBtn.disabled) return;
      const built = build();
      if (!built) return;
      busy = true; createBtn.disabled = true; createBtn.setAttribute('aria-busy', 'true');
      const label = createBtn.lastChild; const was = label.textContent; label.textContent = 'Starting\u2026';
      let res;
      try { res = await ctx.call('spawn', built.spec); } catch (e) {
        formErr.replaceChildren(icon('circle-x'), h('span', null, redactSecrets(e?.message || String(e), 400)));
        formErr.hidden = false; formErr.scrollIntoView?.({ block: 'nearest' });
        busy = false; createBtn.disabled = false; createBtn.removeAttribute('aria-busy'); label.textContent = was;
        return;
      }
      const rec = res?.subagent || null;
      if (typeof window !== 'undefined') window.__createLast = built.spec;
      if (rec) ctx.upsert?.(rec);
      if (rec?.id && Object.keys(built.after).length) {
        try { const r2 = await ctx.call('configure', { id: rec.id, ...built.after }); if (r2?.subagent) ctx.upsert?.(r2.subagent); }
        catch (e) { toast(`Started, but temperature / levels were not saved: ${redactSecrets(e?.message || String(e), 200)}`, { type: 'error' }); }
      }
      ctx.notify?.();
      Promise.resolve(sub.refresh?.()).catch(() => {});
      dialog?.close();
      toast(`${rec?.title || rec?.name || 'Agent'} ${rec?.status === 'queued' ? 'is waiting in the queue' : 'started'}.`, { type: 'success' });
      if (opts.onCreated) opts.onCreated(rec); else if (rec?.id) ctx.openAgent?.(String(rec.id));
    }

    const footer = h('div', { class: 'row-actions ca-footer' },
      h('button', { type: 'button', class: 'btn btn-ghost btn-sm ca-save-preset', 'data-slot': 'create-save-preset', onclick: saveAsPreset }, icon('bookmark-plus'), 'Save as preset'),
      h('span', { class: 'sa-spacer' }),
      h('button', { type: 'button', class: 'btn btn-outline', onclick: () => dialog.close() }, 'Cancel'), createBtn);

    paintTools(); syncTools(); syncName(); syncContext(); syncLifetime(); updateBadges();
    if (opts.presetId && startFrom) { const p = presets.find((x) => x.id === opts.presetId); if (p) { startFrom.value = p.id; applyPreset(p); } }
    if (fork) contextSec.open = true;
    dialog = openDialog({
      title: fork ? 'Fork into a new agent' : 'New agent',
      description: 'Only the task is required. Everything else starts from your Limits and the main agent\u2019s settings.',
      body, footer, size: 'lg', align: 'top', initialFocus: task,
      onClose: () => { openRef = null; },
    });
    dialog.panel.classList.add('ca-dialog');
    dialog.panel.dataset.slot = 'create-agent-dialog';
    openRef = dialog;
    return dialog;
  }

  const api = { open, engineName, LIM };
  if (typeof window !== 'undefined') window.__createAgent = api;
  return api;
})();
