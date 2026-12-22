// What the app shows (ui/server.mjs sends it): the snapshot of the status screen (data.mjs) cut down
// to what a board needs, plus why each queued unit waits and why a project's free slots stay empty.

import { availableParallelism, loadavg } from 'node:os';
import { autoConfig } from '../engine/auto.mjs';
import { openAsks } from '../engine/asks.mjs';
import { loopStatus } from '../engine/bg.mjs';
import { atLogin } from './login.mjs';
import { lastClaude } from '../engine/claude.mjs';
import { allJobs, running } from '../engine/jobs.mjs';
import { readLanded } from '../engine/landed.mjs';
import { about, unitNow, unitSession } from '../engine/sessions.mjs';
import { file, readJson, readQueue } from '../engine/state.mjs';
import { saverMode } from '../engine/models.mjs';
import { repoTokens } from '../engine/tokens.mjs';
import { stuckUnits } from '../engine/triage.mjs';
import { isTestUnit, runPhase, widthNow } from '../engine/tick.mjs';
import { depsState, editsOverlap, isAntigravityOnly, isBacklog, isParked, successors, worktreeName } from '../engine/units.mjs';
import { readRunnerConfig, testsPaused } from '../../plugin/lib/runner-status.mjs';
import { forcing } from '../../plugin/lib/force.mjs';
import { gateRecord } from '../../plugin/lib/lanes/gate.mjs';
import { rev, runGit, laneFor, readState } from '../../plugin/lib/lanes/core.mjs';
import { snapshot } from './data.mjs';
import { durationIndex } from '../engine/durations.mjs';
import { redOf, redTail } from '../engine/fixfirst.mjs';

const DAY = 86_400_000;
const STUCK = ['blocked', 'stalled', 'failed'];

/** The settings the app changes, with the values in force when nothing is set. */
export function settings() {
  const s = readJson(file.settings(), {}) || {};
  const c = readRunnerConfig();
  return { heavyHold: ['all', 'repo', 'off'].includes(s.heavyHold) ? s.heavyHold : 'all', maxLoad: Number(s.maxLoad) || 1.5, noBudget: s.noBudget === true, planDirs: s.planDirs || [], askHere: s.askHere !== false, saver: ['off', 'smart', 'strict'].includes(s.saver) ? s.saver : 'off', atLogin: atLogin(), cap: c.cap, quietLoad: c.quietLoad };
}

/** What a queued unit waits for, in words, or null when only a free slot is missing. */
export function waitsFor(u, units) {
  if (isAntigravityOnly(u)) return 'Antigravity only (Claude never reads)';
  if (isBacklog(u)) return 'in the backlog: waits until you queue it';
  const byId = new Map(units.map((x) => [x.id, x]));
  const d = depsState(u, byId);
  if (!d.ok) return d.dead ? `never starts: ${d.dead}` : `after ${d.wait}`;
  const running = units.filter((x) => x.state === 'running');
  if (running.some((x) => (x.locks || []).includes('exclusive'))) return 'a unit that needs the project to itself';
  if ((u.locks || []).includes('exclusive') && running.length) return 'the project to itself';
  const lock = (u.locks || []).find((l) => running.some((x) => (x.locks || []).includes(l)));
  if (lock) return `the ${lock} lock`;
  const clash = running.find((x) => editsOverlap(u.edits, x.edits));
  return clash ? `${clash.id}, which edits the same files` : null;
}

/**
 * Why a project's free slots stay empty right now, or null when they fill at the next check.
 * The live facts come first; the last tick's own reason (run.holds) covers the rest.
 */
export function whyIdle(r, s, { load, now = Date.now(), set = settings() }) {
  const queued = r.counts.queued || 0;
  const run = s.run;
  if (!run) return queued ? 'no run is going' : 'nothing queued';
  if (runPhase(run, new Date(now)) !== 'working') return 'past the time for new work';
  if (run.paused) return 'paused';
  const cur = s.runner?.alive ? s.runner.current : null;
  if (cur?.heavy && set.heavyHold === 'all') return `waits while ${cur.repo} is tested`;
  if (cur?.heavy && set.heavyHold === 'repo' && cur.repo === r.name) return 'waits for its own browser test';
  if (!queued) return 'nothing queued';
  if (load > set.maxLoad) return `the Mac is busy (load ${load.toFixed(1)} per core, limit ${set.maxLoad})`;
  return run.holds?.all || run.holds?.repos?.[r.name] || null;
}

