import { html, render, useCallback, useEffect, useMemo, useRef, useState } from '/htm.js';
import { FEED_KINDS, byDay } from '/feed.js';
import { nextSteps } from '/next.js';
import { inline, markdown } from '/markdown.js';

/* ---------- talking to the server ---------- */

/** Requests under way that take a moment: the stripe under the header shows it (Busy). */
const busy = { n: 0, tell: () => {} };
async function during(quiet, work) {
  if (quiet) return work();
  busy.tell(++busy.n);
  try {
    return await work();
  } finally {
    busy.tell(--busy.n);
  }
}
const get = (path, params = {}, { quiet = false } = {}) =>
  during(quiet, async () => {
    const r = await fetch(`${path}?${new URLSearchParams(params)}`);
    const b = await r.json();
    if (!r.ok) throw new Error(b.error || r.statusText);
    return b;
  });
const post = (path, body, { quiet = false } = {}) =>
  during(quiet, async () => {
    const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-crew': '1' }, body: JSON.stringify(body) });
    const b = await r.json();
    if (!r.ok) throw Object.assign(new Error(b.error || r.statusText), { status: r.status });
    return b;
  });

/* ---------- project colors ---------- */

const PROJ_COLORS = { crew: '#9a5b2e' };
/** For every other project, in the order they were added: no two on the board share one. Red stays free: it means trouble. */
const PROJ_MORE = ['#16a34a', '#0284c7', '#e09100', '#0d9488', '#9333ea', '#be185d', '#65a30d', '#475569', '#c2410c', '#0891b2', '#7c3aed'];
let projects = [];
const setProjects = (names) => { projects = names.filter((n) => !PROJ_COLORS[n.toLowerCase()]); };
function projColor(name) {
  if (!name) return null;
  const at = projects.indexOf(name);
  return PROJ_COLORS[String(name).toLowerCase()] || PROJ_MORE[(at < 0 ? 0 : at) % PROJ_MORE.length];
}
function RepoTag({ name, href }) {
  if (!name) return null;
  const style = `--proj:${projColor(name)}`;
  return href ? html`<a class="proj-tag" style=${style} href=${href}>${name}</a>` : html`<span class="proj-tag" style=${style}>${name}</span>`;
}
/** Units only Antigravity may touch: red and locked everywhere, so nobody takes them for Claude's. */
const isAgy = (u) => Boolean(u && (u.runner === 'antigravity' || u.neverReadForClaude));
/** Backlog units: worth doing some day, parked until a person queues them. */
const isLater = (u) => Boolean(u && u.backlog);
const LaterMark = ({ short }) => html`<span class="later-tag" title="In the backlog: crew starts it only once you queue it">${short ? 'later' : 'Backlog'}</span>`;
const isFlagged = (u) => Boolean(u && (u.flagged || /safety check stopped/i.test(u.result || '')));
const AgyMark = ({ short }) => html`<span class="agy-tag" title="Antigravity only. Claude never reads, plans or starts it."><svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true"><rect x="2" y="5.5" width="8" height="5.5" rx="1" fill="currentColor"/><path d="M4 5.5V4a2 2 0 0 1 4 0v1.5" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>${short ? null : ' Antigravity only'}</span>`;
/** Shield badge for a unit Claude's safety check stopped. */
const FlagBadge = ({ short }) => html`<span class="flag-tag" title="Stopped by Claude's safety check"><svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true"><path d="M6 1l4.5 1.5v3.2c0 2.6-1.9 4.4-4.5 5.3C3.4 10.1 1.5 8.3 1.5 5.7V2.5z" fill="currentColor"/></svg>${short ? null : " Stopped by Claude's safety check"}</span>`;
const marks = (u, short) => html`${isAgy(u) ? html`<${AgyMark} short=${short} />` : null}${isFlagged(u) ? html`<${FlagBadge} short=${short} />` : null}`;

/** A unit's or a land's name on the page: a repair try is named after what it repairs, not after the error. */
const titled = (x) => String(x.scope || x.title || x.id).replace(/^make (\S+) landable: .*$/s, '$1, second try');

/* ---------- words and times ---------- */

const two = (n) => String(n).padStart(2, '0');
const clock = (at) => { const d = new Date(at); return `${two(d.getHours())}:${two(d.getMinutes())}`; };
const sameDay = (a, b = new Date()) => new Date(a).toDateString() === new Date(b).toDateString();
const when = (at) => (sameDay(at) ? clock(at) : new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }));
const ago = (at, now = Date.now()) => {
  const m = Math.round((now - new Date(at)) / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  if (m < 48 * 60) return `${Math.round(m / 60)} h ago`;
  return `${Math.round(m / 1440)} days ago`;
};
const span = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min` : `${Math.floor(s / 3600)} h ${two(Math.floor((s % 3600) / 60))}`;
};
const n_ = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const model = (u) => [u.model?.replace('claude-', '').replace(/-\d.*$/, ''), u.effort].filter(Boolean).join(', ');
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

const STATE = { queued: 'Queued', running: 'Running', landed: 'Landed', blocked: 'Blocked', stalled: 'Stalled', failed: 'Failed', skipped: 'Skipped', dropped: 'Dropped' };
const WHERE = { released: 'In main', green: 'Tested', clean: 'Landed before the break', firstBad: 'Broke the tests', red: 'Held by a red test', testing: 'Testing now', inconclusive: 'Test did not finish', untested: 'Landed', reverted: 'Taken back out' };
const FROM = { crew: 'crew', 'crew-fix': 'crew fix', session: 'your session', lane: 'lane', direct: 'by hand', revert: 'revert' };
const isRed = (g) => g.lastRed && (!g.lastGreen || g.lastRed.at > g.lastGreen.at);

/** A project's lane in a few words, and its tone. */
function laneState(r, s) {
  const g = r.gate;
  const cur = s.runner.current;
  if (cur?.repo === r.name) return ['Testing now', 'test'];
  if (!r.head) return ['Lane not readable', 'warn'];
  if (isRed(g)) return g.lastRed.cause === 'env' ? [`${g.lastRed.stage} fails by itself`, 'warn'] : [`Red in ${g.lastRed.stage}`, 'bad'];
  if (g.inconclusive?.sha === r.head) return [`${g.inconclusive.stage || 'Test'} did not finish`, 'warn'];
  if (g.lastGreen?.sha === r.head) return ['Green', 'ok'];
  return ['Not tested yet', ''];
}

/* ---------- small parts ---------- */

/** Something is being worked on: the five bars of the logo, moving. */
const Bars = () => html`<span class="bars live" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span>`;
const Waiting = ({ children, lines = 4 }) => html`<div class="waiting" role="status"><p><${Bars} /> <span>${children}</span></p>${Array.from({ length: lines }, (_, i) => html`<i class="bone" key=${i} style=${`width:${[92, 74, 84, 58, 88, 66][i % 6]}%`}></i>`)}</div>`;
const Tick = () => html`<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 6.4 5 8.9l4.6-5.4" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" /></svg>`;
/** How far a land is: grey ring (landed) → green ring (tested) → solid green (in main). Yellow: testing. Red ring: fine itself, held by somebody's red test. Red ×: broke the tests. */
const markOf = (where) => (['firstBad', 'reverted'].includes(where) ? 'bad' : where === 'red' ? 'held' : where === 'released' ? 'main' : where === 'green' ? 'tested' : where === 'testing' ? 'testing' : 'in');
const Mark = ({ where }) => html`<i class=${`mark ${markOf(where)}`}>${markOf(where) === 'bad' ? '×' : html`<${Tick} />`}</i>`;
const Legend = ({ lane }) => html`<span class="legend"><span><${Mark} where="untested" /> landed${lane ? ` in ${lane}` : ''}</span><span><${Mark} where="green" /> tested</span><span><${Mark} where="released" /> in main</span></span>`;

function Busy() {
  const [n, setN] = useState(0);
  const [on, setOn] = useState(false);
  useEffect(() => { busy.tell = setN; }, []);
  useEffect(() => {
    if (!n) return setOn(false);
    const t = setTimeout(() => setOn(true), 250);
    return () => clearTimeout(t);
  }, [n > 0]);
  return html`<div class=${`busy ${on ? 'on' : ''}`} role="progressbar" aria-label="Working" aria-hidden=${String(!on)}></div>`;
}

function Toasts({ list, close }) {
  const ref = useRef();
  // shown as a popover, and again for each message, so it sits above an open dialog
  useEffect(() => {
    const el = ref.current;
    if (!el.showPopover) return;
    if (el.matches(':popover-open')) el.hidePopover();
    if (list.length) el.showPopover();
  }, [list]);
  return html`<div class="toasts" ref=${ref} popover="manual" role="status" aria-live="polite">${list.map((t) => html`<div key=${t.id} class=${`toast ${t.bad ? 'bad' : ''}`}><span>${t.text}</span><button class="plain" aria-label="Close message" onClick=${() => close(t.id)}>×</button></div>`)}</div>`;
}

/** A number with − and +. Shows the new value at once and saves it when the clicking stops. */
function Stepper({ value, onChange, label, min = 0, max = 50, disabled }) {
  const [local, setLocal] = useState(null);
  const timer = useRef(0);
  useEffect(() => setLocal(null), [value]);
  const shown = local ?? value;
  const set = (v) => {
    const next = Math.max(min, Math.min(max, v));
    setLocal(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => onChange(next).catch(() => setLocal(null)), 350);
  };
  return html`<span class="stepper" role="group" aria-label=${label}>
    <button disabled=${disabled || shown <= min} aria-label=${`${label}: one fewer`} onClick=${() => set(shown - 1)}>−</button>
    <output>${shown}</output>
    <button disabled=${disabled || shown >= max} aria-label=${`${label}: one more`} onClick=${() => set(shown + 1)}>+</button>
  </span>`;
}

/** Shows the new position at once, and goes back when the change is refused. */
function Switch({ on, label, onChange, disabled }) {
  const [local, setLocal] = useState(null);
  const flip = async () => {
    const next = !(local ?? on);
    setLocal(next);
    await Promise.resolve(onChange(next)).catch(() => {});
    setLocal(null);
  };
  return html`<button type="button" class="switch" role="switch" aria-checked=${String(local ?? on)} aria-busy=${String(local != null)} aria-label=${label} disabled=${disabled || local != null} onClick=${flip}><i></i></button>`;
}

/** A button that waits for its action and cannot be pressed twice. `ask`: a question to confirm first. */
function Act({ run, children, kind = '', ask, small, disabled, title }) {
  const [busy, setBusy] = useState(false);
  const [sure, setSure] = useState(false);
  useEffect(() => {
    if (!sure) return;
    const t = setTimeout(() => setSure(false), 5000);
    return () => clearTimeout(t);
  }, [sure]);
  const go = async (e) => {
    e.stopPropagation();
    if (ask && !sure) return setSure(true);
    setSure(false);
    setBusy(true);
    try {
      await run();
    } catch {
      // act() said so
    }
    setBusy(false);
  };
  return html`<button type="button" class=${`btn ${sure ? 'danger' : kind} ${small ? 'small' : ''}`} disabled=${busy || disabled} title=${title} onClick=${go}>${busy ? html`<${Bars} /> Working…` : sure ? ask : children}</button>`;
}

const Copy = ({ text }) => {
  const [done, setDone] = useState(false);
  return html`<button type="button" class="btn small" onClick=${() => navigator.clipboard.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); })}>${done ? 'Copied' : 'Copy'}</button>`;
};

/** A panel that slides in from the right, over any drawer. No modal: Escape, × or a click beside it closes it. */
function Panel({ title, onClose, children, wide }) {
  const ref = useRef();
  useEffect(() => {
    const before = document.activeElement;
    (ref.current.querySelector('[autofocus]') || ref.current).focus();
    const esc = (e) => e.key === 'Escape' && onClose();
    addEventListener('keydown', esc);
    return () => {
      removeEventListener('keydown', esc);
      before?.focus?.();
    };
  }, []);
  return html`<div class="veil panelveil" onClick=${onClose}></div>
    <aside ref=${ref} class=${`panel ${wide ? 'wide' : ''}`} tabindex="-1" role="dialog" aria-label=${title}>
      <div class="dialog">
        <header><h2>${title}</h2><button type="button" class="plain x" aria-label="Close" onClick=${onClose}>×</button></header>
        ${children}
      </div>
    </aside>`;
}

const open = (hash) => () => { location.hash = hash; };
/** Adding a plan happens on the Plans page, in its reading pane. */
const addPlan = (repo) => open(`#/plans?add${repo ? `=${encodeURIComponent(repo)}` : ''}`);
let base = '#/'; // the page a drawer was opened over: closing goes back there
const link = (kind, repo, id) => `#/${kind}/${encodeURIComponent(repo)}${id != null ? `/${encodeURIComponent(id)}` : ''}`;

/* ---------- theme: system, light or dark, per browser ---------- */

const THEME_KEY = 'crew.theme';
const THEMES = { system: ['light', 'Theme: follows the system'], light: ['dark', 'Theme: light'], dark: ['system', 'Theme: dark'] };
function Theme() {
  const [t, setT] = useState(() => { try { return localStorage.getItem(THEME_KEY) || 'system'; } catch { return 'system'; } });
  const flip = () => {
    const next = THEMES[t]?.[0] || 'system';
    try { next === 'system' ? localStorage.removeItem(THEME_KEY) : localStorage.setItem(THEME_KEY, next); } catch {}
    if (next === 'system') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = next;
    setT(next);
  };
  const icon = t === 'dark'
    ? html`<svg viewBox="0 0 24 24" fill="currentColor"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/></svg>`
    : t === 'light'
      ? html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><circle cx="12" cy="12" r="4.5" fill="currentColor"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>`
      : html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor"/></svg>`;
  const label = THEMES[t]?.[1] || THEMES.system[1];
  return html`<button type="button" class="btn small theme" title=${`${label} (click to change)`} aria-label=${`${label}, click to change`} onClick=${flip}>${icon}</button>`;
}

/* ---------- activity: agents, the log and progress share one tab ---------- */

const LOOK = [['agents', 'Agents', 'Who is working, who waits'], ['activity', 'Log', 'Everything that happened'], ['progress', 'Progress', 'What landed, day by day']];
const LOOK_KEY = 'crew.look';
const lastLook = () => {
  try {
    const k = localStorage.getItem(LOOK_KEY);
    return LOOK.some(([x]) => x === k) ? k : 'agents';
  } catch {
    return 'agents';
  }
};
/** The three views under Activity, as one segmented switch on top of each. */
function LookTabs({ page, s }) {
  useEffect(() => { try { localStorage.setItem(LOOK_KEY, page); } catch {} }, [page]);
  const working = s.repos.reduce((n, r) => n + r.units.filter((u) => u.state === 'running').length, 0);
  const waiting = (s.asks || []).length;
  return html`<nav class="looktabs" aria-label="Activity">${LOOK.map(([k, name, sub]) => html`<a key=${k} href=${`#/${k}`} aria-current=${page === k ? 'page' : null}>
    <b>${name}${k === 'agents' && working ? html`<span class="livecount"><i class="c5"></i>${working}</span>` : null}${k === 'agents' && waiting ? html`<em>${waiting}</em>` : null}</b><span>${sub}</span></a>`)}</nav>`;
}

/* ---------- top: the run ---------- */

/** How full the usage cap is: the higher of the 5 h and 7 d bars. */
const capLevel = (u) => {
  const v = Math.max(u?.fiveHour ?? 0, u?.sevenDay ?? 0);
  return v >= 94 ? 'red' : v >= 80 ? 'amber' : '';
};
const GEAR = html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>`;

function Top({ s, page, act, show }) {
  const run = s.run;
  const phase = run && { working: run.paused ? 'Paused' : 'Working', draining: 'Winding down', over: 'Ending' }[run.phase];
  const needs = needRows(s);
  const level = capLevel(s.usage);
  const working = s.repos.reduce((n, r) => n + r.units.filter((u) => u.state === 'running').length, 0);
  const tab = (href, name, on, extra) => html`<a href=${href} aria-current=${on ? 'page' : null}>${name}${extra}</a>`;
  return html`<header class="top">
    <a class="logo" href="#/" aria-label="crew, board"><span class="bars"><i></i><i></i><i></i><i></i><i></i></span><b>crew</b></a>
    <nav aria-label="Pages">
      ${tab('#/', 'Board', ['board', 'queue', 'landed'].includes(page))}
      ${tab('#/needs', 'Needs you', page === 'needs', needs ? html`<em>${needs}</em>` : '')}
      ${tab('#/plans', 'Plans', page === 'plans')}
      ${tab('#/feedback', 'Feedback', page === 'feedback', s.feedbackNew ? html`<em title=${`${n_(s.feedbackNew, 'new item')} of feedback`}>${s.feedbackNew}</em>` : '')}
      ${tab(`#/${lastLook()}`, 'Activity', LOOK.some(([k]) => k === page), working ? html`<span class="livecount" title=${`${n_(working, 'unit')} at work now`}><i class="c5"></i>${working}</span>` : '')}
    </nav>
    <div class="run">
      ${run
        ? html`<button type="button" class=${`runchip ${run.paused ? 'paused' : 'on'}`} title=${`New work until ${clock(run.stopLaunchAt)}, done by ${clock(run.greenBy)}. Click to change the times or end the run.`} onClick=${() => show('times')}><i></i><b>${phase}</b><span>until ${clock(run.stopLaunchAt)}</span></button>
            <${Act} small run=${() => act('/api/run', { action: run.paused ? 'resume' : 'pause' })} kind=${run.paused ? 'go' : ''}>${run.paused ? 'Resume' : 'Pause'}<//>`
        : html`<span class="runchip off" title=${s.lastRun ? `Last run ended ${ago(s.lastRun.endedAt)}` : 'Nothing has run yet'}><i></i><b>No run</b></span>
            <button type="button" class="btn small go" onClick=${() => show('start')}>Start a run</button>`}
      <button type="button" class="btn small now" onClick=${() => show('next')}>What’s best now?</button>
      <span class="iconrow">
        <button type="button" class=${`btn small icon gear ${level}`} title=${level ? 'Settings. Claude usage is running high' : 'Settings and usage'} aria-label=${level ? 'Settings, usage is running high' : 'Settings'} onClick=${() => show('settings')}>${GEAR}${level ? html`<i class="dot"></i>` : null}</button>
        <${Theme} />
      </span>
    </div>
  </header>`;
}

/** Work Claude is doing for crew: what, how far, what it looks at right now. */
const STEPS = { cut: ['Start', 'Read the plan and the code', 'Write the units', 'Queue them'], auto: ['Start', 'Look for work', 'Write the units', 'Queue them'], arrange: ['Start', 'Read the units', 'Decide the order', 'Set it'], triage: ['Start', 'Look in the code', 'Write what it found', 'Show it'], check: ['Start', 'Read plans and code', 'Write what it found', 'Show it'], replan: ['Start', 'Read the plan and the code', 'Write the new plan', 'Save it'], probe: ['Start', 'Read the tests and their history', 'Judge each one', 'Show it'] };
const COUNTED = { cut: 'unit', auto: 'unit', triage: 'unit', check: 'plan', replan: 'section', probe: 'test' };
function Job({ j }) {
  const p = j.progress;
  const at = !p || p.step === 'start' ? 0 : p.step === 'read' ? 1 : 2;
  const names = [...(STEPS[j.kind] || ['Start', 'Read', 'Write', 'Save']), ...(j.then === 'arrange' ? ['Put the queue in order'] : [])];
  const note = !p || p.step === 'start' ? 'getting ready' : p.step === 'write' ? (p.wrote && COUNTED[j.kind] ? `${n_(p.wrote, COUNTED[j.kind])} so far` : 'writing') : `${p.now}${p.looks > 1 ? `, ${p.looks} look-ups so far` : ''}`;
  return html`<div class="job" role="status"><${Bars} /><div><p><b>${cap(j.what)}</b>${j.repo ? ` for ${j.repo}` : ''} <span>${span(Date.now() - new Date(j.at))}</span></p>
    <ol>${names.map((n, i) => html`<li key=${n} class=${i < at ? 'done' : i === at ? 'here' : ''}>${i < at ? html`<${Tick} />` : null}${n}</li>`)}</ol><p class="doing">Claude is ${note.startsWith('sent') ? `waiting for a helper (${note.slice(15)})` : note}</p></div></div>`;
}
const live = (s) => s.jobs.filter((j) => !j.done);

/** Characters that would not show (or would turn the text around) are written out: you approve what you read. */
const plainly = (t) => String(t).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
const WANTS = { Bash: 'wants to run a command', Edit: 'wants to change a file', Write: 'wants to write a file', MultiEdit: 'wants to change a file', Read: 'wants to read a file', WebFetch: 'wants to open a web page' };
/** A unit stands at a permission prompt: what exactly it wants, and your answer for this one call. */
function Ask({ a, act }) {
  const i = a.input || {};
  const { description, ...rest } = i;
  const what = a.tool === 'Bash' ? i.command : a.tool === 'Edit' ? `${i.file_path}\n\n− ${i.old_string}\n\n+ ${i.new_string}` : a.tool === 'Write' ? `${i.file_path}\n\n${i.content}` : JSON.stringify(rest, null, 2);
  const more = a.tool === 'Bash' && Object.keys(rest).length > 1 ? JSON.stringify(Object.fromEntries(Object.entries(rest).filter(([k]) => k !== 'command'))) : null;
  const left = Math.max(0, new Date(a.until) - Date.now());
  const say = (allow) => () => act('/api/permission', { id: a.id, allow, hash: a.hash });
  return html`<section class="askcard" aria-label="Permission">
    <div><p><b>${a.repo ? html`<a href=${link('unit', a.repo, a.unit)}>${a.scope || a.unit}</a>` : 'A test session'}</b> ${WANTS[a.tool] || `wants to use ${a.tool}`}${a.repo ? html` <span>in ${a.repo}</span>` : null}</p>
      <pre tabindex="0">${plainly(what)}</pre>
      ${description ? html`<p class="says">It says: ${plainly(description)}</p>` : null}${more ? html`<p class="says">With ${plainly(more)}</p>` : null}</div>
    <div class="acts"><${Act} kind="go" run=${say(true)}>Allow once<//><${Act} run=${say(false)}>Deny<//><span class="hint">waits ${span(left)} more</span></div>
  </section>`;
}

/** Browser notifications for permission questions: per browser, so it lives in localStorage. */
const NOTICE_KEY = 'crew.notify';
const noticesOn = () => {
  try {
    return typeof Notification !== 'undefined' && Notification.permission === 'granted' && localStorage.getItem(NOTICE_KEY) === '1';
  } catch {
    return false;
  }
};
async function setNotices(on) {
  if (typeof Notification === 'undefined') throw new Error('This browser cannot show notifications');
  if (on && Notification.permission !== 'granted' && (await Notification.requestPermission()) !== 'granted') throw new Error('The browser said no. Allow notifications for this page in its site settings');
  try {
    localStorage.setItem(NOTICE_KEY, on ? '1' : '0');
  } catch {
    // private window: it holds for this page only
  }
}
/** One notification per new question; a click opens that unit. It closes once the question is answered or gone. */
function notices(asks, shown, first) {
  const open = new Set(asks.map((a) => a.id));
  for (const [id, n] of shown) if (!open.has(id)) { n?.close(); shown.delete(id); }
  for (const a of asks) {
    if (shown.has(a.id)) continue;
    shown.set(a.id, null);
    if (first || !noticesOn()) continue; // what was open before the page loaded is on the page already
    const i = a.input || {};
    const what = a.tool === 'Bash' ? i.command : i.file_path || i.url || '';
    try {
      const n = new Notification(`${a.repo ? `${a.repo} · ${a.scope || a.unit}` : 'crew test'} asks you`, { body: `${WANTS[a.tool] || `wants to use ${a.tool}`}: ${String(what || '').slice(0, 180)}`, tag: `crew-ask-${a.id}`, requireInteraction: true, icon: '/icon.svg' });
      n.onclick = () => { window.focus(); if (a.repo) location.hash = link('unit', a.repo, a.unit); n.close(); };
      shown.set(a.id, n);
    } catch {
      // the page still shows it at the top
    }
  }
}

/** Banners you dismissed, per browser: each by its key and what it said, for six hours. */
const HIDE_KEY = 'crew.hidden';
const HIDE_MS = 6 * 3_600_000;
const readHidden = () => { try { return JSON.parse(localStorage.getItem(HIDE_KEY) || '{}'); } catch { return {}; } };
function Alerts({ s, act, show }) {
  const [hidden, setHidden] = useState(readHidden);
  const shut = (id) => {
    const next = Object.fromEntries(Object.entries({ ...hidden, [id]: Date.now() }).filter(([, at]) => Date.now() - at < HIDE_MS));
    try { localStorage.setItem(HIDE_KEY, JSON.stringify(next)); } catch {}
    setHidden(next);
  };
  const x = (id) => html`<button type="button" class="plain x" aria-label="Dismiss" title="Dismiss for six hours" onClick=${() => shut(id)}>×</button>`;
  const off = (id) => Date.now() - (hidden[id] || 0) < HIDE_MS;
  const out = (s.asks || []).map((a) => html`<${Ask} key=${a.id} a=${a} act=${act} />`);
  if (s.away) out.push(html`<div class="alert away" key="away"><span>You were away since ${sameDay(s.away) ? clock(s.away) : `${when(s.away)}, ${clock(s.away)}`}.</span><button type="button" class="btn small go" onClick=${() => show('away', { since: s.away })}>What happened?</button><button type="button" class="text" onClick=${() => act('/api/away-dismiss', {}, null).catch(() => {})}>Not now</button></div>`);
  if (s.claude && !s.claude.ok && !off(`claude:${s.claude.at}`)) out.push(html`<div class="alert" key="claude"><span><b>Claude did not answer</b> at ${clock(s.claude.at)}. ${s.claude.error}</span><${Act} small run=${() => act('/api/claude', {})}>Try it again<//>${x(`claude:${s.claude.at}`)}</div>`);
  if (s.run && s.loop && s.loopOld && !off('old')) out.push(html`<div class="alert busy" key="old"><span>The background loop still runs an older crew. It changes over by itself between two checks.</span><${Act} small run=${() => act('/api/run', { action: 'loop' })}>Do it now<//>${x('old')}</div>`);
  if (s.run && !s.loop && !off('loop')) out.push(html`<div class="alert" key="loop"><span>The background loop is off, so nothing starts or lands.</span><${Act} small run=${() => act('/api/run', { action: 'loop' })}>Turn it on<//>${x('loop')}</div>`);
  if (!s.runner.up && !off('runner')) out.push(html`<div class="alert" key="runner"><span>The test runner is not running, so nothing gets tested. In a terminal: <code>crew runner install</code></span>${x('runner')}</div>`);
  for (const j of live(s)) out.push(html`<${Job} key=${j.id} j=${j} />`);
  return out;
}

