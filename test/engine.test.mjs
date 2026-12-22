// crew engine: the tick's rules on a throwaway repo with fake agents, the scheduling rules, the
// planner's validation, plan→repo matching, the runner's due rule.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

const tmp = mkdtempSync(join(tmpdir(), 'crew-engine-'));
process.env.CREW_HOME = join(tmp, 'home');
process.env.LANES_NO_NOTIFY = '1';

const { addRepo, readQueue, readRun, writeQueue, writeRun, readFeed, repos: listRepos, setRepo, noteAuto, readAuto } = await import('../cli/engine/state.mjs');
const { autoConfig, autoDue, autoContext } = await import('../cli/engine/auto.mjs');
const { plannerPrompt } = await import('../cli/engine/planner.mjs');
const gfm = await import('../cli/engine/greenfirst.mjs');
const { preflight, goWord } = await import('../cli/engine/preflight.mjs');
const { tick, runPhase, diffRepo, runCap, saveRun } = await import('../cli/engine/tick.mjs');
const { nextUnit, patternsOverlap, diskSlots, deadUnits, successors } = await import('../cli/engine/units.mjs');
const { applyPlan, parseOutput } = await import('../cli/engine/planner.mjs');
const { saverPolicy, saverMode } = await import('../cli/engine/models.mjs');
const { retryCap } = await import('../cli/engine/triage.mjs');
const { matchRepo, slug } = await import('../cli/engine/match.mjs');
const { isDue } = await import('../cli/runner/runner.mjs');
const { writeStatus } = await import('../plugin/lib/lanes/gate.mjs');

const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
let n = 0;
function makeRepo(project = {}) {
  const dir = join(tmp, `repo${++n}`);
  mkdirSync(join(dir, '.claude'), { recursive: true });
  git(dir, 'init', '--quiet', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 'T');
  writeFileSync(join(dir, '.gitignore'), '.claude/worktrees/\n');
  writeFileSync(join(dir, '.claude', 'project.json'), JSON.stringify({ name: `r${n}`, land: 'dev', checks: { quick: [], gate: [] }, crew: { maxParallel: 3, floorGB: 0, unitDiskGB: 0.5 }, ...project }));
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', 'root');
  git(dir, 'branch', 'dev');
  return dir;
}
const unit = (id, extra = {}) => ({ id, scope: id, done: 'done', edits: [`${id}/**`], after: [], locks: [], model: 'claude-sonnet-5-5', effort: 'low', budgetMin: 30, state: 'queued', ...extra });

function fakeEnv(over = {}) {
  const calls = { launch: [], stop: [], land: [] };
  let next = 0;
  const { agents = [], ...rest } = over;
  const env = {
    now: () => new Date(),
    agents: () => agents,
    launch: (o) => (calls.launch.push(o), { ok: true, agent: `a${String(++next).padStart(7, '0')}`, out: '' }),
    stop: (a) => calls.stop.push(a),
    land: (cwd, branch) => (calls.land.push(branch), { result: 'landed', sha: 'abc' }),
    release: async () => ({ result: 'nothing' }),
    freeGB: () => 500,
    load: () => 0.1,
    usage: () => null,
    gc: () => ({ freedGB: 0 }),
    requestTest: () => {},
    notify: () => {},
    dryRun: false,
    ...rest,
  };
  return { env, calls };
}
const startRun = (extra = {}) =>
  writeRun({ id: 'r', startedAt: new Date(Date.now() - 60_000).toISOString(), stopLaunchAt: new Date(Date.now() + 3 * 3_600_000).toISOString(), greenBy: new Date(Date.now() + 5 * 3_600_000).toISOString(), maxParallel: 6, fixes: {}, ...extra });

let repo;
beforeEach(() => {
  writeFileSync(join(process.env.CREW_HOME, 'repos.json'), '[]');
  repo = makeRepo();
  addRepo(repo);
});
mkdirSync(process.env.CREW_HOME, { recursive: true });

describe('tick: launching', () => {
  it('fills free slots with non-overlapping units, in order', async () => {
    startRun();
    writeQueue(`r${n}`, { units: [unit('a'), unit('b', { edits: ['a/x.js'] }), unit('c')] });
    const { env, calls } = fakeEnv();
    const r = await tick(env);
    assert.deepEqual(calls.launch.map((l) => l.id), ['a', 'c'], 'b overlaps a and waits');
    const q = readQueue(`r${n}`).units;
    assert.equal(q.find((u) => u.id === 'a').state, 'running');
    assert.equal(q.find((u) => u.id === 'b').state, 'queued');
    assert.match(r.line, /started a \(sonnet\), c \(sonnet\)/);
    assert.match(calls.launch[0].prompt, /Run no test suites/);
    assert.doesNotMatch(calls.launch[0].prompt, /night|tonight|overnight/i);
  });

  it('launches nothing after the stop-launch time, nor while paused', async () => {
    startRun({ stopLaunchAt: new Date(Date.now() - 1000).toISOString() });
    writeQueue(`r${n}`, { units: [unit('a')] });
    const { env, calls } = fakeEnv();
    assert.equal((await tick(env)).phase, 'draining');
    assert.equal(calls.launch.length, 0);
    startRun({ paused: true });
    await tick(env);
    assert.equal(calls.launch.length, 0);
  });

  it('holds a unit whose budget would run past green-by', async () => {
    startRun({ greenBy: new Date(Date.now() + 40 * 60_000).toISOString(), stopLaunchAt: new Date(Date.now() + 30 * 60_000).toISOString() });
    writeQueue(`r${n}`, { units: [unit('long', { budgetMin: 120 }), unit('short', { budgetMin: 15 })] });
    const { env, calls } = fakeEnv();
    await tick(env);
    assert.deepEqual(calls.launch.map((l) => l.id), ['short']);
  });

  it('stops launching near the weekly cap and on a busy machine', async () => {
    startRun();
    writeQueue(`r${n}`, { units: [unit('a')] });
    const { env, calls } = fakeEnv({ usage: () => ({ sevenDay: 95 }) });
    const r = await tick(env);
    assert.equal(calls.launch.length, 0);
    assert.match(r.line, /weekly usage 95%/);
    const busy = fakeEnv({ load: () => 3 });
    await tick(busy.env);
    assert.equal(busy.calls.launch.length, 0);
  });

  it('holds launches while the runner is in a heavy (browser) stage', async () => {
    startRun();
    writeQueue(`r${n}`, { units: [unit('a')] });
    const { env, calls } = fakeEnv({ gateHeavy: () => 'harbor e2e' });
    const r = await tick(env);
    assert.equal(calls.launch.length, 0);
    assert.match(r.line, /not launching: the runner is testing harbor e2e/);
  });
});

describe('tick: heavyHold repo', () => {
  it('only the repo under a browser stage waits', async () => {
    startRun();
    writeQueue(`r${n}`, { units: [unit('a')] });
    const held = fakeEnv({ gateHeavy: () => `r${n} e2e`, gateHeavyRepo: () => `r${n}`, heavyHold: () => 'repo' });
    await tick(held.env);
    assert.equal(held.calls.launch.length, 0, 'the tested repo waits');
    const other = fakeEnv({ gateHeavy: () => 'elsewhere e2e', gateHeavyRepo: () => 'elsewhere', heavyHold: () => 'repo' });
    await tick(other.env);
    assert.equal(other.calls.launch.length, 1, 'another repo under test does not hold this one');
  });
});

