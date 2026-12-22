// The status screen as pure data: frame() turns a snapshot into exactly `rows - 1` lines, each at
// most `cols - 1` characters, as segments { t, c?, b? } (text, colour, bold). Never taller than the
// terminal: Ink clears the whole screen on every render once its output reaches the terminal's
// height, which is what made the old dashboard blink. Pure, so tests check the size.

import { ago, clock, short, until } from './data.mjs';
import { autoConfig } from '../engine/auto.mjs';
import { cachedNote } from '../../plugin/lib/lanes/stage-cache.mjs';
import { worktreeName } from '../engine/units.mjs';


export const C = { accent: 'cyan', ok: 'green', bad: 'red', warn: 'yellow', dim: 'gray', unit: 'magenta' };
const SPIN = ['◐', '◓', '◑', '◒'];
export const STATE_ICON = { running: ['▶', C.accent], queued: ['○', C.dim], landed: ['✓', C.ok], blocked: ['✗', C.bad], stalled: ['‖', C.warn], failed: ['✗', C.bad], skipped: ['↷', C.dim], dropped: ['–', C.dim] };
const LAND_ICON = { released: ['●', C.dim], green: ['✓', C.ok], clean: ['○', C.ok], firstBad: ['✗', C.bad], red: ['✗', C.bad], testing: ['◐', C.accent], inconclusive: ['?', C.warn], untested: ['·', C.warn], reverted: ['↩', C.warn] };
const SRC = { crew: 'crew', 'crew-fix': 'fix', session: 'session', lane: 'lane', direct: 'hand', revert: 'revert' };
const ORDER = { running: 0, queued: 1, blocked: 2, stalled: 2, failed: 2, landed: 3, skipped: 4, dropped: 5 };

const s = (t, c, b) => ({ t: String(t ?? ''), c, b });
const pad = (t, n) => {
  const x = String(t ?? '');
  return x.length > n ? `${x.slice(0, Math.max(0, n - 1))}…` : x.padEnd(n);
};

/** Cuts a line of segments to `w` characters. */
export function fit(segs, w) {
  const out = [];
  let left = w;
  for (const g of segs) {
    if (left <= 0) break;
    if (g.t.length <= left) {
      out.push(g);
      left -= g.t.length;
    } else {
      out.push({ ...g, t: `${g.t.slice(0, Math.max(0, left - 1))}…` });
      left = 0;
    }
  }
  return out;
}
export const lineText = (segs) => segs.map((g) => g.t).join('');

const rule = (title, w, right = '', color = C.accent) => {
  const t = title ? ` ${title} ` : '';
  const r = right ? ` ${right} ` : '';
  return [s('──', C.dim), s(t, color, true), s('─'.repeat(Math.max(2, w - t.length - r.length - 4)), C.dim), s(r, C.dim), s('──', C.dim)];
};

const laneRed = (g = {}) => g.lastRed && (!g.lastGreen || g.lastRed.at > g.lastGreen.at);
const modelTag = (u) => `${(u.model || '').replace('claude-', '').replace(/-\d.*$/, '')}${u.effort ? `/${u.effort.replace('medium', 'med')}` : ''}`;

/** The units the screen lists: open ones, and ones that ended in this run (or the last hour). */
export function unitRows(repos, run, now = Date.now()) {
  const since = run ? Date.parse(run.startedAt) - 3_600_000 : now - 12 * 3_600_000;
  const rows = [];
  for (const r of repos) for (const u of r.units) if (['running', 'queued'].includes(u.state) || (u.endedAt && Date.parse(u.endedAt) >= since)) rows.push({ repo: r, u });
  return rows.sort((a, b) => (ORDER[a.u.state] ?? 9) - (ORDER[b.u.state] ?? 9) || String(b.u.endedAt || '').localeCompare(String(a.u.endedAt || '')));
}

