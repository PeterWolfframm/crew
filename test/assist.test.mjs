// The fix unit a project's tests wait for, the Progress page, "What's best now" and freeing disk.
// Throwaway repos and a throwaway CREW_HOME; no Claude.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

const tmp = mkdtempSync(join(tmpdir(), 'crew-assist-'));
process.env.CREW_HOME = join(tmp, 'home');
process.env.LANES_NO_NOTIFY = '1';
mkdirSync(process.env.CREW_HOME, { recursive: true });

const state = await import('../cli/engine/state.mjs');
const engine = await import('../cli/engine/tick.mjs');
const { fixAfterRun, fixUnit, fixingFirst, sendFix } = await import('../cli/engine/fixfirst.mjs');
const { redDetail } = await import('../cli/ui/work.mjs');
const { keep } = await import('../cli/engine/probe.mjs');
const { readStory, storyDays, storyDismiss, storyFailed, storyView, tellStory } = await import('../cli/engine/story.mjs');
const { freeUp, idle, space } = await import('../cli/engine/space.mjs');
const { nextSteps } = await import('../cli/ui/web/next.js');
const { updateLane } = await import('../plugin/lib/lanes/gate.mjs');
const { dueLanes } = await import('../cli/runner/runner.mjs');
const { file, readQueue, repos, writeJson, writeQueue, writeRun } = state;

const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', ...a], { cwd, encoding: 'utf8' }).trim();
let n = 0;
let r;
const gateDir = () => join(r.path, '.git', 'gate');
beforeEach(() => {
  const dir = join(tmp, `p${++n}`);
  mkdirSync(join(dir, '.claude'), { recursive: true });
  git(dir, 'init', '--quiet', '-b', 'main');
  writeFileSync(join(dir, '.gitignore'), 'target/\n.claude/worktrees/\n');
  writeFileSync(join(dir, '.claude', 'project.json'), JSON.stringify({ name: `p${n}`, land: 'dev', checks: { gate: [{ name: 'test', cmd: ['true'] }] }, crew: { floorGB: 10, unitDiskGB: 1, buildDirs: ['target', 'src'] } }));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'a.txt'), 'a');
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', 'root');
  git(dir, 'branch', 'dev');
  writeJson(file.repos(), []);
  state.addRepo(dir);
  writeRun(null);
  r = repos()[0];
});
const makeRed = () => updateLane(gateDir(), 'dev', () => ({ lastRed: { sha: git(r.path, 'rev-parse', 'dev'), at: new Date().toISOString(), stage: 'web', cause: 'code', newFailures: ['a › b'] }, firstBad: { sha: git(r.path, 'rev-parse', 'dev'), land: 'worktree-x' } }));
const fake = (over = {}) => {
  const calls = { launch: [], test: [] };
  const env = { now: () => new Date(), agents: () => [], launch: (o) => (calls.launch.push(o), { ok: true, agent: 'ab12cd34', out: '' }), stop: () => {}, land: () => ({ result: 'landed' }), release: async () => ({ result: 'nothing' }), freeGB: () => 500, load: () => 0.1, usage: () => null, gc: () => ({ freedGB: 0 }), requestTest: (name, o) => calls.test.push([name, o.reason]), notify: () => {}, dryRun: false, ...over };
  return { env, calls };
};

