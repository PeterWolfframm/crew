// The runner view: the stage-output parser, the live file the runner writes, the runner's stage
// environment, and the view's frame.
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const tmp = mkdtempSync(join(tmpdir(), 'crew-runner-view-'));
process.env.CREW_HOME = join(tmp, 'home');
process.env.LANES_NO_NOTIFY = '1';
mkdirSync(process.env.CREW_HOME, { recursive: true });

const { parseTail, progressTracker } = await import('../plugin/lib/lanes/progress.mjs');
const { gateEnv, liveTail } = await import('../cli/runner/runner.mjs');
const { file } = await import('../cli/engine/state.mjs');
const { frame, lineText, dur, tourHint } = await import('../cli/ui/view.mjs');

describe('parseTail()', () => {
  it('pytest-xdist verbose: in-flight tests, finished ones newest first, failures, progress', () => {
    const p = parseTail(
      [
        'created: 2/2 workers',
        'tests/a.py::test_one ',
        'tests/a.py::test_two ',
        '[gw0] [  5%] PASSED tests/a.py::test_one ',
        'tests/b.py::test_three[x-1] ',
        '[gw1] [ 10%] FAILED tests/a.py::test_two ',
        '[gw0] [ 15%] SKIPPED tests/c.py::test_skip ',
      ].join('\n'),
    );
    assert.equal(p.progress, 15);
    assert.deepEqual(p.running, ['tests/b.py::test_three[x-1]']);
    assert.deepEqual(p.recent.map((d) => [d.name, d.status]), [['tests/c.py::test_skip', 'skip'], ['tests/a.py::test_two', 'fail'], ['tests/a.py::test_one', 'pass']]);
    assert.deepEqual(p.failed, ['tests/a.py::test_two']);
    assert.equal(p.passed, 1);
  });

  it('pytest verbose without xdist, and the short summary', () => {
    const p = parseTail('tests/a.py::test_one PASSED [ 50%]\ntests/a.py::test_two FAILED [100%]\n=== short test summary info ===\nFAILED tests/a.py::test_two - assert 1 == 2\n1 failed, 1 passed in 0.1s');
    assert.equal(p.progress, 100);
    assert.deepEqual(p.failed, ['tests/a.py::test_two']);
    assert.deepEqual(p.running, []);
  });

  it('pytest -q: progress only', () => {
    const p = parseTail('........................ [ 12%]\n......F................. [ 47%]');
    assert.equal(p.progress, 47);
    assert.deepEqual(p.recent, []);
  });

  it('vitest file lines', () => {
    const p = parseTail(' ✓ src/a.test.ts (12 tests) 34ms\n ❯ src/b.test.ts (3 tests | 1 failed) 20ms\n FAIL  src/b.test.ts > suite > breaks');
    assert.deepEqual(p.recent.map((d) => [d.name, d.status]), [['src/b.test.ts', 'fail'], ['src/a.test.ts', 'pass']]);
    assert.ok(p.failed.includes('src/b.test.ts > suite > breaks'));
  });

  it('playwright list reporter: progress from the count', () => {
    const p = parseTail('Running 4 tests using 2 workers\n  ✓  1 [chromium] › a.spec.ts:3:5 › opens (1.2s)\n  ✘  2 [chromium] › b.spec.ts:9:1 › saves (3.0s)');
    assert.equal(p.progress, 50);
    assert.deepEqual(p.recent.map((d) => d.status), ['fail', 'pass']);
    assert.equal(p.recent[1].name, '[chromium] › a.spec.ts › opens');
  });

  it('step lists: a step still running, then done', () => {
    const p = parseTail('  ✓ web/lint                     14.7s\n  … wasm/build                 still running (60s, last output 12s ago)\n  … wasm/server                still running (60s)\n  ✓ wasm/build                  171.0s');
    assert.deepEqual(p.running, ['wasm/server']);
    assert.deepEqual(p.recent.map((d) => d.name), ['wasm/build', 'web/lint']);
  });

  it('a tracker keeps failures that scrolled out of the tail, until the stage changes', () => {
    const t = progressTracker();
    t('a test', '[gw0] [  1%] FAILED tests/a.py::test_early ');
    const later = t('a test', '[gw0] [ 90%] PASSED tests/z.py::test_late ');
    assert.deepEqual(later.failed, ['tests/a.py::test_early']);
    assert.equal(later.failedN, 1);
    assert.deepEqual(t('a db', '[gw0] [ 2%] PASSED tests/d.py::test_d ').failed, []);
  });
  it('a tracker says which test of how many: by name, by vitest file counts, or from the percentage', () => {
    const t = progressTracker();
    t('a test', 'created: 8/8 workers\n8 workers [200 items]\n[gw0] [  1%] PASSED tests/a.py::test_a ');
    const on = t('a test', '[gw1] [  2%] PASSED tests/b.py::test_b \n[gw0] [  1%] PASSED tests/a.py::test_a ');
    assert.deepEqual(on.count, { done: 2, total: 200, about: false }, 'the total scrolled out and is kept; a test seen twice counts once');
    const v = progressTracker();
    assert.deepEqual(v('web', ' ✓ src/a.test.ts (12 tests) 34ms\n ❯ src/b.test.ts (3 tests | 1 failed) 9ms').count, { done: 15, total: null, about: false });
    const q = progressTracker();
    assert.deepEqual(q('db', 'collected 1980 items\n........ [ 25%]').count, { done: 495, total: 1980, about: true });
    assert.equal(progressTracker()('x', 'nothing to see').count, null);
  });
});

