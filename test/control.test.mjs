// The skill-facing pieces: hard-launch choices and cutoffs, the tick's queue merge and lock, the
// blocked-unit retry, settling without a run, the run summary's commit notes, and the status
// screen's size (never as tall as the terminal: that is what made the old dashboard blink).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

const tmp = mkdtempSync(join(tmpdir(), 'crew-control-'));
process.env.CREW_HOME = join(tmp, 'home');
process.env.LANES_NO_NOTIFY = '1';
mkdirSync(process.env.CREW_HOME, { recursive: true });

const { addRepo, readQueue, writeQueue, writeRun, readRun, updateQueue } = await import('../cli/engine/state.mjs');
const { defaultTimes, resolveTimes, hardChoices } = await import('../cli/engine/run.mjs');
const { tick, mergeQueue } = await import('../cli/engine/tick.mjs');
const { depsState, worktreeName } = await import('../cli/engine/units.mjs');
const { commitNotes } = await import('../cli/engine/summary.mjs');
const { frame, lineText } = await import('../cli/ui/view.mjs');
const { cleanEnv } = await import('../cli/engine/bg.mjs');

const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
let n = 0;
function makeRepo() {
  const dir = join(tmp, `repo${++n}`);
  mkdirSync(join(dir, '.claude'), { recursive: true });
  git(dir, 'init', '--quiet', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 'T');
  writeFileSync(join(dir, '.gitignore'), '.claude/worktrees/\n');
  writeFileSync(join(dir, '.claude', 'project.json'), JSON.stringify({ name: `c${n}`, land: 'dev', checks: { quick: [], gate: [] }, crew: { maxParallel: 2, floorGB: 0, unitDiskGB: 0.5 } }));
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', 'root');
  git(dir, 'branch', 'dev');
  return dir;
}
const unit = (id, extra = {}) => ({ id, scope: id, done: 'done', edits: [`${id}/**`], after: [], locks: [], model: 'claude-sonnet-5-5', effort: 'low', budgetMin: 30, state: 'queued', ...extra });
const env = (over = {}) => ({
  now: () => new Date(),
  agents: () => [],
  launch: (o) => ({ ok: true, agent: `ag${o.id}`.slice(0, 8).padEnd(8, '0'), out: '' }),
  stop: () => {},
  land: () => ({ result: 'landed', sha: 'abc' }),
  release: async () => ({ result: 'nothing' }),
  freeGB: () => 500,
  load: () => 0.1,
  usage: () => null,
  gc: () => ({ freedGB: 0 }),
  requestTest: () => {},
  notify: () => {},
  dryRun: false,
  ...over,
});
const run = (extra = {}) => writeRun({ id: 'r', startedAt: new Date(Date.now() - 60_000).toISOString(), stopLaunchAt: new Date(Date.now() + 3 * 3_600_000).toISOString(), greenBy: new Date(Date.now() + 5 * 3_600_000).toISOString(), fixes: {}, ...extra });

let repo;
let name;
beforeEach(() => {
  writeFileSync(join(process.env.CREW_HOME, 'repos.json'), '[]');
  repo = makeRepo();
  name = addRepo(repo).name;
});

