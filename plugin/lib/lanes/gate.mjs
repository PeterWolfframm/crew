// The gate: a full check of one lane commit. The crew runner (cli/runner) calls it in the
// background; `lanes gate run` and a manual release call it on demand. It always runs in the
// dedicated detached snapshot worktree (.claude/worktrees/gate), never in a checkout someone is
// editing, so a gate never blocks on (or is blocked by) anyone's work.
//
// Stages are `checks.gate` from .claude/project.json (older files: `checks.quick` then
// `checks.full`), in order, at full speed (no QoS, nice or duty-cycling: they starved the stages and
// broke timing tests; only the {jobs} budget is left of the cap), under `caffeinate` on macOS, each
// capped by its own `timeoutMin` of awake time (default 20). A blocking stage stops the gate when it
// fails; `blocking: false` stages run and are recorded but never make the gate red.
//
// A failed stage is rerun once (`retries`, default 1): a pass on the rerun is recorded as `flaky`.
// A blocking stage that runs out of time is `timeout` (also when the suite's own global timeout
// fired: Playwright's "Timed out waiting 720s for the test suite to run"), one that failed with the
// machine asleep in between is `slept`, one that failed on timeouts while the machine was overloaded
// (mean load per core over `overloadAt`, default 1.5) is `overloaded`: each makes the gate
// inconclusive (ok: false, inconclusive: <stage>), never red. A blocking `heavy` stage (default:
// browser suites, by name or cmd) waits for a quiet machine first (`beforeStage`, the runner's
// waitQuiet); an advisory one (`blocking: false`) never waits, it cannot hold up a release. Each
// failed stage records the failing tests by name (failures.mjs). `confirmRed` reruns a red's stage
// at an older commit where it passed and compares the names: only failures that are already there
// are the environment's (`cause: env`); any new one makes it a code red.
//
// A stage that passed before on the same inputs is not run again (stage-cache.mjs): its key is the
// stage's cmd (with {base}, not {jobs}) and its input tree, the commit's tree or, with `inputs:
// [pathspec]`, the files those select. It is recorded as `cached` with the sha it came from and
// counts as a pass. Only clean passes are stored (never a fail, timeout, sleep or flaky pass), so an
// inconclusive gate retried on the same commit resumes at the stage that did not finish, and a
// bisect skips the stages its commits share. `cache: false` turns it off for a stage. confirmRed's
// rerun at the reference never reads it (it asks whether the stage still passes there today).
//
// A stage that prints a `CREW-STAGE {json}` last line (stage-report.mjs) is judged by it as well as
// by its exit code (red if either says red); its failures are recorded by name, in-flight tests of a
// timeout included. Each stage's state is kept per lane, and a stage that turns red or times out is
// announced once (`stage-red`), advisory stages included; new stale / never-green suites once too.
//
// A stage with `split` runs as parts, `<name>/<part>` (split.mjs), each a stage of its own here. A red
// part does not stop the parts beside it, so one gate names everything that is broken in the suite.
//
// Records: <common>/gate/status.json  { lanes: { <lane>: { lastRun, lastGreen, lastRed, firstBad,
//                                       inconclusive, running, stages } } }
//          <common>/gate/runs/<sha>.json  the full stage detail for that commit
//          <common>/gate/stage-pass.json  the pass cache { entries: { <key>: { stage, sha, at } } }

import { execFileSync, spawn } from 'node:child_process';
import { availableParallelism, loadavg } from 'node:os';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { applies, expand, project } from './project.mjs';
import { failureLine, notify } from '../notify.mjs';
import { jobsFor } from '../governor.mjs';
import { failedTests, minus } from './failures.mjs';
import { cachedStage, lookup, stageKey, storePass } from './stage-cache.mjs';
import { partOf, pick, splitStage } from './split.mjs';
import { judge, markScanner, MARK, nextStages, parseCrewStage } from './stage-report.mjs';
import { isAncestor, lock, lockOwner, readJson, readState, repo, rev, runGit, snapshot, writeJson } from './core.mjs';

