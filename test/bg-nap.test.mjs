import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nap, poke, wakeAt } from '../cli/engine/bg.mjs';

test('nap: a poke that came during the tick (after `since`) wakes the next nap at once', async () => {
  const seen = wakeAt();
  await new Promise((r) => setTimeout(r, 5));
  poke(); // e.g. resume pressed while the tick ran
  const t = Date.now();
  assert.equal(await nap(60_000, 10, seen), 'poked');
  assert.ok(Date.now() - t < 100);
});

test('nap: no poke since `since` sleeps the full time', async () => {
  poke();
  assert.equal(await nap(30, 10, wakeAt()), 'slept');
});
