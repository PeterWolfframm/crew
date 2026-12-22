// What the reworked board stands on: tests switched per project, what is safe to clear, worktrees a dead
// session left locked, a project added from the page, and the feed split into events.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'crew-board-')));
process.env.CREW_HOME = join(tmp, 'home');
process.env.LANES_NO_NOTIFY = '1';
mkdirSync(process.env.CREW_HOME, { recursive: true });

const { file, readJson, repos, writeJson } = await import('../cli/engine/state.mjs');
const { readRunnerConfig, setRunnerConfig, setTests, testsPaused, testsPausedAt } = await import('../plugin/lib/runner-status.mjs');
const { apply, classify, listWorktrees, lockHolder } = await import('../plugin/lib/gc.mjs');
const { tidy } = await import('../cli/engine/tidy.mjs');
const { candidates, guessChecks, look, onboard } = await import('../cli/engine/onboard.mjs');
const { readLanded } = await import('../cli/engine/landed.mjs');
const { dueLanes } = await import('../cli/runner/runner.mjs');
const { byDay, events } = await import('../cli/ui/web/feed.js');

const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
function project(name, files = {}) {
  const dir = join(tmp, 'code', name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '--quiet', '-b', 'main');
  for (const [f, text] of Object.entries({ 'a.txt': 'a', ...files })) writeFileSync(join(dir, f), text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', 'root');
  return dir;
}

describe('tests, switched per project', () => {
  it('one project off leaves the others on, and one on while all are off leaves the others off', () => {
    const all = ['a', 'b', 'c'];
    setRunnerConfig({ paused: false, pausedRepos: [] });
    setTests(['a'], false, all);
    assert.deepEqual(all.map((n) => testsPaused(n)), [true, false, false]);
    setRunnerConfig({ paused: true, pausedRepos: [] });
    setTests(['b'], true, all);
    assert.deepEqual([readRunnerConfig().paused, ...all.map((n) => testsPaused(n))], [false, true, false, true]);
    setTests(all, true, all);
    assert.deepEqual(readRunnerConfig().pausedRepos, []);
  });

  it('the Stop hook finds its project by path, and the runner leaves it alone', () => {
    const dir = project('switched');
    git(dir, 'branch', 'dev');
    git(dir, 'checkout', '--quiet', 'dev');
    writeFileSync(join(dir, 'b.txt'), 'b');
    git(dir, 'add', '-A');
    git(dir, 'commit', '--quiet', '-m', 'work');
    writeJson(file.repos(), [{ name: 'switched', path: dir }]);
    const due = () => dueLanes({ repos: repos(), requests: { switched: { at: 'x' } }, quiet: true }).map((d) => d.r.name);
    setRunnerConfig({ paused: false, pausedRepos: [] });
    assert.deepEqual([testsPausedAt(dir), due()], [false, ['switched']]);
    setTests(['switched'], false);
    assert.deepEqual([testsPausedAt(dir), testsPausedAt('/elsewhere'), due()], [true, false, []]);
    setRunnerConfig({ pausedRepos: [] });
  });
});

describe('a runner on older code', () => {
  it('is restarted when it is idle, never in the middle of a test, and not when it is current', async () => {
    const { renewRunner } = await import('../cli/runner/renew.mjs');
    const killed = [];
    const go = (runner) => renewRunner({ runner, build: '2', kill: (pid, sig) => killed.push([pid, sig]) });
    assert.deepEqual([go({ alive: true, pid: 7, current: null }), go({ alive: true, pid: 8, current: { repo: 'a' } }), go({ alive: true, pid: 9, build: '2' }), go({ alive: false, pid: 10 }), go(null)], [true, false, false, false, false]);
    assert.deepEqual(killed, [[7, 'SIGTERM']]);
  });
});

describe('worktrees a session left locked', () => {
  const dead = 'claude session order-ui (pid 4242 start Thu Dec 17 14:25:09 2026)';
  it('a lock counts while its session lives, or when somebody else set it', () => {
    assert.deepEqual([lockHolder(null), lockHolder(dead, () => false), lockHolder(dead, () => true), lockHolder('on a usb disk', () => false)], [null, 'dead', 'held', 'held']);
    const e = { path: '/r/w', branch: 'worktree-x', main: '/r', merged: 'yes', dirty: 0, session: false, locked: false, prunable: false };
    assert.equal(classify({ ...e, holder: 'dead' }).eligible, true);
    assert.deepEqual(classify({ ...e, holder: 'held' }), { eligible: false, reason: 'locked' });
  });

  it('a dead session’s folder is unlocked and removed; git alone refuses', () => {
    const dir = project('locked');
    const wt = join(dir, '.claude', 'worktrees', 'x');
    git(dir, 'worktree', 'add', '--quiet', '-b', 'worktree-x', wt);
    git(dir, 'worktree', 'lock', '--reason', dead, wt);
    assert.equal(listWorktrees(dir).find((w) => w.branch === 'worktree-x').lock, dead);
    assert.throws(() => git(dir, 'worktree', 'remove', wt));
    const r = apply({ main: dir, entries: [{ path: wt, branch: 'worktree-x', eligible: true, holder: 'dead' }] });
    assert.deepEqual([r.removed.length, r.errors, existsSync(wt)], [1, [], false]);
  });
});

describe('safe to clear', () => {
  it('lists only what loses nothing, and one broken project hides no other', () => {
    const agents = () => [
      { id: 's1', repo: 'a', group: 'passive', name: 'old', idleMin: 90 },
      { id: 's2', repo: 'a', group: 'working' },
      { id: 's3', repo: 'a', group: 'passive', inUse: true },
      { id: 's4', repo: 'a', group: 'yours' },
    ];
    const stuck = (r) => {
      if (r.name === 'b') throw new Error('unreadable');
      return { rows: [{ id: 'u1', scope: 'U1', why: 'done', action: 'dismiss' }, { id: 'u2', action: 'retry' }] };
    };
    const gc = () => ({ entries: [{ path: '/w/1', branch: 'worktree-1', eligible: true }, { path: '/w/2', branch: 'worktree-2', eligible: false }] });
    const x = tidy([{ name: 'a', path: '/a' }, { name: 'b', path: '/b' }], { agents, stuck, gc });
    assert.deepEqual([x.a.units.map((u) => u.id), x.a.sessions.map((s) => s.id), x.a.folders.map((f) => f.branch)], [['u1'], ['s1'], ['worktree-1']]);
    assert.deepEqual([x.b.units, x.b.folders.length], [[], 1]);
  });
});

describe('a project added from the board', () => {
  it('gets a project file with the checks it has, its lane, and one slot; nothing is committed', () => {
    const dir = project('fresh', { 'package.json': JSON.stringify({ scripts: { test: 'vitest run', lint: 'eslint .' } }) });
    const head = git(dir, 'rev-parse', 'main');
    writeJson(file.repos(), [{ name: 'switched', path: join(tmp, 'code', 'switched') }]);
    assert.ok(candidates().some((c) => c.name === 'fresh'));
    assert.deepEqual([look(dir).laneExists, look(dir).hasConfig, look(dir).known], [false, false, false]);
    assert.equal(onboard(dir).name, 'fresh');
    const cfg = JSON.parse(readFileSync(join(dir, '.claude', 'project.json'), 'utf8'));
    assert.deepEqual([cfg.checks.quick[0].cmd, cfg.checks.gate[0].cmd], [['npm', 'run', 'lint'], ['npm', 'run', 'test']]);
    assert.deepEqual([git(dir, 'rev-parse', 'dev'), git(dir, 'rev-parse', 'main')], [head, head]);
    assert.equal(readJson(file.repos()).find((r) => r.name === 'fresh').width, 1);
    assert.throws(() => onboard(dir), /already/);
    assert.ok(!candidates().some((c) => c.name === 'fresh'));
  });
  it('says in words why a folder cannot be one', () => {
    mkdirSync(join(tmp, 'plain'), { recursive: true });
    assert.throws(() => look(join(tmp, 'plain')), /not a git repo/);
    assert.throws(() => look(join(tmp, 'nowhere')), /no folder/);
    const dir = project('master');
    git(dir, 'branch', '-m', 'main', 'master');
    assert.throws(() => look(dir), /no branch called main/);
  });
  it('npm’s placeholder test is no test', () => {
    const dir = project('empty', { 'package.json': JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) });
    assert.deepEqual(guessChecks(dir), { quick: [], gate: [] });
  });
});

