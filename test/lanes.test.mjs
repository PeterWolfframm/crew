// Unit tests for the lanes primitives, run against throwaway git repos so they never touch this
// checkout's real state. Run directly: `node --test scripts/lanes.test.mjs`.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { dirtyFiles, fingerprint, laneGaps, lock, readState, repo, rev, switchLane, updateState, writeJson, writeState } from '../plugin/lib/lanes/core.mjs';
import { generatedFiles, land, runLandTests } from '../plugin/lib/lanes/land.mjs';
import { runChecks } from '../plugin/lib/lanes/project.mjs';
import { lookup as lookupGatePass, stageKey } from '../plugin/lib/lanes/stage-cache.mjs';
import { landCheck } from '../plugin/hooks/land-check.mjs';
import { crewPath } from '../plugin/lib/home.mjs';
import { release } from '../plugin/lib/lanes/release.mjs';
import { writeStatus } from '../plugin/lib/lanes/gate.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '--quiet', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  writeFileSync(join(dir, '.gitignore'), '.claude/worktrees/\n');
  writeFileSync(join(dir, 'README.md'), 'root\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', 'root');
  git(dir, 'branch', 'dev'); // the default land lane
  return dir;
}

let tmp;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'lanes-'));
});

describe('lock()', () => {
  it('grants, then refuses while held, then is stale-breakable', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'lanes-lock-')), 'l');
    const release1 = lock(dir, 'owner-a', 10);
    assert.ok(release1, 'first lock grants');
    const blocked = lock(dir, 'owner-b', 10);
    assert.equal(blocked, null, 'second lock is refused while fresh');
    release1();
    const release2 = lock(dir, 'owner-c', 10);
    assert.ok(release2, 'lock grants again once released');
    release2();
  });
});

describe('readState() / writeState() / updateState()', () => {
  it('fills in defaults and persists edits', () => {
    const dir = initRepo(join(tmp, 'repo'));
    const s = readState(dir);
    assert.equal(s.land, 'dev');
    assert.deepEqual(s.lanes, ['dev']);
    assert.equal(s.release.mode, 'manual');
    updateState(dir, (st) => ({ ...st, release: { ...st.release, mode: 'auto' } }));
    assert.equal(readState(dir).release.mode, 'auto');
  });

  it('adds the land lane to `lanes` if it is missing there', () => {
    const dir = initRepo(join(tmp, 'repo2'));
    writeState(dir, { land: 'escape', lanes: ['dev'], pins: {}, release: { mode: 'manual' }, autoReleaseUntil: null, gate: { lastFullE2eSha: null, lastGateAt: null } });
    assert.deepEqual(readState(dir).lanes, ['dev', 'escape']);
  });
});

describe('fingerprint()', () => {
  it('changes when the tree gets dirty, and again when committed', () => {
    const dir = initRepo(join(tmp, 'repo3'));
    const clean = fingerprint(dir);
    writeFileSync(join(dir, 'a.txt'), 'x');
    const dirty = fingerprint(dir);
    assert.notEqual(clean, dirty);
    git(dir, 'add', '-A');
    git(dir, 'commit', '--quiet', '-m', 'a');
    const committed = fingerprint(dir);
    assert.notEqual(dirty, committed);
    assert.notEqual(committed, clean);
  });
});

