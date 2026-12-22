// Notifications that say what happened, where, and what to do about it.
//
// Every event has a title (repo · what), a subtitle (lane/sha) and a body (the concrete fact: the failing
// stage and its last line, the commits that shipped, how many units landed). Levels: `info` (a quiet banner),
// `warn` (default sound), `error` (loud sound; the gate is red, the runner died).
// Every event is also appended to ~/.crew/notifications.jsonl, so a missed banner is still on record.
//
// Config (.claude/project.json): crew.notify = { min: "info"|"warn"|"error", landed: false, sound: true }.
// Env: CREW_NOTIFY=off silences banners (the log stays); LANES_NO_NOTIFY=1 does too (tests).
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { project } from './lanes/project.mjs';
import { crewPath } from './home.mjs';

export const notificationsFile = () => crewPath('notifications.jsonl');

const RANK = { info: 0, warn: 1, error: 2 };
const SOUND = { info: null, warn: 'Glass', error: 'Basso' };
const DEDUPE_MS = 10 * 60_000;

const short = (s) => String(s || '').slice(0, 9);
const clip = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The failing line of a stage tail: the first line that looks like an error, else the last non-empty line. */
export function failureLine(tail) {
  const lines = String(tail || '').split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.find((l) => /\b(error|fail(ed|ure)?|not ok|assert|cannot|✗|✖)\b/i.test(l) && !l.startsWith('$')) || lines.at(-1) || '';
}

