// Permission prompts answered in the app (the hook, the question, the answer), and starting at login.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

const tmp = mkdtempSync(join(tmpdir(), 'crew-ask-'));
process.env.CREW_HOME = join(tmp, 'home');
process.env.LANES_NO_NOTIFY = '1';
process.env.CREW_LOGIN_PLIST = join(tmp, 'agents', 'com.crew.app.plist');
mkdirSync(process.env.CREW_HOME, { recursive: true });

const { file, readFeed, writeJson, writeQueue } = await import('../cli/engine/state.mjs');
const { answerAsk, answerFile, askFile, asking, openAsks, putAsk } = await import('../cli/engine/asks.mjs');
const { askSettings, unitFlags } = await import('../cli/engine/agents.mjs');
const { atLogin, plist, setLogin } = await import('../cli/ui/login.mjs');
const { createApp } = await import('../cli/ui/server.mjs');
const HOOK = join(import.meta.dirname, '..', 'cli', 'hooks', 'permission.mjs');

const until = async (ok) => {
  for (let t = 0; t < 6000; t += 25) {
    const x = ok();
    if (x) return x;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail('not in time');
};
/** Runs the hook as Claude Code does; `.done` resolves with what it printed. */
function hook(tool_input = { command: 'git push', description: 'Push' }) {
  const p = spawn(process.execPath, [HOOK], { env: process.env });
  let out = '';
  p.stdout.on('data', (d) => (out += d));
  const done = new Promise((r) => p.on('close', (code) => r({ out, code })));
  p.stdin.end(JSON.stringify({ session_id: 's1', cwd: '/r/one/.claude/worktrees/unit-a/web', hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input }));
  return { p, done };
}

beforeEach(() => {
  writeJson(file.repos(), [{ name: 'one', path: '/r/one' }]);
  writeJson(file.settings(), {});
  writeQueue('one', { units: [{ id: 'unit-a', state: 'running', scope: 'A' }] });
});

describe('a unit asks for a permission', () => {
  it('allowed once: the hook says so, for the question that was shown', async () => {
    const h = hook();
    const a = await until(() => openAsks()[0]);
    assert.deepEqual([a.repo, a.unit, a.tool, a.input.command], ['one', 'unit-a', 'Bash', 'git push']);
    assert.ok(asking('one', 'unit-a'));
    assert.throws(() => answerAsk(a.id, true, 'another'), /changed/);
    answerAsk(a.id, true, a.hash);
    assert.deepEqual(JSON.parse((await h.done).out), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
    assert.ok(!existsSync(askFile(a.id)) && !existsSync(answerFile(a.id)));
    assert.throws(() => answerAsk(a.id, true, a.hash), /gone/, 'once');
  });

  it('denied: it is told not to go around it', async () => {
    const h = hook();
    const a = await until(() => openAsks()[0]);
    answerAsk(a.id, false, a.hash);
    const { decision } = JSON.parse((await h.done).out).hookSpecificOutput;
    assert.equal(decision.behavior, 'deny');
    assert.match(decision.message, /said no/);
  });

  it('only true allows, a changed question is not approved, and silence decides nothing', async () => {
    const h = hook();
    const a = await until(() => openAsks()[0]);
    writeFileSync(answerFile(a.id), JSON.stringify({ allow: true, hash: 'wrong' }));
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(h.p.exitCode, null, 'an answer to something else is not an answer');
    writeFileSync(answerFile(a.id), JSON.stringify({ allow: 'yes', hash: a.hash }));
    assert.equal(JSON.parse((await h.done).out).hookSpecificOutput.decision.behavior, 'deny');

    writeJson(file.settings(), { askMin: 0.02 });
    assert.deepEqual(await hook().done, { out: '', code: 0 }, 'nobody answered: Claude Code asks as it always did');

    writeJson(file.settings(), {});
    const stopped = hook();
    await until(() => openAsks()[0]);
    stopped.p.kill('SIGTERM');
    assert.equal((await stopped.done).out, '');
    assert.equal(openAsks().length, 0);

    const broken = spawn(process.execPath, [HOOK], { env: process.env });
    let out = '';
    broken.stdout.on('data', (d) => (out += d));
    broken.stdin.end('not json');
    await new Promise((r) => broken.on('close', r));
    assert.equal(out, '');
  });

  it('a question whose session died is gone', () => {
    const a = putAsk({ sessionId: 's', cwd: '/r/one', tool: 'Bash', input: { command: 'x' }, waitMs: 60_000 });
    writeJson(askFile(a.id), { ...a, pid: 2 ** 30 });
    assert.equal(openAsks().length, 0);
    assert.ok(!existsSync(askFile(a.id)));
    assert.throws(() => answerAsk('../../etc/x', true, 'h'), /gone/);
  });

  it('units get the hook unless it is switched off', () => {
    const flags = unitFlags({ model: 'm' });
    const s = JSON.parse(flags[flags.indexOf('--settings') + 1]);
    const { command, timeout } = s.hooks.PermissionRequest[0].hooks[0];
    assert.match(command, /hooks\/permission\.mjs'$/);
    assert.ok(timeout > 600);
    writeJson(file.settings(), { askHere: false });
    assert.equal(askSettings(), null);
    assert.ok(!unitFlags({}).includes('--settings'));
  });

  it('the app takes the answer, and writes down what you allowed', async () => {
    let handler;
    const server = createServer((q, r) => handler(q, r));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    handler = createApp({ port, run: async () => 'ok' });
    const post = (body, h = { 'x-crew': '1' }) => fetch(`http://127.0.0.1:${port}/api/permission`, { method: 'POST', headers: h, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, ...(await r.json()) }));
    const h = hook();
    const a = await until(() => openAsks()[0]);
    assert.equal((await post({ id: a.id, allow: true, hash: a.hash }, {})).status, 403);
    assert.equal((await post({ id: a.id, allow: 'true', hash: a.hash })).status, 400);
    assert.equal((await post({ id: a.id, allow: true, hash: 'x' })).status, 409);
    assert.equal((await post({ id: a.id, allow: true, hash: a.hash })).status, 200);
    assert.match((await h.done).out, /"allow"/);
    assert.match(readFeed(1)[0].text, /one\/unit-a: allowed once \(by you\): Bash: git push/);
    server.close();
  });
});

describe('starting at login', () => {
  it('writes the agent, loads it, and takes it away again', () => {
    const did = [];
    const ctl = (...a) => (did.push(a[0]), { status: 0 });
    assert.equal(setLogin(true, { platform: 'darwin', ctl }), true);
    assert.ok(atLogin());
    const text = readFileSync(process.env.CREW_LOGIN_PLIST, 'utf8');
    assert.match(text, /crew\.mjs<\/string><string>app<\/string><string>start<\/string>/);
    assert.ok(!text.includes('KeepAlive'));
    assert.equal(setLogin(false, { platform: 'darwin', ctl }), false);
    assert.ok(!atLogin());
    assert.deepEqual(did, ['bootout', 'bootstrap', 'bootout']);
    assert.throws(() => setLogin(true, { platform: 'linux', ctl }), /Mac/);
    assert.throws(() => setLogin(true, { platform: 'darwin', ctl: (a) => ({ status: a === 'bootstrap' ? 5 : 0, stderr: 'no' }) }), /did not take it: no/);
    assert.ok(!atLogin());
    assert.match(plist({ node: '/a&b', path: 'p' }), /\/a&amp;b/);
  });
});