export const DEFAULT_CAP = 1;
const STAGE_TIMEOUT_MIN = 20;
const TAIL = 20_000;

/** Process groups of the stages running now: a runner that is told to stop takes them with it. */
const running = new Set();
const killGroup = (pgid) => {
  for (const sig of ['SIGCONT', 'SIGTERM']) {
    try {
      process.kill(-pgid, sig);
    } catch {
      // gone
    }
  }
  setTimeout(() => {
    try {
      process.kill(-pgid, 'SIGKILL');
    } catch {
      // gone
    }
  }, 5_000).unref();
};
/**
 * Thrown out of runGate when its `stopIf` says so (the project's tests were switched off): the
 * running stage is killed and nothing is recorded, so the lane neither turns red nor green.
 */
export class GateCancelled extends Error {
  constructor() {
    super('gate stopped: tests switched off');
    this.cancelled = true;
  }
}

/** Ends every stage this process started (SIGTERM, then SIGKILL after 5 s). */
export function killRunning() {
  for (const pgid of running) killGroup(pgid);
}
/**
 * Ends a stage group left behind by an earlier runner (it holds the gate snapshot and the CPU).
 * Only when it still looks like that stage, since a pid can be reused after a reboot: the leader
 * is orphaned (its parent, the runner, is gone) and, on macOS, the group holds the stage's
 * `caffeinate -i -s` (caffeinate forks: the stage keeps the pid, caffeinate runs beside it).
 */
export function killOrphan(pgid, { wrapped = process.platform === 'darwin' } = {}) {
  if (!pgid) return false;
  let ps = '';
  try {
    ps = execFileSync('ps', ['-axo', 'pid=,ppid=,pgid=,command='], { encoding: 'utf8', timeout: 10_000 });
  } catch {
    return false;
  }
  const group = ps
    .split('\n')
    .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/))
    .filter((m) => m && Number(m[3]) === pgid)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[4] }));
  const leader = group.find((x) => x.pid === pgid);
  if (!leader || leader.ppid !== 1) return false;
  if (wrapped && !group.some((x) => /^(\S*\/)?caffeinate -i -s\b/.test(x.command))) return false;
  killGroup(pgid);
  return true;
}

/** Stage results that are no answer: the gate is inconclusive, a probe is unsure, a confirm is `unknown`. */
export const UNFINISHED = Object.freeze(['timeout', 'slept', 'overloaded']);
export const unfinished = (s) => UNFINISHED.includes(s?.status);
/** How an unfinished stage reads in a log line. */
export const unfinishedWhy = (status) => (status === 'slept' ? 'interrupted by sleep' : status === 'overloaded' ? 'failed on timeouts, machine overloaded' : 'timed out');

/** The machine's load per core now (1-min average). */
export const loadPerCore = () => loadavg()[0] / availableParallelism();
/** Mean load per core above this during a stage that failed on timeouts: `overloaded`, not red. */
export const OVERLOAD_AT = 1.5;
// a suite's own whole-run timeout: the same verdict as ours (Playwright globalTimeout, Jest/Vitest --bail on time)
const SUITE_TIMEOUT = /Timed out waiting \d+s for the (?:entire )?test (?:suite|run) to (?:run|finish)/i;
// per-test timeouts: under overload these say nothing about the code
const TEST_TIMEOUT = /\b(?:Test timeout of \d+ms exceeded|Timeout of \d+ms exceeded|timed out after \d+|Test timed out in \d+|Timeout >\d|exceeded timeout of \d+)/i;

/**
 * The status of a finished stage that did not pass: `timeout` when the suite's own global timeout
 * fired, `overloaded` when it failed on timeouts with the machine over `overloadAt`, else `fail`.
 * Pure, so a test can feed it a tail and a load.
 */
export function failStatus(tail, meanLoad, overloadAt = OVERLOAD_AT) {
  if (SUITE_TIMEOUT.test(tail)) return 'timeout';
  if (meanLoad > overloadAt && TEST_TIMEOUT.test(tail)) return 'overloaded';
  return 'fail';
}