/** Turn an event + facts into { level, title, subtitle, body, key }. Unknown events pass their facts through. */
export function compose(event, f = {}) {
  const repo = f.repo || 'crew';
  switch (event) {
    case 'released': {
      const n = f.commits ?? null;
      return {
        level: f.localMain ? 'warn' : 'info', key: `released:${f.sha}`,
        title: `${repo} · released to main`,
        subtitle: `${f.lane || '?'} → main @ ${short(f.sha)}${f.auto ? ' (auto)' : ''}`,
        body: [f.localMain ? `⚠ your checkout didn't move: ${clip(f.localMain, 90)}` : null, n != null ? plural(n, 'commit') : null, ...(f.subjects || []).slice(0, 3).map((s) => clip(s, 70))].filter(Boolean).join(' · ') || 'main moved',
      };
    }
    case 'gate-red':
      return {
        level: 'error', key: `gate-red:${f.lane}:${f.stage}`,
        title: `${repo} · gate RED`,
        subtitle: `${f.lane || '?'} @ ${short(f.sha)} · stage ${f.stage || '?'}${f.status && f.status !== 'fail' ? ` (${f.status})` : ''}`,
        body: clip(f.line || (f.env ? 'environment problem, not code' : 'see `lanes gate status`'), 140) + (f.firstBad ? ` · first bad ${short(f.firstBad)}` : ''),
      };
    case 'stage-red':
      return {
        level: f.blocking === false ? 'warn' : 'error', key: `stage-red:${f.lane}:${f.stage}:${f.sha}`,
        title: `${repo} · ${f.blocking === false ? 'advisory ' : ''}stage ${f.state === 'timeout' ? 'timed out' : 'red'}`,
        subtitle: `${f.lane || '?'} @ ${short(f.sha)} · ${f.stage || '?'}${f.failures ? ` · ${plural(f.failures, 'failure')}` : ''}`,
        body: clip(f.line || 'see `lanes runs`', 140),
      };
    case 'stage-stale':
      return { level: 'warn', key: `stage-stale:${f.lane}:${f.stage}:${f.detail || ''}`, title: `${repo} · stage ${f.stage || '?'} not covering`, subtitle: `${f.lane || '?'} @ ${short(f.sha)}`, body: clip(f.detail, 140) };
    case 'gate-green':
      return {
        level: 'info', key: `gate-green:${f.lane}:${f.sha}`,
        title: `${repo} · gate green${f.full ? ' (full)' : ''}`,
        subtitle: `${f.lane || '?'} @ ${short(f.sha)}`,
        body: [f.flaky?.length ? `flaky on first run: ${f.flaky.join(', ')}` : 'all stages passed', f.cached?.length ? `reused: ${f.cached.map((n) => `${n}:cached`).join(', ')}` : null].filter(Boolean).join(' · '),
      };
    case 'landed':
      return {
        level: 'info', quiet: true, key: `landed:${f.branch}:${f.sha}`,
        title: `${repo} · landed`, subtitle: `${f.branch || '?'} → ${f.lane || '?'} @ ${short(f.sha)}`, body: clip(f.subject, 100),
      };
    case 'reverted':
      return {
        level: 'warn', key: `reverted:${f.land}`,
        title: `${repo} · land reverted`,
        subtitle: `${f.branch || '?'} out of ${f.lane || '?'} @ ${short(f.revert)}`,
        body: clip(`broke ${f.stage || '?'}${f.failures?.length ? `: ${f.failures.slice(0, 3).join(', ')}` : ''}`, 140),
      };
    case 'unit-stalled':
      return {
        level: 'warn', key: `stalled:${f.unit}`,
        title: `${repo} · unit needs you`, subtitle: `${f.unit}${f.waitingFor ? '' : ' stalled'}`,
        body: clip(f.waitingFor || `no progress for ${f.minutes ?? '?'} min`, 140),
      };
    case 'runner-failed':
      return { level: 'error', key: `runner:${f.error || ''}`, title: 'crew · test runner', subtitle: 'stopped working', body: clip(f.error || 'see ~/.crew/runner/runner.log', 140) };
    case 'run-start':
      return { level: 'info', key: `run-start:${f.at || ''}`, title: 'crew · run started', subtitle: [f.stopAt ? `new work until ${f.stopAt}` : null, f.greenBy ? `green by ${f.greenBy}` : null].filter(Boolean).join(' · '), body: [f.units != null ? plural(f.units, 'unit') : null, f.repos].filter(Boolean).join(' · ') || 'dashboard: crew' };
    case 'run-end': {
      const landed = f.landed ?? 0;
      const total = f.total ?? landed;
      return {
        level: f.red || f.failed ? 'warn' : 'info', key: `run-end:${f.at || ''}`,
        title: `crew · run over — ${landed}/${total} landed`,
        subtitle: f.green || '',
        body: [f.failed ? `${plural(f.failed, 'unit')} not landed` : null, f.red ? `red: ${f.red}` : null, f.next ? `next: ${clip(f.next, 80)}` : null].filter(Boolean).join(' · ') || 'summary: crew log',
      };
    }
    case 'green-first':
      return { level: 'info', key: `green-first:${f.lane}`, title: `${repo} · green, work starts`, subtitle: `${f.lane || '?'} passed the gate`, body: 'the held queue, plans and auto units launch now' };
    case 'stabilize':
      return { level: 'warn', key: `stabilize:${f.lane}:${f.into}`, title: `${repo} · stabilizing ${f.lane || '?'}`, subtitle: `new work lands in ${f.into || '?'}`, body: clip(`${f.lane || '?'} is frozen for fixes and reverts until it is green and in main${f.why ? ` (${f.why})` : ''}`, 140) };
    case 'stabilized':
      return { level: 'info', key: `stabilized:${f.lane}`, title: `${repo} · ${f.lane || '?'} green and released`, subtitle: `stabilize over · ${f.into || '?'} is the lane`, body: `${f.lane || '?'} retired` };
    case 'needs-you':
      return { level: 'warn', key: `needs:${f.what}`, title: `${repo} · needs you`, subtitle: f.what || '', body: clip(f.detail, 140) };
    default:
      return { level: f.level || 'info', key: `${event}:${f.detail || ''}`, title: `${repo} · ${event}`, subtitle: f.subtitle || '', body: clip(f.detail || '', 140) };
  }
}

