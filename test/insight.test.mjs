// Asking Claude (progress, readable failures), the records of that work, and what crew tells you about
// units that did not land, sessions that do nothing, and plans.
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

const tmp = mkdtempSync(join(tmpdir(), 'crew-insight-'));
process.env.CREW_HOME = join(tmp, 'home');
process.env.CREW_PLANS_DIR = join(tmp, 'plans');
process.env.CREW_PROJECTS_DIR = join(tmp, 'projects');
process.env.LANES_NO_NOTIFY = '1';
for (const d of ['home', 'plans', 'projects']) mkdirSync(join(tmp, d), { recursive: true });

const { addRepo, file, readInbox, readJson, readQueue, repos, writeJson, writeQueue, writeRun } = await import('../cli/engine/state.mjs');
const { askClaude, lastClaude, whyFailed } = await import('../cli/engine/claude.mjs');
const { allJobs, asJob, liveJobs, openJob, writeJob } = await import('../cli/engine/jobs.mjs');
const { plan } = await import('../cli/engine/planner.mjs');
const { facts, judge, laterTries, stem, triage, triageFile, tryAgain } = await import('../cli/engine/triage.mjs');
const { about, readTranscript } = await import('../cli/engine/sessions.mjs');
const { closeAgents, sortAgents } = await import('../cli/engine/agentlist.mjs');
const { checkPlans, hidePlans, planChecks } = await import('../cli/engine/plancheck.mjs');
const { candidates } = await import('../cli/engine/run.mjs');
const { lookedAt, caughtUp } = await import('../cli/engine/away.mjs');
const { renewLoop } = await import('../cli/engine/bg.mjs');
const { newCodeReady } = await import('../cli/engine/build.mjs');
const { createApp } = await import('../cli/ui/server.mjs');

const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', ...a], { cwd, encoding: 'utf8' }).trim();
let n = 0;
function makeRepo() {
  const dir = join(tmp, `repo${++n}`);
  mkdirSync(join(dir, '.claude'), { recursive: true });
  git(dir, 'init', '--quiet', '-b', 'main');
  writeFileSync(join(dir, '.claude', 'project.json'), JSON.stringify({ name: `i${n}`, land: 'dev', checks: { quick: [], gate: [] }, crew: { maxParallel: 2, floorGB: 0 } }));
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', 'root');
  git(dir, 'branch', 'dev');
  return addRepo(dir);
}
/** A claude that prints these lines and exits with `code`. */
function fakeClaude(lines, code = 0) {
  const f = join(tmp, `claude${++n}`);
  writeFileSync(f, `#!/bin/sh\ncat <<'EOF'\n${lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n')}\nEOF\nexit ${code}\n`);
  chmodSync(f, 0o755);
  return f;
}
const use = (name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } });
const START = { type: 'system', subtype: 'init' };
const result = (o) => ({ type: 'result', subtype: 'success', is_error: false, ...o });
const stuck = (id, extra = {}) => ({ id, scope: `${id} does its work`, edits: [], after: [], locks: [], state: 'blocked', result: 'finished without a commit', agent: 'aaaa0000', addedAt: '2026-12-01T09:00:00Z', startedAt: '2026-12-01T10:00:00Z', endedAt: '2026-12-01T11:00:00Z', ...extra });

beforeEach(() => {
  writeFileSync(file.repos(), '[]');
  writeFileSync(file.inbox(), '{"plans":{}}');
  rmSync(join(process.env.CREW_HOME, 'jobs'), { recursive: true, force: true });
});

