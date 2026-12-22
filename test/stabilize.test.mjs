// Stabilize: the red land lane is frozen as S (fixes, reverts), a build lane B takes the new lands,
// S's changes are carried into B, the runner gates S first and its release ends the stabilize.
// Throwaway repos and a throwaway CREW_HOME only.

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

const home = mkdtempSync(join(tmpdir(), 'crew-stabilize-'));
process.env.CREW_HOME = join(home, 'home');
process.env.LANES_NO_NOTIFY = '1';

const { isAncestor, readState, rev, updateState } = await import('../plugin/lib/lanes/core.mjs');
const { land } = await import('../plugin/lib/lanes/land.mjs');
const { runGate, updateLane } = await import('../plugin/lib/lanes/gate.mjs');
const { normalize } = await import('../plugin/lib/lanes/project.mjs');
const { carryStabilize, fixLane, foldStabilize, idleB, nextLane, stabilized, stabilizing, startStabilize, stopStabilize } = await import('../plugin/lib/lanes/stabilize.mjs');
const { readStatus } = await import('../plugin/lib/lanes/gate.mjs');
const { dueLanes, gateLane } = await import('../cli/runner/runner.mjs');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
let tmp;
beforeEach(() => {
  tmp = mkdtempSync(join(home, 't-'));
});

