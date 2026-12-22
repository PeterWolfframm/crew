#!/usr/bin/env node
// The crew runner: tests every registered repo's lanes in the background and keeps the last green
// commit of each on record. A plain node loop (no LLM) that launchd keeps alive (com.crew.runner,
// install.mjs). One gate at a time across the whole machine, each stage at full speed (the cap in
// ~/.crew/runner/config.json only sizes {jobs}, default all cores) and kept awake (caffeinate).
//
// Every POLL_MS it gathers every due lane (land lanes and other live lanes not already in the land
// lane) and gates one: crew's requests first, then the one whose last gate is oldest, so no repo
// waits behind another's stream of lands.
//   due      the head is untested and EVERY lands piled up, or the newest is IDLE_MIN old, or crew
//            asked (~/.crew/runner/requests.json: the `t` key, the final test of a run)
//   green    lastGreen moves; while auto-release is on (release mode auto, or a crew run's window),
//            the land lane releases that commit to main
//   red      `confirmRed` compares the failing tests with the last green's: only new failures make
//            it a code red, which is bisected over the lands since the last green (only the failing
//            stage reruns, and a commit is bad when one of the new failures fails there) to name the
//            first bad land
//   revert   crew.onRed "revert" (default): a confirmed code red whose bisect had clean answers and
//            whose first bad land is a merge gets that merge reverted on the lane head (revert.mjs,
//            under the land lock), recorded under `reverted` in the gate status, with a feed line, a
//            notification and a request to gate the new head at once. The tick requeues the crew
//            unit that made the land. No revert for env reds, timeouts, green-first holds, a direct
//            commit or a conflicting revert: those (and onRed "fix") go to one fix unit as before
//   timeout  inconclusive (also a failure with the machine asleep in it, a suite's own global timeout,
//            or timeouts with the machine overloaded): retried after IDLE_MIN once the machine is
//            quiet, at most MAX_TIMEOUTS times on the same commit
//   retest   a head that is already red is gated again when crew asks (`crew test`: the failing stage
//            and the ones after it rerun, the passes come from the stage cache), and an `env` red
//            (fails on the last green too: the machine, not a land) by itself, up to ENV_RETESTS
//            times, IDLE_MIN after its run and only while the machine is quiet
//   quiet    a heavy stage (browser suites) waits up to QUIET_WAIT_MIN for the load to drop under
//            `quietLoad` (~/.crew/runner/config.json, default 1.0/core); the tick launches no unit
//            while the runner is in or waiting for one
//   stuck S  while stabilizing, an S whose head is an env red or a stalled timeout no longer holds B:
//            B is gated when it contains S, and a green B releases (S comes with it, the stabilize ends)
//   pause    ~/.crew/runner/config.json { paused: true } (crew runner pause): no new gate starts
// A runner that starts kills a stage group an earlier runner left running (it would hold the gate
// snapshot and compete for the CPU) and clears that runner's `running` marks.
// Status for the dashboard: ~/.crew/runner/status.json. Log: ~/.crew/runner/runner.log.

import { appendFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { alive, autoRelease, firstParentSince, freeGB, isAncestor, liveLanes, lockHeld, readState, repo as repoOf, rev, tryGit } from '../../plugin/lib/lanes/core.mjs';
import { fixAfterRun, fixingFirst, sendFix } from '../engine/fixfirst.mjs';
import { GateCancelled, bisect, confirmRed, gateRecord, killOrphan, killRunning, landName, loadPerCore, readStatus, runGate, unfinished, unfinishedWhy, updateLane } from '../../plugin/lib/lanes/gate.mjs';
import { laneProject } from '../../plugin/lib/lanes/project.mjs';
import { release } from '../../plugin/lib/lanes/release.mjs';
import { revertLand, shortTest } from '../../plugin/lib/lanes/revert.mjs';
import { stabilized, stabilizing, stopStabilize } from '../../plugin/lib/lanes/stabilize.mjs';
import { notify } from '../../plugin/lib/notify.mjs';
import { forcing } from '../../plugin/lib/force.mjs';
import { progressTracker } from '../../plugin/lib/lanes/progress.mjs';
import { crewPath } from '../../plugin/lib/home.mjs';
import { buildId, newCodeReady } from '../engine/build.mjs';
import { readRunnerConfig, runnerFile, testsPaused } from '../../plugin/lib/runner-status.mjs';
import { activeRun, feed, file, readJson, repos as listRepos, requestTest, update, writeJson } from '../engine/state.mjs';
import { holding, readWatch } from '../engine/greenfirst.mjs';

export const POLL_MS = 60_000;
export const EVERY = 5;
export const IDLE_MIN = 20;
export const MAX_TIMEOUTS = 3;
export const ENV_RETESTS = 2;
export const QUIET_WAIT_MIN = 20;
const MIN_FREE_GB = 10;

/** The machine is quiet enough to gate on: load per core under the runner's `quietLoad`. */
export const quietLoad = () => Number(readRunnerConfig().quietLoad) || 1.0;
export const isQuiet = (load = loadPerCore()) => load < quietLoad();

/**
 * Waits (up to QUIET_WAIT_MIN) for the load to drop before a heavy stage, so a browser suite does not
 * time out under a crowd of units. The tick holds launches meanwhile (status `current.heavy`).
 * Resolves the minutes waited. `load`, `sleep` and `maxMin` are for tests.
 */
export async function waitQuiet(c, { load = loadPerCore, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), maxMin = QUIET_WAIT_MIN, onWait = () => {}, limit = quietLoad, stopIf = () => false } = {}) {
  if (!c.heavy) return 0;
  let waited = 0; // minutes, counted in 30 s sleeps
  for (let l = load(); l >= limit() && waited < maxMin && !stopIf(); l = load()) {
    if (!waited) onWait(l);
    await sleep(30_000);
    waited += 0.5;
  }
  return waited;
}

/**
 * The environment every gate stage gets from the runner: pytest at verbosity 1 (absolute, so it beats
 * an ini `-q`), so the runner view can list each test as it finishes ("[gw0] [ 12%] PASSED tests/…").
 * The failure parser reads the short summary (`^FAILED …`), which verbose mode keeps.
 */
export const gateEnv = (base = process.env) => ({ PYTEST_ADDOPTS: [base.PYTEST_ADDOPTS, '--verbosity=1'].filter(Boolean).join(' ') });

const logFile = () => crewPath('runner', 'runner.log');
export function log(line) {
  mkdirSync(dirname(logFile()), { recursive: true });
  appendFileSync(logFile(), `${new Date().toISOString().slice(0, 16).replace('T', ' ')}  ${line}\n`);
}

let status = { pid: process.pid, heartbeat: null, current: null, last: null, cap: 1 };
export function writeStatusFile(patch = {}) {
  status = { ...status, ...patch, pid: process.pid, heartbeat: new Date().toISOString(), cap: readRunnerConfig().cap };
  writeJson(runnerFile(), status);
}

/**
 * What is untested on a lane: { head, count, idleMin, inconclusive, redHead, envRed, retests, lastAt }.
 * count is Infinity when never tested. redHead: the head was gated and came out red; envRed: that red
 * fails on the last green too; retests: how often that head was gated again.
 */
export function pending(cwd, lane) {
  const head = rev(cwd, `refs/heads/${lane}`);
  if (!head) return { head: null, count: 0, idleMin: 0 };
  const g = readStatus(repoOf(cwd).gate).lanes[lane] || {};
  const last = g.lastRun?.sha || null;
  const inconclusive = g.inconclusive?.sha === head ? g.inconclusive : null;
  // a timed-out run also sets lastRun: the head is still untested (isDue spaces and caps the retries)
  const count = inconclusive ? 1 : last === head ? 0 : last && rev(cwd, last) && isAncestor(cwd, last, head) ? firstParentSince(cwd, head, last).length : Infinity;
  const at = Number(tryGit(cwd, 'log', '-1', '--format=%ct', head) || 0) * 1000;
  const redHead = !inconclusive && last === head && g.lastRun?.ok === false;
  const envRed = redHead && g.lastRed?.sha === head && g.lastRed.cause === 'env';
  const retests = g.retest?.sha === head ? g.retest.count || 0 : 0;
  return { head, count, idleMin: (Date.now() - at) / 60_000, inconclusive, redHead, envRed, retests, lastAt: g.lastRun?.at || null };
}