describe('tick: settling units', () => {
  it('a finished unit whose branch is in the lane is landed; one with no commits is blocked', async () => {
    startRun();
    const base = git(repo, 'rev-parse', 'dev');
    git(repo, 'checkout', '--quiet', '-b', 'worktree-done', 'dev');
    writeFileSync(join(repo, 'f.txt'), 'x');
    git(repo, 'add', '-A');
    git(repo, 'commit', '--quiet', '-m', 'work');
    git(repo, 'checkout', '--quiet', 'dev');
    git(repo, 'merge', '--quiet', '--no-ff', '-m', "Merge branch 'worktree-done' into dev", 'worktree-done');
    git(repo, 'checkout', '--quiet', 'main');
    git(repo, 'branch', 'worktree-empty', base);
    writeQueue(`r${n}`, { units: [unit('done', { state: 'running', agent: 'x1', startedAt: new Date().toISOString(), base }), unit('empty', { state: 'running', agent: 'x2', startedAt: new Date().toISOString(), base })] });
    const { env, calls } = fakeEnv({ agents: [{ id: 'x1', state: 'done' }, { id: 'x2', state: 'done' }] });
    const r = await tick(env);
    const q = readQueue(`r${n}`).units;
    assert.equal(q.find((u) => u.id === 'done').state, 'landed');
    assert.equal(q.find((u) => u.id === 'empty').state, 'blocked');
    assert.equal(calls.land.length, 0, 'nothing left to land');
    assert.match(r.line, /landed done/);
  });

  it('lands a finished unit the Stop hook did not land, and stops one far over budget', async () => {
    startRun();
    const base = git(repo, 'rev-parse', 'dev');
    git(repo, 'checkout', '--quiet', '-b', 'worktree-late', 'dev');
    writeFileSync(join(repo, 'g.txt'), 'x');
    git(repo, 'add', '-A');
    git(repo, 'commit', '--quiet', '-m', 'work');
    git(repo, 'checkout', '--quiet', 'main');
    git(repo, 'branch', 'worktree-slow', base);
    writeQueue(`r${n}`, {
      units: [
        unit('late', { state: 'running', agent: 'y1', startedAt: new Date().toISOString(), base }),
        unit('slow', { state: 'running', agent: 'y2', startedAt: new Date(Date.now() - 5 * 3_600_000).toISOString(), base, budgetMin: 30 }),
      ],
    });
    const { env, calls } = fakeEnv({ agents: [{ id: 'y1', state: 'working', status: 'idle' }, { id: 'y2', state: 'working', status: 'busy' }] });
    await tick(env);
    assert.deepEqual(calls.land, ['worktree-late']);
    assert.deepEqual(calls.stop, ['y1', 'y2'], 'the landed session is closed, the slow one stopped');
    const q = readQueue(`r${n}`).units;
    assert.equal(q.find((u) => u.id === 'late').state, 'landed');
    assert.equal(q.find((u) => u.id === 'slow').state, 'stalled');
  });

  it('a unit that ended its turn on a question is nudged, then settled; never left waiting', async () => {
    startRun();
    const base = git(repo, 'rev-parse', 'dev');
    git(repo, 'branch', 'worktree-asks', base);
    writeQueue(`r${n}`, { units: [unit('asks', { state: 'running', agent: 'q1', startedAt: new Date().toISOString(), base })] });
    const nudged = [];
    const blocked = [{ id: 'q1', sessionId: 'q1-session', state: 'blocked', status: 'idle' }];
    const { env, calls } = fakeEnv({ agents: blocked, nudge: (o) => (nudged.push(o.sessionId), true) });
    await tick(env);
    let u = readQueue(`r${n}`).units[0];
    assert.equal(u.state, 'running', 'nudged, not stopped as stalled');
    assert.deepEqual(nudged, ['q1-session']);
    assert.deepEqual(calls.stop, ['q1']);
    assert.equal(u.nudges, 1);
    await tick(env);
    assert.equal(nudged.length, 1, 'no second nudge inside the grace period');
    for (let i = 0; i < 2; i++) {
      writeQueue(`r${n}`, { units: [{ ...readQueue(`r${n}`).units[0], nudgedAt: new Date(Date.now() - 10 * 60_000).toISOString() }] });
      await tick(env);
    }
    u = readQueue(`r${n}`).units[0];
    assert.equal(nudged.length, 2, 'MAX_NUDGES');
    assert.equal(u.state, 'blocked', 'then settled at once as finished without a commit, not stalled');
    assert.match(u.result, /without a commit/);
  });

  it('a unit that waits for your answer in the app is left alone', async () => {
    startRun();
    const base = git(repo, 'rev-parse', 'dev');
    git(repo, 'branch', 'worktree-perm', base);
    writeQueue(`r${n}`, { units: [unit('perm', { state: 'running', agent: 'p1', startedAt: new Date().toISOString(), base })] });
    const { dropAsk, putAsk } = await import('../cli/engine/asks.mjs');
    const path = (await import('../cli/engine/state.mjs')).repos()[0].path;
    const a = putAsk({ sessionId: 's', cwd: `${path}/.claude/worktrees/perm`, tool: 'Bash', input: { command: 'x' }, waitMs: 60_000 });
    const nudged = [];
    const { env } = fakeEnv({ agents: [{ id: 'p1', sessionId: 's', state: 'blocked', waitingFor: 'permission prompt' }], nudge: (o) => (nudged.push(o.sessionId), true) });
    await tick(env);
    assert.deepEqual(nudged, []);
    dropAsk(a.id);
    await tick(env);
    assert.deepEqual(nudged, ['s'], 'its time ran out: as before');
  });

  it('a unit whose turn ended but a leftover server keeps busy: leftovers stopped, landed, session closed', async () => {
    startRun();
    const base = git(repo, 'rev-parse', 'dev');
    git(repo, 'checkout', '--quiet', '-b', 'worktree-srv', 'dev');
    writeFileSync(join(repo, 's.txt'), 'x');
    git(repo, 'add', '-A');
    git(repo, 'commit', '--quiet', '-m', 'work');
    git(repo, 'checkout', '--quiet', 'main');
    git(repo, 'branch', 'worktree-fresh', base);
    writeQueue(`r${n}`, {
      units: [
        unit('srv', { state: 'running', agent: 'z1', startedAt: new Date(Date.now() - 3 * 3_600_000).toISOString(), base }),
        unit('fresh', { state: 'running', agent: 'z2', startedAt: new Date().toISOString(), base }),
      ],
    });
    const reaped = [];
    const { env, calls } = fakeEnv({
      agents: [{ id: 'z1', state: 'working', status: 'busy' }, { id: 'z2', state: 'working', status: 'busy' }],
      turnOver: (a) => (a.id === 'z1' ? 140 : 5), // z2 ended its turn 5 min ago: may be waiting on a task
      reap: (wt, a) => (reaped.push([wt, a.id]), [4242]),
    });
    const r = await tick(env);
    const q = readQueue(`r${n}`).units;
    assert.equal(q.find((u) => u.id === 'srv').state, 'landed');
    assert.equal(q.find((u) => u.id === 'fresh').state, 'running');
    assert.deepEqual(reaped.map(([wt, id]) => [wt.endsWith(join('.claude', 'worktrees', 'srv')), id]), [[true, 'z1']]);
    assert.deepEqual(calls.stop, ['z1']);
    assert.deepEqual(calls.land, ['worktree-srv']);
    assert.match(r.line, /srv: turn over 140 min, still busy · stopped 1 leftover process/);
  });

  it('reads a turn end from the transcript tail', async () => {
    const { turnEndedAt, transcriptPath } = await import('../cli/engine/reap.mjs');
    const l = (o) => JSON.stringify(o);
    const ended = ['{"cut', l({ type: 'assistant', timestamp: '2026-12-09T06:18:01.000Z' }), l({ type: 'system', subtype: 'stop_hook_summary', timestamp: '2026-12-09T06:18:02.618Z' }), l({ type: 'system', subtype: 'turn_duration', timestamp: '2026-12-09T06:18:02.621Z' }), l({ type: 'queue-operation' })].join('\n');
    assert.equal(turnEndedAt(ended), Date.parse('2026-12-09T06:18:02.621Z'));
    const going = [l({ type: 'system', subtype: 'turn_duration', timestamp: '2026-12-09T06:00:00Z' }), l({ type: 'user', timestamp: '2026-12-09T06:05:00Z' })].join('\n');
    assert.equal(turnEndedAt(going), null);
    assert.equal(transcriptPath('/U/p/Code/d/.claude/worktrees/a-b', 's1', '/h'), '/h/.claude/projects/-U-p-Code-d--claude-worktrees-a-b/s1.jsonl');
  });

  it('stops the idle sessions of ended units once, and leaves finished or busy ones alone', async () => {
    startRun({ paused: true });
    writeQueue(`r${n}`, {
      units: [
        unit('old', { state: 'landed', agent: 'z1' }),
        unit('gone', { state: 'landed', agent: 'z2' }),
        unit('asked', { state: 'blocked', agent: 'z3' }),
        unit('own', { state: 'landed', agent: 'z4', stoppedBy: 'budget' }),
      ],
    });
    const agents = [{ id: 'z1', state: 'working', status: 'idle' }, { id: 'z2', state: 'done' }, { id: 'z3', state: 'blocked' }, { id: 'z4', state: 'working', status: 'idle' }, { id: 'zz', state: 'working', status: 'idle' }];
    const { env, calls } = fakeEnv({ agents });
    await tick(env);
    assert.deepEqual(calls.stop.sort(), ['z1', 'z3']);
    await tick(env);
    assert.deepEqual(calls.stop.sort(), ['z1', 'z3'], 'a second tick stops nothing again');
  });

  it('a session you open again after its unit ended is yours: never stopped, with or without a run', async () => {
    for (const run of [true, false]) {
      if (run) startRun({ paused: true });
      else writeRun(null);
      writeQueue(`r${n}`, { units: [unit('old', { state: 'landed', agent: 'z1' })] });
      const first = fakeEnv({ agents: [{ id: 'z1', state: 'done' }] });
      await tick(first.env);
      assert.equal(readQueue(`r${n}`).units[0].sessionStopped, true, 'remembered on disk');
      const again = fakeEnv({ agents: [{ id: 'z1', state: 'working', status: 'idle' }] });
      await tick(again.env);
      assert.deepEqual([...first.calls.stop, ...again.calls.stop], [], `run: ${run}`);
    }
  });

  it('skips a unit whose hard dependency ended without landing', async () => {
    startRun({ paused: true });
    writeQueue(`r${n}`, { units: [unit('a', { state: 'blocked' }), unit('b', { after: ['a'] }), unit('c', { after: ['~a'] })] });
    await tick(fakeEnv().env);
    const q = readQueue(`r${n}`).units;
    assert.equal(q.find((u) => u.id === 'b').state, 'skipped');
    assert.equal(q.find((u) => u.id === 'c').state, 'queued');
  });
});

