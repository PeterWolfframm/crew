// Gate resilience: a red the machine caused (a suite's global timeout, timeouts under overload) is
// inconclusive, not red; a red head is tested again when asked or, for an env red, by itself on a
// quiet machine; heavy stages wait for quiet; a stuck stabilize S no longer holds B; the runner
// pauses; the tick says why a unit waits for the next run. Throwaway repos and CREW_HOME only.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

const home = mkdtempSync(join(tmpdir(), 'crew-resilience-'));
process.env.CREW_HOME = join(home, 'home');
process.env.LANES_NO_NOTIFY = '1';
mkdirSync(process.env.CREW_HOME, { recursive: true });

const { failStatus, isHeavy, readStatus, runGate, updateLane } = await import('../plugin/lib/lanes/gate.mjs');
const { dueLanes, gateLane, isDue, round, stuckS, waitQuiet, ENV_RETESTS } = await import('../cli/runner/runner.mjs');
const { setRunnerConfig, readRunnerConfig } = await import('../plugin/lib/runner-status.mjs');
const { startStabilize, stabilizing } = await import('../plugin/lib/lanes/stabilize.mjs');
const { readState } = await import('../plugin/lib/lanes/core.mjs');
const { readFeed } = await import('../cli/engine/state.mjs');
const { noteLate } = await import('../cli/engine/tick.mjs');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
let tmp;
beforeEach(() => {
  tmp = mkdtempSync(join(home, 't-'));
  setRunnerConfig({ paused: false });
});