/** Whether a lane is due: pure, on the facts `pending` gathers plus a request and the machine's quiet. */
export function isDue(p, { requested = false, now = Date.now(), quiet = true } = {}) {
  if (!p.head) return false;
  if (p.count === 0) {
    // tested already: only a red head comes back, when asked, or an env red by itself on a quiet machine
    if (!p.redHead) return false;
    if (requested) return true;
    return Boolean(p.envRed) && quiet && (p.retests || 0) < ENV_RETESTS && (!p.lastAt || (now - Date.parse(p.lastAt)) / 60_000 >= IDLE_MIN);
  }
  if (p.inconclusive) {
    if ((p.inconclusive.count || 1) >= MAX_TIMEOUTS && !requested) return false; // stalled: the gate needs narrowing
    if (!requested && (now - Date.parse(p.inconclusive.at)) / 60_000 < IDLE_MIN) return false;
    if (!requested && !quiet) return false; // a retry into the same crowd times out the same way
  }
  return requested || p.count >= EVERY || p.idleMin >= IDLE_MIN;
}

/**
 * The recorded first bad land when this red is one the runner already traced: the same head was a
 * code red before (`before.lastRed`, read ahead of the rerun that overwrote it), red again in the same
 * stage with the same failing tests, and its firstBad was bisected for this head (`firstBad.red`; an
 * older record without it counts when its land is in the head's history). Else null: confirm, bisect.
 */
export function knownRed(cwd, before, red, sha) {
  const prev = before.lastRed;
  const fb = before.firstBad;
  if (!prev || !fb?.sha || !red?.stage || prev.sha !== sha || red.sha !== sha || prev.cause !== 'code' || prev.stage !== red.stage) return null;
  if (fb.red ? fb.red !== sha : !(rev(cwd, fb.sha) && isAncestor(cwd, fb.sha, sha))) return null;
  const a = new Set(prev.failures || []);
  const b = new Set(red.failures || []);
  if (a.size !== b.size || [...b].some((f) => !a.has(f))) return null;
  return fb;
}