/** The queued Claude units in launch order (Gemini-only ones are not in Claude's queue). */
const claudeQueue = (units) => units.filter((x) => x.state === 'queued' && !isParked(x));

const chip = (x) => ({ id: x.id, state: x.state, scope: x.scope || '' });

/** Where a unit sits: queue position, what it waits for, what follows, and what it unblocks. */
export function orderOf(u, units) {
  const byId = new Map(units.map((x) => [x.id, x]));
  const q = claudeQueue(units);
  const i = q.findIndex((x) => x.id === u.id);
  const deps = (u.after || []).map((d) => byId.get(d.replace(/^~/, ''))).filter(Boolean);
  const same = u.plan ? units.filter((x) => x.plan === u.plan) : [];
  const j = same.findIndex((x) => x.id === u.id);
  return {
    pos: i < 0 ? null : i + 1,
    of: q.length,
    before: deps.map(chip),
    next: i >= 0 && q[i + 1] ? chip(q[i + 1]) : null,
    unblocks: successors(units, u.id).map(chip),
    planPrev: j > 0 ? chip(same[j - 1]) : null,
    planNext: j >= 0 && same[j + 1] ? chip(same[j + 1]) : null,
    outOfOrder: i < 0 ? [] : deps.filter((d) => q.findIndex((x) => x.id === d.id) > i).map((d) => ({ id: d.id, scope: d.scope || '' })),
  };
}

const slimUnit = (r, u, units) => ({
  id: u.id,
  about: about(u),
  ...(u.state === 'running' ? { now: unitNow(r, u) } : {}),
  kind: u.kind || null,
  tests: isTestUnit(u),
  scope: u.scope || '',
  state: u.state,
  plan: Boolean(u.plan && u.plan !== 'auto'),
  auto: u.plan === 'auto',
  model: u.model || null,
  effort: u.effort || null,
  budgetMin: u.budgetMin || null,
  startedAt: u.startedAt || null,
  endedAt: u.endedAt || null,
  result: u.result ? String(u.result).slice(0, 240) : null,
  flagged: Boolean(u.flagged || /safety check stopped/i.test(u.result || '')),
  fixedBy: u.fixedBy || null,
  runner: u.runner || null,
  neverReadForClaude: Boolean(u.neverReadForClaude),
  backlog: isBacklog(u),
  wave: u.wave ?? null,
  ...(u.tokens ? { tokens: u.tokens } : {}),
  ...(u.state === 'queued' ? { waits: waitsFor(u, units), pos: orderOf(u, units).pos } : {}),
});

/** Units the board shows: open ones, stuck ones nobody retried yet (a week), the rest of the last day. */
export const onBoard = (u, now = Date.now()) => {
  if (['queued', 'running'].includes(u.state)) return true;
  const age = now - (Date.parse(u.endedAt) || 0);
  return STUCK.includes(u.state) ? !u.fixedBy && age < 7 * DAY : u.state === 'landed' && age < DAY;
};

let landedAt = 0;
let reading = false;
const landed = new Map(); // repo → { lands, stand }, or null when its lane cannot be read; unset: not read yet
/**
 * The lands per repo. Reading them takes many git calls, so the state never waits for it: the answer is
 * what was read last, and at most every 15 s they are read again in the background, one project at a
 * time, with the server free to answer in between.
 */
function lands(repos, now) {
  if (!reading && now - landedAt > (process.env.CREW_TUTORIAL === '1' ? 1_000 : 15_000)) {
    reading = true;
    (async () => {
      for (const r of repos) {
        await new Promise((go) => setTimeout(go, 15));
        try {
          const { lands: list, stand } = readLanded(r);
          landed.set(r.name, { lands: list.reverse().slice(0, 60), stand });
        } catch {
          landed.set(r.name, null);
        }
      }
      landedAt = Date.now();
      reading = false;
    })();
  }
  return landed;
}
/** The next state reads the lands again (after a land or a release from the app). */
export const forgetLands = () => (landedAt = 0);