describe('every land, cheaply', () => {
  it('names a land after its unit or its branch', () => {
    const dir = project('lands');
    git(dir, 'branch', 'dev');
    git(dir, 'checkout', '--quiet', '-b', 'worktree-thing', 'dev');
    git(dir, 'commit', '--quiet', '--allow-empty', '-m', 'inner');
    git(dir, 'checkout', '--quiet', 'dev');
    git(dir, 'merge', '--quiet', '--no-ff', '-m', "Merge branch 'worktree-thing' into dev", 'worktree-thing');
    const r = { name: 'lands', path: dir };
    assert.equal(readLanded(r, { all: true, cheap: true }).lands.at(-1).title, 'thing');
    writeJson(file.queue('lands'), { units: [{ id: 'thing', scope: 'Does the thing', state: 'landed' }] });
    assert.equal(readLanded(r, { all: true, cheap: true }).lands.at(-1).title, 'Does the thing');
    assert.equal(readLanded(r, { all: true }).lands.at(-1).title, 'inner');
  });
});

describe('the feed as events', () => {
  const names = ['harbor', 'meadow'];
  const at = '2026-12-17T14:37:27.706Z';
  it('one tick line becomes one event per thing that happened, without the counters', () => {
    const e = events({ at, text: 'harbor: landed a, b · started c (opus) (1 running, 4 queued) · meadow: 1 running, 16 queued · not launching: paused' }, names);
    assert.deepEqual(e.map((x) => [x.kind, x.repo, x.units]), [['landed', 'harbor', ['a', 'b']], ['started', 'harbor', ['c']]]);
  });
  it('a block and its retry are one event', () => {
    const e = events({ at, text: 'meadow: blocked x (land conflict: dev, main) · x blocked (land conflict: dev) → one retry x-fix' }, names);
    assert.deepEqual(e.map((x) => [x.kind, x.units, x.text]), [['stuck', ['x'], 'land conflict: dev, main → one retry x-fix']]);
  });
  it('knows your clicks, and gives what concerns the whole Mac to no project', () => {
    const e = events({ at, text: 'harbor/u1: stop (by you) · gc freed ~2.9 GB (7 worktrees)' }, names);
    assert.deepEqual(e.map((x) => [x.kind, x.repo, x.units, x.text]), [['you', 'harbor', ['u1'], 'stop'], ['system', null, [], 'gc freed ~2.9 GB (7 worktrees)']]);
  });
  it('newest first, by day, days with nothing in them left out', () => {
    const d = byDay([{ at: '2026-12-15T10:00:00Z', text: 'harbor: 1 running' }, { at: '2026-12-16T10:00:00Z', text: 'harbor: landed a' }, { at, text: 'harbor: landed b' }], names);
    assert.deepEqual(d.map((x) => x.events[0].units[0]), ['b', 'a']);
  });
});