/** Gates one lane head; on red, confirms and bisects; on green, maybe releases. Returns a log line. */
export async function gateLane(r, lane, p, { getCap = () => readRunnerConfig().cap, onStage = () => {}, onTail = null, onSpawn = null, beforeStage = null, env = gateEnv(), stopIf = () => testsPaused(r.name) } = {}) {
  const cwd = r.path;
  const { gate: gateDir } = repoOf(cwd);
  const before = readStatus(gateDir).lanes[lane] || {};
  const sha = p.head;
  const recorded = gateRecord(cwd, sha);
  // a red head gated again (asked, or an env red on a quiet machine): rerun, the stage cache keeps the passes
  const retest = Boolean(p.redHead) && recorded && !recorded.ok;
  if (retest) updateLane(gateDir, lane, (l) => ({ ...l, retest: { sha, count: (l.retest?.sha === sha ? l.retest.count || 0 : 0) + 1, at: new Date().toISOString() } }));
  let rec;
  if (recorded && !recorded.probe && !recorded.inconclusive && !retest) {
    rec = recorded; // a fork or rejoin of an already-tested tree: nothing to rerun
    updateLane(gateDir, lane, (l) => ({ ...l, lastRun: { sha, at: rec.at, ok: rec.ok }, ...(rec.ok ? { lastGreen: { sha, at: rec.at }, lastRed: null, firstBad: null } : {}) }));
  } else {
    updateLane(gateDir, lane, (l) => ({ ...l, running: { sha, since: new Date().toISOString() } }));
    try {
      rec = await runGate({
        onTail,
        onSpawn,
        env,
        cwd,
        sha,
        lane,
        getCap,
        beforeStage,
        stopIf,
        onStage: (s) => {
          updateLane(gateDir, lane, (l) => ({ ...l, running: { sha, since: l.running?.since, ...s } }));
          onStage({ ...s, probe: null });
        },
      });
    } finally {
      updateLane(gateDir, lane, (l) => ({ ...l, running: null }));
    }
  }
  if (rec.busy) return `${r.name}/${lane}: gate busy (${rec.busy})`;
  if (rec.error) return `${r.name}/${lane}: ${rec.error}`;

  if (rec.inconclusive) {
    const prev = before.inconclusive?.sha === sha ? before.inconclusive.count || 1 : 0;
    updateLane(gateDir, lane, (l) => ({ ...l, inconclusive: { sha, stage: rec.inconclusive, count: prev + 1, at: rec.at } }));
    const why = unfinishedWhy(rec.stages?.find((s) => s.name === rec.inconclusive)?.status);
    return `${r.name}/${lane} ${sha.slice(0, 9)}: inconclusive (${rec.inconclusive} ${why} ${prev + 1}×)`;
  }
  if (rec.ok) {
    if (before.lastRed) notify('gate-green', { repo: r.name, lane, sha, ...(rec.cached?.length ? { cached: rec.cached } : {}) }, { cwd });
    let line = `${r.name}/${lane} ${sha.slice(0, 9)}${retest ? ' (retest)' : ''}: green${rec.cached?.length ? ` (cached: ${rec.cached.join(', ')})` : ''}`;
    const state = readState(cwd);
    const st = stabilizing(state);
    // the lane that releases: the frozen lane while stabilizing (the build lane waits its turn, unless
    // S is stuck and B carries it), else the land lane
    const releases = st ? lane === st.lane || (lane === st.into && carriesStuckS(r, st)) : lane === state.land;
    if (releases && autoRelease(state)) {
      const rel = await release({ cwd, sha, lane, auto: true });
      line += ` · release ${rel.result}${rel.why ? ` (${rel.why})` : ''}`;
      if (st && stabilized(cwd)) line += endStabilize(r, st);
    }
    return line;
  }

  // red: environment or code? then which land?
  const red = readStatus(gateDir).lanes[lane]?.lastRed;
  // the same head red again in the same stage with the same failing tests: the confirm and the bisect
  // already answered it (each bisect probe recompiles an old commit: up to an hour for nothing)
  const known = knownRed(cwd, before, red, sha);
  if (known) {
    const { cause, reference, newFailures, knownFailures } = before.lastRed;
    updateLane(gateDir, lane, (l) => (l.lastRed?.sha === sha ? { ...l, lastRed: { ...l.lastRed, cause, reference, ...(newFailures ? { newFailures } : {}), ...(knownFailures ? { knownFailures } : {}) }, firstBad: before.firstBad } : l));
    let line = `${r.name}/${lane} ${sha.slice(0, 9)}: RED ${red.stage} (code, same failures as before) · first bad land ${known.land} ${known.sha.slice(0, 9)} (kept, no new bisect)`;
    if (known.revertFailed) line += ` · revert ${known.revertFailed}: left to a fix unit`;
    else if (known.red === sha && !known.unsure && !known.reverted) line += await revertFirstBad(r, lane, { red, failures: newFailures || [], firstBad: known });
    return line;
  }
  // a stabilize's frozen lane only takes fixes and reverts: once its head moves, a bisect of the old
  // head answers a question nobody asks any more (each probe can take an hour); gate the new head
  const frozen = stabilizing(readState(cwd))?.lane === lane;
  const movedTo = () => {
    if (!frozen) return null;
    const h = rev(cwd, `refs/heads/${lane}`);
    return h && h !== sha ? h : null;
  };
  const dropped = (h) => {
    requestTest(r.name, { reason: 'lane moved during bisect' });
    return ` · bisect dropped: ${lane} moved to ${h.slice(0, 9)} (a fix or revert landed), gating that next`;
  };
  if (movedTo()) return `${r.name}/${lane} ${sha.slice(0, 9)}: RED ${red?.stage}${dropped(movedTo())}`;
  const c = await confirmRed({ cwd, lane, cap: getCap(), onSpawn, onTail, beforeStage, env, stopIf, onStage: (s) => onStage({ ...s, probe: { kind: 'confirm', of: red?.sha } }) });
  const counts = c.newFailures?.length ? `, ${c.newFailures.length} new failure${c.newFailures.length > 1 ? 's' : ''}${c.knownFailures?.length ? ` + ${c.knownFailures.length} already failing` : ''}` : '';
  let line = `${r.name}/${lane} ${sha.slice(0, 9)}: RED ${red?.stage} (${c.result}${counts})`;
  const green = before.lastGreen?.sha;
  if (c.result !== 'env' && red?.stage && green && rev(cwd, green) && isAncestor(cwd, green, sha)) {
    const lands = firstParentSince(cwd, sha, green);
    const watch = new Set(c.newFailures || []);
    let unsure = false; // a probe that timed out, slept or could not run: the bisect is a guess
    // bad = the stage fails there, and (when the failures have names) one of the new ones is among them
    const MOVED = Symbol('moved');
    const isBad = async (x) => {
      if (x === sha) return true;
      if (movedTo()) throw MOVED;
      const probe = await runGate({ cwd, sha: x, lane, only: red.stage, getCap, onSpawn, onTail, beforeStage, env, stopIf, onStage: (s) => onStage({ ...s, probe: { kind: 'bisect', sha: x } }) });
      if (probe.ok) return false;
      if (probe.error || probe.busy || unfinished(probe.stages?.at(-1))) unsure = true;
      const fails = probe.stages?.at(-1)?.failures || [];
      return !watch.size || !fails.length || fails.some((f) => watch.has(f));
    };
    let bad = sha;
    if (movedTo()) return line + dropped(movedTo());
    if (lands.length > 1) {
      try {
        bad = await bisect(lands, isBad);
      } catch (e) {
        if (e !== MOVED) throw e;
        return line + dropped(movedTo() || rev(cwd, `refs/heads/${lane}`));
      }
    }
    const firstBad = { sha: bad, land: landName(cwd, bad), red: sha, stage: red.stage, ...(unsure ? { unsure } : {}) };
    updateLane(gateDir, lane, (l) => ({ ...l, firstBad }));
    line += ` · first bad land ${firstBad.land} ${bad.slice(0, 9)}`;
    notify('gate-red', { repo: r.name, lane, sha, stage: red.stage, firstBad: bad, line: `first bad land: ${firstBad.land}` }, { cwd });
    if (c.result === 'code' && !unsure) line += await revertFirstBad(r, lane, { red, failures: c.newFailures || [], firstBad });
  }
  return line;
}