describe('asking Claude', () => {
  it('a failure says why, not the prompt it was given', async () => {
    const claude = fakeClaude([START, { ...result({ result: 'API Error: usage limit reached' }), is_error: true }], 1);
    await assert.rejects(askClaude({ prompt: 'You watch the tests', cwd: tmp, claude }), (e) => e.message === 'Claude: API Error: usage limit reached');
    assert.deepEqual([lastClaude().ok, lastClaude().error], [false, 'Claude: API Error: usage limit reached']);
    await assert.rejects(askClaude({ prompt: 'x', cwd: tmp, claude: join(tmp, 'nope') }), /was not found/);
    assert.match(whyFailed({ result: { result: "Authentication error · Claude Code isn't signed in" } }), /run `claude` in a terminal/);
    const no = fakeClaude([START, { ...result({ result: "API Error: Sonnet 5.5's safeguards flagged this message" }), is_error: true }], 1);
    await assert.rejects(askClaude({ prompt: 'x', cwd: tmp, claude: no }), /safety check refused/);
    assert.equal(lastClaude().ok, true, 'it did answer');
    assert.match(whyFailed({ result: { result: "API Error: Haiku 5.5 can't help with this. Start a new session to continue. Learn more: https://www.anthropic.com/legal/aup Details: `[general_harms]`" } }), /safety check refused/, 'the general-harms refusal is one too');
    assert.match(whyFailed({ stderr: 'boom\n', code: 1 }), /boom/);
    assert.match(whyFailed({ timeoutMin: 30 }), /within 30 min/);
  });

  it('tells how far it is, and keeps a job while a plan is cut', async () => {
    const r = makeRepo();
    const path = join(tmp, 'plans', 'p.md');
    writeFileSync(path, '# Small plan\n\n## One\n');
    const out = { units: [{ id: 'one', plan: path, sections: ['One'], scope: 'Do one', about: 'Things get better.', must: [], brief: '', done: 'done', edits: ['a/**'], after: [] }], updates: [], skipped: [], coverage: [] };
    const seen = [];
    const claude = fakeClaude([START, use('Read', { file_path: '/x/web/a.js' }), use('StructuredOutput', out), result({ structured_output: out })]);
    await askClaude({ prompt: 'x', cwd: tmp, claude, onProgress: (p) => seen.push(`${p.step} ${p.now} ${p.looks} ${p.wrote}`) });
    assert.deepEqual(seen, ['read reading 0 0', 'read reading web/a.js 1 0', 'write writing the answer 1 1']);
    const res = await plan({ ...repos()[0] }, [path], { claude });
    assert.deepEqual(res.added.map((u) => [u.id, u.about]), [['one', 'Things get better.']]);
    const [j] = allJobs();
    assert.deepEqual([j.kind, j.repo, j.title, j.ok, j.paths, j.result.added.length], ['cut', r.name, 'Small plan', true, [path], 1]);
    assert.equal(liveJobs().length, 0);
  });

  it('a plain JSON answer (no event stream) still works', async () => {
    assert.equal((await askClaude({ prompt: 'x', cwd: tmp, claude: fakeClaude(['{"units":[]}']) })).trim(), '{"units":[]}');
  });
});

describe('work that outlives the app', () => {
  const until = async (ok) => {
    for (let t = 0; t < 4000 && !ok(); t += 25) await new Promise((r) => setTimeout(r, 25));
    assert.ok(ok(), 'in time');
  };
  it('a new app follows up what the old one started, and says when it was cut off', async () => {
    const { name } = makeRepo();
    const ended = openJob({ kind: 'cut', what: 'cutting “A” into units', title: 'A', repo: name, paths: ['/a.md'], by: 'app', arrange: true });
    writeJob(ended.id, { endedAt: new Date().toISOString(), ok: true, result: { added: ['x (m)'], skipped: [], uncovered: [] } });
    const lost = openJob({ kind: 'cut', what: 'cutting “B” into units', title: 'B', repo: name, paths: ['/b.md'], by: 'app' });
    writeJob(lost.id, { pid: 2 ** 30, at: new Date(Date.now() - 60_000).toISOString() });
    const ran = [];
    createApp({ port: 1, run: async (args) => (ran.push(args), '{"moved":0,"linked":[],"dropped":[]}') });
    await until(() => readInbox().plans['/b.md']?.error && ran.length);
    assert.match(readInbox().plans['/b.md'].error, /interrupted/);
    assert.deepEqual(ran, [['arrange', name]], 'the rest of the first job goes on');
    ran.length = 0;
    createApp({ port: 1, run: async (args) => (ran.push(args), '{}') });
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(ran, [], 'once');
  });

  it('a failed job keeps its reason', async () => {
    await assert.rejects(asJob({ kind: 'auto', what: 'x', repo: 'r' }, async () => { throw new Error('no luck'); }));
    assert.deepEqual([allJobs()[0].ok, allJobs()[0].error], [false, 'no luck']);
  });

  it('a loop on old code is replaced between two ticks, never in the middle of one', async () => {
    makeRepo();
    writeRun({ id: 'r', startedAt: new Date().toISOString(), stopLaunchAt: new Date(Date.now() + 1e7).toISOString(), greenBy: new Date(Date.now() + 2e7).toISOString() });
    const old = spawn('sleep', ['60']);
    const gone = new Promise((r) => old.on('exit', r));
    writeJson(join(process.env.CREW_HOME, 'loop.json'), { pid: old.pid });
    const lock = join(process.env.CREW_HOME, 'tick.lock');
    mkdirSync(lock);
    const start = () => ({ started: true, pid: 7 });
    assert.equal((await renewLoop({ waitMs: 600, start })).busy, true, 'a tick is running: left alone');
    assert.equal(old.exitCode ?? old.signalCode, null);
    rmSync(lock, { recursive: true });
    assert.deepEqual(await renewLoop({ waitMs: 3000, start }), { started: true, pid: 7, replaced: old.pid });
    await gone;
    assert.ok(!existsSync(lock));
    rmSync(join(process.env.CREW_HOME, 'loop.json'), { force: true });
    assert.equal(newCodeReady('older', { quietMs: 0, check: () => false }), false, 'code that does not load is not taken');
    assert.equal(newCodeReady('older', { quietMs: 0, check: () => true }), true);
  });
});

