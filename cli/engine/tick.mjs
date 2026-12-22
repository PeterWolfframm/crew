// One crew tick, in code: no LLM, deterministic, cheap. The background loop runs it every 3 minutes and
// right away when poked (crew poke: a plan added, a setting changed). Per registered repo it
//   1. settles running units from `claude agents`: finished → landed (the Stop hook landed it, or
//      crew lands it now) / blocked; waiting too long or far over budget → stopped (stalled)
//   2. skips queued units whose hard dependency ended without landing
//   3. a land the runner reverted (crew.onRed "revert", gate status `reverted`): the crew unit that
//      made it goes back in the queue with what broke and how to bring the work back; a unit
//      reverted a second time is blocked (it needs a person); a plain session's land gets nothing
//      more than the runner's notification. A red the runner did not revert (onRed "fix", a direct
//      commit, a conflicting revert) still gets one fix unit per repo per run
//   3a. stabilize (lanes/stabilize.mjs): a land lane red by code for crew.stabilize.afterRedMin is
//      frozen as S (fix units pinned to it, the runner gates and releases it) while a fresh build lane
//      B takes every new land; what lands in S is carried into B every tick; S in main ends it
//   3b. first debug: asks for a test of a picked repo's lane, holds its units (fix units excepted)
//      until the head is green, then lets them go (greenfirst.mjs)
//   4. fills free slots (before the stop-launch time, not paused, disk, load and weekly usage allow)
//   5. asks the runner for a final test of each lane head as the run winds down, and ends the run at
//      green-by (or once every lane is green, released and idle after the stop-launch time)
// and returns one summary line of what changed since the last tick.
//
// All side effects outside ~/.crew go through `env` (defaultEnv()), so tests drive a tick with
// fakes, and a dry run (env.dryRun, on a throwaway copy of ~/.crew) launches, lands, stops and
// releases nothing but still writes its feed lines.

import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { availableParallelism, loadavg } from 'node:os';
import { dirname, join } from 'node:path';
import { dirtyFiles, freeGB, isAncestor, laneFor, readState, repo as repoOf, rev, runGit, syncSubmodules, tryGit, updateState } from '../../plugin/lib/lanes/core.mjs';
import { land, verifyAfterMerge } from '../../plugin/lib/lanes/land.mjs';
import { readStatus } from '../../plugin/lib/lanes/gate.mjs';
import { release } from '../../plugin/lib/lanes/release.mjs';
import { apply as gcApply, report as gcReport } from '../../plugin/lib/gc.mjs';
import { notify } from '../../plugin/lib/notify.mjs';
import { forcing, setForce } from '../../plugin/lib/force.mjs';
import { crewPath } from '../../plugin/lib/home.mjs';
import { readRunner, testsPaused } from '../../plugin/lib/runner-status.mjs';
import { launch, lingers, listAgents, nudge, phase as agentPhase, stop } from './agents.mjs';
import { writeSummary } from './summary.mjs';
import { activeRun, day, feed, hhmm, readJson, readQueue, readRun, repos as listRepos, requestTest, writeQueue, writeRun } from './state.mjs';
import { counts, deadUnits, diskSlots, isParked, nextUnit, worktreeName } from './units.mjs';
import { carryPrompt, fixPrompt, forceFixPrompt, unitPrompt } from './prompt.mjs';
import { redOf, redTail, redTests } from './fixfirst.mjs';
import { role, saverMode, saverPolicy } from './models.mjs';
import { greenState, holding, readWatch } from './greenfirst.mjs';
import { unitForBranch, unitsByBranchOf } from './landed.mjs';
import { carryStabilize, fixLane, foldStabilize, idleB, stabilized, stabilizing, startStabilize, stopStabilize } from '../../plugin/lib/lanes/stabilize.mjs';
import { closeWave, closedWave, openWave, syncWaves, waves as wavesOf } from '../../plugin/lib/lanes/waves.mjs';
import { revertFirstBad } from '../runner/runner.mjs';
import { asking } from './asks.mjs';
import { endNote } from './sessions.mjs';
import { unitUsage } from './tokens.mjs';
import { TURN_OVER_MIN, reapWorktree, turnOverMin } from './reap.mjs';

export const TICK_MS = 3 * 60_000;
// a unit waiting on a person is resumed with NUDGE this many times, then settled (agents.mjs)
export const MAX_NUDGES = 2;
const NUDGE_GRACE_MIN = 5;
const USAGE_STOP = 94;

export function defaultEnv() {
  return {
    now: () => new Date(),
    agents: listAgents,
    launch,
    stop,
    nudge,
    // a session whose turn ended but that a leftover background task keeps `busy` (reap.mjs)
    turnOver: (agent) => turnOverMin(agent),
    reap: (wt, agent) => reapWorktree(wt, agent),
    // land tests run here too; the tick never waits for a land-test slot (busy: it retries next tick)
    land: (cwd, branch, into) => land({ cwd, branch, into, verify: verifyAfterMerge, landWaitMin: 0 }),
    release: (cwd, lane) => release({ cwd, lane, auto: true, uptoGreen: true }),
    stabilize: (cwd) => startStabilize({ cwd, by: 'crew' }),
    carry: (cwd) => carryStabilize(cwd),
    unstabilize: (cwd) => stopStabilize({ cwd }),
    fold: (cwd) => foldStabilize({ cwd }),
    revert: (r, lane, g) => revertFirstBad(r, lane, { red: g.lastRed, failures: g.lastRed.newFailures || [], firstBad: g.firstBad }),
    freeGB: (path) => freeGB(path),
    load: () => loadavg()[0] / availableParallelism(),
    // ~/.crew/settings.json { maxLoad }: launches hold above this load per core (default 1.5).
    maxLoad: () => Number(readJson(crewPath('settings.json'), {})?.maxLoad) || 1.5,
    // the runner in (or waiting for a quiet machine before) a heavy stage: a browser suite times out
    // under a crowd of fresh units, so none launch until it is through
    gateHeavy: () => {
      const s = readRunner();
      return s?.alive && s.current?.heavy ? `${s.current.repo} ${s.current.stage}${s.current.waiting ? ' (waiting for quiet)' : ''}` : null;
    },
    gateHeavyRepo: () => {
      const s = readRunner();
      return s?.alive && s.current?.heavy ? s.current.repo : null;
    },
    // ~/.crew/settings.json { heavyHold }: "all" (default) holds every launch during a browser stage,
    // "repo" only the tested repo's, "off" none
    heavyHold: () => readJson(crewPath('settings.json'), {})?.heavyHold || 'all',
    // the repo the runner is testing right now (any stage): the others use their testWidth meanwhile
    // tests switched off for a project: its units tagged `tests` wait too, not just the runner
    testsPaused: (name) => testsPaused(name),
    // force mode (plugin/lib/force.mjs): the project's record, or null
    forcing: (name) => forcing(name),
    setForce: (name, rec) => setForce(name, rec),
    testingRepo: () => {
      const s = readRunner();
      return s?.alive ? s.current?.repo || null : null;
    },
    usage: () => readJson(crewPath('usage.json'), null),
    // ~/.crew/settings.json { saver }: off|smart|strict, smart by itself at 80% weekly usage (models.mjs)
    saver: () => saverMode(readJson(crewPath('settings.json'), {})?.saver, readJson(crewPath('usage.json'), null)).effective,
    gc: (path) => gcApply(gcReport(path)),
    requestTest,
    notify,
    dryRun: false,
  };
}

/**
 * Says once per unit and run when a queued unit is left for a later run because its budget would end
 * past green-by (minus the final test): before, it simply never started and nothing said why.
 */
export function noteLate(r, q, fits, run, now, notes, greenByMs) {
  const seen = new Set(run.lateNoted?.[r.name] || []);
  const late = q.units.filter((u) => u.state === 'queued' && !isParked(u) && !seen.has(u.id) && !fits(u));
  if (!late.length) return;
  for (const u of late) {
    const budget = u.budgetMin || r.project.crew.budgetMin;
    const lastStart = new Date(greenByMs - (20 + budget) * 60_000);
    notes.push(`${u.id} waits for the next run: its ${budget} min budget ends past green-by (it had to start by ${hhmm(lastStart)})`);
  }
  run.lateNoted = { ...(run.lateNoted || {}), [r.name]: [...seen, ...late.map((u) => u.id)] };
}