describe('hard launch', () => {
  it('runs overnight in the evening and a 4-hour block in the day', () => {
    const eve = defaultTimes(new Date('2026-11-25T21:10:00'));
    assert.equal(new Date(eve.stopLaunchAt).toTimeString().slice(0, 5), '06:30');
    assert.equal(new Date(eve.greenBy).toTimeString().slice(0, 5), '08:00');
    assert.ok(Date.parse(eve.greenBy) > Date.parse(eve.stopLaunchAt));
    const day = defaultTimes(new Date('2026-11-25T10:05:00'));
    assert.equal(new Date(day.stopLaunchAt).toTimeString().slice(0, 5), '14:15');
    assert.equal((Date.parse(day.greenBy) - Date.parse(day.stopLaunchAt)) / 60_000, 90);
  });

  it('green-by given earlier than the stop moves to the next day', () => {
    const t = resolveTimes({ until: '23:00', greenBy: '01:00' }, new Date('2026-11-25T20:00:00'));
    assert.ok(Date.parse(t.greenBy) > Date.parse(t.stopLaunchAt));
  });

  it('picks matched new plans, debugs code-red lanes first, auto-plans idle repos', () => {
    const mk = (n2, w = 2) => ({ name: n2, project: { crew: { maxParallel: w } } });
    const repos = [mk('red'), mk('env'), mk('idle'), mk('off', 0)];
    const snap = {
      repos: [
        { name: 'red', counts: { queued: 3 }, gate: { lastRed: { at: '2', stage: 'test', cause: 'code' }, lastGreen: { at: '1' } } },
        { name: 'env', counts: {}, gate: { lastRed: { at: '2', stage: 'test', cause: 'env' }, lastGreen: { at: '1' } } },
        { name: 'idle', counts: {}, gate: {} },
        { name: 'off', counts: {}, gate: {} },
      ],
    };
    const plans = [
      { path: '/p/a.md', title: 'A', repo: 'env', ran: null },
      { path: '/p/b.md', title: 'B', repo: 'red', ran: { units: 2, landed: 1 } },
      { path: '/p/c.md', title: 'C', repo: null, ran: null },
    ];
    const c = hardChoices({ repos, snap, plans, now: new Date('2026-11-25T21:00:00') });
    assert.deepEqual(c.plans.map((p) => p.path), ['/p/a.md'], 'only the matched plan that has not run');
    assert.deepEqual(c.greenFirst, ['red']);
    assert.deepEqual(c.autoOn, ['idle'], 'env has a plan, red has a queue, off has width 0');
    assert.ok(c.why.some((w) => /skipped C/.test(w)));
  });
});

describe('tick: queue writes and settling', () => {
  it('keeps units a plan appended while the tick ran, and a drop you made meanwhile', async () => {
    writeQueue(name, { units: [unit('a'), unit('b')] });
    const before = JSON.stringify(readQueue(name));
    const mine = readQueue(name);
    mine.units[0].state = 'running'; // the tick started a
    updateQueue(name, (q) => ({ ...q, units: [...q.units.map((u) => (u.id === 'b' ? { ...u, state: 'dropped' } : u)), unit('new')] }));
    mergeQueue(name, mine, before);
    const got = Object.fromEntries(readQueue(name).units.map((u) => [u.id, u.state]));
    assert.deepEqual(got, { a: 'running', b: 'dropped', new: 'queued' });
  });

  it('a tick while another holds the lock does nothing; a stale lock is taken over', async () => {
    run();
    writeQueue(name, { units: [unit('a')] });
    const lock = join(process.env.CREW_HOME, 'tick.lock');
    mkdirSync(lock, { recursive: true });
    const r = await tick(env());
    assert.equal(r.phase, 'busy');
    assert.equal(readQueue(name).units[0].state, 'queued', 'nothing launched');
    const old = new Date(Date.now() - 20 * 60_000);
    utimesSync(lock, old, old);
    assert.equal((await tick(env())).phase, 'working');
    assert.ok(!existsSync(lock), 'released after the tick');
  });

  it('a blocked land gets one retry that its dependents wait on', async () => {
    run();
    writeQueue(name, { units: [unit('a', { state: 'blocked', result: 'land conflict: x.js', endedAt: new Date().toISOString() }), unit('b', { after: ['a'] })] });
    await tick(env());
    const q = Object.fromEntries(readQueue(name).units.map((u) => [u.id, u]));
    assert.equal(q.a.fixedBy, 'a-fix');
    assert.equal(q['a-fix'].fixOf, 'a');
    assert.equal(q['a-fix'].state, 'running');
    assert.equal(q.b.state, 'queued', 'b waits on the retry instead of being skipped');
    assert.deepEqual(depsState(q.b, new Map(Object.entries(q))), { ok: false, wait: 'a-fix' });
    await tick(env());
    assert.ok(!readQueue(name).units.some((u) => u.id === 'a-fix-fix'), 'no retry of a retry');
  });

  it('with no run, a unit left running is settled instead of hanging', async () => {
    writeRun({ id: 'old', startedAt: '2026-01-01T00:00:00Z', endedAt: '2026-01-01T01:00:00Z' });
    writeQueue(name, { units: [unit('a', { state: 'running', agent: 'deadbeef', startedAt: new Date(Date.now() - 3_600_000).toISOString() })] });
    const r = await tick(env({ agents: () => [] }));
    assert.equal(r.phase, 'idle');
    assert.equal(readQueue(name).units[0].state, 'failed');
    assert.match(r.line, /settled/);
    assert.ok(readRun().endedAt, 'no run is started');
  });

  it('names a worktree given as a path by its last part', () => {
    assert.equal(worktreeName({ id: 'x', worktree: '.claude/worktrees/readme-map/' }), 'readme-map');
    assert.equal(worktreeName({ id: 'x' }), 'x');
  });
});

