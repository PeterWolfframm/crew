// Gate tests: dead-owner locks, per-stage timeouts, the flaky rerun, blocking: false stages,
// `gate confirm` (environment vs code red), bisect and `lanes prune`. Throwaway repos only.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { lock, lockHeld, readState, updateState } from '../plugin/lib/lanes/core.mjs';
import { GateCancelled, bisect, clockRate, confirmRed, readStatus, runCheck, runGate } from '../plugin/lib/lanes/gate.mjs';
import { MAX_ENTRIES, storePass } from '../plugin/lib/lanes/stage-cache.mjs';

const LANES = resolve(import.meta.dirname, '../plugin/lib/lanes/cli.mjs');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function initRepo(dir, projectJson = null) {
  mkdirSync(join(dir, '.claude'), { recursive: true });
  git(dir, 'init', '--quiet', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  writeFileSync(join(dir, '.gitignore'), '.claude/worktrees/\n');
  if (projectJson) writeFileSync(join(dir, '.claude', 'project.json'), JSON.stringify(projectJson));
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', 'root');
  git(dir, 'branch', 'dev');
  return dir;
}

function commit(dir, file, text, msg) {
  writeFileSync(join(dir, file), text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', msg);
  return git(dir, 'rev-parse', 'HEAD');
}

let tmp;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'lanes-gate-'));
});

describe('lock() with a dead owner', () => {
  it('frees a fresh lock whose owner pid has exited', () => {
    const dir = join(tmp, 'l');
    mkdirSync(dir);
    const dead = spawnSync('true').pid; // has exited by the time spawnSync returns
    writeFileSync(join(dir, 'owner'), `gate dev abc ${new Date().toISOString()} pid ${dead}\n`);
    assert.equal(lockHeld(dir, 90), false);
    const release = lock(dir, 'next', 90);
    assert.ok(release, 'a dead owner does not block for the 90-minute stale window');
    release();
  });

  it('still refuses a lock whose owner is alive', () => {
    const dir = join(tmp, 'l2');
    const release = lock(dir, 'me', 90); // owner pid = this process
    assert.ok(release);
    assert.equal(lockHeld(dir, 90), true);
    assert.equal(lock(dir, 'other', 90), null);
    release();
  });
});

describe('runCheck()', () => {
  it('stretches a stage limit by the load, up to STRETCH_MAX', async () => {
    assert.equal(clockRate(0.5), 1);
    assert.equal(clockRate(4), 0.25);
    assert.equal(clockRate(NaN), 1);
    // 1.8 s limit, 3 s of work: times out on a quiet machine, passes at load 4 (clock at 1/4 speed)
    const quiet = await runCheck(tmp, { name: 'q', cmd: ['sleep', '3'], timeoutMin: 0.03 }, { load: () => 0.5 });
    assert.equal(quiet.status, 'timeout');
    const busy = await runCheck(tmp, { name: 'b', cmd: ['sleep', '3'], timeoutMin: 0.03 }, { load: () => 4 });
    assert.equal(busy.status, 'pass');
    // the ceiling: 3 × 0.6 s of awake time ends a hang however loaded the machine is
    const hang = await runCheck(tmp, { name: 'h', cmd: ['sleep', '5'], timeoutMin: 0.01 }, { load: () => 50 });
    assert.equal(hang.status, 'timeout');
  });

  it('tells the stage it runs under the gate', async () => {
    const s = await runCheck(tmp, { name: 'env', cmd: ['sh', '-c', 'echo "gate=$CREW_GATE max=$CREW_STAGE_MAX_MIN"'], timeoutMin: 10 });
    assert.match(s.tail, /gate=1 max=30/);
  });

  it('caps a stage at its own timeoutMin, and never reruns a timeout', async () => {
    const started = Date.now();
    const s = await runCheck(tmp, { name: 'slow', cmd: ['sleep', '5'], timeoutMin: 0.01 });
    assert.equal(s.status, 'timeout');
    assert.ok(Date.now() - started < 3500, 'one ~1 s attempt, not two, not 20 min');
  });

  it('records a pass on the rerun as flaky', async () => {
    const s = await runCheck(tmp, { name: 'flake', cmd: ['sh', '-c', '[ -f m ] || { touch m; exit 1; }'] });
    assert.equal(s.ok, true);
    assert.equal(s.flaky, true);
  });

  it('a stage that fails twice is a real fail; retries: 0 skips the rerun', async () => {
    assert.equal((await runCheck(tmp, { name: 'bad', cmd: ['sh', '-c', 'exit 1'] })).status, 'fail');
    const once = await runCheck(tmp, { name: 'flake', cmd: ['sh', '-c', '[ -f n ] || { touch n; exit 1; }'], retries: 0 });
    assert.equal(once.status, 'fail');
  });

  it('fills the {jobs} token from the CPU cap and exports CREW_JOBS', async () => {
    const s = await runCheck(tmp, { name: 'jobs', cmd: ['sh', '-c', 'test "$CREW_JOBS" = "{jobs}" && test -n "$CARGO_BUILD_JOBS"'] }, { cap: 0.25 });
    assert.equal(s.status, 'pass');
  });
});