/** working (may launch) · draining (past the stop-launch time) · over (past green-by) */
export function runPhase(run, now = new Date()) {
  if (Date.parse(run.greenBy) <= now.getTime()) return 'over';
  if (Date.parse(run.stopLaunchAt) <= now.getTime()) return 'draining';
  return 'working';
}

/** A unit whose work is running test suites (tag `tests`): it waits while its project's tests are off. */
export const isTestUnit = (u) => Array.isArray(u.tags) && u.tags.includes('tests');

/** A repo's width right now: its testWidth (crew set <repo> testwidth) while the runner tests another repo, else its width. */
export const widthNow = (r, testing = null) => (testing && testing !== r.name && Number.isInteger(r.project.crew.testWidth) ? r.project.crew.testWidth : r.project.crew.maxParallel || 0);

/** Units at once over all repos: the run's own cap when set, else the sum of the repos' widths. */
export const runCap = (run, repos, testing = null) => (Number.isInteger(run.maxParallel) ? run.maxParallel : repos.reduce((n, r) => n + widthNow(r, testing), 0));

const mins = (from, now) => (now.getTime() - Date.parse(from)) / 60_000;
const short = (s) => (s ? s.slice(0, 7) : '-');

/** What the lane, the gate and main look like for one repo right now (for the summary diff). */
export function repoSnapshot(r, units) {
  const state = readState(r.path);
  const lane = fixLane(state); // stabilizing: the frozen lane is the one that has to get green
  const g = readStatus(repoOf(r.path).gate).lanes[lane] || {};
  return {
    lane,
    ...(stabilizing(state) ? { into: state.land } : {}),
    head: rev(r.path, `refs/heads/${lane}`),
    main: rev(r.path, 'refs/heads/main'),
    green: g.lastGreen?.sha || null,
    red: g.lastRed ? { sha: g.lastRed.sha, stage: g.lastRed.stage, firstBad: g.firstBad?.land || null } : null,
    testing: g.running?.sha || null,
    units: Object.fromEntries(units.map((u) => [u.id, u.state])),
  };
}

/** The changes between two snapshots of one repo, as short phrases. */
export function diffRepo(prev = {}, next, units) {
  const out = [];
  const was = prev.units || {};
  const by = (state) => units.filter((u) => u.state === state && was[u.id] !== state);
  const landed = by('landed');
  if (landed.length) out.push(`landed ${landed.map((u) => u.id).join(', ')}`);
  const started = by('running');
  if (started.length) out.push(`started ${started.map((u) => `${u.id} (${(u.model || '').replace('claude-', '').replace(/-\d.*$/, '')})`).join(', ')}`);
  for (const st of ['blocked', 'stalled', 'failed', 'skipped']) {
    const b = by(st);
    if (b.length) out.push(`${st} ${b.map((u) => `${u.id}${u.result ? ` (${String(u.result).slice(0, 60)})` : ''}`).join(', ')}`);
  }
  const added = units.filter((u) => !(u.id in was) && u.state === 'queued');
  if (added.length && prev.units) out.push(`queued +${added.length}`);
  if (!('green' in prev)) return out; // no earlier snapshot of the lane: nothing to compare it with
  if (next.green && next.green !== prev.green) out.push(`green ${short(prev.green)}→${short(next.green)}`);
  if (next.red && next.red.sha !== prev.red?.sha) out.push(`RED ${next.red.stage} @ ${short(next.red.sha)}${next.red.firstBad ? ` (first bad: ${next.red.firstBad})` : ''}`);
  else if (next.red?.firstBad && !prev.red?.firstBad) out.push(`red traced to ${next.red.firstBad}`);
  if (next.main && prev.main && next.main !== prev.main) out.push(`released main → ${short(next.main)}`);
  return out;
}

function settle(r, u, agent, now, env, run, notes) {
  const p = agentPhase(agent);
  const branch = `worktree-${worktreeName(u)}`; // imported lineup units may name their worktree differently (or give its path)
  const state = readState(r.path);
  const lane = laneFor(state, branch);
  const cfg = r.project.crew;
  const wt = join(r.path, '.claude', 'worktrees', worktreeName(u));
  let stopped = false;
  const stopAgent = () => {
    if (stopped || env.dryRun || !u.agent) return;
    stopped = true;
    env.stop(u.agent);
  };
  const end = (st, result) => {
    u.state = st;
    u.result = result;
    u.endedAt = now.toISOString();
    const t = unitUsage(r, u); // what its session cost, from its transcript
    if (t) u.tokens = t;
    // a finished session left open idles on as a process (a `bg-spare`) for days: close it
    const st2 = agent?.state ?? agent?.status;
    if (agent && !['done', 'stopped', 'failed', 'error'].includes(st2)) stopAgent();
    // a fix unit you sent (fixfirst.mjs): its lane is tested next
    if (u.first && st === 'landed' && !env.dryRun) env.requestTest(r.name, { reason: `fixed by ${u.id}` });
    u.sessionStopped = true; // over, whoever ended it: if you open it again later, reapSessions leaves it alone
  };
  const turnOverAfter = Number(readJson(crewPath('settings.json'), {})?.turnOverMin) || TURN_OVER_MIN;
  const over = p === 'busy' ? env.turnOver?.(agent) : null;
  if (p === 'busy' && over != null && over >= turnOverAfter) {
    // its turn ended long ago; a background task it left (a dev server) keeps the session busy
    delete u.waitingSince;
    const reaped = env.dryRun ? [] : env.reap?.(wt, agent) || [];
    notes.push(`${u.id}: turn over ${Math.round(over)} min, still busy${reaped.length ? ` · stopped ${reaped.length} leftover process(es)` : ''}`);
    stopAgent();
  } else if (p === 'busy') {
    delete u.waitingSince;
    const limit = (u.budgetMin || cfg.budgetMin) * 1.5 + 15;
    if (!noBudget() && mins(u.startedAt, now) > limit) {
      stopAgent();
      notes.push(`stopped ${u.id}: ${Math.round(mins(u.startedAt, now))} min, budget ${u.budgetMin}`);
      u.stoppedBy = 'budget';
    } else return;
  } else if (asking(r.name, u.id)) {
    delete u.waitingSince; // it waits for your answer in the app, for a few minutes: not stuck
    return;
  } else if (p === 'waiting') {
    // A unit never waits on a person. One that ended its turn on an open question (claude lists it
    // `blocked`) or sits in a prompt is resumed with NUDGE (decide yourself, finish), up to
    // MAX_NUDGES times. After that a turn that ended settles as finished right away; only a session
    // still sitting in a prompt waits out stallMin and is stopped as stalled.
    if (u.nudgedAt && mins(u.nudgedAt, now) < NUDGE_GRACE_MIN) return; // the resume is starting up
    const why = String(agent?.waitingFor || 'turn ended on an open question').slice(0, 80);
    if ((u.nudges || 0) < MAX_NUDGES && agent?.sessionId && env.nudge) {
      if (!env.dryRun) {
        stopAgent();
        if (!env.nudge({ cwd: existsSync(wt) ? wt : r.path, sessionId: agent.sessionId, model: u.model, effort: u.effort })) notes.push(`${u.id}: nudge failed`);
      }
      u.nudges = (u.nudges || 0) + 1;
      u.nudgedAt = now.toISOString();
      delete u.waitingSince;
      notes.push(`nudged ${u.id} (${why}) ${u.nudges}/${MAX_NUDGES}`);
      return;
    }
    if (agent?.waitingFor) {
      u.waitingSince ??= now.toISOString();
      if (mins(u.waitingSince, now) < cfg.stallMin) return;
      u.stoppedBy = `waiting: ${why}`;
      env.notify('unit-stalled', { repo: r.name, unit: u.id, waitingFor: agent.waitingFor }, { cwd: r.path });
    }
    stopAgent();
  } else if (p === 'gone' && mins(u.startedAt, now) < 5) return; // just launched: not listed yet

  // The session is over (or was just stopped): did its work reach the lane?
  const tip = rev(r.path, `refs/heads/${branch}`);
  if (!tip) return end(u.stoppedBy ? 'stalled' : 'failed', u.stoppedBy || `no branch ${branch} (${p})`);
  const ahead = u.base ? Number(tryGit(r.path, 'rev-list', '--count', `${u.base}..${tip}`) || 0) : 1;
  const dirty = (() => {
    try {
      syncSubmodules(wt); // a stale or never-checked-out submodule reads ` M kit`: not the unit's work
      return dirtyFiles(wt).length;
    } catch {
      return 0;
    }
  })();
  if (ahead > 0 && isAncestor(r.path, tip, `refs/heads/${lane}`)) return end('landed', `in ${lane}`);
  const why = ahead ? null : endNote(r, u); // its safety check or an API error ended it: say that, not only that nothing is there
  if (why && /safety check stopped/i.test(why)) u.flagged = true; // the board shows it apart from plain failures
  if (!ahead) return end(u.stoppedBy ? 'stalled' : 'blocked', u.stoppedBy || (`${dirty ? `${dirty} uncommitted file(s), nothing committed` : 'finished without a commit'}${why ? `: ${why}` : ''}`));
  if (dirty) return end(u.stoppedBy ? 'stalled' : 'blocked', `${u.stoppedBy ? `${u.stoppedBy}; ` : ''}${dirty} uncommitted file(s) left in ${wt}`);
  if (env.dryRun) {
    notes.push(`would land ${branch} → ${lane}`);
    return;
  }
  const l = env.land(r.path, branch, lane);
  if (l.result === 'landed' || l.result === 'nothing') return end('landed', `in ${lane}${l.sha ? ` @ ${l.sha.slice(0, 9)}` : ''}`);
  if (['busy', 'lane-dirty', 'error'].includes(l.result) && (u.landTries || 0) < 5) {
    u.landTries = (u.landTries || 0) + 1;
    notes.push(`${u.id}: land ${l.result}, retrying next tick`);
    return;
  }
  // guard-failed and test-failed block alike: the unit's one retry (retryBlocked) is told why, test-failed with the test names
  const tests = l.result === 'test-failed' && l.failures?.length ? ` — ${l.failures.slice(0, 5).join(', ')}${l.failures.length > 5 ? ', …' : ''}` : '';
  end(u.stoppedBy ? 'stalled' : 'blocked', `land ${l.result}${l.why ? `: ${l.why}` : ''}${tests}`.slice(0, 300));
}

