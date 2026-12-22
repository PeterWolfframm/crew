// Starting a run without a screen: what the /crew skill and `crew start` / `crew go` call.
//
//   candidates()        the recent plans, each with the repo it belongs to and whether crew already ran it
//   hardChoices()       the hard launch: every decision made by crew, no questions
//                       · plans   every recent plan that is matched to a repo and not run yet
//                       · repos   widths as configured; a repo with width but no work gets auto units
//                                 for this run (the planner finds its work)
//                       · first debug  repos whose lane is red by code (not env) get tested first
//                       · times   evening/night (17:00–05:00): new work until 06:30, green by 08:00;
//                                 daytime: new work for 4 h, green 90 min later
//   startRun()          writes the run, hands the picked plans to the background loop (run.toPlan),
//                       turns auto-release on, ensures the runner and starts the loop

import { parseUntil, updateState } from '../../plugin/lib/lanes/core.mjs';
import { notify } from '../../plugin/lib/notify.mjs';
import { matchRepo } from './match.mjs';
import { hiddenPlans } from './plancheck.mjs';
import { ranOf, recentPlans, unitsByPlan } from './ran.mjs';
import { activeRun, beingPlanned, feed, readInbox, readQueue, repos as listRepos, updateInbox, writeRun } from './state.mjs';
import { autoConfig } from './auto.mjs';

const hm = (iso) => new Date(iso).toTimeString().slice(0, 5);

/** The default cutoffs for `now`: overnight in the evening, a 4-hour block in the day. */
export function defaultTimes(now = new Date()) {
  const h = now.getHours();
  if (h >= 17 || h < 5) {
    const stop = parseUntil('06:30', now);
    return { stopLaunchAt: stop, greenBy: parseUntil('08:00', new Date(Date.parse(stop) - 60_000)) };
  }
  const stop = new Date(now.getTime() + 4 * 3_600_000);
  stop.setMinutes(Math.ceil(stop.getMinutes() / 15) * 15, 0, 0);
  return { stopLaunchAt: stop.toISOString(), greenBy: new Date(stop.getTime() + 90 * 60_000).toISOString() };
}

/** Cutoffs from HH:MM strings (either may be missing: the defaults fill in). green-by always comes after the stop. */
export function resolveTimes({ until, greenBy } = {}, now = new Date()) {
  const def = defaultTimes(now);
  const stopLaunchAt = until ? parseUntil(until, now) : def.stopLaunchAt;
  let green = greenBy ? new Date(parseUntil(greenBy, now)) : until ? new Date(Date.parse(stopLaunchAt) + 90 * 60_000) : new Date(def.greenBy);
  while (green.getTime() <= Date.parse(stopLaunchAt)) green = new Date(green.getTime() + 24 * 3_600_000);
  return { stopLaunchAt, greenBy: green.toISOString() };
}

/** Recent plans: [{ path, title, mtime, repo, how, ran }] (ran: { units, landed } when crew already cut it). */
export async function candidates(repos = listRepos(), { match = matchRepo } = {}) {
  const inbox = readInbox().plans;
  const idx = unitsByPlan(repos);
  const out = [];
  const hidden = hiddenPlans();
  for (const p of recentPlans(repos)) {
    if (hidden[p.path]) continue; // removed from the list in the app
    if (beingPlanned(inbox[p.path])) continue;
    const ran = ranOf(p, idx, inbox);
    let repo = inbox[p.path]?.repo || p.repo || ran?.repo || null;
    let how = inbox[p.path]?.repo ? 'inbox' : p.how || (ran ? 'queue' : null);
    if (!repo) {
      const m = await match(p, repos).catch(() => ({ repo: null, how: null }));
      repo = m.repo;
      how = m.how;
    }
    out.push({ path: p.path, title: p.title, mtime: p.mtime, repo, how, ran });
  }
  return out;
}

const laneRed = (g = {}) => g.lastRed && (!g.lastGreen || g.lastRed.at > g.lastGreen.at);

/**
 * Every choice of a hard launch. `snap` is ui/data.mjs snapshot() (lanes, gates, counts).
 * @returns {{ plans: object[], greenFirst: string[], autoOn: string[], times: object, why: string[] }}
 */
export function hardChoices({ repos, snap, plans, now = new Date(), times = null }) {
  const why = [];
  // plans come newest first; the same title twice in one repo is one plan rewritten: keep the newest
  const seen = new Set();
  const picked = [];
  for (const p of plans.filter((x) => x.repo && !x.ran)) {
    const key = `${p.repo}\u0000${String(p.title).trim().toLowerCase()}`;
    if (seen.has(key)) {
      why.push(`skipped an older copy of ${p.title} (${p.path.split('/').pop()})`);
      continue;
    }
    seen.add(key);
    picked.push(p);
  }
  for (const p of plans.filter((x) => !x.repo && !x.ran)) why.push(`skipped ${p.title}: no repo matched (crew plan <repo> ${p.path})`);
  const byRepo = {};
  for (const p of picked) byRepo[p.repo] = (byRepo[p.repo] || 0) + 1;
  const greenFirst = [];
  const autoOn = [];
  for (const r of repos) {
    const w = r.project.crew.maxParallel || 0;
    if (!w) {
      why.push(`${r.name}: width 0, nothing launches there`);
      continue;
    }
    const s = snap?.repos?.find((x) => x.name === r.name);
    const g = s?.gate || {};
    if (laneRed(g) && g.lastRed.cause !== 'env') {
      greenFirst.push(r.name);
      why.push(`${r.name}: lane red (${g.lastRed.stage}) → first debug: tested first, fix units until green`);
    } else if (laneRed(g)) why.push(`${r.name}: lane red by the environment (${g.lastRed.stage} fails on the last green too): units run, main waits for green`);
    const queued = s?.counts?.queued || readQueue(r.name).units.filter((u) => u.state === 'queued' && !u.backlog).length;
    if (!queued && !byRepo[r.name] && !autoConfig(r.project.crew)) {
      autoOn.push(r.name);
      why.push(`${r.name}: nothing queued and no new plan → auto units this run (the planner finds the work)`);
    }
  }
  const t = times || defaultTimes(now);
  why.push(`new work until ${hm(t.stopLaunchAt)}, green by ${hm(t.greenBy)}`);
  return { plans: picked, greenFirst, autoOn, times: t, why };
}

