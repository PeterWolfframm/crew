// The work app: who may call the server, what the board shows, the plan library, and the changes it
// makes; plus the two scheduling pieces it needs (testWidth, a queue reordered during a tick).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

const tmp = mkdtempSync(join(tmpdir(), 'crew-app-'));
process.env.CREW_HOME = join(tmp, 'home');
process.env.CREW_PLANS_DIR = join(tmp, 'plans');
process.env.CREW_PROJECTS_DIR = join(tmp, 'projects');
process.env.LANES_NO_NOTIFY = '1';
for (const d of ['home', 'plans', 'projects']) mkdirSync(join(tmp, d), { recursive: true });

const { addRepo, file, readJson, readQueue, repos, setRepo, writeJson, writeQueue, writeRun } = await import('../cli/engine/state.mjs');
const { mergeQueue, runCap, tick, widthNow } = await import('../cli/engine/tick.mjs');
const { catchUp } = await import('../cli/engine/bg.mjs');
const { createApp } = await import('../cli/ui/server.mjs');
const { waitsFor, whyIdle } = await import('../cli/ui/work.mjs');
const { planStatus } = await import('../cli/engine/plans.mjs');
const { isAntigravityOnly } = await import('../cli/engine/units.mjs');

const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', ...a], { cwd, encoding: 'utf8' }).trim();
let n = 0;
function makeRepo(crew = {}) {
  const dir = join(tmp, `repo${++n}`);
  mkdirSync(join(dir, '.claude'), { recursive: true });
  mkdirSync(join(dir, 'docs', 'plans'), { recursive: true });
  git(dir, 'init', '--quiet', '-b', 'main');
  writeFileSync(join(dir, '.claude', 'project.json'), JSON.stringify({ name: `a${n}`, land: 'dev', checks: { quick: [], gate: [] }, crew: { maxParallel: 2, floorGB: 0, unitDiskGB: 0.5, planDirs: ['docs/plans'], ...crew } }));
  writeFileSync(join(dir, 'docs', 'plans', 'deck.md'), '# Deck cycle\n\n## Launch\n\nText.\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', 'root');
  git(dir, 'branch', 'dev');
  return addRepo(dir).name;
}
const unit = (id, extra = {}) => ({ id, scope: id, done: 'done', edits: [`${id}/**`], after: [], locks: [], model: 'claude-sonnet-5-5', effort: 'low', budgetMin: 30, state: 'queued', ...extra });
const startRun = () => writeRun({ id: 'r', startedAt: new Date(Date.now() - 60_000).toISOString(), stopLaunchAt: new Date(Date.now() + 3 * 3_600_000).toISOString(), greenBy: new Date(Date.now() + 5 * 3_600_000).toISOString(), fixes: {} });
const tickEnv = (launched, over = {}) => ({
  now: () => new Date(),
  agents: () => [],
  launch: (o) => (launched.push(o.id), { ok: true, agent: 'abcd1234', out: '' }),
  stop: () => {}, land: () => ({ result: 'landed' }), release: async () => ({ result: 'nothing' }), freeGB: () => 500, load: () => 0.1, usage: () => null, gc: () => ({ freedGB: 0 }), requestTest: () => {}, notify: () => {}, dryRun: false,
  ...over,
});

let name;
beforeEach(() => {
  writeFileSync(file.repos(), '[]');
  writeFileSync(file.settings(), '{}');
  writeFileSync(file.inbox(), '{"plans":{}}');
  name = makeRepo();
});

describe('width while another project is tested', () => {
  it('testWidth counts only while another repo is under test', () => {
    const r = { name: 'a', project: { crew: { maxParallel: 4, testWidth: 1 } } };
    const o = { name: 'b', project: { crew: { maxParallel: 2 } } };
    assert.deepEqual([widthNow(r), widthNow(r, 'a'), widthNow(r, 'b'), widthNow(o, 'a')], [4, 4, 1, 2]);
    assert.equal(runCap({}, [r, o], 'b'), 3);
  });

  it('the tick fills a project up to its testWidth, and says why it stops there', async () => {
    startRun();
    setRepo(name, { width: 3, testWidth: 1 });
    writeQueue(name, { units: [unit('x'), unit('y'), unit('z')] });
    const launched = [];
    await tick(tickEnv(launched, { testingRepo: () => 'elsewhere' }));
    assert.deepEqual(launched, ['x']);
    assert.match(readJson(file.run()).holds.repos[name], /width 1 while elsewhere is tested/);
    const later = [];
    writeQueue(name, { units: [unit('p'), unit('q')] });
    await tick(tickEnv(later, { testingRepo: () => name }));
    assert.deepEqual(later, ['p', 'q'], 'its own test does not narrow it');
  });

  it('registering a repo again keeps its settings', () => {
    setRepo(name, { testWidth: 1, gateOff: true });
    addRepo(repos()[0].path);
    assert.deepEqual([repos()[0].testWidth, repos()[0].gateOff], [1, true]);
  });
});