/** A browser suite: it times out first under load, so it waits for a quiet machine (`heavy: false` opts out). */
export const isHeavy = (c) => (typeof c.heavy === 'boolean' ? c.heavy : /\b(e2e|playwright|browser|smoke|live|cypress)\b/i.test(`${c.name} ${(c.cmd || []).join(' ')}`));

/**
 * A stage's clock runs slower on a crowded machine: a second at load L per core (over
 * `FAIR_LOAD`) counts as FAIR_LOAD/L seconds, so units running beside a gate stretch its limit
 * instead of turning it into a timeout. `STRETCH_MAX` × timeoutMin of awake time is the hard
 * ceiling (a hang still ends). The stage gets CREW_GATE=1 and CREW_STAGE_MAX_MIN, so a suite's
 * own whole-run timeout (Playwright globalTimeout) can stand down or follow the ceiling.
 */
export const FAIR_LOAD = 1.0;
export const STRETCH_MAX = 3;
/** Seconds of stage clock one awake second at `load` per core is worth. Pure. */
export const clockRate = (load, fair = FAIR_LOAD) => (Number.isFinite(load) && load > fair ? fair / load : 1);

/** A gap this long between two 1 s watch ticks means the machine slept. */
const SLEEP_GAP_MS = 5_000;
/** A failure with more sleep than this inside it is not a result (timers, timing tests). */
export const SLEPT_MS = 30_000;

/**
 * Runs one stage at full speed in its own process group. Resolves
 * { status: pass|fail|timeout|slept, ms, sleptMs, tail, failures, report } (report: its parsed
 * `CREW-STAGE` line, or null; the line itself is left out of the tail).
 *
 * On macOS it runs under `caffeinate -i -s`, so the machine does not idle-sleep while a gate runs.
 * The timeout counts awake time only. If the machine slept anyway (lid closed, a power event) and
 * the stage then failed, the status is `slept`: inconclusive, never red.
 * No throttling: background QoS, nice and SIGSTOP duty-cycling starved the stages under load and
 * broke every wall-clock test. The job budget ({jobs}, CREW_JOBS) is all that is left of the cap.
 * @param {object} o  { cwd, cmd: [bin,...], timeoutMin, cap, getCap, env, onTail, onSpawn(pgid) }
 */