/**
 * crew.onRed "revert" (the default): takes the first bad land out of the lane (revert.mjs), records
 * it on the gate status (`reverted`), asks for a gate of the new head, writes a feed line and a
 * notification. Not in a green-first hold (the lane was never green there: its fix units own it).
 * A refused revert (conflict, not a merge, lane dirty, busy) leaves the red to the fix unit.
 * Returns the tail of the log line.
 */
export async function revertFirstBad(r, lane, { red, failures, firstBad }) {
  const cwd = r.path;
  const { gate: gateDir } = repoOf(cwd);
  if ((r.project?.crew?.onRed ?? laneProject(cwd).crew.onRed) !== 'revert') return '';
  const run = activeRun();
  // a green-first hold leaves the red to its fix units; a stabilize reverts in its frozen lane as usual
  if (run && !stabilizing(readState(cwd)) && holding(run, r.name, readWatch(run.id)[r.name])) return ' · no revert (green-first hold)';
  if (forcing(r.name)) return ' · no revert (force mode: one fix unit once everything has landed)';
  const res = await revertLand({ cwd, lane, merge: firstBad.sha, branch: firstBad.land, stage: red.stage, failures });
  if (res.result !== 'reverted') {
    updateLane(gateDir, lane, (l) => ({ ...l, firstBad: { ...l.firstBad, revertFailed: `${res.result}${res.why ? `: ${res.why}` : ''}`.slice(0, 200) } }));
    return ` · revert ${res.result}${res.why ? ` (${res.why})` : ''}: left to a fix unit`;
  }
  const stage = gateRecord(cwd, red.sha)?.stages?.find((s) => s.name === red.stage);
  const tail = String(stage?.tail || '').split('\n').slice(-30).join('\n').slice(-4000);
  const at = new Date().toISOString();
  const entry = { land: firstBad.sha, branch: firstBad.land, revert: res.sha, red: red.sha, stage: red.stage, failures: failures.slice(0, 20), tail, at };
  updateLane(gateDir, lane, (l) => ({ ...l, firstBad: l.firstBad ? { ...l.firstBad, reverted: res.sha } : l.firstBad, reverted: [...(l.reverted || []), entry].slice(-20) }));
  requestTest(r.name, { reason: 'revert' });
  const names = failures.slice(0, 3).map(shortTest).join(', ');
  feed(`${r.name}: reverted ${firstBad.land} (${firstBad.sha.slice(0, 9)}) in ${lane} as ${res.sha.slice(0, 9)}: it broke ${red.stage}${names ? ` (${names})` : ''}`, { level: 'warn', repo: r.name });
  notify('reverted', { repo: r.name, lane, land: firstBad.sha, branch: firstBad.land, revert: res.sha, stage: red.stage, failures: failures.map(shortTest) }, { cwd });
  return ` · reverted ${firstBad.land} as ${res.sha.slice(0, 9)}, retest asked`;
}