/**
 * Writes a tick's queue without losing what changed on disk while it ran (a plan appended units, you
 * dropped or requeued one): units added meanwhile are kept, and a unit changed meanwhile that this
 * tick left alone keeps the change. `before` is the queue as the tick read it (JSON).
 */
export function mergeQueue(name, q, before) {
  const was = new Map((JSON.parse(before || '{"units":[]}').units || []).map((u) => [u.id, JSON.stringify(u)]));
  const disk = readQueue(name);
  const onDisk = new Map(disk.units.map((u) => [u.id, u]));
  const mine = new Set(q.units.map((u) => u.id));
  let units = q.units.map((u) => {
    const d = onDisk.get(u.id);
    const w = was.get(u.id);
    if (d && w && JSON.stringify(d) !== w && JSON.stringify(u) === w) return d;
    return u;
  });
  // reordered meanwhile (dragged in the app): the new order holds; units only this tick knows stay in front
  const order = [...was.keys()].filter((id) => onDisk.has(id));
  const pos = new Map(disk.units.map((u, i) => [u.id, i]));
  if (order.some((id, i) => i && pos.get(id) < pos.get(order[i - 1]))) {
    units = units.map((u, i) => [u, pos.get(u.id) ?? -1, i]).sort((a, b) => a[1] - b[1] || a[2] - b[2]).map((x) => x[0]);
  }
  for (const d of disk.units) if (!mine.has(d.id) && !was.has(d.id)) units.push(d);
  writeQueue(name, { ...disk, ...q, units });
}

function freeBranchId(r, id) {
  let n = 1;
  let out = id;
  while (rev(r.path, `refs/heads/worktree-${out}`)) out = `${id}-${++n}`;
  return out;
}

export function start(r, u, q, env, now, notes) {
  const state = readState(r.path);
  const id = freeBranchId(r, u.id);
  if (id !== u.id) {
    for (const o of q.units) o.after = (o.after || []).map((d) => (d === u.id ? id : d === `~${u.id}` ? `~${id}` : d));
    u.id = id;
  }
  // a unit for a stabilize's frozen lane: pinned before launch, so its worktree branches from that lane and lands there
  if (u.lane && u.lane !== state.land && !env.dryRun) {
    updateState(r.path, (s) => ({ ...s, pins: { ...s.pins, [`worktree-${u.id}`]: u.lane } }));
    state.pins = { ...state.pins, [`worktree-${u.id}`]: u.lane };
  }
  // waves: a unit belongs to the wave it lands in (fixes land where they are pinned and need no number)
  if (r.project.crew.waves && u.kind !== 'fix' && u.wave == null) {
    const w = openWave(state);
    if (w) u.wave = w.n;
  }
  // token saver at launch, so a mode turned on later reaches units already queued
  saverPolicy(u, env.saver?.() ?? 'off', { budgetMin: r.project.crew.budgetMin });
  const others = q.units.filter((o) => o.state === 'running');
  const prompt = u.kind === 'fix' ? u.prompt : unitPrompt({ repoName: r.name, unit: u, others, lane: laneFor(state, `worktree-${u.id}`), rules: r.project.crew.unitRules || [] });
  if (env.dryRun) {
    notes.push(`would start ${r.name}/${u.id} (${u.model}/${u.effort})`);
    return false;
  }
  const res = env.launch({ cwd: r.path, id: u.id, name: `crew ${r.name}/${u.id}`, model: u.model, effort: u.effort, prompt });
  if (!res.ok) {
    u.state = 'failed';
    u.result = `launch failed: ${res.out}`.slice(0, 300);
    u.endedAt = now.toISOString();
    return false;
  }
  Object.assign(u, { state: 'running', agent: res.agent, startedAt: now.toISOString(), base: rev(r.path, `refs/heads/${laneFor(state, `worktree-${u.id}`)}`) });
  delete u.sessionStopped; // a new session
  return true;
}

/** An ended unit whose session crew has not yet seen closed (it ended before crew closed sessions, or the stop failed). */
const unclosed = (u) => Boolean(u.agent) && !u.sessionStopped && !u.stoppedBy && u.state !== 'running' && u.state !== 'queued';

/**
 * Stops the sessions of ended units whose process idles on. Each unit is looked at once: whatever its
 * session does after that (you open it again to ask something) is yours, and is never stopped here.
 */
export function reapSessions(queues, agents, env, notes) {
  if (!agents || env.dryRun) return 0;
  const byId = new Map(agents.map((a) => [a.id, a]));
  let n = 0;
  for (const u of Object.values(queues).flatMap((q) => q.units.filter(unclosed))) {
    u.sessionStopped = true;
    if (!lingers(byId.get(u.agent))) continue;
    env.stop(u.agent);
    n++;
  }
  if (n) notes.push(`stopped ${n} idle session(s) of ended units`);
  return n;
}

/** Fix units a repo may get in one run (each for a different red). */
export const MAX_RUN_FIXES = 4;
// ~/.crew/settings.json { maxRunFixes } raises it (e.g. 999 for an unlimited night).
const maxRunFixes = () => Number(readJson(crewPath('settings.json'), {})?.maxRunFixes) || MAX_RUN_FIXES;
// ~/.crew/settings.json { noBudget: true }: no unit is stopped for running long and none waits
// because its budget would end past green-by.
export const noBudget = () => readJson(crewPath('settings.json'), {})?.noBudget === true;

/** run.fixes[repo]: { ids, reds } (older runs stored one id string). */
function fixRec(run, name) {
  const v = run.fixes?.[name];
  if (!v) return { ids: [], reds: [] };
  if (typeof v === 'string') return { ids: [v], reds: [] };
  return { ids: v.ids || [], reds: v.reds || [] };
}

/**
 * The lands the runner reverted (gate status `reverted`, newest last): the crew unit behind one is
 * requeued once (unitPrompt tells it how to bring the work back); a second revert blocks it. Each
 * revert is handled once: the unit keeps it in `reverted`.
 */