/* ---------- the test band ---------- */

/** Where new units may start while a browser test runs (settings.heavyHold). */
const HOLD = { all: 'Nowhere', repo: 'In the other projects', off: 'Everywhere' };

const SAVER = { off: 'Off', smart: 'Smart', strict: 'Strict' };
const tok = (n) => (n == null ? '' : n >= 1e9 ? `${+(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${+(n / 1e3).toFixed(1)}k` : String(n));
const tokTotal = (t) => (t ? (t.in || 0) + (t.out || 0) + (t.cacheRead || 0) + (t.cacheWrite || 0) : 0);

/** Claude usage, for Settings: the 5 h and 7 d caps as full-width bars, amber at 80%, red at 94%. */
function Cap({ usage }) {
  if (!usage || (usage.sevenDay == null && usage.fiveHour == null)) return html`<p class="hint">No usage known yet. It comes from crew's status line in Claude Code (<code>crew statusline</code>).</p>`;
  const bar = (label, long, v) => v == null ? null : html`<div class=${`capbar ${v >= 94 ? 'red' : v >= 80 ? 'amber' : ''}`} title=${`${long}: ${Math.round(v)}% of the cap is spent`}><em>${long}</em><i><b style=${`width:${Math.min(100, Math.max(0, v))}%`}></b></i><u>${Math.round(v)}%</u></div>`;
  return html`<div class="cap" aria-label="Claude usage cap">${bar('5 h', 'Last 5 hours', usage.fiveHour)}${bar('7 d', 'This week', usage.sevenDay)}${usage.at ? html`<p class="hint">Measured ${ago(usage.at)}. Above 80% of the week, the token saver turns on by itself.</p>` : null}</div>`;
}

/** Time left in a test run, from what its stages usually take (the project's `durations`); null when a stage to come was never timed. */
function runLeft(usual, { names = [], done = [], stage = null, ranMs = 0 }) {
  if (!usual || !names.length) return null;
  let left = 0;
  for (const n of names) {
    if (done.includes(n)) continue;
    const d = usual.stages[n];
    if (!d) return null;
    left += n === stage ? Math.max(0, d.median - ranMs) : d.median;
  }
  return left;
}

/** How long the run testing `r` has left, or null. */
const leftOf = (r, cur) => (cur ? runLeft(r?.durations, { names: cur.names || (cur.stage ? [cur.stage] : []), done: (cur.done || []).map((d) => d.name), stage: cur.stage, ranMs: cur.stageSince ? Date.now() - new Date(cur.stageSince) : 0 }) : null);
const thousands = (n) => Number(n).toLocaleString('en');
/** Which test of how many: "test 412 of 1,980" (≈ when read from the percentage), "412 tests done" without a total. */
const countText = (c) => (!c ? null : c.total ? `${c.about ? '≈ ' : ''}test ${thousands(c.done)} of ${thousands(c.total)}` : `${thousands(c.done)} ${c.done === 1 ? 'test' : 'tests'} done`);
/** A test id short enough for a stage box: the file's name and the test, without the folders. */
const testName = (t) => String(t).replace(/^.*\/(?=[^/]*(::|›|$))/, '');
const BAND_KEY = 'crew.testband.open';