const stab = await import('../plugin/lib/lanes/stabilize.mjs');
const { readState } = await import('../plugin/lib/lanes/core.mjs');
describe('tick: stall alarm', () => {
  it('width 0 with queued units is named, and an idle repo past STALL_MIN raises needs-you once an hour', async () => {
    setRepo(`r${n}`, { width: 0 });
    startRun({ startedAt: new Date(Date.now() - 2 * 3_600_000).toISOString() });
    writeQueue(`r${n}`, { units: [unit('a')] });
    const notified = [];
    const { env, calls } = fakeEnv({ notify: (kind, o) => notified.push([kind, o]) });
    const res = await tick(env);
    assert.equal(calls.launch.length, 0);
    assert.match(JSON.stringify(res.perRepo ?? res.line), /width 0/);
    assert.ok(notified.some(([k, o]) => k === 'needs-you' && /no progress/.test(o.what) && /width 0/.test(o.detail)), 'alarm names the cause');
    await tick(env);
    assert.equal(notified.filter(([k]) => k === 'needs-you').length, 1, 'at most hourly');
    setRepo(`r${n}`, { width: null });
  });
});

describe('tick: stabilize', () => {
  const realLanes = (reverts) => ({
    stabilize: (cwd) => stab.startStabilize({ cwd }),
    carry: (cwd) => stab.carryStabilize(cwd),
    unstabilize: (cwd) => stab.stopStabilize({ cwd }),
    fold: (cwd) => stab.foldStabilize({ cwd }),
    revert: async (r, lane) => (reverts.push(lane), ''),
  });
  const redStatus = (extra = {}) => {
    const sha = git(repo, 'rev-parse', 'dev');
    writeStatus(join(repo, '.git', 'gate'), { lanes: { dev: { lastRed: { sha, stage: 'e2e', at: new Date().toISOString(), cause: 'code' }, firstBad: { sha, land: 'worktree-bad' }, ...extra } } });
  };

  it('a lane red by code past afterRedMin is frozen: new units go to B, a fix unit is pinned to S, the named bad land is reverted', async () => {
    startRun({ redSince: { [`r${n}`]: { lane: 'dev', at: new Date(Date.now() - 2 * 3_600_000).toISOString() } } });
    writeQueue(`r${n}`, { units: [unit('feature')] });
    redStatus();
    const reverts = [];
    const { env, calls } = fakeEnv(realLanes(reverts));
    await tick(env);
    const state = readState(repo);
    assert.equal(state.land, 'dev2');
    assert.equal(state.stabilize.lane, 'dev');
    assert.deepEqual(reverts, ['dev'], 'the runner revert ran on S');
    const fix = calls.launch.find((c) => /^fix-/.test(c.id));
    assert.ok(fix, 'a fix unit started');
    assert.equal(state.pins[`worktree-${fix.id}`], 'dev', 'pinned to S');
    assert.match(fix.prompt, /lane `dev`/);
    assert.ok(calls.launch.some((c) => c.id === 'feature'), 'new work keeps launching (into B)');
    assert.equal(readQueue(`r${n}`).units.find((u) => u.id === fix.id).lane, 'dev');
  });

  it('a fresh red is not frozen yet, and env reds never', async () => {
    startRun();
    writeQueue(`r${n}`, { units: [] });
    redStatus();
    const { env } = fakeEnv(realLanes([]));
    await tick(env);
    assert.equal(readState(repo).land, 'dev', 'first seen now: waits afterRedMin');
    assert.ok(readRun().redSince[`r${n}`].at);
    startRun({ redSince: { [`r${n}`]: { lane: 'dev', at: new Date(Date.now() - 2 * 3_600_000).toISOString() } } });
    const sha = git(repo, 'rev-parse', 'dev');
    writeStatus(join(repo, '.git', 'gate'), { lanes: { dev: { lastRed: { sha, stage: 'e2e', at: new Date().toISOString(), cause: 'env' } } } });
    await tick(env);
    assert.equal(readState(repo).land, 'dev');
  });

  it('a red lane with nothing waiting to land is fixed in place, not frozen', async () => {
    startRun({ redSince: { [`r${n}`]: { lane: 'dev', at: new Date(Date.now() - 2 * 3_600_000).toISOString() } } });
    writeQueue(`r${n}`, { units: [] });
    redStatus();
    const { env, calls } = fakeEnv(realLanes([]));
    const res = await tick(env);
    const state = readState(repo);
    assert.equal(state.land, 'dev');
    assert.equal(state.stabilize, undefined);
    assert.match(JSON.stringify(res.perRepo), /fixing dev in place/);
    const fix = calls.launch.find((c) => /^fix-/.test(c.id));
    assert.ok(fix, 'a fix unit started');
    assert.match(fix.prompt, /lane `dev`/);
    assert.equal(readQueue(`r${n}`).units.find((u) => u.id === fix.id).lane, undefined, 'not pinned: it lands in the land lane');
  });

  it('an open stabilize with nothing new and an idle B folds: fixes go to B', async () => {
    startRun();
    writeQueue(`r${n}`, { units: [unit('fix-old', { kind: 'fix', lane: 'dev', state: 'queued' })] });
    const red = () => {
      git(repo, 'checkout', '--quiet', 'dev');
      writeFileSync(join(repo, 'red.txt'), 'red\n');
      git(repo, 'add', 'red.txt');
      git(repo, 'commit', '--quiet', '-m', 'red land');
      git(repo, 'checkout', '--quiet', 'main');
    };
    red();
    stab.startStabilize({ cwd: repo });
    const { env } = fakeEnv(realLanes([]));
    const res = await tick(env);
    const state = readState(repo);
    assert.equal(state.stabilize, undefined);
    assert.equal(state.land, 'dev2');
    assert.ok(state.retired.includes('dev'));
    assert.match(JSON.stringify(res.perRepo), /fold: nothing new lands in dev2/);
    assert.equal(readQueue(`r${n}`).units.find((u) => u.id === 'fix-old').lane, 'dev2');
  });

  it('an open stabilize keeps its split while new work waits', async () => {
    startRun();
    writeQueue(`r${n}`, { units: [unit('feature')] });
    const red = () => {
      git(repo, 'checkout', '--quiet', 'dev');
      writeFileSync(join(repo, 'red.txt'), 'red\n');
      git(repo, 'add', 'red.txt');
      git(repo, 'commit', '--quiet', '-m', 'red land');
      git(repo, 'checkout', '--quiet', 'main');
    };
    red();
    stab.startStabilize({ cwd: repo });
    const { env } = fakeEnv(realLanes([]));
    await tick(env);
    assert.equal(readState(repo).stabilize.lane, 'dev');
  });

  it('a carry conflict queues one carry unit into B instead of waiting for a person', async () => {
    startRun();
    writeQueue(`r${n}`, { units: [] });
    stab.startStabilize({ cwd: repo });
    const commitOn = (lane, text) => {
      git(repo, 'checkout', '--quiet', lane);
      writeFileSync(join(repo, 'same.txt'), text);
      git(repo, 'add', 'same.txt');
      git(repo, 'commit', '--quiet', '-m', `${lane} edit`);
      git(repo, 'checkout', '--quiet', 'main');
    };
    commitOn('dev', 'fix in S\n');
    commitOn('dev2', 'fix in B\n');
    const { env, calls } = fakeEnv(realLanes([]));
    const res = await tick(env);
    const u = readQueue(`r${n}`).units.find((x) => x.carry);
    assert.ok(u, 'a carry unit is queued');
    assert.equal(u.kind, 'fix');
    assert.equal(u.carry.from, 'dev');
    assert.equal(u.carry.into, 'dev2');
    assert.match(u.prompt, /same\.txt/);
    assert.match(JSON.stringify(res.perRepo), /carry unit/);
    assert.ok(calls.launch.some((c) => c.id === u.id), 'it launches like a fix unit');
    await tick(env);
    assert.equal(readQueue(`r${n}`).units.filter((x) => x.carry).length, 1, 'one per S head');
  });

  it('S in main ends the stabilize', async () => {
    startRun();
    writeQueue(`r${n}`, { units: [] });
    stab.startStabilize({ cwd: repo });
    git(repo, 'update-ref', 'refs/heads/main', 'dev');
    const { env } = fakeEnv(realLanes([]));
    const res = await tick(env);
    const state = readState(repo);
    assert.equal(state.stabilize, undefined);
    assert.equal(state.land, 'dev2');
    assert.ok(state.retired.includes('dev'));
    assert.match(JSON.stringify(res.perRepo), /stabilize over/);
  });
});