function repoLines(r, snap, run, watch, w, spin) {
  const g = r.gate || {};
  const red = laneRed(g);
  const testing = snap.runner?.alive && snap.runner.current?.repo === r.name ? snap.runner.current : g.running;
  const c = r.counts || {};
  const badN = (c.blocked || 0) + (c.failed || 0) + (c.stalled || 0);
  let status;
  if (testing?.sha) status = s(`${spin} testing ${short(testing.sha)}${testing.stage ? ` · ${testing.stage}${testing.idx != null ? ` ${testing.idx + 1}/${testing.of}` : ''}` : ''}${testing.cached?.length ? ` · ${cachedNote(testing.cached)}` : ''}`, C.accent);
  else if (red && g.lastRed.cause === 'env') status = s(`! ${g.lastRed.stage} fails here and on the last green (machine/flaky, not a land)`, C.warn);
  else if (red) status = s(`✗ RED ${g.lastRed.stage} @ ${short(g.lastRed.sha)}${g.firstBad ? ` ← ${g.firstBad.land}` : ''}`, C.bad);
  else if (g.inconclusive?.sha === r.head) status = s(`? ${g.inconclusive.stage} timed out`, C.warn);
  else if (r.head && g.lastGreen?.sha === r.head) status = s(`✓ head is green${g.lastRun?.sha === r.head && g.lastRun.cached?.length ? ` (${cachedNote(g.lastRun.cached)})` : ''}`, C.ok);
  else if (r.head) status = s('· head not tested yet', C.dim);
  else status = s('· lane unreadable', C.dim);
  const width = r.project?.crew?.maxParallel ?? 0;
  const auto = autoConfig(r.project?.crew) || run?.autoOn?.includes(r.name);
  const lines = [
    [
      s(pad(r.name, 11), C.unit, true),
      s(pad(`${r.lane} @ ${short(r.head)}`, 18), C.dim),
      g.lastGreen ? s(pad(`green ${short(g.lastGreen.sha)} ${g.lastGreen.sha === r.head ? '= head' : ago(g.lastGreen.at)}`, 27), C.ok) : s(pad('no green yet', 27), C.dim),
      s(pad(`${width}w${auto ? '+auto' : ''}`, 8), C.dim),
      s(`▶${c.running || 0} `, C.accent),
      s(`○${c.queued || 0} `, C.dim),
      s(`✓${c.landed || 0} `, C.ok),
      s(pad(`✗${badN}`, 5), badN ? C.bad : C.dim),
      status,
    ],
  ];
  if (run?.greenFirst?.includes(r.name)) {
    const wr = watch?.[r.name];
    const held = !run.greenAt?.[r.name] && !wr?.gaveUp;
    lines.push([s(' '.repeat(11)), s(held ? '◎ first debug: units wait for a green head' : run.greenAt?.[r.name] ? `✓ first debug done ${clock(run.greenAt[r.name])}` : '◌ first debug given up: units run', held ? C.warn : C.ok), s(wr?.verdict ? ` · watch ${clock(wr.at)}: ${wr.verdict} → ${wr.action}` : '', C.dim)]);
  }
  return lines.map((l) => fit(l, w));
}

const WHERE_SHORT = { released: 'in main', green: 'green', clean: 'pre-bad', firstBad: 'FIRST BAD', red: 'red', testing: 'testing', inconclusive: '?', untested: 'untested', reverted: 'reverted' };
/** One land: icon, [repo,] time, sha, crew/session, unit or branch, where it stands, what it was about. */
function landLine(l, w, withRepo = false) {
  const [icon, col] = LAND_ICON[l.where] || ['·', C.dim];
  const today = new Date(l.at).toDateString() === new Date().toDateString();
  return fit(
    [
      s('  '),
      s(`${icon} `, col),
      withRepo ? s(pad(l.repo, 9), C.unit) : s(''),
      s(pad(today ? clock(l.at) : `${new Date(l.at).toISOString().slice(5, 10)}`, 6), C.dim),
      s(pad(short(l.sha), 8), C.dim),
      s(pad(SRC[l.source] || l.source, 8), l.source === 'session' ? C.accent : C.dim),
      s(pad(l.unit || (l.branch || '').replace(/^worktree-/, '') || 'by hand', 26), undefined, l.where === 'firstBad'),
      s(pad(WHERE_SHORT[l.where] || l.where, 10), col),
      s(l.title || '', C.dim),
    ],
    w,
  );
}

function unitLine(row, on, w, now) {
  const { repo, u } = row;
  const [icon, col] = STATE_ICON[u.state] || ['·', C.dim];
  const age = u.state === 'running' && u.startedAt ? `${Math.round((now - Date.parse(u.startedAt)) / 60_000)}/${u.budgetMin || '?'}m` : u.endedAt ? clock(u.endedAt) : '';
  return fit(
    [s(on ? '❯ ' : '  ', C.accent), s(`${icon} `, col), s(pad(repo.name, 9), C.unit), s(pad(u.id, 30), undefined, on), s(pad(u.state, 9), col), s(pad(age, 9), C.dim), s(pad(modelTag(u), 12), C.dim), s(u.result || u.scope || '', C.dim)],
    w,
  );
}

function detailLines(row, w) {
  if (!row) return [];
  const { repo, u } = row;
  const L = [[s(`${repo.name}/${u.id}`, undefined, true), s(`  ${u.state}${u.routing ? ` · ${u.routing}` : ''}`, C.dim)], [s(u.scope || '')]];
  if (u.done) L.push([s(`done when: ${u.done}`, C.dim)]);
  if (u.edits?.length) L.push([s(`edits: ${u.edits.join(', ')}`, C.dim)]);
  if (u.after?.length) L.push([s(`after: ${u.after.join(', ')}`, C.dim)]);
  if (u.plan) L.push([s(`plan: ${u.plan}`, C.dim)]);
  if (u.agent) L.push([s(`session ${u.agent}: claude attach ${u.agent} · worktree ${repo.path}/.claude/worktrees/${worktreeName(u)}`, C.dim)]);
  if (u.result) L.push([s(u.result, u.state === 'landed' ? C.ok : C.warn)]);
  return L.map((l) => fit([s('│ ', C.dim), ...l], w));
}