/**
 * Whether stabilize's S is stuck (its head is an env red or a stalled timeout: no fix unit comes for
 * it and the runner would not gate it again soon) and B contains S's head, so gating and releasing B
 * moves S along with it.
 */
export function stuckS(r, st) {
  const cwd = r.path;
  const sHead = rev(cwd, `refs/heads/${st.lane}`);
  const bHead = rev(cwd, `refs/heads/${st.into}`);
  if (!sHead || !bHead || !isAncestor(cwd, sHead, bHead)) return null;
  const g = readStatus(repoOf(cwd).gate).lanes[st.lane] || {};
  if (g.lastRed?.sha === sHead && g.lastRed.cause === 'env' && g.lastRun?.sha === sHead) return 'env red';
  if (g.inconclusive?.sha === sHead && (g.inconclusive.count || 1) >= MAX_TIMEOUTS) return `timed out ${g.inconclusive.count}×`;
  return null;
}
const carriesStuckS = (r, st) => Boolean(stuckS(r, st));

/** A frozen lane that reached main: the stabilize ends (S retired, the build lane stays). Returns the log tail. */
export function endStabilize(r, st) {
  const res = stopStabilize({ cwd: r.path });
  if (res.result !== 'stopped') return '';
  feed(`${r.name}: ${st.lane} is green and in main · stabilize over, ${st.into} is the lane${res.carry === 'conflict' ? ` (the last carry of ${st.lane} into ${st.into} conflicts: lanes carry ${st.lane} ${st.into})` : ''}`, { repo: r.name });
  notify('stabilized', { repo: r.name, lane: st.lane, into: st.into }, { cwd: r.path });
  return ` · stabilize over (${st.lane} retired, ${st.into} is the lane)`;
}

/**
 * file.live(<repo>): the running stage's output, written at most every 2 s (the runner view and the
 * green-first watch read it). `info()` names what the tail belongs to ({ stage, sha, probe }), so a
 * reader can tell a fresh stage's empty start from the last stage's leftovers.
 */
export function liveTail(name, info = () => ({}), { every = 2_000 } = {}) {
  let last = 0;
  const track = progressTracker();
  return (tail) => {
    if (Date.now() - last < every) return;
    last = Date.now();
    try {
      const i = info();
      const tests = track(`${i.sha || ''} ${i.stage || ''} ${i.probe?.sha || i.probe?.kind || ''}`, tail);
      writeJson(file.live(name), { at: new Date().toISOString(), ...i, tests, tail: tail.slice(-6000) });
    } catch {
      // the live tail is a convenience
    }
  };
}

/** A feed line written once per key (~/.crew/runner/noted.json keeps the last 200 keys). */
export function noteOnce(r, key, line) {
  let fresh = false;
  update(crewPath('runner', 'noted.json'), { keys: [] }, (n) => {
    const keys = n?.keys || [];
    if (keys.includes(key)) return n;
    fresh = true;
    return { keys: [...keys, key].slice(-200) };
  });
  if (fresh) {
    feed(line, { repo: r.name, level: 'warn' });
    log(line);
  }
  return fresh;
}

/** When a lane was last gated (ms), for the fairness order: never → 0, first in line. */
const lastGated = (r, lane) => Date.parse(readStatus(repoOf(r.path).gate).lanes[lane]?.lastRun?.at || 0) || 0;

/**
 * Every due lane: [{ r, lane, p, requested }], requests first, then the longest-waiting. A repo whose
 * git fails (a timeout on a busy disk) is left out of this round and reported through `onSkip`.
 */