describe('a queue reordered while a tick runs', () => {
  it('keeps the new order and the tick’s own changes', () => {
    writeQueue(name, { units: [unit('a'), unit('b'), unit('c')] });
    const before_ = JSON.stringify(readQueue(name));
    const mine = JSON.parse(before_);
    mine.units[0].state = 'running';
    writeQueue(name, { units: [unit('c'), unit('a'), unit('b')] });
    mergeQueue(name, mine, before_);
    assert.deepEqual(readQueue(name).units.map((u) => `${u.id} ${u.state}`), ['c queued', 'a running', 'b queued']);
  });
  it('without a reorder nothing moves (a fix unit the tick put in front stays there)', () => {
    writeQueue(name, { units: [unit('a'), unit('b')] });
    const before_ = JSON.stringify(readQueue(name));
    const mine = JSON.parse(before_);
    mine.units.unshift(unit('fix'));
    mergeQueue(name, mine, before_);
    assert.deepEqual(readQueue(name).units.map((u) => u.id), ['fix', 'a', 'b']);
  });
});

describe('opening crew', () => {
  it('gives a run its loop back, settles leftovers without a run, and otherwise does nothing', async () => {
    const did = [];
    const open = () => catchUp({ start: () => (did.push('loop'), { pid: 1 }), renew: async () => (did.push('renew'), { pid: 2, started: true }), tick: () => did.push('tick') });
    startRun();
    assert.match(await open(), /started it/);
    writeJson(join(process.env.CREW_HOME, 'loop.json'), { pid: process.pid, build: 'older' });
    assert.match(await open(), /older crew/, 'a loop on old code is replaced');
    writeFileSync(join(process.env.CREW_HOME, 'loop.json'), 'null');
    writeRun({ ...readJson(file.run()), endedAt: new Date().toISOString() });
    assert.equal(await open(), null);
    writeQueue(name, { units: [unit('a', { state: 'running' })] });
    await open();
    assert.deepEqual(did, ['loop', 'renew', 'tick']);
  });
});

describe('why something waits', () => {
  it('a queued unit: its dependency, a file overlap, or only a slot', () => {
    const units = [unit('a', { state: 'running' }), unit('b', { after: ['a'] }), unit('c', { edits: ['a/x.js'] }), unit('d')];
    assert.deepEqual(units.slice(1).map((u) => waitsFor(u, units)), ['after a', 'a, which edits the same files', null]);
  });
  it('free slots: the browser test, the load, or nothing queued', () => {
    const run = { stopLaunchAt: new Date(Date.now() + 1e7).toISOString(), greenBy: new Date(Date.now() + 2e7).toISOString() };
    const r = { name: 'a', counts: { queued: 2 } };
    const s = { run, runner: { alive: true, current: { repo: 'b', heavy: true } } };
    const set = (heavyHold) => ({ heavyHold, maxLoad: 1.5 });
    assert.equal(whyIdle(r, s, { load: 0, set: set('all') }), 'waits while b is tested');
    assert.equal(whyIdle(r, s, { load: 0, set: set('repo') }), null);
    assert.match(whyIdle(r, s, { load: 4, set: set('repo') }), /busy \(load 4\.0 per core, limit 1\.5\)/);
    assert.equal(whyIdle({ ...r, counts: {} }, s, { load: 4, set: set('repo') }), 'nothing queued');
  });
  it('a plan: new, in progress, stuck until retried, done', () => {
    const st = (...states) => planStatus(states.map((x) => (typeof x === 'string' ? { state: x } : x)));
    assert.deepEqual([st(), st('queued'), st('landed', 'queued'), st('running'), st('blocked', 'landed'), st({ state: 'blocked', fixedBy: 'x' }, 'landed'), st('landed', 'dropped')], ['new', 'queued', 'working', 'working', 'stuck', 'done', 'done']);
  });
});