describe('confirmRed()', () => {
  it('calls a red the environment’s when the stage fails at the last green commit too', async () => {
    const envFile = join(tmp, 'service-up');
    writeFileSync(envFile, '');
    const dir = initRepo(join(tmp, 'repo-env'), { land: 'dev', checks: { quick: [{ name: 'svc', cmd: ['test', '-f', envFile], retries: 0 }], full: [] } });
    const green = await runGate({ cwd: dir, lane: 'dev' });
    assert.equal(green.ok, true);
    git(dir, 'checkout', '--quiet', 'dev');
    commit(dir, 'a.txt', 'a\n', 'unrelated land');
    git(dir, 'checkout', '--quiet', 'main');
    rmSync(envFile); // the environment breaks, not the code
    const red = await runGate({ cwd: dir, lane: 'dev' });
    assert.equal(red.ok, false);
    const r = await confirmRed({ cwd: dir, lane: 'dev' });
    assert.equal(r.result, 'env');
    assert.equal(r.reference, green.sha);
    assert.equal(readStatus(join(dir, '.git', 'gate')).lanes.dev.lastRed.cause, 'env');
    assert.equal(readStatus(join(dir, '.git', 'gate')).lanes.dev.lastGreen.sha, green.sha, 'the probe records nothing of its own');
  });

  it('calls it code when the stage still passes at the last green commit', async () => {
    const dir = initRepo(join(tmp, 'repo-code'), { land: 'dev', checks: { quick: [{ name: 'nobreak', cmd: ['sh', '-c', '! test -f broken'], retries: 0 }], full: [] } });
    const green = await runGate({ cwd: dir, lane: 'dev' });
    assert.equal(green.ok, true);
    git(dir, 'checkout', '--quiet', 'dev');
    commit(dir, 'broken', 'x\n', 'bad land');
    git(dir, 'checkout', '--quiet', 'main');
    assert.equal((await runGate({ cwd: dir, lane: 'dev' })).ok, false);
    assert.equal((await confirmRed({ cwd: dir, lane: 'dev' })).result, 'code');
  });

  it('says unknown when there is no earlier pass to compare with', async () => {
    const dir = initRepo(join(tmp, 'repo-new'), { land: 'dev', checks: { quick: [{ name: 'f', cmd: ['false'], retries: 0 }], full: [] } });
    assert.equal((await runGate({ cwd: dir, lane: 'dev' })).ok, false);
    assert.equal((await confirmRed({ cwd: dir, lane: 'dev' })).result, 'unknown');
  });
});