describe('units that did not land', () => {
  it('names the tries of one piece of work', () => {
    assert.deepEqual(['cda-w1-x-3', 'cda-w1-x-fix', 'suite-ui-r2', 'nf-u14b-visibility', 'wg-19-or-bridge'].map(stem), ['cda-w1-x', 'cda-w1-x', 'suite-ui', 'nf-u14-visibility', 'wg-19-or-bridge']);
  });

  it('finds the later unit that did it, and is not fooled by one that only knows of it', () => {
    const u = stuck('core-ring', { scope: 'Preallocated capture ring replaces the buffer pool' });
    const late = { addedAt: '2026-12-02T00:00:00Z', state: 'landed' };
    const again = { ...stuck('core-ring-2', late), scope: 'Preallocated capture ring replaces the buffer pool, once more' };
    const says = { ...stuck('ring-finish', late), scope: 'Retry the stalled core-ring: the ring' };
    const other = { ...stuck('core-mix', late), scope: 'Mixer', brief: 'core-ring was blocked; do not wait for it.' };
    const part = { ...stuck('core-ring-4', late), scope: 'Completely different screen colours' };
    assert.deepEqual(laterTries(u, [u, again, says, other, part]).map((x) => x.id), ['core-ring-2', 'ring-finish']);
  });

  it('gives each a cause and something to do', () => {
    const j = (u, ev = {}) => ((x) => `${x.cause} ${x.action}`)(judge(stuck('a', u), ev));
    assert.deepEqual(
      [
        j({}, { inLane: 'dev', ahead: 2 }),
        j({}, { later: [{ id: 'b', state: 'landed' }] }),
        j({}, { later: [{ id: 'b', state: 'blocked' }] }),
        j({ kind: 'fix' }, { lane: 'dev8', laneGone: 'that lane is finished with' }),
        j({}, { ahead: 2 }),
        j({ result: 'land conflict: x' }, { ahead: 2 }),
        j({}, { dirty: 3 }),
        j({}, { session: { denied: ['git commit'], last: null } }),
        j({}, { session: { denied: ['git commit'], last: "API Error: Opus 5.5's safeguards flagged this message (https://x)." } }),
        j({}, { session: { denied: ['x'], last: '`lab_run` was already in this branch, so I made no changes.' } }),
        j({}, { session: { denied: [], last: 'API Error: Connection lost mid-response.' } }),
        j({}, { session: { denied: [], last: "Waiting for the dev stack to finish starting; I'll continue when it reports ready." } }),
        j({ result: 'waiting: a question' }),
        j({}, { session: { denied: [], last: 'It is already landed in dev7, so there is nothing to do.' } }),
        j({}),
      ],
      ['landed dismiss', 'replaced dismiss', 'replaced dismiss', 'outdated dismiss', 'unlanded land', 'conflict finish', 'loose finish', 'permission retry', 'flagged retry', 'nothing dismiss', 'connection retry', 'waited retry', 'question retry', 'nothing dismiss', 'empty retry'],
    );
  });

  it('a third empty try asks for a new plan; Claude’s word counts until the unit ran again', () => {
    const r = { ...makeRepo() };
    const repo = repos().find((x) => x.name === r.name);
    writeQueue(r.name, { units: [stuck('big-w', { scope: 'same words here again' }), stuck('big-w-2', { scope: 'same words here again', addedAt: '2026-12-02T00:00:00Z', endedAt: '2026-12-02T01:00:00Z' }), stuck('big-w-3', { scope: 'same words here again', addedAt: '2026-12-03T00:00:00Z', endedAt: '2026-12-03T01:00:00Z' })] });
    assert.deepEqual(facts(repo).map((x) => [x.id, x.action]), [['big-w-3', 'rewrite'], ['big-w-2', 'dismiss'], ['big-w', 'dismiss']]);
    writeJson(triageFile(r.name), { at: '2026-12-04T00:00:00Z', summary: 'S', units: { 'big-w-3': { verdict: 'landed', why: 'It is in web/a.js.', action: 'dismiss', ended: '2026-12-03T01:00:00Z' }, 'big-w-2': { verdict: 'missing', why: 'old', action: 'retry', ended: 'another time' } } });
    assert.deepEqual(triage(repo).rows.map((x) => [x.id, x.action, Boolean(x.checked)]), [['big-w-3', 'dismiss', true], ['big-w-2', 'dismiss', false], ['big-w', 'dismiss', false]]);
    tryAgain(repo, 'big-w-3');
    const u = readQueue(r.name).units.find((x) => x.id === 'big-w-3');
    assert.equal(u.state, 'queued');
    assert.match(u.extra, /another try.*ended without saving/s);
  });
});