describe('the server', () => {
  let server;
  let port;
  const ran = [];
  let answer = async () => 'ok';
  before(async () => {
    let handler;
    server = createServer((q, s) => handler(q, s));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
    handler = createApp({ port, run: (args) => (ran.push(args), answer(args)) });
  });
  after(() => server.close());
  const call = (method, path, { body, headers = {} } = {}) =>
    new Promise((done, fail) => {
      const req = request({ host: '127.0.0.1', port, method, path, headers: { host: `crew.localhost:${port}`, ...(method === 'POST' ? { 'x-crew': '1' } : {}), ...headers } }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // a page or a file
          }
          done({ status: res.statusCode, json, text });
        });
      });
      req.on('error', fail);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  const post = (path, body, headers) => call('POST', path, { body, headers });

  it('answers only its own host, and takes changes only from its own page', async () => {
    assert.equal((await call('GET', '/api/state', { headers: { host: `evil.example:${port}` } })).status, 403);
    assert.equal((await post('/api/test', { repo: name }, { 'x-crew': '' })).status, 403);
    assert.equal((await post('/api/test', { repo: name }, { origin: 'http://evil.example' })).status, 403);
    assert.equal((await post('/api/test', { repo: name }, { origin: `http://crew.localhost:${port}` })).status, 200);
    assert.ok(readJson(file.requests())[name]);
  });

  it('serves the page and its parts, and no other file', async () => {
    for (const p of ['/', '/app.js', '/app.css', '/markdown.js', '/htm.js', '/fonts/inter.woff2', '/app.json', '/icon.svg']) assert.equal((await call('GET', p)).status, 200, p);
    for (const p of ['/../server.mjs', '/..%2fserver.mjs', '/fonts/../../server.mjs', '/nope.js', '/api/nope', '/api/constructor']) assert.equal((await call('GET', p)).status, 404, p);
  });

  it('the state is sent once, then only when it changed', async () => {
    writeQueue(name, { units: [unit('a'), unit('old', { state: 'landed', endedAt: new Date(Date.now() - 3 * 86_400_000).toISOString() })] });
    await new Promise((r) => setTimeout(r, 1000));
    const { json } = await call('GET', '/api/state');
    const r = json.state.repos.find((x) => x.name === name);
    assert.deepEqual(r.units.map((u) => u.id), ['a'], 'last week’s lands stay off the board');
    assert.equal(r.width, 2);
    assert.deepEqual((await call('GET', `/api/state?have=${json.tag}`)).json, { same: true });
  });

  it('changes a project’s widths, and refuses nonsense', async () => {
    assert.equal((await post('/api/project', { repo: name, patch: { width: 5, testWidth: 1 } })).status, 200);
    assert.deepEqual([repos()[0].width, repos()[0].testWidth], [5, 1]);
    assert.equal((await post('/api/project', { repo: name, patch: { width: null } })).status, 200);
    assert.equal(repos()[0].project.crew.maxParallel, 2);
    for (const width of [-1, 1.5, '3', 99]) assert.equal((await post('/api/project', { repo: name, patch: { width } })).status, 400);
    assert.equal((await post('/api/project', { repo: 'nope', patch: { width: 1 } })).status, 404);
  });

  it('moves, edits and dismisses units; only queued ones can change', async () => {
    writeQueue(name, { units: [unit('a'), unit('b'), unit('c'), unit('r', { state: 'running' }), unit('bad', { state: 'blocked', result: 'conflict' })] });
    await post('/api/unit', { repo: name, id: 'c', action: 'move', before: 'a' });
    await post('/api/unit', { repo: name, id: 'a', action: 'move', before: null });
    assert.deepEqual(readQueue(name).units.map((u) => u.id), ['c', 'b', 'r', 'bad', 'a']);
    assert.equal((await post('/api/unit', { repo: name, id: 'b', action: 'edit', patch: { scope: 'new words', budgetMin: 45, state: 'landed' } })).status, 200);
    const b = readQueue(name).units.find((u) => u.id === 'b');
    assert.deepEqual([b.scope, b.budgetMin, b.state], ['new words', 45, 'queued']);
    assert.equal((await post('/api/unit', { repo: name, id: 'r', action: 'edit', patch: { scope: 'x' } })).status, 400);
    await post('/api/unit', { repo: name, id: 'bad', action: 'dismiss' });
    assert.match(readQueue(name).units.find((u) => u.id === 'bad').result, /dismissed \(was blocked: conflict\)/);
    ran.length = 0;
    await post('/api/unit', { repo: name, id: 'r', action: 'stop' });
    assert.deepEqual(ran, [['unit', name, 'r', 'stop']]);
  });

  it('marks units stopped by Claude’s safety check, by flag or by their result line', async () => {
    const recent = new Date().toISOString();
    writeQueue(name, { units: [unit('f1', { state: 'blocked', flagged: true, endedAt: recent }), unit('f2', { state: 'blocked', result: 'finished without a commit: Claude’s safety check stopped it', endedAt: recent }), unit('f3', { state: 'blocked', result: 'conflict', endedAt: recent })] });
    await new Promise((r) => setTimeout(r, 1000));
    const units = (await call('GET', '/api/state')).json.state.repos.find((x) => x.name === name).units;
    assert.deepEqual(['f1', 'f2', 'f3'].map((id) => units.find((u) => u.id === id)?.flagged), [true, true, false]);
  });

  it('serves a unit with its order (the repo from the request carries no units)', async () => {
    writeQueue(name, { units: [unit('o1'), unit('o2', { after: ['o1'] }), unit('o3', { after: ['~o2'] })] });
    const res = await call('GET', `/api/unit?repo=${name}&id=o2`);
    assert.equal(res.status, 200);
    const o = res.json.order;
    assert.deepEqual([o.pos, o.of, o.before.map((x) => x.id), o.unblocks.map((x) => x.id), o.next?.id], [2, 3, ['o1'], ['o3'], 'o3']);
  });

  it('sends a queued unit to Gemini and back through the edit patch', async () => {
    writeQueue(name, { units: [unit('g')] });
    assert.equal((await post('/api/unit', { repo: name, id: 'g', action: 'edit', patch: { runner: 'antigravity' } })).status, 200);
    assert.ok(isAntigravityOnly(readQueue(name).units[0]));
    assert.equal((await post('/api/unit', { repo: name, id: 'g', action: 'edit', patch: { runner: 'codex' } })).status, 400);
    assert.equal((await post('/api/unit', { repo: name, id: 'g', action: 'edit', patch: { runner: null } })).status, 200);
    assert.equal(readQueue(name).units[0].runner, undefined);
  });

  it('parks units in the backlog and queues them again, first or last', async () => {
    writeQueue(name, { units: [unit('b1'), unit('b2'), unit('b3'), unit('done', { state: 'landed' })] });
    assert.equal((await post('/api/backlog', { repo: name, ids: ['b1', 'b3'], action: 'park' })).status, 200);
    assert.deepEqual(readQueue(name).units.filter((u) => u.backlog).map((u) => u.id), ['b1', 'b3']);
    const st = (await call('GET', '/api/state')).json.state.repos.find((x) => x.name === name);
    assert.equal(st.counts.backlog, 2);
    assert.equal(st.counts.queued, 1);
    assert.equal((await post('/api/backlog', { repo: name, ids: ['b3'], action: 'run' })).status, 200);
    assert.deepEqual(readQueue(name).units.map((u) => [u.id, Boolean(u.backlog)]), [['b3', false], ['b1', true], ['b2', false], ['done', false]]);
    assert.equal((await post('/api/backlog', { repo: name, ids: ['b1'], action: 'queue' })).status, 200);
    assert.equal(readQueue(name).units.at(-1).id, 'b1');
    assert.equal((await post('/api/backlog', { repo: name, ids: ['done'], action: 'park' })).status, 400, 'only queued units');
    assert.equal((await post('/api/unit', { repo: name, id: 'b2', action: 'edit', patch: { backlog: true } })).status, 200);
    assert.equal(readQueue(name).units.find((u) => u.id === 'b2').backlog, true);
  });

  it('lists every plan, opens it with its units at their headings, and saves it', async () => {
    const path = join(tmp, 'plans', 'happy-fox.md');
    writeFileSync(path, '# Happy fox\n\n## One\n\nText\n\n## Two\n\nText\n');
    utimesSync(path, new Date(Date.now() - 30 * 86_400_000), new Date(Date.now() - 30 * 86_400_000));
    writeQueue(name, { units: [unit('a', { plan: path, sections: ['Two'], state: 'landed' }), unit('b', { plan: path, sections: ['One'] })] });
    const { plans } = (await call('GET', '/api/plans')).json;
    const p = plans.find((x) => x.path === path);
    assert.deepEqual([p.title, p.repo, p.total, p.status], ['Happy fox', name, 2, 'working'], 'a month old and still listed');
    const open = (await call('GET', `/api/plan?id=${encodeURIComponent(p.id)}`)).json;
    assert.deepEqual(open.parts.map((x) => [x.id, x.lines]), [['a', [6]], ['b', [2]]]);
    assert.equal((await post('/api/plan', { id: p.id, text: '# Happy fox\n\nNew\n', mtime: open.mtime })).status, 200);
    assert.match(readFileSync(path, 'utf8'), /New/);
    assert.equal((await post('/api/plan', { id: p.id, text: 'late', mtime: open.mtime })).status, 409, 'a plan changed meanwhile is not overwritten');
    assert.equal((await call('GET', `/api/plan?id=${encodeURIComponent('file:/etc/hosts')}`)).status, 404);
  });

  it('a committed plan is read from the lane, cannot be edited here, and is queued from a copy', async () => {
    const { plans } = (await call('GET', '/api/plans')).json;
    const p = plans.find((x) => x.where === 'repo' && x.repo === name);
    assert.equal(p.title, 'Deck cycle');
    assert.equal((await post('/api/plan', { id: p.id, text: 'x' })).status, 400);
    ran.length = 0;
    answer = async () => JSON.stringify({ added: ['deck-launch (claude-opus-5-5/medium, 90m)'], skipped: [], uncovered: [] });
    assert.equal((await post('/api/queue-plan', { id: p.id, repo: name })).status, 200);
    assert.deepEqual(ran[0].slice(0, 2), ['plan', name]);
    assert.match(readFileSync(ran[0][2], 'utf8'), /Deck cycle/);
    answer = async () => 'ok';
  });

  it('writes a new plan', async () => {
    const r = await post('/api/plans', { title: 'Größere Knöpfe', text: 'Bigger.', repo: name, queue: false });
    assert.equal(r.status, 200);
    assert.match(r.json.id, /groessere-knoepfe\.md$/);
    assert.equal(readFileSync(r.json.id.slice(5), 'utf8'), '# Größere Knöpfe\n\nBigger.\n');
    assert.equal((await post('/api/plans', { title: ' ' })).status, 400);
  });

  it('saves settings without touching the others, and only real folders', async () => {
    writeJson(file.settings(), { maxRunFixes: 9 });
    await post('/api/settings', { heavyHold: 'repo', maxLoad: 3, planDirs: [join(tmp, 'plans')] });
    assert.deepEqual(readJson(file.settings()), { maxRunFixes: 9, heavyHold: 'repo', maxLoad: 3, planDirs: [join(tmp, 'plans')] });
    assert.equal((await post('/api/settings', { planDirs: ['/not/there'] })).status, 400);
    assert.equal((await post('/api/settings', { heavyHold: 'maybe' })).status, 400);
  });

  it('starts a run with exactly the picked plans, and passes crew’s refusal on', async () => {
    const path = join(tmp, 'plans', 'pick-me.md');
    writeFileSync(path, '# Pick me\n');
    ran.length = 0;
    await post('/api/run', { action: 'start', until: '18:00', greenBy: '19:30', plans: [{ path, repo: name }], auto: [name] });
    assert.deepEqual(ran, [['start', '--until', '18:00', '--green-by', '19:30', '--plans', `${name}=${path}`, '--auto', name]]);
    assert.equal((await post('/api/run', { action: 'start', until: '25:00' })).status, 400);
    answer = async () => { throw Object.assign(new Error('a run is already going'), { status: 422 }); };
    const r = await post('/api/run', { action: 'go' });
    assert.deepEqual([r.status, r.json.error], [422, 'a run is already going']);
    answer = async () => 'ok';
    assert.ok(existsSync(file.repos()));
  });

  const until = async (ok, ms = 2000) => {
    for (let t = 0; t < ms && !ok(); t += 20) await new Promise((r) => setTimeout(r, 20));
    assert.ok(ok(), 'in time');
  };

  it('takes a pasted handoff: its heading is its title, then cut, then the queue put in order', async () => {
    ran.length = 0;
    answer = async (args) => (args[0] === 'plan' ? JSON.stringify({ added: ['a1 (x)'], skipped: [], uncovered: [] }) : JSON.stringify({ moved: 2, linked: ['a1'], dropped: [], summary: 'seams first' }));
    const r = await post('/api/plans', { text: 'Some words\n\n# Handoff: desk seams\n\n## One\n', repo: name, queue: true, arrange: true });
    assert.equal(r.status, 200);
    assert.match(r.json.id, /handoff-desk-seams\.md$/);
    await until(() => ran.some((a) => a[0] === 'arrange'));
    assert.deepEqual(ran.map((a) => a[0]), ['plan', 'arrange']);
    assert.deepEqual(ran[1], ['arrange', name]);
    assert.equal((await post('/api/plans', { text: '{"units":[{"id":"a"}]}', repo: name })).status, 400, 'a lineup is imported, not saved as a plan');
    answer = async () => 'ok';
  });

  it('a failed cut is written on the plan', async () => {
    answer = async () => { throw Object.assign(new Error('claude: out of usage'), { status: 422 }); };
    const r = await post('/api/plans', { text: '# Fails\n', repo: name, queue: true });
    const path = r.json.id.slice(5);
    await until(() => readJson(file.inbox()).plans[path]?.error);
    assert.match(readJson(file.inbox()).plans[path].error, /out of usage/);
    answer = async () => 'ok';
  });

  it('guesses what a paste is and whose it is', async () => {
    const r = repos().find((x) => x.name === name);
    assert.deepEqual((await post('/api/guess', { text: `# Fix it\n\nIn ${r.path}/src` })).json, { ok: true, title: 'Fix it', lineup: 0, repo: name, how: 'path' });
    assert.deepEqual((await post('/api/guess', { text: '[{"id":"a"},{"id":"b"}]' })).json, { ok: true, title: null, lineup: 2, repo: null, how: null });
  });

  it('imports a pasted lineup through crew import', async () => {
    ran.length = 0;
    answer = async () => `${name}: imported 1 unit(s) {"queued":1}`;
    assert.equal((await post('/api/import', { repo: name, text: 'not json' })).status, 400);
    const r = await post('/api/import', { repo: name, text: '{"units":[{"id":"a"},{"id":"b"}]}' });
    assert.equal(r.status, 200);
    assert.match(r.json.text, /1 of 2/);
    assert.deepEqual(ran[0].slice(0, 2), ['import', name]);
    assert.match(readFileSync(ran[0][2], 'utf8'), /"units"/);
    answer = async () => 'ok';
  });

  it('arranges a queue once at a time, only with two units queued', async () => {
    writeQueue(name, { units: [unit('a')] });
    assert.equal((await post('/api/arrange', { repo: name })).status, 400);
    writeQueue(name, { units: [unit('a'), unit('b')] });
    let let_go;
    ran.length = 0;
    answer = () => new Promise((r) => (let_go = () => r(JSON.stringify({ moved: 1, linked: [], dropped: [], summary: '' }))));
    assert.equal((await post('/api/arrange', { repo: name, note: 'b first' })).status, 200);
    assert.deepEqual(ran[0], ['arrange', name, '--note', 'b first']);
    assert.equal((await post('/api/arrange', { repo: name })).status, 400, 'one at a time');
    let_go();
    answer = async () => 'ok';
  });

  it('a unit’s waits can be changed, but only to units of its queue', async () => {
    writeQueue(name, { units: [unit('a'), unit('b', { after: ['gone-from-lineup'] })] });
    assert.equal((await post('/api/unit', { repo: name, id: 'b', action: 'edit', patch: { after: ['a', 'gone-from-lineup'] } })).status, 200, 'an old wait may stay');
    assert.deepEqual(readQueue(name).units[1].after, ['a', 'gone-from-lineup']);
    assert.equal((await post('/api/unit', { repo: name, id: 'b', action: 'edit', patch: { after: ['nope'] } })).status, 400);
    assert.equal((await post('/api/unit', { repo: name, id: 'b', action: 'edit', patch: { after: ['~b'] } })).status, 400);
    assert.equal((await post('/api/unit', { repo: name, id: 'b', action: 'edit', patch: { after: [] } })).status, 200);
    assert.deepEqual(readQueue(name).units[1].after, []);
  });
});