function requeueReverted(r, q, env, now, notes) {
  const state = readState(r.path);
  const lanes = readStatus(repoOf(r.path).gate).lanes;
  // a stabilize's reverts happen in the frozen lane; the requeued unit lands in the build lane
  const list = [...new Set([state.land, fixLane(state)])].flatMap((l) => lanes[l]?.reverted || []);
  if (!list.length) return;
  const seen = new Set(q.units.flatMap((u) => (u.reverted || []).map((x) => x.revert)));
  const byBranch = unitsByBranchOf(q.units);
  for (const x of list) {
    if (seen.has(x.revert)) continue;
    const u = unitForBranch(byBranch, x.branch);
    if (!u || u.kind === 'fix' || u.state === 'running' || u.state === 'queued') continue; // a session's land, a fix unit, or not settled yet
    u.reverted = [...(u.reverted || []), { merge: x.land, revert: x.revert, branch: x.branch, stage: x.stage, failures: x.failures || [], tail: x.tail || '', at: x.at }];
    seen.add(x.revert);
    if (u.reverted.length > 1) {
      Object.assign(u, { state: 'blocked', result: `reverted twice (${x.stage} broke again at ${x.land.slice(0, 9)}): needs a person`, endedAt: now.toISOString() });
      env.notify('needs-you', { repo: r.name, what: `${u.id} reverted twice`, detail: `${x.branch} broke ${x.stage} again; reverted at ${x.revert.slice(0, 9)}` }, { cwd: r.path });
      notes.push(`${u.id} reverted a second time → blocked (needs a person)`);
    } else {
      Object.assign(u, { state: 'queued', agent: null, startedAt: null, endedAt: null, result: null, base: null, landTries: 0, after: [], worktree: undefined, stoppedBy: undefined, sessionStopped: undefined, waitingSince: undefined, nudges: undefined, nudgedAt: undefined, requeuedAt: now.toISOString() });
      notes.push(`${u.id} requeued: its land was reverted (${x.stage})`);
    }
  }
}

/** Fix units for one red a stabilize may get in a run (S stands still, so each red is bisected once). */
export const MAX_STABILIZE_FIXES = 4;

/**
 * A fix unit when the runner traced a code red to a land it did not revert: one per distinct red
 * (stage + first bad land), up to maxRunFixes() per run, or,
 * while stabilizing, one per distinct red of the frozen lane (up to MAX_STABILIZE_FIXES), pinned to it.
 */
/**
 * Force mode for one project, each tick (plugin/lib/force.mjs). Asks for a test of the lane after every
 * land; once the queue is empty and nothing runs, queues the one major fix unit; ends force mode when
 * that unit is over. Returns null (force off), or { fixFirst } (true: fix units are open, only they start).
 */
export function forceStep(r, q, env, now, notes) {
  const f = env.forcing?.(r.name);
  if (!f) return null;
  const since = Date.parse(f.since || 0) || 0;
  const open = (u) => ['queued', 'running'].includes(u.state) && !isParked(u);
  // the lane is tested after every land: one request per tick that saw lands (the runner keeps one per repo)
  const fresh = q.units.filter((u) => u.state === 'landed' && !u.forceTested && Date.parse(u.endedAt || 0) >= since);
  if (fresh.length) {
    for (const u of fresh) u.forceTested = true;
    if (!env.dryRun) env.requestTest(r.name, { reason: `force: ${fresh.map((u) => u.id).join(', ')} landed` });
    notes.push(`force: test asked after ${fresh.map((u) => u.id).join(', ')}`);
  }
  if (f.finalFix) {
    const u = q.units.find((x) => x.id === f.finalFix);
    if (u && open(u)) return { fixFirst: true };
    if (!env.dryRun) env.setForce(r.name, null);
    const line = `force mode over: the major fix ${f.finalFix} ${u ? (u.state === 'landed' ? 'landed, the lane is tested next' : `ended ${u.state}${u.result ? ` (${String(u.result).slice(0, 80)})` : ''}`) : 'is gone from the queue'}`;
    feed(`${r.name}: ${line}`, { repo: r.name, now, level: u?.state === 'landed' ? 'info' : 'warn' });
    return null;
  }
  if (q.units.some((u) => u.kind === 'fix' && open(u))) return { fixFirst: true };
  if (q.units.some(open)) return { fixFirst: false };
  // everything is in: one major fix, if anything landed in force mode
  const landed = q.units.filter((u) => u.state === 'landed' && Date.parse(u.endedAt || 0) >= since).sort((a, b) => Date.parse(a.endedAt) - Date.parse(b.endedAt));
  if (!landed.length) return { fixFirst: false };
  const u = forceFixUnit(r, landed.map((x) => x.id), now);
  if (!u) return { fixFirst: false };
  q.units.unshift(u);
  if (!env.dryRun) env.setForce(r.name, { finalFix: u.id });
  feed(`${r.name}: force mode: all ${landed.length} unit(s) landed, the major fix ${u.id} goes next`, { repo: r.name, now });
  return { fixFirst: true };
}

/** The one major fix unit that ends force mode. null when the project has no open lane. */
export function forceFixUnit(r, landed, now = new Date()) {
  const state = readState(r.path);
  const lane = fixLane(state);
  if (!rev(r.path, `refs/heads/${lane}`)) return null;
  const id = `fix-force-${day(now)}-${hhmm(now).replace(':', '')}`;
  const { model, effort } = role('fix', r.path);
  const known = redOf(r, lane);
  const tests = known ? redTests(known.red) : [];
  const prompt = forceFixPrompt({ repoName: r.name, lane, branch: `worktree-${id}`, red: known?.red || null, tests, tail: known ? redTail(r.path, known.red, 40) : '', gate: r.project?.checks?.gate || [], landed });
  return { id, kind: 'fix', first: true, force: true, by: 'crew', lane, scope: `force mode: make ${lane} green after ${landed.length} land(s)`, budgetMin: 120, model, effort, edits: [], after: [], locks: [], state: 'queued', addedAt: now.toISOString(), ...(tests.length ? { tests: tests.slice(0, 50) } : {}), prompt };
}

function maybeFix(r, q, run, now, notes) {
  if (forcing(r.name)) return null; // force mode: one major fix once everything has landed (forceStep)
  const state = readState(r.path);
  const st = stabilizing(state);
  const rec = fixRec(run, r.name);
  if (!st && rec.ids.length >= maxRunFixes()) return null;
  const lane = fixLane(state);
  const g = readStatus(repoOf(r.path).gate).lanes[lane] || {};
  if (!g.lastRed || !g.firstBad || g.lastRed.cause === 'env' || g.firstBad.reverted) return null;
  if (g.lastGreen && Date.parse(g.lastGreen.at) > Date.parse(g.lastRed.at)) return null; // green since
  if (q.units.some((u) => u.kind === 'fix' && !u.carry && ['running', 'queued'].includes(u.state))) return null;
  const key = `${g.lastRed.stage}@${g.firstBad.sha}`;
  const tried = run.stabilizeFixes?.[r.name] || [];
  if (st && (tried.includes(key) || tried.length >= MAX_STABILIZE_FIXES)) return null;
  const red = `${g.lastRed.stage}@${g.firstBad.land}`;
  if (!st && rec.reds.includes(red)) return null;
  const id = `fix-${day(now)}-${hhmm(now).replace(':', '')}`;
  const { model, effort } = role('fix', r.path);
  const u = {
    id,
    kind: 'fix',
    scope: `fix the red lane ${lane}: ${g.lastRed.stage} since ${g.firstBad.land}`,
    budgetMin: 35,
    model,
    effort,
    edits: [],
    after: [],
    locks: [],
    state: 'queued',
    prompt: fixPrompt({ repoName: r.name, lane, red: g.lastRed, firstBad: g.firstBad, branch: `worktree-${id}` }),
    tests: redTests(g.lastRed).slice(0, 50),
    stage: g.lastRed.stage,
    redSha: g.lastRed.sha,
    ...(st ? { lane } : {}),
  };
  q.units.unshift(u);
  if (st) run.stabilizeFixes = { ...(run.stabilizeFixes || {}), [r.name]: [...tried, key] };
  else run.fixes = { ...(run.fixes || {}), [r.name]: { ids: [...rec.ids, id], reds: [...rec.reds, red] } };
  notes.push(`fix unit for ${g.lastRed.stage} (first bad ${g.firstBad.land})`);
  return u;
}