export function runStage({ cwd, cmd, timeoutMin = STAGE_TIMEOUT_MIN, cap = DEFAULT_CAP, getCap = null, env = {}, onTail = null, onSpawn = null, load = loadPerCore, overloadAt = OVERLOAD_AT, stopIf = null }) {
  return new Promise((done) => {
    const started = Date.now();
    const jobs = String(jobsFor(getCap ? getCap() : cap));
    const wrap = process.platform === 'darwin' ? ['caffeinate', '-i', '-s'] : [];
    const argv = [...wrap, ...cmd];
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd,
        detached: true, // its own process group: a timeout or a stopping runner reaches every child
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', CREW_JOBS: jobs, CARGO_BUILD_JOBS: jobs, CREW_GATE: '1', CREW_STAGE_MAX_MIN: String(timeoutMin * STRETCH_MAX), ...env },
      });
    } catch (err) {
      done({ status: 'fail', ms: 0, sleptMs: 0, tail: String(err), failures: [], report: null });
      return;
    }
    const pgid = child.pid;
    if (pgid) {
      running.add(pgid);
      onSpawn?.(pgid);
    }
    let tail = '';
    const take = (chunk) => {
      tail = (tail + chunk.toString()).slice(-TAIL);
      onTail?.(tail);
    };
    // the stage's own CREW-STAGE line (stage-report.mjs) is read as it streams: it can be longer than the tail
    const marks = markScanner();
    child.stdout?.on('data', (chunk) => {
      marks.take(chunk);
      take(chunk);
    });
    child.stderr?.on('data', take);
    let timedOut = false;
    let cancelled = false; // stopIf said stop: killed, status `cancelled`, never a result
    let stopCheckedAt = 0;
    let finished = false;
    let killedAt = 0;
    let slept = 0;
    let lastTick = Date.now();
    let loadSum = 0;
    let loadN = 0;
    const limit = timeoutMin * 60_000;
    const ceiling = limit * STRETCH_MAX;
    let clock = 0; // stage time, slowed by load (clockRate)
    const finish = (code) => {
      if (finished) return;
      finished = true;
      clearInterval(watch);
      running.delete(pgid);
      child.stdout?.destroy();
      child.stderr?.destroy();
      const meanLoad = loadN ? loadSum / loadN : 0;
      if (cancelled) return done({ status: 'cancelled', ms: Date.now() - started, sleptMs: slept, tail: `$ ${cmd.join(' ')}\n${tail.slice(-2000)}`, failures: [], report: null });
      const status = timedOut ? 'timeout' : code === 0 ? 'pass' : slept > SLEPT_MS ? 'slept' : failStatus(tail, meanLoad, overloadAt);
      const mark = marks.line();
      // a report longer than the tail leaves its cut end as the tail's first line
      const lines = tail.trim().split('\n').filter((l, i) => !l.startsWith(MARK) && !(i === 0 && mark && mark.length > l.length && mark.endsWith(l.trimEnd()) && l));
      done({ status, ms: Date.now() - started, sleptMs: slept, load: Math.round(meanLoad * 100) / 100, tail: `$ ${cmd.join(' ')}\n${lines.slice(-200).join('\n')}`, failures: code === 0 ? [] : failedTests(lines.join('\n')), report: parseCrewStage(mark) });
    };
    const watch = setInterval(() => {
      const now = Date.now();
      const gap = now - lastTick;
      if (gap > SLEEP_GAP_MS) slept += gap - 1000;
      lastTick = now;
      let l = NaN;
      try {
        l = load();
      } catch {
        // no load reading: the clock runs at full speed, never overloaded
      }
      clock += Math.min(gap, SLEEP_GAP_MS) * clockRate(l);
      // the first seconds carry the load from before the stage; the mean is what the stage ran under
      if (now - started > 5_000 && Number.isFinite(l)) {
        loadSum += l;
        loadN++;
      }
      if (!cancelled && stopIf && now - stopCheckedAt >= 5_000) {
        stopCheckedAt = now;
        try {
          cancelled = Boolean(stopIf());
        } catch {
          // a stop check that fails never stops a gate
        }
      }
      if (!cancelled && clock < limit && now - started - slept < ceiling) return;
      if (!cancelled) timedOut = true;
      killedAt ||= now;
      // a process that left the group (setsid, a daemonised server) can hold the pipes open forever:
      // 'close' never comes, so resolve on our own once the group has had its SIGKILL
      if (now - killedAt > 30_000) return finish(null);
      killGroup(pgid);
    }, 1000);
    child.on('error', (err) => take(String(err)));
    child.on('close', finish);
  });
}

/** One check, rerun up to `retries` times (default 1) on a failure, a sleep or an overload, never on a timeout.
 * Each attempt is judged by its exit code and its `CREW-STAGE` report (stage-report.mjs `judge`). */
export async function runCheck(cwd, c, { cap = DEFAULT_CAP, getCap = null, tokens = {}, env = {}, onTail = null, onSpawn = null, load = loadPerCore, overloadAt = OVERLOAD_AT, stopIf = null } = {}) {
  const jobs = jobsFor(getCap ? getCap() : cap);
  let main = cwd;
  try {
    main = repo(cwd).main;
  } catch {
    // not inside a repo (a bare stage in a temp dir): {main} is the cwd
  }
  const cmd = expand(c.cmd, { jobs, main, ...tokens });
  const go = async () => {
    const a = await runStage({ cwd, cmd, timeoutMin: c.timeoutMin || STAGE_TIMEOUT_MIN, cap, getCap, env, onTail, onSpawn, load, overloadAt, stopIf });
    return a.status === 'cancelled' ? a : judge(a);
  };
  const first = await go();
  let stage = { name: c.name, blocking: c.blocking !== false, ok: first.status === 'pass', ...first };
  for (let i = 0; i < (c.retries ?? 1) && ['fail', 'slept', 'overloaded'].includes(stage.status); i++) {
    const again = await go();
    stage = again.status === 'pass' ? { ...stage, ...again, ok: true, flaky: true, firstTail: stage.tail, firstFailures: stage.failures } : { ...stage, ...again, ok: false };
  }
  return stage;
}