export function dueLanes({ repos = listRepos(), requests = readJson(file.requests(), {}) || {}, quiet = isQuiet(), onSkip = (r, err) => log(`skip ${r.name} this round: ${String(err.message || err).split('\n')[0]}`) } = {}) {
  const due = [];
  for (const r of repos) {
    if (r.gateOff) continue; // repos.json { gateOff: true }: the runner leaves this repo alone (flaky suite under review)
    if (testsPaused(r.name)) continue; // its tests are switched off
    if (fixingFirst(r.name)) continue; // a fix unit you sent is at work: its lane is tested once it is done
    try {
      const state = readState(r.path);
      // stabilizing: the frozen lane goes first and gets crew's requests; the build lane waits until it
      // is in main, unless S is stuck (env red, stalled timeout) and B carries it: then B is gated too
      const st = stabilizing(state);
      const first = st ? st.lane : state.land;
      const stuck = st ? stuckS(r, st) : null;
      const skip = new Set([first, state.land]);
      const lanes = [first, ...(stuck ? [st.into] : []), ...liveLanes(state).filter((l) => !skip.has(l) && rev(r.path, `refs/heads/${l}`) && !isAncestor(r.path, l, state.land))];
      if (stuck) noteOnce(r, `stuck:${st.lane}:${rev(r.path, `refs/heads/${st.lane}`)}`, `${r.name}: ${st.lane} is stuck (${stuck}), so ${st.into} (it contains ${st.lane}) is tested now; a green ${st.into} releases both`);
      for (const lane of lanes) {
        const requested = lane === first && Boolean(requests[r.name]);
        const p = pending(r.path, lane);
        if (requested && p.count === 0 && !p.redHead) {
          update(file.requests(), {}, (q) => (delete q[r.name], q));
          feed(`${r.name}: test request dropped: ${lane} ${String(p.head).slice(0, 9)} is already tested (${p.lastAt ? 'green' : 'no head'})`, { repo: r.name });
          continue;
        }
        if (isDue(p, { requested, quiet })) due.push({ r, lane, p, requested, at: lastGated(r, lane) });
      }
    } catch (err) {
      onSkip(r, err);
    }
  }
  due.sort((a, b) => Number(b.requested) - Number(a.requested) || a.at - b.at);
  // repos.json { gateLow: true | <n> }: a repo's lanes are gated only while no repo with a lower
  // gateLow (none = 0, true = 1) has a lane due
  const rank = (d) => Number(d.r.gateLow) || 0;
  const top = Math.min(...due.map(rank));
  return due.filter((d) => rank(d) === top);
}

/** The fix units asked for after a test run, sent between two runs. Returns their log lines. */
async function fixesAfterRun(repos = listRepos(), send = sendFixNow) {
  const asked = readJson(file.fixAfter(), {}) || {};
  const out = [];
  for (const r of repos) if (asked[r.name]) out.push(await fixAfterRun(r, { asked, send }));
  return out.filter(Boolean);
}

/** sendFix with the tick's own pieces, so it never starts beside a tick. */
async function sendFixNow(r, opts) {
  const engine = await import('../engine/tick.mjs');
  const x = await sendFix(r, opts, { env: engine.defaultEnv(), engine });
  (await import('../engine/bg.mjs')).poke();
  return x;
}

/** One round: the first due lane whose gate is free gets one gate. Returns the log line or null. */
export async function round({ free = freeGB, sendAfter = sendFixNow, ...opts } = {}) {
  // a fix you asked for while a run was going on: that run is over now, send it on the fresh failures
  const after = await fixesAfterRun(opts.repos, sendAfter);
  if (after.length) return after.join(' · ');
  if (readRunnerConfig().paused) return 'waiting: paused (crew runner resume)';
  const due = dueLanes(opts);
  if (!due.length) return null;
  // a lane someone gates by hand (lanes gate run) holds its repo's gate lock: take the next one, and
  // when all are held, wait a poll instead of asking again at once
  const next = due.find((d) => !lockHeld(join(repoOf(d.r.path).gate, 'gate.lock'), 240));
  if (!next) return `waiting: gate busy (${[...new Set(due.map((d) => d.r.name))].join(', ')})`;
  const { r, lane, p, requested } = next;
  const gb = free(r.path);
  if (gb < MIN_FREE_GB) return `waiting: ${gb.toFixed(0)} GB free (needs ${MIN_FREE_GB})`;
  writeStatusFile({ current: { repo: r.name, lane, sha: p.head, since: new Date().toISOString() } });
  let line;
  try {
    line = await gateLane(r, lane, p, {
      onStage: (s) => writeStatusFile({ current: { ...status.current, waiting: null, ...s, stageSince: new Date().toISOString() } }),
      onTail: liveTail(r.name, () => ({ stage: status.current?.stage || null, sha: status.current?.sha || null, probe: status.current?.probe || null })),
      // a heavy stage waits for a quiet machine; the tick holds launches while `current.heavy` is set
      // (the gate's own stages, the confirm's and the bisect's probes alike)
      beforeStage: async (c) => {
        writeStatusFile({ current: { ...status.current, stage: c.name, heavy: Boolean(c.heavy), waiting: null } });
        await waitQuiet(c, {
          stopIf: () => testsPaused(r.name), // runGate stops the gate right after
          onWait: (l) => {
            writeStatusFile({ current: { ...status.current, waiting: `quiet (load ${l.toFixed(1)}/core)` } });
            log(`${r.name}/${lane}: ${c.name} waits for a quiet machine (load ${l.toFixed(1)}/core, up to ${QUIET_WAIT_MIN} min)`);
          },
        });
        writeStatusFile({ current: { ...status.current, waiting: null } });
      },
      onSpawn: (pgid) => writeStatusFile({ current: { ...status.current, pgid } }),
    });
  } catch (err) {
    if (!(err instanceof GateCancelled)) throw err;
    // the tests were switched off mid-gate: its stage is killed, nothing recorded, the lane as it was
    line = `${r.name}/${lane} ${String(p.head).slice(0, 9)}: gate stopped, tests switched off`;
    feed(`${r.name}: the test run on ${lane} stopped: tests are off`, { repo: r.name });
  } finally {
    if (requested) update(file.requests(), {}, (q) => (delete q[r.name], q));
  }
  writeStatusFile({ current: null, last: { line, at: new Date().toISOString() } });
  return line;
}