function initRepo(name, project = { land: 'dev', checks: { gate: [] } }) {
  const dir = join(tmp, name);
  mkdirSync(join(dir, '.claude'), { recursive: true });
  git(dir, 'init', '--quiet', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  writeFileSync(join(dir, '.gitignore'), '.claude/worktrees/\n');
  writeFileSync(join(dir, '.claude', 'project.json'), JSON.stringify(project));
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', 'root');
  git(dir, 'branch', 'dev');
  return dir;
}
/** A branch off `from` with one commit writing `file`; leaves the checkout on main. */
function branch(dir, name, from, file, text = `${name}\n`) {
  git(dir, 'checkout', '--quiet', '-b', name, from);
  writeFileSync(join(dir, file), text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', name);
  git(dir, 'checkout', '--quiet', 'main');
  return name;
}
const landed = (dir, b, into) => land({ cwd: dir, branch: b, into, tests: false, guards: false, push: false });

describe('stabilize lanes', () => {
  it('names the next lane after the land lane', () => {
    const dir = initRepo('names');
    assert.equal(nextLane(dir, 'dev'), 'dev2');
    git(dir, 'branch', 'dev2');
    assert.equal(nextLane(dir, 'dev'), 'dev3');
    assert.equal(nextLane(dir, 'dev4'), 'dev5');
  });

  it('freezes the land lane as S and forks B from its head as the new land lane', () => {
    const dir = initRepo('start');
    assert.equal(landed(dir, branch(dir, 'worktree-red', 'dev', 'red.txt'), 'dev').result, 'landed');
    const head = rev(dir, 'refs/heads/dev');
    const res = startStabilize({ cwd: dir, by: 'test' });
    assert.equal(res.result, 'started');
    assert.deepEqual({ lane: res.lane, into: res.into }, { lane: 'dev', into: 'dev2' });
    const state = readState(dir);
    assert.equal(state.land, 'dev2');
    assert.equal(rev(dir, 'refs/heads/dev2'), head, 'B starts at S head: it has everything');
    assert.equal(state.predecessors.dev2, 'dev');
    assert.equal(stabilizing(state).lane, 'dev');
    assert.equal(fixLane(state), 'dev');
    assert.equal(startStabilize({ cwd: dir }).result, 'already');
  });

  it('a land into B first carries what landed in S (a fix), and a pinned fix lands in S', () => {
    const dir = initRepo('carry');
    landed(dir, branch(dir, 'worktree-red', 'dev', 'red.txt'), 'dev');
    startStabilize({ cwd: dir });
    // the fix branches from S (its pin) and lands there
    updateState(dir, (s) => ({ ...s, pins: { ...s.pins, 'worktree-fix-1': 'dev' } }));
    assert.equal(landed(dir, branch(dir, 'worktree-fix-1', 'dev', 'fix.txt'), 'dev').result, 'landed');
    assert.equal(isAncestor(dir, 'worktree-fix-1', 'dev2'), false);
    // a new unit lands in B: the fix comes along first instead of a lane-behind refusal
    const r = landed(dir, branch(dir, 'worktree-new', 'dev2', 'new.txt'), 'dev2');
    assert.equal(r.result, 'landed', r.why);
    assert.equal(isAncestor(dir, 'worktree-fix-1', 'dev2'), true, 'the fix is in B');
    assert.equal(isAncestor(dir, 'worktree-new', 'dev'), false, 'S stays frozen');
    assert.equal(carryStabilize(dir).result, 'nothing');
  });

  it('the tick-side carry moves a revert in S into B', () => {
    const dir = initRepo('carry2');
    landed(dir, branch(dir, 'worktree-red', 'dev', 'red.txt'), 'dev');
    startStabilize({ cwd: dir });
    landed(dir, branch(dir, 'worktree-b1', 'dev2', 'b1.txt'), 'dev2');
    git(dir, 'checkout', '--quiet', 'dev');
    git(dir, 'revert', '--no-edit', '-m', '1', 'dev');
    git(dir, 'checkout', '--quiet', 'main');
    const c = carryStabilize(dir);
    assert.equal(c.result, 'carried');
    assert.equal(git(dir, 'ls-tree', '--name-only', 'dev2').includes('red.txt'), false, 'the revert reached B');
    assert.equal(git(dir, 'ls-tree', '--name-only', 'dev2').includes('b1.txt'), true, 'B keeps its own lands');
  });

  it('the runner gates S first (even though B contains it), sends crew requests there and leaves B alone', () => {
    const dir = initRepo('due');
    landed(dir, branch(dir, 'worktree-red', 'dev', 'red.txt'), 'dev');
    startStabilize({ cwd: dir });
    for (let i = 0; i < 6; i++) landed(dir, branch(dir, `worktree-b${i}`, 'dev2', `b${i}.txt`), 'dev2');
    const due = dueLanes({ repos: [{ name: 'due', path: dir }], requests: { due: true } });
    assert.deepEqual(due.map((d) => [d.lane, d.requested]), [['dev', true]]);
  });

  it('a green S releases (auto) and ends the stabilize: S retired, B stays the land lane', async () => {
    const dir = initRepo('release', { land: 'dev', checks: { gate: [{ name: 'ok', cmd: ['true'] }] } });
    landed(dir, branch(dir, 'worktree-red', 'dev', 'red.txt'), 'dev');
    assert.equal((await runGate({ cwd: dir, lane: 'dev', sha: rev(dir, 'refs/heads/main') })).ok, true);
    updateLane(join(dir, '.git', 'gate'), 'dev', (l) => ({ ...l, lastGreen: { sha: rev(dir, 'refs/heads/main'), at: new Date(0).toISOString() } }));
    startStabilize({ cwd: dir });
    landed(dir, branch(dir, 'worktree-b1', 'dev2', 'b1.txt'), 'dev2');
    updateState(dir, (s) => ({ ...s, release: { ...s.release, mode: 'auto' } }));
    const head = rev(dir, 'refs/heads/dev');
    const line = await gateLane({ name: 'release', path: dir }, 'dev', { head });
    assert.match(line, /green · release released/, line);
    assert.match(line, /stabilize over/, line);
    assert.equal(rev(dir, 'refs/heads/main'), head);
    const state = readState(dir);
    assert.equal(stabilizing(state), null);
    assert.equal(state.land, 'dev2');
    assert.ok(state.retired.includes('dev'));
    assert.equal(stabilized(dir, state), false, 'nothing open any more');
  });

  it('stopping by hand keeps S live and drops its pins', () => {
    const dir = initRepo('stop');
    startStabilize({ cwd: dir });
    updateState(dir, (s) => ({ ...s, pins: { ...s.pins, 'worktree-fix-1': 'dev', 'worktree-other': 'dev9' } }));
    const res = stopStabilize({ cwd: dir, retire: false });
    assert.equal(res.result, 'stopped');
    const state = readState(dir);
    assert.deepEqual(state.pins, { 'worktree-other': 'dev9' });
    assert.equal(state.retired.includes('dev'), false);
    assert.equal(stopStabilize({ cwd: dir }).result, 'none');
  });

  it('folds back when B holds nothing of its own: S retired, fixes and pins go to B, the gate record carries over', () => {
    const dir = initRepo('fold');
    landed(dir, branch(dir, 'worktree-red', 'dev', 'red.txt'), 'dev');
    startStabilize({ cwd: dir });
    landed(dir, branch(dir, 'worktree-fix-1', 'dev', 'fix1.txt'), 'dev'); // a fix in S, not yet carried
    const sHead = rev(dir, 'refs/heads/dev');
    updateLane(join(dir, '.git', 'gate'), 'dev', () => ({ lastRed: { sha: sHead, stage: 'e2e', at: new Date().toISOString(), cause: 'code' }, firstBad: { sha: sHead, land: 'worktree-red' } }));
    updateState(dir, (s) => ({ ...s, pins: { ...s.pins, 'worktree-fix-2': 'dev', 'worktree-other': 'dev9' } }));
    assert.equal(idleB(dir), true, 'B has only what S has');
    const res = foldStabilize({ cwd: dir });
    assert.equal(res.result, 'folded');
    const state = readState(dir);
    assert.equal(stabilizing(state), null);
    assert.equal(state.land, 'dev2');
    assert.equal(fixLane(state), 'dev2', 'fixes now go to the newest lane');
    assert.ok(state.retired.includes('dev'));
    assert.deepEqual(state.pins, { 'worktree-fix-2': 'dev2', 'worktree-other': 'dev9' });
    assert.ok(isAncestor(dir, sHead, 'refs/heads/dev2'), "S's fix carried into B");
    const g = readStatus(join(dir, '.git', 'gate')).lanes.dev2;
    assert.equal(g.lastRed.sha, rev(dir, 'refs/heads/dev2'), 'the red verdict reads as B head (same tree)');
    assert.equal(g.firstBad.land, 'worktree-red');
    assert.equal(foldStabilize({ cwd: dir }).result, 'none');
  });

  it('does not fold while B has work of its own', () => {
    const dir = initRepo('nofold');
    landed(dir, branch(dir, 'worktree-red', 'dev', 'red.txt'), 'dev');
    startStabilize({ cwd: dir });
    landed(dir, branch(dir, 'worktree-b1', 'dev2', 'b1.txt'), 'dev2');
    assert.equal(idleB(dir), false);
    assert.equal(foldStabilize({ cwd: dir }).result, 'not-idle');
    assert.equal(readState(dir).land, 'dev2');
    assert.equal(stabilizing(readState(dir)).lane, 'dev');
  });

  it('a pinned branch gets its worktree from its own lane (WorktreeCreate)', () => {
    const dir = initRepo('wt');
    landed(dir, branch(dir, 'worktree-red', 'dev', 'red.txt'), 'dev');
    startStabilize({ cwd: dir });
    landed(dir, branch(dir, 'worktree-b1', 'dev2', 'b1.txt'), 'dev2');
    updateState(dir, (s) => ({ ...s, pins: { ...s.pins, 'worktree-fix-9': 'dev' } }));
    const hook = join(import.meta.dirname, '..', 'plugin', 'hooks', 'worktree-create.mjs');
    const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ cwd: dir, name: 'fix-9' }), encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(rev(dir, 'refs/heads/worktree-fix-9'), rev(dir, 'refs/heads/dev'), 'branched from S, not B');
  });
});

describe('crew.stabilize in project.json', () => {
  it('defaults to 60 min, takes minutes, an object, true or false', () => {
    assert.deepEqual(normalize({}).crew.stabilize, { afterRedMin: 60 });
    assert.deepEqual(normalize({ crew: { stabilize: 30 } }).crew.stabilize, { afterRedMin: 30 });
    assert.deepEqual(normalize({ crew: { stabilize: { afterRedMin: 15 } } }).crew.stabilize, { afterRedMin: 15 });
    assert.deepEqual(normalize({ crew: { stabilize: true } }).crew.stabilize, { afterRedMin: 60 });
    assert.equal(normalize({ crew: { stabilize: false } }).crew.stabilize, false);
  });
});