const q = (s) => String(s).replace(/["\\]/g, ' ');

/** Show a banner (macOS) and record the event. Never throws; returns { shown, logged }. */
export function notify(event, facts = {}, { cwd = process.cwd() } = {}) {
  let cfg = {};
  let name = facts.repo;
  try {
    const p = project(cwd);
    cfg = p.crew?.notify || {};
    name ??= p.name;
  } catch {
    // no project.json: defaults
  }
  const msg = compose(event, { ...facts, repo: name });
  const out = { shown: false, logged: false, ...msg };
  if (process.env.LANES_NO_NOTIFY === '1' && !facts.logFile) return out; // tests: no banner, no log
  const at = new Date().toISOString();
  const file = facts.logFile || notificationsFile();
  try {
    mkdirSync(dirname(file), { recursive: true });
    // dedupe: the same key within 10 minutes is logged but not shown again
    let dup = false;
    try {
      const lines = readFileSync(file, 'utf8').trim().split('\n').slice(-40);
      dup = lines.some((l) => {
        const r = JSON.parse(l);
        return r.key === msg.key && r.shown && Date.now() - Date.parse(r.at) < DEDUPE_MS;
      });
    } catch {
      // no log yet
    }
    out.dup = dup;
    const silent = process.env.CREW_NOTIFY === 'off' || process.env.LANES_NO_NOTIFY === '1' || process.platform !== 'darwin';
    const min = RANK[cfg.min] ?? RANK.info;
    const hidden = msg.quiet && !cfg.landed;
    if (!silent && !dup && !hidden && RANK[msg.level] >= min) {
      const snd = cfg.sound === false || !SOUND[msg.level] ? '' : ` sound name "${SOUND[msg.level]}"`;
      const sub = msg.subtitle ? ` subtitle "${q(msg.subtitle).slice(0, 120)}"` : '';
      const r = spawnSync('osascript', ['-e', `display notification "${q(msg.body).slice(0, 220)}" with title "${q(msg.title).slice(0, 80)}"${sub}${snd}`], { stdio: 'ignore', timeout: 10_000 });
      out.shown = r.status === 0;
    }
    appendFileSync(file, `${JSON.stringify({ at, event, level: msg.level, key: msg.key, title: msg.title, subtitle: msg.subtitle, body: msg.body, shown: out.shown })}\n`);
    out.logged = true;
  } catch {
    // a notification must never break a land or a gate
  }
  return out;
}

/** Notifications of the last `hours` hours, newest last. */
export function recent(hours = 14) {
  const file = notificationsFile();
  if (!existsSync(file)) return [];
  const since = Date.now() - hours * 3_600_000;
  return readFileSync(file, 'utf8').trim().split('\n').flatMap((l) => {
    try {
      const r = JSON.parse(l);
      return Date.parse(r.at) >= since ? [r] : [];
    } catch {
      return [];
    }
  });
}

/** `crew notify <event> [--key value ...]` and `crew notify recent [--hours n]`. */
export function cli(argv) {
  const [event, ...rest] = argv;
  if (!event) {
    console.error('usage: crew notify <released|gate-red|stage-red|stage-stale|gate-green|landed|unit-stalled|runner-failed|run-start|run-end|needs-you|recent> [--key value ...]');
    return 2;
  }
  const facts = {};
  for (let i = 0; i < rest.length; i++) {
    if (!rest[i].startsWith('--')) continue;
    const k = rest[i].slice(2);
    const v = rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[++i] : 'true';
    facts[k] = /^\d+$/.test(v) && !/sha|lane|date/i.test(k) ? Number(v) : v === 'true' ? true : v;
    if (k === 'flaky' || k === 'cached' || k === 'subjects') facts[k] = String(v).split(',');
  }
  if (event === 'recent') {
    for (const r of recent(Number(facts.hours) || 14)) console.log(`${r.at.slice(11, 16)}  ${r.level.padEnd(5)} ${r.title} — ${r.subtitle} — ${r.body}`);
    return 0;
  }
  const r = notify(event, facts);
  console.log(`${r.shown ? 'shown' : 'logged'}: ${r.title} | ${r.subtitle} | ${r.body}`);
  return 0;
}