/** 72000 → "1m12", 9000 → "9s", 3780000 → "1h03". */
export const dur = (ms) => {
  if (ms == null || !Number.isFinite(ms)) return '';
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m${String(sec % 60).padStart(2, '0')}`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
};

const STAGE_ICON = { pass: ['✓', C.ok], cached: ['✓', C.dim], fail: ['✗', C.bad], timeout: ['?', C.warn], slept: ['?', C.warn], overloaded: ['?', C.warn] };
const TEST_ICON = { pass: ['✓', C.ok], fail: ['✗', C.bad], skip: ['↷', C.dim] };

/** The gate in flight as one line of stages: done ones with their time, the running one, the rest to come. */
function stageLine(cur, live, now, spin) {
  const names = cur.names || (cur.stage ? [cur.stage] : []);
  const done = new Map((cur.done || []).map((d) => [d.name, d]));
  const segs = [s('  ')];
  names.forEach((n, i) => {
    if (i) segs.push(s(' · ', C.dim));
    const d = done.get(n);
    if (d) {
      const [icon, col] = STAGE_ICON[d.status] || ['·', C.dim];
      segs.push(s(`${icon} ${n} ${d.status === 'cached' ? 'cached' : dur(d.ms)}`, col));
    } else if (n === cur.stage) {
      const pct = live?.stage === n && live.tests?.progress != null ? ` ${live.tests.progress}%` : '';
      segs.push(s(`${spin} ${n} ${cur.stageSince ? dur(now - Date.parse(cur.stageSince)) : ''}${pct}`, cur.waiting ? C.warn : C.accent, true));
    } else segs.push(s(`○ ${n}`, C.dim));
  });
  return segs;
}

const bar = (pct, w) => {
  const n = Math.max(4, Math.min(40, w));
  const full = Math.round(((pct || 0) / 100) * n);
  return `${'█'.repeat(full)}${'░'.repeat(n - full)}`;
};

/** One repo in the runner's lane list: where its lane stands for the runner. */
function runnerLaneLine(r, on, snap, w, spin) {
  const g = r.gate || {};
  const cur = snap.runner?.alive ? snap.runner.current : null;
  const asked = snap.requests?.[r.name];
  let st;
  if (cur?.repo === r.name) st = s(`${spin} testing ${cur.lane} ${short(cur.sha)}${cur.stage ? ` · ${cur.stage}` : ''}`, C.accent);
  else if (laneRed(g)) st = s(`✗ RED ${g.lastRed.stage} @ ${short(g.lastRed.sha)}${g.lastRed.cause ? ` (${g.lastRed.cause})` : ''}${g.firstBad ? ` ← ${g.firstBad.land}` : ''}`, g.lastRed.cause === 'env' ? C.warn : C.bad);
  else if (g.inconclusive?.sha === r.head) st = s(`? ${g.inconclusive.stage} timed out ${g.inconclusive.count || 1}×`, C.warn);
  else if (r.head && g.lastGreen?.sha === r.head) st = s('✓ head is green', C.ok);
  else if (r.head) st = s('· head not tested yet', C.dim);
  else st = s('· lane unreadable', C.dim);
  return fit(
    [
      s(on ? '❯ ' : '  ', C.accent),
      s(pad(r.name, 13), C.unit, on),
      s(pad(`${r.lane} @ ${short(r.head)}`, 18), C.dim),
      s(pad(g.lastRun ? `ran ${ago(g.lastRun.at)}` : 'never ran', 17), C.dim),
      st,
      asked ? s(`  ⏳ asked ${ago(asked.at)}${asked.reason && asked.reason !== 'asked' ? ` (${asked.reason})` : ''}`, C.warn) : s(''),
    ],
    w,
  );
}

/** The last gate record of the picked lane: its stages with times, then its failing tests. */
function recordLines(rec, w) {
  if (!rec) return [fit([s('│ ', C.dim), s('no gate record for this head yet', C.dim)], w)];
  const L = [[s(`${short(rec.sha)} `, undefined, true), s(`${rec.ok ? 'green' : rec.inconclusive ? `inconclusive (${rec.inconclusive})` : 'red'} · ${ago(rec.at)}`, rec.ok ? C.ok : rec.inconclusive ? C.warn : C.bad)]];
  const st = [];
  for (const x of rec.stages || []) {
    const [icon, col] = STAGE_ICON[x.status] || ['·', C.dim];
    if (st.length) st.push(s(' · ', C.dim));
    st.push(s(`${icon} ${x.name} ${x.status === 'cached' ? 'cached' : dur(x.ms)}${x.flaky ? ' flaky' : ''}${x.blocking === false ? ' (advisory)' : ''}`, col));
  }
  if (st.length) L.push(st);
  const fails = (rec.stages || []).flatMap((x) => (x.failures || []).map((f) => `${x.name}: ${f}`));
  for (const f of fails.slice(0, 6)) L.push([s(`✗ ${f}`, C.bad)]);
  if (fails.length > 6) L.push([s(`… ${fails.length - 6} more failing`, C.dim)]);
  return L.map((l) => fit([s('│ ', C.dim), ...l], w));
}

/** The runner view's body: lines to push, and the lane rows (for selection). */
function runnerBody(snap, { W, room, sel, detail, record, now, spin }) {
  const out = [];
  const rn = snap.runner;
  const cur = rn?.alive ? rn.current : null;
  const live = cur && snap.live && (!snap.live.sha || snap.live.sha === cur.sha || cur.probe) ? snap.live : null;
  const liveNow = live && (!live.stage || live.stage === cur.stage) ? live : null; // the tail of a finished stage is not this one's
  const right = rn?.alive ? `up · cap ${Math.round((snap.cap || 0) * 100)}%${snap.runnerPaused ? ' · PAUSED' : ''} · r or esc: back` : 'r or esc: back';
  out.push(rule('Runner', W, right));
  if (!rn?.alive) out.push(fit([s('✗ the runner is down: nothing gets tested. ', C.bad), s('crew runner install', C.accent, true)], W));
  else if (cur) {
    const probe = cur.probe?.kind === 'confirm' ? ' · confirming the red at the last green' : cur.probe?.kind === 'bisect' ? ` · bisecting: probe ${short(cur.probe.sha)}` : '';
    out.push(
      fit(
        [
          s(`${spin} testing `, C.accent, true),
          s(`${cur.repo}/${cur.lane}`, C.unit, true),
          s(` @ ${short(cur.sha)}`, C.dim),
          s(` · since ${clock(cur.since)} (${dur(now - Date.parse(cur.since))})`, C.dim),
          s(probe, C.warn),
          cur.waiting ? s(` · waiting for ${cur.waiting}`, C.warn) : s(''),
          snap.runnerPaused ? s(' · paused: this gate finishes, no new one starts', C.warn) : s(''),
        ],
        W,
      ),
    );
    out.push(fit(stageLine(cur, liveNow, now, spin), W));
  } else {
    out.push(fit([s(snap.runnerPaused ? '‖ paused: no new gate starts (p resumes)' : '· idle: nothing due', snap.runnerPaused ? C.warn : C.dim), rn.last ? s(`  · last ${ago(rn.last.at, now)}: ${rn.last.line}`, C.dim) : s('')], W));
  }

  // lanes and history: fixed size; tests and output share the rest
  const lanes = snap.repos.map((r, i) => runnerLaneLine(r, i === sel, snap, W, spin));
  const det = detail ? recordLines(record, W) : [];
  const histN = Math.max(2, Math.min(6, Math.floor(room / 6)));
  const left = room - out.length - (1 + lanes.length + det.length) - (1 + histN);
  const tests = liveNow?.tests;
  const tailLines = String(liveNow?.tail || '').split('\n').map((l) => l.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')).filter((l) => l.trim());
  const testLines = tests ? tests.recent.length + tests.running.length + tests.failed.length : 0;
  // test lines: the output gets a third of the room (at most 8); none: the output gets it all but the Tests rule and line
  const outN = !cur ? 0 : Math.max(0, testLines ? Math.min(8, Math.floor(left / 3)) : left - 3);
  let testN = Math.max(0, left - (outN ? outN + 1 : 0));

  if (cur && testN > 1) {
    const has = tests && (tests.recent.length || tests.running.length || tests.failed.length || tests.progress != null);
    const fN = tests?.failedN ?? tests?.failed?.length ?? 0;
    out.push(rule('Tests', W, has ? [tests.progress != null && `${tests.progress}%`, tests.running.length && `${tests.running.length} running`, fN && `${fN} failed`].filter(Boolean).join(' · ') : '', fN ? C.bad : C.accent));
    testN--;
    const T = [];
    if (!has) T.push([s(`  ${liveNow ? 'no test lines in this stage’s output (see Output)' : cur.waiting ? `waiting for ${cur.waiting}` : 'starting…'}`, C.dim)]);
    else {
      if (tests.progress != null) T.push([s('  '), s(bar(tests.progress, W - 12), fN ? C.bad : C.accent), s(` ${tests.progress}%`, undefined, true)]);
      for (const f of tests.failed.slice(0, Math.max(1, Math.floor(testN / 3)))) T.push([s('  ✗ ', C.bad), s(f, C.bad)]);
      if (tests.failed.length && fN > tests.failed.length) T.push([s(`    … ${fN - tests.failed.length} more failed`, C.dim)]);
      for (const n of [...tests.running].reverse()) T.push([s(`  ${spin} `, C.accent), s(n)]);
      for (const d of tests.recent.filter((x) => x.status !== 'fail')) { // failures are listed above
        const [icon, col] = TEST_ICON[d.status] || ['·', C.dim];
        T.push([s(`  ${icon} `, col), s(d.name, d.status === 'fail' ? C.bad : C.dim)]);
      }
    }
    out.push(...T.slice(0, testN).map((l) => fit(l, W)));
    for (let i = Math.min(T.length, testN); i < testN; i++) out.push([]);
  } else if (!cur) {
    for (let i = 0; i < left; i++) out.push([]);
  }
  if (cur && outN) {
    out.push(rule('Output', W, liveNow ? `${clock(liveNow.at)}` : ''));
    const shown = tailLines.slice(-outN);
    for (const l of shown) out.push(fit([s(`  ${l}`, C.dim)], W));
    for (let i = shown.length; i < outN; i++) out.push(i === 0 && !shown.length ? [s('  no output yet', C.dim)] : []);
  }
  out.push(rule('Lanes', W, 'enter: last run · t: test now'));
  out.push(...lanes.flatMap((l, i) => (i === sel ? [l, ...det] : [l])));
  if (!snap.repos.length) out.push([s('  no repos: crew add <path>', C.dim)]);
  out.push(rule('History', W, 'crew runner log'));
  const hist = (snap.runnerLog || []).slice(-histN);
  for (const l of hist) {
    const at = Date.parse(`${l.slice(0, 16).replace(' ', 'T')}:00Z`); // the log's stamps are UTC
    const when = Number.isNaN(at) ? l.slice(11, 16) : new Date(at).toDateString() === new Date(now).toDateString() ? clock(new Date(at).toISOString()) : `${new Date(at).toDateString().slice(4, 10)} ${clock(new Date(at).toISOString())}`;
    out.push(fit([s(`  ${pad(when, 14)}`, C.dim), s(l.slice(18), /: RED|error|reverted/.test(l) ? C.bad : /: green/.test(l) ? C.ok : C.dim)], W));
  }
  for (let i = hist.length; i < histN; i++) out.push(i === 0 && !hist.length ? [s('  no gates yet', C.dim)] : []);
  return out;
}

/** Soft ceiling the tour warns over: units at once across every repo. */
export const TOUR_TOTAL = 10;

/** What the tour suggests for one repo, from what is waiting in it and how its lane stands. */
export function tourHint(r) {
  const c = r.counts || {};
  const w = r.project?.crew?.maxParallel ?? 0;
  const g = r.gate || {};
  if (r.gateOff) return ['the runner never tests this repo: nothing it lands reaches main by itself', C.warn];
  if (laneRed(g) && g.lastRed.cause !== 'env') return [`its lane is red (${g.lastRed.stage}): width 1 leaves room for the fix; more units pile onto a red lane`, C.bad];
  if (c.queued && !w) return [`${c.queued} unit(s) queued that never launch at width 0`, C.warn];
  if (!c.queued && !c.running && w) return ['nothing queued: the width only matters once work comes in (a plan, or auto)', C.dim];
  if (c.queued > w * 3 && w) return [`${c.queued} queued for ${w} at a time: more width clears it sooner`, C.accent];
  return ['looks fine as it is', C.ok];
}

/** The guided tour: an intro, one card per repo (width, auto, tested by the runner), a summary. */
function tourBody(snap, { W, room, step }) {
  const out = [];
  const n = snap.repos.length;
  const total = snap.repos.reduce((a, r) => a + (r.project?.crew?.maxParallel ?? 0), 0);
  const at = Math.max(0, Math.min(step, n + 1));
  out.push(rule('Tour', W, `${at + 1}/${n + 2} · enter next · b back · esc skip`));
  const line = (t, c, b) => out.push(fit([s(`  ${t}`, c, b)], W));
  if (at === 0) {
    line('Before the runner view: which repos crew works in, and how hard.', undefined, true);
    line('');
    line('width   how many agents (units) run in a repo at once. 0 = nothing launches there; work just queues.');
    line('auto    crew finds its own work in the repo (from its sources and commands) instead of only your plans.');
    line('tested  the runner gates the repo\'s lane and releases green commits to main. Off = it never does.');
    line('');
    line(`Right now: ${snap.repos.map((r) => `${r.name} ${r.project?.crew?.maxParallel ?? 0}`).join(' · ') || 'no repos'}  (total ${total})`, C.dim);
    line('Every change saves at once, the same as `crew set <repo> width <n>`.', C.dim);
  } else if (at <= n) {
    const r = snap.repos[at - 1];
    const c = r.counts || {};
    const w = r.project?.crew?.maxParallel ?? 0;
    const auto = Boolean(autoConfig(r.project?.crew));
    const g = r.gate || {};
    out.push(fit([s('  '), s(r.name, C.unit, true), s(`  ${r.path}`, C.dim)], W));
    out.push(fit([s(`  lane ${r.lane} @ ${short(r.head)} · `, C.dim), laneRed(g) ? s(`red in ${g.lastRed.stage}`, C.bad) : g.lastGreen?.sha === r.head ? s('head is green', C.ok) : s('head untested', C.dim), s(` · units ▶${c.running || 0} ○${c.queued || 0} ✓${c.landed || 0}`, C.dim)], W));
    line('');
    out.push(fit([s('  width   '), s('◀ ', C.dim), s(String(w), w ? C.accent : C.warn, true), s(' ▶', C.dim), s(`   ${w ? `${w} unit${w > 1 ? 's' : ''} at once` : 'nothing launches'}${r.width == null ? ' (project.json default)' : ''}`, C.dim)], W));
    out.push(fit([s('  auto    '), s(auto ? 'on ' : 'off', auto ? C.ok : C.dim, true), s('   crew finds its own work here', C.dim)], W));
    out.push(fit([s('  tested  '), s(r.gateOff ? 'off' : 'on ', r.gateOff ? C.warn : C.ok, true), s('   the runner gates and releases this lane', C.dim)], W));
    line('');
    const [hint, col] = tourHint(r);
    out.push(fit([s('  → ', col), s(hint, col)], W));
    line('');
    line('←→ width · a auto · g tested · d back to project.json defaults', C.dim);
  } else {
    line('Set. The lineup:', undefined, true);
    for (const r of snap.repos) {
      const w = r.project?.crew?.maxParallel ?? 0;
      out.push(fit([s(`  ${pad(r.name, 16)}`, C.unit), s(pad(`width ${w}`, 10), w ? C.accent : C.dim), s(pad(autoConfig(r.project?.crew) ? 'auto on' : 'auto off', 10), C.dim), s(r.gateOff ? 'not tested' : 'tested', r.gateOff ? C.warn : C.dim)], W));
    }
    line('');
    line(`total ${total} unit(s) at once${total > TOUR_TOTAL ? ` · over ${TOUR_TOTAL}: units start slowing each other and the runner's tests down` : ''}`, total > TOUR_TOTAL ? C.warn : C.ok);
    line('Widths only launch work during a run: /crew in Claude Code, or crew go.', C.dim);
    line('enter: on to the runner view · w brings this tour back', C.dim);
  }
  while (out.length < room) out.push([]);
  return out.slice(0, room);
}

export const RUNNER_HELP = [
  ['w', 'the tour: width, auto and testing per repo'],
  ['r', 'the runner: the gate in flight, its stages, tests and output; every lane; the gate history'],
  ['  ↑ ↓', 'pick a lane (runner view)'],
  ['  enter', "the picked lane's last gate: stages, times, failing tests"],
  ['  t', "test the picked lane's head next"],
  ['  p', 'pause / resume the runner (the gate in flight finishes)'],
];

export const HELP = [
  ['o', 'open the app in the browser: board, tests, plans, all by mouse (crew)'],
  ['↑ ↓', 'pick a unit (j / k too)'],
  ['enter', 'details of the unit'],
  ['t', "test the picked unit's lane now"],
  ['T', 'tick now'],
  ['p', 'pause / resume launching'],
  ['f', 'feed only (the whole log)'],
  ...RUNNER_HELP,
  ['l', 'landed: every land in each lane (crew units and Claude Code sessions) against main, green, red'],
  ['?', 'this help'],
  ['q', 'quit the screen (the run goes on in the background)'],
  ['', ''],
  ['/crew', 'in Claude Code: start a run, add work in plain words, change anything'],
  ['crew go', 'hard launch: crew picks plans, widths and times itself'],
];

/**
 * @param {object} snap   data.mjs snapshot()
 * @param {object} o      { cols, rows, sel, detail, view: 'main'|'help'|'feed'|'landed'|'runner'|'tour' (sel = the tour's step), loop, watch, now, msg, landed (readLanded() per repo), record (the picked lane's gate record, runner view) }
 * @returns {{ lines: object[][], rows: object[] }}  lines: exactly rows-1 of them; rows: the unit list (the repos in the runner view), for selection
 */
export function frame(snap, { cols = 100, rows = 40, sel = 0, detail = false, view = 'main', loop = null, watch = null, now = Date.now(), msg = null, landed = null, record = null } = {}) {
  const W = Math.max(20, cols - 1);
  const H = Math.max(6, rows - 1);
  const spin = SPIN[Math.floor(now / 1000) % SPIN.length];
  const run = snap.run;
  const list = unitRows(snap.repos, run || snap.lastRun, now);
  const out = [];

  // header
  const right = [
    s(' loop ', C.dim),
    loop?.running ? s('on', C.ok) : run ? s('OFF', C.bad) : s('-', C.dim),
    s(' · runner ', C.dim),
    snap.runner?.alive ? s(`up ${Math.round((snap.cap || 0) * 100)}%`, C.ok) : s('down', C.bad),
    s(` · disk ${snap.freeGB != null ? `${snap.freeGB.toFixed(0)} GB` : '?'}`, C.dim),
    snap.usage?.sevenDay != null ? s(` · week ${Math.round(snap.usage.sevenDay)}%`, snap.usage.sevenDay >= 85 ? C.warn : C.dim) : s(''),
  ];
  const left = run
    ? [s('crew ', C.accent, true), s(Date.parse(run.stopLaunchAt) > now ? 'working' : Date.parse(run.greenBy) > now ? 'winding down' : 'ending', run.paused ? C.warn : C.ok, true), run.paused ? s(' PAUSED', C.warn, true) : s(''), s('  new work until ', C.dim), s(clock(run.stopLaunchAt), undefined, true), s(` (${until(run.stopLaunchAt, now)})`, C.dim), s(' · green by ', C.dim), s(clock(run.greenBy), undefined, true), s(` (${until(run.greenBy, now)})`, C.dim), run.dryRun ? s(' DRY RUN', C.warn, true) : s('')]
    : [s('crew ', C.accent, true), s('no run', C.dim, true), s(snap.lastRun?.endedAt ? `  last one ended ${ago(snap.lastRun.endedAt, now)}` : '', C.dim)];
  const lw = lineText(left).length;
  const rw = lineText(right).length;
  out.push(lw + rw + 2 <= W ? [...left, s(' '.repeat(W - lw - rw)), ...right] : fit(left, W));
  if (!run) out.push(fit([s('start one: ', C.dim), s('/crew', C.accent, true), s(' in Claude Code (asks once), or ', C.dim), s('crew go', C.accent, true), s(' (hard launch: no questions)', C.dim)], W));
  else if (!loop?.running) out.push(fit([s('! the background loop is not running: nothing launches or lands. ', C.bad), s('crew bg start', C.accent, true)], W));

  if (view === 'tour') {
    out.push(...tourBody(snap, { W, room: H - 1 - out.length, step: sel }));
    const foot = msg ? [s(msg.text, msg.level === 'warn' ? C.warn : C.accent)] : [s('←→ width · a auto · g tested · d defaults · enter next · b back · esc skip · q quit', C.dim)];
    out.length = Math.min(out.length, H - 1);
    while (out.length < H - 1) out.push([]);
    out.push(fit(foot, W));
    return { lines: out.map((l) => fit(l, W)), rows: snap.repos };
  }
  if (view === 'runner') {
    out.push(...runnerBody(snap, { W, room: H - 1 - out.length, sel: Math.min(sel, Math.max(0, snap.repos.length - 1)), detail, record, now, spin }));
    const foot = msg ? [s(msg.text, msg.level === 'warn' ? C.warn : C.accent)] : [s(`↑↓ lane · enter last run · t test now · p ${snap.runnerPaused ? 'resume' : 'pause'} runner · w tour · r/esc back · q quit`, C.dim)];
    while (out.length < H - 1) out.push([]);
    out.length = H - 1;
    out.push(fit(foot, W));
    return { lines: out.map((l) => fit(l, W)), rows: snap.repos };
  }
  if (view === 'help') {
    out.push(rule('Keys', W));
    for (const [k, v] of HELP) out.push(fit([s(pad(k, 10), C.accent, true), s(v)], W));
  } else if (view === 'landed') {
    out.push(rule('Landed', W, 'l or esc: back'));
    if (!landed) out.push([s(`  ${spin} reading the lanes…`, C.dim)]);
    const blocks = (landed || []).map((x) => {
      const st = x.stand;
      const head = [
        s(pad(x.repo, 11), C.unit, true),
        s(st.unreleased ? `${st.unreleased} not in main: ` : 'all in main', C.dim),
        ...(st.unreleased
          ? [s(`✓${st.green} `, C.ok), s(`○${st.clean} `, C.ok), s(`✗${st.red} `, st.red ? C.bad : C.dim), s(`·${st.untested + st.testing} `, st.untested ? C.warn : C.dim), s(` crew ${st.crew} · sessions ${st.session}${st.other ? ` · other ${st.other}` : ''}`, C.dim)]
          : []),
      ];
      const next = [s(' '.repeat(11)), s(`→ ${st.next.replaceAll('<repo>', x.repo)}`, st.red ? C.bad : st.green ? C.ok : C.dim)];
      const rows = [...x.lands].reverse().map((l) => landLine(l, W));
      return { head, next, rows };
    });
    // every repo gets its two lines; the room left is shared by their land lists, newest first
    // fair shares of the room, smallest list first, so a short list leaves its rest to the others
    let room = H - out.length - 2 - blocks.length * 2 - blocks.filter((b) => b.rows.length).length;
    const take = new Map();
    [...blocks].sort((x, y) => x.rows.length - y.rows.length).forEach((b, i, all) => {
      const t = Math.max(0, Math.min(b.rows.length, Math.floor(room / (all.length - i))));
      take.set(b, t);
      room -= t;
    });
    for (const b of blocks) {
      out.push(b.head, b.next);
      const t = take.get(b);
      out.push(...b.rows.slice(0, t));
      if (b.rows.length > t) out.push([s(`    … ${b.rows.length - t} older: crew landed`, C.dim)]);
    }
    out.push(fit([s('● main  ✓ green  ○ before first bad  ✗ red  · untested   ', C.dim), s('session', C.accent), s(' = landed by a Claude Code session, not a crew unit', C.dim)], W));
  } else if (view === 'feed') {
    out.push(rule('Feed', W, 'f or esc: back'));
    const room = H - out.length - 1;
    for (const f of snap.feed.slice(-Math.max(0, room))) out.push(fit([s(`${clock(f.at)}  `, C.dim), s(f.text, f.level === 'error' ? C.bad : f.level === 'warn' ? C.warn : undefined)], W));
  } else {
    out.push(rule('Repos', W));
    for (const r of snap.repos) out.push(...repoLines(r, snap, run, watch, W, spin));
    if (!snap.repos.length) out.push([s('  no repos: crew add <path>', C.dim)]);

    // the newest lands of every lane, crew units and Claude Code sessions alike
    const recent = (landed || []).flatMap((x) => x.lands.map((l) => ({ ...l, repo: x.repo }))).sort((x, y) => y.at.localeCompare(x.at));
    const landN = Math.min(recent.length, Math.max(0, Math.min(8, Math.floor((H - out.length) / 4))));
    if (landed) {
      out.push(rule('Last lands', W, 'l: all lands'));
      if (!recent.length) out.push([s('  nothing landed since main', C.dim)]);
      for (const l of recent.slice(0, landN)) out.push(landLine(l, W, true));
    }
    const newPlans = Object.values(snap.inbox?.plans || {}).filter((p) => p.status === 'new').length;
    const planning = Object.values(snap.inbox?.plans || {}).filter((p) => p.status === 'planning').length;
    const c = list.reduce((a, x) => ({ ...a, [x.u.state]: (a[x.u.state] || 0) + 1 }), {});
    out.push(rule('Units', W, [c.running && `${c.running} running`, c.queued && `${c.queued} queued`, planning && `${spin} planning ${planning} plan(s)`, newPlans && `${newPlans} new plan(s): /crew`].filter(Boolean).join(' · ') || `${list.length}`));

    const feedN = Math.max(2, Math.min(8, Math.floor((H - out.length) / 4)));
    const det = detail ? detailLines(list[Math.min(sel, list.length - 1)], W) : [];
    const room = Math.max(1, H - out.length - feedN - 2 - det.length);
    if (!list.length) out.push([s(run ? '  nothing queued yet: plans are being cut, or tell /crew what to work on' : '  no units', C.dim)]);
    const shown = list.length > room ? Math.max(1, room - 1) : room;
    const at = Math.max(0, Math.min(sel - Math.floor(shown / 2), list.length - shown));
    list.slice(at, at + shown).forEach((row, i) => out.push(unitLine(row, at + i === sel, W, now)));
    if (list.length > shown) out.push([s(`    ${at} above · ${Math.max(0, list.length - at - shown)} below (↑↓)`, C.dim)]);
    out.push(...det);
    while (out.length < H - feedN - 2) out.push([]);
    out.push(rule('Feed', W));
    for (const f of snap.feed.slice(-feedN)) out.push(fit([s(`${clock(f.at)}  `, C.dim), s(f.text, f.level === 'error' ? C.bad : f.level === 'warn' ? C.warn : undefined)], W));
  }
  const foot = msg ? [s(msg.text, msg.level === 'warn' ? C.warn : C.accent)] : [s('o open the app · ↑↓ unit · enter details · t test lane · T tick · p pause · r runner · l landed · f feed · ? help · q quit', C.dim), s('   talk to crew: /crew', C.accent)];
  while (out.length < H - 1) out.push([]);
  out.length = H - 1;
  out.push(fit(foot, W));
  return { lines: out.map((l) => fit(l, W)), rows: list };
}
