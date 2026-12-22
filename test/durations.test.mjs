import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { durationsOf, summary } from '../cli/engine/durations.mjs';

const run = (at, stages, lane = 'dev') => ({ at: `2026-12-${String(at).padStart(2, '0')}T10:00:00Z`, lane, stages });

describe('how long tests take', () => {
  it('median, slowest one in ten, newest last', () => {
    assert.deepEqual(summary([10, 30, 20]), { median: 20, p90: 30, n: 3, last: 20 });
    assert.equal(summary([]), null);
  });
  it('learns per stage and per whole run; cached, slept and overloaded runs say nothing', () => {
    const d = durationsOf([
      run(2, [{ name: 'lint', status: 'pass', ms: 2000 }, { name: 'test', status: 'pass', ms: 60_000 }]),
      run(1, [{ name: 'lint', status: 'pass', ms: 4000 }, { name: 'test', status: 'fail', ms: 80_000 }]),
      run(3, [{ name: 'lint', status: 'cached' }, { name: 'test', status: 'slept', ms: 5 }]),
      { ...run(4, [{ name: 'test', status: 'pass', ms: 1 }]), probe: true },
    ]);
    assert.deepEqual(d.stages.lint, { median: 2000, p90: 4000, n: 2, last: 2000 });
    assert.deepEqual([d.stages.test.n, d.stages.test.last], [2, 60_000], 'a red run still took its time');
    assert.deepEqual([d.whole.n, d.whole.median], [2, 62_000], 'the run with a cached stage is no whole run');
    assert.equal(d.runs, 3, 'a probe is not a run');
  });
  it('a split suite: each part, and the suite as their sum when every part ran', () => {
    const d = durationsOf([
      run(1, [{ name: 'test/a', of: 'test', status: 'pass', ms: 1000 }, { name: 'test/b', of: 'test', status: 'pass', ms: 3000 }]),
      run(2, [{ name: 'test/a', of: 'test', status: 'cached' }, { name: 'test/b', of: 'test', status: 'pass', ms: 5000 }]),
    ]);
    assert.deepEqual([d.stages['test/a'].n, d.stages['test/b'].n], [1, 2]);
    assert.deepEqual([d.stages.test.n, d.stages.test.median], [1, 4000]);
  });
  it('only the last runs count', () => {
    const d = durationsOf(Array.from({ length: 40 }, (_, i) => run(i % 28 + 1, [{ name: 's', status: 'pass', ms: 1000 * (i + 1) }])), { lookBack: 5 });
    assert.equal(d.stages.s.n, 5);
  });
});
