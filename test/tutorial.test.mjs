// `crew tutorial`: the whole tour on a throwaway folder, in a process of its own as people run it.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const CREW = join(import.meta.dirname, '..', 'cli', 'bin', 'crew.mjs');
const tmp = mkdtempSync(join(tmpdir(), 'crew-tutorial-'));
const env = { ...process.env, CREW_HOME: join(tmp, 'own') };
delete env.NODE_TEST_CONTEXT; // the example's own tests report as in a terminal
const crew = (...args) => spawnSync(process.execPath, [CREW, 'tutorial', ...args], { env, encoding: 'utf8', timeout: 120_000 });
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();

describe('crew tutorial', () => {
  it('takes the example from plan to main, with one refused land and its retry; twice; and cleans up', () => {
    const dir = join(tmp, 'tour');
    const r = crew('--fast', '--dir', dir);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /podium +blocked +land test-failed.*the fastest boat gets gold/);
    assert.match(r.stdout, /podium-fix +landed/);
    assert.match(r.stdout, /🥇 🦈 Shark/);
    const repo = join(dir, 'emoji-regatta');
    assert.equal(git(repo, 'rev-parse', 'main'), git(repo, 'rev-parse', 'dev'), 'the lane was released');
    assert.equal(git(repo, 'status', '--porcelain'), '');
    assert.ok(!existsSync(env.CREW_HOME), 'your own crew state is not touched');

    assert.match(crew('--fast', '--dir', dir).stdout, /started over/);
    assert.match(crew('clean', '--dir', dir).stdout, /removed/);
    assert.ok(!existsSync(dir));
  });

  it('never touches a folder it did not make', () => {
    const dir = join(tmp, 'mine');
    mkdirSync(dir);
    writeFileSync(join(dir, 'thesis.txt'), 'x');
    for (const args of [['--fast'], ['clean']]) {
      const r = crew(...args, '--dir', dir);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /not from crew tutorial/);
    }
    assert.ok(existsSync(join(dir, 'thesis.txt')));
  });

  it("its board refuses every change, also from its own page", async () => {
    process.env.CREW_HOME = join(tmp, 'board');
    process.env.CREW_TUTORIAL = '1';
    const { createServer } = await import('node:http');
    const { createApp } = await import('../cli/ui/server.mjs');
    let ran = 0;
    let handler;
    const s = createServer((q, a) => handler(q, a));
    await new Promise((d) => s.listen(0, '127.0.0.1', d));
    const { port } = s.address();
    handler = createApp({ port, run: async () => (ran++, '') });
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/run`, { method: 'POST', headers: { 'x-crew': '1' }, body: '{"action":"loop"}' });
      assert.equal(r.status, 403);
      assert.match(await r.text(), /tutorial/);
      assert.equal(ran, 0);
    } finally {
      delete process.env.CREW_TUTORIAL;
      s.close();
    }
  });
});
