// Auto units: when a repo with `crew.autoUnits` on has nothing queued during a run, crew asks the
// planner to find the work itself (no plan given) instead of leaving its slots idle. The rules here
// are pure; the dashboard and `crew loop` call the planner when `autoDue` names a repo.
//
// `autoUnits` in project.json (or `crew set <repo> auto on|off`):
//   true                          on, with the defaults below
//   { max, sources, commands, everyMin }
//     max       units one auto plan may add (default 2 × the repo's width)
//     sources   lines telling the planner where this repo keeps its open work (files, docs, notes)
//     commands  [[bin, ...args]] crew runs in the repo (60 s each) and pastes the output into the prompt
//     everyMin  minutes between two auto plans of the same repo (default 45)
// An auto plan that adds nothing does not turn auto off: the repo is asked again after
// EMPTY_BACKOFF × everyMin (new work lands all night: other units' known: lines, red lanes, notes).

import { spawnSync } from 'node:child_process';

export const EMPTY_BACKOFF = 3;

const strList = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()) : []);

/** The repo's auto-units settings, or null when off. */
export function autoConfig(crew = {}) {
  const a = crew.autoUnits;
  if (!a || a === 'off') return null;
  const o = typeof a === 'object' ? a : {};
  return {
    max: Number.isInteger(o.max) && o.max > 0 ? o.max : Math.max(2, 2 * (crew.maxParallel || 3)),
    sources: strList(o.sources),
    commands: Array.isArray(o.commands) ? o.commands.filter((c) => Array.isArray(c) && c.length && c.every((x) => typeof x === 'string')) : [],
    everyMin: Number.isFinite(o.everyMin) ? o.everyMin : 45,
  };
}

/**
 * Repos due for an auto plan: auto on, width > 0, the run launching (working, not paused), nothing
 * queued, no plan of theirs waiting in the inbox or being planned, the last auto plan older than
 * `everyMin` and not empty. `auto` = state.mjs readAuto(run.id).
 */
export function autoDue({ run, repos, queues, inbox = {}, auto = {}, busy = new Set(), now = new Date() }) {
  if (!run || run.endedAt || run.paused) return [];
  if (Date.parse(run.stopLaunchAt) <= now.getTime()) return [];
  // A plan only blocks auto while it can still turn into units: one whose planning errored is dead
  // and must not starve the repo for the whole night.
  const live = (p) => ['new', 'planning'].includes(p.status) && !p.error;
  const pending = new Set(Object.values(inbox).filter(live).map((p) => p.repo));
  return repos.filter((r) => {
    const cfg = autoConfig(r.project.crew) || (run.autoOn?.includes(r.name) ? autoConfig({ ...r.project.crew, autoUnits: true }) : null);
    if (!cfg || !(r.project.crew.maxParallel > 0) || busy.has(r.name) || pending.has(r.name)) return false;
    const units = queues[r.name]?.units || [];
    if (units.some((u) => u.state === 'queued' && !u.backlog)) return false;
    const last = auto[r.name];
    const wait = cfg.everyMin * (last?.added === 0 ? EMPTY_BACKOFF : 1);
    return !last || now.getTime() - Date.parse(last.at) >= wait * 60_000;
  });
}

/** What the planner gets for an auto plan: the settings and the commands' output. */
export function autoContext(r, { exec = spawnSync } = {}) {
  const cfg = autoConfig(r.project.crew) || autoConfig({ ...r.project.crew, autoUnits: true });
  const outputs = cfg.commands.map((cmd) => {
    const res = exec(cmd[0], cmd.slice(1), { cwd: r.path, encoding: 'utf8', timeout: 60_000, maxBuffer: 4 << 20 });
    const text = `${res.stdout || ''}${res.status ? `\n(exit ${res.status}) ${res.stderr || ''}` : ''}`.trim() || String(res.error?.message || '(no output)');
    return { cmd: cmd.join(' '), out: text.length > 6000 ? `${text.slice(0, 6000)}\n… (cut)` : text };
  });
  return { ...cfg, outputs };
}

/**
 * Plans every due repo in turn (await one, then the next) with `planFn(r, [], {auto})` and records
 * each try. `say(repoName, text, level)` reports. Used by `crew loop`; the dashboard runs the same
 * steps per repo in the background.
 */
export async function autoPlanDue({ run, repos, queues, inbox, auto, planFn, note, say, busy, now = new Date() }) {
  let added = 0;
  for (const r of autoDue({ run, repos, queues, inbox, auto, busy, now })) {
    note(run.id, r.name, { at: now.toISOString(), added: null });
    try {
      const res = await planFn(r, [], { auto: autoContext(r) });
      note(run.id, r.name, { at: now.toISOString(), added: res.added.length });
      added += res.added.length;
      say(r.name, res.added.length ? `auto plan → +${res.added.length} unit(s): ${res.added.map((u) => u.id).join(', ')}` : `auto plan found nothing to do: asking again in ${EMPTY_BACKOFF} × everyMin`);
    } catch (e) {
      say(r.name, `auto plan failed: ${String(e.message).slice(0, 300)}`, 'error');
    }
  }
  return added;
}
