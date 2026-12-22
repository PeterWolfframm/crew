import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ensureGarden, gardenConfig, gardenLine } from '../cli/engine/garden.mjs';

const fakeSpawn = (calls) => (cmd, args, opts) => {
  calls.push({ cmd, args, opts });
  return { pid: 4242, unref() {}, on() {} };
};
const withDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'garden-'));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'cli.mjs'), '');
  writeFileSync(join(process.env.CREW_HOME, 'garden.json'), JSON.stringify({ dir, port: 4799 }));
  return dir;
};

test('gardenConfig: garden.localhost:4790 by default, CREW_GARDEN=off turns it off', () => {
  const c = gardenConfig({});
  assert.equal(c.url.endsWith(':4790') || c.url.endsWith(':4799'), true);
  assert.equal(gardenConfig({ CREW_GARDEN: 'off' }).off, true);
});

test('ensureGarden: nothing spawns when off or already up', async () => {
  const calls = [];
  assert.equal((await ensureGarden({ env: { CREW_GARDEN: 'off' }, spawnFn: fakeSpawn(calls) })).state, 'off');
  withDir();
  assert.equal((await ensureGarden({ env: {}, up: async () => true, spawnFn: fakeSpawn(calls) })).state, 'up');
  assert.equal(calls.length, 0);
});

test('ensureGarden: starts it detached on the port, once per minute, and says missing without a nightgarden', async () => {
  const dir = withDir();
  const calls = [];
  const r = await ensureGarden({ env: {}, up: async () => false, spawnFn: fakeSpawn(calls), now: 1e12 });
  assert.equal(r.state, 'started');
  assert.equal(r.url, 'http://garden.localhost:4799');
  assert.deepEqual(calls[0].args, [join(dir, 'src', 'cli.mjs'), '--port', '4799']);
  assert.equal(calls[0].opts.detached, true);
  assert.equal((await ensureGarden({ env: {}, up: async () => false, spawnFn: fakeSpawn(calls), now: 1e12 + 5000 })).state, 'starting');
  assert.equal(calls.length, 1);
  writeFileSync(join(process.env.CREW_HOME, 'garden.json'), JSON.stringify({ dir: join(dir, 'nope') }));
  const m = await ensureGarden({ env: {}, up: async () => false, spawnFn: fakeSpawn(calls), now: 2e12 });
  assert.equal(m.state, 'missing');
  assert.match(gardenLine(m), /not started/);
});