describe('what a session does', () => {
  const at = '2026-12-17T10:00:00Z';
  it('its steps, its last words, what it was refused', () => {
    const t = readTranscript(
      [
        { type: 'assistant', timestamp: at, message: { content: [{ type: 'text', text: 'Looking.' }, { type: 'tool_use', name: 'Edit', input: { file_path: '/r/web/a.js' } }] } },
        { type: 'user', timestamp: at, message: { content: [{ type: 'tool_result', is_error: true, content: 'Permission to use Bash has been denied.' }] } },
        { type: 'user', timestamp: at, message: { content: [{ type: 'tool_result', is_error: true, content: 'no such file' }] } },
        { type: 'assistant', isSidechain: true, timestamp: at, message: { content: [{ type: 'text', text: 'helper' }] } },
      ].map((x) => JSON.stringify(x)).join('\n'),
    );
    assert.deepEqual([t.now, t.last, t.denied, t.edited], ['editing web/a.js', 'Looking.', ['Permission to use Bash has been denied.'], ['/r/web/a.js']]);
  });

  it('every unit has a line about it', () => {
    assert.equal(about({ about: 'Yes.' }), 'Yes.');
    assert.match(about({ kind: 'fix', scope: 'fix the red lane dev8: web since worktree-x' }), /web tests broke in dev8 after x landed/);
    assert.equal(about({ brief: '## Goal\n\nShips should sink **slowly** and not turn into a flat wreck at once. Then more.' }), 'Goal Ships should sink slowly and not turn into a flat wreck at once.');
    assert.equal(about({}), null);
  });

  it('sorts sessions, and closes only those that do nothing', () => {
    const { name, path } = makeRepo();
    writeQueue(name, { units: [stuck('u', { state: 'running', agent: 'busy1' })] });
    const list = [
      { id: 'busy1', state: 'working', status: 'busy', cwd: path },
      { id: 'idle1', state: 'working', status: 'idle', cwd: path },
      { id: 'hung1', state: 'working', status: 'busy', cwd: path },
      { id: 'ask1', state: 'blocked', waitingFor: 'permission', pid: 5 },
      { id: 'ask2', state: 'blocked', status: 'idle' },
      { id: 'mine1', kind: 'interactive', status: 'idle' },
      { id: 'done1', state: 'done' },
    ];
    const o = sortAgents(list, repos(), { over: (a) => (a.id === 'hung1' ? 90 : null) });
    assert.deepEqual(o.agents.map((a) => a.group), ['working', 'passive', 'passive', 'waiting', 'asleep', 'yours']);
    assert.equal(o.ended, 1);
    const ended = [];
    const res = closeAgents(['busy1', 'idle1', 'mine1', 'nope'], { overview: () => o, end: (id) => (ended.push(id), true) });
    assert.deepEqual([ended, res.left], [['idle1'], ['busy1', 'mine1', 'nope']]);
  });
});

describe('plans and being away', () => {
  it('a check is kept with the plan; a removed plan is left out of a run and stays on disk', async () => {
    const { name } = makeRepo();
    const path = join(tmp, 'plans', 'check-me.md');
    writeFileSync(path, '# Check me\n');
    const out = { plans: [{ plan: path, verdict: 'partly', why: 'Half.', left: ['b'], advice: 'new-plan' }, { plan: '/else.md', verdict: 'landed', why: '', left: [], advice: 'remove' }] };
    assert.deepEqual(await checkPlans([path], { in: { [path]: name }, claude: fakeClaude([START, result({ structured_output: out })]) }), { checked: [{ path, verdict: 'partly' }], noRepo: 0 });
    assert.deepEqual([planChecks()[path].verdict, planChecks()['/else.md']], ['partly', undefined]);
    const match = async () => ({ repo: name, how: 'x' });
    assert.ok((await candidates(repos(), { match })).some((p) => p.path === path));
    hidePlans([path]);
    assert.ok(!(await candidates(repos(), { match })).some((p) => p.path === path));
    assert.ok(existsSync(path));
    hidePlans([path], false);
  });

  it('knows since when nobody looked, until it was told', () => {
    caughtUp();
    const t = Date.parse(readJson(join(process.env.CREW_HOME, 'seen.json')).last);
    assert.equal(lookedAt(t + 60_000), null);
    const from = lookedAt(t + 3 * 3_600_000);
    assert.ok(from);
    assert.equal(lookedAt(t + 3 * 3_600_000 + 5000), from, 'still untold');
    caughtUp();
    assert.equal(lookedAt(), null);
  });
});