describe('run summary', () => {
  it('collects decisions and known lines from the lane since the run started', () => {
    writeFileSync(join(repo, 'f.txt'), '1');
    git(repo, 'checkout', '--quiet', 'dev');
    git(repo, 'add', '-A');
    git(repo, 'commit', '--quiet', '-m', 'add f', '-m', 'decisions:\n- took the smaller option\n- kept the old api\nknown: flaky e2e');
    git(repo, 'checkout', '--quiet', 'main');
    const notes = commitNotes(repo, 'dev', '2000-01-01');
    assert.deepEqual(notes.map((x) => [x.kind, x.line]), [['decisions', 'took the smaller option'], ['decisions', 'kept the old api'], ['known', 'flaky e2e']]);
  });
});

describe('status screen', () => {
  const snap = (units) => ({
    run: { id: 'r', startedAt: new Date(Date.now() - 3_600_000).toISOString(), stopLaunchAt: new Date(Date.now() + 3_600_000).toISOString(), greenBy: new Date(Date.now() + 7_200_000).toISOString(), greenFirst: ['one'] },
    lastRun: null,
    runner: { alive: true, current: { repo: 'one', sha: 'abcdef1234', stage: 'test', idx: 0, of: 2 } },
    cap: 0.25,
    freeGB: 100,
    usage: { sevenDay: 50 },
    inbox: { plans: { '/x.md': { status: 'new' } } },
    feed: Array.from({ length: 50 }, (_, i) => ({ at: new Date().toISOString(), text: `line ${i} `.repeat(30), level: i % 3 ? 'info' : 'warn' })),
    repos: ['one', 'two-with-a-very-long-name'].map((nm) => ({ name: nm, lane: 'dev', head: 'abcdef1234', project: { crew: { maxParallel: 3 } }, gate: { lastGreen: { sha: 'abc', at: new Date().toISOString() }, lastRed: { sha: 'abcdef1234', at: new Date(Date.now() + 1).toISOString(), stage: 'test', cause: 'env' } }, counts: { running: 1, queued: units }, units: Array.from({ length: units }, (_, i) => unit(`unit-${i}-${'x'.repeat(i)}`, { state: i % 4 ? 'queued' : 'running', startedAt: new Date().toISOString(), result: 'r '.repeat(80) })) })),
  });
  for (const [cols, rows] of [[80, 24], [120, 40], [40, 10], [200, 70], [100, 6]]) {
    for (const units of [0, 3, 80]) {
      for (const view of ['main', 'help', 'feed', 'landed', 'runner', 'tour']) {
        it(`${cols}×${rows}, ${units} units, ${view}: one line shorter than the terminal, no line too wide`, () => {
          const f = frame(snap(units), { cols, rows, sel: 5, detail: true, view, loop: { running: true } });
          assert.equal(f.lines.length, Math.max(6, rows - 1));
          for (const l of f.lines) assert.ok(lineText(l).length <= Math.max(20, cols - 1), `${lineText(l).length} > ${cols - 1}: ${lineText(l)}`);
        });
      }
    }
  }
});

describe('background loop', () => {
  it('drops a Claude Code session\'s markers from the environment it starts', () => {
    const e = cleanEnv({ PATH: '/bin', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CONFIG_DIR: '/x' });
    assert.deepEqual(e, { PATH: '/bin', CLAUDE_CONFIG_DIR: '/x' });
  });
});