/** What Claude does for crew right now (`done: false`), and what ended in the last 10 minutes, for a word about it. */
const jobView = (now) =>
  allJobs()
    .filter((j) => running(j) || now - Date.parse(j.endedAt || 0) < 10 * 60_000)
    .map((j) => ({ id: j.id, kind: j.kind, what: j.what, title: j.title || null, repo: j.repo, at: j.at, paths: j.paths || [], then: j.arrange ? 'arrange' : null, progress: j.progress || null, done: !running(j), ...(j.endedAt ? { endedAt: j.endedAt, ok: j.ok, error: j.error || null, said: j.ok ? jobSaid(j) : null, open: j.kind === 'replan' && j.result?.path ? `file:${j.result.path}` : null } : {}) }));

const scopeOf = (list, a) => list.find((r) => r.name === a.repo)?.units.find((u) => u.id === a.unit)?.scope || null;

export function appState({ now = Date.now(), ui = null, away = null } = {}) {
  const s = snapshot();
  const loop = loopStatus();
  const set = settings();
  const load = loadavg()[0] / availableParallelism();
  const cur = s.runner?.alive ? s.runner.current : null;
  const testing = cur?.repo || null;
  const all = lands(s.repos, now);
  const cfg = readRunnerConfig();
  const live = cur && s.live && (!s.live.sha || s.live.sha === cur.sha || cur.probe) && (!s.live.stage || s.live.stage === cur.stage) ? s.live : null;
  return {
    run: s.run ? { id: s.run.id, startedAt: s.run.startedAt, stopLaunchAt: s.run.stopLaunchAt, greenBy: s.run.greenBy, paused: Boolean(s.run.paused), phase: runPhase(s.run, new Date(now)), dryRun: Boolean(s.run.dryRun) } : null,
    lastRun: s.lastRun?.endedAt ? { endedAt: s.lastRun.endedAt } : null,
    loop: loop.running,
    loopOld: Boolean(loop.running && loop.old),
    claude: lastClaude(),
    asks: openAsks(now).map((a) => ({ id: a.id, hash: a.hash, at: a.at, until: a.until, repo: a.repo, unit: a.unit, scope: scopeOf(s.repos, a), tool: a.tool, input: a.input, cwd: a.cwd })),
    ui,
    away,
    runner: { up: Boolean(s.runner?.alive), paused: s.runnerPaused, current: cur, last: s.runner?.last || null },
    live: live ? { stage: live.stage || null, at: live.at, tests: live.tests || null, tail: String(live.tail || '').split('\n').slice(-60).join('\n') } : null,
    settings: set,
    load: Math.round(load * 10) / 10,
    freeGB: s.freeGB != null ? Math.round(s.freeGB) : null,
    week: s.usage?.sevenDay ?? null,
    // { setting, effective, auto, sevenDay }: effective is smart by itself at 80% weekly usage
    saver: saverMode(set.saver, s.usage),
    usage: s.usage ? { sevenDay: s.usage.sevenDay ?? null, fiveHour: s.usage.fiveHour ?? null, at: s.usage.at ?? null } : null,
    jobs: jobView(now),
    repos: s.repos.map((r) => ({
      name: r.name,
      path: r.path,
      lane: r.lane,
      head: r.head,
      main: r.main,
      width: r.project.crew.maxParallel || 0,
      widthSet: r.width != null,
      testWidth: r.testWidth ?? null,
      widthNow: widthNow(r, testing),
      auto: Boolean(autoConfig(r.project.crew)),
      // tests: on or off (one switch on the board: runner pause for this project, or gateOff); hasTests: it has any to run
      tested: !r.gateOff && !testsPaused(r.name, cfg),
      hasTests: r.project.checks.gate.length > 0,
      // how long its tests usually take, per stage and part and per whole run (durations.mjs)
      durations: r.project.checks.gate.length > 0 ? durationIndex(r.path) : null,
      stabilize: r.stabilize ? { lane: r.stabilize.lane, into: r.stabilize.into, since: r.stabilize.since } : null,
      // force mode (plugin/lib/force.mjs): { since, by, finalFix? } or null
      force: forcing(r.name),
      // waves (crew.waves): oldest first, each with its branch, state, test verdict and units; null when off
      waves: r.waves ? r.waves.filter((w) => w.state !== 'folded' || Date.now() - Date.parse(w.endedAt || 0) < 3 * DAY).slice(-8) : null,
      release: r.release || null,
      asked: s.requests?.[r.name] || null,
      // a fix you asked for once the test run going on now is over (fixfirst.mjs fixAfterRun)
      fixAfter: s.fixAfter?.[r.name] || null,
      // the unit that repairs its lane now, and whether the tests wait for it
      fixing: ((u) => u && { id: u.id, lane: u.lane || r.lane, first: Boolean(u.first), tests: u.tests || [], stage: u.stage || null, startedAt: u.startedAt || null, mode: u.fixMode || 'fix', model: u.model || null })(r.units.find((u) => u.kind === 'fix' && !u.carry && u.state === 'running')),
      gate: { lastGreen: r.gate.lastGreen || null, lastRed: r.gate.lastRed || null, firstBad: r.gate.firstBad || null, lastRun: r.gate.lastRun || null, inconclusive: r.gate.inconclusive || null },
      why: whyIdle(r, s, { load, now, set }),
      counts: r.counts,
      stuck: stuckUnits(r.units).length,
      tokens: repoTokens(r.units, now),
      units: r.units.filter((u) => onBoard(u, now)).map((u) => slimUnit(r, u, r.units)),
      landsReady: all.has(r.name),
      lands: all.get(r.name)?.lands || [],
      stand: all.get(r.name)?.stand || null,
    })),
    feed: s.feed,
  };
}