/** Minutes a repo may sit with work and no progress (no launch, land, green or new red) before crew alarms. */
export const STALL_MIN = 45;

/**
 * The no-progress alarm: a repo with queued units and nothing running, or a red lane, that saw no
 * change for STALL_MIN gets a needs-you notification and a warn feed line naming why (at most hourly).
 * An afternoon must never pass silently.
 */
function stallWatch(r, run, { changes, c, ph, hold, notes, env, now }) {
  run.progressAt = run.progressAt || {};
  if (changes.length || c.running) run.progressAt[r.name] = now.toISOString();
  else if (!run.progressAt[r.name]) run.progressAt[r.name] = run.startedAt;
  if (ph !== 'working') return;
  const g = readStatus(repoOf(r.path).gate).lanes[fixLane(readState(r.path))] || {};
  const red = g.lastRed && !(g.lastGreen && Date.parse(g.lastGreen.at) > Date.parse(g.lastRed.at));
  if (!c.queued && !red) return;
  const idle = mins(run.progressAt[r.name], now);
  if (idle < STALL_MIN) return;
  const last = run.stallAlarm?.[r.name];
  if (last && mins(last, now) < 60) return;
  run.stallAlarm = { ...(run.stallAlarm || {}), [r.name]: now.toISOString() };
  const why = notes.find((n) => n.startsWith('width 0')) || (hold ? `not launching: ${hold}` : null) || notes.find((n) => n.startsWith('waiting')) || (red ? `lane red in ${g.lastRed.stage}, no fix moving` : 'unknown: check crew status');
  notes.push(`STALLED ${Math.round(idle)} min: ${why}`);
  env.notify('needs-you', { repo: r.name, what: `no progress for ${Math.round(idle)} min`, detail: why }, { cwd: r.path });
}

/** Carry units a run may start per repo and S head (a second conflict on the same head goes to a person). */
export const MAX_CARRY_UNITS = 1;

/**
 * A carry unit when S does not merge cleanly into B: it branches from B, merges S, resolves the
 * conflicts (S's fixes win, B's new work is kept) and lands into B, which unblocks B's lands.
 * One per S head (`c.commits[0]`); none while one is queued or running.
 */
function maybeCarryUnit(r, q, st, c, now) {
  const sHead = rev(r.path, `refs/heads/${st.lane}`);
  if (!sHead) return null;
  if (q.units.some((u) => u.carry && ['running', 'queued'].includes(u.state))) return null;
  if (q.units.filter((u) => u.carry?.sHead === sHead).length >= MAX_CARRY_UNITS) return null;
  const id = `carry-${day(now)}-${hhmm(now).replace(':', '')}`;
  const { model, effort } = role('fix', r.path);
  const u = {
    id,
    kind: 'fix',
    carry: { from: st.lane, into: st.into, sHead },
    scope: `carry ${st.lane} into ${st.into}: resolve the merge conflicts`,
    budgetMin: 30,
    model,
    effort,
    edits: [],
    after: [],
    locks: [],
    state: 'queued',
    prompt: carryPrompt({ repoName: r.name, from: st.lane, into: st.into, files: c.files || [], commits: c.commits || [], branch: `worktree-${id}` }),
    lane: st.into,
  };
  q.units.unshift(u);
  return u;
}

/**
 * @returns {Promise<{ line: string|null, phase: string, ended: boolean, notes: string[], perRepo: object }>}
 */
export async function tick(env = defaultEnv()) {
  const lock = takeLock(env.now());
  if (!lock) return { line: null, phase: 'busy', ended: false, notes: ['another tick is running'], perRepo: {} };
  try {
    return await tickLocked(env);
  } finally {
    lock();
  }
}

/** A lock dir under ~/.crew, so the loop, the screen and `crew tick` never tick at once. Stale after 15 min. */
export function takeLock(now) {
  const dir = crewPath('tick.lock');
  try {
    mkdirSync(dirname(dir), { recursive: true });
    mkdirSync(dir);
  } catch {
    let age = Infinity;
    try {
      age = now.getTime() - statSync(dir).mtimeMs;
    } catch {
      // gone in between
    }
    if (age < 15 * 60_000) return null;
    rmSync(dir, { recursive: true, force: true });
    try {
      mkdirSync(dir);
    } catch {
      return null;
    }
  }
  return () => rmSync(dir, { recursive: true, force: true });
}

/** No run: only settle units still marked running (they finish and land on their own), so none hangs as running. */
function settleOnly(env) {
  const now = env.now();
  const repos = listRepos();
  const queues = Object.fromEntries(repos.map((r) => [r.name, readQueue(r.name)]));
  const orig = Object.fromEntries(Object.entries(queues).map(([k, q]) => [k, JSON.stringify(q)]));
  const anyRunning = Object.values(queues).some((q) => q.units.some((u) => u.state === 'running'));
  if (!anyRunning && !Object.values(queues).some((q) => q.units.some(unclosed))) return { line: null, phase: 'idle', ended: false, notes: [], perRepo: {} };
  const agents = env.agents();
  if (!agents) return { line: null, phase: 'idle', ended: false, notes: anyRunning ? ['claude agents did not answer'] : [], perRepo: {} };
  const byAgent = new Map(agents.map((a) => [a.id, a]));
  const parts = [];
  for (const r of repos) {
    const q = queues[r.name];
    const before = Object.fromEntries(q.units.map((u) => [u.id, u.state]));
    const notes = [];
    for (const u of q.units.filter((x) => x.state === 'running')) settle(r, u, byAgent.get(u.agent), now, env, null, notes);
    const closing = !env.dryRun && q.units.some(unclosed);
    reapSessions({ [r.name]: q }, agents, env, notes);
    const changed = q.units.filter((u) => before[u.id] === 'running' && u.state !== 'running');
    if (closing && !changed.length && !notes.length) mergeQueue(r.name, q, orig[r.name]);
    if (changed.length || notes.length) {
      mergeQueue(r.name, q, orig[r.name]);
      parts.push(`${r.name}: ${[...changed.map((u) => `${u.id} ${u.state}`), ...notes].join(' · ')}`);
    }
  }
  const line = parts.length ? `no run · settled ${parts.join(' · ')}` : null;
  if (line) feed(line, { now });
  return { line, phase: 'idle', ended: false, notes: [], perRepo: {} };
}

/** A unit whose land was refused (conflict, build, land tests) gets one `<id>-fix` on the fix role to resolve and land it. */
function retryBlocked(r, q, now, notes) {
  const fixRole = role('fix', r.path);
  for (const u of [...q.units]) {
    if (u.state !== 'blocked' || u.fixedBy || u.fixOf || u.kind === 'fix' || !/^land /.test(u.result || '')) continue;
    if (Date.parse(u.endedAt || 0) < now.getTime() - 60 * 60_000) continue; // an old block: leave it to you
    const id = `${u.id}-fix`.slice(0, 44);
    if (q.units.some((x) => x.id === id)) continue;
    const fix = { ...u, id, kind: undefined, model: fixRole.model, effort: fixRole.effort, fixOf: u.id, fixWhy: String(u.result).slice(0, 200), scope: `make ${u.id} landable: ${String(u.result).slice(0, 120)}`, budgetMin: Math.min(60, u.budgetMin || 60), after: [], state: 'queued', agent: null, startedAt: null, endedAt: null, result: null, base: null, landTries: 0, addedAt: now.toISOString(), worktree: undefined, stoppedBy: undefined, sessionStopped: undefined };
    u.fixedBy = id;
    q.units.splice(q.units.indexOf(u) + 1, 0, fix);
    notes.push(`${u.id} blocked (${String(u.result).slice(0, 60)}) → one retry ${id}`);
  }
}

/** How long a lane has been red: run.redSince[repo] = { lane, at } from the first tick that saw it red. */
function redFor(r, run, lane, g, now) {
  const red = g.lastRed && (!g.lastGreen || Date.parse(g.lastRed.at) > Date.parse(g.lastGreen.at));
  const was = run.redSince?.[r.name];
  if (!red) {
    if (was) run.redSince = { ...run.redSince, [r.name]: null };
    return 0;
  }
  if (!was || was.lane !== lane) run.redSince = { ...(run.redSince || {}), [r.name]: { lane, at: now.toISOString() } };
  return mins(run.redSince[r.name].at, now);
}

