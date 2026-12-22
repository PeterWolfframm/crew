// crew landed: every land in a lane (crew units, Claude Code sessions, by hand) placed against main,
// the last green, the first bad and the red. Pure rules first, then a real throwaway repo.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const tmp = mkdtempSync(join(tmpdir(), 'crew-landed-'));
process.env.CREW_HOME = join(tmp, 'home');
process.env.LANES_NO_NOTIFY = '1';

const { classify, sourceOf, standOf, readLanded, landedText } = await import('../cli/engine/landed.mjs');
const { addRepo, repos, writeQueue } = await import('../cli/engine/state.mjs');
const { writeStatus } = await import('../plugin/lib/lanes/gate.mjs');
const { repo: repoOf } = await import('../plugin/lib/lanes/core.mjs');
const { frame, lineText } = await import('../cli/ui/view.mjs');

const at = (min) => new Date(Date.UTC(2026, 10, 27, 12, min)).toISOString();

describe('landed rules', () => {
  const chain = ['m0', 'a', 'b', 'c', 'd', 'e', 'f'];
  const commits = chain.slice(1).map((sha) => ({ sha, parents: ['x', 'y'], at: at(0), subject: `Merge branch 'worktree-${sha}' into dev` }));
  it('places each land against main, the last green, the first bad, the red and the runner', () => {
    const gate = { lastGreen: { sha: 'b', at: at(1) }, lastRed: { sha: 'e', at: at(2), stage: 'web' }, firstBad: { sha: 'd', land: 'worktree-d' } };
    const out = classify(commits, { chain, main: 'a', gate });
    assert.deepEqual(out.map((c) => c.where), ['released', 'green', 'clean', 'firstBad', 'red', 'untested']);
  });
  it('an old red (a green came after it) marks nothing red; the runner marks what it is testing', () => {
    const gate = { lastGreen: { sha: 'c', at: at(3) }, lastRed: { sha: 'b', at: at(2) } };
    const out = classify(commits, { chain, main: 'm0', gate, testingSha: 'e' });
    assert.deepEqual(out.map((c) => c.where), ['green', 'green', 'green', 'testing', 'testing', 'untested']);
  });
  it('a land the runner reverted shows as reverted, and the revert commit as a revert', () => {
    const gate = { lastGreen: { sha: 'b', at: at(1) }, lastRed: { sha: 'e', at: at(2), stage: 'web' }, firstBad: { sha: 'd', land: 'worktree-d', reverted: 'f' }, reverted: [{ land: 'd', revert: 'f' }] };
    const out = classify(commits, { chain, main: 'a', gate });
    assert.equal(out[3].where, 'reverted');
    assert.equal(out[3].revertedBy, 'f');
    assert.equal(sourceOf({ subject: 'crew revert: worktree-d broke web (logs in)', parents: ['p'] }, new Map()).source, 'revert');
  });
  it('tells crew units, fix units, sessions, lanes and hand commits apart', () => {
    const units = new Map([
      ['worktree-ux-a', { id: 'ux-a' }],
      ['worktree-fix-1', { id: 'fix-1', kind: 'fix' }],
    ]);
    const m = (b) => ({ subject: `Merge branch '${b}' into dev4`, parents: ['p', 'q'] });
    assert.equal(sourceOf(m('worktree-ux-a'), units).source, 'crew');
    assert.equal(sourceOf(m('worktree-ux-a-2'), units).source, 'crew', 'a renamed branch (worktree-<id>-2) is still the unit');
    assert.equal(sourceOf(m('worktree-fix-1'), units).source, 'crew-fix');
    assert.equal(sourceOf(m('worktree-topbar'), units).source, 'session');
    assert.equal(sourceOf(m('dev3'), units).source, 'lane');
    assert.equal(sourceOf({ subject: 'browser: drop a test', parents: ['p'] }, units).source, 'direct');
  });
  it('says where you stand and what is next', () => {
    const lands = [
      { where: 'clean', source: 'crew' },
      { where: 'firstBad', source: 'crew', unit: { id: 'ux-roster' } },
      { where: 'red', source: 'session' },
      { where: 'untested', source: 'session' },
    ];
    const st = standOf({ lane: 'dev4', head: 'h', main: 'm', gate: { lastRed: { stage: 'web', at: at(2) } }, lands });
    assert.deepEqual([st.unreleased, st.clean, st.red, st.untested, st.crew, st.session], [4, 1, 2, 1, 2, 2]);
    assert.match(st.next, /fix the red \(web, first bad ux-roster\)/);
    assert.match(standOf({ lane: 'dev', head: 'h', main: 'h', lands: [] }).next, /nothing to release/);
    assert.match(standOf({ lane: 'dev', head: 'h', main: 'm', gate: { lastGreen: { sha: 'h' } }, lands: [{ where: 'green', source: 'session' }] }).next, /head is green: release/);
  });
});