describe('tick: red lane and the end of a run', () => {
  it('starts one fix unit per distinct red, never two for the same red', async () => {
    startRun();
    writeQueue(`r${n}`, { units: [] });
    const sha = git(repo, 'rev-parse', 'dev');
    const gate = join(repo, '.git', 'gate');
    const red = (land) => writeStatus(gate, { lanes: { dev: { lastRed: { sha, stage: 'test', at: new Date().toISOString() }, firstBad: { sha, land } } } });
    red('worktree-bad');
    const { env, calls } = fakeEnv();
    await tick(env);
    assert.equal(calls.launch.length, 1);
    assert.match(calls.launch[0].id, /^fix-/);
    assert.match(calls.launch[0].prompt, /worktree-bad/);
    assert.equal(calls.launch[0].model, 'claude-opus-5-5');
    const done = () => {
      const q = readQueue(`r${n}`);
      for (const u of q.units) if (u.kind === 'fix') u.state = 'landed';
      writeQueue(`r${n}`, q);
    };
    done();
    await tick(env);
    assert.equal(calls.launch.length, 1, 'no second fix for the same red');
    red('worktree-worse');
    await tick(env);
    assert.equal(calls.launch.length, 2, 'a new red gets its own fix');
    assert.match(calls.launch[1].prompt, /worktree-worse/);
  });

  it('upgrades an old one-id fix record and stops at the per-run cap', async () => {
    const { MAX_RUN_FIXES } = await import('../cli/engine/tick.mjs');
    startRun({ fixes: { [`r${n}`]: 'fix-old' } });
    writeQueue(`r${n}`, { units: [] });
    const sha = git(repo, 'rev-parse', 'dev');
    const gate = join(repo, '.git', 'gate');
    const { env, calls } = fakeEnv();
    for (let i = 0; i < MAX_RUN_FIXES + 2; i++) {
      writeStatus(gate, { lanes: { dev: { lastRed: { sha, stage: 'test', at: new Date().toISOString() }, firstBad: { sha, land: `worktree-b${i}` } } } });
      await tick(env);
      const q = readQueue(`r${n}`);
      for (const u of q.units) if (u.kind === 'fix') u.state = 'landed';
      writeQueue(`r${n}`, q);
    }
    assert.equal(calls.launch.length, MAX_RUN_FIXES - 1, 'the old record counts toward the cap');
    assert.deepEqual(readRun().fixes[`r${n}`].ids[0], 'fix-old');
  });

  const revertedStatus = (entries) => {
    const sha = git(repo, 'rev-parse', 'dev');
    const at = new Date().toISOString();
    const reverted = entries.map(([branch, revert]) => ({ land: sha, branch, revert, red: sha, stage: 'test', failures: ['tests/test_x.py::test_routes'], tail: 'FAILED tests/test_x.py::test_routes - AssertionError', at }));
    writeStatus(join(repo, '.git', 'gate'), { lanes: { dev: { lastRed: { sha, stage: 'test', at, cause: 'code' }, firstBad: { sha, land: entries.at(-1)[0], reverted: entries.at(-1)[1] }, reverted } } });
  };

  it('a reverted crew land requeues its unit with what broke, and starts no fix unit', async () => {
    startRun();
    writeQueue(`r${n}`, { units: [unit('ux', { state: 'landed', result: 'in dev', endedAt: new Date().toISOString() })] });
    revertedStatus([['worktree-ux', 'b'.repeat(40)], ['worktree-topbar', 'c'.repeat(40)]]); // the second: a plain session
    const { env, calls } = fakeEnv();
    await tick(env);
    assert.equal(calls.launch.length, 1, calls.launch.map((l) => l.id).join(', '));
    assert.equal(calls.launch[0].id, 'ux');
    assert.match(calls.launch[0].prompt, /was reverted at bbbbbbbbb because the gate stage `test` failed: `tests\/test_x.py::test_routes`/);
    assert.match(calls.launch[0].prompt, /git revert --no-edit bbbbbbbbb/);
    assert.match(calls.launch[0].prompt, /FAILED tests\/test_x.py::test_routes/);
    const u = readQueue(`r${n}`).units.find((x) => x.id === 'ux');
    assert.equal(u.state, 'running');
    assert.equal(u.reverted.length, 1);
    await tick(env);
    assert.equal(calls.launch.length, 1, 'each revert is handled once');
  });

  it('a unit reverted a second time is blocked, not requeued', async () => {
    startRun();
    const first = { merge: 'a'.repeat(40), revert: 'b'.repeat(40), branch: 'worktree-ux', stage: 'test', failures: [], tail: '', at: new Date().toISOString() };
    writeQueue(`r${n}`, { units: [unit('ux', { state: 'landed', reverted: [first] })] });
    revertedStatus([['worktree-ux', 'b'.repeat(40)], ['worktree-ux', 'd'.repeat(40)]]);
    const needs = [];
    const { env, calls } = fakeEnv({ notify: (e, f) => needs.push([e, f]) });
    await tick(env);
    assert.equal(calls.launch.length, 0);
    const u = readQueue(`r${n}`).units.find((x) => x.id === 'ux');
    assert.equal(u.state, 'blocked');
    assert.match(u.result, /reverted twice/);
    assert.equal(needs[0][0], 'needs-you');
  });

  it('ends the run at green-by with a summary', async () => {
    startRun({ stopLaunchAt: new Date(Date.now() - 7_200_000).toISOString(), greenBy: new Date(Date.now() - 1000).toISOString() });
    writeQueue(`r${n}`, { units: [] });
    const r = await tick(fakeEnv().env);
    assert.equal(r.ended, true);
    assert.ok(readRun().endedAt);
    assert.ok(readFeed().some((f) => /run over/.test(f.text)));
  });

  it('phases follow the two cutoffs', () => {
    const now = new Date('2026-11-25T12:00:00Z');
    assert.equal(runPhase({ stopLaunchAt: '2026-11-25T13:00:00Z', greenBy: '2026-11-25T14:00:00Z' }, now), 'working');
    assert.equal(runPhase({ stopLaunchAt: '2026-11-25T11:00:00Z', greenBy: '2026-11-25T14:00:00Z' }, now), 'draining');
    assert.equal(runPhase({ stopLaunchAt: '2026-11-25T10:00:00Z', greenBy: '2026-11-25T11:00:00Z' }, now), 'over');
  });

  it('the summary names what changed since the last tick', () => {
    const units = [unit('a', { state: 'landed' }), unit('b', { state: 'running', model: 'claude-opus-5-5' })];
    const out = diffRepo({ units: { a: 'running', b: 'queued' }, green: 'aaaaaaa1', main: 'm1' }, { green: 'bbbbbbb2', main: 'm2', red: null, units: {} }, units);
    assert.deepEqual(out, ['landed a', 'started b (opus)', 'green aaaaaaa→bbbbbbb', 'released main → m2']);
  });
});