describe('the Feedback page', () => {
  let server;
  let port;
  before(async () => {
    let handler;
    server = createServer((q, s) => handler(q, s));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
    handler = createApp({ port, run: async () => 'ok' });
  });
  after(() => server.close());
  const call = (method, path, { body, headers = {} } = {}) =>
    new Promise((done, fail) => {
      const req = request({ host: '127.0.0.1', port, method, path, agent: false, headers: { host: `crew.localhost:${port}`, ...(method === 'POST' ? { 'x-crew': '1' } : {}), ...headers } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          let json = null;
          try {
            json = JSON.parse(raw.toString('utf8'));
          } catch {
            // an image
          }
          done({ status: res.statusCode, json, raw, type: res.headers['content-type'] });
        });
      });
      req.on('error', fail);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  const EVIL = '<img src=x onerror=alert(1)>';
  const JPEG = Buffer.from('fake jpeg bytes');
  const one = (id, over = {}) => ({ id, kind: 'feedback', category: 'bug', severity: 'normal', comment: 'Too small', page: { url: 'http://localhost:5173/x', origin: 'http://localhost:5173' }, target: { selectors: ['#a'], tag: 'p', html: '<p id="a"><script>x</script></p>' }, screenshot: `data:image/jpeg;base64,${JPEG.toString('base64')}`, ...over });

  it('lists items without the image, serves the image, counts only new ones in the state, and dismisses, reopens and moves', async () => {
    const fb = await import('../cli/engine/feedback.mjs');
    let r = await call('GET', '/api/feedback-items');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.items, [], 'no items: the page shows its empty state');
    assert.equal(r.json.token, fb.token(), 'the Connect box shows the token');
    assert.equal(r.json.port, port);

    fb.updateConfig((c) => ({ ...c, origins: { 'localhost:5173': name } }));
    fb.saveItem(one('feedback-aaaa-0001'), { now: new Date(Date.now() - 2000) });
    fb.saveItem(one('feedback-aaaa-0002', { comment: `${EVIL}\nsecond line`, page: { url: 'javascript:alert(1)', origin: 'http://elsewhere.test:3000' } }), { now: new Date(Date.now() - 1000) });
    fb.saveItem(one('feedback-aaaa-0003'));
    fb.setStatus('feedback-aaaa-0003', { status: 'landed' });

    r = await call('GET', '/api/feedback-items');
    assert.deepEqual(r.json.items.map((x) => x.id), ['feedback-aaaa-0003', 'feedback-aaaa-0002', 'feedback-aaaa-0001'], 'newest first');
    const evil = r.json.items.find((x) => x.id === 'feedback-aaaa-0002');
    assert.equal(evil.repo, null, 'unassigned');
    assert.equal(evil.comment, `${EVIL}\nsecond line`, 'sent back as plain text, unchanged');
    assert.equal(evil.host, 'elsewhere.test:3000');
    assert.ok(r.json.items.every((x) => x.shot === true && !('screenshotPath' in x) && !('screenshot' in x)), 'no paths, no base64');

    // the comment reaches the page as text: htm makes a text child of it, and app.js never writes markup
    const htm = join(createRequire(import.meta.url).resolve('htm'), '..', '..', 'preact', 'standalone.module.js');
    const { html } = await import(pathToFileURL(htm).href);
    const v = html`<p class="fbcomment">${evil.comment}</p>`;
    assert.equal(v.props.children, evil.comment);
    const app = readFileSync(new URL('../cli/ui/web/app.js', import.meta.url), 'utf8');
    assert.doesNotMatch(app, /innerHTML|dangerouslySetInnerHTML|outerHTML\s*=/);
    assert.match(app, /const webUrl = \(u\) => \(typeof u === 'string' && \/\^https\?:/, 'only http(s) page addresses become links');
    assert.match(app, /tab\('#\/feedback', 'Feedback'/, 'the tab is in the nav');
    // insights: listed without target or screenshot, chip and filter are on the page
    fb.saveItem({ id: 'feedback-aaaa-0009', kind: 'insight', comment: EVIL, page: { url: 'http://localhost:5173/x', origin: 'http://localhost:5173' } });
    const insight = (await call('GET', '/api/feedback-items')).json.items.find((x) => x.id === 'feedback-aaaa-0009');
    assert.deepEqual([insight.kind, insight.target, insight.shot, insight.comment], ['insight', null, false, EVIL]);
    fb.setStatus('feedback-aaaa-0009', { status: 'dismissed' }); // keep the counts below as they were
    assert.match(app, /fbcat insight/);
    assert.match(app, /aria-label="Show"/);
    // tours: the block, its actions and the Connect box field are on the page; tour text is a text node (inert)
    assert.match(app, /<\$\{Tours\} tours=/);
    for (const x of ['Add to the project', '/api/tour-send', '/api/tour-move', '/api/tour-remove', '/api/feedback-snippet', 'Tour player include line']) assert.ok(app.includes(x), x);
    const tv = html`<b>${'<img src=x onerror=alert(1)>'}</b>`;
    assert.equal(tv.props.children, '<img src=x onerror=alert(1)>');
    fb.updateConfig((c) => ({ ...c, trackerSnippet: '<script src="/p.js"></script>' }));
    assert.equal((await call('GET', '/api/feedback-items')).json.config.trackerSnippet, '<script src="/p.js"></script>');
    assert.ok(Array.isArray((await call('GET', '/api/feedback-items')).json.tours));

    const shot = await call('GET', '/api/feedback-shot?id=feedback-aaaa-0001');
    assert.equal(shot.status, 200);
    assert.equal(shot.type, 'image/jpeg');
    assert.deepEqual(shot.raw, JPEG);
    for (const id of ['nope', '../feedback-token', 'feedback-aaaa-9999']) assert.equal((await call('GET', `/api/feedback-shot?id=${encodeURIComponent(id)}`)).status, 404, id);
    assert.equal((await call('GET', '/api/feedback-shot?id=feedback-aaaa-0001', { headers: { host: `evil.example:${port}` } })).status, 403);

    await new Promise((res) => setTimeout(res, 1000));
    assert.equal((await call('GET', '/api/state')).json.state.feedbackNew, 2, 'the landed one is not new');

    assert.equal((await call('POST', '/api/feedback-item', { body: { id: 'feedback-aaaa-0001', status: 'dismissed' }, headers: { 'x-crew': '' } })).status, 403, 'the normal page guard');
    assert.equal((await call('POST', '/api/feedback-item', { body: { id: 'feedback-aaaa-0001', status: 'landed' } })).status, 400);
    assert.equal((await call('POST', '/api/feedback-item', { body: { id: 'feedback-aaaa-9999', status: 'dismissed' } })).status, 404);
    assert.equal((await call('POST', '/api/feedback-item', { body: { id: 'feedback-aaaa-0001', status: 'dismissed' } })).status, 200);
    assert.equal(fb.readItem('feedback-aaaa-0001').status, 'dismissed');
    assert.equal((await call('GET', '/api/state')).json.state.feedbackNew, 1, 'the badge drops at once');
    assert.equal((await call('POST', '/api/feedback-item', { body: { id: 'feedback-aaaa-0001', status: 'new' } })).status, 200);
    assert.equal(fb.readItem('feedback-aaaa-0001').status, 'new');

    // Move: one item, or remember the origin for the project (which takes the item along)
    assert.equal((await call('POST', '/api/feedback-map', { body: { id: 'feedback-aaaa-0001', repo: null } })).status, 200);
    assert.equal(fb.readItem('feedback-aaaa-0001').repo, null);
    assert.equal((await call('POST', '/api/feedback-map', { body: { origin: 'elsewhere.test:3000', repo: name } })).status, 200);
    assert.equal(fb.readItem('feedback-aaaa-0002').repo, name);
    assert.equal((await call('GET', '/api/feedback-items')).json.config.origins['elsewhere.test:3000'], name);
  });
});

// Phase 2 acceptance: an insight and a tour come in from the pinned extension, reach the page's reads,
// and each turns into one plan in the plans list for the right project, once.
describe('phase 2 acceptance: insight and tour, end to end', () => {
  let server;
  let port;
  const EXT = `chrome-extension://${'c'.repeat(32)}`;
  before(async () => {
    let handler;
    server = createServer((q, s) => handler(q, s));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
    handler = createApp({ port, run: async () => 'ok' });
  });
  after(() => server.close());
  const call = (method, path, { body, raw, headers = {} } = {}) =>
    new Promise((done, fail) => {
      const req = request({ host: '127.0.0.1', port, method, path, agent: false, headers: { host: `crew.localhost:${port}`, 'content-type': 'application/json', ...headers } }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // not JSON
          }
          done({ status: res.statusCode, json });
        });
      });
      req.on('error', (e) => (e.code === 'EPIPE' || e.code === 'ECONNRESET' ? done({ status: 'reset' }) : fail(e)));
      req.end(raw ?? (body ? JSON.stringify(body) : undefined));
    });
  const page = { 'x-crew': '1' };
  const JPEG = Buffer.from('heatmap jpeg');
  const TOUR = '3c1b2c3d-1d4a-4c5b-9e8f-123456789abc';
  const OTHER = '4c1b2c3d-1d4a-4c5b-9e8f-123456789abc';
  const tour = (over = {}) => ({ id: TOUR, name: 'checkout intro', origin: 'localhost:5173', urlPatterns: ['http://localhost:5173/checkout*'], steps: [{ selectors: ['#pay'], title: 'Pay', body: 'here', placement: 'top', waitForClick: false }], createdAt: '2026-12-20T10:00:00.000Z', ...over });

  it('posts, maps, reads, sends once each, and keeps the refusals', async () => {
    const fb = await import('../cli/engine/feedback.mjs');
    fb.updateConfig((c) => ({ ...c, origins: { 'localhost:5173': name }, extensionOrigins: [EXT] }));
    const ext = (over = {}) => Object.fromEntries(Object.entries({ 'x-crew': '1', origin: EXT, 'x-crew-token': fb.token(), ...over }).filter(([, v]) => v !== undefined));
    const insight = (id) => ({ id, kind: 'insight', category: 'bug', severity: 'normal', comment: 'rage clicks: 14 on #buy', page: { url: 'http://localhost:5173/checkout', origin: 'http://localhost:5173' }, screenshot: `data:image/jpeg;base64,${JPEG.toString('base64')}` });
    const I1 = 'insight-0000-0001';
    const I2 = 'insight-0000-0002';

    // in: insights with a screenshot and no target, and a tour, both from the pinned extension with the token
    for (const id of [I1, I2]) {
      const r = await call('POST', '/api/feedback', { body: insight(id), headers: ext() });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal(r.json.repo, name);
    }
    let r = await call('POST', '/api/tour', { body: tour(), headers: ext() });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json, { ok: true, id: TOUR, repo: name });

    // the page's reads
    const items = (await call('GET', '/api/feedback-items', { headers: page })).json;
    const it1 = items.items.find((x) => x.id === I1);
    assert.deepEqual([it1.kind, it1.repo, it1.target, it1.shot], ['insight', name, null, true]);
    assert.equal((await call('GET', `/api/feedback-shot?id=${I1}`, { headers: page })).status, 200);
    assert.equal(items.tours.find((t) => t.id === TOUR).repo, name);
    assert.equal((await call('GET', '/api/tours', { headers: page })).json.tours.find((t) => t.id === TOUR).repo, name);
    assert.equal((await call('GET', `/api/tours/${TOUR}`, { headers: page })).json.name, 'checkout intro');

    // out: one plan each, for the right project; a second send makes none
    const planList = async () => (await call('GET', '/api/plans', { headers: page })).json.plans;
    const was = (await planList()).length;
    r = await call('POST', '/api/feedback-send', { body: { repo: name, ids: [I1, I2] }, headers: page });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(readFileSync(r.json.path, 'utf8').split('\n')[0], `# Insights: ${name}, 2 items`);
    r = await call('POST', '/api/tour-send', { body: { repo: name, id: TOUR }, headers: page });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.match(readFileSync(r.json.path, 'utf8').split('\n')[0], /^# Tour: checkout intro/);
    let list = await planList();
    assert.equal(list.length, was + 2);
    const ib = readJson(file.inbox()).plans;
    const fresh = list.filter((p) => ib[p.path]);
    assert.deepEqual(fresh.map((p) => ib[p.path].repo), [name, name], 'both plans belong to the project');
    assert.deepEqual(fresh.map((p) => p.title).sort(), [`Insights: ${name}, 2 items`, 'Tour: checkout intro'].sort());
    assert.equal((await call('POST', '/api/feedback-send', { body: { repo: name, ids: [I1, I2] }, headers: page })).status, 400, 'sent already: nothing to send');
    assert.equal((await call('POST', '/api/tour-send', { body: { repo: name, id: TOUR }, headers: page })).json.already, true);
    list = await planList();
    assert.equal(list.length, was + 2, 'no duplicates on a second send');
    assert.equal((await call('GET', '/api/feedback-items', { headers: page })).json.items.find((x) => x.id === I1).status, 'queued');
    assert.equal((await call('GET', '/api/tours', { headers: page })).json.tours.find((t) => t.id === TOUR).status, 'queued');

    // the U2 refusals, once more
    const other = tour({ id: OTHER });
    for (const [why, h] of [
      ['wrong token', ext({ 'x-crew-token': 'nope' })],
      ['unpinned extension', ext({ origin: `chrome-extension://${'d'.repeat(32)}` })],
      ['web page origin', ext({ origin: 'http://localhost:5173' })],
      ['no x-crew', ext({ 'x-crew': undefined })],
    ]) assert.equal((await call('POST', '/api/tour', { body: other, headers: h })).status, 403, why);
    const big = await call('POST', '/api/tour', { raw: JSON.stringify({ ...other, pad: 'x'.repeat(1 << 20) }), headers: ext() });
    assert.ok([413, 'reset'].includes(big.status), `oversize: ${big.status}`);
    assert.equal((await call('POST', '/api/tour', { body: { ...other, steps: [{ selectors: ['#a'], placement: 'middle' }] }, headers: ext() })).status, 400, 'bad shape');
    assert.equal((await call('GET', `/api/tours/${OTHER}`, { headers: page })).status, 404);
  });
});