/** What a runner that died left behind: its stage group (killed) and its `running` marks (cleared). */
export function cleanUpAfter(prev, { repos = listRepos() } = {}) {
  const out = [];
  if (prev?.pid !== process.pid && prev?.current?.pgid && killOrphan(prev.current.pgid)) out.push(`killed the stage group ${prev.current.pgid} left by runner ${prev.pid} (${prev.current.repo} ${prev.current.stage || ''})`.trim());
  for (const r of repos) {
    try {
      const { gate } = repoOf(r.path);
      for (const [lane, l] of Object.entries(readStatus(gate).lanes || {})) {
        if (!l.running) continue;
        updateLane(gate, lane, (x) => ({ ...x, running: null }));
        out.push(`${r.name}/${lane}: cleared a stale running mark (${String(l.running.sha).slice(0, 9)})`);
      }
    } catch {
      // a repo that moved or is gone: crew doctor reports it
    }
  }
  return out;
}

/** A log that drops a `waiting: …` line equal to the previous one (the runner polls every minute). */
export function quietLog(write = log) {
  let waiting = null;
  return (line) => {
    if (!line) return;
    const w = line.startsWith('waiting') ? line : null;
    if (!w || w !== waiting) write(line);
    waiting = w;
  };
}

/** The loop launchd keeps alive. One runner per machine (~/.crew/runner/lock holds its pid). */
export async function loop() {
  const lockFile = crewPath('runner', 'lock.json');
  const owner = readJson(lockFile, null);
  if (owner && owner.pid !== process.pid && alive(owner.pid, Date.parse(owner.since) || 0)) {
    console.log(`crew runner: already running (pid ${owner.pid})`);
    return;
  }
  writeJson(lockFile, { pid: process.pid, since: new Date().toISOString() });
  for (const line of cleanUpAfter(readJson(runnerFile(), null))) log(line);
  const bye = () => {
    killRunning(); // a stage outliving its runner holds the snapshot and the CPU
    rmSync(lockFile, { force: true });
    setTimeout(() => process.exit(0), 300).unref();
  };
  process.on('SIGTERM', bye);
  process.on('SIGINT', bye);
  const build = buildId();
  writeStatusFile({ build });
  log(`runner up (pid ${process.pid})`);
  const beat = setInterval(() => writeStatusFile({}), 30_000);
  beat.unref();
  let errors = 0;
  const say = quietLog();
  for (;;) {
    writeStatusFile({});
    try {
      const line = await round();
      say(line);
      errors = 0;
      if (line && !line.startsWith('waiting')) continue; // a gate ran: look again at once
    } catch (err) {
      errors++;
      log(`error: ${err.stack || err.message}`);
      if (errors === 3) notify('runner-failed', { error: String(err.message).slice(0, 140) });
    }
    // crew's code changed and nothing is being tested: launchd starts this again on the new code
    if (newCodeReady(build)) {
      log('crew\'s code changed: restarting on it');
      return bye();
    }
    await new Promise((res) => setTimeout(res, POLL_MS));
  }
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  const cmd = process.argv[2] || 'loop';
  if (cmd === 'loop') loop();
  else if (cmd === 'once') round().then((l) => console.log(l || 'nothing due'));
}