function initRepo(dir, projectJson) {
  mkdirSync(join(dir, '.claude'), { recursive: true });
  git(dir, 'init', '--quiet', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  writeFileSync(join(dir, '.gitignore'), '.claude/worktrees/\n');
  writeFileSync(join(dir, '.claude', 'project.json'), JSON.stringify(projectJson));
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', 'root');
  git(dir, 'branch', 'dev');
  return dir;
}
function land(dir, file, text, name, into = 'dev') {
  git(dir, 'checkout', '--quiet', '-b', name, into);
  writeFileSync(join(dir, file), text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', name);
  git(dir, 'checkout', '--quiet', into);
  git(dir, 'merge', '--quiet', '--no-ff', '-m', `Merge branch '${name}' into ${into}`, name);
  git(dir, 'checkout', '--quiet', 'main');
  return git(dir, 'rev-parse', into);
}
const sh = (script) => ['sh', '-c', script];
const gateDir = (dir) => join(dir, '.git', 'gate');
/** Marks the lane head as gated red with cause `cause` (a real record, so gateLane can rerun it). */
async function redHead(dir, lane, cause) {
  const rec = await runGate({ cwd: dir, lane });
  assert.equal(rec.ok, false);
  updateLane(gateDir(dir), lane, (l) => ({ ...l, lastRed: { ...l.lastRed, cause }, lastRun: { ...l.lastRun, at: '2020-01-01T00:00:00Z' } }));
  return rec.sha;
}

describe('a red the machine caused is inconclusive', () => {
  it('reads the suite’s own global timeout as a timeout, per-test timeouts under overload as overloaded', () => {
    const pw = '  8 flaky\n  161 did not run\nTimed out waiting 720s for the test suite to run\n';
    assert.equal(failStatus(pw, 0.2), 'timeout');
    const t = 'Error: page.waitForURL: Test timeout of 60000ms exceeded.\n  1 failed';
    assert.equal(failStatus(t, 1.9), 'overloaded');
    assert.equal(failStatus(t, 0.4), 'fail', 'a timeout on a quiet machine is the code’s');
    assert.equal(failStatus('AssertionError: expected 200, got 401', 3), 'fail', 'an assertion is never the load');
  });

  it('a gate whose stage hits the suite timeout is inconclusive and not red', async () => {
    const dir = initRepo(join(tmp, 'pw'), { land: 'dev', checks: { gate: [{ name: 'e2e', cmd: sh('echo "Timed out waiting 720s for the test suite to run"; exit 1'), retries: 0 }] } });
    const rec = await runGate({ cwd: dir, lane: 'dev' });
    assert.equal(rec.ok, false);
    assert.equal(rec.inconclusive, 'e2e');
    const l = readStatus(gateDir(dir)).lanes.dev;
    assert.equal(l.lastRed ?? null, null, 'no red recorded');
  });

  it('a stage that fails on test timeouts above overloadAt is overloaded: inconclusive, retried', async () => {
    const dir = initRepo(join(tmp, 'load'), { land: 'dev', checks: { gate: [{ name: 'e2e', cmd: sh('echo "Test timeout of 60000ms exceeded."; exit 1'), retries: 1 }] } });
    const rec = await runGate({ cwd: dir, lane: 'dev', overloadAt: -1 });
    assert.equal(rec.inconclusive, 'e2e');
    assert.equal(rec.stages[0].status, 'overloaded');
  });

  it('browser suites are heavy by name or cmd; heavy: false opts out', () => {
    assert.equal(isHeavy({ name: 'e2e', cmd: ['npm', 'test'] }), true);
    assert.equal(isHeavy({ name: 'web', cmd: ['npx', 'playwright', 'test'] }), true);
    assert.equal(isHeavy({ name: 'test', cmd: ['pytest'] }), false);
    assert.equal(isHeavy({ name: 'e2e', cmd: [], heavy: false }), false);
  });
});

describe('a red head is tested again', () => {
  it('isDue: a red head on request; an env red by itself, on a quiet machine, ENV_RETESTS times', () => {
    const old = '2020-01-01T00:00:00Z';
    assert.equal(isDue({ head: 'h', count: 0, redHead: true, lastAt: old }), false, 'a code red waits for a fix');
    assert.equal(isDue({ head: 'h', count: 0, redHead: true, lastAt: old }, { requested: true }), true, 'crew test reruns it');
    assert.equal(isDue({ head: 'h', count: 0, redHead: true, envRed: true, retests: 0, lastAt: old }), true);
    assert.equal(isDue({ head: 'h', count: 0, redHead: true, envRed: true, retests: 0, lastAt: old }, { quiet: false }), false, 'not into the same crowd');
    assert.equal(isDue({ head: 'h', count: 0, redHead: true, envRed: true, retests: ENV_RETESTS, lastAt: old }), false, 'capped');
    assert.equal(isDue({ head: 'h', count: 0, redHead: true, envRed: true, retests: 0, lastAt: new Date().toISOString() }), false, 'not right after its run');
    const inc = { sha: 'h', count: 1, at: old };
    assert.equal(isDue({ head: 'h', count: 1, idleMin: 99, inconclusive: inc }, { quiet: false }), false, 'a timeout retry waits for quiet');
  });

  it('crew test on a red head reruns it (the request is no longer dropped), and passes come from the cache', async () => {
    const flag = join(tmp, 'flaky-env');
    const dir = initRepo(join(tmp, 'rerun'), {
      land: 'dev',
      checks: { gate: [{ name: 'test', cmd: sh('exit 0') }, { name: 'e2e', cmd: sh(`test ! -f ${flag}`), retries: 0 }] },
    });
    land(dir, 'a.txt', 'a\n', 'worktree-a');
    writeFileSync(flag, '');
    const sha = await redHead(dir, 'dev', 'env');
    const r = { name: 'rerun', path: dir };
    const due = dueLanes({ repos: [r], requests: { rerun: { at: new Date().toISOString() } }, quiet: false });
    assert.equal(due.length, 1, 'requested red head is due even on a busy machine');
    assert.equal(due[0].p.redHead, true);
    execFileSync('rm', [flag]); // the machine is fine again
    const line = await gateLane(r, 'dev', due[0].p);
    assert.match(line, /\(retest\): green \(cached: test\)/);
    const l = readStatus(gateDir(dir)).lanes.dev;
    assert.equal(l.lastGreen.sha, sha);
    assert.equal(l.retest.count, 1);
  });

  it('an env red comes back by itself only while the machine is quiet', async () => {
    const dir = initRepo(join(tmp, 'envred'), { land: 'dev', checks: { gate: [{ name: 'e2e', cmd: sh('exit 1'), retries: 0 }] } });
    land(dir, 'a.txt', 'a\n', 'worktree-a');
    await redHead(dir, 'dev', 'env');
    const r = { name: 'envred', path: dir };
    assert.equal(dueLanes({ repos: [r], requests: {}, quiet: false }).length, 0);
    assert.equal(dueLanes({ repos: [r], requests: {}, quiet: true }).length, 1);
    updateLane(gateDir(dir), 'dev', (l) => ({ ...l, lastRed: { ...l.lastRed, cause: 'code' } }));
    assert.equal(dueLanes({ repos: [r], requests: {}, quiet: true }).length, 0, 'a code red waits for a fix or revert');
  });
});

describe('heavy stages wait for a quiet machine', () => {
  it('waitQuiet waits while the load is high, up to its limit', async () => {
    const loads = [2, 2, 0.5];
    let waits = 0;
    const waited = await waitQuiet({ heavy: true }, { load: () => loads.shift() ?? 0.5, sleep: async () => void waits++, limit: () => 1, maxMin: 20 });
    assert.equal(waits, 2);
    assert.ok(waited > 0);
    let capped = 0;
    await waitQuiet({ heavy: true }, { load: () => 9, sleep: async () => void capped++, limit: () => 1, maxMin: 2 });
    assert.equal(capped, 4, 'gives up after maxMin (2 min = 4 × 30 s)');
    assert.equal(await waitQuiet({ heavy: false }, { load: () => 9, sleep: async () => assert.fail('no wait') }), 0);
  });
});

describe('only blocking heavy stages wait', () => {
  it('an advisory browser stage runs at once and is not marked heavy', async () => {
    const dir = initRepo(join(tmp, 'adv'), {
      land: 'dev',
      checks: { gate: [{ name: 'e2e', cmd: sh('exit 0') }, { name: 'live', cmd: sh('exit 0'), blocking: false }] },
    });
    const seen = [];
    const rec = await runGate({ cwd: dir, lane: 'dev', beforeStage: async (c) => void seen.push([c.name, c.heavy]) });
    assert.equal(rec.ok, true);
    assert.deepEqual(seen, [['e2e', true], ['live', false]]);
  });
});

describe('a stuck stabilize S no longer holds B', () => {
  it('S an env red, B contains S: B is due, and a feed line says so once', async () => {
    const dir = initRepo(join(tmp, 'stuck'), { land: 'dev', checks: { gate: [{ name: 'e2e', cmd: sh('test ! -f stuck-red'), retries: 0 }] } });
    land(dir, 'stuck-red', 'x\n', 'worktree-red');
    const res = startStabilize({ cwd: dir, by: 'test' });
    assert.equal(res.result, 'started');
    const st = stabilizing(readState(dir));
    land(dir, 'b.txt', 'b\n', 'worktree-b', st.into);
    const r = { name: 'stuck', path: dir };
    assert.deepEqual(dueLanes({ repos: [r], requests: {} }).map((d) => d.lane), [st.lane], 'S untested: S goes first, B waits');
    await redHead(dir, st.lane, 'code');
    assert.equal(stuckS(r, st), null, 'a code red is not stuck: its fix comes');
    assert.equal(dueLanes({ repos: [r], requests: {} }).some((d) => d.lane === st.into), false);
    updateLane(gateDir(dir), st.lane, (l) => ({ ...l, lastRed: { ...l.lastRed, cause: 'env' } }));
    assert.equal(stuckS(r, st), 'env red');
    const due = dueLanes({ repos: [r], requests: {}, quiet: false });
    assert.deepEqual(due.map((d) => d.lane), [st.into]);
    dueLanes({ repos: [r], requests: {}, quiet: false });
    assert.equal(readFeed().filter((e) => /is stuck \(env red\)/.test(e.text)).length, 1, 'said once');
  });
});

describe('crew runner pause', () => {
  it('a paused runner starts no gate', async () => {
    setRunnerConfig({ paused: true });
    assert.equal(readRunnerConfig().paused, true);
    assert.match(await round({ repos: [] }), /paused/);
    setRunnerConfig({ paused: false });
    assert.equal(await round({ repos: [], requests: {} }), null);
  });
});

describe('the tick says why a unit waits for the next run', () => {
  it('noteLate: once per unit and run, with the time it had to start by', () => {
    const run = {};
    const q = { units: [{ id: 's5', state: 'queued', budgetMin: 150 }, { id: 'ok', state: 'queued', budgetMin: 10 }] };
    const r = { name: 'x', project: { crew: { budgetMin: 90 } } };
    const greenBy = Date.parse('2026-12-01T06:30:00Z');
    const notes = [];
    const fits = (u) => u.budgetMin < 100;
    noteLate(r, q, fits, run, new Date(), notes, greenBy);
    assert.equal(notes.length, 1);
    assert.match(notes[0], /^s5 waits for the next run: its 150 min budget ends past green-by \(it had to start by \d\d:\d\d\)/);
    noteLate(r, q, fits, run, new Date(), notes, greenBy);
    assert.equal(notes.length, 1, 'said once');
  });
});