const jobSaid = (j) => {
  const r = j.result || {};
  if (j.kind === 'cut') return r.added?.length ? `“${j.title}” is now ${r.added.length} unit${r.added.length === 1 ? '' : 's'} in ${j.repo}'s queue` : `“${j.title}” gave no new units${r.skipped?.[0]?.why ? `: ${r.skipped[0].why}` : ''}`;
  if (j.kind === 'arrange') return `${j.repo}'s queue is in order${r.moved ? `, ${r.moved} moved` : ', nothing had to move'}`;
  if (j.kind === 'triage') return `${j.repo}: what did not land is checked`;
  if (j.kind === 'check') return `${r.checked?.length || 0} plan${r.checked?.length === 1 ? '' : 's'} checked${r.checked?.length ? `, ${r.checked.filter((x) => x.verdict === 'landed').length} landed in full` : ''}`;
  if (j.kind === 'story') return 'The progress is up to date';
  if (j.kind === 'probe') return `${j.repo}: the failing tests are judged${r.summary ? `. ${r.summary}` : ''}`;
  if (j.kind === 'replan') return `A new plan is ready: “${r.title}”`;
  return null;
};

/** What a running unit's session is doing: its last steps, its last words, the files it changed. */
export function unitLive(r, u) {
  const s = unitSession(r, u, { steps: 14 });
  return { state: u.state, startedAt: u.startedAt || null, session: s && { steps: s.steps, edited: s.edited.map((f) => f.split(`${worktreeName(u)}/`).at(-1)), denied: s.denied, last: s.last, at: s.at } };
}

/** Every land of a project's lane (newest first, at most `max`) and where it stands, for its Landed page. */
export function landedList(r, { max = 10_000 } = {}) {
  const { lane, lands, stand } = readLanded(r, { all: true, cheap: true });
  return { lane, stand, total: lands.length, lands: lands.slice(-max).reverse().map(({ sha, at, where, source, title, unit }) => ({ sha, at, where, source, title, ...(unit ? { unit } : {}) })) };
}

