// Already-run detection: a plan is run when a queued unit names it (by file name, since planners write
// repo-relative paths) and was added after the plan's last edit, or the inbox says it was planned.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.CREW_HOME = mkdtempSync(join(tmpdir(), 'crew-ran-'));
const { ranOf, unitsByPlan } = await import('../cli/engine/ran.mjs');
const { updateQueue } = await import('../cli/engine/state.mjs');

const repos = [{ name: 'alpha' }];
const T0 = Date.parse('2026-11-25T10:00:00Z');

test('a unit added after the plan was last edited marks the plan run', () => {
  updateQueue('alpha', (q) => ({ units: [{ id: 'u1', plan: 'plans/ship-it.md', state: 'landed', addedAt: new Date(T0 + 60_000).toISOString() }, { id: 'u2', plan: 'plans/ship-it.md', state: 'queued', addedAt: new Date(T0 + 60_000).toISOString() }] }));
  const idx = unitsByPlan(repos);
  const got = ranOf({ path: '/Users/x/.claude/plans/ship-it.md', mtime: T0 }, idx, {});
  assert.deepEqual(got, { repo: 'alpha', units: 2, landed: 1 });
});

test('a plan edited after its units were added is new again', () => {
  const idx = unitsByPlan(repos);
  assert.equal(ranOf({ path: '/x/ship-it.md', mtime: T0 + 3_600_000 }, idx, {}), null);
});

test('an unrelated plan name is not run', () => {
  const idx = unitsByPlan(repos);
  assert.equal(ranOf({ path: '/x/other.md', mtime: T0 }, idx, {}), null);
});

test('an inbox record of a planning run counts, with no units', () => {
  const idx = unitsByPlan(repos);
  const inbox = { '/x/planned.md': { status: 'added', mtime: T0, repo: 'alpha' } };
  assert.deepEqual(ranOf({ path: '/x/planned.md', mtime: T0 }, idx, inbox), { repo: 'alpha', units: 0, landed: 0 });
  assert.equal(ranOf({ path: '/x/planned.md', mtime: T0 + 3_600_000 }, idx, inbox), null);
});

test('a plan run in another repo does not count for the repo the plan is matched to', () => {
  updateQueue('beta', () => ({ units: [{ id: 'b1', plan: 'docs/beta-only.md', state: 'queued', addedAt: new Date(T0 + 60_000).toISOString() }] }));
  const idx = unitsByPlan([{ name: 'alpha' }, { name: 'beta' }]);
  assert.equal(ranOf({ path: '/x/beta-only.md', mtime: T0, repo: 'alpha' }, idx, {}), null);
  assert.equal(ranOf({ path: '/x/beta-only.md', mtime: T0, repo: 'beta' }, idx, {}).units, 1);
});