describe('scheduling rules', () => {
  it('edit patterns overlap by prefix and glob', () => {
    assert.ok(patternsOverlap('web/**', 'web/ui/a.js'));
    assert.ok(patternsOverlap('src/*.ts', 'src/a.ts'));
    assert.ok(!patternsOverlap('web/**', 'crates/**'));
    assert.ok(patternsOverlap('**', 'x'));
  });
  it('locks and exclusive units', () => {
    assert.equal(nextUnit([unit('a', { state: 'running', locks: ['golden'] }), unit('b', { locks: ['golden'] }), unit('c')]).unit.id, 'c');
    assert.equal(nextUnit([unit('a', { state: 'running' }), unit('x', { locks: ['exclusive'] })]).unit, null);
    assert.equal(deadUnits([unit('a', { state: 'failed' }), unit('b', { after: ['a'] })]).length, 1);
  });
  it('backlog units never launch on their own', () => {
    assert.equal(nextUnit([unit('a', { backlog: true }), unit('b')]).unit.id, 'b');
    assert.equal(nextUnit([unit('a', { backlog: true })]).unit, null);
  });
  it('disk slots', () => {
    assert.equal(diskSlots(100, 15, 12), 7);
    assert.equal(diskSlots(10, 15, 12), 0);
  });
});

describe('planner output', () => {
  it('validates, de-duplicates ids, rewrites deps and routes models', () => {
    writeQueue(`r${n}`, { units: [unit('exists'), unit('old', { state: 'queued' })] });
    const res = applyPlan(`r${n}`, repo, {
      units: [
        { id: 'Exists', plan: '/p.md', scope: 's', done: 'd', edits: ['docs/**'], after: [], tags: ['docs'] },
        { id: 'next', plan: '/p.md', scope: 's2', done: 'd', edits: [], after: ['Exists'] },
      ],
      updates: [{ id: 'old', drop: true, why: 'replaced' }],
      skipped: [{ plan: '/q.md', why: 'landed already' }],
    });
    assert.deepEqual(res.added.map((u) => u.id), ['exists-2', 'next']);
    assert.deepEqual(res.added[1].after, ['exists-2']);
    assert.deepEqual(res.added[1].locks, ['exclusive'], 'no edits named: it runs alone');
    assert.equal(res.added[0].model, 'claude-sonnet-5-5', 'docs-only work routes to sonnet');
    assert.deepEqual(res.dropped, ['old']);
  });
  it('parks backlog units, unless another unit waits for them', () => {
    writeQueue(`r${n}`, { units: [] });
    const res = applyPlan(`r${n}`, repo, {
      units: [
        { id: 'base', plan: '/p.md', scope: 's', done: 'd', edits: ['a/**'], after: [], backlog: true },
        { id: 'top', plan: '/p.md', scope: 's', done: 'd', edits: ['b/**'], after: ['base'] },
        { id: 'later', plan: '/p.md', scope: 's', done: 'd', edits: ['c/**'], after: [], backlog: true },
      ],
      updates: [],
      skipped: [],
    });
    assert.deepEqual(res.added.filter((u) => u.backlog).map((u) => u.id), ['later']);
  });
  it('reads structured output in its shapes', () => {
    const o = { units: [], updates: [], skipped: [] };
    assert.deepEqual(parseOutput(JSON.stringify({ structured_output: o })), o);
    assert.deepEqual(parseOutput(JSON.stringify({ result: `here:\n\`\`\`json\n${JSON.stringify(o)}\n\`\`\`` })), o);
    assert.throws(() => parseOutput(JSON.stringify({ is_error: true, result: 'boom' })), /boom/);
  });
});

describe('plan → repo matching', () => {
  it('prefers the repo whose session wrote the plan over one that only mentions it', async () => {
    const plans = join(tmp, 'plans');
    const projects = join(tmp, 'projects');
    mkdirSync(plans, { recursive: true });
    process.env.CREW_PLANS_DIR = plans;
    process.env.CREW_PROJECTS_DIR = projects;
    const other = makeRepo();
    const planPath = join(plans, 'big-plan.md');
    writeFileSync(planPath, '# Big plan\n');
    const write = JSON.stringify({ message: { content: [{ type: 'tool_use', id: 't', name: 'Write', input: { file_path: planPath, content: '#' } }] } });
    mkdirSync(join(projects, `${slug(repo)}--claude-worktrees-x`), { recursive: true });
    writeFileSync(join(projects, `${slug(repo)}--claude-worktrees-x`, 's1.jsonl'), `${write}\n`);
    mkdirSync(join(projects, slug(other)), { recursive: true });
    writeFileSync(join(projects, slug(other), 's2.jsonl'), `{"text":"see big-plan.md"}\n`);
    const m = await matchRepo({ path: planPath, mtime: Date.now() }, [{ name: 'mine', path: repo }, { name: 'other', path: other }]);
    assert.deepEqual(m, { repo: 'mine', how: 'transcript' });
  });
});

describe('runner', () => {
  it('is due after 5 lands, after 20 idle minutes, or on request; backs off an inconclusive head', () => {
    assert.equal(isDue({ head: 'h', count: 5, idleMin: 1 }), true);
    assert.equal(isDue({ head: 'h', count: 1, idleMin: 25 }), true);
    assert.equal(isDue({ head: 'h', count: 1, idleMin: 2 }), false);
    assert.equal(isDue({ head: 'h', count: 1, idleMin: 2 }, { requested: true }), true);
    assert.equal(isDue({ head: 'h', count: 0, idleMin: 99 }), false);
    const inc = { sha: 'h', count: 1, at: new Date().toISOString() };
    assert.equal(isDue({ head: 'h', count: 9, idleMin: 99, inconclusive: inc }), false);
    assert.equal(isDue({ head: 'h', count: 9, idleMin: 99, inconclusive: { ...inc, count: 3, at: '2020-01-01T00:00:00Z' } }), false, 'stalled after 3');
    // pending() reports an inconclusive head as count 1: retried once IDLE_MIN has passed, or on request
    const old = { ...inc, at: '2020-01-01T00:00:00Z' };
    assert.equal(isDue({ head: 'h', count: 1, idleMin: 99, inconclusive: old }), true, 'inconclusive head retried');
    assert.equal(isDue({ head: 'h', count: 1, idleMin: 99, inconclusive: inc }, { requested: true }), true, 'request retests at once');
  });
});