describe('a fix unit you send', () => {
  it('starts at once, with no run at all; the project is not tested until it is done, then tested next', async () => {
    makeRed();
    const { env, calls } = fake();
    const x = await sendFix(r, { note: 'look at the menu' }, { env, engine });
    assert.equal(x.lane, 'dev');
    assert.match(calls.launch[0].prompt, /red at .* in stage `web`/);
    assert.match(calls.launch[0].prompt, /`a › b`/);
    assert.match(calls.launch[0].prompt, /look at the menu/);
    assert.equal(fixingFirst(r.name).id, x.id);
    const requests = { [r.name]: { at: 'now' } };
    assert.deepEqual(dueLanes({ repos: repos(), requests, quiet: true }), [], 'its tests wait, asked for or not');

    // the unit commits its repair and ends: it lands, and the lane is asked to be tested
    git(r.path, 'branch', `worktree-${x.id}`, 'dev');
    const wt = join(r.path, '.claude', 'worktrees', x.id);
    git(r.path, 'worktree', 'add', '--quiet', wt, `worktree-${x.id}`);
    writeFileSync(join(wt, 'fix.txt'), 'x');
    git(wt, 'add', '-A');
    git(wt, 'commit', '--quiet', '-m', 'fix');
    env.agents = () => [{ id: 'ab12cd34', state: 'done' }];
    await engine.tick(env);
    assert.equal(readQueue(r.name).units[0].state, 'landed');
    assert.deepEqual(calls.test, [[r.name, `fixed by ${x.id}`]]);
    assert.equal(fixingFirst(r.name), null);
    assert.equal(dueLanes({ repos: repos(), requests, quiet: true }).length, 1);
  });
  it('a fix that fails lets the tests go on, and asks for none', async () => {
    makeRed();
    const { env, calls } = fake();
    await sendFix(r, {}, { env, engine });
    env.agents = () => [{ id: 'ab12cd34', state: 'done' }];
    await engine.tick(env);
    assert.equal(readQueue(r.name).units[0].state, 'failed');
    assert.deepEqual([calls.test, fixingFirst(r.name)], [[], null]);
  });
  it('says why not: nothing red and nothing said, a lane that is not there, one at work already, no disk', async () => {
    const { env } = fake();
    const send = (o, e = env) => sendFix(r, o, { env: e, engine });
    await assert.rejects(send({}), /write what should be fixed/);
    await assert.rejects(send({ lane: 'dev9', note: 'x' }), /no open lane dev9/);
    await assert.rejects(send({ note: 'x' }, fake({ freeGB: () => 5 }).env), /not enough free disk/);
    assert.equal(readQueue(r.name).units.length, 0, 'nothing is left behind');
    await send({ note: 'the menu is gone' });
    await assert.rejects(send({ note: 'again' }), /being fixed already/);
    assert.match(fixUnit(r, { note: 'the menu is gone' }).scope, /fix in dev: the menu is gone/);
  });
  it('names the failing tests even before they are confirmed, and pastes the end of the output', () => {
    const sha = git(r.path, 'rev-parse', 'dev');
    updateLane(gateDir(), 'dev', () => ({ lastRed: { sha, at: new Date().toISOString(), stage: 'test', failures: ['x › one', 'y › two'] } }));
    mkdirSync(join(gateDir(), 'runs'), { recursive: true });
    const tail = Array.from({ length: 90 }, (_, i) => `line ${i}`).join('\n');
    writeFileSync(join(gateDir(), 'runs', `${sha}.json`), JSON.stringify({ sha, stages: [{ name: 'test/a', of: 'test', ok: true, tail: 'fine' }, { name: 'test/b', of: 'test', ok: false, tail }] }));
    const { prompt } = fixUnit(r);
    assert.match(prompt, /Failing: `x › one`, `y › two`\. Fix these\./);
    assert.match(prompt, /line 89\n```/);
    assert.doesNotMatch(prompt, /line 29\n/, 'only the last 60 lines');
    assert.doesNotMatch(prompt, /fine/, 'a passing part is left out');
  });
  it('keeps the tests it works on, and narrows to the picked ones or takes stale ones out', () => {
    const sha = git(r.path, 'rev-parse', 'dev');
    updateLane(gateDir(), 'dev', () => ({ lastRed: { sha, at: new Date().toISOString(), stage: 'test', failures: ['x › one', 'y › two', 'z › three'] } }));
    mkdirSync(join(gateDir(), 'runs'), { recursive: true });
    writeFileSync(join(gateDir(), 'runs', `${sha}.json`), JSON.stringify({ sha, stages: [{ name: 'test/b', of: 'test', ok: false, failures: ['y › two'], tail: 'boom\n  ✗ two failed: expected 1\nend' }] }));
    const all = fixUnit(r);
    assert.deepEqual([all.tests, all.stage, all.redSha], [['x › one', 'y › two', 'z › three'], 'test', sha]);
    const some = fixUnit(r, { only: ['y › two'] });
    assert.deepEqual(some.tests, ['y › two']);
    assert.match(some.prompt, /Work only on these tests/);
    const out = fixUnit(r, { only: ['z › three'], mode: 'quarantine' });
    assert.match(out.scope, /take 1 stale or flaky test out of dev/);
    assert.match(out.prompt, /Do not change product code/);
    assert.throws(() => fixUnit(r, { mode: 'quarantine' }), /which tests/);
    const d = redDetail(r, 'dev');
    const two = d.tests.find((t) => t.name === 'y › two');
    assert.deepEqual([two.part, two.lines], ['test/b', ['  ✗ two failed: expected 1']]);
    assert.equal(d.tests.length, 3);
    assert.equal(redDetail(r, 'nolane').red, null);
  });
  it('keeps only the asked-about tests and the known verdicts of a probe', () => {
    const k = keep({ summary: 's', tests: [{ name: 'a', verdict: 'stale', why: 'w' }, { name: 'b', verdict: 'maybe', why: '' }, { name: 'zz', verdict: 'real', why: '' }] }, ['a', 'b']);
    assert.deepEqual(k, { summary: 's', tests: { a: { verdict: 'stale', why: 'w' } } });
  });
  it('sends a fix asked for during a test run once that run is over, on the fresh failures, or drops it when green', async () => {
    const sha = git(r.path, 'rev-parse', 'dev');
    const sent = [];
    const send = async (rr, o) => (sent.push(o), { id: 'fix-x' });
    state.askFixAfter(r.name, { only: ['x › one', 'y › two'] });
    assert.equal(await fixAfterRun(r, { testing: r.name, send }), null, 'waits while its run goes on');
    updateLane(gateDir(), 'dev', () => ({ lastRed: { sha, at: new Date().toISOString(), stage: 'test', failures: ['y › two', 'z › three'] } }));
    assert.match(await fixAfterRun(r, { send }), /fix-x sent after the test run/);
    assert.deepEqual(sent.map((o) => o.only), [['y › two']], 'the picked test the run found green again is left out');
    assert.equal(await fixAfterRun(r, { send }), null, 'sent once');
    updateLane(gateDir(), 'dev', (l) => ({ ...l, lastGreen: { sha, at: new Date(Date.now() + 1000).toISOString() } }));
    state.askFixAfter(r.name, {});
    assert.match(await fixAfterRun(r, { send }), /went green by itself/);
    assert.equal(sent.length, 1);
    assert.deepEqual(state.readJson(file.fixAfter(), {}), {});
  });
  it('never runs beside a tick, and replaces crew’s own queued fix', async () => {
    makeRed();
    const unlock = engine.takeLock(new Date());
    await assert.rejects(sendFix(r, {}, { env: fake().env, engine, waitMs: 5, step: 2 }), /busy/);
    unlock();
    writeQueue(r.name, { units: [{ id: 'fix-auto', kind: 'fix', state: 'queued', edits: [], after: [], locks: [] }] });
    await sendFix(r, {}, { env: fake().env, engine });
    assert.deepEqual(readQueue(r.name).units.map((u) => u.state), ['running', 'dropped']);
  });
});

describe('progress', () => {
  it('keeps a failed write-up on the page until it is dismissed', () => {
    storyFailed('Claude’s safety check refused this one.', { refused: true });
    assert.deepEqual([storyView().failed.refused, storyView().failed.error], [true, 'Claude’s safety check refused this one.']);
    storyDismiss();
    assert.equal(storyView().failed, null);
  });
  const now = new Date(2026, 11, 17, 15);
  const at = (d, h = 10) => new Date(2026, 11, d, h).toISOString();
  const feed = [
    { at: at(15), text: 'a: started x (opus), y (opus) (2 running)' },
    { at: at(15, 12), text: 'a: blocked x (no commit) · landed y (1 running)' },
    { at: at(15, 13), text: 'a: landed x, y' },
    { at: at(16), text: 'a: RED web @ 1234567 · b: released main → 1234567 · b: green 1234567→2345678' },
    { at: at(16, 11), text: 'a: blocked z (conflict)' },
    { at: at(17), text: 'zzz: landed q' },
  ];
  const o = { now, names: ['a', 'b'], feed, days: 3 };
  it('counts each day: a unit once, landed beats stuck, only known projects', () => {
    const d = storyDays(o);
    assert.deepEqual(d.map((x) => x.day), ['2026-12-15', '2026-12-16', '2026-12-17']);
    assert.deepEqual(d[0].projects, { a: { landed: ['y', 'x'], stuck: [], red: [], main: 0 } });
    assert.deepEqual([d[1].projects.a.stuck, d[1].projects.a.red.length, d[1].projects.b.main], [[{ id: 'z', why: 'conflict' }], 1, 1]);
    assert.deepEqual(d[2].projects, {});
  });
  it('asks about changed days only, keeps what was told, drops projects that were not there', async () => {
    const asked = [];
    const ask = async ({ prompt, schema }) => {
      asked.push(prompt);
      const out = schema.properties.days ? { days: ['2026-12-15', '2026-12-16'].map((day) => ({ day, headline: `h ${day}`, points: [{ kind: 'landed', project: 'a', text: 't' }, { kind: 'landed', project: 'made-up', text: 't' }] })) } : { headline: 'all is well', projects: [{ name: 'a', text: 'fine' }, { name: 'made-up', text: 'x' }] };
      return JSON.stringify({ type: 'result', structured_output: out, result: JSON.stringify(out) });
    };
    const where = { projects: [{ name: 'a' }] };
    assert.deepEqual(await tellStory({ ask, now, days: storyDays(o), where }), { days: 2 });
    assert.equal(asked.length, 2, 'the days in one go, then where things stand');
    assert.deepEqual(readStory().days['2026-12-15'].points.map((p) => p.project), ['a']);
    assert.deepEqual(readStory().now.projects, [{ name: 'a', text: 'fine' }]);
    assert.deepEqual(await tellStory({ ask, now, days: storyDays(o), where }), { days: 0 });
    assert.equal(asked.length, 3, 'only where things stand is asked again');
    const more = { ...o, feed: [...feed, { at: at(16, 14), text: 'a: landed z2' }] };
    const v = storyView(more);
    assert.deepEqual([v.days[0].old, v.days[1].old, v.days[0].projects.a.landed], [undefined, true, 2]);
    assert.ok(v.days.flatMap((d) => d.projects.a?.units || []).some((u) => u.id === 'z2' && u.title), 'what landed is listed by name');
  });
});

describe('what is best now', () => {
  const repo = (o = {}) => ({ name: 'a', units: [], counts: {}, gate: {}, stand: { unreleased: 0, green: 0 }, hasTests: true, tested: true, ...o });
  const ids = (s, c) => nextSteps({ asks: [], freeGB: 300, run: null, ...s }, c).map((x) => x.id);
  const red = { lastRed: { stage: 'web', at: '2', cause: 'code' }, lastGreen: { at: '1' } };
  const queued = [{ id: 'u', state: 'queued' }];
  it('a question first, then disk, then a red, then shipping, then going on', () => {
    assert.deepEqual(ids({ asks: [{ id: 1, repo: 'a', unit: 'u' }], freeGB: 12, run: { paused: true }, repos: [repo({ gate: red, units: queued, stand: { unreleased: 3, green: 2 }, stuck: 4 })] }), ['ask:1', 'disk', 'fix:a', 'release:a', 'resume', 'stuck:a']);
  });
  it('a red somebody is on, or one the machine causes, needs no fix unit', () => {
    assert.deepEqual(ids({ repos: [repo({ gate: red, fixing: { id: 'f' }, counts: { running: 1 } })] }), []);
    assert.deepEqual(ids({ repos: [repo({ gate: { lastRed: { ...red.lastRed, cause: 'env' } }, counts: { running: 1 } })] }), []);
  });
  it('untested lands, tidying, and a plan when there is nothing else', () => {
    assert.deepEqual(ids({ repos: [repo({ tested: false, stand: { unreleased: 2, green: 0 } })] }, { a: { units: [1], sessions: [], folders: [] } }), ['test:a', 'clear', 'plan']);
    assert.deepEqual(ids({ repos: [repo({ units: queued })] }), ['start']);
    assert.deepEqual(ids({ repos: [repo({ units: [{ state: 'queued', runner: 'antigravity' }], release: 'hold', stand: { unreleased: 2, green: 2 } })] }), ['plan']);
  });
});

describe('freeing disk', () => {
  const wt = (name, { commit = false, dirty = false } = {}) => {
    const path = join(r.path, '.claude', 'worktrees', name);
    git(r.path, 'worktree', 'add', '--quiet', '-b', `worktree-${name}`, path, 'dev');
    mkdirSync(join(path, 'target'));
    writeFileSync(join(path, 'target', 'big'), 'x'.repeat(1000));
    if (commit) {
      writeFileSync(join(path, 'w.txt'), 'w');
      git(path, 'add', '-A');
      git(path, 'commit', '--quiet', '-m', 'w');
    }
    if (dirty) writeFileSync(join(path, 'unsaved.txt'), 'w');
    return path;
  };
  // gc.mjs's report with nobody in a session (there is no `claude` to ask here)
  const gc = async () => {
    const { classify, report } = await import('../plugin/lib/gc.mjs');
    return (path, opts) => {
      const rep = report(path, opts);
      rep.entries = rep.entries.map((e) => {
        const x = { ...e, session: e.session === 'unknown' ? false : e.session };
        return { ...x, ...classify(x), sizeGB: 1 };
      });
      return rep;
    };
  };
  it('caches go from folders that stay, with every file of theirs kept; tracked dirs and busy folders are left alone', async () => {
    const o = { gc: await gc() };
    const open = wt('open', { commit: true, dirty: true });
    const busy = wt('busy', { commit: true });
    const done = wt('done');
    writeQueue(r.name, { units: [{ id: 'busy', state: 'running' }] });
    const s = space([r], o)[r.name];
    assert.deepEqual([s.folders.map((f) => f.name), s.caches.map((f) => f.name)], [['done'], ['open']]);
    const x = freeUp([r], 'caches', o);
    assert.deepEqual([x.removed, x.errors], [1, []]);
    assert.ok(!existsSync(join(open, 'target')) && existsSync(join(open, 'unsaved.txt')) && existsSync(join(open, 'w.txt')));
    assert.ok(existsSync(join(open, 'src', 'a.txt')), 'a build dir with tracked files in it is no cache');
    assert.ok(existsSync(join(busy, 'target')) && existsSync(join(done, 'target')));
    const y = freeUp([r], 'folders', o);
    assert.deepEqual([y.removed, existsSync(done), existsSync(open)], [1, false, true]);
  });
  it('any doubt keeps it', () => {
    const e = { path: '/w/x', reason: 'merged: no', eligible: false, session: false, lane: false, locked: false, prunable: false, holder: null, snapshot: false };
    assert.equal(idle(e), true);
    for (const x of [{ session: 'unknown' }, { session: true }, { lane: true }, { locked: true }, { holder: 'held' }, { snapshot: true }, { reason: 'main checkout' }]) assert.equal(idle({ ...e, ...x }), false, JSON.stringify(x));
    assert.equal(idle(e, new Set(['x'])), false);
  });
});