describe('the runner side', () => {
  it('gate stages get pytest at verbosity 1, on top of any PYTEST_ADDOPTS already set', () => {
    assert.deepEqual(gateEnv({}), { PYTEST_ADDOPTS: '--verbosity=1' });
    assert.deepEqual(gateEnv({ PYTEST_ADDOPTS: '-p no:cacheprovider' }), { PYTEST_ADDOPTS: '-p no:cacheprovider --verbosity=1' });
  });

  it('the live file names its stage and carries the parsed tests', () => {
    const write = liveTail('one', () => ({ stage: 'test', sha: 'abc' }), { every: 0 });
    write('tests/a.py::test_x \n[gw0] [ 40%] FAILED tests/a.py::test_y ');
    const live = JSON.parse(readFileSync(file.live('one'), 'utf8'));
    assert.equal(live.stage, 'test');
    assert.equal(live.tests.progress, 40);
    assert.deepEqual(live.tests.running, ['tests/a.py::test_x']);
    assert.deepEqual(live.tests.failed, ['tests/a.py::test_y']);
  });
});

describe('the runner view', () => {
  const now = Date.now();
  const iso = (ms) => new Date(now - ms).toISOString();
  const snap = ({ current = true, alive = true, paused = false, tests = true } = {}) => ({
    run: null,
    lastRun: null,
    runner: {
      alive,
      last: { line: 'one/dev abc: green', at: iso(60_000) },
      current: current ? { repo: 'one', lane: 'dev', sha: 'abcdef1234', since: iso(300_000), stage: 'test', stageSince: iso(90_000), idx: 1, of: 3, names: ['quick', 'test', 'db'], done: [{ name: 'quick', status: 'pass', ms: 72_000 }] } : null,
    },
    live: current ? { at: iso(1000), stage: 'test', sha: 'abcdef1234', tail: Array.from({ length: 80 }, (_, i) => `line ${i} `.repeat(20)).join('\n'), tests: tests ? { progress: 47, running: ['tests/r.py::test_now'], recent: Array.from({ length: 40 }, (_, i) => ({ name: `tests/t.py::test_${i}`, status: i % 7 ? 'pass' : 'fail' })), failed: ['tests/t.py::test_0'], failedN: 3, passed: 30, skipped: 0 } : null } : null,
    requests: { 'two-with-a-very-long-name': { at: iso(30_000), reason: 'revert' } },
    runnerPaused: paused,
    runnerLog: Array.from({ length: 40 }, (_, i) => `2026-12-17 07:${String(i).padStart(2, '0')}  one/dev abc${i}: ${i % 5 ? 'green' : 'RED test (code)'}`),
    cap: 1,
    freeGB: 100,
    feed: [],
    inbox: {},
    repos: ['one', 'two-with-a-very-long-name', 'three'].map((nm) => ({ name: nm, lane: 'dev', head: 'abcdef1234', path: '/x', units: [], counts: {}, project: {}, gate: { lastGreen: { sha: 'abc', at: iso(3_600_000) }, lastRun: { sha: 'abc', at: iso(3_600_000) }, lastRed: nm === 'three' ? { sha: 'abcdef1234', at: iso(10), stage: 'db', cause: 'code' } : null, firstBad: nm === 'three' ? { land: 'worktree-bad' } : null } })),
  });
  const record = { sha: 'abcdef1234', at: iso(60_000), ok: false, stages: [{ name: 'quick', status: 'pass', ms: 60_000 }, { name: 'db', status: 'fail', ms: 9_000, failures: Array.from({ length: 9 }, (_, i) => `tests/db.py::test_${i}`) }] };

  for (const [cols, rows] of [[80, 24], [120, 40], [40, 10], [200, 70], [100, 6]]) {
    for (const [label, o] of [['gating', {}], ['idle', { current: false }], ['down', { alive: false }], ['paused', { paused: true }], ['no tests parsed', { tests: false }]]) {
      it(`${cols}×${rows}, ${label}: one line shorter than the terminal, no line too wide`, () => {
        for (const detail of [false, true]) {
          const f = frame(snap(o), { cols, rows, view: 'runner', sel: 2, detail, record, now });
          assert.equal(f.lines.length, Math.max(6, rows - 1));
          for (const l of f.lines) assert.ok(lineText(l).length <= Math.max(20, cols - 1), `${lineText(l).length} > ${cols - 1}: ${lineText(l)}`);
          assert.equal(f.rows.length, 3);
        }
      });
    }
  }

  it('shows the stages, the running test, the failures, the lanes and the history', () => {
    const text = frame(snap(), { cols: 140, rows: 50, view: 'runner', sel: 2, detail: true, record, now }).lines.map(lineText).join('\n');
    assert.match(text, /testing one\/dev @ abcdef1/);
    assert.match(text, /✓ quick 1m12 · . test 1m30 47% · ○ db/);
    assert.match(text, /tests\/r\.py::test_now/);
    assert.match(text, /✗ tests\/t\.py::test_0/);
    assert.match(text, /… 2 more failed/);
    assert.match(text, /❯ three .*RED db/);
    assert.match(text, /asked .*\(revert\)/);
    assert.match(text, /db: tests\/db\.py::test_0/);
    assert.match(text, /one\/dev abc39: green/);
  });

  it('durations', () => {
    assert.equal(dur(9_000), '9s');
    assert.equal(dur(72_000), '1m12');
    assert.equal(dur(3_780_000), '1h03');
  });

  it('the tour: an intro, a card per repo, a summary; every step fits', () => {
    for (const step of [0, 1, 2, 3, 4, 9]) {
      for (const [cols, rows] of [[80, 24], [40, 10], [160, 50]]) {
        const f = frame(snap(), { cols, rows, view: 'tour', sel: step, now });
        assert.equal(f.lines.length, Math.max(6, rows - 1));
        for (const l of f.lines) assert.ok(lineText(l).length <= Math.max(20, cols - 1));
      }
    }
    const card = frame(snap(), { cols: 140, rows: 40, view: 'tour', sel: 3, now }).lines.map(lineText).join('\n');
    assert.match(card, /three/);
    assert.match(card, /width +◀ 0 ▶ +nothing launches/);
    assert.match(card, /lane is red \(db\)/);
    const end = frame({ ...snap(), repos: snap().repos.map((r) => ({ ...r, project: { crew: { maxParallel: 4 } } })) }, { cols: 140, rows: 40, view: 'tour', sel: 4, now }).lines.map(lineText).join('\n');
    assert.match(end, /total 12 unit\(s\) at once · over 10/);
  });

  it('tour hints', () => {
    assert.match(tourHint({ counts: { queued: 3 }, project: { crew: { maxParallel: 0 } }, gate: {} })[0], /3 unit\(s\) queued that never launch/);
    assert.match(tourHint({ gateOff: true, project: { crew: {} } })[0], /never tests/);
    assert.match(tourHint({ counts: { queued: 2 }, project: { crew: { maxParallel: 2 } }, gate: {} })[0], /fine/);
  });
});