describe('repo plan dirs', () => {
  it('reads plans committed in the land lane, not the checkout', async () => {
    const { repoPlans } = await import('../cli/engine/match.mjs');
    const dir = makeRepo();
    git(dir, 'checkout', '--quiet', 'dev');
    mkdirSync(join(dir, 'docs', 'plans'), { recursive: true });
    writeFileSync(join(dir, 'docs', 'plans', 'p1.md'), '# Lane plan\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '--quiet', '-m', 'plan');
    git(dir, 'checkout', '--quiet', 'main');
    const got = repoPlans({ name: 'x', path: dir, project: { land: 'dev', crew: { planDirs: ['docs/plans'] } } }, Date.now() - 3_600_000);
    assert.equal(got.length, 1);
    assert.equal(got[0].title, 'Lane plan');
    assert.equal(got[0].repo, 'x');
  });
});

describe('width and auto units', () => {
  it('a repo width set with crew set wins over project.json; the run cap is the sum unless the run sets one', async () => {
    setRepo(`r${n}`, { width: 5 });
    const [r] = listRepos();
    assert.equal(r.project.crew.maxParallel, 5);
    assert.equal(runCap({}, [r, { project: { crew: { maxParallel: 3 } } }]), 8);
    assert.equal(runCap({ maxParallel: 2 }, [r]), 2);
    startRun({ maxParallel: undefined });
    writeQueue(`r${n}`, { units: ['a', 'b', 'c', 'd', 'e'].map((id) => unit(id)) });
    const { env, calls } = fakeEnv();
    await tick(env);
    assert.equal(calls.launch.length, 5, 'width 5, not the old cap of 3 or 6');
    setRepo(`r${n}`, { width: null });
    assert.equal(listRepos()[0].project.crew.maxParallel, 3);
    addRepo(repo);
    setRepo(`r${n}`, { width: 4 });
    addRepo(repo);
    assert.equal(listRepos()[0].width, 4, 're-adding keeps the settings');
  });

  it('auto plans a repo only when it is on, nothing is queued and no plan waits for it', () => {
    const now = new Date();
    const run = { id: 'r', stopLaunchAt: new Date(now.getTime() + 3_600_000).toISOString() };
    const on = { name: 'a', project: { crew: { maxParallel: 3, autoUnits: true } } };
    const off = { name: 'b', project: { crew: { maxParallel: 3 } } };
    const queues = { a: { units: [unit('x', { state: 'running' })] }, b: { units: [] } };
    const due = (extra = {}) => autoDue({ run, repos: [on, off], queues, now, ...extra }).map((r) => r.name);
    assert.deepEqual(due(), ['a']);
    assert.deepEqual(due({ queues: { a: { units: [unit('q')] } } }), [], 'something queued');
    assert.deepEqual(due({ inbox: { '/p.md': { repo: 'a', status: 'new' } } }), [], 'a plan waits in the inbox');
    assert.deepEqual(due({ inbox: { '/p.md': { repo: 'a', status: 'new', error: 'spawn ELOOP' } } }), ['a'], 'an errored plan does not block auto');    assert.deepEqual(due({ busy: new Set(['a']) }), [], 'planning already');
    assert.deepEqual(due({ auto: { a: { at: now.toISOString(), added: 2 } } }), [], 'planned a minute ago');
    assert.deepEqual(due({ auto: { a: { at: new Date(now.getTime() - 50 * 60_000).toISOString(), added: 2 } } }), ['a']);
    assert.deepEqual(due({ auto: { a: { at: new Date(now.getTime() - 99 * 60_000).toISOString(), added: 0 } } }), [], 'found nothing last time: backs off');
    assert.deepEqual(due({ auto: { a: { at: new Date(now.getTime() - 140 * 60_000).toISOString(), added: 0 } } }), ['a'], 'then asks again');
    assert.deepEqual(due({ run: { ...run, paused: true } }), []);
    assert.deepEqual(due({ run: { ...run, stopLaunchAt: new Date(now.getTime() - 1).toISOString() } }), []);
    assert.equal(autoConfig({ maxParallel: 4, autoUnits: true }).max, 8);
    assert.equal(autoConfig({ autoUnits: false }), null);
  });

  it('a tick writing its run back keeps cutoffs and pause set while it ran', () => {
    const base = { stopLaunchAt: 'a', greenBy: 'b', paused: false, finalAsked: 'x' };
    const tickCopy = { id: 'r', ...base, finalAsked: 'x', lastTickAt: 't1' };
    writeRun({ id: 'r', ...base, stopLaunchAt: 'later', greenBy: 'later2', paused: true, finalAsked: null });
    saveRun(tickCopy, base);
    const r = readRun();
    assert.equal(r.stopLaunchAt, 'later');
    assert.equal(r.greenBy, 'later2');
    assert.equal(r.paused, true);
    assert.equal(r.finalAsked, null, 'cutoffs clearing the final ask wins');
    assert.equal(r.lastTickAt, 't1', 'the tick\'s own fields are written');
    const own = { id: 'r', ...base, finalAsked: 'y' };
    writeRun({ id: 'r', ...base });
    saveRun(own, base);
    assert.equal(readRun().finalAsked, 'y', 'a field only the tick changed is the tick\'s');
  });

  it('auto records belong to one run; the prompt carries sources and command output', () => {
    noteAuto('run1', 'a', { at: 'x', added: 1 });
    assert.deepEqual(readAuto('run1'), { a: { at: 'x', added: 1 } });
    assert.deepEqual(readAuto('run2'), {});
    const r = { name: 'a', path: repo, project: { crew: { maxParallel: 2, autoUnits: { sources: ['open gaps: docs/gaps.md'], commands: [['echo', 'gap-1']] } } } };
    const ctx = autoContext(r);
    assert.equal(ctx.outputs[0].out, 'gap-1');
    const p = plannerPrompt({ repoName: 'a', plans: [], queue: { units: [] }, lane: 'dev', laneLog: '', auto: ctx });
    assert.match(p, /No plan was given/);
    assert.match(p, /open gaps: docs\/gaps\.md/);
    assert.match(p, /gap-1/);
    assert.match(p, /at most 4 units/);
    assert.doesNotMatch(p, /Read these plans/);
    const res = applyPlan('a', repo, { units: [1, 2, 3].map((i) => ({ id: `u${i}`, plan: 'auto', scope: 's', done: 'd', edits: [`x${i}/**`], after: [] })), updates: [], skipped: [] }, { max: 2, auto: true });
    assert.equal(res.added.length, 2);
    assert.ok(res.added.every((u) => u.auto));
  });
});

describe('first debug', () => {
  it('reads the head state from the gate status', () => {
    assert.equal(gfm.greenState('h', { lastGreen: { sha: 'h' } }), 'green');
    assert.equal(gfm.greenState('h', { lastGreen: { sha: 'old' }, running: { sha: 'h' } }), 'testing');
    assert.equal(gfm.greenState('h', { lastRun: { sha: 'h', ok: false } }), 'red');
    assert.equal(gfm.greenState('h', { lastGreen: { sha: 'old' } }), 'untested');
  });

  it('holds every unit but fix units until the lane is green, asks for a test once, then lets go', async () => {
    startRun({ greenFirst: [`r${n}`] });
    writeQueue(`r${n}`, { units: [unit('a'), unit('fx', { kind: 'fix' })] });
    const asked = [];
    const { env, calls } = fakeEnv({ requestTest: (name, o) => asked.push([name, o.reason]) });
    await tick(env);
    assert.deepEqual(calls.launch.map((l) => l.id), ['fx'], 'only the fix unit launches');
    assert.deepEqual(asked, [[`r${n}`, 'green-first']]);
    await tick(env);
    assert.equal(asked.length, 1, 'asked once');
    const { writeStatus } = await import('../plugin/lib/lanes/gate.mjs');
    const { repo: repoOf } = await import('../plugin/lib/lanes/core.mjs');
    const head = git(repo, 'rev-parse', 'dev');
    writeStatus(repoOf(repo).gate, { lanes: { dev: { lastGreen: { sha: head, at: new Date().toISOString() } } } });
    const r = await tick(env);
    assert.ok(readRun().greenAt[`r${n}`]);
    assert.match(r.line, /first debug: dev is green/);
    assert.ok(calls.launch.some((l) => l.id === 'a'), 'the held unit starts');
  });

  it('a watch is due every 15 minutes while held; code vets the advice', () => {
    const now = new Date();
    const ago = (m) => new Date(now.getTime() - m * 60_000).toISOString();
    const run = { id: 'w', startedAt: ago(20), greenFirst: ['a'] };
    const repos = [{ name: 'a' }, { name: 'b' }];
    assert.deepEqual(gfm.watchDue({ run, repos, now }).map((r) => r.name), ['a']);
    assert.deepEqual(gfm.watchDue({ run, repos, now, watch: { a: { at: ago(5) } } }), []);
    assert.deepEqual(gfm.watchDue({ run: { ...run, greenAt: { a: ago(1) } }, repos, now }), []);
    assert.deepEqual(gfm.watchDue({ run, repos, now, watch: { a: { at: ago(30), gaveUp: true } } }), []);
    const ctx = { repo: 'a', state: 'red', gate: { lastRed: { sha: 'h', stage: 'test' } }, runner: { current: null }, fixes: [] };
    assert.equal(gfm.vetVerdict({ action: 'fix' }, ctx).action, 'fix');
    assert.equal(gfm.vetVerdict({ action: 'fix' }, { ...ctx, fixes: [{ state: 'running' }] }).action, 'wait');
    assert.equal(gfm.vetVerdict({ action: 'fix' }, { ...ctx, fixes: [1, 2, 3].map(() => ({ state: 'blocked' })) }).action, 'wait');
    assert.equal(gfm.vetVerdict({ action: 'fix' }, { ...ctx, state: 'testing' }).action, 'wait');
    assert.equal(gfm.vetVerdict({ action: 'retest' }, { ...ctx, runner: { current: { repo: 'a' } } }).action, 'wait');
    assert.equal(gfm.vetVerdict({ action: 'give-up' }, ctx, { n: 0 }).action, 'wait');
    assert.equal(gfm.vetVerdict({ action: 'give-up' }, ctx, { n: 2 }).action, 'give-up');
  });

  it('a watch on a red head queues one fix unit and records the verdict', async () => {
    const { writeStatus } = await import('../plugin/lib/lanes/gate.mjs');
    const { repo: repoOf } = await import('../plugin/lib/lanes/core.mjs');
    const head = git(repo, 'rev-parse', 'dev');
    writeStatus(repoOf(repo).gate, { lanes: { dev: { lastRun: { sha: head, ok: false }, lastRed: { sha: head, stage: 'test', at: new Date().toISOString() } } } });
    writeQueue(`r${n}`, { units: [] });
    const [r] = listRepos();
    let seen = '';
    const ask = async (prompt) => ((seen = prompt), { verdict: 'failing', why: 'test_x fails', action: 'fix', focus: 'test_x' });
    const v = await gfm.watchOnce(r, { runId: 'w1', queue: readQueue(`r${n}`), ask });
    assert.equal(v.action, 'fix');
    assert.match(seen, /state: red/);
    const q = readQueue(`r${n}`).units;
    assert.equal(q.length, 1);
    assert.equal(q[0].kind, 'fix');
    assert.ok(q[0].greenFirst);
    assert.match(q[0].prompt, /test_x/);
    assert.equal(gfm.readWatch('w1')[`r${n}`].n, 1);
  });
});

describe('go-live review', () => {
  const repoRow = (name, crew = {}, extra = {}) => ({ name, project: { crew: { maxParallel: 3, floorGB: 15, unitDiskGB: 3, ...crew } }, ...extra });
  it('blocks on no work anywhere and on doctor failures; asks for go anyway then', () => {
    const snap = { runner: { alive: true }, repos: [{ name: 'a', lane: 'dev', counts: {}, gate: {} }] };
    const rows = preflight({ repos: [repoRow('a')], snap, disk: { free: 200, floor: 15 } });
    assert.ok(rows.some((r) => r.level === 'fail' && /no work/.test(r.what)));
    assert.equal(goWord(rows), 'go anyway');
    const ok = preflight({ repos: [repoRow('a')], snap, green: new Set(['a']), disk: { free: 200, floor: 15 } });
    assert.equal(goWord(ok), 'go');
    assert.ok(ok.some((r) => r.what === 'first debug'));
    const auto = preflight({ repos: [repoRow('a', { autoUnits: true })], snap, doctor: [{ level: 'FAIL', what: 'plugin missing' }] });
    assert.ok(auto.some((r) => r.level === 'fail' && r.what === 'plugin missing'));
    assert.ok(!auto.some((r) => /no work/.test(r.what)));
  });
});

describe('token saver', () => {
  const opusHigh = (rule, extra = {}) => ({ id: 'x', model: 'claude-opus-5-5', effort: 'high', budgetMin: 40, routing: `${rule}: why`, ...extra });
  it('off leaves units as routed', () => {
    assert.deepEqual(saverPolicy(opusHigh('bugfix'), 'off'), opusHigh('bugfix'));
  });
  it('smart: cheap routes to Sonnet medium, Opus capped at medium except architecture and caution', () => {
    assert.deepEqual(['ui', 'tests', 'mechanical'].map((r) => saverPolicy(opusHigh(r), 'smart')).map((u) => [u.model, u.effort, u.budgetMin]), Array(3).fill(['claude-sonnet-5-5', 'medium', 40]));
    const b = saverPolicy(opusHigh('bugfix'), 'smart');
    assert.deepEqual([b.model, b.effort], ['claude-opus-5-5', 'medium']);
    for (const r of ['architecture', 'caution']) assert.equal(saverPolicy(opusHigh(r), 'smart').effort, 'high');
  });
  it('strict: Sonnet medium and 30% less budget, repo default when the unit has none; re-applying is stable and off restores', () => {
    const u = saverPolicy(opusHigh('architecture'), 'strict');
    assert.deepEqual([u.model, u.effort, u.budgetMin], ['claude-sonnet-5-5', 'medium', 28]);
    saverPolicy(u, 'strict');
    assert.equal(u.budgetMin, 28, 'a relaunch does not cut again');
    saverPolicy(u, 'off');
    assert.deepEqual([u.model, u.effort, u.budgetMin, u.saverFrom], ['claude-opus-5-5', 'high', 40, undefined]);
    const d = saverPolicy(opusHigh('bugfix', { budgetMin: undefined }), 'strict', { budgetMin: 50 });
    assert.equal(d.budgetMin, 35);
    saverPolicy(d, 'off');
    assert.ok(!('budgetMin' in d));
  });
  it('pinned units are left alone in every mode', () => {
    for (const m of ['smart', 'strict']) assert.deepEqual(saverPolicy(opusHigh('ui', { pin: true }), m), opusHigh('ui', { pin: true }));
  });
  it('mode: smart by itself at 80% weekly usage when off; retry caps drop by one', () => {
    assert.deepEqual(saverMode('off', { sevenDay: 82 }), { setting: 'off', effective: 'smart', auto: true, sevenDay: 82 });
    assert.deepEqual(saverMode(undefined, null), { setting: 'off', effective: 'off', auto: false, sevenDay: null });
    assert.equal(saverMode('strict', { sevenDay: 90 }).effective, 'strict');
    assert.deepEqual([retryCap('flagged'), retryCap('x'), retryCap('flagged', 'smart'), retryCap('x', 'strict')], [2, 3, 1, 2]);
  });
  it('tick launches with the saver mode of the moment', async () => {
    startRun();
    writeQueue(`r${n}`, { units: [unit('a', { model: 'claude-opus-5-5', effort: 'high', budgetMin: 40, routing: 'bugfix: x' })] });
    const { env, calls } = fakeEnv({ saver: () => 'strict' });
    await tick(env);
    assert.deepEqual([calls.launch[0].model, calls.launch[0].effort], ['claude-sonnet-5-5', 'medium']);
    assert.equal(readQueue(`r${n}`).units[0].budgetMin, 28);
  });
});

describe('tokens', () => {
  it('usageOf sums message.usage across JSONL lines, once per answer, skipping bad lines', async () => {
    const { usageOf, repoTokens } = await import('../cli/engine/tokens.mjs');
    const u = (id, i, o, cr, cw) => JSON.stringify({ type: 'assistant', message: { id, usage: { input_tokens: i, output_tokens: o, cache_read_input_tokens: cr, cache_creation_input_tokens: cw } } });
    const text = [
      JSON.stringify({ type: 'user', message: { content: 'hi' } }),
      u('a', 10, 5, 100, 20),
      u('a', 10, 5, 100, 20), // a second content block of the same answer
      '{not json',
      u('b', 3, 7, 50, 0),
      '',
    ].join('\n');
    assert.deepEqual(usageOf(text), { in: 13, out: 12, cacheRead: 150, cacheWrite: 20 });
    assert.deepEqual(usageOf(''), { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 });
    const now = Date.parse('2026-12-17T12:00:00');
    const t = repoTokens(
      [
        { id: 'x', scope: 'a', state: 'landed', endedAt: new Date(now - 3600_000).toISOString(), tokens: { in: 10, out: 10, cacheRead: 80, cacheWrite: 10 } },
        { id: 'y', scope: 'b', state: 'blocked', endedAt: new Date(now - 3 * 86_400_000).toISOString(), tokens: { in: 5, out: 5, cacheRead: 0, cacheWrite: 0 } },
        { id: 'z', state: 'landed', endedAt: new Date(now - 9 * 86_400_000).toISOString(), tokens: { in: 999, out: 0, cacheRead: 0, cacheWrite: 0 } },
      ],
      now,
    );
    assert.equal(t.today.in, 10);
    assert.equal(t.week.in, 15);
    assert.deepEqual(t.top.map((x) => [x.id, x.total, x.landed]), [['x', 110, true], ['y', 10, false]]);
    assert.equal(t.wasted, 10);
    assert.equal(t.cacheHit, 80 / 105);
  });
});

describe('successors and queue order', () => {
  const us = [
    { id: 'a', state: 'queued', after: [] },
    { id: 'b', state: 'queued', after: ['a'] },
    { id: 'c', state: 'queued', after: ['~a', 'b'] },
    { id: 'g', state: 'queued', runner: 'antigravity', after: [] },
  ];
  it('lists units whose after names the id, soft or hard', () => {
    assert.deepEqual(successors(us, 'a').map((u) => u.id), ['b', 'c']);
    assert.deepEqual(successors(us, 'c'), []);
  });
  it('orderOf gives position among Claude units and out-of-order deps', async () => {
    const { orderOf } = await import('../cli/ui/work.mjs');
    const o = orderOf(us[2], us);
    assert.equal(o.pos, 3);
    assert.equal(o.of, 3);
    assert.deepEqual(o.before.map((x) => x.id), ['a', 'b']);
    assert.equal(orderOf(us[3], us).pos, null);
    const swapped = [us[1], us[0], us[2]];
    assert.deepEqual(orderOf(swapped[0], swapped).outOfOrder.map((x) => x.id), ['a']);
  });
});

describe('done-conditions name no suite runs', () => {
  it('drops suite and full-build clauses, keeps behaviour and single tests', async () => {
    const { suiteFree } = await import('../cli/engine/planner.mjs');
    const { unitPrompt } = await import('../cli/engine/prompt.mjs');
    assert.equal(
      suiteFree('`cargo test --profile ci -p sim-core --lib layering_tests` passes and fails when an upward import is added on purpose; verify.mjs --all passes.'),
      '`cargo test --profile ci -p sim-core --lib layering_tests` passes and fails when an upward import is added on purpose; build checks pass.',
    );
    assert.equal(suiteFree('verify.mjs --all passes, `node scripts/test.mjs --suite web/unit` passes, golden.txt is unchanged'), 'golden.txt is unchanged; build checks pass.');
    assert.equal(suiteFree('all suites pass'), 'the scope above works and the build checks pass.');
    assert.equal(suiteFree('the drawer shows links'), 'the drawer shows links');
    const p = unitPrompt({ repoName: 'r', lane: 'dev', unit: { id: 'u', scope: 's', done: 'x works; `pnpm test` passes.' } });
    assert.match(p, /Done when: x works; build checks pass\.\n/);
    assert.doesNotMatch(p, /pnpm test/);
    const i = unitPrompt({ repoName: 'r', lane: 'dev', unit: { id: 'integrate-x', scope: 's', done: '`pnpm test` passes' } });
    assert.match(i, /pnpm test/, 'the integration unit is there to run them');
  });

  it('a new worktree caps its session\'s builds without showing up as a change', () => {
    const hook = join(import.meta.dirname, '..', 'plugin', 'hooks', 'worktree-create.mjs');
    const path = execFileSync(process.execPath, [hook], { cwd: repo, input: JSON.stringify({ cwd: repo, name: 'capped' }), encoding: 'utf8' }).trim();
    const env = JSON.parse(readFileSync(join(path, '.claude', 'settings.local.json'), 'utf8')).env;
    assert.ok(Number(env.CREW_JOBS) >= 1);
    assert.equal(git(path, 'status', '--porcelain'), '', 'an untracked file would block the land');
  });

  it('gives a session half the cores for its builds by default', async () => {
    const { cores, sessionJobs } = await import('../plugin/lib/governor.mjs');
    assert.equal(sessionJobs(), Math.max(1, Math.floor(cores() / 2)));
    assert.equal(sessionJobs(3), Math.min(cores(), 3));
    assert.equal(sessionJobs('junk'), Math.max(1, Math.floor(cores() / 2)));
  });
});

describe('tests off and force mode', () => {
  it('first debug holds nothing while the project\'s tests are off', async () => {
    startRun({ greenFirst: [`r${n}`] });
    writeQueue(`r${n}`, { units: [unit('a')] });
    const asked = [];
    const { env, calls } = fakeEnv({ testsPaused: () => true, requestTest: (name) => asked.push(name) });
    const r = await tick(env);
    assert.deepEqual(calls.launch.map((l) => l.id), ['a']);
    assert.deepEqual(asked, [], 'no test asked: the tests are off');
    assert.equal(r.perRepo[`r${n}`].includes('first debug skipped: tests are off'), true);
  });

  it('force: fix units first, then the whole queue past every test hold; a test after each land; one major fix; then off', async () => {
    startRun({ greenFirst: [`r${n}`] });
    const name = `r${n}`;
    let force = { since: new Date(Date.now() - 60_000).toISOString(), by: 'you' };
    const asked = [];
    const { env, calls } = fakeEnv({
      forcing: () => force,
      setForce: (_, rec) => (force = rec ? { ...force, ...rec } : null),
      requestTest: (x, o) => asked.push([x, o.reason]),
    });
    writeQueue(name, { units: [unit('fx', { kind: 'fix', state: 'running', agent: 'f1', startedAt: new Date().toISOString() }), unit('a'), unit('b')] });
    env.agents = () => [{ id: 'f1', state: 'busy' }];
    await tick(env);
    assert.deepEqual(calls.launch.map((l) => l.id), [], 'a and b wait for the open fix unit');
    // the fix unit lands
    const q = readQueue(name);
    Object.assign(q.units[0], { state: 'landed', endedAt: new Date().toISOString() });
    writeQueue(name, q);
    env.agents = () => [];
    await tick(env);
    assert.deepEqual(calls.launch.map((l) => l.id), ['a', 'b'], 'green-first does not hold them in force mode');
    assert.deepEqual(asked.map((x) => x[1]), ['force: fx landed']);
    // both land: one test asked, then the major fix is queued and started
    const q2 = readQueue(name);
    for (const u of q2.units) if (u.state === 'running') Object.assign(u, { state: 'landed', endedAt: new Date().toISOString() });
    writeQueue(name, q2);
    await tick(env);
    assert.match(asked.at(-1)[1], /force: (a, b|b, a) landed/);
    const major = readQueue(name).units.find((u) => u.force);
    assert.ok(major, 'the major fix is queued');
    assert.equal(major.kind, 'fix');
    assert.equal(major.first, true);
    assert.equal(major.budgetMin, 120);
    assert.match(major.prompt, /make `dev` green/);
    assert.equal(force.finalFix, major.id);
    assert.ok(calls.launch.some((l) => l.id === major.id), 'and started');
    // it ends: force mode is over
    const q3 = readQueue(name);
    Object.assign(q3.units.find((u) => u.id === major.id), { state: 'landed', endedAt: new Date().toISOString() });
    writeQueue(name, q3);
    await tick(env);
    assert.equal(force, null);
    assert.ok(readFeed().some((l) => l.text.includes(`force mode over: the major fix ${major.id} landed`)));
  });

  it('force: an empty queue with nothing landed queues no fix', async () => {
    startRun();
    let force = { since: new Date().toISOString() };
    const { env } = fakeEnv({ forcing: () => force, setForce: (_, rec) => (force = rec ? { ...force, ...rec } : null) });
    writeQueue(`r${n}`, { units: [] });
    await tick(env);
    assert.equal(readQueue(`r${n}`).units.length, 0);
    assert.equal(force.finalFix, undefined);
  });
});