/** The parts of one stage a probe ran, as one result: its verdict, every failing test, the first failing part's tail. */
function together(name, stages) {
  const worst = stages.find((s) => s.status === 'fail') || stages.find((s) => !s.ok) || stages[0];
  return { ...worst, name, failures: [...new Set(stages.flatMap((s) => s.failures || []))].sort(), ms: stages.reduce((n, s) => n + (s.ms || 0), 0) };
}

/** Parts of one suite that may end without an answer before the rest are left out: a hang everywhere is one hang. */
const MAX_UNFINISHED_PARTS = 2;

export const readStatus = (gateDir) => readJson(join(gateDir, 'status.json'), { lanes: {} }) || { lanes: {} };
export const writeStatus = (gateDir, status) => writeJson(join(gateDir, 'status.json'), status);
/** Read-modify-write of one lane's entry in status.json. */
export function updateLane(gateDir, lane, fn) {
  const status = readStatus(gateDir);
  status.lanes ||= {};
  status.lanes[lane] = fn(status.lanes[lane] || {}) || status.lanes[lane];
  writeStatus(gateDir, status);
  return status.lanes[lane];
}

/** The gate record of exactly this commit, or null if the gate has never run on it. */
export function gateRecord(cwd, sha) {
  return readJson(join(repo(cwd).gate, 'runs', `${sha}.json`), null);
}
/** A record good enough to release: complete, and every blocking stage passed. */
export const qualifies = (r) => Boolean(r?.ok) && !r.probe && !r.inconclusive;

/**
 * @param {object} o
 * @param {string} o.cwd
 * @param {string} [o.sha]    the commit to gate (default: the lane's current head)
 * @param {string} [o.lane]   default: the active land lane
 * @param {string} [o.only]   run just this one stage and record nothing: a probe (confirm, bisect)
 * @param {number} [o.cap]    CPU share for the governor (default 0.25); `getCap` rereads it live
 * @param {(p: {stage: string, idx: number, of: number}) => void} [o.onStage]
 * @param {(msg: string) => void} [o.log]
 * @param {(tail: string) => void} [o.onTail]  the running stage's output so far (its last 20 kB)
 * @param {boolean} [o.cache]  false: run every stage even when it passed on the same inputs before
 * @param {(c: object) => Promise<void>} [o.beforeStage]  awaited before each stage that runs (the
 *   runner waits for a quiet machine before a heavy one)
 * @param {number} [o.overloadAt]  mean load per core that makes a timeout-failure `overloaded`
 * @param {object} [o.env]  extra environment for every stage (the runner asks pytest for per-test lines)
 * onStage also gets `names` (every stage of this gate) and `done` ({ name, status, ms } of the stages
 * finished so far, cached ones included), so a screen can draw the whole gate.
 */