describe('runGate() stages', () => {
  it('a blocking: false stage is recorded but never makes the gate red', async () => {
    const dir = initRepo(join(tmp, 'repo-adv'), { land: 'dev', checks: { gate: [{ name: 'lint', cmd: ['true'] }, { name: 'browser', cmd: ['false'], blocking: false, retries: 0 }] } });
    const r = await runGate({ cwd: dir, lane: 'dev' });
    assert.equal(r.ok, true);
    assert.deepEqual(r.advisory, ['browser']);
    assert.equal(readStatus(join(dir, '.git', 'gate')).lanes.dev.lastGreen.sha, r.sha);
  });

  it('onStage names every stage and the ones done so far; env reaches the stages', async () => {
    const dir = initRepo(join(tmp, 'repo-plan'), { land: 'dev', checks: { gate: [{ name: 'lint', cmd: ['true'] }, { name: 'test', cmd: ['sh', '-c', 'test "$PYTEST_ADDOPTS" = "--verbosity=1"'], retries: 0 }] } });
    const seen = [];
    const r = await runGate({ cwd: dir, lane: 'dev', cache: false, env: { PYTEST_ADDOPTS: '--verbosity=1' }, onStage: (s) => seen.push(s) });
    assert.equal(r.ok, true, r.stages?.map((x) => x.tail).join('\n'));
    assert.deepEqual(seen.map((s) => s.stage), ['lint', 'test']);
    assert.deepEqual(seen[1].names, ['lint', 'test']);
    assert.deepEqual(seen[0].done, []);
    assert.deepEqual(seen[1].done.map((d) => [d.name, d.status]), [['lint', 'pass']]);
    assert.equal(typeof seen[1].done[0].ms, 'number');
  });

  it('stopIf stops a running stage at once and records nothing: neither red nor green', async () => {
    const dir = initRepo(join(tmp, 'repo-stop'), { land: 'dev', checks: { gate: [{ name: 'long', cmd: ['sleep', '60'], retries: 0 }, { name: 'after', cmd: ['true'] }] } });
    let stop = false;
    setTimeout(() => (stop = true), 300);
    const t0 = Date.now();
    await assert.rejects(runGate({ cwd: dir, lane: 'dev', cache: false, stopIf: () => stop }), (e) => e instanceof GateCancelled);
    assert.ok(Date.now() - t0 < 15_000, 'stopped long before the stage would end');
    const l = readStatus(join(dir, '.git', 'gate')).lanes.dev || {};
    assert.equal(l.lastRed, undefined);
    assert.equal(l.lastGreen, undefined);
    assert.equal(l.lastRun, undefined);
    // the gate lock is free again: the next gate runs
    const r = await runGate({ cwd: dir, lane: 'dev', cache: false, stopIf: () => false, only: 'after' });
    assert.equal(r.ok, true);
  });

  it('a timed-out stage makes the gate inconclusive, not red', async () => {
    const dir = initRepo(join(tmp, 'repo-slow'), { land: 'dev', checks: { gate: [{ name: 'slow', cmd: ['sleep', '5'], timeoutMin: 0.01 }] } });
    const r = await runGate({ cwd: dir, lane: 'dev' });
    assert.equal(r.ok, false);
    assert.equal(r.inconclusive, 'slow');
    const l = readStatus(join(dir, '.git', 'gate')).lanes.dev;
    assert.equal(l.lastRed, undefined);
  });

  it('an advisory stage that times out is recorded, the later stages still run, and the gate stays green', async () => {
    const dir = initRepo(join(tmp, 'repo-adv-slow'), {
      land: 'dev',
      checks: { gate: [{ name: 'lint', cmd: ['true'] }, { name: 'browser', cmd: ['sleep', '5'], timeoutMin: 0.01, blocking: false }, { name: 'stdb', cmd: ['true'], blocking: false }] },
    });
    const r = await runGate({ cwd: dir, lane: 'dev' });
    assert.equal(r.ok, true);
    assert.equal(r.inconclusive, undefined);
    assert.deepEqual(r.advisory, ['browser']);
    assert.deepEqual(r.stages.map((s) => [s.name, s.status]), [['lint', 'pass'], ['browser', 'timeout'], ['stdb', 'pass']]);
    assert.equal(readStatus(join(dir, '.git', 'gate')).lanes.dev.lastGreen.sha, r.sha);
  });
});