describe('readLanded on a real repo', () => {
  const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
  const dir = join(tmp, 'repo');
  mkdirSync(join(dir, '.claude'), { recursive: true });
  git(dir, 'init', '--quiet', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 'T');
  writeFileSync(join(dir, '.claude', 'project.json'), JSON.stringify({ name: 'r', land: 'dev', checks: { quick: [], gate: [] } }));
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', 'root');
  git(dir, 'branch', 'dev');
  const landBranch = (b, file) => {
    git(dir, 'checkout', '--quiet', '-b', b, 'dev');
    writeFileSync(join(dir, file), file);
    git(dir, 'add', '-A');
    git(dir, 'commit', '--quiet', '-m', `add ${file}`);
    git(dir, 'checkout', '--quiet', 'dev');
    git(dir, 'merge', '--quiet', '--no-ff', '-m', `Merge branch '${b}' into dev`, b);
    return git(dir, 'rev-parse', 'HEAD');
  };
  const a = landBranch('worktree-unit-a', 'a.txt');
  git(dir, 'checkout', '--quiet', 'main');
  git(dir, 'merge', '--quiet', '--ff-only', 'dev');
  git(dir, 'checkout', '--quiet', 'dev');
  const b = landBranch('worktree-my-session', 'b.txt');
  writeFileSync(join(dir, 'c.txt'), 'c');
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', 'hand fix on the lane');
  const c = git(dir, 'rev-parse', 'HEAD');
  addRepo(dir);
  const r = repos().find((x) => x.name === 'r');
  writeQueue('r', { units: [{ id: 'unit-a', state: 'landed', section: '1.1 A' }] });
  writeStatus(repoOf(dir).gate, { lanes: { dev: { lastGreen: { sha: b, at: at(5) } } } });

  it('lists the unit, the session and the hand commit with where each stands', () => {
    const x = readLanded(r, { all: true });
    const by = Object.fromEntries(x.lands.map((l) => [l.sha, l]));
    assert.equal(by[a].source, 'crew');
    assert.equal(by[a].unit, 'unit-a');
    assert.equal(by[a].where, 'released');
    assert.equal(by[b].source, 'session');
    assert.equal(by[b].title, 'add b.txt');
    assert.equal(by[b].where, 'green');
    assert.equal(by[c].source, 'direct');
    assert.equal(by[c].where, 'untested');
    assert.deepEqual([x.stand.unreleased, x.stand.green, x.stand.untested, x.stand.session, x.stand.other], [2, 1, 1, 1, 1]);
    assert.match(landedText([x]), /session +worktree-my-session — add b\.txt/);
  });
  it('by default shows only what is not in main (plus the last day of released ones)', () => {
    const x = readLanded(r, { now: Date.now() + 3 * 86_400_000 });
    assert.deepEqual(x.lands.map((l) => l.sha), [b, c]);
  });
  it('the status screen shows it within the terminal', () => {
    const snap = { run: null, lastRun: null, runner: null, cap: 0.25, freeGB: 100, inbox: { plans: {} }, feed: [], repos: [] };
    const landed = [readLanded(r, { all: true }), { ...readLanded(r, { all: true }), repo: 'other-with-a-long-name' }];
    for (const [cols, rows] of [[80, 24], [40, 10], [100, 6], [200, 70]]) {
      const f = frame(snap, { cols, rows, view: 'landed', landed });
      assert.equal(f.lines.length, Math.max(6, rows - 1));
      for (const l of f.lines) assert.ok(lineText(l).length <= Math.max(20, cols - 1));
    }
    const text = frame(snap, { cols: 160, rows: 40, view: 'landed', landed }).lines.map(lineText).join('\n');
    assert.match(text, /session +my-session/);
  });
});