export async function runGate({ cwd, sha = null, lane = null, only = null, cap = DEFAULT_CAP, getCap = null, onStage = () => {}, log = () => {}, onTail = null, onSpawn = null, cache = true, beforeStage = null, overloadAt = OVERLOAD_AT, env = {}, stopIf = null }) {
  const { gate: gateDir } = repo(cwd);
  const targetLane = lane || readState(cwd).land;
  const targetSha = sha || rev(cwd, `refs/heads/${targetLane}`);
  if (!targetSha) return { ok: false, error: `no commit to gate (lane ${targetLane})` };

  mkdirSync(gateDir, { recursive: true });
  const release = lock(join(gateDir, 'gate.lock'), `gate ${targetLane} ${targetSha.slice(0, 9)}`, 240);
  if (!release) return { busy: lockOwner(join(gateDir, 'gate.lock')) };
  try {
    log(`gate: snapshotting ${targetLane} @ ${targetSha.slice(0, 9)}`);
    const { path } = snapshot(cwd, targetSha, 'gate');

    const { checks } = project(path); // the snapshot's own config: the lane may have changed it
    const base = readStatus(gateDir).lanes[targetLane]?.lastGreen?.sha || targetSha;
    const tokens = { base };
    // a part is as heavy as its suite: the file names in its command say nothing about that
    const every = checks.gate.filter((c) => applies(path, c, tokens)).flatMap((c) => splitStage(path, c).map((p) => (p.of ? { ...p, heavy: isHeavy(c) } : p)));
    const picked = only ? pick(every, only) : { stages: every };
    const all = picked.stages;
    if (picked.gone) return { sha: targetSha, lane: targetLane, probe: true, ok: true, stages: [] }; // none of the part's tests exist there
    if (only && !all.length) return { sha: targetSha, lane: targetLane, probe: true, ok: false, error: `no stage ${only} at ${targetSha.slice(0, 9)}` };
    const stages = [];
    let red = null; // the split stage that is red: its other parts still run, the stages after it do not
    try {
      for (const [idx, c] of all.entries()) {
        if (red && c.of !== red) break;
        const key = stageKey(cwd, targetSha, c, tokens);
        const hit = cache ? lookup(gateDir, key, { maxAgeH: c.maxAgeH }) : null;
        if (hit) {
          stages.push(cachedStage(c, hit));
          log(`gate: ${c.name} cached (passed at ${String(hit.sha).slice(0, 9)})`);
          continue;
        }
        const reused = stages.filter((s) => s.status === 'cached').map((s) => s.name);
        // only a stage that decides the gate waits for quiet (and holds launches): an advisory one
        // cannot make it red, so a wait there only delays the release
        const heavy = isHeavy(c) && c.blocking !== false;
        if (beforeStage) await beforeStage({ ...c, heavy, idx, of: all.length });
        if (stopIf?.()) throw new GateCancelled();
        const done = stages.map((s) => ({ name: s.name, status: s.status, ...(s.ms != null ? { ms: s.ms } : {}) }));
        onStage({ stage: c.name, idx, of: all.length, names: all.map((x) => x.name), done, ...(heavy ? { heavy: true } : {}), ...(reused.length ? { cached: reused } : {}) });
        log(`gate: ${c.name} (${idx + 1}/${all.length})`);
        const s = await runCheck(path, c, { cap, getCap, tokens, env, onTail, onSpawn, overloadAt, stopIf });
        if (s.status === 'cancelled') throw new GateCancelled();
        stages.push(c.of ? { ...s, of: c.of } : s);
        if (s.status === 'pass' && !s.flaky && !s.waived) storePass(gateDir, key, { stage: c.name, sha: targetSha }); // at once: a gate cut off later keeps it. A waiver expires, so a waived pass is not kept
        // An advisory stage that runs out of time is recorded (advisory) and the gate goes on: only a
        // blocking stage's timeout, sleep or failure stops it. (A browser stage at its 45-min cap
        // under load used to stop every later stage and leave a repo with no releasable gate.)
        if (s.blocking && (unfinished(s) || !s.ok)) {
          if (!c.of || stages.filter((x) => x.of === c.of && unfinished(x)).length >= MAX_UNFINISHED_PARTS) break;
          red = c.of;
        }
      }
    } finally {
      // stages may rebuild tracked generated files; the snapshot must stay pristine, or the next
      // snapshot() refuses it and every later gate fails
      runGit(path, 'checkout', '--quiet', '--', '.'); // bounded by GIT_TIMEOUT_MS
    }

    // inconclusive only when a stage that decides the gate could not finish; an advisory stage's
    // timeout never blocks a release (it is listed in `advisory` like any advisory failure)
    // (a part that failed is an answer, whatever the parts beside it did)
    const bads = stages.filter((s) => s.blocking && s.status === 'fail');
    const bad = bads[0];
    const late = bad ? null : stages.find((s) => s.blocking && unfinished(s));
    const ok = !late && !bad;
    const flaky = stages.filter((s) => s.flaky).map((s) => s.name);
    const cached = stages.filter((s) => s.status === 'cached').map((s) => s.name);
    const advisory = stages.filter((s) => !s.blocking && !s.ok).map((s) => s.name);
    if (only) return { sha: targetSha, lane: targetLane, probe: true, ok, stages: stages.length > 1 ? [...stages, together(only, stages)] : stages };

    const record = {
      sha: targetSha,
      lane: targetLane,
      at: new Date().toISOString(),
      ok,
      stages,
      ...(late ? { inconclusive: late.name } : {}),
      ...(flaky.length ? { flaky } : {}),
      ...(cached.length ? { cached } : {}),
      ...(advisory.length ? { advisory } : {}),
    };
    writeJson(join(gateDir, 'runs', `${targetSha}.json`), record);
    // a stage or part that is no longer in the gate keeps no state
    const known = Object.fromEntries(Object.entries(readStatus(gateDir).lanes[targetLane]?.stages || {}).filter(([name]) => every.some((c) => c.name === name)));
    const per = nextStages(known, stages, { sha: targetSha, at: record.at });
    updateLane(gateDir, targetLane, (l) => ({
      ...l,
      lastRun: { sha: targetSha, at: record.at, ok, ...(late ? { inconclusive: late.name } : {}), ...(flaky.length ? { flaky } : {}), ...(cached.length ? { cached } : {}), ...(advisory.length ? { advisory } : {}) },
      stages: per.stages,
      ...(ok ? { lastGreen: { sha: targetSha, at: record.at }, lastRed: null, firstBad: null, inconclusive: null } : {}),
      ...(bad ? { lastRed: { sha: targetSha, at: record.at, stage: bad.name, ...(bad.failures?.length ? { failures: bad.failures.slice(0, 50) } : {}) }, inconclusive: null } : {}),
    }));

    log(`gate: ${ok ? `green${flaky.length ? ` (flaky: ${flaky.join(', ')})` : ''}${cached.length ? ` (cached: ${cached.join(', ')})` : ''}` : late ? `inconclusive (${late.name} ${unfinishedWhy(late.status)})` : `RED (${bads.map((s) => s.name).join(', ')})`} @ ${targetSha.slice(0, 9)}`);
    if (bad) notify('gate-red', { lane: targetLane, sha: targetSha, stage: bad.name, line: bad.line || failureLine(bad.tail), flaky }, { cwd });
    for (const e of per.events) notify(e.event, { lane: targetLane, sha: targetSha, ...e }, { cwd });
    return { ...record, events: per.events };
  } finally {
    release();
  }
}