/** Where a landed unit's work is now: { where, lane }, or null when git does not show its land. */
function standing(r, u) {
  if (u.state !== 'landed') return null;
  const hit = landed.get(r.name)?.lands.find((l) => l.unit === u.id);
  if (hit) return { where: hit.where, lane: readState(r.path).land };
  try {
    const { lane, lands } = readLanded(r, { all: true, cheap: true });
    const l = lands.findLast((x) => x.unit === u.id);
    return l ? { where: l.where, lane } : { where: null, lane };
  } catch {
    return null;
  }
}

/** One unit in full, with what its branch holds so far. */
export function unitDetail(r, u) {
  const branch = `worktree-${worktreeName(u)}`;
  const { prompt, ...rest } = u;
  const out = { repo: r.name, ...rest, about: about(u), branch, worktree: `${r.path}/.claude/worktrees/${worktreeName(u)}`, commits: [], files: null, stands: standing(r, u), order: orderOf(u, r.units || readQueue(r.name).units || []) };
  if (rev(r.path, `refs/heads/${branch}`)) {
    const base = u.base || `refs/heads/${laneFor(readState(r.path), branch)}`;
    out.commits = (runGit(r.path, 'log', '--no-merges', '-30', '--format=%h%x1f%s', `${base}..${branch}`, '--').out || '').split('\n').filter((l) => l.includes('\x1f')).map((l) => l.split('\x1f'));
    const stat = runGit(r.path, 'diff', '--shortstat', `${base}...${branch}`, '--');
    out.files = stat.ok ? stat.out || null : null;
  }
  return out;
}

/**
 * Everything the "fix the failing tests" panel shows about a lane's red: each failing test with whether it is
 * new (passed at the last green), the part it ran in and the output lines that name it, plus the stage's tail.
 */
export function redDetail(r, lane) {
  const known = redOf(r, lane);
  if (!known) return { lane, red: null };
  const { red, firstBad } = known;
  const rec = gateRecord(r.path, red.sha);
  const parts = (rec?.stages || []).filter((x) => (x.name === red.stage || x.of === red.stage) && x.ok === false);
  const fresh = new Set(red.newFailures || []);
  const old = new Set(red.knownFailures || []);
  const names = [...new Set([...(red.newFailures || []), ...(red.failures || []), ...(red.knownFailures || [])])].filter(Boolean).slice(0, 120);
  const needle = (t) => String(t).split(/\s*[›>:]\s*|#/).map((x) => x.trim()).filter((x) => x.length > 1).at(-1) || String(t);
  const tests = names.map((name) => {
    const part = parts.find((x) => (x.failures || []).includes(name)) || parts.find((x) => String(x.tail || '').includes(needle(name)));
    const lines = part ? String(part.tail || '').split('\n').filter((l) => l.includes(needle(name))).slice(0, 8) : [];
    return { name, new: fresh.has(name), known: old.has(name), part: part && part.name !== red.stage ? part.name : null, lines };
  });
  return {
    lane,
    red: { stage: red.stage, sha: red.sha, at: red.at, cause: red.cause || null, reference: red.reference || null },
    firstBad: firstBad ? { land: firstBad.land, sha: firstBad.sha } : null,
    tests,
    tail: redTail(r.path, red, 80),
  };
}

/** A project's last test run: stages with times, failing tests, the failing stage's last lines. */
export function lastRecord(r) {
  const sha = r.gate?.lastRun?.sha || r.head;
  if (!sha) return null;
  const rec = gateRecord(r.path, sha);
  if (!rec) return null;
  return {
    sha: rec.sha,
    at: rec.at,
    ok: rec.ok,
    inconclusive: rec.inconclusive || null,
    cause: rec.cause || null,
    stages: (rec.stages || []).map((x) => ({ name: x.name, status: x.status, ms: x.ms ?? null, blocking: x.blocking !== false, flaky: Boolean(x.flaky), failures: (x.failures || []).slice(0, 40), ...(['fail', 'timeout', 'overloaded'].includes(x.status) ? { tail: String(x.tail || '').split('\n').slice(-40).join('\n') } : {}) })),
  };
}
