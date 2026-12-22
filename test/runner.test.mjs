// Runner reliability: failing-test names, env vs code red by test name, a bisect that follows the
// new failures, full-speed stages (no throttling, awake time only), cleanup after a dead runner, the
// fairness order and the loop's keep-awake. Throwaway repos and a throwaway CREW_HOME only.

import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

const home = mkdtempSync(join(tmpdir(), 'crew-runner-'));
process.env.CREW_HOME = join(home, 'home');
process.env.LANES_NO_NOTIFY = '1';

const { failedTests, normalise } = await import('../plugin/lib/lanes/failures.mjs');
const { confirmRed, killOrphan, readStatus, runCheck, runGate, updateLane } = await import('../plugin/lib/lanes/gate.mjs');
const { cleanUpAfter, dueLanes, gateLane, quietLog } = await import('../cli/runner/runner.mjs');
const { keepAwake, releaseAwake } = await import('../cli/engine/bg.mjs');
const { jobsFor, cores } = await import('../plugin/lib/governor.mjs');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
let tmp;
beforeEach(() => {
  tmp = mkdtempSync(join(home, 't-'));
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
/** A land on dev: a merge commit, so firstParentSince sees one land per call. */
function land(dir, file, text, name) {
  git(dir, 'checkout', '--quiet', '-b', name, 'dev');
  writeFileSync(join(dir, file), text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', name);
  git(dir, 'checkout', '--quiet', 'dev');
  git(dir, 'merge', '--quiet', '--no-ff', '-m', `Merge branch '${name}' into dev`, name);
  git(dir, 'checkout', '--quiet', 'main');
  return git(dir, 'rev-parse', 'dev');
}

/**
 * A fake test suite: prints pytest-style FAILED lines for every name listed in the file `fails`
 * (in the commit), plus one for the machine-level failure while `envFile` exists.
 */
const suite = (envFile) => [
  'sh',
  '-c',
  `f=0; for t in $(cat fails 2>/dev/null); do echo "FAILED tests/test_x.py::$t - AssertionError"; f=1; done; ` +
    `if [ -f ${envFile} ]; then echo "FAILED tests/test_perf.py::test_5000_docs_under_20s - timed out"; f=1; fi; exit $f`,
];

describe('failedTests()', () => {
  it('reads pytest, vitest, jest, playwright, cargo, node:test and go summaries', () => {
    const tail = [
      'FAILED tests/api/test_contract.py::test_the_routes_are_the_plans - AssertionE...',
      'ERROR tests/db/test_pool.py::test_conn',
      ' FAIL  src/a.test.ts > menu > opens on click',
      '  ● cart › adds an item',
      '  1) [chromium] › e2e/login.spec.ts:12:5 › logs in ──────────',
      '  ✘  3 [chromium] › e2e/login.spec.ts:30:3 › logs out (2.1s)',
      'test kit::tests::parses ... FAILED',
      '✖ the tick lands a unit (12.3ms)',
      '--- FAIL: TestServe (0.01s)',
      '6 failed, 1972 passed in 344.16s',
    ].join('\n');
    assert.deepEqual(failedTests(tail), [
      'TestServe',
      'cart › adds an item',
      'e2e/login.spec.ts › logs in',
      'e2e/login.spec.ts › logs out',
      'kit::tests::parses',
      'src/a.test.ts > menu > opens on click',
      'tests/api/test_contract.py::test_the_routes_are_the_plans',
      'tests/db/test_pool.py::test_conn',
      'the tick lands a unit',
    ]);
  });

  it('names compare equal across commits (no line numbers, durations or colour)', () => {
    assert.equal(normalise('\x1b[31me2e/a.spec.ts:12:5 › title (1.2s)\x1b[0m'), 'e2e/a.spec.ts › title');
    assert.deepEqual(failedTests('all good\n12 passed'), []);
  });
});

describe('stages run at full speed', () => {
  it('no throttling: {jobs} is every core by default, and the stage is not niced', async () => {
    assert.equal(jobsFor(1), cores());
    assert.equal(jobsFor(undefined), cores());
    const s = await runCheck(tmp, { name: 'prio', cmd: ['sh', '-c', `test "$CREW_JOBS" = "${cores()}" && test "$(ps -o nice= -p $$ | tr -d ' ')" = "$(ps -o nice= -p ${process.pid} | tr -d ' ')"`], retries: 0 });
    assert.equal(s.status, 'pass', s.tail);
  });

  it('a busy stage keeps its CPU: four spinners get far more than the old 25% of one core', { timeout: 20_000 }, async () => {
    const s = await runCheck(tmp, { name: 'spin', cmd: ['sh', '-c', 'for i in 1 2 3 4; do (end=$(($(date +%s)+3)); while [ $(date +%s) -lt $end ]; do :; done) & done; wait; ps -o time= -p $$ >/dev/null'], retries: 0 });
    assert.equal(s.status, 'pass');
    assert.ok(s.ms < 6_000, `3 s of work took ${s.ms} ms (a duty-cycled stage would take far longer)`);
  });

  it('a failed stage records its failing tests by name', async () => {
    writeFileSync(join(tmp, 'fails'), 'test_a\ntest_b\n');
    const s = await runCheck(tmp, { name: 'test', cmd: suite(join(tmp, 'nope')), retries: 0 });
    assert.equal(s.status, 'fail');
    assert.deepEqual(s.failures, ['tests/test_x.py::test_a', 'tests/test_x.py::test_b']);
  });
});

describe('confirmRed() by test name', () => {
  async function setup(name) {
    const envFile = join(tmp, `${name}-env`);
    const dir = initRepo(join(tmp, name), { land: 'dev', checks: { gate: [{ name: 'test', cmd: suite(envFile), retries: 0 }] } });
    const green = await runGate({ cwd: dir, lane: 'dev' });
    assert.equal(green.ok, true);
    return { dir, envFile, green };
  }

  it('a red with new failures on top of a machine failure is a code red, with the new ones named', async () => {
    const { dir, envFile, green } = await setup('mixed');
    land(dir, 'fails', 'test_routes\ntest_models\n', 'worktree-contract');
    writeFileSync(envFile, ''); // the machine breaks the perf test everywhere, the land breaks two more
    const red = await runGate({ cwd: dir, lane: 'dev' });
    assert.equal(red.ok, false);
    const c = await confirmRed({ cwd: dir, lane: 'dev' });
    assert.equal(c.result, 'code', 'the old rule (the stage fails at the last green too → env) said env here');
    assert.equal(c.reference, green.sha);
    assert.deepEqual(c.newFailures, ['tests/test_x.py::test_models', 'tests/test_x.py::test_routes']);
    assert.deepEqual(c.knownFailures, ['tests/test_perf.py::test_5000_docs_under_20s']);
    const l = readStatus(join(dir, '.git', 'gate')).lanes.dev.lastRed;
    assert.equal(l.cause, 'code');
    assert.equal(l.newFailures.length, 2);
  });

  it('the same failures at the last green are the environment’s', async () => {
    const { dir, envFile } = await setup('same');
    land(dir, 'b.txt', 'b\n', 'worktree-unrelated');
    writeFileSync(envFile, '');
    assert.equal((await runGate({ cwd: dir, lane: 'dev' })).ok, false);
    const c = await confirmRed({ cwd: dir, lane: 'dev' });
    assert.equal(c.result, 'env');
    assert.deepEqual(c.newFailures, []);
  });

  it('the bisect follows the new failures, not the stage: a machine failure everywhere does not blame the first land', async () => {
    const { dir, envFile } = await setup('bisect');
    land(dir, 'a.txt', 'a\n', 'worktree-one');
    land(dir, 'b.txt', 'b\n', 'worktree-two');
    const bad = land(dir, 'fails', 'test_routes\n', 'worktree-three');
    const head = land(dir, 'c.txt', 'c\n', 'worktree-four');
    writeFileSync(envFile, '');
    const r = { name: 'bisect', path: dir };
    const line = await gateLane(r, 'dev', { head });
    assert.match(line, /RED test \(code, 1 new failure \+ 1 already failing\)/);
    const fb = readStatus(join(dir, '.git', 'gate')).lanes.dev.firstBad;
    assert.equal(fb.land, 'worktree-three', line);
    assert.equal(git(dir, 'rev-parse', `${fb.sha}`), bad);
  });
});

describe('revert first (crew.onRed)', () => {
  async function setup(name, crew = {}) {
    const envFile = join(tmp, `${name}-env`);
    const dir = initRepo(join(tmp, name), { land: 'dev', checks: { gate: [{ name: 'test', cmd: suite(envFile), retries: 0 }] }, crew });
    assert.equal((await runGate({ cwd: dir, lane: 'dev' })).ok, true);
    return { dir, envFile, r: { name, path: dir } };
  }
  const status = (dir) => readStatus(join(dir, '.git', 'gate')).lanes.dev;

  it('a code red bisected to a merge is reverted on the lane head, recorded, and the new head gated', async () => {
    const { dir, r } = await setup('revert');
    land(dir, 'a.txt', 'a\n', 'worktree-one');
    const bad = land(dir, 'fails', 'test_routes\n', 'worktree-three');
    const head = land(dir, 'c.txt', 'c\n', 'worktree-four');
    const line = await gateLane(r, 'dev', { head });
    assert.match(line, /reverted worktree-three as \w+, retest asked/, line);
    const now = git(dir, 'rev-parse', 'dev');
    assert.notEqual(now, head);
    assert.equal(git(dir, 'rev-parse', 'dev^'), head, 'the revert sits on the lane head');
    assert.equal(git(dir, 'log', '-1', '--format=%s', 'dev'), 'crew revert: worktree-three broke test (test_routes)');
    assert.equal(execFileSync('git', ['ls-tree', '--name-only', 'dev'], { cwd: dir, encoding: 'utf8' }).includes('fails'), false);
    const st = status(dir);
    assert.equal(st.reverted.length, 1);
    assert.deepEqual({ land: st.reverted[0].land, branch: st.reverted[0].branch, revert: st.reverted[0].revert, stage: st.reverted[0].stage }, { land: bad, branch: 'worktree-three', revert: now, stage: 'test' });
    assert.deepEqual(st.reverted[0].failures, ['tests/test_x.py::test_routes']);
    assert.match(st.reverted[0].tail, /FAILED tests\/test_x.py::test_routes/);
    assert.equal(st.firstBad.reverted, now);
    const requests = JSON.parse(readFileSync(join(process.env.CREW_HOME, 'runner', 'requests.json'), 'utf8'));
    assert.equal(requests.revert.reason, 'revert');
    assert.match(readFileSync(join(process.env.CREW_HOME, 'feed.jsonl'), 'utf8'), /revert: reverted worktree-three/);
    // the asked-for gate of the new head is green again
    assert.match(await gateLane(r, 'dev', { head: now }), /: green/);
    assert.equal(status(dir).lastGreen.sha, now);
  });

  it('an environment red is never reverted', async () => {
    const { dir, envFile, r } = await setup('revert-env');
    const head = land(dir, 'b.txt', 'b\n', 'worktree-unrelated');
    writeFileSync(envFile, '');
    const line = await gateLane(r, 'dev', { head });
    assert.match(line, /RED test \(env/);
    assert.equal(git(dir, 'rev-parse', 'dev'), head);
    assert.equal(status(dir).reverted, undefined);
  });

  it('a revert that conflicts leaves the lane alone and the red to a fix unit', async () => {
    const { dir, r } = await setup('revert-conflict');
    land(dir, 'fails', 'test_routes\n', 'worktree-bad');
    const head = land(dir, 'fails', 'test_routes\ntest_more\n', 'worktree-later');
    const line = await gateLane(r, 'dev', { head });
    assert.match(line, /first bad land worktree-bad .* revert conflict/, line);
    assert.equal(git(dir, 'rev-parse', 'dev'), head);
    const st = status(dir);
    assert.equal(st.firstBad.land, 'worktree-bad');
    assert.equal(st.firstBad.reverted, undefined);
    assert.match(st.firstBad.revertFailed, /^conflict/);
    assert.equal(st.reverted, undefined);
    // a retest of the same red head with the same failures keeps the trace: no confirm, no bisect
    const again = await gateLane(r, 'dev', { head, redHead: true });
    assert.match(again, /same failures as before\) · first bad land worktree-bad \w+ \(kept, no new bisect\) · revert conflict/, again);
    const st2 = status(dir);
    assert.equal(st2.firstBad.sha, st.firstBad.sha);
    assert.equal(st2.lastRed.cause, 'code');
    assert.deepEqual(st2.lastRed.newFailures, st.lastRed.newFailures);
  });

  it('a retest whose failures changed is confirmed and bisected again', async () => {
    const { dir, r } = await setup('retest-changed', { onRed: 'fix' });
    land(dir, 'a.txt', 'a\n', 'worktree-one');
    land(dir, 'fails', 'test_routes\n', 'worktree-bad');
    const head = land(dir, 'c.txt', 'c\n', 'worktree-later');
    assert.match(await gateLane(r, 'dev', { head }), /first bad land worktree-bad/);
    updateLane(join(dir, '.git', 'gate'), 'dev', (l) => ({ ...l, lastRed: { ...l.lastRed, failures: ['tests/test_x.py::test_other'] } }));
    const line = await gateLane(r, 'dev', { head, redHead: true });
    assert.doesNotMatch(line, /no new bisect/, line);
    assert.match(line, /RED test \(code, 1 new failure\) · first bad land worktree-bad/, line);
  });

  it('revertLand refuses a dirty lane checkout and a commit that is not a merge', async () => {
    const { revertLand } = await import('../plugin/lib/lanes/revert.mjs');
    const { dir } = await setup('revert-refuse');
    const merge = land(dir, 'fails', 'test_routes\n', 'worktree-bad');
    const direct = git(dir, 'rev-parse', 'dev^2');
    assert.equal((await revertLand({ cwd: dir, lane: 'dev', merge: direct, branch: 'x', stage: 'test' })).result, 'not-merge');
    const wt = join(tmp, 'revert-refuse-dev');
    git(dir, 'worktree', 'add', '--quiet', wt, 'dev');
    writeFileSync(join(wt, 'a.txt'), 'mine\n');
    git(wt, 'add', 'a.txt');
    assert.equal((await revertLand({ cwd: dir, lane: 'dev', merge, branch: 'worktree-bad', stage: 'test' })).result, 'lane-dirty');
    git(wt, 'reset', '--quiet', '--hard');
    const ok = await revertLand({ cwd: dir, lane: 'dev', merge, branch: 'worktree-bad', stage: 'test' });
    assert.equal(ok.result, 'reverted', ok.why);
    assert.equal(git(wt, 'rev-parse', 'HEAD'), ok.sha, 'made in the lane checkout');
  });

  it('onRed "fix" keeps the old behaviour: bisect, no revert', async () => {
    const { dir, r } = await setup('revert-off', { onRed: 'fix' });
    land(dir, 'fails', 'test_routes\n', 'worktree-bad');
    const head = land(dir, 'c.txt', 'c\n', 'worktree-four');
    const line = await gateLane(r, 'dev', { head });
    assert.match(line, /first bad land worktree-bad \w+$/, line);
    assert.equal(git(dir, 'rev-parse', 'dev'), head);
    assert.equal(status(dir).firstBad.reverted, undefined);
  });
});

describe('a runner that died', () => {
  it('its stage group is killed and its running marks cleared', { timeout: 15_000 }, async () => {
    const dir = initRepo(join(tmp, 'orphan'), { land: 'dev', checks: { gate: [] } });
    const gate = join(dir, '.git', 'gate');
    mkdirSync(gate, { recursive: true });
    updateLane(gate, 'dev', (l) => ({ ...l, running: { sha: 'abc', since: new Date().toISOString() } }));
    // a stage whose runner died: launched through a shell that exits, so launchd (pid 1) adopts it
    const wrap = process.platform === 'darwin' ? 'caffeinate -i -s sleep 60' : 'sleep 60';
    const pidFile = join(tmp, 'pid');
    execFileSync('sh', ['-c', `perl -e 'setpgrp(0,0); exec @ARGV' sh -c 'echo $$ > ${pidFile}; exec ${wrap}' >/dev/null 2>&1 &`]);
    await new Promise((r) => setTimeout(r, 500));
    const pgid = Number(execFileSync('cat', [pidFile], { encoding: 'utf8' }));
    const lines = cleanUpAfter({ pid: 1, current: { repo: 'orphan', stage: 'test', pgid } }, { repos: [{ name: 'orphan', path: dir }] });
    assert.equal(lines.length, 2, lines.join('\n'));
    await new Promise((r) => setTimeout(r, 500));
    assert.throws(() => process.kill(pgid, 0), 'the orphan exited');
    assert.equal(readStatus(gate).lanes.dev.running, null);
  });

  it('a reused pid that is not an orphaned stage is left alone', () => {
    const child = spawn('sleep', ['5'], { detached: true, stdio: 'ignore' });
    assert.equal(killOrphan(child.pid), false, 'its parent is alive (this process)');
    process.kill(-child.pid, 'SIGKILL');
  });
});

describe('fairness', () => {
  it('requests first, then the lane whose last gate is oldest', async () => {
    const mk = async (name, at) => {
      const dir = initRepo(join(tmp, name), { land: 'dev', checks: { gate: [] } });
      for (let i = 0; i < 5; i++) land(dir, `f${i}`, `${i}\n`, `w-${name}-${i}`);
      const gate = join(dir, '.git', 'gate');
      mkdirSync(gate, { recursive: true });
      updateLane(gate, 'dev', (l) => ({ ...l, lastRun: { sha: git(dir, 'rev-parse', 'main'), at, ok: true }, lastGreen: { sha: git(dir, 'rev-parse', 'main'), at } }));
      return { name, path: dir };
    };
    const busy = await mk('busy', new Date().toISOString());
    const starved = await mk('starved', '2026-01-01T00:00:00Z');
    const later = await mk('later', '2026-06-01T00:00:00Z');
    assert.deepEqual(dueLanes({ repos: [busy, later, starved], requests: {} }).map((d) => d.r.name), ['starved', 'later', 'busy']);
    assert.deepEqual(dueLanes({ repos: [busy, later, starved], requests: { busy: true } }).map((d) => d.r.name), ['busy', 'starved', 'later']);
  });
});

describe('a round that meets a broken repo', () => {
  it('skips that repo for the round (a git timeout, a moved checkout) and still finds the others', async () => {
    const dir = initRepo(join(tmp, 'fine'), { land: 'dev', checks: { gate: [] } });
    for (let i = 0; i < 5; i++) land(dir, `f${i}`, `${i}\n`, `w-fine-${i}`);
    const skipped = [];
    const due = dueLanes({ repos: [{ name: 'gone', path: join(tmp, 'no-such-repo') }, { name: 'fine', path: dir }], requests: {}, onSkip: (r) => skipped.push(r.name) });
    assert.deepEqual(due.map((d) => d.r.name), ['fine']);
    assert.deepEqual(skipped, ['gone']);
  });
});

describe('quietLog()', () => {
  it('logs a waiting line once until the waiting set changes; other lines always', () => {
    const out = [];
    const say = quietLog((l) => out.push(l));
    for (const l of ['waiting: gate busy (a)', 'waiting: gate busy (a)', 'waiting: gate busy (a, b)', 'waiting: gate busy (a, b)', null, 'x green', 'waiting: gate busy (a, b)', 'y green', 'y green']) say(l);
    assert.deepEqual(out, ['waiting: gate busy (a)', 'waiting: gate busy (a, b)', 'x green', 'waiting: gate busy (a, b)', 'y green', 'y green']);
  });
});

describe('a gate someone runs by hand', () => {
  it('the runner takes the next due lane, and waits when all are busy', async () => {
    const { lock } = await import('../plugin/lib/lanes/core.mjs');
    const { round } = await import('../cli/runner/runner.mjs');
    const mk = (name) => {
      const dir = initRepo(join(tmp, name), { land: 'dev', checks: { gate: [{ name: 'ok', cmd: ['true'] }] } });
      for (let i = 0; i < 5; i++) land(dir, `f${i}`, `${i}\n`, `w-${name}-${i}`);
      return { name, path: dir };
    };
    const held = mk('held');
    const free = mk('free');
    mkdirSync(join(held.path, '.git', 'gate'), { recursive: true });
    const release = lock(join(held.path, '.git', 'gate', 'gate.lock'), 'gate by hand', 240);
    const line = await round({ repos: [held, free], requests: {}, free: () => 500 });
    assert.match(line, /^free\/dev \w+: green/);
    assert.equal(await round({ repos: [held], requests: {} }), 'waiting: gate busy (held)');
    release();
  });
});

describe('keepAwake()', () => {
  it('starts caffeinate again when the last one has exited', () => {
    const made = [];
    const fake = () => {
      const p = { pid: process.pid, exitCode: null, signalCode: null, on() {}, unref() {}, kill() {} };
      made.push(p);
      return p;
    };
    releaseAwake();
    if (process.platform !== 'darwin') return;
    assert.equal(keepAwake({ spawnFn: fake }).started, true);
    assert.equal(keepAwake({ spawnFn: fake }).started, false, 'alive: no second one');
    made[0].exitCode = 0; // it died (as it did overnight)
    assert.equal(keepAwake({ spawnFn: fake }).started, true);
    assert.equal(made.length, 2);
    releaseAwake();
  });
});