/** The newest recorded commit other than `sha` where stage `name` passed, preferring ancestors of `sha`. */
export function referenceFor(cwd, sha, name) {
  const dir = join(repo(cwd).gate, 'runs');
  if (!existsSync(dir)) return null;
  const passed = readdirSync(dir)
    .filter((f) => f.endsWith('.json') && f !== `${sha}.json`)
    .map((f) => readJson(join(dir, f), null))
    .filter((r) => r?.sha && r.stages?.some((s) => (s.name === name || partOf(name, s.name)) && s.ok)) // a part passed where its suite did, before it was split
    .sort((a, b) => String(b.at).localeCompare(String(a.at)));
  return passed.find((r) => isAncestor(cwd, r.sha, sha)) || passed[0] || null;
}

/**
 * Is the lane's red the environment's? Reruns the red stage at the newest commit where it passed,
 * then compares the failing tests:
 *   passes there                    → `code` (every failure is new)
 *   fails there, some failures new  → `code`, `newFailures` = the ones that pass there (the rest
 *                                     are `knownFailures`: the environment's or older breakage)
 *   fails there with the same tests → `env` (no land broke it: no bisect, no fix unit)
 *   fails there, no test names      → `env` (stage-level only: as good as it gets)
 *   times out, sleeps or overloads → `unknown` (no answer: treated as code)
 *   no such commit                  → `unknown`
 * The verdict goes onto the red's record and `lastRed`.
 */
