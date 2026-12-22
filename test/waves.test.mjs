// Waves: numbered batches of work, each on its own branch. A close is the stabilize split, so these tests
// check the numbering and the lifecycle on top of it, and the tick's rules (launch, close when done).
// Throwaway repos and a throwaway CREW_HOME only.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

const home = mkdtempSync(join(tmpdir(), 'crew-waves-'));
process.env.CREW_HOME = join(home, 'home');
process.env.LANES_NO_NOTIFY = '1';

const { readState, rev, updateState } = await import('../plugin/lib/lanes/core.mjs');
const { land } = await import('../plugin/lib/lanes/land.mjs');
const { normalize } = await import('../plugin/lib/lanes/project.mjs');
const { stabilizing, stopStabilize, foldStabilize } = await import('../plugin/lib/lanes/stabilize.mjs');
const { closeWave, planWave, reconcile, syncWaves, waveLane } = await import('../plugin/lib/lanes/waves.mjs');
const { laterWave, waveStep } = await import('../cli/engine/tick.mjs');
const state = await import('../cli/engine/state.mjs');
const { control } = await import('../cli/control.mjs');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
let tmp;
beforeEach(() => {
  tmp = mkdtempSync(join(home, 't-'));
});

function initRepo(name) {
  const dir = join(tmp, name);
  mkdirSync(join(dir, '.claude'), { recursive: true });
  git(dir, 'init', '--quiet', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  writeFileSync(join(dir, '.gitignore'), '.claude/worktrees/\n');
  writeFileSync(join(dir, '.claude', 'project.json'), JSON.stringify({ land: 'dev', checks: { gate: [] }, crew: { waves: true } }));
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', 'root');
  git(dir, 'branch', 'dev');
  return dir;
}
function branch(dir, name, from, file) {
  git(dir, 'checkout', '--quiet', '-b', name, from);
  writeFileSync(join(dir, file), `${name}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', name);
  git(dir, 'checkout', '--quiet', 'main');
  return name;
}
const landed = (dir, b, into) => land({ cwd: dir, branch: b, into, tests: false, guards: false, push: false });
const brief = (list) => list.map((w) => [w.n, w.state, w.lane ?? null]);

describe('waves', () => {
  it('reads the settings: off unless asked, closing when done by default', () => {
    assert.equal(normalize({}).crew.waves, false);
    assert.deepEqual(normalize({ crew: { waves: true } }).crew.waves, { closeWhenDone: true });
    assert.deepEqual(normalize({ crew: { waves: { closeWhenDone: false } } }).crew.waves, { closeWhenDone: false });
  });

  it('adopts the land lane as wave 1, and an open stabilize as waves 1 (closed) and 2 (open)', () => {
    assert.deepEqual(brief(reconcile({ land: 'dev', lanes: ['dev'], retired: [] })), [[1, 'open', 'dev']]);
    const split = { land: 'dev2', lanes: ['dev', 'dev2'], retired: [], stabilize: { lane: 'dev', into: 'dev2', since: 't', by: 'crew' } };
    assert.deepEqual(brief(reconcile(split)), [[1, 'closed', 'dev'], [2, 'open', 'dev2']]);
  });

  it('closes a wave onto its own branch, carries fixes forward, and retires it once it is in main', () => {
    const dir = initRepo('life');
    landed(dir, branch(dir, 'a', 'dev', 'a.txt'), 'dev');
    assert.deepEqual(brief(syncWaves(dir)), [[1, 'open', 'dev']]);
    const res = closeWave({ cwd: dir, title: 'first batch' });
    assert.equal(res.result, 'closed');
    assert.deepEqual([res.lane, res.into], ['dev', 'wave-2']);
    assert.equal(readState(dir).land, 'wave-2');
    assert.equal(rev(dir, 'refs/heads/wave-2'), rev(dir, 'refs/heads/dev'), 'forked from the closed head');
    assert.deepEqual(brief(syncWaves(dir)), [[1, 'closed', 'dev'], [2, 'open', 'wave-2']]);
    assert.equal(closeWave({ cwd: dir }).result, 'already-closed', 'one closed wave at a time');

    // new work lands in wave 2; a fix lands in wave 1 and reaches wave 2 by the carry before the next land
    landed(dir, branch(dir, 'fix', 'dev', 'fix.txt'), 'dev');
    assert.equal(landed(dir, branch(dir, 'b', 'wave-2', 'b.txt'), 'wave-2').result, 'landed');
    assert.ok(git(dir, 'ls-tree', '--name-only', 'wave-2').includes('fix.txt'));

    // wave 1 released (main fast-forwarded to it): the split ends, wave 1 is released
    git(dir, 'update-ref', 'refs/heads/main', 'refs/heads/dev');
    stopStabilize({ cwd: dir });
    assert.deepEqual(brief(syncWaves(dir)), [[1, 'released', 'dev'], [2, 'open', 'wave-2']]);
    assert.equal(stabilizing(readState(dir)), null);
  });

  it('a closed wave with nothing after it folds into the next', () => {
    const dir = initRepo('fold');
    landed(dir, branch(dir, 'a', 'dev', 'a.txt'), 'dev');
    closeWave({ cwd: dir });
    assert.equal(foldStabilize({ cwd: dir }).result, 'folded');
    assert.deepEqual(brief(syncWaves(dir)), [[1, 'folded', 'dev'], [2, 'open', 'wave-2']]);
  });

  it('a planned wave keeps its number and opens on the next close', () => {
    const dir = initRepo('plan');
    syncWaves(dir);
    const p = planWave({ cwd: dir, title: 'later' });
    assert.equal(p.n, 2);
    assert.equal(planWave({ cwd: dir }).n, 2, 'one planned wave');
    landed(dir, branch(dir, 'a', 'dev', 'a.txt'), 'dev');
    const res = closeWave({ cwd: dir });
    assert.equal(res.open.n, 2);
    assert.equal(res.open.title, 'later');
    assert.equal(res.into, 'wave-2');
  });

  it('skips a wave branch name that is taken', () => {
    const dir = initRepo('names');
    git(dir, 'branch', 'wave-2');
    assert.equal(waveLane(dir, 2), 'wave-3');
  });

  it('holds units of a planned wave back, and closes the open wave once its own units are done', () => {
    const dir = initRepo('tick');
    landed(dir, branch(dir, 'a', 'dev', 'a.txt'), 'dev');
    syncWaves(dir);
    planWave({ cwd: dir });
    const r = { name: 'tick', path: dir, project: normalize({ crew: { waves: true } }) };
    const q = { units: [{ id: 'a', state: 'landed', wave: 1 }, { id: 'b', state: 'running', wave: 1 }, { id: 'c', state: 'queued', wave: 2 }] };
    assert.deepEqual([...laterWave(r, q)].map((u) => u.id), ['c'], 'wave 2 is not open yet');
    const notes = [];
    waveStep(r, q, {}, 'working', { notify() {} }, new Date(), notes);
    assert.equal(stabilizing(readState(dir)), null, 'b still works in wave 1: it stays open');
    q.units[1].state = 'landed';
    waveStep(r, q, {}, 'working', { notify() {} }, new Date(), notes);
    assert.match(notes.join(' '), /wave 1 closed/);
    assert.equal(readState(dir).land, 'wave-2');
    assert.deepEqual([...laterWave(r, q)], [], 'wave 2 is open: its units may start');
  });

  it('never closes on its own without a planned wave waiting', () => {
    const dir = initRepo('idle');
    syncWaves(dir);
    const r = { name: 'idle', path: dir, project: normalize({ crew: { waves: true } }) };
    waveStep(r, { units: [{ id: 'a', state: 'landed', wave: 1 }] }, {}, 'working', {}, new Date(), []);
    assert.equal(readState(dir).land, 'dev');
    updateState(dir, (s) => s); // untouched
  });

  it('plans picked units as the next wave, refuses one that waits for a later wave, and moves units back', async () => {
    const dir = initRepo('cli');
    state.writeJson(state.file.repos(), []);
    state.addRepo(dir);
    const name = state.repos()[0].name;
    const u = (id, o = {}) => ({ id, state: 'queued', edits: [], after: [], locks: [], ...o });
    state.writeQueue(name, { units: [u('x'), u('y', { after: ['x'] }), u('z', { backlog: true })] });
    const plan = JSON.parse(await control('wave', [name, 'plan', 'x', 'z', '--title', 'next', '--json']));
    assert.equal(plan.n, 2);
    const q = state.readQueue(name).units;
    assert.deepEqual(q.map((x) => [x.id, x.wave ?? null, Boolean(x.backlog)]), [['x', 2, false], ['y', null, false], ['z', 2, false]], 'out of the backlog, into wave 2');
    await assert.rejects(control('wave', [name, 'assign', '1', 'y']), /waits for x, which is in a later wave/);
    await control('wave', [name, 'assign', 'none', 'x']);
    assert.equal(state.readQueue(name).units[0].wave, undefined);
    assert.match(await control('wave', [name, 'status']), /wave 2 planned/);
  });
});