/** Units that would land new work (not fixes, not carries): queued or running. A stabilize shields only these. */
export const newWork = (q) => q.units.filter((u) => u.kind !== 'fix' && !u.carry && (u.state === 'running' || (u.state === 'queued' && !isParked(u))));

/**
 * 3a. Stabilize. Open: S in main ends it; nothing new waiting and B idle folds it (S retired, fixes go
 * to B); else what landed in S is carried into B. Not open: a land lane red by code for
 * crew.stabilize.afterRedMin (while launching) with new work waiting to land starts one, pins the fix units
 * already queued or running to S, and has the runner's revert take out a first bad land it already
 * named (the head it bisected has not moved since).
 */
async function stabilizeStep(r, q, run, ph, env, now, notes) {
  const state = readState(r.path);
  const st = stabilizing(state);
  if (st) {
    if (stabilized(r.path, state)) {
      if (env.dryRun) return notes.push(`would end the stabilize (${st.lane} is in main)`);
      const res = env.unstabilize(r.path);
      if (res.result === 'stopped') {
        notes.push(`stabilize over: ${st.lane} in main, ${st.into} is the lane`);
        env.notify('stabilized', { repo: r.name, lane: st.lane, into: st.into }, { cwd: r.path });
      }
      return;
    }
    // nothing new waits to land and B holds nothing of its own: the split shields nothing, fold it
    if (!newWork(q).length && idleB(r.path, st)) {
      if (env.dryRun) return notes.push(`would fold the stabilize: nothing new lands in ${st.into}`);
      const res = env.fold ? env.fold(r.path) : { result: 'none' };
      if (res.result === 'folded') {
        for (const u of q.units) if (u.kind === 'fix' && u.lane === st.lane && ['queued', 'running'].includes(u.state)) u.lane = st.into;
        notes.push(`fold: nothing new lands in ${st.into}; ${st.lane} retired, fixes go to ${st.into}`);
        env.notify('stabilize-folded', { repo: r.name, lane: st.lane, into: st.into }, { cwd: r.path });
        return;
      }
      if (res.result !== 'not-idle' && res.result !== 'none') notes.push(`fold ${st.lane} into ${st.into}: ${res.result}${res.why ? ` (${String(res.why).slice(0, 100)})` : ''}`);
    }
    if (env.dryRun) return;
    const c = env.carry(r.path);
    if (c.result === 'carried') notes.push(`carried ${c.commits.length} commit(s) of ${st.lane} into ${st.into}`);
    else if (c.result === 'conflict' && run.carryConflict?.[r.name] !== c.commits[0]) {
      run.carryConflict = { ...(run.carryConflict || {}), [r.name]: c.commits[0] };
      // a carry unit resolves it (lands into B wait meanwhile); a person only if that fails or is off
      const u = maybeCarryUnit(r, q, st, c, now);
      if (u) notes.push(`carry ${st.lane} → ${st.into} conflicts (${c.why}): carry unit ${u.id} resolves it, lands into ${st.into} wait`);
      else {
        notes.push(`carry ${st.lane} → ${st.into} conflicts (${c.why}): lands into ${st.into} wait`);
        env.notify('needs-you', { repo: r.name, what: `carry ${st.lane} into ${st.into}`, detail: `${c.why}; lanes carry ${st.lane} ${st.into} after resolving` }, { cwd: r.path });
      }
    }
    return;
  }
  const cfg = r.project.crew.stabilize;
  const lane = state.land;
  const g = readStatus(repoOf(r.path).gate).lanes[lane] || {};
  const age = redFor(r, run, lane, g, now);
  if (!cfg || ph !== 'working' || run.paused || g.lastRed?.cause !== 'code' || age < cfg.afterRedMin) return;
  if (forcing(r.name)) return; // force mode: everything lands in this lane, red or not
  // nothing waits to land: a build lane would shield nothing, so the lane is fixed in place
  if (!newWork(q).length) {
    if (run.stabilizeSkipped?.[r.name] !== g.lastRed.sha) {
      run.stabilizeSkipped = { ...(run.stabilizeSkipped || {}), [r.name]: g.lastRed.sha };
      notes.push(`stabilize ${lane}: skipped, nothing waiting to land: fixing ${lane} in place`);
    }
    return;
  }
  if (env.dryRun) return notes.push(`would stabilize ${lane} (red ${Math.round(age)} min)`);
  const res = env.stabilize(r.path);
  if (res.result !== 'started') return notes.push(`stabilize ${lane}: ${res.result}${res.why ? ` (${String(res.why).slice(0, 100)})` : ''}`);
  const pins = q.units.filter((u) => u.kind === 'fix' && ['queued', 'running'].includes(u.state));
  for (const u of pins) u.lane = lane;
  if (pins.length) updateState(r.path, (s) => ({ ...s, pins: { ...s.pins, ...Object.fromEntries(pins.map((u) => [`worktree-${worktreeName(u)}`, lane])) } }));
  notes.push(`stabilize: ${lane} frozen (red ${Math.round(age)} min, ${g.lastRed.stage}), new work lands in ${res.into}`);
  env.notify('stabilize', { repo: r.name, lane, into: res.into, why: `${g.lastRed.stage} red ${Math.round(age)} min` }, { cwd: r.path });
  const head = rev(r.path, `refs/heads/${lane}`);
  if (g.firstBad && !g.firstBad.reverted && !g.firstBad.revertFailed && g.lastRed.sha === head && r.project.crew.onRed === 'revert') {
    const tail = await env.revert(r, lane, g);
    if (tail) notes.push(tail.replace(/^ · /, ''));
  }
}

/** Queued units planned for a wave that has not opened yet: they wait for it. */
export function laterWave(r, q) {
  if (!r.project.crew.waves) return new Set();
  const open = openWave(readState(r.path));
  return new Set(q.units.filter((u) => u.state === 'queued' && u.kind !== 'fix' && u.wave != null && open && u.wave > open.n));
}

/**
 * 3b. Waves (crew.waves). Keeps the wave records in line with the lanes, and closes the open wave once
 * its own units are done when a planned wave waits: the closed wave is tested and released on its own,
 * the planned one opens on a fresh branch. A close is the stabilize split, so the steps above carry,
 * release and retire it.
 */
export function waveStep(r, q, run, ph, env, now, notes) {
  let list = syncWaves(r.path, { now });
  const state = readState(r.path);
  const open = openWave(state);
  if (!open || closedWave(state) || stabilizing(state) || !r.project.crew.waves.closeWhenDone || ph === 'over') return list;
  const next = list.find((w) => w.state === 'planned');
  const mine = q.units.filter((u) => u.kind !== 'fix' && !u.carry && (u.wave === open.n || (u.wave == null && u.state === 'queued' && !isParked(u))));
  const waiting = next && q.units.some((u) => u.state === 'queued' && u.wave === next.n);
  const done = mine.length > 0 && mine.every((u) => !['queued', 'running'].includes(u.state)) && mine.some((u) => u.state === 'landed');
  if (!waiting || !done) return list;
  const res = (env.closeWave || closeWave)({ cwd: r.path, by: 'crew', now });
  if (res.result !== 'closed') {
    notes.push(`wave ${open.n}: could not close (${res.result}${res.why ? `: ${String(res.why).slice(0, 100)}` : ''})`);
    return list;
  }
  pinFixes(r, q, res.lane);
  notes.push(`wave ${open.n} closed: ${res.lane} is tested and released on its own · wave ${res.open?.n} opens on ${res.into}`);
  env.notify?.('wave', { repo: r.name, closed: res.lane, open: res.into }, { cwd: r.path });
  return wavesOf(readState(r.path));
}

/** Fix units already queued or running belong to the lane that just froze: pinned there, as the stabilize trigger does. */
export function pinFixes(r, q, lane) {
  const pins = q.units.filter((u) => u.kind === 'fix' && ['queued', 'running'].includes(u.state));
  for (const u of pins) u.lane = lane;
  if (pins.length) updateState(r.path, (s) => ({ ...s, pins: { ...s.pins, ...Object.fromEntries(pins.map((u) => [`worktree-${worktreeName(u)}`, lane])) } }));
  return pins;
}