describe('the stage pass cache', () => {
  const runs = (f) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).length : 0);
  const counter = (name) => join(tmp, `${name}.count`);
  const counted = (name, extra = 'true') => ['sh', '-c', `echo x >> ${counter(name)}; ${extra}`];
  const passes = (dir) => Object.values(JSON.parse(readFileSync(join(dir, '.git', 'gate', 'stage-pass.json'), 'utf8')).entries);

  it('reuses a pass on the same tree: recorded as cached, from the sha it passed at, counts as a pass', async () => {
    const dir = initRepo(join(tmp, 'repo-cache'), { land: 'dev', checks: { gate: [{ name: 'test', cmd: counted('test') }] } });
    const first = await runGate({ cwd: dir, lane: 'dev' });
    assert.equal(first.stages[0].status, 'pass');
    git(dir, 'commit', '--quiet', '--allow-empty', '-m', 'same tree');
    const same = git(dir, 'rev-parse', 'HEAD');
    const again = await runGate({ cwd: dir, sha: same, lane: 'dev' });
    assert.equal(again.ok, true);
    assert.deepEqual(again.cached, ['test']);
    assert.equal(again.stages[0].status, 'cached');
    assert.equal(again.stages[0].from, first.sha);
    assert.equal(runs(counter('test')), 1, 'ran once');
    const l = readStatus(join(dir, '.git', 'gate')).lanes.dev;
    assert.equal(l.lastGreen.sha, same);
    assert.deepEqual(l.lastRun.cached, ['test']);
    // a probe (confirm, bisect) reads it too
    const probe = await runGate({ cwd: dir, sha: same, lane: 'dev', only: 'test' });
    assert.equal(probe.ok, true);
    assert.equal(probe.stages[0].status, 'cached');
    assert.equal(runs(counter('test')), 1);
  });

  it('never stores a fail', async () => {
    const dir = initRepo(join(tmp, 'repo-cache-fail'), { land: 'dev', checks: { gate: [{ name: 'bad', cmd: counted('bad', 'exit 1'), retries: 0 }] } });
    assert.equal((await runGate({ cwd: dir, lane: 'dev' })).ok, false);
    const again = await runGate({ cwd: dir, lane: 'dev' });
    assert.equal(again.stages[0].status, 'fail');
    assert.equal(runs(counter('bad')), 2);
    assert.equal(existsSync(join(dir, '.git', 'gate', 'stage-pass.json')), false);
  });

  it('inputs: a change outside the stage pathspecs reuses its pass, one inside reruns it', async () => {
    const dir = initRepo(join(tmp, 'repo-cache-inputs'), {
      land: 'dev',
      checks: { gate: [{ name: 'py', cmd: counted('py'), inputs: [':(exclude)web'] }, { name: 'web', cmd: counted('web'), inputs: ['web'] }] },
    });
    mkdirSync(join(dir, 'web'));
    commit(dir, 'web/app.js', '1\n', 'web 1');
    await runGate({ cwd: dir, sha: git(dir, 'rev-parse', 'HEAD'), lane: 'dev' });
    commit(dir, 'web/app.js', '2\n', 'web 2');
    const webOnly = await runGate({ cwd: dir, sha: git(dir, 'rev-parse', 'HEAD'), lane: 'dev' });
    assert.deepEqual(webOnly.stages.map((s) => [s.name, s.status]), [['py', 'cached'], ['web', 'pass']]);
    commit(dir, 'app.py', 'x\n', 'py');
    const pyOnly = await runGate({ cwd: dir, sha: git(dir, 'rev-parse', 'HEAD'), lane: 'dev' });
    assert.deepEqual(pyOnly.stages.map((s) => [s.name, s.status]), [['py', 'pass'], ['web', 'cached']]);
    assert.deepEqual([runs(counter('py')), runs(counter('web'))], [2, 2]);
  });

  it('an inconclusive gate retried on the same commit resumes at the stage that did not finish', async () => {
    const mark = join(tmp, 'slow-once');
    const dir = initRepo(join(tmp, 'repo-cache-resume'), {
      land: 'dev',
      checks: { gate: [{ name: 'lint', cmd: counted('lint') }, { name: 'e2e', cmd: ['sh', '-c', `[ -f ${mark} ] || { touch ${mark}; sleep 5; }`], timeoutMin: 0.01 }] },
    });
    const first = await runGate({ cwd: dir, lane: 'dev' });
    assert.equal(first.inconclusive, 'e2e');
    const retry = await runGate({ cwd: dir, lane: 'dev' });
    assert.equal(retry.ok, true);
    assert.deepEqual(retry.stages.map((s) => [s.name, s.status]), [['lint', 'cached'], ['e2e', 'pass']]);
    assert.equal(runs(counter('lint')), 1);
    assert.deepEqual(passes(dir).map((p) => p.stage).sort(), ['e2e', 'lint'], 'the timeout was never stored, the later pass is');
  });

  it('cache: false runs the stage every time; cache: false on runGate (confirm) never reads it', async () => {
    const dir = initRepo(join(tmp, 'repo-cache-off'), { land: 'dev', checks: { gate: [{ name: 'net', cmd: counted('net'), cache: false }, { name: 'unit', cmd: counted('unit') }] } });
    await runGate({ cwd: dir, lane: 'dev' });
    const again = await runGate({ cwd: dir, lane: 'dev' });
    assert.deepEqual(again.stages.map((s) => [s.name, s.status]), [['net', 'pass'], ['unit', 'cached']]);
    assert.deepEqual(passes(dir).map((p) => p.stage), ['unit']);
    const fresh = await runGate({ cwd: dir, lane: 'dev', cache: false });
    assert.deepEqual(fresh.stages.map((s) => s.status), ['pass', 'pass']);
    assert.deepEqual([runs(counter('net')), runs(counter('unit'))], [3, 2]);
  });

  it('keeps the newest MAX_ENTRIES passes', () => {
    const gateDir = join(tmp, 'g');
    for (let i = 0; i < MAX_ENTRIES + 5; i++) storePass(gateDir, `k${i}`, { stage: 's', sha: 'x', at: new Date(1_700_000_000_000 + i * 1000).toISOString() });
    const kept = Object.keys(JSON.parse(readFileSync(join(gateDir, 'stage-pass.json'), 'utf8')).entries);
    assert.equal(kept.length, MAX_ENTRIES);
    assert.ok(!kept.includes('k0') && kept.includes(`k${MAX_ENTRIES + 4}`));
  });
});