export async function confirmRed({ cwd, lane = null, cap = DEFAULT_CAP, log = () => {}, onSpawn = null, onTail = null, onStage = () => {}, beforeStage = null, overloadAt = OVERLOAD_AT, env = {}, stopIf = null }) {
  const { gate: gateDir } = repo(cwd);
  const targetLane = lane || readState(cwd).land;
  const red = readStatus(gateDir).lanes[targetLane]?.lastRed;
  if (!red?.stage) return { result: 'no-red', lane: targetLane };
  const ref = referenceFor(cwd, red.sha, red.stage);
  const record = readJson(join(gateDir, 'runs', `${red.sha}.json`), null);
  const headStage = record?.stages?.find((s) => s.name === red.stage);
  const headFails = headStage?.failures || failedTests(headStage?.tail || '');
  let cause = 'unknown';
  let probe = null;
  let newFailures = headFails;
  let knownFailures = [];
  if (ref) {
    log(`confirm: rerunning ${red.stage} at ${ref.sha.slice(0, 9)} (passed ${ref.at})`);
    // never from the cache: the reference passed this stage by construction, the question is whether it still does
    probe = await runGate({ cwd, sha: ref.sha, lane: targetLane, only: red.stage, cap, log, onSpawn, onTail, onStage, cache: false, beforeStage, overloadAt, env, stopIf });
    if (probe.busy) return { result: 'busy', busy: probe.busy };
    const ps = probe.stages?.at(-1);
    if (probe.ok) cause = 'code';
    else if (!ps || unfinished(ps)) cause = 'unknown';
    else {
      const refFails = ps.failures || [];
      if (headFails.length && refFails.length) {
        newFailures = minus(headFails, refFails);
        knownFailures = minus(headFails, newFailures);
        cause = newFailures.length ? 'code' : 'env';
      } else cause = 'env';
    }
  }
  if (cause === 'env') newFailures = [];
  const verdict = { cause, reference: ref?.sha || null, ...(newFailures.length ? { newFailures: newFailures.slice(0, 50) } : {}), ...(knownFailures.length ? { knownFailures: knownFailures.slice(0, 50) } : {}) };
  updateLane(gateDir, targetLane, (l) => (l.lastRed?.sha === red.sha ? { ...l, lastRed: { ...l.lastRed, ...verdict } } : l));
  if (record) writeJson(join(gateDir, 'runs', `${red.sha}.json`), { ...record, ...verdict });
  const tail = probe && !probe.ok ? (probe.stages?.at(-1)?.tail || probe.error || '').split('\n').slice(-8).join('\n') : undefined;
  return { result: cause, lane: targetLane, red: red.sha, stage: red.stage, reference: ref?.sha || null, newFailures, knownFailures, ...(tail ? { tail } : {}) };
}

/**
 * First bad commit in `commits` (oldest first; the one before them is known good, the last one known
 * bad). `isBad(sha)` tests one commit; log2(n) tests at most.
 */
export async function bisect(commits, isBad) {
  let lo = -1;
  let hi = commits.length - 1;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (await isBad(commits[mid])) hi = mid;
    else lo = mid;
  }
  return commits[hi];
}

/** The branch a land commit brought in (from "Merge branch 'x' into dev"), or the commit subject. */
export function landName(cwd, sha) {
  const subject = runGit(cwd, 'log', '-1', '--format=%s', sha).out || sha;
  return subject.match(/^Merge branch '([^']+)'/)?.[1] || subject;
}