// Fields the controls (`crew cutoffs`, `pause`, `resume`, `end`, `start --auto`) change while a tick
// runs. A tick holds its copy of the run for minutes; writing it back whole would undo them.
const CONTROL_FIELDS = ['stopLaunchAt', 'greenBy', 'paused', 'finalAsked', 'autoOn', 'endedAt'];

/** Writes the tick's run, keeping each control field someone else changed since `base` (and the tick did not). */
export function saveRun(run, base) {
  const disk = readRun() || {};
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  for (const k of CONTROL_FIELDS) {
    if (!same(disk[k], base[k]) && same(run[k], base[k])) run[k] = disk[k];
  }
  writeRun(run);
}

async function tickLocked(env) {
  const run = activeRun();
  if (!run) return settleOnly(env);
  const base = Object.fromEntries(CONTROL_FIELDS.map((k) => [k, structuredClone(run[k])]));
  const now = env.now();
  const ph = runPhase(run, now);
  const repos = listRepos();
  const agents = env.agents();
  const byAgent = new Map((agents || []).map((a) => [a.id, a]));
  const queues = Object.fromEntries(repos.map((r) => [r.name, readQueue(r.name)]));
  const orig = Object.fromEntries(Object.entries(queues).map(([k, q]) => [k, JSON.stringify(q)]));
  const notes = [];
  const repoNotes = Object.fromEntries(repos.map((r) => [r.name, []]));

  // 1–3. settle running units, skip dead ones, requeue reverted units, start fix units
  let anyJustLanded = false;
  const forced = {}; // force mode per repo: forceStep's answer
  for (const r of repos) {
    const q = queues[r.name];
    if (!agents) {
      // said, not swallowed: a silent skip left finished units "running" for hours, holding every slot
      if (q.units.some((x) => x.state === 'running')) repoNotes[r.name].push('claude agents did not answer: running units not settled');
    } else {
      for (const u of q.units.filter((x) => x.state === 'running')) {
        settle(r, u, byAgent.get(u.agent), now, env, run, repoNotes[r.name]);
        if (u.state === 'landed') anyJustLanded = true;
      }
    }
    if (ph === 'working') retryBlocked(r, q, now, repoNotes[r.name]);
    for (const { unit, why } of deadUnits(q.units)) {
      unit.state = 'skipped';
      unit.result = why;
    }
    requeueReverted(r, q, env, now, repoNotes[r.name]);
    await stabilizeStep(r, q, run, ph, env, now, repoNotes[r.name]);
    if (r.project.crew.waves && !env.dryRun) waveStep(r, q, run, ph, env, now, repoNotes[r.name]);
    forced[r.name] = forceStep(r, q, env, now, repoNotes[r.name]);
    if (ph !== 'over') {
      const fix = maybeFix(r, q, run, now, repoNotes[r.name]);
      if (fix) start(r, fix, q, env, now, repoNotes[r.name]);
    }
  }
  reapSessions(queues, agents, env, notes);

  // Proactive periodic GC: reclaim merged, clean worktrees after lands (throttled to every 30 min)
  if (!env.dryRun && repos.length && (anyJustLanded || (run.lastGcAt && mins(run.lastGcAt, now) >= 60)) && (!run.lastGcAt || mins(run.lastGcAt, now) >= 30)) {
    run.lastGcAt = now.toISOString();
    let freed = 0;
    let removed = 0;
    for (const r of repos) {
      const res = env.gc(r.path);
      freed += res?.freedGB || 0;
      removed += res?.removed?.length || 0;
    }
    if (removed > 0 || freed > 0) notes.push(`gc freed ~${Math.round(freed * 10) / 10} GB (${removed} worktree${removed === 1 ? '' : 's'})`);
  }

  // 3b. first debug
  const watch = readWatch(run.id);
  const held = new Set();
  for (const r of repos) {
    if (!holding(run, r.name, watch[r.name])) continue;
    if (stabilizing(readState(r.path))) continue; // new work lands in the build lane: nothing to hold
    if (env.forcing?.(r.name)) continue; // force mode: nothing waits for green
    // tests off: no test can ever make it green, so holding would hold forever
    if (env.testsPaused?.(r.name)) {
      repoNotes[r.name].push('first debug skipped: tests are off');
      continue;
    }
    const lane = readState(r.path).land;
    const st = greenState(rev(r.path, `refs/heads/${lane}`), readStatus(repoOf(r.path).gate).lanes[lane] || {});
    if (st === 'green') {
      run.greenAt = { ...(run.greenAt || {}), [r.name]: now.toISOString() };
      repoNotes[r.name].push(`first debug: ${lane} is green, units start`);
      env.notify('green-first', { repo: r.name, lane });
      continue;
    }
    if (!run.greenAsked?.[r.name]) {
      env.requestTest(r.name, { reason: 'green-first' });
      run.greenAsked = { ...(run.greenAsked || {}), [r.name]: now.toISOString() };
      repoNotes[r.name].push(`first debug: asked the runner to test ${lane}`);
    }
    held.add(r.name);
    repoNotes[r.name].push(`waiting: first debug (${lane} ${st})`);
  }

  // 4. fill slots, round-robin over the repos
  const running = () => Object.values(queues).reduce((n, q) => n + q.units.filter((u) => u.state === 'running').length, 0);
  let hold = null;
  if (ph !== 'working') hold = ph === 'draining' ? 'past the stop-launch time' : null;
  else if (run.paused) hold = 'paused';
  else if (env.load() > (env.maxLoad?.() ?? 1.5)) hold = `machine busy (load ${env.load().toFixed(1)}/core)`;
  else if (env.gateHeavy?.() && (env.heavyHold?.() ?? 'all') === 'all') hold = `the runner is testing ${env.gateHeavy()}`;
  else {
    const u = env.usage();
    if (u?.sevenDay >= USAGE_STOP) hold = `weekly usage ${Math.round(u.sevenDay)}%`;
  }
  // heavyHold "repo": only the repo under a browser stage waits; the others keep launching
  const heavyRepo = !hold && env.gateHeavy?.() && env.heavyHold?.() === 'repo' ? env.gateHeavyRepo?.() : null;
  if (heavyRepo && repoNotes[heavyRepo]) repoNotes[heavyRepo].push(`not launching here: the runner is testing ${env.gateHeavy()}`);
  const testing = env.testingRepo?.() || null;
  if (!hold && repos.length) {
    const floor = Math.max(...repos.map((r) => r.project.crew.floorGB));
    let free = env.freeGB(repos[0].path);
    if (free < floor + Math.max(...repos.map((r) => r.project.crew.unitDiskGB)) && (!run.lastGcAt || mins(run.lastGcAt, now) > 30)) {
      run.lastGcAt = now.toISOString();
      let freed = 0;
      for (const r of repos) freed += env.gc(r.path)?.freedGB || 0;
      notes.push(`low disk: gc freed ~${Math.round(freed)} GB`);
      free = env.freeGB(repos[0].path);
    }
    const greenByMs = Date.parse(run.greenBy);
    let budget = Math.max(0, runCap(run, repos, testing) - running());
    const diskLeft = Object.fromEntries(repos.map((r) => [r.name, diskSlots(free, r.project.crew.floorGB, r.project.crew.unitDiskGB)]));
    let progress = true;
    while (budget > 0 && progress) {
      progress = false;
      for (const r of repos) {
        if (budget <= 0) break;
        if (r.name === heavyRepo) continue;
        const q = queues[r.name];
        const mine = q.units.filter((u) => u.state === 'running').length;
        if (r.project.crew.maxParallel === 0 && q.units.some((u) => u.state === 'queued' && !isParked(u)) && !repoNotes[r.name].some((x) => x.startsWith('width 0'))) {
          repoNotes[r.name].push(`width 0: queued units never launch (crew set ${r.name} width default)`);
        }
        const width = widthNow(r, testing);
        if (mine >= width || diskLeft[r.name] <= 0) continue;
        // a unit whose budget runs past green-by (minus the final test) waits for a later run
        const fits = (u) => noBudget() || now.getTime() + (u.budgetMin || r.project.crew.budgetMin) * 60_000 <= greenByMs - 20 * 60_000;
        noteLate(r, q, fits, run, now, repoNotes[r.name], greenByMs);
        const testHeld = env.testsPaused?.(r.name) ? q.units.filter((u) => u.state === 'queued' && isTestUnit(u)) : [];
        if (testHeld.length && !repoNotes[r.name].some((x) => x.startsWith('testing paused'))) repoNotes[r.name].push(`testing paused: ${testHeld.length} test unit(s) wait (crew runner resume ${r.name})`);
        const force = forced[r.name];
        const later = force ? new Set() : laterWave(r, q);
        const fixOnly = held.has(r.name) || Boolean(force?.fixFirst);
        if (force?.fixFirst && q.units.some((u) => u.state === 'queued' && u.kind !== 'fix') && !repoNotes[r.name].some((x) => x.startsWith('waiting: force'))) repoNotes[r.name].push('waiting: force mode, fix units first');
        const { unit, why } = nextUnit(q.units.filter((u) => u.state !== 'queued' || (fits(u) && !testHeld.includes(u) && !later.has(u) && (!fixOnly || u.kind === 'fix'))));
        if (!unit) {
          if (why) repoNotes[r.name].push(`waiting: ${why}`);
          continue;
        }
        if (start(r, unit, q, env, now, repoNotes[r.name])) {
          budget--;
          for (const k of Object.keys(diskLeft)) diskLeft[k]--;
          progress = true;
        } else if (env.dryRun) {
          unit.state = 'dry-run'; // so the loop moves on; never written back
          progress = true;
        }
      }
    }
    for (const r of repos) {
      const us = queues[r.name].units;
      const width = widthNow(r, testing);
      if (width < r.project.crew.maxParallel && us.some((u) => u.state === 'queued' && !isParked(u)) && us.filter((u) => u.state === 'running').length >= width) repoNotes[r.name].push(`waiting: width ${width} while ${testing} is tested`);
    }
    for (const q of Object.values(queues)) for (const u of q.units) if (u.state === 'dry-run') u.state = 'queued';
  }
  if (hold && ph === 'working') notes.push(`not launching: ${hold}`);

  // 5. winding down: final tests, then the end
  const anyRunning = running() > 0;
  const finalDue = ph !== 'working' && (!anyRunning || Date.parse(run.greenBy) - now.getTime() < 30 * 60_000);
  if (finalDue && !run.finalAsked) {
    for (const r of repos) env.requestTest(r.name, { reason: 'final' });
    run.finalAsked = now.toISOString();
    notes.push('asked the runner for a final test of each lane');
  }

  // summary
  const snapshot = {};
  const parts = [];
  for (const r of repos) {
    const units = queues[r.name].units;
    snapshot[r.name] = repoSnapshot(r, units);
    // the run's first tick has no snapshot yet: compare with the queue as this tick found it, so old lands are not news
    const startStates = Object.fromEntries((JSON.parse(orig[r.name]).units || []).map((u) => [u.id, u.state]));
    const changes = diffRepo(run.snapshot?.[r.name] || { units: startStates }, snapshot[r.name], units);
    const c = counts(units);
    const claudeQueued = units.filter((u) => u.state === 'queued' && !isParked(u)).length;
    const tail = [c.running ? `${c.running} running` : null, c.queued ? `${c.queued} queued` : null].filter(Boolean).join(', ');
    stallWatch(r, run, { changes, c: { ...c, queued: claudeQueued }, ph, hold, notes: repoNotes[r.name], env, now });
    if (changes.length || repoNotes[r.name].some((n) => !n.startsWith('waiting'))) {
      parts.push(`${r.name}: ${[...changes, ...repoNotes[r.name].filter((n) => !n.startsWith('waiting'))].join(' · ')}${tail ? ` (${tail})` : ''}`);
    } else if (tail) parts.push(`${r.name}: ${tail}`);
  }
  const allGreen = repos.every((r) => snapshot[r.name].green && snapshot[r.name].green === snapshot[r.name].head);
  const allReleased = repos.every((r) => !snapshot[r.name].green || isAncestor(r.path, snapshot[r.name].green, 'refs/heads/main'));
  const ended = ph === 'over' || (ph === 'draining' && run.finalAsked && !anyRunning && allGreen && allReleased);
  const line = parts.length || notes.length ? [...parts, ...notes].join(' · ') : 'quiet';

  for (const r of repos) mergeQueue(r.name, queues[r.name], orig[r.name]);
  run.snapshot = snapshot;
  // why nothing (more) launches, for the app's empty slots: for every repo, and per repo
  run.holds = { all: hold, repos: Object.fromEntries(repos.map((r) => [r.name, repoNotes[r.name].filter((n) => /^(waiting|not launching|width 0)/.test(n)).map((n) => n.replace(/^waiting: /, '')).at(-1) || null])) };
  run.lastTickAt = now.toISOString();
  saveRun(run, base);
  // a quiet tick writes a line at most every 30 minutes, so the feed stays a summary
  const quiet = line === 'quiet';
  if (!quiet || !run.lastFeedAt || mins(run.lastFeedAt, now) >= 30) {
    feed(`${env.dryRun ? '[dry run] ' : ''}${quiet ? `quiet · ${Object.values(queues).reduce((a, q) => a + q.units.filter((u) => u.state === 'running').length, 0)} running` : line}`, { now, level: /RED|blocked|failed|stalled|STALLED/.test(line) ? 'warn' : 'info' });
    run.lastFeedAt = now.toISOString();
    saveRun(run, base);
  }
  if (ended) await endRun(run, repos, queues, env, now);
  return { line, phase: ph, ended, notes, perRepo: repoNotes, snapshot };
}