/** The test that runs now, stage by stage; without one, a line that says which projects have their tests on. */
function TestBand({ s, act }) {
  // shut by default: each project's own line under Needs you shows the same run in short
  const [open, setOpenState] = useState(() => { try { return localStorage.getItem(BAND_KEY) === '1'; } catch { return false; } });
  const setOpen = (v) => { setOpenState(v); try { localStorage.setItem(BAND_KEY, v ? '1' : '0'); } catch {} };
  const cur = s.runner.current;
  const t = s.live?.tests;
  // units whose own work is running test suites (tag `tests`): testing too, outside the runner
  const unitTests = s.repos.flatMap((r) => r.units.filter((u) => u.tests && u.state === 'running').map((u) => ({ repo: r.name, u })));
  if (!cur) {
    const able = s.repos.filter((r) => r.hasTests);
    const on = able.filter((r) => r.tested);
    const off = able.filter((r) => !r.tested);
    if (!able.length) return null;
    const tags = (l) => l.map((r) => html`<${RepoTag} key=${r.name} name=${r.name} />`);
    return html`<section class="band idle" aria-label="Tests">
      <p>${!on.length ? html`<b class="offword">Tests are off</b> Work still lands. Nothing gets tested or released.` : html`<b>Tests on</b> ${tags(on)}${off.length ? html` <b class="offword">off</b> ${tags(off)}` : null}`}</p>
      ${unitTests.length ? html`<p class="cur">Units testing by themselves: ${unitTests.map((x) => html`<a key=${x.u.id} href=${link('unit', x.repo, x.u.id)}>${x.u.scope || x.u.id}</a> `)}</p>` : s.runner.last ? html`<p class="cur" title=${s.runner.last.line}>Last test ${ago(s.runner.last.at)}</p>` : null}
      <${Act} small kind=${on.length ? '' : 'go'} run=${() => act('/api/runner', { paused: on.length > 0 })}>${on.length ? 'Turn all off' : 'Turn all on'}<//>
    </section>`;
  }
  const done = new Map((cur.done || []).map((d) => [d.name, d]));
  const names = cur.names || (cur.stage ? [cur.stage] : []);
  const usual = s.repos.find((r) => r.name === cur.repo)?.durations;
  const ran = cur.stageSince ? Date.now() - new Date(cur.stageSince) : 0;
  const left = runLeft(usual, { names, done: [...done.keys()], stage: cur.stage, ranMs: ran });
  const waits = cur.heavy && s.settings.heavyHold !== 'off' ? (s.settings.heavyHold === 'all' ? 'No new units start until it is done' : `${cur.repo} starts no new units until it is done`) : 'New units keep starting';
  const count = countText(t?.count);
  const now = t?.running?.at(-1);
  const failed = t?.failed?.length ? t.failedN ?? t.failed.length : 0;
  const where = [cur.stage ? `${cur.stage}${cur.idx != null ? ` (stage ${cur.idx + 1} of ${cur.of})` : ''}` : 'Getting ready', count, failed ? `${n_(failed, 'test')} failed` : null].filter(Boolean).join(' · ');
  return html`<section class=${`band on ${open ? 'open' : 'shut'}`} aria-label="Tests">
    <div class="now">
      <button type="button" class="bandhead" aria-expanded=${open} onClick=${() => setOpen(!open)}>
        <h2>Testing <${RepoTag} name=${cur.repo} /></h2>
        <span class=${`where ${failed ? 'bad' : ''}`}>${where}</span>
        ${left != null ? html`<span class="eta" title=${`From the last ${usual.runs} test runs of ${cur.repo}`}>~${span(Math.max(60_000, left))} left</span>` : null}
        <i class="chev" aria-hidden="true"></i>
      </button>
      ${open ? html`
      <div class="stages">${names.map((n) => {
        const d = done.get(n);
        const here = n === cur.stage;
        const pct = here ? t?.progress ?? (usual?.stages[n] && !cur.waiting ? Math.min(99, Math.round((ran / usual.stages[n].median) * 100)) : null) : null;
        const u = usual?.stages[n];
        const slow = here && u && u.n > 2 && ran > u.p90;
        return html`<div key=${n} class=${`stage ${d ? (['fail', 'timeout'].includes(d.status) ? 'bad' : 'done') : here ? 'here' : ''}`}>
          ${here ? (pct == null ? html`<i class="unknown"></i>` : html`<i style=${`width:${pct}%`}></i>`) : null}
          <b>${n}</b><span class=${slow ? 'slow' : ''}>${d ? (d.status === 'cached' ? 'passed before' : span(d.ms || 0)) : here ? (cur.waiting ? 'waits for a quiet Mac' : `${cur.stageSince ? span(ran) : ''}${u ? ` of ~${span(u.median)}` : ''}${t?.progress != null ? `, ${t.progress}%` : ''}${slow ? ', slower than usual' : ''}`) : u ? `next, ~${span(u.median)}` : 'next'}</span>
          ${here && count ? html`<span class="count">${count}</span>` : null}
          ${here && now ? html`<code class="test" title=${now}>${testName(now)}</code>` : null}
        </div>`;
      })}</div>
      ${failed ? html`<p class="fails"><b>${n_(failed, 'test')} failed so far</b> <code>${t.failed.slice(0, 3).map(testName).join(', ')}</code></p>` : null}
      <p class="meta">${waits} · <${Act} small run=${() => act('/api/runner', { paused: true, repo: cur.repo })}>Turn ${cur.repo}'s tests off<//></p>` : null}
    </div>
  </section>`;
}

/* ---------- the board ---------- */

const COLS = [['queued', 'Queued'], ['running', 'Running'], ['landed', 'Landed'], ['needs', 'Needs you']];
/** How many units did not land (all of them; the board lists the last week's) plus a red lane. */
const flaggedUnits = (r) => r.units.filter((u) => u.flagged || /safety check stopped/i.test(u.result || ''));
/** Safety-stopped units still queued are not in `stuck`, so they are added here. */
/** Rows on Needs you that want a decision (questions, red tests, releases, units that did not land): the nav badge counts the same. */
const needRows = (s) => s.repos.reduce((n, r) => n + (s.asks || []).filter((a) => a.repo === r.name).length + (stuck(r).some((u) => u.lane) ? 1 : 0) + (r.release !== 'hold' && r.stand?.green ? 1 : 0) + ((r.stuck ?? badUnits(r).filter((u) => !isAgy(u)).length) ? 1 : 0), 0);
const needing = (r) => (r.stuck ?? badUnits(r).length) + (stuck(r).some((u) => u.lane) ? 1 : 0) + flaggedUnits(r).filter((u) => !['blocked', 'stalled', 'failed'].includes(u.state)).length;
const stuck = (r) => [...r.units.filter((u) => ['blocked', 'stalled', 'failed'].includes(u.state)), ...(isRed(r.gate) && r.gate.lastRed.cause !== 'env' ? [{ lane: true, id: `${r.name}-lane` }] : [])];

function Board({ s, act, show, clear }) {
  const count = {
    queued: s.repos.reduce((n, r) => n + (r.counts.queued || 0), 0),
    running: s.repos.reduce((n, r) => n + (r.counts.running || 0), 0),
    landed: s.repos.reduce((n, r) => n + (r.stand?.unreleased || 0), 0),
    needs: s.repos.reduce((n, r) => n + needing(r), 0),
  };
  const slots = s.repos.reduce((n, r) => n + r.widthNow, 0);
  if (!s.repos.length) return html`<div class="empty"><h1>No projects yet</h1><p>Pick a folder. crew sets it up.</p><${AddProject} act=${act} first /></div>`;
  return html`<div class="board" role="table" aria-label="Work by project">
    <div class="cols" role="row">
      ${COLS.map(([k, v]) => html`<div role="columnheader" class=${`c-${k}`} key=${k}><span>${v}</span><em>${k === 'running' ? `${count.running} of ${slots}` : count[k]}</em></div>`)}
    </div>
    ${s.repos.map((r) => html`<${Row} key=${r.name} r=${r} s=${s} act=${act} show=${show} clear=${clear?.[r.name]} />`)}
    <div class="foot"><${AddProject} act=${act} /><${Legend} /></div>
  </div>`;
}

/** The lane new work lands in: while one is repaired, that is the fresh one. */
const landLane = (r) => r.stabilize?.into || r.lane;

/** Where a project's work is right now: queue → running → its lane → tested → main. */
function Flow({ r }) {
  const st = r.stand;
  const steps = [
    ['queued', html`<b>${r.counts.queued || 0}</b> queued`, link('queue', r.name)],
    ['running', html`<b>${r.counts.running || 0}</b> of ${r.widthNow} running`],
    ['landed', html`<b>${st ? st.unreleased : '…'}</b> landed`, link('landed', r.name), `Finished work, not in main yet. It collects on the branch ${landLane(r)}. This is a place, not something that runs.`],
    ['tested', html`<b>${st ? st.green : '…'}</b> tested`, link('landed', r.name)],
    ['main', st && !st.unreleased ? html`<${Mark} where="released" /> main is up to date` : 'main'],
  ];
  return html`<ol class="flow" aria-label=${`Where ${r.name}'s work is`}>${steps.filter(([k]) => k !== 'tested' || r.hasTests).map(([k, text, to, title]) => html`<li key=${k} class=${k} title=${title}>${to ? html`<a href=${to}>${text}</a>` : html`<span>${text}</span>`}</li>`)}</ol>`;
}

const setTests = (act, r) => (on) => act('/api/runner', { paused: !on, repo: r.name });
const setForce = (act, r) => (on) => act('/api/force', { repo: r.name, on });
const FORCE_TIP = 'Force: fix units first, then every queued unit starts and lands with no test holds (no first debug, land tests, reverts or stabilize). The lane is tested after each land. Once all are in, one major fix unit makes it green, then force turns itself off.';

/** One project: a strip that stays in view while you scroll its four columns. */
function Row({ r, s, act, show, clear }) {
  const save = (patch) => act('/api/project', { repo: r.name, patch }, null);
  return html`<section class="row" role="rowgroup" style=${`--proj:${projColor(r.name)}`}>
    <header class="strip">
      <h3><${RepoTag} name=${r.name} href=${link('project', r.name)} /></h3>
      <${Flow} r=${r} />
      ${r.fixing ? html`<a class="repair" href=${link('unit', r.name, r.fixing.id)} title=${r.fixing.first ? 'Its tests run once this has landed' : null}><${Bars} /> Being fixed</a>` : r.stabilize && r.waves && !isRed(r.gate) ? html`<span class="repair idle" title=${`Wave ${r.waves.find((w) => w.state === 'closed')?.n ?? ''} (${r.stabilize.lane}) is closed: it is tested and goes to main on its own. New work lands in ${r.stabilize.into}.`}>Wave ${r.waves.find((w) => w.state === 'closed')?.n ?? ''} on its way to main</span>` : r.stabilize ? html`<span class="repair idle" title=${`The tests failed on the branch ${r.stabilize.lane}, so it only takes repairs. New work goes to ${r.stabilize.into} meanwhile. Nothing is running for it right now.`}>Needs a fix, nobody on it</span>` : null}
      <span class="knobs">
        <span class="knob">At once <${Stepper} label=${`${r.name}, units at once`} value=${r.width} onChange=${(v) => save({ width: v })} /></span>
        ${r.hasTests ? html`<span class="knob" title="Off: work still lands, but nothing is tested or released">Tests <${Switch} on=${r.tested} label=${`${r.name}: automatic tests`} onChange=${setTests(act, r)} /></span>` : html`<span class="knob hint" title="Add checks.gate to its .claude/project.json">No tests set up</span>`}
        <span class="knob" title=${r.force?.finalFix ? `The major fix ${r.force.finalFix} is out; force turns off when it ends` : FORCE_TIP}>Force <${Switch} on=${Boolean(r.force)} label=${`${r.name}: force mode`} onChange=${setForce(act, r)} /></span>
        <a class="btn small" href=${link('project', r.name)}>More</a>
      </span>
    </header>
    <div class="cells" role="row">
      <${Queued} r=${r} s=${s} act=${act} show=${show} />
      <${Running} r=${r} s=${s} save=${save} />
      <${Landed} r=${r} act=${act} />
      <${Needs} r=${r} s=${s} act=${act} clear=${clear} show=${show} />
    </div>
  </section>`;
}

/** The first `max` items and a button for the rest. */
function Some({ items, max = 4, each }) {
  const [all, setAll] = useState(false);
  const rest = items.length - max;
  return html`${(all ? items : items.slice(0, max)).map(each)}${rest > 0 ? html`<button type="button" class="more" aria-expanded=${String(all)} onClick=${() => setAll(!all)}>${all ? 'Show less' : `Show ${rest} more`}<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></button>` : null}`;
}
const IN_CELL = 40; // a cell scrolls by itself; past this many its own page is the better place

/** A board cell: its own first row stays put, everything under it scrolls. `all`: [how many, the page with all of them]. */
const Cell = ({ kind, label, head, all, children, ...rest }) => html`<div class=${`cell ${kind}`} role="cell" data-label=${label} ...${rest}>
  ${head || all?.[0] ? html`<div class="cellhead">${head}${all?.[0] ? html`<a class="open" href=${all[1]}>${all[2] || `Open all ${all[0]}`} →</a>` : null}</div>` : null}
  <div class="scroll" tabindex="-1">${children}${all?.[0] > IN_CELL ? html`<a class="more" href=${all[1]}>All ${all[0]} on one page →</a>` : null}</div>
</div>`;

let dragged = null;
const arranging = (s, repo) => live(s).some((j) => j.kind === 'arrange' && j.repo === repo);
function Queued({ r, s, act, show }) {
  const all = r.units.filter((u) => u.state === 'queued');
  const list = all.filter((u) => !isAgy(u) && !isLater(u));
  const agy = all.filter(isAgy);
  const later = all.filter((u) => isLater(u) && !isAgy(u));
  const [over, setOver] = useState(null);
  const drop = (before) => (e) => {
    e.preventDefault();
    setOver(null);
    const d = dragged;
    dragged = null;
    if (!d || d.repo !== r.name || d.id === before) return;
    act('/api/unit', { repo: r.name, id: d.id, action: 'move', before }, null).catch(() => {});
  };
  const onto = (id) => (e) => {
    if (dragged?.repo !== r.name) return;
    e.preventDefault();
    setOver(id);
  };
  const coming = live(s).filter((j) => ['cut', 'auto'].includes(j.kind) && j.repo === r.name);
  const order = list.length > 1 ? (arranging(s, r.name) ? html`<span class="hint"><${Bars} /> Sorting…</span>` : html`<${Act} small title="Claude puts the queue in launch order. Drag to change it." run=${() => act('/api/arrange', { repo: r.name })}>Put in order<//>`) : null;
  return html`<${Cell} kind="queued" label="Queued" head=${order} all=${[all.length, link('queue', r.name)]} onDragLeave=${(e) => !e.currentTarget.contains(e.relatedTarget) && setOver(null)}>
    ${coming.map((j) => html`<div class="coming" key=${j.id}><${Bars} /><span>${j.kind === 'auto' ? 'Looking for work' : j.title ? `Cutting “${j.title}”` : 'Cutting a plan'}${j.progress?.wrote ? `: ${n_(j.progress.wrote, 'unit')} so far` : ''}</span></div>`)}
    ${list.slice(0, IN_CELL).map((u) => html`<a key=${u.id} class=${`line ${over === u.id ? 'over' : ''}`} href=${link('unit', r.name, u.id)} draggable="true" title=${u.about || ''}
      onDragStart=${(e) => { dragged = { repo: r.name, id: u.id }; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', u.id); }}
      onDragEnd=${() => { dragged = null; setOver(null); }} onDragOver=${onto(u.id)} onDrop=${drop(u.id)}>
        <b>${u.pos != null ? html`<span class="pos">${u.pos}</span>` : null}${titled(u)}</b>${u.waits ? html`<span>Waits for ${u.waits.replace(/^after /, '')}</span>` : null}</a>`)}
    ${list.length > 1 ? html`<div class=${`tail ${over === '' ? 'over' : ''}`} onDragOver=${onto('')} onDrop=${drop(null)}></div>` : null}
    ${agy.length ? html`<details class="agy-group" open=${agy.length <= 3}><summary><${AgyMark} /> <em>${agy.length}</em></summary>
      ${agy.map((u) => html`<a key=${u.id} class="line agy" href=${link('unit', r.name, u.id)} title=${u.about || ''}><b>${titled(u)}</b></a>`)}</details>` : null}
    ${later.length ? html`<a class="line later" href=${link('queue', r.name)}><b><${LaterMark} short /> ${n_(later.length, 'unit')} in the backlog</b><span>Pick which to queue</span></a>` : null}
    ${all.length || coming.length ? null : html`<p class="none">Empty. <button type="button" class="text" onClick=${addPlan(r.name)}>Add a plan</button></p>`}
  <//>`;
}

function Running({ r, s, save }) {
  const list = r.units.filter((u) => u.state === 'running');
  const free = Math.max(0, r.widthNow - list.length);
  const resting = Math.max(0, r.width - Math.max(r.widthNow, list.length));
  const shownFree = Math.min(free, 4);
  return html`<${Cell} kind="running" label="Running">
    ${list.map((u) => {
      const ms = Date.now() - new Date(u.startedAt);
      const pct = Math.min(100, (ms / 60_000 / (u.budgetMin || 90)) * 100);
      return html`<a key=${u.id} class="card" href=${link('unit', r.name, u.id)}><b>${titled(u)}</b>${u.now ? html`<span class="nowline"><${Bars} /> ${cap(u.now)}</span>` : null}<span>${span(ms)} of ${u.budgetMin || 90} min${model(u) ? `, ${model(u)}` : ''}</span><i class=${pct >= 100 ? 'late' : ''} style=${`width:${pct}%`}></i></a>`;
    })}
    ${Array.from({ length: shownFree }, (_, i) => html`<div key=${`free${i}`} class="slot">${i ? 'Free' : r.why ? cap(r.why) : 'Free, fills in a moment'}</div>`)}
    ${free > shownFree ? html`<p class="none">and ${free - shownFree} more free</p>` : null}
    ${resting ? html`<div class="slot rest">${n_(resting, 'slot')} held: ${s.runner.current?.repo} is being tested</div>` : null}
    ${r.width === 0 && !list.length ? html`<div class="slot">Switched off. <button type="button" class="text" onClick=${() => save({ width: 1 })}>Give it a slot</button></div>` : null}
  <//>`;
}

/** One line of test status for a project: green, live progress, or not tested, plus a Test button. */
function TestPill({ r, s, act }) {
  const cur = s.runner.current?.repo === r.name ? s.runner.current : null;
  const t = cur && s.live?.tests;
  const g = r.gate;
  if (!r.hasTests) return null;
  const ask = r.fixing?.first ? null : r.tested ? (cur || r.asked ? null : html`<${Act} small run=${() => act('/api/test', { repo: r.name })}>Test now<//>`) : html`<${Act} small title="Turns its tests on and tests it next" run=${() => act('/api/test', { repo: r.name, on: true })}>Turn on and test<//>`;
  let dot = 'idle', text, pct = null;
  if (cur) {
    dot = 'run';
    pct = t?.progress ?? null;
    const left = leftOf(r, cur);
    const count = countText(t?.count);
    text = `Testing ${cur.stage || '(getting ready)'}${cur.idx != null ? ` ${cur.idx + 1}/${cur.of}` : ''}${count ? ` · ${count}` : pct != null ? ` · ${pct}%` : ''}${left != null ? ` · ~${span(Math.max(60_000, left))} left` : ''}`;
  } else if (r.fixing?.first) { dot = 'run'; text = 'Tests wait for the fix unit'; }
  else if (!r.tested) { dot = 'off'; text = g.lastRun ? `Tests off · last ${g.lastRun.ok ? 'green' : 'run'} ${ago(g.lastRun.at)}` : 'Tests off'; }
  else if (r.asked) text = 'Tested next';
  else if (!g.lastRun) text = `Not tested${r.durations?.whole ? ` · takes ~${span(r.durations.whole.median)}` : ''}`;
  else if (g.lastRun.inconclusive) { dot = 'warn'; text = `${g.lastRun.inconclusive} did not finish · ${ago(g.lastRun.at)}`; }
  else if (g.lastRun.ok) { dot = 'ok'; text = `Green · ${ago(g.lastRun.at)}${g.lastRun.sha === r.head ? '' : ', new work since'}`; }
  else { dot = 'bad'; text = `Last run red · ${ago(g.lastRun.at)}`; }
  return html`<div class=${`testpill ${dot}`}><a href=${link('project', r.name)}><i class="pdot"></i><span>${text}</span>${pct != null ? html`<em class="pbar"><b style=${`width:${pct}%`}></b></em>` : null}</a>${ask}</div>`;
}
const isGreen = (r) => Boolean(r.tested && !r.asked && r.gate.lastRun?.ok && !r.gate.lastRun.inconclusive && !(isRed(r.gate) && r.gate.lastRed.cause !== 'env'));

function Landed({ r, act }) {
  const ready = r.stand?.green || 0;
  const head = ready && r.release !== 'hold' ? html`<${Act} small kind="go" ask=${`Release ${ready} to main?`} run=${() => act('/api/release', { repo: r.name })}>Release ${ready}<//>` : null;
  return html`<${Cell} kind="landed" label="Landed" head=${head} all=${[r.stand?.unreleased || r.lands.length, link('landed', r.name), 'Open all']}>
    ${r.lands.slice(0, IN_CELL).map((l) => html`<a key=${l.sha} class="line land" href=${l.unit ? link('unit', r.name, l.unit) : link('landed', r.name)} title=${`${WHERE[l.where]}, from ${FROM[l.source] || l.source}`}><${Mark} where=${l.where} /><b>${titled(l)}</b><span>${when(l.at)} · ${WHERE[l.where]}</span></a>`)}
    ${r.lands.length ? null : r.landsReady === false ? html`<p class="none"><${Bars} /> Reading</p>` : html`<p class="none">Everything is in main.</p>`}
  <//>`;
}

const badUnits = (r) => r.units.filter((u) => ['blocked', 'stalled', 'failed'].includes(u.state));
function Needs({ r, s, act, clear, show }) {
  const asks = (s.asks || []).filter((a) => a.repo === r.name);
  const g = r.gate;
  const units = badUnits(r);
  const all = r.stuck ?? units.length;
  const red = stuck(r).some((u) => u.lane);
  const flagged = flaggedUnits(r);
  const newest = [...units].sort((a, b) => new Date(b.endedAt) - new Date(a.endedAt)).slice(0, 2);
  const green = isGreen(r);
  const broke = redTests(g);
  const known = g.lastRed?.knownFailures || [];
  const cur = s.runner.current?.repo === r.name ? s.runner.current : null;
  const left = leftOf(r, cur);
  const after = left != null ? ` (~${span(Math.max(60_000, left))})` : '';
  const fix = () => show('fix', { repo: r.name });
  // one card per thing: what (bold), one line of why or since when, one button
  const card = (key, cls, what, detail, button, sub = null) => html`<div key=${key} class=${`needcard ${cls}`}><div class="what"><b>${what}</b>${detail ? html`<span>${detail}</span>` : null}${sub}</div>${button}</div>`;
  const redCard = !red ? null
    : r.fixing ? card('red', 'red fixing', `Tests red in ${g.lastRed.stage}`, `Being fixed${r.fixing.tests?.length ? `: ${n_(r.fixing.tests.length, 'test')}` : ''}${r.fixing.startedAt ? `, for ${span(Date.now() - new Date(r.fixing.startedAt))}` : ''}`, html`<button type="button" class="btn small" onClick=${fix}>See the fix</button>`)
    : r.fixAfter ? card('red', 'red', `Tests red in ${g.lastRed.stage}`, cur ? `A fix goes out once this run is over${after}` : 'A fix goes out now', html`<${Act} small run=${() => act('/api/fix', { repo: r.name, cancel: true })}>Cancel<//>`)
    : card('red', 'red', html`<a href=${link('project', r.name)}>Tests red in ${g.lastRed.stage}</a>`,
        `${broke.length ? `${n_(broke.length, 'test')} · ` : ''}${g.firstBad ? `since ${g.firstBad.land.replace(/^worktree-/, '')}` : `${ago(g.lastRed.at)}, cause not found yet`}${cur ? ' · being tested again now' : ''}`,
        html`<button type="button" class="btn small go" title=${cur ? 'The run going on now may change the list: the fix is sent once it is over, on what it finds red' : null} onClick=${fix}>${cur ? `Fix after this run${after}` : fixLabel(r)}</button>`);
  return html`<${Cell} kind="needs" label="Needs you" head=${html`<${TestPill} r=${r} s=${s} act=${act} />`}>
    ${asks.map((a) => card(a.id, 'ask', html`<a href=${link('unit', r.name, a.unit)}>Waits for your OK</a>`, a.scope || a.unit, html`<a class="btn small go" href=${link('unit', r.name, a.unit)}>Answer</a>`))}
    ${redCard}
    ${all ? card('stuck', '', `${n_(all, 'unit')} did not land`, null, html`<a class="btn small ask" href=${link('stuck', r.name)}>Sort them out</a>`,
      newest.length ? html`<ul class="sub">${newest.map((u) => html`<li key=${u.id}><a class=${isAgy(u) ? 'agy' : ''} href=${link('unit', r.name, u.id)}>${u.scope || u.id}${marks(u)}</a><span>${when(u.endedAt)}, ${u.result || STATE[u.state]}</span></li>`)}</ul>` : null) : null}
    ${flagged.length ? card('flagged', 'flagged', html`<a href=${link('unit', r.name, flagged[0].id)}>${flagged.length} stopped by Claude's safety check</a>`, flagged.slice(0, 2).map((u) => u.scope || u.id).join(', '), null) : null}
    ${!all && !red && !asks.length && !flagged.length && (green || !r.hasTests || !r.tested) ? html`<p class="none">Nothing needs you.</p>` : null}
    <${Clear} repo=${r.name} c=${clear} act=${act} />
  <//>`;
}

const clearN = (c) => (c ? c.units.length + c.sessions.length + c.folders.length : 0);
const clearParts = (c) => [c.units.length && n_(c.units.length, 'unit'), c.sessions.length && n_(c.sessions.length, 'agent'), c.folders.length && n_(c.folders.length, 'folder')].filter(Boolean);
const clearAll = (act, repo, c) => () => act('/api/tidy', { repo, units: c.units.map((x) => x.id), sessions: c.sessions.map((x) => x.id), folders: c.folders.length > 0 }).then(() => tidyAgain.run());
const tidyAgain = { run: () => {} };
/** What can go without losing work: settled units, agents that are done, merged folders. */
function Clear({ repo, c, act }) {
  const n = clearN(c);
  if (!n) return null;
  return html`<div class="clear"><p><b>Safe to clear</b> <a href=${`#/needs?at=${encodeURIComponent(repo)}`}>${clearParts(c).join(', ')}</a></p><${Act} small ask=${`Clear ${n}?`} run=${clearAll(act, repo, c)}>Clear<//></div>`;
}


/* ---------- what did not land, and what to do about it ---------- */

const DO = {
  land: ['Land it', 'Done and saved. It only has to land.'],
  finish: ['Finish it', 'Part of the work is there. A new try picks it up.'],
  retry: ['Try again', 'Nothing was saved. The new try is told what went wrong.'],
  rewrite: ['Write a new plan', 'The same try will fail again.'],
  dismiss: ['Dismiss', 'Done another way, or no longer needed.'],
};
const CAUSE = { landed: 'landed after all', replaced: 'done by another unit', outdated: 'repairs for a finished lane', conflict: 'changed the same code as others', checks: 'refused by the checks', unlanded: 'never landed', loose: 'left unsaved files', flagged: 'stopped by Claude’s safety check', connection: 'lost the connection to Claude', waited: 'waited for something and fell asleep', permission: 'refused a permission', question: 'asked a question nobody saw', nothing: 'found nothing to do', time: 'ran out of time', crash: 'crashed', reverted: 'broke the tests twice', empty: 'ended without saving', other: 'other' };

function StuckDrawer({ s, repo, act }) {
  const r = s.repos.find((x) => x.name === repo);
  const job = live(s).find((j) => j.kind === 'triage' && j.repo === repo);
  const last = s.jobs.filter((j) => j.kind === 'triage' && j.repo === repo).at(-1);
  const lost = last?.done && !last.ok ? last : null;
  const [n, setN] = useState(0);
  const { data, error } = useLoad('/api/triage', { repo }, `${r?.stuck}${Boolean(job)}${n}`);
  const apply = (ids, action, text) => act('/api/triage-apply', { repo, ids, action }, text).then(() => setN((x) => x + 1));
  const land = (id) => act('/api/unit', { repo, id, action: 'land' }).then(() => setN((x) => x + 1));
  const rows = data?.rows || [];
  const why = {};
  for (const x of rows) why[x.cause] = (why[x.cause] || 0) + 1;
  const one = (x) =>
    x.action === 'dismiss' ? html`<${Act} small run=${() => apply([x.id], 'dismiss')}>Dismiss<//>`
    : x.action === 'land' ? html`<${Act} small kind="go" run=${() => land(x.id)}>Land it<//>`
    : html`${x.action === 'rewrite' && x.plan ? html`<a class="btn small" href=${`#/plans/${encodeURIComponent(`file:${x.plan}`)}`}>Open the plan</a>` : html`<${Act} small run=${() => apply([x.id], 'again')}>${x.action === 'finish' ? 'Finish it' : 'Try again'}<//>`}<${Act} small run=${() => apply([x.id], 'dismiss')}>Dismiss<//>`;
  return html`<${Drawer} title="Sort out what did not land" sub=${`${repo}, ${n_(data ? rows.length : r?.stuck || 0, 'unit')} did not land`}>
    ${error ? html`<p class="pad">${error}</p>` : !data ? html`<div class="pad"><${Waiting} lines=${6}>Looking at what each one left behind<//></div>` : html`
      ${rows.length ? html`<section class="pad verdict">
        ${data.asked ? html`<p><b>Claude, ${ago(data.asked.at)}:</b> ${inline(data.asked.summary)}</p>` : null}
        <p class="why">${Object.entries(why).sort((a, b) => b[1] - a[1]).map(([k, c]) => html`<span key=${k}><b>${c}</b> ${CAUSE[k] || k}</span>`)}</p>
        ${!job && lost ? html`<p class="warnline">${cap(lost.error || '')} The list below still works.</p>` : null}
        ${job ? html`<${Job} j=${job} />` : html`<div class="acts"><${Act} kind=${data.asked ? '' : 'go'} run=${() => act('/api/triage', { repo })}>${data.asked ? 'Check the code again' : 'Let Claude check the code'}<//><span class="hint">${data.asked ? '' : 'Takes a few minutes.'}</span></div>`}
      </section>` : html`<p class="pad none">Nothing is stuck in ${repo}.</p>`}
      ${rows.some((x) => x.cause === 'flagged') ? html`<section class="pad todo flagged"><header><div><h3><${FlagBadge} short /> Stopped by Claude's safety check <em>${rows.filter((x) => x.cause === 'flagged').length}</em></h3><p class="hint">Happens with harmless work too. Stopped twice? Rewrite the plan, or give it to Antigravity.</p></div></header>
        <ul>${rows.filter((x) => x.cause === 'flagged').map((x) => html`<li key=${x.id}><div><a href=${link('unit', repo, x.id)}>${x.scope}</a><p>${inline(x.why)}</p></div><div class="acts">
          <${Act} small run=${() => apply([x.id], 'again')}>Try again<//>
          ${x.plan ? html`<a class="btn small" href=${`#/plans/${encodeURIComponent(`file:${x.plan}`)}`}>Rewrite the plan</a>` : html`<a class="btn small" href=${link('unit', repo, x.id)}>Rewrite the plan</a>`}
          <${Act} small run=${() => act('/api/unit', { repo, id: x.id, action: 'edit', patch: { runner: 'antigravity' } }, `${x.scope || x.id} goes to Antigravity`).then(() => setN((v) => v + 1))}>Give to Antigravity<//></div></li>`)}</ul></section>` : null}
      ${Object.entries(DO).map(([k, [name, text]]) => {
        const list = rows.filter((x) => x.action === k && x.cause !== 'flagged');
        if (!list.length) return null;
        return html`<section class="pad todo" key=${k}><header><div><h3>${name} <em>${list.length}</em></h3><p class="hint">${text}</p></div>
            ${k === 'dismiss' && list.length > 1 ? html`<${Act} small kind="go" ask=${`Dismiss ${list.length}?`} run=${() => apply(list.map((x) => x.id), 'dismiss')}>Dismiss all ${list.length}<//>` : null}
            ${['finish', 'retry'].includes(k) && list.length > 1 ? html`<${Act} small kind="go" ask=${`Queue ${list.length} again?`} run=${() => apply(list.map((x) => x.id), 'again')}>Try all ${list.length} again<//>` : null}</header>
          <ul>${html`<${Some} items=${list} max=${k === 'dismiss' ? 3 : 6} each=${(x) => html`<li key=${x.id}><div><a href=${link('unit', repo, x.id)} title=${x.scope}>${titled(x)}</a><p>${x.checked ? html`<i class="mark main" title="Claude checked this in the code"><${Tick} /></i> ` : ''}${inline(x.why)}</p></div><div class="acts">${one(x)}</div></li>`} />`}</ul></section>`;
      })}`}
  <//>`;
}

/* ---------- the drawer: one unit, or one project ---------- */

/** A panel on the right. The page behind it still scrolls and clicks (only a narrow window gets a veil). */
function Drawer({ title, sub, facts, rail, children }) {
  const ref = useRef();
  useEffect(() => {
    const before = document.activeElement;
    ref.current.focus();
    const esc = (e) => e.key === 'Escape' && !document.querySelector('.panel') && (location.hash = base);
    addEventListener('keydown', esc);
    return () => {
      removeEventListener('keydown', esc);
      before?.focus?.();
    };
  }, []);
  return html`<div class="veil" onClick=${open(base)}></div>
    <aside class="drawer" ref=${ref} tabindex="-1" role="dialog" aria-label=${title}>
      <header><div><p class="sub">${sub}</p><h2 title=${title}>${title}</h2>${facts?.length ? html`<p class="facts">${facts.map((f) => html`<span key=${f}>${f}</span>`)}</p>` : null}${rail}</div><a class="plain x" href=${base} aria-label="Close">×</a></header>
      ${children}
    </aside>`;
}

/** How far one unit is, as five stops. A stop that went wrong is red, and the rest stays empty. */
function Rail({ state, where, lane, hasTests }) {
  const bad = ['blocked', 'stalled', 'failed', 'skipped', 'dropped'].includes(state);
  const broke = ['red', 'firstBad', 'reverted'].includes(where);
  const at = state === 'queued' ? 0 : state === 'running' ? 1 : bad ? 2 : where === 'released' ? 4 : where === 'green' ? 3 : 2;
  const stops = ['Queued', state === 'running' ? 'Running' : 'Ran', bad ? STATE[state] : `Landed${lane ? ` in ${lane}` : ''}`, broke ? WHERE[where] : where === 'testing' ? 'Testing now' : hasTests || at > 2 ? 'Tested' : 'No tests', 'In main'];
  return html`<ol class="rail" aria-label="How far it is">${stops.map((x, i) => html`<li key=${i} class=${(bad && i === 2) || (broke && i === 3) ? 'bad' : i < at || (i === at && at >= 2) ? 'done' : i === at ? 'here' : where === 'testing' && i === 3 ? 'here' : ''} aria-current=${i === at ? 'step' : null}>${x}</li>`)}</ol>`;
}

/** Long text, cut to a few lines with a button for the rest: no scroll bar inside the page. */
function Clip({ children }) {
  const ref = useRef();
  const [long, setLong] = useState(false);
  const [all, setAll] = useState(false);
  useEffect(() => { if (!all) setLong(ref.current.scrollHeight > ref.current.clientHeight + 8); });
  return html`<div class=${`clip ${all ? 'all' : ''} ${long && !all ? 'cut' : ''}`} ref=${ref}>${children}</div>${long ? html`<button type="button" class="more" aria-expanded=${String(all)} onClick=${() => setAll(!all)}>${all ? 'Show less' : 'Read all of it'}</button>` : null}`;
}

function useLoad(path, params, again) {
  const [got, setGot] = useState({});
  const key = JSON.stringify([path, params]);
  useEffect(() => {
    let live = true;
    get(path, params).then((data) => live && setGot({ key, data }), (e) => live && setGot((g) => (g.key === key && g.data ? g : { key, error: e.message })));
    return () => { live = false; };
  }, [key, again]);
  return got.key === key ? got : {};
}

/** A part of a drawer that opens on a click; nothing when it is empty. */
const Fold = ({ name, n, plain, open: on, children }) => (n ? html`<details class="pad fold" open=${Boolean(on)}><summary>${name}${plain ? '' : html` <em>${n}</em>`}</summary>${children()}</details>` : null);

/** What the unit's session is doing right now, or how it ended: read from its transcript every few seconds. */
function Live({ repo, id, state, agent }) {
  const [x, setX] = useState(null);
  const running = state === 'running';
  useEffect(() => {
    let on = true;
    let t;
    const look = async () => {
      const d = await get('/api/unit-live', { repo, id }, { quiet: true }).catch(() => null);
      if (!on) return;
      setX(d || { session: null });
      if (running) t = setTimeout(look, 3000);
    };
    look();
    return () => { on = false; clearTimeout(t); };
  }, [repo, id, state]);
  if (!x) return html`<div class="pad"><${Waiting} lines=${3}>Looking in on it<//></div>`;
  const ss = x.session;
  if (!ss) return running ? html`<p class="pad none">Its session has not written anything yet.</p>` : null;
  return html`<section class=${`pad peek ${running ? 'on' : ''}`}><h3>${running ? html`<${Bars} /> Right now` : 'How it ended'}${ss.at ? html`<span>${ago(ss.at)}</span>` : null}</h3>
    ${running ? html`<ol>${ss.steps.slice(-6).reverse().map((st, i) => html`<li key=${st.at + st.text} class=${`${i ? '' : 'first'} ${st.say ? 'say' : ''}`}><time>${st.at ? clock(st.at) : ''}</time><span>${st.say ? inline(st.text) : cap(st.text)}</span></li>`)}</ol>` : ss.last ? html`<${Clip}><div class="md">${markdown(ss.last)}</div><//>` : null}
    ${ss.denied.length ? html`<p class="warnline">Refused: ${ss.denied.at(-1)}${ss.denied.length > 1 ? ` (and ${ss.denied.length - 1} more)` : ''}</p>` : null}
    ${ss.edited.length ? html`<p class="hint">${n_(ss.edited.length, 'file')} changed lately: ${ss.edited.slice(-4).map((f) => f.split('/').at(-1)).join(', ')}</p>` : null}
    ${running && agent ? html`<p class="cmd"><code>claude attach ${agent}</code><${Copy} text=${`claude attach ${agent}`} /><span class="hint">to join it in a terminal</span></p>` : null}
  </section>`;
}

function OrderSection({ u, repo, act }) {
  const o = u.order;
  if (!o) return null;
  const bad = o.outOfOrder || [];
  const queued = u.state === 'queued';
  const row = (name, list) => (list?.length ? html`<div key=${name}><dt>${name}</dt><dd><${Some} items=${list} max=${3} each=${(x) => html`<a key=${x.id} class=${`chip ${x.state || ''}`} href=${link('unit', repo, x.id)} title=${x.scope || x.id}>${titled(x)}</a>`} /></dd></div>` : null);
  const rows = [row(queued ? 'Waits for' : 'Came after', o.before), queued ? row('Next in line', o.next ? [o.next] : []) : null, row(queued ? 'Holds up' : 'Opened the way for', o.unblocks)].filter(Boolean);
  if (!rows.length && !bad.length) return null;
  return html`<section class="pad order">${queued && o.pos ? html`<h3>Number ${o.pos} of ${o.of} in the queue</h3>` : null}
    <dl>${rows}</dl>
    ${queued && u.orderWhy ? html`<p class="hint">${u.orderWhy}</p>` : null}
    ${bad.length ? html`<p class="warn">It waits for ${bad.map((x) => titled(x)).join(', ')}, which sits further down. <${Act} small run=${() => act('/api/arrange', { repo })}>Put in order<//></p>` : null}
  </section>`;
}

function UnitDrawer({ s, repo, id, act }) {
  const r = s.repos.find((x) => x.name === repo);
  const slim = r?.units.find((u) => u.id === id);
  const [n, setN] = useState(0);
  const { data: u, error } = useLoad('/api/unit', { repo, id }, `${slim?.state}${n}`);
  const [edit, setEdit] = useState(null);
  if (error) return html`<${Drawer} title="Not found" sub=${repo}><p class="pad">${error}</p><//>`;
  const asks = (s.asks || []).filter((a) => a.repo === repo && a.unit === id);
  if (!u) return html`<${Drawer} title=${slim?.scope || id} sub=${repo}><div class="pad"><${Waiting} lines=${6}>Opening the unit<//></div><//>`;
  const go = (action, extra = {}, text) => act('/api/unit', { repo, id, action, ...extra }, text).then(() => setN((x) => x + 1));
  const gem = isAgy(u);
  const queue = (r?.units || []).filter((x) => x.state === 'queued' && !isAgy(x) && !isLater(x));
  const at = queue.findIndex((x) => x.id === id);
  const later = isLater(u) || isLater(slim);
  const save = async () => {
    await go('edit', { patch: { ...edit, budgetMin: Number(edit.budgetMin), after: edit.after.split(/[\s,]+/).filter(Boolean) } });
    setEdit(null);
  };
  const rows = [
    ['Why', u.result && ['blocked', 'stalled', 'failed', 'skipped', 'dropped'].includes(u.state) ? u.result : null],
    ['Waits for', !isAgy(u) ? slim?.waits?.replace(/^after /, '') : null],
  ].filter(([, v]) => v);
  const took = u.startedAt && u.endedAt ? new Date(u.endedAt) - new Date(u.startedAt) : null;
  const day = u.startedAt && !sameDay(u.startedAt) ? `${when(u.startedAt)}, ` : '';
  const facts = [u.startedAt && (u.endedAt ? `${day}${clock(u.startedAt)} to ${clock(u.endedAt)}` : `Started ${day}${clock(u.startedAt)}`), took != null ? `took ${span(took)}` : u.startedAt ? `${span(Date.now() - new Date(u.startedAt))} of ${u.budgetMin || 90} min` : u.budgetMin && `${u.budgetMin} min budget`, model(u) || null, tokTotal(u.tokens) ? `${tok(tokTotal(u.tokens))} tokens` : null, u.files?.replace(/ changed.*?(\d+) insertions?\(\+\)(?:, (\d+) deletions?\(-\))?.*/, (m, a, b) => `, +${a}${b ? ` −${b}` : ''}`)].filter(Boolean);
  const pills = html`<${RepoTag} name=${repo} />${isAgy(u) ? html`<${AgyMark} />` : null}${later ? html`<${LaterMark} />` : null}${isFlagged(u) || isFlagged(slim) ? html`<${FlagBadge} />` : null}`;
  return html`<${Drawer} title=${titled(u)} sub=${pills} facts=${facts} rail=${html`<${Rail} state=${u.state} where=${u.stands?.where} lane=${u.stands?.lane || (r && landLane(r))} hasTests=${r?.hasTests} />`}>
    ${isAgy(u) ? html`<p class="agy-banner"><b>Hands off, Claude.</b> Only Antigravity works on this.</p>` : null}
    ${asks.map((a) => html`<${Ask} key=${a.id} a=${a} act=${act} />`)}
    ${u.about ? html`<p class="pad lead">${u.about}</p>` : null}
    <div class="acts pad">
      ${u.state === 'queued' && gem ? html`<${Act} ask="Drop it?" run=${() => go('drop')}>Drop<//>` : null}
      ${u.state === 'queued' && !gem && later ? html`<${Act} kind="go" run=${() => act('/api/backlog', { repo, ids: [id], action: 'run' }).then(() => setN((x) => x + 1))}>Queue it first<//>
        <${Act} run=${() => act('/api/backlog', { repo, ids: [id], action: 'queue' }).then(() => setN((x) => x + 1))}>Queue at the end<//>
        <${Act} ask="Drop it?" run=${() => go('drop')}>Drop<//>` : null}
      ${u.state === 'queued' && !gem && !later ? html`<${Act} kind="go" disabled=${at <= 0} run=${() => go('move', { before: queue[0].id }, `${id} is first in line`)}>Run next<//>
        <${Act} disabled=${at <= 0} run=${() => go('move', { before: queue[at - 1].id }, null)}>Move up<//>
        <${Act} disabled=${at < 0 || at >= queue.length - 1} run=${() => go('move', { before: queue[at + 2]?.id ?? null }, null)}>Move down<//>
        <button type="button" class="btn" onClick=${() => setEdit(edit ? null : { scope: u.scope || '', done: u.done || '', brief: u.brief || '', budgetMin: u.budgetMin || 90, after: (u.after || []).join(', ') })}>${edit ? 'Cancel' : 'Edit'}</button>
        <${Act} title="Not now: crew leaves it until you queue it again" run=${() => act('/api/backlog', { repo, ids: [id], action: 'park' }).then(() => setN((x) => x + 1))}>To the backlog<//>
        <${Act} ask="Drop it?" run=${() => go('drop')}>Drop<//>` : null}
      ${u.state === 'running' ? html`<${Act} ask="Stop it now?" run=${() => go('stop')}>Stop<//>` : null}
      ${!gem && ['blocked', 'stalled', 'failed', 'skipped', 'dropped'].includes(u.state) ? html`<${Act} kind="go" run=${() => go('requeue')}>Try again<//>` : null}
      ${['blocked', 'stalled', 'failed'].includes(u.state) ? html`${u.commits.length ? html`<${Act} run=${() => go('land')}>Land what it has<//>` : null}<${Act} run=${() => go('dismiss')}>Dismiss<//>` : null}
    </div>
    ${edit
      ? html`<form class="pad form" onSubmit=${(e) => { e.preventDefault(); save().catch(() => {}); }}>
          <label>What it does<input value=${edit.scope} onInput=${(e) => setEdit({ ...edit, scope: e.target.value })} required /></label>
          <label>Done when<textarea rows="4" value=${edit.done} onInput=${(e) => setEdit({ ...edit, done: e.target.value })}></textarea></label>
          <label>Brief<textarea rows="10" value=${edit.brief} onInput=${(e) => setEdit({ ...edit, brief: e.target.value })}></textarea></label>
          <label>Starts after<input value=${edit.after} onInput=${(e) => setEdit({ ...edit, after: e.target.value })} placeholder="unit ids, comma separated; ~id: only once it ended" /></label>
          <label class="short">Time budget in minutes<input type="number" min="15" max="240" value=${edit.budgetMin} onInput=${(e) => setEdit({ ...edit, budgetMin: e.target.value })} /></label>
          <button class="btn go">Save unit</button>
        </form>`
      : html`${rows.length ? html`<dl class="pad">${rows.map(([k, v]) => html`<div key=${k}><dt>${k}</dt><dd>${v}</dd></div>`)}</dl>` : null}
          ${u.state !== 'queued' ? html`<${Live} repo=${repo} id=${id} state=${u.state} agent=${u.agent} />` : null}
          <${OrderSection} u=${u} repo=${repo} act=${act} />
          ${u.planId ? html`<p class="pad"><a class="planlink" href=${`#/plans/${encodeURIComponent(u.planId)}`}>Open the plan: ${u.planTitle}</a></p>` : null}
          <${Fold} name="Must do" n=${u.must?.length || 0} open=${['queued', 'running'].includes(u.state)}>${() => html`<ul class="must"><${Some} items=${u.must} max=${5} each=${(m) => html`<li>${inline(m.replace(/\s*\[§.*\]$/, ''))}</li>`} /></ul>`}<//>
          <${Fold} name="Commits" n=${u.commits.length} open=${u.state !== 'landed'}>${() => html`<ul class="commits">${u.commits.map(([sha, t]) => html`<li><code>${sha}</code> ${t}</li>`)}</ul>`}<//>
          <${Fold} name="Done when" n=${u.done ? 1 : 0} plain>${() => html`<div class="md">${markdown(u.done)}</div>`}<//>
          <${Fold} name="Brief" n=${u.brief ? 1 : 0} plain>${() => html`<div class="md">${markdown(u.brief)}</div>`}<//>
          <${Fold} name="May edit" n=${u.edits?.length || 0}>${() => html`<ul class="paths">${u.edits.map((e) => html`<li><code>${e}</code></li>`)}</ul>`}<//>`}
  <//>`;
}

/** Put the queue in order, with an optional word on how. */
function ArrangeForm({ s, repo, act }) {
  const [note, setNote] = useState('');
  if (arranging(s, repo)) return html`<p class="pad hint">The queue is being put in order. It shows on the board in a few minutes.</p>`;
  return html`<form class="pad arrangeform" onSubmit=${(e) => { e.preventDefault(); act('/api/arrange', { repo, note }).then(() => setNote(''), () => {}); }}>
    <input aria-label="How to order it (optional)" placeholder="Put in order, e.g. backend before the desk (optional)" value=${note} onInput=${(e) => setNote(e.target.value)} />
    <button class="btn">Put the queue in order</button>
  </form>`;
}

/** What a project's tests usually take, per stage (parts of a split suite folded away), from its last runs. */
function TestTimes({ d }) {
  const all = Object.entries(d.stages);
  const whole = all.filter(([n]) => !all.some(([m]) => n.startsWith(`${m}/`)));
  const row = ([n, x]) => html`<tr key=${n}><th scope="row">${n}</th><td>${span(x.median)}</td><td>${span(x.p90)}</td><td>${span(x.last)}</td><td>${x.n}</td></tr>`;
  const parts = all.length - whole.length;
  return html`<div class="scrollx"><table class="ttimes"><thead><tr><th>Stage</th><th>Usual</th><th>Slow</th><th>Last</th><th>Runs</th></tr></thead>
    <tbody>${whole.sort((a, b) => b[1].median - a[1].median).map(row)}</tbody>
    ${d.whole ? html`<tfoot><tr><th scope="row">Whole run</th><td>${span(d.whole.median)}</td><td>${span(d.whole.p90)}</td><td>${span(d.whole.last)}</td><td>${d.whole.n}</td></tr></tfoot>` : null}</table></div>
    ${parts ? html`<details><summary>${n_(parts, 'part')} of split suites</summary><div class="scrollx"><table class="ttimes"><tbody>${all.filter((e) => !whole.includes(e)).sort((a, b) => b[1].median - a[1].median).map(row)}</tbody></table></div></details>` : null}
    <p class="hint">Usual is the median, slow is the slowest one in ten, from the last ${n_(d.runs, 'run')}${d.since ? ` since ${when(d.since)}` : ''}. Runs the pass cache answered or the Mac interrupted do not count.</p>`;
}

const RESULT = { pass: 'passed', cached: 'passed before', fail: 'failed', timeout: 'ran out of time', slept: 'the Mac slept', overloaded: 'the Mac was too busy' };
function ProjectDrawer({ s, repo, act, show }) {
  const r = s.repos.find((x) => x.name === repo);
  const { data } = useLoad('/api/project', { repo }, `${r?.gate.lastRun?.at}`);
  if (!r) return html`<${Drawer} title="Not found" sub="Project"><p class="pad">There is no project ${repo}.</p><//>`;
  const save = (patch, text = null) => act('/api/project', { repo, patch }, text);
  const cur = s.runner.current?.repo === repo ? s.runner.current : null;
  const t = cur && s.live?.tests;
  const rec = data?.record;
  const fine = rec?.stages.filter((x) => ['pass', 'cached'].includes(x.status)) || [];
  const ready = r.stand?.green || 0;
  return html`<${Drawer} title=${repo} sub=${laneState(r, s)[0]}>
    <div class="acts pad">
      ${ready && r.release !== 'hold' ? html`<${Act} kind="go" ask=${`Release ${n_(ready, 'change')}?`} run=${() => act('/api/release', { repo })}>Release to main<//>` : null}
      ${r.hasTests ? html`<${Act} disabled=${Boolean(cur)} run=${() => act('/api/test', { repo, on: !r.tested })}>${cur ? 'Being tested' : r.tested ? 'Test now' : 'Turn tests on and test'}<//>` : null}
      ${r.fixing ? html`<button type="button" class="btn" onClick=${() => show('fix', { repo })}><${Bars} /> Being fixed${r.fixing.tests?.length ? `: ${n_(r.fixing.tests.length, 'test')}` : ''}</button>` : html`<button type="button" class="btn" onClick=${() => show('fix', { repo })}>${fixLabel(r)}</button>`}
      <button type="button" class="btn" onClick=${open(`#/plans?repo=${encodeURIComponent(repo)}`)}>Its plans</button>
      <a class="btn" href=${link('queue', repo)}>Queue</a><a class="btn" href=${link('landed', repo)}>Landed</a>
      ${r.stuck ? html`<a class="btn" href=${link('stuck', repo)}>${r.stuck} did not land</a>` : null}
    </div>
    ${r.waves ? html`<section class="pad"><h3>Waves</h3><${WavesStrip} r=${r} act=${act} pick=${(n) => { location.hash = link('queue', repo); }} /></section>` : null}
    ${(r.counts.queued || 0) > 1 ? html`<${ArrangeForm} s=${s} repo=${repo} act=${act} />` : null}
    ${r.stand ? html`<p class="pad next">${cap(r.stand.next.replace(/\s*\((or )?crew [^)]*\)/g, '').replace(/^(\d+) ([a-z ]*)land\(s\)/, (m, k, w) => `${k} ${w}${k === '1' ? 'land' : 'lands'}`).replaceAll('<repo>', repo))}.</p>` : null}
    <section class="pad sets two">
      <div class="set"><span>Units at once</span><${Stepper} label="Units at once" value=${r.width} onChange=${(v) => save({ width: v })} /></div>
      <div class="set"><span>While others are tested</span><${Stepper} label="Units while another project is tested" value=${r.testWidth ?? r.width} onChange=${(v) => save({ testWidth: v })} /></div>
      <div class="set" title="When the queue is empty, crew looks for work that is written down in the project"><span>Finds its own work</span><${Switch} on=${r.auto} label="Finds its own work" onChange=${(v) => save({ auto: v })} /></div>
      ${r.hasTests ? html`<div class="set" title="Off: work still lands, but nothing is tested or released"><span>Tests</span><${Switch} on=${r.tested} label="Automatic tests" onChange=${setTests(act, r)} /></div>` : null}
      <div class="set" title="Work lands in numbered waves, each on its own branch. A closed wave is tested and released on its own; a red one holds up only itself."><span>Land in waves</span><${Switch} on=${Boolean(r.waves)} label="Land in waves" onChange=${(v) => save({ waves: v })} /></div>
      ${r.waves ? null : html`<div class="set" title=${`Fix ${r.lane} on its own; new work lands in a fresh lane`}><span>Repair ${r.lane} apart</span><${Switch} on=${Boolean(r.stabilize)} label="Repair lane" onChange=${(v) => act('/api/stabilize', { repo, on: v })} /></div>`}
      ${r.widthSet || r.testWidth != null ? html`<button type="button" class="text" onClick=${() => save({ width: null, testWidth: null }, `${repo} uses the widths from its project file`)}>Use the widths in its project file</button>` : null}
    </section>
    ${cur
      ? html`<section class="pad"><h3>Testing now</h3>
          <p>${cur.stage || 'Getting ready'}${t?.progress != null ? `, ${t.progress}%` : ''}</p>
          ${t?.failed?.length ? html`<ul class="tests">${t.failed.slice(0, 12).map((f) => html`<li class="bad">${f}</li>`)}</ul>` : null}
          ${t?.running?.length || t?.recent?.length ? html`<ul class="tests">${t.running.slice(-5).map((f) => html`<li class="now">${f}</li>`)}${t.recent.filter((x) => x.status !== 'fail').slice(0, 8).map((x) => html`<li class=${x.status}>${x.name}</li>`)}</ul>` : null}
          ${s.live?.tail ? html`<details><summary>Output</summary><pre>${s.live.tail.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')}</pre></details>` : null}
        </section>`
      : null}
    ${!data && r.hasTests ? html`<div class="pad"><${Waiting} lines=${3}>Reading the last test<//></div>` : null}
    ${rec ? html`<section class="pad"><h3>Last test, ${ago(rec.at)}</h3>
        ${fine.length ? html`<p class="fine passed"><i class="mark main"><${Tick} /></i> ${fine.map((x) => x.name).join(', ')} passed</p>` : null}
        <ul class="steps">${rec.stages.filter((x) => !fine.includes(x)).map((x) => html`<li key=${x.name} class="bad"><b>${x.name}</b><span>${RESULT[x.status] || x.status}${x.ms ? `, ${span(x.ms)}` : ''}${x.blocking ? '' : ', does not block a release'}</span>
          ${x.failures.length ? html`<ul class="tests"><${Some} items=${x.failures} max=${5} each=${(f) => html`<li class=${`bad ${fixingSet(r).has(f) ? 'on' : ''}`} title=${fixingSet(r).has(f) ? 'A fix unit works on this one now' : null}>${f}</li>`} /></ul>` : null}
          ${x.tail ? html`<details><summary>Last lines of the output</summary><pre>${x.tail}</pre></details>` : null}</li>`)}</ul></section>` : null}
    ${r.durations?.runs ? html`<section class="pad"><h3>How long the tests take</h3><${TestTimes} d=${r.durations} /></section>` : null}
    <section class="pad"><h3>Landed, not in main yet</h3>
      <p class="hint">Finished work collects on the branch <code>${landLane(r)}</code> until it is tested and released.${r.stabilize && r.waves ? html` <code>${r.stabilize.lane}</code> is the closed wave: it is tested and released on its own.` : r.stabilize ? html` <code>${r.stabilize.lane}</code> is the earlier one: its tests failed, so it waits for a fix.` : null}</p>
      <ul class="lands"><${Some} items=${r.lands.slice(0, 6)} max=${6} each=${(l) => html`<li key=${l.sha}><${Mark} where=${l.where} /><div><b>${l.unit ? html`<a href=${link('unit', repo, l.unit)}>${titled(l)}</a>` : titled(l)}</b><span>${when(l.at)} · ${WHERE[l.where]} · ${FROM[l.source] || l.source} · <code>${l.sha.slice(0, 7)}</code></span></div></li>`} /></ul>
      ${r.lands.length ? html`<p><a href=${link('landed', repo)}>Open all →</a></p>` : html`<p class="none">Everything is in main.</p>`}
    </section>
    <section class="pad danger-zone"><${Act} small ask=${`Take ${repo} off crew?`} run=${() => act('/api/project-remove', { repo }).then(() => { location.hash = '#/'; })}>Take off crew<//><span class="hint">Its folder and work stay.</span></section>
  <//>`;
}

/* ---------- waves: numbered batches of work, each on its own branch ---------- */

const WAVE_SAYS = { open: 'open: new work lands here', closed: 'closed: tested and released on its own', planned: 'planned: opens when the open one closes', released: 'in main', folded: 'went on in the next wave' };
const openOf = (r) => r?.waves?.find((w) => w.state === 'open') || null;
/** The waves of a project as a strip: each wave a chip with its branch, its test verdict and its units; the open one can be closed. */
function WavesStrip({ r, act, pick, on }) {
  if (!r.waves?.length) return null;
  const open = openOf(r);
  const closed = r.waves.find((w) => w.state === 'closed');
  const ran = (w) => Object.entries(w.units || {}).reduce((m, [, v]) => m + v, 0);
  return html`<div class="waves" role="group" aria-label="Waves">
    ${r.waves.map((w) => html`<button type="button" key=${w.n} class=${`wave ${w.state} ${w.gate || ''}`} aria-pressed=${on === w.n ? 'true' : 'false'} title=${`Wave ${w.n}${w.title ? `, ${w.title}` : ''}: ${WAVE_SAYS[w.state]}${w.lane ? ` (${w.lane})` : ''}${w.gate ? `, tests ${w.gate}` : ''}`} onClick=${() => pick?.(on === w.n ? null : w.n)}>
      <b>W${w.n}</b><span>${w.title || (w.state === 'open' ? 'open' : w.state === 'planned' ? 'planned' : w.state === 'closed' ? (w.gate === 'red' ? 'red, being fixed' : w.gate === 'testing' ? 'testing' : 'closed') : w.state === 'released' ? 'in main' : 'folded')}</span>${ran(w) ? html`<em>${ran(w)}</em>` : null}${w.state === 'closed' || w.state === 'open' ? html`<i class=${w.gate === 'testing' ? 'c5' : ''}></i>` : null}</button>`)}
    ${open && !closed ? html`<${Act} small title=${`Wave ${open.n} freezes: only fixes land in it, it is tested first and goes to main on its own. New work lands in wave ${open.n + 1}, on a fresh branch.`} ask=${`Close wave ${open.n}?`} run=${() => act('/api/wave', { repo: r.name, action: 'close' })}>Close wave ${open.n}<//>` : closed ? html`<span class="hint">Wave ${closed.n} has to reach main before the next one closes.</span>` : null}
  </div>`;
}

/* ---------- one project's queue, and everything it landed ---------- */

function LaneHead({ s, r, kind }) {
  return html`<header class="lanehead">
    <div class="pick-project">${s.repos.map((x) => html`<a key=${x.name} href=${link(kind, x.name)} aria-current=${x.name === r.name ? 'page' : null}><${RepoTag} name=${x.name} /></a>`)}</div>
    <div class="tabs"><a href=${link('queue', r.name)} aria-current=${kind === 'queue' ? 'page' : null}>Queued <em>${r.counts.queued || 0}</em></a><a href=${link('landed', r.name)} aria-current=${kind === 'landed' ? 'page' : null}>Landed <em>${r.stand?.unreleased ?? ''}</em></a></div>
    <${Flow} r=${r} />
  </header>`;
}

function QueuePage({ s, repo, act, show }) {
  const r = s.repos.find((x) => x.name === repo);
  const [q, setQ] = useState('');
  const [over, setOver] = useState(null);
  const [sel, setSel] = useState(() => new Set());
  const [wave, setWave] = useState(null);
  if (!r) return html`<div class="empty"><h1>No project ${repo}</h1></div>`;
  const open = openOf(r);
  const waveOf = (u) => u.wave ?? (open && !isLater(u) ? open.n : null);
  const all = r.units.filter((u) => u.state === 'queued');
  const hit = (u) => `${u.id} ${u.scope} ${u.about || ''}`.toLowerCase().includes(q.toLowerCase().trim()) && (wave == null || waveOf(u) === wave);
  const list = all.filter((u) => !isAgy(u) && !isLater(u) && hit(u));
  const later = all.filter((u) => !isAgy(u) && isLater(u) && hit(u));
  const agy = all.filter((u) => isAgy(u) && hit(u));
  const picked = all.filter((u) => sel.has(u.id));
  const pickedLater = picked.filter(isLater);
  const pickedNow = picked.filter((u) => !isLater(u));
  const flip = (id) => setSel((x) => {
    const n = new Set(x);
    if (!n.delete(id)) n.add(id);
    return n;
  });
  const pickAll = (us, on) => setSel((x) => {
    const n = new Set(x);
    for (const u of us) on ? n.add(u.id) : n.delete(u.id);
    return n;
  });
  const shelf = (ids, action) => act('/api/backlog', { repo: r.name, ids, action }).then(() => setSel(new Set()));
  const drop = (before) => (e) => {
    e.preventDefault();
    setOver(null);
    const d = dragged;
    dragged = null;
    if (d?.repo === r.name && d.id !== before) act('/api/unit', { repo: r.name, id: d.id, action: 'move', before }, null).catch(() => {});
  };
  const row = (u) => {
    const moves = !isAgy(u) && !isLater(u);
    return html`<li key=${u.id} class=${`${isAgy(u) ? 'agy' : ''} ${isLater(u) ? 'later' : ''} ${over === u.id ? 'over' : ''} ${sel.has(u.id) ? 'picked' : ''}`} draggable=${String(moves)}
      onDragStart=${(e) => { dragged = { repo: r.name, id: u.id }; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', u.id); }}
      onDragEnd=${() => { dragged = null; setOver(null); }} onDragOver=${(e) => { if (dragged?.repo === r.name && moves) { e.preventDefault(); setOver(u.id); } }} onDrop=${moves ? drop(u.id) : null}>
      <span class="n">${isAgy(u) ? html`<${AgyMark} short />` : html`<label class="pick" title="Pick"><input type="checkbox" checked=${sel.has(u.id)} onChange=${() => flip(u.id)} aria-label=${`Pick ${u.scope || u.id}`} /><i>${isLater(u) ? '·' : u.pos ?? ''}</i></label>`}</span>
      <a href=${link('unit', r.name, u.id)} title=${u.scope || u.id}><b>${titled(u)}</b>${u.about ? html`<span>${u.about}</span>` : null}</a>
      <span class="m">${r.waves && u.wave != null && u.wave !== open?.n ? html`<span class="wtag">W${u.wave}</span> ` : null}${isAgy(u) ? 'Antigravity only' : isLater(u) ? html`<${LaterMark} short />` : u.waits ? `waits for ${u.waits.replace(/^after /, '')}` : u.wave != null && open && u.wave > open.n ? `after wave ${u.wave - 1}` : 'ready'}</span><span class="m">${isAgy(u) ? '' : model(u)}</span></li>`;
  };
  const head = (us, name, extra) => html`<h2 class="qhead"><label class="pick"><input type="checkbox" checked=${us.length > 0 && us.every((u) => sel.has(u.id))} onChange=${(e) => pickAll(us, e.target.checked)} aria-label=${`Pick all ${name}`} /></label>${name} <em>${us.length}</em>${extra}</h2>`;
  return html`<div class="lanepage"><${LaneHead} s=${s} r=${r} kind="queue" />
    <${WavesStrip} r=${r} act=${act} pick=${setWave} on=${wave} />
    <div class="tools"><input type="search" aria-label="Find a unit" placeholder="Find a unit" value=${q} onInput=${(e) => setQ(e.target.value)} />${list.length > 1 ? (arranging(s, r.name) ? html`<span class="hint"><${Bars} /> Sorting…</span>` : html`<${Act} kind="go" run=${() => act('/api/arrange', { repo: r.name })}>Put in order<//>`) : null}<button type="button" class="btn" onClick=${addPlan(r.name)}>Add plan</button></div>
    ${list.length > 1 || later.length ? head(list, 'In line') : null}
    ${list.length ? html`<ol class="units">${list.map(row)}</ol>` : html`<p class="none">${q ? 'No unit matches that.' : 'Nothing queued for Claude.'}</p>`}
    ${later.length ? html`${head(later, 'Backlog', html`<span class="hint">Worth doing some day. crew starts none of these until you queue them.</span>`)}<ol class="units later">${later.map(row)}</ol>` : null}
    ${agy.length ? html`<h2 class="agy-head"><${AgyMark} /> ${agy.length}</h2><ol class="units">${agy.map(row)}</ol>` : null}
    ${picked.length ? html`<div class="selbar" role="toolbar" aria-label="With the picked units"><b>${n_(picked.length, 'unit')} picked</b>
      ${pickedLater.length ? html`<${Act} small kind="go" run=${() => shelf(pickedLater.map((u) => u.id), 'run')}>Queue first${pickedNow.length ? ` (${pickedLater.length})` : ''}<//><${Act} small run=${() => shelf(pickedLater.map((u) => u.id), 'queue')}>Queue at the end<//>` : null}
      ${pickedNow.length ? html`<${Act} small run=${() => shelf(pickedNow.map((u) => u.id), 'park')}>To the backlog${pickedLater.length ? ` (${pickedNow.length})` : ''}<//>` : null}
      ${r.waves ? html`<span class="sep"></span><${Act} small title="They start once the open wave is closed, on its own branch" run=${() => act('/api/wave', { repo: r.name, action: 'plan', ids: picked.map((u) => u.id) }).then(() => setSel(new Set()))}>Next wave<//>
        ${picked.some((u) => u.wave != null || isLater(u)) ? html`<${Act} small title="They start in the wave that is open now" run=${() => act('/api/wave', { repo: r.name, action: 'assign', n: null, ids: picked.map((u) => u.id) }).then(() => setSel(new Set()))}>Into wave ${open?.n ?? 'now'}<//>` : null}` : null}
      <button type="button" class="btn small text" onClick=${() => setSel(new Set())}>Clear</button></div>` : null}
  </div>`;
}

const STAGES = { all: 'All', in: 'Not tested', bad: 'Broke tests', held: 'Held by red', tested: 'Tested', main: 'In main' };
function LandedPage({ s, repo, act }) {
  const r = s.repos.find((x) => x.name === repo);
  const [q, setQ] = useState('');
  const [stage, setStage] = useState('all');
  const [max, setMax] = useState(150);
  const { data, error } = useLoad('/api/landed', { repo }, `${r?.stand?.unreleased}${r?.head}${r?.main}${r?.gate.lastRun?.at}`);
  if (!r) return html`<div class="empty"><h1>No project ${repo}</h1></div>`;
  const group = (l) => (markOf(l.where) === 'testing' ? 'in' : markOf(l.where));
  const found = (data?.lands || []).filter((l) => `${l.title} ${l.unit || ''} ${l.sha}`.toLowerCase().includes(q.toLowerCase().trim()));
  const n = { all: found.length };
  for (const l of found) n[group(l)] = (n[group(l)] || 0) + 1;
  const list = found.filter((l) => stage === 'all' || group(l) === stage);
  const days = [];
  for (const l of list.slice(0, max)) {
    const d = new Date(l.at).toDateString();
    if (days.at(-1)?.d !== d) days.push({ d, at: l.at, lands: [] });
    days.at(-1).lands.push(l);
  }
  const ready = r.stand?.green || 0;
  return html`<div class="lanepage"><${LaneHead} s=${s} r=${r} kind="landed" />
    <div class="tools"><input type="search" aria-label="Find a unit" placeholder="Find a unit" value=${q} onInput=${(e) => { setQ(e.target.value); setMax(150); }} />
      <div class="seg" role="radiogroup" aria-label="How far">${Object.entries(STAGES).filter(([k]) => k === 'all' || n[k] || stage === k).map(([k, v]) => html`<button type="button" role="radio" key=${k} aria-checked=${String(stage === k)} onClick=${() => { setStage(k); setMax(150); }}>${v} <em>${n[k] || 0}</em></button>`)}</div>
      ${ready && r.release !== 'hold' ? html`<${Act} kind="go" ask=${`Release ${ready} to main?`} run=${() => act('/api/release', { repo })}>Release ${ready} to main<//>` : null}
      <${Legend} lane=${data?.lane} /></div>
    ${error ? html`<p class="warnline">${error}</p>` : !data ? html`<${Waiting} lines=${8}>Reading the lane<//>` : !list.length ? html`<p class="none">${found.length ? 'Nothing at this stage.' : q ? 'No unit matches that.' : 'Nothing has landed yet.'}</p>` : days.map((g) => html`<section key=${g.d}><h2 class="day">${sameDay(g.at) ? 'Today' : new Date(g.at).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })} <em>${g.lands.length}</em></h2>
      <ol class="units">${g.lands.map((l) => html`<li key=${l.sha}><span class="n"><${Mark} where=${l.where} /></span>${l.unit ? html`<a href=${link('unit', repo, l.unit)}><b title=${l.title}>${titled(l)}</b></a>` : html`<span class="a"><b>${titled(l)}</b></span>`}<span class="m">${WHERE[l.where]}</span><span class="m">${clock(l.at)} · ${FROM[l.source] || l.source} · <code>${l.sha.slice(0, 7)}</code></span></li>`)}</ol></section>`)}
    ${list.length > max ? html`<button type="button" class="more" onClick=${() => setMax(max + 300)}>Show ${Math.min(300, list.length - max)} more of ${list.length}</button>` : null}
  </div>`;
}

/* ---------- needs you: everything that waits for a click, across projects ---------- */

function NeedsPage({ s, act, clear, at, show }) {
  const ref = useRef();
  useEffect(() => { ref.current?.querySelector('.hit')?.scrollIntoView({ block: 'center' }); }, [at, Boolean(clear)]);
  // every item that waits for a click, ranked by how much it blocks: questions and red tests first, tidying last
  const block = [], decide = [], tidy = [];
  const hit = new Set();
  const row = (list, r, key, cls, title, detail, button) => {
    const first = at === r.name && !hit.has(r.name);
    if (first) hit.add(r.name);
    list.push(html`<li key=${`${r.name}:${key}`} class=${`todo ${cls} ${first ? 'hit' : ''}`} style=${`--proj:${projColor(r.name)}`}>
      <div><p class="what"><b>${title}</b><${RepoTag} name=${r.name} href=${link('project', r.name)} /></p>${detail}</div>${button}</li>`);
  };
  for (const r of s.repos) {
    const g = r.gate;
    const red = stuck(r).some((u) => u.lane);
    const broke = redTests(g);
    const asks = (s.asks || []).filter((a) => a.repo === r.name);
    const bad = badUnits(r).filter((u) => !isAgy(u)).sort((a, b) => new Date(b.endedAt) - new Date(a.endedAt));
    const all = r.stuck ?? bad.length;
    const ready = r.release !== 'hold' ? r.stand?.green || 0 : 0;
    const c = clear?.[r.name];
    for (const a of asks) row(block, r, `ask-${a.id}`, 'ask', 'Answer a question', html`<p>${a.scope || a.unit} is waiting for you.</p>`, html`<a class="btn small go" href=${link('unit', r.name, a.unit)}>Answer</a>`);
    if (red) row(block, r, 'red', 'red', `Tests are red in ${g.lastRed.stage}`,
      html`<p>${r.fixing ? 'A fix is under way. ' : ''}${g.firstBad ? `Broken since ${g.firstBad.land.replace(/^worktree-/, '')}.` : `Red ${ago(g.lastRed.at)}, cause not found yet.`}</p>${broke.length ? html`<ul class="tests"><${Some} items=${broke} max=${3} each=${(f) => html`<li class=${`bad ${fixingSet(r).has(f) ? 'on' : ''}`}>${f}</li>`} /></ul>` : null}`,
      html`<button type="button" class=${`btn small ${r.fixing ? '' : 'go'}`} onClick=${() => show('fix', { repo: r.name })}>${r.fixing ? 'See the fix' : r.fixAfter ? 'Fix waits for the run' : 'Fix it'}</button>`);
    if (ready) row(decide, r, 'ready', 'ready', `Release ${n_(ready, 'tested change')}`, html`<p>Green, not in main yet.</p>`, html`<${Act} small kind="go" ask=${`Release ${ready} to main?`} run=${() => act('/api/release', { repo: r.name })}>Release<//>`);
    if (all) row(decide, r, 'stuck', 'stuck', `${n_(all, 'unit')} did not land`,
      html`<ul class="plainlist"><${Some} items=${bad} max=${3} each=${(u) => html`<li key=${u.id}><a href=${link('unit', r.name, u.id)}>${u.scope || u.id}</a>${isFlagged(u) ? html`<${FlagBadge} short />` : null}<span>${u.result || STATE[u.state]}</span></li>`} /></ul>`,
      html`<a class="btn small" href=${link('stuck', r.name)}>Sort them out</a>`);
    if (clearN(c)) row(tidy, r, 'clear', 'tidy', `Clear ${clearParts(c).join(', ')}`,
      html`<${Fold} name="What gets cleared (nothing is lost)" n=${clearN(c)}>${() => html`<ul class="plainlist">
        <${Some} items=${c.units} max=${5} each=${(u) => html`<li key=${u.id}><a href=${link('unit', r.name, u.id)}>${u.scope}</a><span>${u.why}</span></li>`} />
        <${Some} items=${c.sessions} max=${5} each=${(x) => html`<li key=${x.id}>${x.name}<span>agent${x.idleMin != null ? `, idle ${age(x.idleMin)}` : ''}</span></li>`} />
        <${Some} items=${c.folders} max=${5} each=${(f) => html`<li key=${f.path}><code>${f.path.split('/').at(-1)}</code><span>folder</span></li>`} />
      </ul>`}<//>`,
      html`<${Act} small ask=${`Clear ${clearN(c)}?`} run=${clearAll(act, r.name, c)}>Clear<//>`);
  }
  const n = block.length + decide.length;
  const busy = new Set([...block, ...decide, ...tidy].map((x) => x.key.split(':')[0]));
  const quiet = s.repos.filter((r) => !busy.has(r.name));
  const tier = (cls, name, sub, list) => (list.length ? html`<section class=${`tier ${cls}`}><h2>${name} <em>${list.length}</em><span>${sub}</span></h2><ol class="todos">${list}</ol></section>` : null);
  return html`<div class="needspage" ref=${ref}>
    <h1>${n ? `${n} ${n === 1 ? 'thing needs' : 'things need'} you` : 'Nothing needs you'}</h1>
    ${tier('block', 'Blocking', 'work waits until you act', block)}
    ${tier('decide', 'Your call', 'nothing breaks if it waits', decide)}
    ${tier('tidy', 'Tidy up', 'frees disk and agents, nothing is lost', tidy)}
    ${!clear ? html`<p class="hint"><${Bars} /> Looking for what can be cleared</p>` : null}
    ${quiet.length ? html`<p class="none">All quiet: ${quiet.map((r) => html`<${RepoTag} key=${r.name} name=${r.name} href=${link('project', r.name)} />`)}</p>` : null}
  </div>`;
}

/* ---------- add a project ---------- */

function AddProject({ act, first }) {
  const [on, setOn] = useState(Boolean(first));
  const [path, setPath] = useState('');
  const [list, setList] = useState(null);
  const [x, setX] = useState(null); // what crew found in the folder
  const [err, setErr] = useState('');
  useEffect(() => { if (on && !list) get('/api/folders', {}, { quiet: true }).then((d) => setList(d.folders), () => setList([])); }, [on]);
  useEffect(() => {
    setX(null);
    setErr('');
    if (!/^[~/]./.test(path)) return;
    let live = true;
    const t = setTimeout(() => get('/api/folder', { path }, { quiet: true }).then((d) => live && setX(d), (e) => live && setErr(e.message)), 300);
    return () => { live = false; clearTimeout(t); };
  }, [path]);
  if (!on) return html`<button type="button" class="btn addbtn" onClick=${() => setOn(true)}>+ Add a project</button>`;
  const words = path.startsWith('/') || path.startsWith('~') ? '' : path.toLowerCase();
  const some = (list || []).filter((f) => f.name.toLowerCase().includes(words));
  const tests = x?.checks.gate.map((c) => c.name).join(', ');
  return html`<section class="addproject" aria-label="Add a project">
    <div class="tools"><input autofocus aria-label="Folder" placeholder="Find a folder, or paste a path like ~/Code/app" value=${path} onInput=${(e) => setPath(e.target.value)} />${first ? null : html`<button type="button" class="btn" onClick=${() => { setOn(false); setPath(''); }}>Cancel</button>`}</div>
    ${x ? html`<div class="found"><p><b>${x.name}</b> <span class="hint">${x.path}</span></p>
        ${x.known ? html`<p class="warnline">Already in crew.</p>` : html`<ul class="must">
          <li>Work lands in <b>${x.lane}</b>${x.laneExists ? '' : ' (crew creates this branch)'}, then goes to <b>main</b></li>
          <li>${tests ? html`Tests: <b>${tests}</b>` : 'No tests found. You can add them later.'}</li>
          <li>${x.hasConfig ? 'Uses its own .claude/project.json' : 'crew writes .claude/project.json. Commit it when you are happy with it.'}</li>
        </ul><${Act} kind="go" run=${() => act('/api/project-add', { path: x.path }).then(() => { setOn(false); setPath(''); setList(null); })}>Add ${x.name}<//>`}</div>`
      : err ? html`<p class="warnline">${cap(err)}</p>`
      : !list ? html`<p class="hint"><${Bars} /> Looking next to your projects</p>`
      : html`<div class="folders">${some.slice(0, 24).map((f) => html`<button type="button" key=${f.path} title=${f.path} onClick=${() => setPath(f.path)}>${f.name}</button>`)}${some.length > 24 ? html`<span class="hint">and ${some.length - 24} more: type to find one</span>` : !some.length ? html`<span class="hint">No folder matches. Paste its full path.</span>` : null}</div>`}
  </section>`;
}

/* ---------- plans ---------- */

const PSTATE = { cutting: 'Being cut into units', queued: 'Queued', working: 'In progress', stuck: 'Needs you', new: 'Not started', done: 'Done' };
const GROUPS = [['In progress', ['cutting', 'stuck', 'working', 'queued']], ['Not started', ['new']], ['Done', ['done']]];
const BUILT = { landed: ['Built', 'ok'], partly: ['Partly built', 'some'], missing: ['Not built', 'bad'], outdated: ['Out of date', ''], 'no-work': ['Only notes', ''], 'no-project': ['No project fits', ''] };
const Built = ({ p }) => (p.check && BUILT[p.check.verdict] ? html`<em class=${`built ${BUILT[p.check.verdict][1]}`}>${p.check.verdict === 'landed' ? html`<${Tick} />` : null}${BUILT[p.check.verdict][0]}</em>` : null);
const AT_ONCE = 10; // plans one check looks at
const ORIGIN = { claude: 'plan mode', crew: 'written in crew', repo: 'committed in the project', folder: 'your folder' };

function Plans({ s, id, query, act, show }) {
  const [list, setList] = useState(null);
  const [error, setError] = useState(null);
  const [q, setQ] = useState('');
  const [repo, setRepo] = useState(query.get('repo') || '');
  const [n, setN] = useState(0);
  const box = useRef();
  const pulse = JSON.stringify([s.jobs.map((j) => [j.id, j.done]), s.repos.map((r) => r.counts)]);
  useEffect(() => {
    get('/api/plans', {}, { quiet: true }).then((d) => { setList(d.plans); setError(null); }, (e) => setError(e.message));
  }, [pulse, n, id]);
  useEffect(() => {
    const t = setInterval(() => setN((x) => x + 1), 15_000);
    const slash = (e) => { if (e.key === '/' && !/INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) { e.preventDefault(); box.current?.focus(); } };
    addEventListener('keydown', slash);
    return () => { clearInterval(t); removeEventListener('keydown', slash); };
  }, []);
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = (list || []).filter((p) => (!repo || (repo === '-' ? !p.repo : p.repo === repo)) && words.every((w) => `${p.title} ${p.shown} ${p.repo || ''}`.toLowerCase().includes(w)));
  const here = shown.filter((p) => !p.hidden);
  const unchecked = here.filter((p) => !p.check && ['new', 'stuck'].includes(p.status));
  const finished = here.filter((p) => p.check?.verdict === 'landed' && p.status !== 'working');
  const checking = live(s).find((j) => j.kind === 'check');
  const again = () => setN((x) => x + 1);
  const adding = query.has('add');
  return html`<div class=${`plans ${id || adding ? 'reading' : ''}`}>
    <section class="shelf" aria-label="All plans">
      <div class="shelfhead"><h1>Plans</h1><a class=${`btn small ${adding ? '' : 'go'}`} href="#/plans?add" aria-current=${adding ? 'page' : null}>+ Add plan</a></div>
      <div class="find">
        <input ref=${box} type="search" placeholder="Find a plan" aria-label="Find a plan" value=${q} onInput=${(e) => setQ(e.target.value)} />
        <select aria-label="Project" value=${repo} onChange=${(e) => setRepo(e.target.value)}><option value="">All projects</option>${s.repos.map((r) => html`<option value=${r.name}>${r.name}</option>`)}<option value="-">No project yet</option></select>
      </div>
      ${error ? html`<p class="none">${error}</p>` : !list ? html`<${Waiting} lines=${6}>Reading your plans<//>` : null}
      ${list ? html`<div class="built-tools">${checking ? html`<p><${Bars} /> ${cap(checking.what)}</p>` : unchecked.length ? html`<${Act} small run=${() => act('/api/plan-check', { ids: unchecked.slice(0, AT_ONCE).map((p) => p.id) })} title="Claude reads them and looks in the code whether what they ask for is there">Did ${unchecked.length === 1 ? 'it' : `these ${Math.min(AT_ONCE, unchecked.length)}`} land?<//><span class="hint">${unchecked.length} not checked yet</span>` : null}${finished.length ? html`<${Act} small kind="go" ask=${`Remove ${finished.length} from the list?`} run=${() => act('/api/plan-hide', { ids: finished.map((p) => p.id) }).then(again)}>Remove ${finished.length} that ${finished.length === 1 ? 'is' : 'are'} built<//>` : null}</div>` : null}
      ${list && !shown.length ? html`<p class="none">${list.length ? 'No plan matches that.' : html`No plans yet. <button type="button" class="text" onClick=${addPlan()}>Add the first one</button>, or add a folder under Settings.`}</p>` : null}
      ${[...GROUPS, ['Removed', null]].map(([name, states]) => {
        const items = states ? here.filter((p) => states.includes(p.status)) : shown.filter((p) => p.hidden);
        return items.length ? html`<div key=${name} class="group"><h3>${name}<em>${items.length}</em></h3><${Some} key=${`${q}${repo}`} items=${items} max=${name === 'Removed' ? 0 : name === 'Done' ? 6 : 25} each=${(p) => html`<a key=${p.id} class=${`plan ${p.status === 'stuck' && ['landed', 'outdated'].includes(p.check?.verdict) ? '' : p.status}`} href=${`#/plans/${encodeURIComponent(p.id)}`} aria-current=${p.id === id ? 'true' : null}>
          <b>${p.title}<${Built} p=${p} /></b><span>${p.repo ? html`<${RepoTag} name=${p.repo} />` : 'no project yet, '}${[when(p.mtime), p.total ? `${p.units.landed || 0} of ${p.total} landed` : null, p.changed ? 'changed since it was queued' : null, p.uncovered ? `${n_(p.uncovered, 'section')} in no unit` : null].filter(Boolean).join(', ')}</span>
          ${p.total ? html`<i class="prog">${['landed', 'running', 'queued'].map((k) => (p.units[k] ? html`<u class=${k} style=${`flex:${p.units[k]}`}></u>` : null))}${p.total - (p.units.landed || 0) - (p.units.running || 0) - (p.units.queued || 0) > 0 ? html`<u class="bad" style=${`flex:${p.total - (p.units.landed || 0) - (p.units.running || 0) - (p.units.queued || 0)}`}></u>` : null}</i>` : null}</a>`} /></div>` : null;
      })}
    </section>
    <section class="reader" aria-label="Plan">${adding ? html`<${AddPlan} key=${query.get('add')} s=${s} act=${act} preset=${{ repo: query.get('add') || '' }} close=${open('#/plans')} />` : id ? html`<${Reader} key=${id} id=${id} s=${s} act=${act} pulse=${pulse} />` : html`<div class="empty"><h1>Pick a plan</h1><p>Read it, change it, and hand it to crew. Once it is queued, every section shows the units working on it.</p></div>`}</section>
  </div>`;
}

function Reader({ id, s, act, pulse }) {
  const [n, setN] = useState(0);
  const { data: p, error } = useLoad('/api/plan', { id }, `${pulse}${n}`);
  const { data: guess } = useLoad('/api/plan-project', { id }, '');
  const [draft, setDraft] = useState(null); // { text, mtime }
  const [repo, setRepo] = useState('');
  const dirty = draft && p && draft.text !== p.text;
  useEffect(() => {
    if (!dirty) return;
    const stay = (e) => e.preventDefault();
    addEventListener('beforeunload', stay);
    return () => removeEventListener('beforeunload', stay);
  }, [dirty]);
  const body = useMemo(
    // the first heading is the page title already; its line stays, so the sections keep their numbers
    () => p && markdown(p.text.replace(/^(\s*)#\s+.+$/m, (m, pad, at, all) => (all.slice(0, at).trim() ? m : pad)), { onHeading: (line) => {
      const on = p.parts.filter((u) => u.lines.includes(line));
      return on.length ? html`<span class="chips">${on.map((u) => html`<a key=${u.id} class=${`chip ${u.state}`} href=${link('unit', u.repo, u.id)} title=${u.scope}>${STATE[u.state] || u.state}${marks(u, true)}</a>`)}</span>` : null;
    } }),
    [p],
  );
  if (error) return html`<div class="empty"><h1>Not there</h1><p>${error}</p></div>`;
  if (!p) return html`<${Waiting} lines=${6}>Opening the plan<//>`;
  const target = repo || p.repo || guess?.repo || '';
  const loose = p.parts.filter((u) => !u.lines.length);
  const cutting = live(s).find((j) => j.paths.includes(p.path) && j.kind === 'cut');
  const save = async () => {
    await act('/api/plan', { id, text: draft.text, mtime: draft.mtime });
    setDraft(null);
    setN((x) => x + 1);
  };
  return html`<article>
    <header>
      <a class="back" href="#/plans">All plans</a>
      <h1>${p.title}</h1>
      <p>${p.hidden ? 'Removed from the list. ' : ''}${PSTATE[p.status]}${p.total ? `, ${p.units.landed || 0} of ${n_(p.total, 'unit')} landed` : ''}. ${cap(ORIGIN[p.where])}, last changed ${ago(p.mtime)}. <code>${p.shown}</code></p>
      ${p.error ? html`<p class="warnline">The last try to cut it failed: ${p.error}</p>` : null}
      ${p.changed ? html`<p class="warnline">You changed this plan after it was queued. Queue it again to bring the changes in.</p>` : null}
      <div class="acts">
        ${draft
          ? html`<${Act} kind="go" disabled=${!dirty} run=${save}>Save plan<//>${dirty ? html`<${Act} ask="Throw away your changes?" run=${async () => setDraft(null)}>Cancel<//>` : html`<button type="button" class="btn" onClick=${() => setDraft(null)}>Cancel</button>`}`
          : html`<label class="pick">For <select value=${target} disabled=${p.where === 'repo'} onChange=${(e) => setRepo(e.target.value)}><option value="" disabled>choose a project</option>${s.repos.map((r) => html`<option value=${r.name}>${r.name}</option>`)}</select></label>
              <${Act} kind="go" disabled=${!target || p.status === 'cutting'} run=${() => act('/api/queue-plan', { id, repo: target }).then(() => setN((x) => x + 1))}>${p.status === 'cutting' ? 'Being cut…' : p.total ? 'Queue again' : 'Add to queue'}<//>
              ${p.editable ? html`<button type="button" class="btn" onClick=${() => setDraft({ text: p.text, mtime: p.mtime })}>Edit</button>` : html`<span class="hint">Committed in ${p.repo}, so it is changed there.</span>`}`}
      </div>
      ${!draft && !cutting ? html`<${Standing} p=${p} s=${s} act=${act} repo=${target} again=${() => setN((x) => x + 1)} />` : null}
      ${cutting && !draft ? html`<${Job} j=${cutting} />` : null}
      ${p.cut && !draft ? html`<${Coverage} cut=${p.cut} parts=${p.parts} />` : null}
      ${loose.length && !draft ? html`<p class="loose">Units for the whole plan: <span class="chips">${loose.map((u) => html`<a key=${u.id} class=${`chip ${u.state}`} href=${link('unit', u.repo, u.id)} title=${STATE[u.state]}>${u.scope || u.id}${marks(u, true)}</a>`)}</span></p>` : null}
    </header>
    ${draft ? html`<textarea class="editor" aria-label="Plan text" spellcheck="false" value=${draft.text} onInput=${(e) => setDraft({ ...draft, text: e.target.value })} onKeyDown=${(e) => { if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); if (dirty) save().catch(() => {}); } }}></textarea>` : html`<div class="md">${body}</div>`}
  </article>`;
}

/** Did it land? What its units say, what Claude found in the code, and what to do next. */
function Standing({ p, s, act, repo, again }) {
  const c = p.check;
  const bad = p.parts.filter((u) => ['blocked', 'stalled', 'failed', 'skipped'].includes(u.state) && !u.fixedBy);
  const job = live(s).find((j) => j.kind === 'check');
  const writing = live(s).find((j) => j.kind === 'replan' && j.repo === repo);
  const open = p.parts.some((u) => ['queued', 'running'].includes(u.state));
  const landed = p.units.landed || 0;
  const word = c ? { landed: 'Yes, it is built.', partly: 'Partly.', missing: 'No, it is not there.', outdated: 'No, and the project went another way.', 'no-work': 'There is nothing to build in it.', 'no-project': 'It belongs to none of your projects.' }[c.verdict] : !p.total ? 'It was never queued, so crew has not worked on it.' : open ? `Not yet: ${landed} of ${n_(p.total, 'unit')} landed, the rest is on its way.` : bad.length ? `Not all of it: ${landed} of ${n_(p.total, 'unit')} landed.` : `Its units landed (${landed} of ${p.total}).`;
  const newPlan = c ? ['partly', 'missing', 'outdated'].includes(c.verdict) : bad.length > 0;
  return html`<section class=${`standing ${c ? BUILT[c.verdict]?.[1] : ''}`}><h3>Did it land? <span>${word}</span></h3>
    ${c ? html`<p>${inline(c.why)}</p>` : null}
    ${c?.left.length ? html`<ul class="must"><${Some} items=${c.left} max=${4} each=${(l) => html`<li>${inline(l)}</li>`} /></ul>` : null}
    ${!c && bad.length ? html`<ul class="must"><${Some} items=${bad} max=${4} each=${(u) => html`<li><a href=${link('unit', u.repo, u.id)}>${u.scope || u.id}</a>: ${u.result || STATE[u.state].toLowerCase()}</li>`} /></ul>` : null}
    <div class="acts">
      ${job ? html`<span class="hint"><${Bars} /> ${cap(job.what)}</span>` : html`<${Act} small run=${() => act('/api/plan-check', { ids: [p.id] })}>${c ? 'Check again' : 'Check the code'}<//>`}
      ${writing ? html`<span class="hint"><${Bars} /> Writing a new plan from what is left</span>` : newPlan && repo ? html`<${Act} small kind=${c?.advice === 'new-plan' ? 'go' : ''} run=${() => act('/api/replan', { id: p.id, repo })}>New plan from what is left<//>` : null}
      ${p.hidden ? html`<${Act} small run=${() => act('/api/plan-hide', { ids: [p.id], hide: false }).then(again)}>Put it back on the list<//>` : html`<${Act} small kind=${c?.advice === 'remove' ? 'go' : ''} run=${() => act('/api/plan-hide', { ids: [p.id] }).then(again)}>Remove from the list<//>`}
      ${c ? html`<span class="hint">Claude looked ${ago(c.at)}</span>` : null}
    </div></section>`;
}

/** Which section of the plan went to which unit, from its last cut. */
function Coverage({ cut, parts }) {
  const byId = new Map(parts.map((u) => [u.id, u]));
  const missing = cut.rows.filter((c) => !c.units.length && !c.why);
  return html`<details class="coverage" open=${missing.length > 0}>
    <summary>${missing.length ? html`<b class="warn">${n_(missing.length, 'section')} in no unit</b>, ` : ''}${n_(cut.rows.length, 'section')} checked when it was cut, ${when(cut.at)}${cut.units.length ? `, +${n_(cut.units.length, 'unit')}` : ''}${cut.dropped?.length ? `, ${cut.dropped.length} dropped` : ''}</summary>
    ${cut.skipped ? html`<p class="hint">Done already: ${cut.skipped}</p>` : null}
    <ul>${cut.rows.map((c, i) => html`<li key=${i} class=${c.units.length ? 'ok' : c.why ? 'why' : 'bad'}><b>${c.section}</b>
      ${c.units.length ? html`<span class="chips">${c.units.map((id) => { const u = byId.get(id); return html`<a key=${id} class=${`chip ${u?.state || ''}`} href=${u ? link('unit', u.repo, id) : null} title=${u?.scope || id}>${id}${u ? marks(u, true) : null}</a>`; })}</span>` : html`<span>${c.why || 'no unit carries it'}</span>`}</li>`)}</ul>
  </details>`;
}

/* ---------- activity ---------- */

/** Most expensive units this week, tokens spent on units that never landed, cache-hit rate. */
function TokensCard({ s, repo }) {
  const rs = s.repos.filter((r) => r.tokens && (!repo || r.name === repo));
  if (!rs.length) return null;
  const sum = (k) => rs.reduce((n, r) => n + (typeof r.tokens[k] === 'object' ? tokTotal(r.tokens[k]) : r.tokens[k] || 0), 0);
  if (!sum('week')) return null;
  const top = rs.flatMap((r) => (r.tokens.top || []).map((u) => ({ ...u, repo: r.name }))).sort((a, b) => (b.total ?? tokTotal(b.tokens ?? b)) - (a.total ?? tokTotal(a.tokens ?? a))).slice(0, 5);
  const hits = rs.map((r) => r.tokens.cacheHit).filter((x) => x != null);
  const hit = hits.length ? hits.reduce((a, b) => a + b, 0) / hits.length : null;
  return html`<section class="sum tokens"><h2>Tokens</h2>
    <p class="facts"><span>${tok(sum('today'))} today</span><span>${tok(sum('week'))} this week</span><span>${tok(sum('wasted'))} on units that never landed</span>${hit != null ? html`<span>cache hit ${Math.round(hit <= 1 ? hit * 100 : hit)}%</span>` : null}</p>
    ${top.length ? html`<ol class="top5">${top.map((u) => html`<li key=${u.repo + u.id}><a href=${link('unit', u.repo, u.id)}>${u.scope || u.id}</a> <span>${tok(u.total ?? tokTotal(u.tokens ?? u))}</span></li>`)}</ol>` : html`<p class="none">No unit has used tokens this week.</p>`}
  </section>`;
}

const FILTERS = [['', 'Everything'], ['landed', 'Landed'], ['started', 'Started'], ['trouble', 'Trouble'], ['you', 'You']];
const inFilter = (k, f) => (f === '' ? k !== 'system' : f === 'trouble' ? ['stuck', 'red'].includes(k) : f === 'landed' ? ['landed', 'main'].includes(k) : k === f);
function Activity({ s, show }) {
  const [repo, setRepo] = useState('');
  const [kind, setKind] = useState('');
  const [max, setMax] = useState(80);
  const [sum, setSum] = useState(null);
  const [feed, setFeed] = useState(null);
  const last = s.feed.at(-1)?.at;
  useEffect(() => { get('/api/feed', {}, { quiet: true }).then((d) => setFeed(d.feed), () => {}); }, [last]);
  const names = s.repos.map((r) => r.name);
  const scope = useMemo(() => new Map(s.repos.flatMap((r) => r.units.map((u) => [`${r.name}/${u.id}`, u.scope]))), [s]);
  const days = useMemo(() => byDay(feed || s.feed, names), [feed, last, names.join()]);
  let left = max;
  let more = 0;
  const shown = days.map((d) => {
    const ok = d.events.filter((e) => inFilter(e.kind, kind) && (!repo || e.repo === repo));
    const take = ok.slice(0, left);
    left -= take.length;
    more += ok.length - take.length;
    return { day: d.day, n: ok.length, events: take };
  }).filter((d) => d.events.length);
  const today = days.find((d) => d.day === new Date().toDateString())?.events.filter((e) => !repo || e.repo === repo) || [];
  const tally = (k) => today.filter((e) => e.kind === k).reduce((n, e) => n + Math.max(1, e.units.length), 0);
  return html`<div class="activity">
    <section><div class="find"><h1>Activity</h1></div>
      <div class="tally">${[['landed', 'landed'], ['started', 'started'], ['stuck', 'stuck'], ['main', 'released']].map(([k, w]) => html`<span key=${k} class=${`t-${k}`}><b>${tally(k)}</b> ${w}</span>`)}<em>today</em></div>
      <div class="tools"><div class="seg" role="radiogroup" aria-label="What">${FILTERS.map(([k, v]) => html`<button type="button" role="radio" key=${k} aria-checked=${String(kind === k)} onClick=${() => { setKind(k); setMax(80); }}>${v}</button>`)}</div>
        <div class="pick-project"><button type="button" class="text" aria-pressed=${String(!repo)} onClick=${() => setRepo('')}>All</button>${names.map((x) => html`<button type="button" class="plaintag" key=${x} aria-pressed=${String(repo === x)} onClick=${() => setRepo(repo === x ? '' : x)}><${RepoTag} name=${x} /></button>`)}</div></div>
      ${shown.map((d) => html`<section key=${d.day}><h2 class="day">${sameDay(d.day) ? 'Today' : new Date(d.day).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })} <em>${d.n}</em></h2>
        <ol class="events">${d.events.map((e, i) => html`<li key=${e.at + i} class=${`e-${e.kind}`}><time datetime=${e.at}>${d.events[i - 1] && clock(d.events[i - 1].at) === clock(e.at) ? '' : clock(e.at)}</time><b class="k">${FEED_KINDS[e.kind]}</b>${e.repo ? html`<${RepoTag} name=${e.repo} />` : html`<span></span>`}
          <div>${e.units.length ? html`<p>${e.units.map((u) => html`<a key=${u} href=${link('unit', e.repo, u)} title=${scope.get(`${e.repo}/${u}`) || u}>${scope.get(`${e.repo}/${u}`) || u}</a>`)}</p>` : null}${e.text ? html`<p class=${e.units.length ? 'why' : ''}>${cap(e.text)}</p>` : null}</div></li>`)}</ol></section>`)}
      ${shown.length ? null : html`<p class="none">Nothing here.</p>`}
      ${more ? html`<button type="button" class="more" onClick=${() => setMax(max + 150)}>Show ${Math.min(150, more)} more</button>` : null}
    </section>
    <aside>
    <section class="sum"><h2>Catch me up</h2>
      <div class="acts">${[['2 hours', 2], ['Since last night', 14], ['2 days', 48]].map(([t, h]) => html`<button type="button" class="btn small" onClick=${() => show('away', { since: new Date(Date.now() - h * 3_600_000).toISOString() })}>${t}</button>`)}</div>
      <h2>${s.run ? 'This run so far' : 'The last run'}</h2>
      ${sum ? html`<div class="md">${markdown(sum)}</div>` : null}
      <${Act} small run=${async () => setSum((await get('/api/summary').catch((e) => ({ text: e.message }))).text)}>${sum ? 'Refresh' : 'Show every unit'}<//>
    </section>
    <${TokensCard} s=${s} repo=${repo} /></aside>
  </div>`;
}

/* ---------- agents ---------- */

const age = (m) => (m == null ? '' : m < 60 ? `${m} min` : m < 2880 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} days`);
const FLOCK = [
  ['passive', 'Done, still open', 'Close them to free memory. Their conversations stay.'],
  ['waiting', 'Waiting for an answer', 'They stand still until you answer.'],
  ['working', 'Working', ''],
  ['asleep', 'Left behind', 'Not running, cost nothing. Closing tidies the list.'],
  ['yours', 'Your own windows', 'crew never closes these.'],
];
const FLOCK_C = { working: 'running', waiting: 'needs', passive: 'landed', asleep: 'mute', yours: 'queued' };
function Agents({ s, act }) {
  const [d, setD] = useState(null);
  const [error, setError] = useState(null);
  const [n, setN] = useState(0);
  const [only, setOnly] = useState(null);
  useEffect(() => {
    let on = true;
    const load = (quiet) => get('/api/agents', {}, { quiet }).then((x) => on && (setD(x), setError(null)), (e) => on && setError(e.message));
    load(false);
    const t = setInterval(() => !document.hidden && load(true), 20_000);
    return () => { on = false; clearInterval(t); };
  }, [n]);
  const close = (ids) => act('/api/agents-close', { ids }).then(() => setN((x) => x + 1));
  const units = useMemo(() => new Map(s.repos.flatMap((r) => r.units.map((u) => [`${r.name}/${u.id}`, u]))), [s]);
  const groups = d ? FLOCK.map(([k, name, text]) => [k, name, text, d.agents.filter((a) => a.group === k).sort((a, b) => (b.idleMin || 0) - (a.idleMin || 0))]) : [];
  const closable = groups.filter(([k]) => ['passive', 'asleep'].includes(k)).flatMap(([, , , l]) => l.filter((a) => !a.inUse));
  const line = (a, k) => [a.unit ? `unit ${STATE[a.unit.state]?.toLowerCase()}` : null, a.waitingFor ? `waits for: ${a.waitingFor}` : a.asked ? `stopped at an open question${a.idleMin != null ? ` ${age(a.idleMin)} ago` : a.ageMin != null ? `, started ${age(a.ageMin)} ago` : ''}` : a.idleMin != null && k !== 'working' ? `idle for ${age(a.idleMin)}` : a.ageMin != null ? `open for ${age(a.ageMin)}` : null, a.inUse && k !== 'working' ? 'crew settles it at its next check' : null].filter(Boolean).join(', ');
  const who = (a) => (a.unit ? html`<a href=${link('unit', a.unit.repo, a.unit.id)}>${titled(a.unit.scope ? a.unit : { id: a.unit.id })}</a>` : a.name || a.cwd?.split('/').at(-1) || a.id);
  /** A working agent as a card: what it does, how far into its time, what it touches now. */
  const card = (a) => {
    const u = a.unit && units.get(`${a.unit.repo}/${a.unit.id}`);
    const ms = u?.startedAt ? Date.now() - new Date(u.startedAt) : null;
    const pct = ms != null ? Math.min(100, (ms / 60_000 / (u.budgetMin || 90)) * 100) : null;
    return html`<li key=${a.id || a.cwd} class="acard"><div class="ahead">${a.repo ? html`<${RepoTag} name=${a.repo} />` : null}<b>${who(a)}</b></div>
      ${u?.now ? html`<p class="nowline"><${Bars} /> ${cap(u.now)}</p>` : html`<p class="hint">${line(a, 'working') || 'working'}</p>`}
      ${ms != null ? html`<p class="hint">${span(ms)} of ${u.budgetMin || 90} min${model(u) ? ` · ${model(u)}` : ''}</p>` : null}
      ${pct != null ? html`<i class=${pct >= 100 ? 'late' : 'c5'} style=${`width:${pct}%`}></i>` : html`<i class="c5" style="width:100%"></i>`}</li>`;
  };
  return html`<div class="agents"><h1>Agents</h1>
    ${error ? html`<p class="warnline">${error}</p>` : null}
    ${!d ? (error ? null : html`<${Waiting} lines=${5}>Asking Claude Code which sessions are open<//>`) : html`
      <div class="flockbar" role="group" aria-label="Show">
        ${groups.map(([k, name, , list]) => (list.length ? html`<button type="button" key=${k} class=${`fchip ${FLOCK_C[k]}`} aria-pressed=${only === k ? 'true' : 'false'} onClick=${() => setOnly(only === k ? null : k)}><b>${list.length}</b>${name}</button>` : null))}
        ${only ? html`<button type="button" class="btn small text" onClick=${() => setOnly(null)}>Show all</button>` : null}
        ${closable.length > 1 ? html`<span class="spacer"></span><${Act} small kind="go" ask=${`Close ${closable.length}?`} title="The finished and left-behind sessions. Their conversations stay." run=${() => close(closable.map((a) => a.id))}>Free up ${closable.length}<//>` : null}
      </div>
      ${d.agents.length ? null : html`<p class="none">No session is open.</p>`}
      ${groups.map(([k, name, text, list]) => {
        if (!list.length || (only && only !== k)) return null;
        const can = ['passive', 'waiting', 'asleep'].includes(k) ? list.filter((a) => !a.inUse) : [];
        return html`<section class=${`flock ${k}`} key=${k}><header><div><h3>${name} <em>${list.length}</em></h3>${text ? html`<p class="hint">${text}</p>` : null}</div>${can.length > 1 && k === 'waiting' ? html`<${Act} small ask=${`Close ${can.length}?`} run=${() => close(can.map((a) => a.id))}>Close all ${can.length}<//>` : null}</header>
          ${k === 'working' ? html`<ul class="acards">${list.map(card)}</ul>` : html`<ul><${Some} items=${list} max=${k === 'asleep' ? 5 : 12} each=${(a) => html`<li key=${a.id || a.cwd}><div><b>${who(a)}</b>
              <span>${a.repo ? html`<${RepoTag} name=${a.repo} />` : null}${line(a, k)}</span></div>
              ${['passive', 'waiting', 'asleep'].includes(k) && !a.inUse ? html`<${Act} small run=${() => close([a.id])}>Close<//>` : null}</li>`} /></ul>`}</section>`;
      })}
      <p class="hint">${d.ended ? `${n_(d.ended, 'session')} ended earlier and take up nothing.` : ''}</p>`}
  </div>`;
}

/* ---------- dialogs ---------- */

function StartDialog({ s, act, close }) {
  const [c, setC] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    get('/api/preview').then((p) => setC({ ...p, until: p.times.stop, greenBy: p.times.green, picked: new Set(p.plans.map((x) => x.path)), auto: new Set(p.autoUnits), first: new Set(p.firstDebug) }), (e) => setError(e.message));
  }, []);
  const flip = (k, v) => {
    const next = new Set(c[k]);
    if (!next.delete(v)) next.add(v);
    setC({ ...c, [k]: next });
  };
  const queued = s.repos.reduce((n, r) => n + (r.counts.queued || 0), 0);
  const later = s.repos.flatMap((r) => r.units.filter((u) => u.state === 'queued' && isLater(u) && !isAgy(u)).map((u) => ({ ...u, repo: r.name })));
  const promote = async () => {
    const by = {};
    for (const u of later) if (c.later?.has(`${u.repo}/${u.id}`)) (by[u.repo] ||= []).push(u.id);
    for (const [repo, ids] of Object.entries(by)) await act('/api/backlog', { repo, ids, action: 'run' }, null);
  };
  const bad = c?.checks.filter((x) => ['warn', 'fail'].includes(x.level)) || [];
  const start = async () => {
    await promote();
    await act('/api/run', { action: 'start', until: c.until, greenBy: c.greenBy, plans: c.plans.filter((p) => c.picked.has(p.path)).map(({ path, repo }) => ({ path, repo })), auto: [...c.auto], firstDebug: [...c.first] }, `Run started. New work until ${c.until}.`);
    close();
  };
  return html`<${Panel} title="Start a run" onClose=${close} wide>
    ${error ? html`<p class="warnline">${error}</p>` : !c ? html`<${Waiting} lines=${5}>Looking at your plans, projects and this Mac<//>` : html`
      <div class="times"><label>New work until<input type="time" value=${c.until} onInput=${(e) => setC({ ...c, until: e.target.value })} /></label><label>Green by<input type="time" value=${c.greenBy} onInput=${(e) => setC({ ...c, greenBy: e.target.value })} /></label><p>${queued ? `${n_(queued, 'unit')} already queued.` : 'The queue is empty.'}</p></div>
      <h3>New plans to cut into units</h3>
      ${c.plans.length ? html`<ul class="checks">${c.plans.map((p) => html`<li key=${p.path}><label><input type="checkbox" checked=${c.picked.has(p.path)} onChange=${() => flip('picked', p.path)} /> <b>${p.title}</b> <${RepoTag} name=${p.repo} /></label></li>`)}</ul>` : html`<p class="none">No new plans from the last day and a half. Older ones can be queued from Plans.</p>`}
      ${later.length ? html`<details class="fromlater" open=${later.length <= 6}><summary><h3>From the backlog <em>${later.length}</em></h3></summary><p class="hint">Picked ones go to the front of their queue for this run.</p>
        <ul class="checks">${later.map((u) => html`<li key=${`${u.repo}/${u.id}`}><label><input type="checkbox" checked=${Boolean(c.later?.has(`${u.repo}/${u.id}`))} onChange=${() => flip('later', `${u.repo}/${u.id}`)} /> <b>${titled(u)}</b> <${RepoTag} name=${u.repo} /></label></li>`)}</ul></details>` : null}
      <h3>Projects</h3>
      <table class="proj"><thead><tr><th>Project</th><th>At once</th><th>Finds own work</th><th>Tests first</th></tr></thead><tbody>${s.repos.map((r) => html`<tr key=${r.name}><td><${RepoTag} name=${r.name} /></td><td><${Stepper} label=${`${r.name}, units at once`} value=${r.width} onChange=${(v) => act('/api/project', { repo: r.name, patch: { width: v } }, null)} /></td><td><${Switch} on=${r.auto || c.auto.has(r.name)} disabled=${r.auto} label=${`${r.name} finds its own work`} onChange=${() => flip('auto', r.name)} /></td><td><${Switch} on=${c.first.has(r.name)} label=${`${r.name}: get the tests green before new work`} onChange=${() => flip('first', r.name)} /></td></tr>`)}</tbody></table>
      ${bad.length ? html`<h3>Worth a look</h3><ul class="must">${bad.map((x) => html`<li>${x.repo ? `${x.repo}: ` : ''}${x.what}${x.detail ? `. ${x.detail}` : ''}</li>`)}</ul>` : null}
      <footer><${Act} run=${async () => { await act('/api/run', { action: 'go', until: c.until, greenBy: c.greenBy }, 'Run started. crew picked the rest.'); close(); }}>Let crew decide everything<//><${Act} kind="go" run=${start}>Start run<//></footer>`}
  <//>`;
}

function TimesDialog({ s, act, close }) {
  const [t, setT] = useState({ until: s.run ? clock(s.run.stopLaunchAt) : '', greenBy: s.run ? clock(s.run.greenBy) : '' });
  return html`<${Panel} title="This run" onClose=${close}><div class="times"><label>New work until<input type="time" value=${t.until} onInput=${(e) => setT({ ...t, until: e.target.value })} /></label><label>Green by<input type="time" value=${t.greenBy} onInput=${(e) => setT({ ...t, greenBy: e.target.value })} /></label></div>
    <footer><${Act} ask="End it now?" run=${async () => { await act('/api/run', { action: 'end' }); close(); }}>End run<//><${Act} kind="go" run=${async () => { await act('/api/run', { action: 'cutoffs', ...t }); close(); }}>Save times<//></footer><//>`;
}

/** Paste a handoff (or drop its file): crew names it, guesses the project, saves it and cuts it into units. A lineup JSON is imported as it is. */
function AddPlan({ s, act, close, preset }) {
  const [f, setF] = useState({ title: '', text: '', repo: preset?.repo || '', arrange: true });
  const [g, setG] = useState(null); // what the server makes of the text: { title, lineup, repo, how }
  const [picked, setPicked] = useState(Boolean(preset?.repo));
  const on = (k) => (e) => setF({ ...f, [k]: e.target.value });
  useEffect(() => {
    if (!f.text.trim()) return setG(null);
    const t = setTimeout(() => post('/api/guess', { text: f.text }).then((x) => {
      setG(x);
      if (!picked && x.repo) setF((o) => ({ ...o, repo: x.repo }));
    }, () => {}), 350);
    return () => clearTimeout(t);
  }, [f.text]);
  const load = (file) => file && file.text().then((text) => setF((o) => ({ ...o, text })));
  const lineup = g?.lineup || 0;
  const save = (queue) => async () => {
    const r = await act('/api/plans', { ...f, queue });
    close();
    location.hash = `#/plans/${encodeURIComponent(r.id)}`;
  };
  const doImport = async () => {
    await act('/api/import', { repo: f.repo, text: f.text });
    close();
  };
  const ready = f.text.trim() && f.repo;
  return html`<article class="addplan"><header><a class="back" href="#/plans">All plans</a><h1>Add a plan</h1><p class="hint">crew names it, guesses the project, saves it, and can cut it into units right away.</p></header><div class="form">
    <label>Paste the plan or handoff<textarea class="paste" rows="9" value=${f.text} autofocus spellcheck="false"
      onInput=${on('text')} onDragOver=${(e) => e.preventDefault()} onDrop=${(e) => { e.preventDefault(); load(e.dataTransfer.files[0]); }}
      placeholder="Paste a handoff from another session, a plan, or a lineup JSON. Or drop its file here. One heading per piece of work: what changes, which files, and how you know it is done."></textarea></label>
    <p class="hint">${lineup ? `A lineup: ${n_(lineup, 'unit')}, ready to queue as they are.` : g?.title ? html`Called <b>${g.title}</b>${g.repo ? `, seems to be for ${g.repo}${g.how === 'path' ? ' (it names its folder)' : ''}` : ''}.` : html`Or pick a file: <input type="file" accept=".md,.markdown,.txt,.json" aria-label="Plan file" onChange=${(e) => load(e.target.files[0])} />`}</p>
    <div class="pair">${lineup ? null : html`<label>Title<input value=${f.title} onInput=${on('title')} placeholder=${g?.title || 'Taken from its first heading'} /></label>`}
    <label class="short">Project<select value=${f.repo} onChange=${(e) => { setPicked(true); setF({ ...f, repo: e.target.value }); }}><option value="">${lineup ? 'choose a project' : 'Decide later'}</option>${s.repos.map((r) => html`<option value=${r.name}>${r.name}</option>`)}</select></label></div>
    ${lineup ? null : html`<label class="check"><input type="checkbox" checked=${f.arrange} onChange=${(e) => setF({ ...f, arrange: e.target.checked })} /> Then put ${f.repo || 'the project'}'s whole queue in order</label>`}
    </div><footer>${lineup
      ? html`<${Act} kind="go" disabled=${!f.repo} title=${f.repo ? null : 'Pick a project first'} run=${doImport}>Import ${n_(lineup, 'unit')}<//>`
      : html`<${Act} disabled=${!f.text.trim()} run=${save(false)}>Save for later<//><${Act} kind="go" disabled=${!ready} title=${f.repo ? null : 'Pick a project first'} run=${save(true)}>Add to queue<//>`}</footer></article>`;
}

const c_ = (c) => (!c ? 'crew has not asked it anything yet.' : c.ok ? `Answered last at ${sameDay(c.at) ? clock(c.at) : when(c.at)}${c.version ? `, Claude Code ${c.version}` : ''}.` : `Did not answer at ${clock(c.at)}: ${c.error}`);
/** The switch for browser notifications: it belongs to this browser, not to crew's settings. */
function Notices() {
  const [on, setOn] = useState(noticesOn);
  const [err, setErr] = useState('');
  const flip = (v) => setNotices(v).then(() => { setOn(noticesOn()); setErr(''); }, (e) => setErr(e.message));
  return html`<div class="set"><span>Notify me in this browser<small>Works while a crew tab is open.${err ? html` <b>${err}.</b>` : null}</small></span><${Switch} on=${on} label="Notify me in this browser" onChange=${flip} /></div>`;
}

function Settings({ s, act, close, show }) {
  const c = s.settings;
  const [dir, setDir] = useState('');
  const set = (b, text = null) => act('/api/settings', b, text);
  return html`<${Panel} title="Settings" onClose=${close}>
    <h3>Claude usage</h3>
    <${Cap} usage=${s.usage} />
    <h3>How crew works</h3>
    <div class="sets">
    <div class="set"><span>During a browser test, start new units<small>Browser tests fail when the Mac is busy.</small></span><select value=${c.heavyHold} onChange=${(e) => set({ heavyHold: e.target.value })}>${Object.entries(HOLD).map(([k, v]) => html`<option value=${k}>${v}</option>`)}</select></div>
    <div class="set"><span>Token saver<small>${s.saver?.auto ? `On by itself: ${Math.round(s.saver.sevenDay)}% of the week is used.` : 'Smart: cheaper models for simple units. Strict: for all.'}</small></span><select value=${c.saver} onChange=${(e) => set({ saver: e.target.value })}>${Object.entries(SAVER).map(([k, v]) => html`<option value=${k}>${v}</option>`)}</select></div>
    <div class="set"><span>Cores for tests<small>Fewer: the Mac stays quick, tests take longer.</small></span><select value=${String(c.cap)} onChange=${(e) => set({ cap: Number(e.target.value) })}>${[...new Set([1, 0.75, 0.5, 0.25, c.cap])].sort((a, b) => b - a).map((v) => html`<option value=${String(v)}>${Math.round(v * 100)}%</option>`)}</select></div>
    <div class="set"><span>Start nothing new above this load<small>Per core. Now ${s.load}.</small></span><select value=${String(c.maxLoad)} onChange=${(e) => set({ maxLoad: Number(e.target.value) })}>${[...new Set([1, 1.5, 2, 3, 5, 10, c.maxLoad])].sort((a, b) => a - b).map((v) => html`<option value=${String(v)}>${v >= 50 ? 'No limit' : v}</option>`)}</select></div>
    <div class="set"><span>No time limit for units</span><${Switch} on=${c.noBudget} label="No time limit for units" onChange=${(v) => set({ noBudget: v })} /></div>
    <div class="set"><span>Ask me for permissions here<small>A unit waits 10 minutes for your answer.</small></span><${Switch} on=${c.askHere} label="Ask me for permissions here" onChange=${(v) => set({ askHere: v })} /></div>
    ${c.askHere ? html`<${Notices} />` : null}
    ${c.askHere ? html`<div class="set"><span>Try a permission question</span><button type="button" class="btn small" onClick=${() => { act('/api/permission-test', {}).catch(() => {}); close(); }}>Try it</button></div>` : null}
    <div class="set"><span>Open crew at login<small>Only the app. No run starts.</small></span><${Switch} on=${c.atLogin} label="Open crew at login" onChange=${(v) => act('/api/login', { on: v })} /></div>
    <div class="set"><span>Connection to Claude<small>${c_(s.claude)}</small></span><${Act} small run=${() => act('/api/claude', {})}>Check it<//></div>
    </div>
    <h3>Folders with plans</h3>
    <p class="hint">Plan mode, crew and your projects are always included.</p>
    <ul class="dirs">${c.planDirs.map((d) => html`<li key=${d}><code>${d}</code><${Act} small run=${() => set({ planDirs: c.planDirs.filter((x) => x !== d) })}>Remove<//></li>`)}</ul>
    <form class="adddir" onSubmit=${(e) => { e.preventDefault(); set({ planDirs: [...c.planDirs, dir.trim()] }, 'Folder added').then(() => setDir(''), () => {}); }}><input aria-label="Folder" placeholder="~/Code/plans" value=${dir} onInput=${(e) => setDir(e.target.value)} /><button class="btn" disabled=${!dir.trim()}>Add folder</button></form>
    <h3>Disk space</h3>
    <div class="set"><span>Free up space in the worktrees<small>${s.freeGB != null ? `${s.freeGB} GB free now. ` : ''}Removes finished folders and build caches, never your work.</small></span><button type="button" class="btn small" onClick=${() => show('space')}>See what can go</button></div>
  <//>`;
}

/* ---------- the app ---------- */

const POINT = { landed: 'Landed', running: 'Going on now', stuck: 'Stuck', tests: 'Tests', you: 'For you' };
/** "While you were away": asked of Haiku when it opens. */
function Away({ act, close, preset }) {
  const [x, setX] = useState(null);
  const [error, setError] = useState(null);
  const ask = () => {
    setX(null);
    setError(null);
    post('/api/away', { since: preset.since }).then(setX, (e) => setError(e.message));
  };
  useEffect(ask, []);
  return html`<${Panel} title="While you were away" onClose=${close}>
    <p class="hint">Since ${sameDay(preset.since) ? '' : `${when(preset.since)}, `}${clock(preset.since)}</p>
    ${error ? html`<p class="warnline">${error}</p><${Act} run=${async () => ask()}>Ask again<//>` : !x ? html`<${Waiting} lines=${5}>Haiku looks through what happened. About ten seconds<//>` : html`
      <p class="headline">${x.headline}</p>
      <ul class="points">${x.points.map((p) => html`<li class=${p.kind}><b>${POINT[p.kind] || ''}${p.project ? html` <span>${p.project}</span>` : null}</b><p>${inline(p.text)}</p></li>`)}</ul>
      <footer><button type="button" class="btn go" onClick=${close}>Good to know</button></footer>`}
  <//>`;
}

/** The red tests of a project: the confirmed new ones first, else all the run listed. */
const redTests = (g) => (isRed(g) ? (g.lastRed.newFailures?.length ? g.lastRed.newFailures : g.lastRed.failures || []) : []);
const fixLabel = (r) => { const n = redTests(r.gate).length; return n ? `Fix ${n_(n, 'failing test')} →` : 'Send a fix unit'; };

/** The tests a running fix unit works on, as a Set (empty when nothing is being fixed). */
const fixingSet = (r) => new Set(r?.fixing?.tests || []);
const VERDICT = { real: ['Real bug', 'needs'], flaky: ['Flaky', 'queued'], stale: ['Stale test', 'landed'], env: ['The machine', 'running'] };

/** One unit that repairs a project now; its tests wait for it. What failed, what is being fixed, and whether it matters. */
function FixDialog({ s, act, close, preset }) {
  const r = s.repos.find((x) => x.name === preset.repo);
  const lanes = r ? [...new Set([r.stabilize?.lane, landLane(r)].filter(Boolean))] : [];
  const [lane, setLane] = useState(lanes[0]);
  const [note, setNote] = useState('');
  const [test, setTest] = useState(true);
  const [picked, setPicked] = useState(() => new Set());
  const probing = live(s).some((j) => j.kind === 'probe' && j.repo === r?.name);
  const { data: d, error } = useLoad('/api/red', { repo: r?.name, lane }, `${r?.gate.lastRed?.sha}${probing}`);
  if (!r) return null;
  const g = r.gate;
  const red = isRed(g) && lane === lanes[0];
  const broke = redTests(g);
  const known = g.lastRed?.knownFailures || [];
  const fx = r.fixing && r.fixing.lane === lane ? r.fixing : null;
  const onIt = fixingSet(fx && r);
  const probe = d?.probe && d.red && d.probe.redSha === d.red.sha ? d.probe : null;
  const verdict = (name) => probe?.tests?.[name]?.verdict;
  const tests = d?.tests || broke.map((name) => ({ name, new: true, lines: [] }));
  const worth = tests.filter((t) => verdict(t.name) === 'real').map((t) => t.name);
  const junk = tests.filter((t) => ['stale', 'flaky'].includes(verdict(t.name))).map((t) => t.name);
  const flip = (name) => setPicked((x) => { const n = new Set(x); if (!n.delete(name)) n.add(name); return n; });
  // a run of this project goes on now: its verdict may change the list, so the fix waits for it unless you say now
  const cur = s.runner.current?.repo === r.name ? s.runner.current : null;
  const left = leftOf(r, cur);
  const wait = cur && !fx && !r.fixAfter;
  const send = (extra = {}, now = false) => async () => { await act('/api/fix', { repo: r.name, lane, note, test: Boolean(r.hasTests && !r.tested && test), ...(wait && !now ? { after: true } : {}), ...extra }); close(); };
  const sorted = [...tests].sort((a, b) => Number(onIt.has(b.name)) - Number(onIt.has(a.name)) || Number(b.new) - Number(a.new));
  return html`<${Panel} title=${`Fix ${r.name}`} onClose=${close} wide>
    ${fx ? html`<div class="fixing-now"><i class="c5"></i><p><b>Being fixed</b> by <a href=${link('unit', r.name, fx.id)}>${fx.mode === 'quarantine' ? 'a unit taking tests out' : 'a fix unit'}</a>${fx.startedAt ? ` for ${span(Date.now() - new Date(fx.startedAt))}` : ''}${onIt.size ? `, on ${n_(onIt.size, 'test')}` : ''}. The tests run again once it has landed.</p></div>` : null}
    ${wait ? html`<div class="fixing-now running"><span class="pdot"></span><p><b>${cur.repo} is being tested again now</b>${left != null ? `, about ${span(Math.max(60_000, left))} left` : ''}. That run may fix or change this list, so the fix goes out once it is over, on what it finds red. If the run goes green, no fix is sent.</p></div>` : null}
    ${r.fixAfter && !fx ? html`<div class="fixing-now running"><span class="pdot"></span><p><b>A fix waits for this run.</b> It goes out once the run is over, on what it finds red.</p><${Act} small run=${async () => { await act('/api/fix', { repo: r.name, cancel: true }); }}>Cancel it<//></div>` : null}
    ${red ? html`<p class="redhead"><b>Red in ${g.lastRed.stage}</b> ${ago(g.lastRed.at)}${g.firstBad ? html`, since <code>${g.firstBad.land.replace(/^worktree-/, '')}</code>` : ''}${g.lastRed.cause ? `, cause: ${g.lastRed.cause}` : ''}. ${n_(tests.length, 'failing test')}${known.length ? `, ${known.length} of them failed before too` : ''}.</p>` : html`<p>No test is red there, so say what is wrong.</p>`}
    ${error ? html`<p class="warnline">${error}</p>` : null}
    ${red ? html`<section class="probe">
      <header><h3>Are these worth fixing?</h3>${probing ? html`<span class="hint"><${Bars} /> Claude is reading the tests and their history…</span>` : html`<${Act} small run=${() => act('/api/probe', { repo: r.name, lane })}>${probe ? 'Ask again' : 'Ask Claude'}<//>`}</header>
      ${probe ? html`<p>${probe.summary}</p><p class="verdicts">${Object.entries(VERDICT).map(([k, [name, c]]) => { const n = tests.filter((t) => verdict(t.name) === k).length; return n ? html`<span key=${k} class=${`vchip ${c}`}>${name} <em>${n}</em></span>` : null; })}</p>`
        : probing ? null : html`<p class="hint">Claude reads each failing test, its history and the code it checks, and says whether it shows a real bug, is flaky, is stale (the code changed on purpose) or fails because of the machine. Nothing is changed.</p>`}
    </section>` : null}
    ${tests.length ? html`<ul class="redtests">${sorted.map((t) => {
      const v = verdict(t.name);
      return html`<li key=${t.name} class=${`${onIt.has(t.name) ? 'on' : ''} ${picked.has(t.name) ? 'picked' : ''}`}>
        <details><summary><label class="pick" onClick=${(e) => e.stopPropagation()}><input type="checkbox" checked=${picked.has(t.name)} onChange=${() => flip(t.name)} aria-label=${`Pick ${t.name}`} /></label><code>${t.name}</code>
          <span class="tags">${onIt.has(t.name) ? html`<span class="vchip fixing">being fixed</span>` : null}${t.new ? html`<span class="vchip">new</span>` : t.known ? html`<span class="vchip mute">failed before</span>` : null}${t.part ? html`<span class="vchip mute">${t.part}</span>` : null}${v ? html`<span class=${`vchip ${VERDICT[v][1]}`}>${VERDICT[v][0]}</span>` : null}</span></summary>
          ${v ? html`<p class="why">${probe.tests[t.name].why}</p>` : null}
          ${t.lines?.length ? html`<pre>${t.lines.join('\n')}</pre>` : html`<p class="hint">The output names it nowhere else. See the end of the output below.</p>`}
        </details></li>`;
    })}</ul>` : null}
    ${d?.tail ? html`<details class="gets"><summary>The end of the output</summary><pre class="tail">${d.tail}</pre></details>` : null}
    ${red ? html`<details class="gets"><summary>What the unit gets</summary><ul>
        <li>Where it broke: the lane, the red commit and the stage${g.firstBad ? `, and the land that broke it (${g.firstBad.land})` : ''}.</li>
        <li>${broke.length ? `The ${broke.length > 15 ? 'first 15 ' : ''}failing test names to fix` : 'No test names: the output did not list any'}${known.length ? `, and ${n_(known.length, 'test')} that already failed before, to leave alone` : ''}.</li>
        <li>The last 60 lines of the test output, plus the path to the full output.</li>
        <li>How to run only the failing tests, and 35 minutes to fix them.</li>${note.trim() ? html`<li>Your note.</li>` : null}
      </ul></details>` : null}
    ${lanes.length > 1 ? html`<label class="field">Where<select value=${lane} onChange=${(e) => setLane(e.target.value)}>${lanes.map((l, i) => html`<option value=${l}>${l}${i ? ', where new work lands' : ', the one that needs the fix'}</option>`)}</select></label>` : null}
    <label class="field">${red ? 'Anything it should know? (optional)' : 'What should it fix?'}<textarea rows="3" maxlength="2000" value=${note} onInput=${(e) => setNote(e.target.value)}></textarea></label>
    ${r.hasTests && !r.tested ? html`<label class="check"><input type="checkbox" checked=${test} onChange=${(e) => setTest(e.target.checked)} /> Turn its tests on afterwards (they are off)</label>` : null}
    <footer class="fixacts">
      ${fx ? html`<span class="hint">One fix unit per lane at a time.</span>` : r.fixAfter ? null : (() => {
        // one main button: the picked tests, else only the real ones, else all of them
        const main = picked.size ? { label: `Fix the ${n_(picked.size, 'picked test')}`, extra: { only: [...picked] } }
          : worth.length && worth.length < tests.length ? { label: `Fix only the ${n_(worth.length, 'real one')}`, extra: { only: worth } }
          : { label: red && tests.length ? `Send a unit to fix ${n_(tests.length, 'test')}` : 'Send it', extra: {}, needs: !red && !note.trim() };
        return html`
          ${junk.length ? html`<${Act} title="A unit deletes or skips them, with a reason, and changes no product code" run=${send({ only: junk, mode: 'quarantine' })}>Take out ${n_(junk.length, 'stale or flaky test')}<//>` : null}
          ${wait ? html`<${Act} title="Starts now, on the list above; the run going on now goes on" disabled=${main.needs} run=${send(main.extra, true)}>Fix now instead<//>` : null}
          <${Act} kind="go" disabled=${main.needs} run=${send(main.extra)}>${wait ? `${main.label} after this run` : main.label}<//>`;
      })()}
    </footer>
  <//>`;
}

/** The best next thing, and what comes after it (next.js). */
function NextDialog({ s, act, close, show, clear }) {
  const steps = nextSteps(s, clear);
  const go = async (x) => {
    if (x.go.post) return act(x.go.post, x.go.body);
    close();
    if (x.go.href) location.hash = x.go.href;
    else show(x.go.show, x.go.preset);
  };
  const [first, ...rest] = steps;
  return html`<${Panel} title="What’s best now" onClose=${close}>
    ${!first ? html`<p class="headline">Nothing needs you. ${s.repos.some((r) => r.counts.running) ? 'Work is going on.' : ''}</p>` : html`
      <section class="best">${first.repo ? html`<${RepoTag} name=${first.repo} />` : null}<h3>${first.title}</h3><p>${first.why}</p><${Act} kind="go" key=${first.id} run=${() => go(first)}>${first.button}<//></section>
      ${rest.length ? html`<h3 class="then">After that</h3><ol class="then">${rest.slice(0, 5).map((x) => html`<li key=${x.id}><div><b>${x.title}</b><span>${x.why}</span></div><${Act} small run=${() => go(x)}>${x.button}<//></li>`)}</ol>${rest.length > 5 ? html`<p class="hint">and ${rest.length - 5} more</p>` : null}` : null}`}
  <//>`;
}

/** What crew's worktrees hold, and giving it back. */
function SpaceDialog({ s, act, close }) {
  const [x, setX] = useState(null);
  const [error, setError] = useState(null);
  const load = () => {
    setX(null);
    setError(null);
    return get('/api/space').then((d) => setX(d.repos), (e) => setError(e.message));
  };
  useEffect(() => { load(); }, []);
  const total = (k) => Math.round(Object.values(x || {}).reduce((n, r) => n + r[k], 0) * 10) / 10;
  const count = (k) => Object.values(x || {}).reduce((n, r) => n + r[k].length, 0);
  const part = (what, title, why, ask) => {
    const gb = total(`${what}GB`);
    const n = count(what);
    return html`<section class="space"><div><h3>${title}</h3><p class="hint">${why}</p></div>
      ${n ? html`<ul>${Object.entries(x).filter(([, r]) => r[what].length).map(([name, r]) => html`<li key=${name}><${RepoTag} name=${name} /><span title=${r[what].map((f) => `${f.name}: ${f.gb ?? '?'} GB`).join('\n')}>${n_(r[what].length, 'folder')}</span><b>${r[`${what}GB`]} GB</b></li>`)}</ul>
        <${Act} kind="go" ask=${ask} run=${async () => { await act('/api/space', { what }); await load(); tidyAgain.run(); }}>Free about ${gb} GB<//>` : html`<p class="none">Nothing to free here.</p>`}</section>`;
  };
  return html`<${Panel} title="Free up disk" onClose=${close}>
    <p class="headline">${s.freeGB != null ? `${s.freeGB} GB free` : 'Disk'}</p>
    ${error ? html`<p class="warnline">${error}</p><${Act} run=${load}>Try again<//>` : !x ? html`<${Waiting} lines=${4}>Measuring the folders. This can take a minute<//>` : html`
      ${part('folders', 'Finished folders', 'Their work is merged, nothing unsaved in them, no session open.', `Delete ${n_(count('folders'), 'folder')} for good?`)}
      ${part('caches', 'Build caches', 'In folders that stay. The next build there takes longer.', 'Delete these caches?')}
      ${Object.entries(x).filter(([, r]) => r.error).map(([name, r]) => html`<p class="warnline" key=${name}>${name} could not be read: ${r.error}</p>`)}`}
  <//>`;
}

/* ---------- progress: what happened, day by day ---------- */

const dayOf = (d) => new Date(`${d}T12:00:00`);
const dayName = (d) => (sameDay(dayOf(d)) ? 'Today' : dayOf(d).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' }));
const TOLD = { landed: 'Landed', stuck: 'Stuck', tests: 'Tests', main: 'In main' };
const counted = (p) => [p.landed && `${p.landed} landed`, p.stuck && `${p.stuck} did not land`, p.main && 'reached main'].filter(Boolean).join(', ') || 'tests turned red';

const num = (n) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
/** What one project landed on a day: each unit by name, its plan, where it stands now and what it changed. */
function LandedList({ name, units }) {
  const [all, setAll] = useState(false);
  const shown = all ? units : units.slice(0, 6);
  return html`<div class="dland" style=${`--proj:${projColor(name)}`}><h4><${RepoTag} name=${name} /> <span>${n_(units.length, 'unit')} landed</span></h4>
    <ul>${shown.map((u) => html`<li key=${u.id}>${u.where ? html`<${Mark} where=${u.where} />` : html`<i class="mark in"><${Tick} /></i>`}
      <div><a href=${link('unit', name, u.id)} title=${u.about || u.title}>${titled(u)}</a>
        <span>${[u.at ? clock(u.at) : null, u.where ? WHERE[u.where] : null, u.plan ? `from “${u.plan}”` : u.fix ? 'a repair' : null].filter(Boolean).join(' · ')}</span></div>
      ${u.files != null ? html`<span class="delta" title=${`${n_(u.files, 'file')} changed`}><b class="plus">+${num(u.plus)}</b> <b class="minus">−${num(u.minus)}</b> <em>${u.files}f</em></span>` : html`<span></span>`}</li>`)}</ul>
    ${units.length > 6 ? html`<button type="button" class="text" onClick=${() => setAll(!all)}>${all ? 'Fewer' : `All ${units.length}`}</button>` : null}</div>`;
}

/** One project's days: bars up for what landed, down for what did not, a tick where something reached main. One scale for all projects. */
function DayBars({ name, days, up, down }) {
  return html`<div class="daybars" style=${`--proj:${projColor(name)}`}>${days.map((d) => {
    const p = d.projects[name];
    const label = `${dayName(d.day)}, ${name}: ${p ? counted(p) : 'nothing'}`;
    const go = () => document.getElementById(`day-${d.day}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return html`<button type="button" key=${d.day} class="dbar" aria-label=${label} disabled=${!p} onClick=${go}>
      <span class="hi">${p?.main ? html`<${Mark} where="released" />` : null}${p?.landed ? html`<i style=${`height:${Math.max(3, (p.landed / up) * 64)}px`}></i>` : null}</span>
      <span class="lo">${p?.stuck ? html`<i style=${`height:${Math.max(3, (p.stuck / up) * 64)}px`}></i>` : null}</span>
      <span class="tip"><b>${dayName(d.day)}</b>${p ? counted(p) : 'Nothing'}</span></button>`;
  })}</div>`;
}

function Progress({ s, act }) {
  const job = live(s).find((j) => j.kind === 'story');
  const ended = s.jobs.filter((j) => j.kind === 'story' && j.done).at(-1)?.id;
  const [storyN, setStoryN] = useState(0);
  const { data, error } = useLoad('/api/story', {}, `${ended}${s.feed.at(-1)?.at}${storyN}`);
  const update = html`<${Act} kind="go" disabled=${Boolean(job)} run=${() => act('/api/story', {})}>${job ? 'Writing…' : 'Update'}<//>`;
  const f = data?.failed;
  const failed = f && !job ? html`<div class=${`notice ${f.refused ? 'flagged' : 'bad'}`} role="status">
    <div><b>${f.refused ? `${f.model === 'sonnet' ? 'Sonnet' : 'Haiku'} would not write this up` : 'The write-up did not work'}</b> <span class="hint">${ago(f.at)}</span>
      <p>${f.refused ? 'Its safety check refused the text. That happens with harmless text too; the numbers below are not affected.' : f.error}</p></div>
    <div class="acts">${f.model !== 'sonnet' ? html`<${Act} small kind="go" run=${() => act('/api/story', { model: 'sonnet' })}>Try with Sonnet<//>` : null}<${Act} small run=${() => act('/api/story', {})}>Try again<//><button type="button" class="plain x" aria-label="Dismiss" title="Dismiss" onClick=${() => act('/api/story-dismiss', {}, null).then(() => setStoryN((n) => n + 1), () => {})}>×</button></div>
  </div>` : null;
  if (!data) return html`<div class="progress">${error ? html`<p class="warnline">${error}</p>` : html`<${Waiting} lines=${8}>Counting the days<//>`}</div>`;
  const days = data.days;
  const names = s.repos.map((r) => r.name).filter((n) => days.some((d) => d.projects[n]));
  const all = days.flatMap((d) => Object.values(d.projects));
  const up = Math.max(1, ...all.map((p) => Math.max(p.landed, p.stuck)));
  const told = new Map((data.now?.projects || []).map((p) => [p.name, p.text]));
  const happened = [...days].reverse().filter((d) => Object.keys(d.projects).length);
  const timed = s.repos.filter((r) => r.durations?.runs);
  const week = days.slice(-7).flatMap((d) => Object.values(d.projects));
  const weekUnits = week.flatMap((p) => p.units || []);
  const sum = { landed: week.reduce((m, p) => m + p.landed, 0), stuck: week.reduce((m, p) => m + p.stuck, 0), main: weekUnits.filter((u) => u.where === 'released').length, plus: weekUnits.reduce((m, u) => m + (u.plus || 0), 0), minus: weekUnits.reduce((m, u) => m + (u.minus || 0), 0), plans: new Set(weekUnits.map((u) => u.plan).filter(Boolean)).size };
  return html`<div class="progress">
    <header><h1>Progress</h1><p class="hint">${data.at ? `Written by Haiku ${ago(data.at)}. The numbers are live.` : 'The numbers are live. Update lets Haiku put the last week into words.'}</p>${update}</header>
    ${failed}
    <section class="weeksum" aria-label="The last seven days">
      <div class="k k-landed"><b>${sum.landed}</b><span>landed this week</span></div>
      <div class="k k-main"><b>${sum.main}</b><span>of them in main</span></div>
      <div class="k k-lines"><b><em class="plus">+${num(sum.plus)}</em> <em class="minus">−${num(sum.minus)}</em></b><span>lines changed</span></div>
      <div class="k k-plans"><b>${sum.plans}</b><span>${sum.plans === 1 ? 'plan' : 'plans'} worked on</span></div>
      <div class="k k-stuck"><b>${sum.stuck}</b><span>did not land</span></div>
    </section>
    <section><h2>Now</h2>${data.now ? html`<p class="headline">${data.now.headline}</p>` : null}
      <div class="nows">${s.repos.map((r) => html`<article key=${r.name} style=${`--proj:${projColor(r.name)}`}><h3><${RepoTag} name=${r.name} href=${link('project', r.name)} /><span>${r.fixing ? 'Being fixed' : laneState(r, s)[0]}</span></h3><${Flow} r=${r} />${told.get(r.name) ? html`<p>${told.get(r.name)}</p>` : null}</article>`)}</div></section>
    ${timed.length ? html`<section><h2>How long a test run takes</h2>
      <div class="scrollx"><table class="ttimes"><thead><tr><th>Project</th><th>Usual</th><th>Slow</th><th>Last</th><th>Longest stage</th><th>Runs</th></tr></thead><tbody>${timed.map((r) => {
        const w = r.durations.whole;
        const top = Object.entries(r.durations.stages).filter(([n]) => !n.includes('/')).sort((a, b) => b[1].median - a[1].median)[0];
        return html`<tr key=${r.name}><th scope="row"><${RepoTag} name=${r.name} href=${link('project', r.name)} /></th><td>${w ? span(w.median) : '–'}</td><td>${w ? span(w.p90) : '–'}</td><td>${w ? span(w.last) : '–'}</td><td>${top ? `${top[0]}, ~${span(top[1].median)}` : '–'}</td><td>${r.durations.runs}</td></tr>`;
      })}</tbody></table></div>
      <p class="hint">From each project's last test runs. Usual is the median, slow the slowest one in ten. A project's page has every stage.</p></section>` : null}
    ${names.length ? html`<section><h2>The last three weeks</h2>
      <p class="legend2"><span><i class="u"></i> up: landed</span><span><i class="d"></i> down: did not land</span><span><${Mark} where="released" /> something reached main</span></p>
      <div class="chart">${names.map((n) => { const t = days.reduce((m, d) => m + (d.projects[n]?.landed || 0), 0); return html`<div class="crow" key=${n}><div class="cname"><${RepoTag} name=${n} /><span><b>${t}</b> landed</span></div><${DayBars} name=${n} days=${days} up=${up} /></div>`; })}
        <div class="crow axis"><div></div><div class="daybars">${days.map((d, i) => { const x = dayOf(d.day); return html`<span key=${d.day} class=${sameDay(x) ? 'today' : ''}>${i === 0 || x.getDate() === 1 ? html`<b>${x.toLocaleDateString('en-GB', { month: 'short' })}</b>` : null}${x.getDate()}</span>`; })}</div></div></div>
      <details class="astable"><summary>As a table</summary><div class="scrollx"><table><thead><tr><th>Day</th>${names.map((n) => html`<th key=${n}>${n}</th>`)}</tr></thead><tbody>${happened.map((d) => html`<tr key=${d.day}><td>${dayName(d.day)}</td>${names.map((n) => html`<td key=${n}>${d.projects[n] ? counted(d.projects[n]) : ''}</td>`)}</tr>`)}</tbody></table></div></details></section>` : null}
    <section><h2>Day by day</h2>
      ${happened.length ? html`<ol class="days">${happened.map((d) => html`<li key=${d.day} id=${`day-${d.day}`}><time datetime=${d.day}>${dayName(d.day)}</time><div>
        ${d.headline ? html`<p class="dh">${d.headline}</p>` : null}
        <p class="nums">${Object.entries(d.projects).map(([n, p]) => html`<span key=${n}><${RepoTag} name=${n} /> ${counted(p)}</span>`)}</p>
        ${d.points?.length ? html`<ul>${d.points.map((p, i) => html`<li key=${i} class=${p.kind}><b>${TOLD[p.kind]}</b><span>${p.project}: ${p.text}</span></li>`)}</ul>` : null}
        ${Object.entries(d.projects).filter(([, p]) => p.units?.length).map(([n, p]) => html`<${LandedList} key=${n} name=${n} units=${p.units} />`)}
        ${d.old ? html`<p class="hint">More happened since this was written. Update tells it again.</p>` : null}</div></li>`)}</ol>` : html`<p class="none">Nothing has happened in the last three weeks.</p>`}
    </section></div>`;
}

/* ---------- Feedback: what the browser extension sent from your pages ---------- */

const FB_CAT = { bug: 'Bug', design: 'Design', copy: 'Copy', idea: 'Idea' };
const FB_STATE = { new: 'New', queued: 'Queued', working: 'Being worked on', landed: 'Landed', dismissed: 'Dismissed' };
/** Only http(s) addresses become links: an item's page.url is whatever the extension sent. */
const webUrl = (u) => (typeof u === 'string' && /^https?:\/\//i.test(u) ? u : null);
const firstLine = (t) => (String(t || '').split('\n').find((l) => l.trim()) || '(no comment)').trim();

/** Item groups: Unassigned first, then the projects in board order, dismissed ones last.
 *  Each row is its own div and each group carries its project, so a tick box per row and an
 *  "all new for this project" action per group can be added later. */
function fbGroups(items, names) {
  const live = items.filter((it) => it.status !== 'dismissed');
  const known = [...names, ...new Set(live.map((it) => it.repo).filter((r) => r && !names.includes(r)))];
  return [
    ['', 'Unassigned', live.filter((it) => !it.repo)],
    ...known.map((r) => [r, r, live.filter((it) => it.repo === r)]),
    ['-dismissed', 'Dismissed', items.filter((it) => it.status === 'dismissed')],
  ].filter(([, , list]) => list.length);
}

function Feedback({ s, id, act }) {
  const [d, setD] = useState(null);
  const [error, setError] = useState(null);
  const [n, setN] = useState(0);
  const again = () => setN((x) => x + 1);
  useEffect(() => {
    get('/api/feedback-items', {}, { quiet: true }).then((x) => { setD(x); setError(null); }, (e) => setError(e.message));
  }, [s.feedbackNew, n, id]);
  useEffect(() => {
    const t = setInterval(again, 15_000);
    return () => clearInterval(t);
  }, []);
  const [show, setShow] = useState('all');
  const every = d?.items || [];
  const items = show === 'all' ? every : every.filter((x) => (x.kind === 'insight') === (show === 'insight'));
  const it = id ? every.find((x) => x.id === id) : null;
  const names = s.repos.map((r) => r.name);
  const [picked, setPicked] = useState(() => new Set());
  const [notes, setNotes] = useState({});
  const pick = (ids, on) => setPicked((was) => {
    const next = new Set(was);
    for (const x of ids) on ? next.add(x) : next.delete(x);
    return next;
  });
  /** Send to crew: one plan for the project, cut into units like a plan from the Plans page. */
  const send = (repo, ids) => act('/api/feedback-send', { repo, ids, note: notes[repo] || '' }).then(() => {
    pick(ids, false);
    setNotes((o) => ({ ...o, [repo]: '' }));
    again();
  });
  return html`<div class=${`plans feedback ${id ? 'reading' : ''}`}>
    <section class="shelf" aria-label="All feedback">
      <div class="shelfhead"><h1>Feedback</h1>${s.feedbackNew ? html`<span class="hint">${s.feedbackNew} new</span>` : null}</div>
      ${error ? html`<p class="none">${error}</p>` : !d ? html`<${Waiting} lines=${4}>Reading the feedback<//>` : html`<${FbSetup} d=${d} names=${names} act=${act} again=${again} />`}
      ${every.some((x) => x.kind === 'insight') ? html`<div class="fbfilter" role="group" aria-label="Show">${[['all', 'All'], ['feedback', 'Feedback'], ['insight', 'Insights']].map(([k, label]) => html`<button type="button" key=${k} class=${`btn small ${show === k ? 'on' : ''}`} aria-pressed=${show === k} onClick=${() => setShow(k)}>${label}</button>`)}</div>` : null}
      ${d && every.length && !items.length ? html`<p class="none">None of that kind.</p>` : null}
      ${d && !every.length ? html`<p class="none">No feedback yet. Connect the extension in the box above, then point at something on one of your pages.</p>` : null}
      ${fbGroups(items, names).map(([key, name, list]) => {
        // a project's new items can be ticked and sent to crew as one plan; unassigned ones need a project first
        const sendable = key && key !== '-dismissed' ? list.filter((x) => x.status === 'new') : [];
        const ticked = sendable.filter((x) => picked.has(x.id));
        const all = sendable.length > 0 && ticked.length === sendable.length;
        return html`<div key=${key || '-none'} class="group fbgroup" data-repo=${key}>
        <h3>${key && key !== '-dismissed' ? html`<${RepoTag} name=${name} />` : name}<em>${list.length}</em>${sendable.length ? html`<button type="button" class="btn small fball" onClick=${() => pick(sendable.map((x) => x.id), !all)}>${all ? 'None' : 'All new'}</button>` : null}</h3>
        ${ticked.length ? html`<form class="fbsend" onSubmit=${(e) => e.preventDefault()}>
          <input aria-label=${`Note for ${name}`} placeholder="Note for crew (optional), e.g. backend first" value=${notes[key] || ''} onInput=${(e) => setNotes((o) => ({ ...o, [key]: e.target.value }))} />
          <${Act} kind="go" small run=${() => send(key, ticked.map((x) => x.id))}>Send ${ticked.length} to crew<//>
        </form>` : null}
        <${Some} items=${list} max=${key === '-dismissed' ? 0 : 25} each=${(x) => html`<div key=${x.id} class=${`fbrow ${sendable.includes(x) ? 'pickable' : ''}`} data-id=${x.id}>
          ${sendable.includes(x) ? html`<input type="checkbox" class="fbpick" aria-label="Send this one" checked=${picked.has(x.id)} onChange=${(e) => pick([x.id], e.target.checked)} />` : null}
          <a class=${`plan fb ${x.status}`} href=${`#/feedback/${encodeURIComponent(x.id)}`} aria-current=${x.id === id ? 'true' : null}>
            <b>${x.kind === 'insight' ? html`<i class="fbcat insight">Insight</i>` : null}<i class=${`fbcat ${x.category}`}>${FB_CAT[x.category] || x.category}</i>${firstLine(x.comment)}</b>
            <span>${[x.host || 'a page', when(x.receivedAt || x.createdAt), x.status !== 'new' ? FB_STATE[x.status] : null].filter(Boolean).join(', ')}</span>
          </a></div>`} />
      </div>`;
      })}
      ${d?.tours?.length ? html`<${Tours} tours=${d.tours} names=${names} act=${act} again=${again} />` : null}
    </section>
    <section class="reader" aria-label="Feedback item">${id
      ? it ? html`<${FbReader} key=${id} it=${it} names=${names} act=${act} again=${again} />` : d ? html`<div class="empty"><h1>Not there</h1><p>This item is gone. <a href="#/feedback">All feedback</a></p></div>` : html`<${Waiting} lines=${6}>Opening the item<//>`
      : html`<div class="empty">${d && !items.length
        ? html`<h1>No feedback yet</h1><p>Copy the token from “Connect the extension” on the left into the crew extension, and put the extension’s id there. Then click on anything on one of your pages and say what is wrong: it shows up here.</p>`
        : html`<h1>Pick an item</h1><p>Read what was said, see the screenshot and the element, then dismiss it or move it to the right project.</p>`}</div>`}</section>
  </div>`;
}

/** The extension's guided tours, grouped by project. Every name, pattern and step is text (htm makes text nodes), never markup. */
function Tours({ tours, names, act, again }) {
  const known = [...names, ...new Set(tours.map((t) => t.repo).filter((r) => r && !names.includes(r)))];
  const groups = [['', 'Unassigned', tours.filter((t) => !t.repo)], ...known.map((r) => [r, r, tours.filter((t) => t.repo === r)])].filter(([, , l]) => l.length);
  return html`<div class="fbtours" aria-label="Tours"><h2>Tours</h2>${groups.map(([key, name, list]) => html`<div key=${key || '-none'} class="group fbgroup" data-repo=${key}>
    <h3>${key ? html`<${RepoTag} name=${name} />` : name}<em>${list.length}</em></h3>
    ${list.map((t) => html`<${TourRow} key=${t.id} t=${t} names=${names} act=${act} again=${again} />`)}
  </div>`)}</div>`;
}

function TourRow({ t, names, act, again }) {
  const [to, setTo] = useState('');
  const sent = ['queued', 'working', 'landed'].includes(t.status);
  const mine = t.repo || '';
  return html`<details class=${`fbtour plan fb ${t.status || 'new'}`} data-id=${t.id}>
    <summary><b><i class="fbcat insight">Tour</i>${t.name}</b> <span>${[`${t.steps.length} step${t.steps.length === 1 ? '' : 's'}`, sent ? FB_STATE[t.status] : null].filter(Boolean).join(', ')}</span></summary>
    <div class="fbitem">
      <p class="hint">${t.origin || 'no origin'}${t.unit ? html`. Unit <code>${t.unit}</code>` : null}</p>
      ${t.urlPatterns.length ? html`<h4>Pages</h4><ul class="fbsel">${t.urlPatterns.map((u, i) => html`<li key=${i}><code>${u}</code></li>`)}</ul>` : null}
      <h4>Steps</h4>
      <ol class="fbsteps">${t.steps.map((st, i) => html`<li key=${i}><b>${st.title || '(no title)'}</b> <span class="hint">${st.placement}${st.waitForClick ? ', waits for a click' : ''}</span>${st.body ? html`<br />${st.body}` : null}<br /><code>${st.selectors.join(' | ')}</code></li>`)}</ol>
      <div class="acts">
        <${Act} kind="go" disabled=${!mine || sent} run=${() => act('/api/tour-send', { repo: mine, id: t.id }).then(again)}>${sent ? FB_STATE[t.status] : 'Add to the project'}<//>
        <label class="pick">Move to <select aria-label="Project" value=${to} onChange=${(e) => setTo(e.target.value)}><option value="" disabled>choose a project</option>${names.filter((x) => x !== t.repo).map((x) => html`<option value=${x}>${x}</option>`)}${t.repo ? html`<option value="-">Unassigned</option>` : null}</select></label>
        <${Act} disabled=${!to} run=${() => act('/api/tour-move', { id: t.id, repo: to === '-' ? null : to }).then(() => { setTo(''); again(); })}>Move<//>
        <${Act} run=${() => act('/api/tour-remove', { id: t.id }).then(again)}>Remove<//>
      </div>
      ${!mine ? html`<p class="hint">Move it to a project first: that is where it is added.</p>` : null}
    </div>
  </details>`;
}

/** The Connect box (token, extension id, port) and which page origin belongs to which project. */
function FbSetup({ d, names, act, again }) {
  const [ext, setExt] = useState('');
  const [snip, setSnip] = useState(d.config.trackerSnippet || '');
  const [origin, setOrigin] = useState('');
  const [repo, setRepo] = useState('');
  const maps = Object.entries(d.config.origins).sort(([a], [b]) => a.localeCompare(b));
  const map = (o, r) => act('/api/feedback-map', { origin: o, repo: r || null }).then(again);
  return html`<details class="fbsetup" open=${!d.items.length || !d.config.extensions.length}>
    <summary>Connect the extension${d.config.extensions.length ? html` <em>connected</em>` : null}</summary>
    <div class="fbbox">
      <p class="hint">The extension sends to <code>http://127.0.0.1:${d.port}</code> with this token. Paste it into the extension once.</p>
      <p class="fbtoken"><code>${d.token}</code><${Copy} text=${d.token} /></p>
      ${d.config.extensions.length ? html`<p class="hint">Connected: ${d.config.extensions.map((e) => html`<code key=${e}>${e}</code> `)}</p>` : html`<p class="hint">No extension is connected yet: crew answers only an extension whose id is here.</p>`}
      <form class="fbline" onSubmit=${(e) => { e.preventDefault(); act('/api/feedback-map', { extension: ext.trim() }).then(() => { setExt(''); again(); }, () => {}); }}>
        <input aria-label="Extension id" placeholder="Extension id, from chrome://extensions" value=${ext} onInput=${(e) => setExt(e.target.value)} />
        <button type="submit" class="btn small go" disabled=${!ext.trim()}>Connect</button>
      </form>
    </div>
    <div class="fbbox">
      <h4>Tour player</h4>
      <form class="fbline" onSubmit=${(e) => { e.preventDefault(); act('/api/feedback-snippet', { snippet: snip }).then(again, () => {}); }}>
        <input aria-label="Tour player include line" placeholder='<script src="/tour-player.js"></script> (empty: tours are added without one)' value=${snip} onInput=${(e) => setSnip(e.target.value)} />
        <button type="submit" class="btn small" disabled=${snip.trim() === (d.config.trackerSnippet || '')}>Save</button>
      </form>
    </div>
    <div class="fbbox">
      <h4>Pages and their projects</h4>
      ${maps.length ? html`<ul class="fbmaps">${maps.map(([o, r]) => html`<li key=${o}><code>${o}</code><select aria-label=${`Project for ${o}`} value=${r} onChange=${(e) => map(o, e.target.value).catch(() => {})}>${[...new Set([...names, r])].map((x) => html`<option value=${x}>${x}</option>`)}<option value="">forget this page</option></select></li>`)}</ul>` : html`<p class="hint">None yet. A page whose host has a project’s name in it finds that project by itself; any other lands under Unassigned.</p>`}
      <form class="fbline" onSubmit=${(e) => { e.preventDefault(); map(origin.trim(), repo).then(() => { setOrigin(''); setRepo(''); }, () => {}); }}>
        <input aria-label="Page origin" placeholder="localhost:5173" value=${origin} onInput=${(e) => setOrigin(e.target.value)} />
        <select aria-label="Project" value=${repo} onChange=${(e) => setRepo(e.target.value)}><option value="" disabled>project</option>${names.map((x) => html`<option value=${x}>${x}</option>`)}</select>
        <button type="submit" class="btn small" disabled=${!origin.trim() || !repo}>Add</button>
      </form>
    </div>
  </details>`;
}

/** One item: all it carries, every field shown as text: htm makes text nodes of it, never markup. */
function FbReader({ it, names, act, again }) {
  const [to, setTo] = useState('');
  const [remember, setRemember] = useState(true);
  const url = webUrl(it.page?.url);
  const t = it.target;
  const done = () => { setTo(''); again(); };
  const move = () => {
    if (to === '-') return act('/api/feedback-map', { id: it.id, repo: null }).then(done);
    // an unassigned item: optionally remember its page's host for that project (re-homes the others from there too)
    if (!it.repo && remember && it.host) return act('/api/feedback-map', { origin: it.host, repo: to }).then(done);
    return act('/api/feedback-map', { id: it.id, repo: to }).then(done);
  };
  return html`<article class="fbitem">
    <header>
      <a class="back" href="#/feedback">All feedback</a>
      <h1>${it.kind === 'insight' ? html`<i class="fbcat insight">Insight</i>` : null}<i class=${`fbcat ${it.category}`}>${FB_CAT[it.category] || it.category}</i>${firstLine(it.comment)}</h1>
      <p>${FB_STATE[it.status] || it.status}${it.severity && it.severity !== 'normal' ? `, ${it.severity} severity` : ''}${it.kind && it.kind !== 'feedback' ? `, ${it.kind}` : ''}. ${it.repo ? html`For <${RepoTag} name=${it.repo} />` : 'No project yet'}, sent ${ago(it.receivedAt || it.createdAt)}.${it.unit ? html` Unit <code>${it.unit}</code>.` : null}</p>
      <div class="acts">
        ${it.status === 'dismissed' ? html`<${Act} kind="go" run=${() => act('/api/feedback-item', { id: it.id, status: 'new' }).then(again)}>Reopen<//>` : html`<${Act} run=${() => act('/api/feedback-item', { id: it.id, status: 'dismissed' }).then(again)}>Dismiss<//>`}
        <label class="pick">Move to <select value=${to} onChange=${(e) => setTo(e.target.value)}><option value="" disabled>choose a project</option>${names.filter((x) => x !== it.repo).map((x) => html`<option value=${x}>${x}</option>`)}${it.repo ? html`<option value="-">Unassigned</option>` : null}</select></label>
        <${Act} disabled=${!to} run=${move}>Move<//>
        ${!it.repo && it.host && to && to !== '-' ? html`<label class="hint fbremember"><input type="checkbox" checked=${remember} onChange=${(e) => setRemember(e.target.checked)} /> Remember: every page on <code>${it.host}</code> belongs to ${to}</label>` : null}
      </div>
    </header>
    ${it.shot ? html`<img class="fbshot" src=${`/api/feedback-shot?id=${encodeURIComponent(it.id)}`} alt="Screenshot around the element" />` : null}
    <h4>Comment</h4>
    <p class="fbcomment">${it.comment}</p>
    <h4>Page</h4>
    <p class="fburl">${url ? html`<a href=${url} target="_blank" rel="noopener noreferrer">${url}</a>` : html`<code>${it.page?.url || ''}</code>`}${it.page?.title ? html`<br /><span class="hint">${it.page.title}</span>` : null}</p>
    ${it.page?.viewport?.w ? html`<p class="hint">Window ${it.page.viewport.w}×${it.page.viewport.h}, scrolled to ${it.page.scroll?.x || 0},${it.page.scroll?.y || 0}, pixel ratio ${it.page.dpr}</p>` : null}
    ${t ? html`<h4>Element</h4>
      <p class="hint">${[t.tag && `<${t.tag}>`, t.component && `component ${t.component}`, t.bbox?.w ? `${Math.round(t.bbox.w)}×${Math.round(t.bbox.h)} at ${Math.round(t.bbox.x)},${Math.round(t.bbox.y)}` : null].filter(Boolean).join(', ')}</p>
      ${t.selectors?.length ? html`<ul class="fbsel">${t.selectors.map((x, i) => html`<li key=${i}><code>${x}</code></li>`)}</ul>` : null}
      ${t.text ? html`<p>Text: <q>${t.text}</q></p>` : null}
      ${t.html ? html`<pre class="fbhtml"><code>${t.html}</code></pre>` : null}
      ${Object.keys(t.styles || {}).length ? html`<pre><code>${Object.entries(t.styles).map(([k, v]) => `${k}: ${v};`).join('\n')}</code></pre>` : null}` : null}
    ${it.console?.length ? html`<h4>Console</h4><pre class="fbconsole">${it.console.map((c, i) => html`<span key=${i} class=${c.level}>${`[${c.level}] ${c.text}\n`}</span>`)}</pre>` : null}
  </article>`;
}

const DIALOGS = { start: StartDialog, times: TimesDialog, settings: Settings, away: Away, fix: FixDialog, next: NextDialog, space: SpaceDialog };

function parse(hash) {
  const [path, query = ''] = hash.slice(1).split('?');
  const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
  return { kind: parts[0] || '', a: parts[1], b: parts[2], query: new URLSearchParams(query) };
}
/** The page, and the drawer over it when the address names a unit or a project. */
function route() {
  const at = parse(location.hash || '#/');
  const over = ['unit', 'project', 'stuck'].includes(at.kind);
  if (!over) base = location.hash || '#/';
  const under = over ? parse(base) : at;
  return { page: ['plans', 'feedback', 'activity', 'progress', 'agents', 'needs', 'queue', 'landed'].includes(under.kind) ? under.kind : 'board', plan: under.a, query: under.query, drawer: over ? at : null };
}

/** While the first state is on its way: what index.html shows from the first moment, and what it says when it takes longer. */
function Boot({ down }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSlow(true), 3500);
    return () => clearTimeout(t);
  }, []);
  return html`<div class="boot"><span class=${`bars ${down ? '' : 'live'}`}><i></i><i></i><i></i><i></i><i></i></span><h1>${down ? 'crew is not answering' : 'Opening crew'}</h1><p>${down ? html`Start it again in a terminal: <code>crew</code>` : slow ? 'Still reading your projects. Right after a start this takes a few seconds.' : 'Reading your projects, queues and tests'}</p></div>`;
}

function App() {
  const [s, setS] = useState(null);
  const [down, setDown] = useState(0); // failed tries in a row: one or two are a restart, more is trouble
  const told = useRef(null); // the jobs whose end was said already
  const asked = useRef(null); // permission questions already notified: id → Notification
  const ui = useRef(null);
  const [at, setAt] = useState(route);
  const [dialog, setDialog] = useState(null);
  const [toasts, setToasts] = useState([]);
  const [, beat] = useState(0);
  const [clear, setClear] = useState(null); // project → what is safe to clear
  const tag = useRef('');

  const load = useCallback(async () => {
    try {
      const r = await get('/api/state', { have: tag.current }, { quiet: true });
      if (!r.same) {
        tag.current = r.tag;
        setS(r.state);
      } else beat((n) => n + 1); // the clocks move on
      setDown(0);
    } catch {
      setDown((n) => n + 1);
    }
  }, []);
  useEffect(() => {
    let t;
    const loop = async () => {
      if (!document.hidden || noticesOn()) await load(); // hidden: only to notify about questions
      t = setTimeout(loop, 2000);
    };
    loop();
    const seen = () => !document.hidden && load();
    const moved = () => { setAt(route()); setDialog(null); }; // a panel belongs to the page it was opened on
    document.addEventListener('visibilitychange', seen);
    addEventListener('hashchange', moved);
    return () => {
      clearTimeout(t);
      document.removeEventListener('visibilitychange', seen);
      removeEventListener('hashchange', moved);
    };
  }, []);

  useEffect(() => {
    const look = () => !document.hidden && get('/api/tidy', {}, { quiet: true }).then((d) => setClear(d.repos), () => {});
    tidyAgain.run = look;
    look();
    const t = setInterval(look, 60_000);
    return () => clearInterval(t);
  }, []);

  const close = useCallback((id) => setToasts((l) => l.filter((x) => x.id !== id)), []);
  const say = useCallback((text, bad = false) => {
    const id = Math.random();
    setToasts((l) => [...l.slice(-3), { id, text, bad }]);
    setTimeout(() => close(id), bad ? 12_000 : 5000);
  }, []);
  /** One change: sends it, says what happened (`text`: say this instead; null: say nothing), reloads. */
  const act = useCallback(async (path, body, text) => {
    try {
      const r = await post(path, body);
      if (text !== null) say(text || r.text?.split('\n')[0] || 'Done');
      await load();
      return r;
    } catch (e) {
      say(e.message === 'Failed to fetch' ? 'crew is not answering. Start it again in a terminal: crew' : cap(e.message), true);
      throw e;
    }
  }, []);
  const show = useCallback((name, preset) => setDialog({ name, preset }), []);

  useEffect(() => {
    if (!s) return;
    const ended = s.jobs.filter((j) => j.done);
    if (told.current) for (const j of ended) if (!told.current.has(j.id) && (j.said || !j.ok)) say(j.ok ? j.said : `${cap(j.what)}${j.repo ? ` for ${j.repo}` : ''} did not work. ${j.error || ''}`, !j.ok);
    told.current = new Set(ended.map((j) => j.id));
    const first = !asked.current;
    asked.current ??= new Map();
    notices(s.asks || [], asked.current, first);
    // crew's page changed on disk: take the new one, unless you are in the middle of something
    if (ui.current && s.ui && s.ui !== ui.current && !document.querySelector('.panel, .editor, .addplan, .drawer form.form')) location.reload();
    else ui.current ??= s.ui;
    const needs = needRows(s);
    document.title = s.asks?.length ? `(!) ${s.asks.length === 1 ? 'A unit asks you' : `${s.asks.length} units ask you`}` : needs ? `(${needs}) crew` : 'crew';
  }, [s]);

  if (s) setProjects(s.repos.map((r) => r.name));
  if (!s) return html`<${Boot} down=${down > 2} />`;
  const D = dialog && DIALOGS[dialog.name];
  return html`
    <${Top} s=${s} page=${at.page} act=${act} show=${show} />
    <${Busy} />
    ${down > 0 && down < 4 ? html`<div class="alert busy"><${Bars} /><span>Reconnecting to crew</span></div>` : null}
    ${down > 3 ? html`<div class="alert"><span>crew is not answering, so this is the last known state. Start it again in a terminal: <code>crew</code></span></div>` : null}
    <${Alerts} s=${s} act=${act} show=${show} />
    <main class=${at.drawer ? 'has-drawer' : ''}>
      ${at.page === 'plans' ? html`<${Plans} key=${at.query.get('repo')} s=${s} id=${at.plan} query=${at.query} act=${act} show=${show} />` : at.page === 'feedback' ? html`<${Feedback} s=${s} id=${at.plan} act=${act} />` : at.page === 'activity' ? html`<${LookTabs} page="activity" s=${s} /><${Activity} s=${s} show=${show} />` : at.page === 'progress' ? html`<${LookTabs} page="progress" s=${s} /><${Progress} s=${s} act=${act} />` : at.page === 'agents' ? html`<${LookTabs} page="agents" s=${s} /><${Agents} s=${s} act=${act} />` : at.page === 'needs' ? html`<${NeedsPage} s=${s} act=${act} clear=${clear} at=${at.query.get('at')} show=${show} />` : at.page === 'queue' ? html`<${QueuePage} key=${at.plan} s=${s} repo=${at.plan} act=${act} show=${show} />` : at.page === 'landed' ? html`<${LandedPage} key=${at.plan} s=${s} repo=${at.plan} act=${act} />` : html`<${TestBand} s=${s} act=${act} /><${Board} s=${s} act=${act} show=${show} clear=${clear} />`}
      ${at.drawer?.kind === 'stuck' ? html`<${StuckDrawer} key=${`stuck${at.drawer.a}`} s=${s} repo=${at.drawer.a} act=${act} />` : at.drawer?.kind === 'unit' ? html`<${UnitDrawer} key=${`${at.drawer.a}/${at.drawer.b}`} s=${s} repo=${at.drawer.a} id=${at.drawer.b} act=${act} />` : at.drawer ? html`<${ProjectDrawer} key=${at.drawer.a} s=${s} repo=${at.drawer.a} act=${act} show=${show} />` : null}
    </main>
    ${D ? html`<${D} s=${s} act=${act} key=${dialog.name} preset=${dialog.preset} show=${show} clear=${clear} close=${() => setDialog((d) => (d === dialog ? null : d))} />` : null}
    <${Toasts} list=${toasts} close=${close} />`;
}

document.getElementById('app').textContent = '';
render(html`<${App} />`, document.getElementById('app'));