describe('land()', () => {
  it('lands a clean branch into the lane with --no-ff, fast path (lane checked out nowhere)', () => {
    const dir = initRepo(join(tmp, 'repo4'));
    git(dir, 'checkout', '--quiet', '-b', 'feature');
    writeFileSync(join(dir, 'feature.txt'), 'hi\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '--quiet', '-m', 'feature work');
    git(dir, 'checkout', '--quiet', 'main');

    const r = land({ cwd: dir, branch: 'feature', into: 'dev', push: false });
    assert.equal(r.result, 'landed');
    assert.ok(r.sha);
    assert.ok(rev(dir, 'refs/heads/dev'));
    const onLane = git(dir, 'log', '-1', '--format=%s', 'dev');
    assert.match(onLane, /Merge branch 'feature' into dev/);
  });

  it('reports "nothing" once the branch is already in the lane', () => {
    const dir = initRepo(join(tmp, 'repo5'));
    git(dir, 'checkout', '--quiet', '-b', 'feature');
    writeFileSync(join(dir, 'feature.txt'), 'hi\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '--quiet', '-m', 'feature work');
    git(dir, 'checkout', '--quiet', 'main');
    land({ cwd: dir, branch: 'feature', into: 'dev', push: false });
    const r2 = land({ cwd: dir, branch: 'feature', into: 'dev', push: false });
    assert.equal(r2.result, 'nothing');
  });

  it('reports a conflict and leaves the lane untouched', () => {
    const dir = initRepo(join(tmp, 'repo6'));
    writeFileSync(join(dir, 'shared.txt'), 'base\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '--quiet', '-m', 'shared base');
    git(dir, 'branch', '-f', 'dev');

    git(dir, 'checkout', '--quiet', '-b', 'feature');
    writeFileSync(join(dir, 'shared.txt'), 'feature change\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '--quiet', '-m', 'feature edits shared');

    git(dir, 'checkout', '--quiet', 'dev');
    writeFileSync(join(dir, 'shared.txt'), 'lane change\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '--quiet', '-m', 'lane edits shared');
    git(dir, 'checkout', '--quiet', 'main');

    const before = rev(dir, 'refs/heads/dev');
    const r = land({ cwd: dir, branch: 'feature', into: 'dev', push: false });
    assert.equal(r.result, 'conflict');
    assert.equal(rev(dir, 'refs/heads/dev'), before, 'the lane never moved');
    assert.equal(dirtyFiles(dir).length, 0, 'the merge was aborted, not left half-done');
  });

  it('refuses a dirty worktree instead of landing it', () => {
    const dir = initRepo(join(tmp, 'repo7'));
    const wt = join(tmp, 'repo7-wt');
    git(dir, 'checkout', '--quiet', '-b', 'feature');
    writeFileSync(join(dir, 'feature.txt'), 'hi\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '--quiet', '-m', 'feature work');
    git(dir, 'checkout', '--quiet', 'main');
    git(dir, 'worktree', 'add', '--quiet', wt, 'feature');
    writeFileSync(join(wt, 'uncommitted.txt'), 'oops');

    const r = land({ cwd: dir, branch: 'feature', into: 'dev', push: false });
    assert.equal(r.result, 'dirty');
    rmSync(wt, { recursive: true, force: true });
  });
});

describe('release()', () => {
  it('refuses when release mode is hold', async () => {
    const dir = initRepo(join(tmp, 'repo8'));
    updateState(dir, (s) => ({ ...s, release: { mode: 'hold' } }));
    const r = await release({ cwd: dir, push: false });
    assert.equal(r.result, 'hold');
  });

  it('fast-forwards main to the lane head once a full-green gate record exists', async () => {
    const dir = initRepo(join(tmp, 'repo9'));
    git(dir, 'checkout', '--quiet', 'dev');
    writeFileSync(join(dir, 'work.txt'), 'done\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '--quiet', '-m', 'dev work');
    git(dir, 'checkout', '--quiet', 'main');
    const sha = rev(dir, 'refs/heads/dev');

    // Fake a green full-gate record for this sha (gate.mjs's own tests cover running the gate itself).
    const { gate } = repo(dir);
    writeJson(join(gate, 'runs', `${sha}.json`), { sha, lane: 'dev', ok: true, full: true, stages: [] });
    writeStatus(gate, { lanes: { dev: { lastGreen: { sha, at: new Date().toISOString() } } } });

    const r = await release({ cwd: dir, push: false });
    assert.equal(r.result, 'released');
    assert.equal(rev(dir, 'refs/heads/main'), sha);
  });

  it('an auto release never runs the gate itself', async () => {
    const dir = initRepo(join(tmp, 'repo10'));
    git(dir, 'checkout', '--quiet', 'dev');
    writeFileSync(join(dir, 'work.txt'), 'done\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '--quiet', '-m', 'dev work');
    git(dir, 'checkout', '--quiet', 'main');

    const r = await release({ cwd: dir, auto: true, push: false });
    assert.equal(r.result, 'not-green');
  });
});

/** A commit on `branch` that writes `file`; leaves `dir` on main. */
function commitOn(dir, branch, file, text, msg) {
  git(dir, 'checkout', '--quiet', branch);
  writeFileSync(join(dir, file), text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', msg);
  git(dir, 'checkout', '--quiet', 'main');
}

describe('lane rollover', () => {
  it('carries the old lane into a new lane when it merges cleanly, and records it', () => {
    const dir = initRepo(join(tmp, 'roll1'));
    commitOn(dir, 'dev', 'fix.txt', 'web gate deps\n', 'fix: web gate deps');
    const r = switchLane(dir, { lane: 'dev2', from: 'main', create: true });
    assert.equal(r.result, 'created');
    assert.equal(r.carried.length, 1);
    assert.match(r.carried[0], /fix: web gate deps/);
    assert.ok(git(dir, 'merge-base', '--is-ancestor', 'dev', 'dev2') === '', 'dev is in dev2');
    assert.match(git(dir, 'log', '-1', '--format=%s', 'dev2'), /Carry lane 'dev' into dev2/);
    assert.equal(readState(dir).predecessors.dev2, 'dev');
    assert.deepEqual(laneGaps(dir, readState(dir), 'dev2'), []);
  });

  it('refuses the switch on a conflict, names the commits and leaves no lane behind', () => {
    const dir = initRepo(join(tmp, 'roll2'));
    commitOn(dir, 'dev', 'shared.txt', 'dev side\n', 'dev edits shared');
    git(dir, 'branch', 'other', 'main');
    commitOn(dir, 'other', 'shared.txt', 'other side\n', 'other edits shared');
    const r = switchLane(dir, { lane: 'dev2', from: 'other', create: true, activate: true });
    assert.equal(r.result, 'refused');
    assert.equal(r.commits.length, 1);
    assert.match(r.why, /dev edits shared/);
    assert.equal(rev(dir, 'refs/heads/dev2'), null, 'the half-made lane is deleted');
    assert.equal(readState(dir).land, 'dev', 'the land lane did not switch');

    // land-into an existing lane is refused the same way, and that lane stays put
    git(dir, 'branch', 'dev3', 'other');
    const before = rev(dir, 'refs/heads/dev3');
    const r2 = switchLane(dir, { lane: 'dev3' });
    assert.equal(r2.result, 'refused');
    assert.equal(rev(dir, 'refs/heads/dev3'), before);
    assert.equal(readState(dir).land, 'dev');
  });

  it('status warns while the old lane holds unreleased commits the land lane lacks; land refuses', () => {
    const dir = initRepo(join(tmp, 'roll3'));
    switchLane(dir, { lane: 'dev2', from: 'main', create: true, activate: true });
    commitOn(dir, 'dev', 'late.txt', 'late fix\n', 'late fix on the old lane');
    const gaps = laneGaps(dir, readState(dir));
    assert.equal(gaps.length, 1);
    assert.equal(gaps[0].lane, 'dev');
    assert.match(gaps[0].commits[0], /late fix on the old lane/);

    git(dir, 'checkout', '--quiet', '-b', 'feature');
    writeFileSync(join(dir, 'f.txt'), 'f\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '--quiet', '-m', 'feature');
    git(dir, 'checkout', '--quiet', 'main');
    const r = land({ cwd: dir, branch: 'feature', push: false });
    assert.equal(r.result, 'lane-behind');
    assert.equal(r.from, 'dev');
    assert.match(r.why, /lanes carry dev dev2/);
  });

  it('no warning once the old lane is fully released to main', () => {
    const dir = initRepo(join(tmp, 'roll4'));
    commitOn(dir, 'dev', 'done.txt', 'done\n', 'released work');
    git(dir, 'merge', '--quiet', '--ff-only', 'dev'); // main ← dev: a release
    git(dir, 'branch', 'dev2', 'main~1'); // a lane cut before the release
    updateState(dir, (s) => ({ ...s, land: 'dev2', lanes: ['dev', 'dev2'] }));
    assert.deepEqual(laneGaps(dir, readState(dir)), []);
    const r = switchLane(dir, { lane: 'dev3', from: 'main', create: true });
    assert.equal(r.carried.length, 0);
  });
});

describe('land() with generated files', () => {
  // docs/lineage.md is generated from specs/*.txt, as lineage.md is from the specs in this repo
  const GEN = ['sh', '-c', 'cat specs/*.txt > docs/lineage.md'];
  function genRepo(dir) {
    initRepo(dir);
    mkdirSync(join(dir, 'specs'));
    mkdirSync(join(dir, 'docs'));
    writeFileSync(join(dir, '.gitattributes'), 'docs/lineage.md generated\n');
    writeFileSync(join(dir, 'specs', '0.txt'), 'base\n');
    writeFileSync(join(dir, 'docs', 'lineage.md'), 'base\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '--quiet', '-m', 'specs + generated doc');
    git(dir, 'branch', '-f', 'dev');
    return dir;
  }
  /** A branch off main that adds specs/<name>.txt and regenerates the doc, in `cwd` (a checkout of it). */
  function specBranch(cwd, name) {
    writeFileSync(join(cwd, 'specs', `${name}.txt`), `${name}\n`);
    execFileSync(GEN[0], GEN.slice(1), { cwd });
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '--quiet', '-m', `add ${name} and regenerate`);
  }

  it('marks only the generated file', () => {
    const dir = genRepo(join(tmp, 'gen0'));
    assert.deepEqual(generatedFiles(dir, ['docs/lineage.md', 'specs/0.txt']), ['docs/lineage.md']);
  });

  it('lands two branches that both regenerate the doc, without a hand merge', () => {
    const dir = genRepo(join(tmp, 'gen1'));
    const wt = join(tmp, 'gen1-b');
    git(dir, 'checkout', '--quiet', '-b', 'a');
    specBranch(dir, 'a');
    git(dir, 'checkout', '--quiet', 'main');
    git(dir, 'worktree', 'add', '--quiet', '-b', 'b', wt, 'main');
    specBranch(wt, 'b');
    git(dir, 'checkout', '--quiet', '-b', 'c', 'main');
    specBranch(dir, 'c');
    git(dir, 'checkout', '--quiet', 'main');

    assert.equal(land({ cwd: dir, branch: 'a', into: 'dev', push: false, generate: GEN }).result, 'landed');
    // b has a worktree: the lane merges into it there first (step 1)
    const rb = land({ cwd: dir, branch: 'b', into: 'dev', push: false, generate: GEN });
    assert.equal(rb.result, 'landed', rb.why);
    // c has none: the conflict comes up in the scratch merge (step 2)
    const rc = land({ cwd: dir, branch: 'c', into: 'dev', push: false, generate: GEN });
    assert.equal(rc.result, 'landed', rc.why);
    assert.equal(git(dir, 'show', 'dev:docs/lineage.md'), 'base\na\nb\nc');
    assert.equal(dirtyFiles(wt).length, 0, 'the branch worktree is left clean');
    rmSync(wt, { recursive: true, force: true });
  });

  it('still hands back a conflict that is not only in generated files', () => {
    const dir = genRepo(join(tmp, 'gen2'));
    git(dir, 'checkout', '--quiet', '-b', 'a');
    writeFileSync(join(dir, 'specs', '0.txt'), 'from a\n');
    execFileSync(GEN[0], GEN.slice(1), { cwd: dir });
    git(dir, 'commit', '--quiet', '-am', 'a');
    git(dir, 'checkout', '--quiet', '-b', 'b', 'main');
    writeFileSync(join(dir, 'specs', '0.txt'), 'from b\n');
    execFileSync(GEN[0], GEN.slice(1), { cwd: dir });
    git(dir, 'commit', '--quiet', '-am', 'b');
    git(dir, 'checkout', '--quiet', 'main');
    assert.equal(land({ cwd: dir, branch: 'a', into: 'dev', push: false, generate: GEN }).result, 'landed');
    const before = rev(dir, 'refs/heads/dev');
    const r = land({ cwd: dir, branch: 'b', into: 'dev', push: false, generate: GEN });
    assert.equal(r.result, 'conflict');
    assert.deepEqual(r.files.sort(), ['docs/lineage.md', 'specs/0.txt']);
    assert.equal(rev(dir, 'refs/heads/dev'), before);
    assert.equal(readFileSync(join(dir, 'specs', '0.txt'), 'utf8'), 'base\n');
  });
});

describe('land() with land tests (checks.land)', () => {
  const FAIL = 'tests/test_a.py::test_x';
  // fails while bad.txt is in the tree, naming one test the way pytest's short summary does
  const unit = (extra = {}) => ({ name: 'unit', cmd: ['sh', '-c', `if [ -f bad.txt ]; then echo "FAILED ${FAIL} - boom"; exit 1; fi; echo ok`], retries: 0, ...extra });
  /** A repo whose project.json has `stages` as checks.land, and a worktree branch `feature` off dev with one commit (bad.txt when `bad`). */
  function landRepo(name, stages, { bad = false } = {}) {
    const dir = initRepo(join(tmp, name));
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'project.json'), JSON.stringify({ name, checks: { quick: [], land: stages } }));
    git(dir, 'add', '-A');
    git(dir, 'commit', '--quiet', '-m', 'project.json');
    git(dir, 'branch', '-f', 'dev');
    const wt = join(tmp, `${name}-wt`);
    git(dir, 'worktree', 'add', '--quiet', '-b', 'feature', wt, 'dev');
    writeFileSync(join(wt, bad ? 'bad.txt' : 'good.txt'), 'x\n');
    git(wt, 'add', '-A');
    git(wt, 'commit', '--quiet', '-m', 'feature work');
    return { dir, wt };
  }

  it('lands once the land tests pass, and says so in the merge', () => {
    const { dir } = landRepo('lt-pass', [unit()]);
    const r = land({ cwd: dir, branch: 'feature', into: 'dev', push: false });
    assert.equal(r.result, 'landed', r.why);
    assert.deepEqual(r.tested, ['unit']);
    assert.match(git(dir, 'log', '-1', '--format=%b', 'dev'), /land tests \(unit\)/);
  });

  it('refuses a branch that fails them (test-failed), names the test and leaves the lane alone', () => {
    const { dir } = landRepo('lt-fail', [unit()], { bad: true });
    const before = rev(dir, 'refs/heads/dev');
    const r = land({ cwd: dir, branch: 'feature', into: 'dev', push: false });
    assert.equal(r.result, 'test-failed');
    assert.equal(r.stage, 'unit');
    assert.deepEqual(r.failures, [FAIL]);
    assert.match(r.detail, /boom/);
    assert.equal(rev(dir, 'refs/heads/dev'), before);
  });

  it('the Stop hook blocks on it with the test names; stopping again unchanged lands without them', () => {
    const { dir, wt } = landRepo('lt-hook', [unit()], { bad: true });
    const before = rev(dir, 'refs/heads/dev');
    const first = landCheck(wt);
    assert.ok(first.block, 'blocked');
    assert.match(first.block, /land test `unit`/);
    assert.match(first.block, new RegExp(FAIL.replace(/[.]/g, '\\.')));
    assert.match(first.block, /Fix it, commit, and finish again/);
    assert.equal(rev(dir, 'refs/heads/dev'), before);
    // a fresh stop on the same HEAD: a note, not a loop
    assert.match(landCheck(wt).message, /not landed \(test-failed/);
    const again = landCheck(wt, { again: true });
    assert.match(again.message, /land tests skipped/);
    assert.ok(git(dir, 'merge-base', '--is-ancestor', 'feature', 'dev') === '', 'feature is in dev');
  });

  it('lands with a note when every failing test already fails at the lane head', () => {
    const { dir } = landRepo('lt-red', [unit()], { bad: true });
    const laneSha = rev(dir, 'refs/heads/dev');
    writeStatus(repo(dir).gate, { lanes: { dev: { lastRed: { sha: laneSha, stage: 'test', failures: [FAIL] } } } });
    const r = land({ cwd: dir, branch: 'feature', into: 'dev', push: false });
    assert.equal(r.result, 'landed', r.why);
    assert.ok(r.notes.some((n) => /already red at dev/.test(n)), r.notes.join(' | '));
  });

  it('skips a stage that passed on the same tree before', () => {
    const count = join(tmp, 'lt-cache-count');
    const { wt } = landRepo('lt-cache', [{ name: 'counted', cmd: ['sh', '-c', `echo run >> ${count}`], retries: 0 }]);
    const laneSha = rev(wt, 'refs/heads/dev');
    const a = runLandTests(wt, { lane: 'dev', laneSha });
    const b = runLandTests(wt, { lane: 'dev', laneSha });
    assert.ok(a.ok && b.ok);
    assert.equal(readFileSync(count, 'utf8'), 'run\n', 'ran once');
    assert.match(b.notes[0], /passed before on this tree/);
    writeFileSync(join(wt, 'more.txt'), 'y\n');
    git(wt, 'add', '-A');
    git(wt, 'commit', '--quiet', '-m', 'more');
    runLandTests(wt, { lane: 'dev', laneSha });
    assert.equal(readFileSync(count, 'utf8'), 'run\nrun\n', 'a new tree runs again');
  });

  it('is busy when every machine-wide slot is taken (a live owner), and frees a dead owner’s slot', () => {
    const { dir } = landRepo('lt-busy', [unit()]);
    mkdirSync(crewPath('land-slots'), { recursive: true });
    const held = [0, 1].map((i) => lock(crewPath('land-slots', `slot-${i}`), 'someone', 60));
    try {
      const r = land({ cwd: dir, branch: 'feature', into: 'dev', push: false, landWaitMin: 0 });
      assert.equal(r.result, 'busy');
      assert.match(r.why, /slots busy/);
    } finally {
      held.forEach((release) => release?.());
    }
    // a slot whose owner died is free again
    mkdirSync(crewPath('land-slots', 'slot-0'), { recursive: true });
    writeFileSync(crewPath('land-slots', 'slot-0', 'owner'), 'gone 2026-01-01T00:00:00Z pid 999999\n');
    const r = land({ cwd: dir, branch: 'feature', into: 'dev', push: false, landWaitMin: 0 });
    assert.equal(r.result, 'landed', r.why);
  });

  it('lands with a note when a stage times out', () => {
    const { dir } = landRepo('lt-timeout', [{ name: 'slow', cmd: ['sleep', '30'], timeoutMin: 0.03, retries: 0 }]);
    const r = land({ cwd: dir, branch: 'feature', into: 'dev', push: false });
    assert.equal(r.result, 'landed', r.why);
    assert.ok(r.notes.some((n) => /slow timed out/.test(n)), r.notes.join(' | '));
    assert.deepEqual(r.tested, []);
  });

  it('skips a land stage whose inputs did not change relative to the lane, and seeds the gate pass cache', () => {
    const pyCount = join(tmp, 'lt-scoped-py');
    const webCount = join(tmp, 'lt-scoped-web');
    const pyStage = { name: 'py', cmd: ['sh', '-c', `echo run >> ${pyCount}`], inputs: [':(exclude)web'], retries: 0 };
    const webStage = { name: 'web', cmd: ['sh', '-c', `echo run >> ${webCount}`], inputs: ['web'], retries: 0 };
    const { dir, wt } = landRepo('lt-scoped', [pyStage, webStage]);
    // Put a web-only change on feature (undoing feature.txt so only web/ differs from dev)
    git(wt, 'reset', '--hard', 'dev');
    mkdirSync(join(wt, 'web'), { recursive: true });
    writeFileSync(join(wt, 'web', 'app.js'), 'export const x = 1;\n');
    git(wt, 'add', '-A');
    git(wt, 'commit', '--quiet', '-m', 'web only');
    const laneSha = rev(wt, 'refs/heads/dev');
    const res = runLandTests(wt, { lane: 'dev', laneSha });
    assert.ok(res.ok, res.why);
    assert.equal(readFileSync(webCount, 'utf8'), 'run\n', 'web stage ran');
    assert.throws(() => readFileSync(pyCount, 'utf8'), 'python stage skipped');
    assert.ok(res.notes.some((n) => /skipped unchanged inputs \(py\)/.test(n)), res.notes.join(' | '));
    // Gate cache is already seeded for webStage on HEAD
    const headSha = rev(wt, 'HEAD');
    const gKey = stageKey(wt, headSha, webStage, { base: laneSha, main: dir });
    const hit = lookupGatePass(repo(wt).gate, gKey);
    assert.ok(hit && hit.stage === 'web', 'gate pass cache seeded from land pass');
  });

  it('runChecks skips quick checks whose inputs did not change since base', () => {
    const dir = initRepo(join(tmp, 'quick-scoped'));
    const base = rev(dir, 'HEAD');
    mkdirSync(join(dir, 'web'), { recursive: true });
    writeFileSync(join(dir, 'web', 'page.svelte'), '<p>hi</p>\n');
    const checks = [
      { name: 'py', cmd: ['sh', '-c', 'exit 1'], inputs: [':(exclude)web'] },
      { name: 'web', cmd: ['sh', '-c', 'echo web-ok'], inputs: ['web'] },
    ];
    const r = runChecks(dir, checks, { tokens: { base } });
    assert.ok(r.ok, r.out);
    assert.equal(r.stages[0].status, 'skipped');
    assert.equal(r.stages[1].status, 'pass');
  });
});