/** Closes the run: last release try, auto-release off, the closing summary and banner. */
export async function endRun(run, repos, queues, env, now = new Date()) {
  const lines = [];
  let landed = 0;
  let total = 0;
  let failed = 0;
  const reds = [];
  const greens = [];
  for (const r of repos) {
    const units = queues[r.name].units.filter((u) => u.startedAt && Date.parse(u.startedAt) >= Date.parse(run.startedAt));
    total += units.length;
    landed += units.filter((u) => u.state === 'landed').length;
    const notLanded = units.filter((u) => ['blocked', 'stalled', 'failed'].includes(u.state));
    failed += notLanded.length;
    let rel = null;
    if (!env.dryRun) {
      try {
        rel = await env.release(r.path, fixLane(readState(r.path)));
      } catch (err) {
        rel = { result: 'error', why: err.message };
      }
      updateState(r.path, (s) => ({ ...s, autoReleaseUntil: null }));
      try {
        env.gc(r.path);
      } catch {
        // best-effort cleanup at run end
      }
    }
    const snap = repoSnapshot(r, queues[r.name].units);
    if (snap.red && snap.red.sha === snap.head) reds.push(`${r.name} ${snap.red.stage}`);
    greens.push(`${r.name} ${snap.green ? short(snap.green) : 'no green'}`);
    const still = queues[r.name].units.filter((u) => u.state === 'running').map((u) => u.id);
    lines.push(
      `${r.name}: ${units.filter((u) => u.state === 'landed').length}/${units.length} landed · last green ${snap.green ? short(snap.green) : 'none'}${snap.head && snap.green === snap.head ? ' (lane head)' : snap.head ? ` (head ${short(snap.head)} untested)` : ''} · main ${short(snap.main)}${rel ? ` · release ${rel.result}` : ''}${notLanded.length ? ` · not landed: ${notLanded.map((u) => `${u.id} (${String(u.result || u.state).slice(0, 50)})`).join(', ')}` : ''}${still.length ? ` · still running: ${still.join(', ')}` : ''}`,
    );
  }
  for (const l of lines) feed(`run summary · ${l}`, { now });
  feed(`run over: ${landed}/${total} landed${reds.length ? ` · red: ${reds.join(', ')}` : ''}`, { now, level: reds.length || failed ? 'warn' : 'info' });
  if (!env.dryRun) env.notify('run-end', { at: run.id, landed, total, failed, red: reds.join(', ') || undefined, green: greens.join(' · ') });
  writeRun({ ...run, endedAt: now.toISOString(), summary: lines });
  try {
    const f = writeSummary(readRun());
    if (f) feed(`run summary written: ${f}`, { now });
  } catch (e) {
    feed(`run summary failed: ${String(e.message).slice(0, 120)}`, { now, level: 'warn' });
  }
}