describe('bisect()', () => {
  it('finds the first bad commit in log2(n) probes', async () => {
    const commits = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    const probed = [];
    const bad = await bisect(commits, async (c) => (probed.push(c), commits.indexOf(c) >= 5));
    assert.equal(bad, 'f');
    assert.ok(probed.length <= 3);
  });
});

describe('lanes.mjs prune', () => {
  it('deletes merged lanes and stale pins only; keeps the land lane and live pins', () => {
    const dir = initRepo(join(tmp, 'repo-prune'));
    git(dir, 'branch', 'dev2'); // == main: contained
    git(dir, 'checkout', '--quiet', '-b', 'dev3');
    commit(dir, 'n3.txt', 'x\n', 'unreleased');
    git(dir, 'checkout', '--quiet', '-b', 'live-unit');
    commit(dir, 'u.txt', 'u\n', 'unit work');
    git(dir, 'checkout', '--quiet', 'main');
    git(dir, 'branch', 'merged-unit', 'main'); // merged into dev, no worktree
    updateState(dir, (s) => ({ ...s, land: 'dev3', lanes: ['dev', 'dev2', 'dev3'], pins: { 'gone-unit': 'dev', 'merged-unit': 'dev', 'live-unit': 'dev3' } }));

    const out = JSON.parse(execFileSync(process.execPath, [LANES, 'prune'], { cwd: dir, encoding: 'utf8' }));
    assert.deepEqual(out.lanes.sort(), ['dev', 'dev2']);
    assert.deepEqual(out.pins.map((p) => p.branch).sort(), ['gone-unit', 'merged-unit']);
    const s = readState(dir);
    assert.deepEqual(s.lanes, ['dev3']);
    assert.deepEqual(s.pins, { 'live-unit': 'dev3' });
    assert.equal(spawnSync('git', ['rev-parse', '--verify', '-q', 'refs/heads/dev2'], { cwd: dir }).status, 1);
    assert.ok(existsSync(join(dir, '.git')), 'never touches the checkout');
    assert.match(git(dir, 'rev-parse', '--verify', 'refs/heads/dev3'), /^[0-9a-f]{40}$/, 'the land lane stays');
  });
});