/**
 * Starts a run. `plans`: [{ path, repo, title, mtime, how }] to cut into units (the loop plans them).
 * `skip`: other plans to mark skipped in the inbox. Returns the run.
 */
export async function startRun({ stopLaunchAt, greenBy, plans = [], skip = [], greenFirst = [], autoOn = [], hard = false, dryRun = false, ensureRunner = null, startLoop = null, now = new Date() }) {
  if (activeRun()) throw new Error('a run is already going: crew cutoffs <HH:MM> <HH:MM> to change it, crew end to end it');
  const repos = listRepos();
  if (!repos.length) throw new Error('no repos: crew add <path>');
  const names = new Set(repos.map((r) => r.name));
  const toPlan = {};
  for (const p of plans) if (names.has(p.repo)) (toPlan[p.repo] ||= []).push(p.path);
  updateInbox((ib) => {
    for (const p of plans) ib.plans[p.path] = { ...(ib.plans[p.path] || {}), repo: p.repo, how: p.how || 'you', title: p.title, mtime: p.mtime, status: 'planning', at: now.toISOString() };
    for (const p of skip) if (!ib.plans[p.path]) ib.plans[p.path] = { repo: p.repo || null, title: p.title, mtime: p.mtime, status: 'skipped', at: now.toISOString() };
    return ib;
  });
  const run = {
    id: now.toISOString(),
    startedAt: now.toISOString(),
    stopLaunchAt,
    greenBy,
    paused: false,
    greenFirst: greenFirst.filter((n) => names.has(n)),
    autoOn: autoOn.filter((n) => names.has(n)),
    toPlan,
    fixes: {},
    hard: Boolean(hard),
    dryRun: Boolean(dryRun),
  };
  writeRun(run);
  if (!dryRun) {
    for (const r of repos) updateState(r.path, (s) => ({ ...s, autoReleaseUntil: greenBy }));
    await ensureRunner?.();
    notify('run-start', { at: run.id, stopAt: hm(stopLaunchAt), greenBy: hm(greenBy), repos: repos.map((r) => r.name).join(', ') });
  }
  const n = Object.values(toPlan).flat().length;
  feed(
    `run started${hard ? ' (hard launch)' : ''} · new work until ${hm(stopLaunchAt)} · green by ${hm(greenBy)}${n ? ` · planning ${n} plan(s)` : ''}${run.greenFirst.length ? ` · first debug: ${run.greenFirst.join(', ')}` : ''}${run.autoOn.length ? ` · auto units: ${run.autoOn.join(', ')}` : ''}${dryRun ? ' · DRY RUN' : ''}`,
    { now },
  );
  await startLoop?.();
  return run;
}

/**
 * Cuts the plans `start` handed over (run.toPlan) into units, all repos at once, and clears them
 * from the run. `planFn` is planner.mjs plan. Reports with `say(repo, text, level)`.
 */
export async function planHandedOver({ planFn, say, dryRun = false }) {
  const run = activeRun();
  const todo = Object.entries(run?.toPlan || {}).filter(([, paths]) => paths?.length);
  if (!todo.length) return 0;
  writeRun({ ...run, toPlan: {} });
  const repos = listRepos();
  await Promise.all(
    todo.map(async ([name, paths]) => {
      const r = repos.find((x) => x.name === name);
      if (!r) return;
      const mark = (status, extra = {}) =>
        updateInbox((ib) => {
          for (const p of paths) ib.plans[p] = { ...(ib.plans[p] || {}), status, ...extra };
          return ib;
        });
      if (dryRun) {
        say(name, `would plan ${paths.length} plan(s) (dry run: the planner is not called)`);
        return mark('added');
      }
      try {
        const res = await planFn(r, paths);
        say(name, `planned ${paths.length} plan(s) → +${res.added.length} unit(s)${res.added.length ? `: ${res.added.map((u) => u.id).join(', ')}` : ''}${res.dropped.length ? ` · ${res.dropped.length} dropped` : ''}${res.skipped.length ? ` · done already: ${res.skipped.map((s) => String(s.plan).split('/').pop()).join(', ')}` : ''}${res.uncovered?.length ? ` · ${res.uncovered.length} plan section(s) in no unit` : ''}${res.report ? ` · coverage: ${res.report}` : ''}`, res.uncovered?.length ? 'warn' : undefined);
        mark('added');
      } catch (e) {
        say(name, `planner failed: ${String(e.message).slice(0, 300)}`, 'error');
        mark('new', { error: String(e.message).slice(0, 200) });
      }
    }),
  );
  return todo.length;
}
