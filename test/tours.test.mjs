// Tour intake: POST /api/tour behind the feedback guard (pinned extension + token, 1 MB),
// the store in ~/.crew/tours, the page's reads and `crew tours`.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

const tmp = mkdtempSync(join(tmpdir(), 'crew-tours-'));
process.env.CREW_HOME = join(tmp, 'home');
process.env.CREW_PLANS_DIR = join(tmp, 'plans');
process.env.CREW_PROJECTS_DIR = join(tmp, 'projects');
process.env.LANES_NO_NOTIFY = '1';
for (const d of ['home', 'plans', 'projects']) mkdirSync(join(tmp, d), { recursive: true });

const { file, readFeed, writeJson } = await import('../cli/engine/state.mjs');
const { createApp } = await import('../cli/ui/server.mjs');
const { token, updateConfig } = await import('../cli/engine/feedback.mjs');
const { getTour, listTours } = await import('../cli/engine/tours.mjs');

const EXT = `chrome-extension://${'a'.repeat(32)}`;
const OTHER = `chrome-extension://${'b'.repeat(32)}`;
const ID = '7a1b2c3d-1d4a-4c5b-9e8f-123456789abc';
const tour = (over = {}) => ({
  id: ID,
  name: 'checkout intro',
  origin: 'localhost:5173',
  urlPatterns: ['http://localhost:5173/checkout*'],
  steps: [
    { selectors: ['[data-testid="cart"]'], title: 'Your cart', body: 'Items <b>live</b> here', placement: 'top', waitForClick: false, evil: 'dropped' },
    { selectors: ['#pay'], title: 'Pay', body: '', placement: 'right', waitForClick: true },
  ],
  createdAt: '2026-12-20T10:00:00.000Z',
  evil: 'dropped',
  ...over,
});

describe('tour intake', () => {
  let server;
  let port;
  before(async () => {
    let handler;
    server = createServer((q, s) => handler(q, s));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
    handler = createApp({ port, run: async () => 'ok' });
    updateConfig((c) => ({ ...c, origins: { 'localhost:5173': 'shop' }, extensionOrigins: [EXT] }));
  });
  after(() => server.close());

  const call = (method, path, { body, raw, headers = {} } = {}) =>
    new Promise((done, fail) => {
      const req = request({ host: '127.0.0.1', port, method, path, agent: false, headers: { host: `crew.localhost:${port}`, ...headers } }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // not JSON
          }
          done({ status: res.statusCode, json, headers: res.headers });
        });
      });
      req.on('error', (e) => (e.code === 'EPIPE' || e.code === 'ECONNRESET' ? done({ status: 'reset' }) : fail(e)));
      req.end(raw ?? (body ? JSON.stringify(body) : undefined));
    });
  const ext = (over = {}) => Object.fromEntries(Object.entries({ 'x-crew': '1', origin: EXT, 'x-crew-token': token(), 'content-type': 'application/json', ...over }).filter(([, v]) => v !== undefined));

  it('a pinned extension with the token creates the tour, repo from origin, unknown fields dropped', async () => {
    const r = await call('POST', '/api/tour', { body: tour(), headers: ext() });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json, { ok: true, id: ID, repo: 'shop' });
    assert.equal(r.headers['access-control-allow-origin'], EXT);
    assert.ok(existsSync(file.tourFile(ID)));
    const t = getTour(ID);
    assert.equal(t.name, 'checkout intro');
    assert.equal(t.evil, undefined);
    assert.equal(t.steps[0].evil, undefined);
    assert.equal(t.steps[0].body, 'Items <b>live</b> here'); // kept as a plain string
    assert.equal(t.steps[1].waitForClick, true);
    assert.ok(readFeed(20).some((e) => e.text === 'shop: tour "checkout intro" from localhost:5173'));
  });

  it('the same id twice is one tour, updated in place', async () => {
    const r = await call('POST', '/api/tour', { body: tour({ name: 'checkout intro v2' }), headers: ext() });
    assert.equal(r.status, 200);
    assert.equal(readdirSync(file.toursDir()).filter((n) => n.endsWith('.json')).length, 1);
    assert.equal(getTour(ID).name, 'checkout intro v2');
    assert.ok(getTour(ID).updatedAt);
    assert.equal(readFeed(50).filter((e) => e.text.includes('tour "')).length, 1);
  });

  it('refuses a wrong token, an unpinned or web origin, and a missing x-crew', async () => {
    const id = '99999999-2222-3333-4444-555555555555';
    const body = tour({ id });
    assert.equal((await call('POST', '/api/tour', { body, headers: ext({ 'x-crew-token': 'nope' }) })).status, 403);
    assert.equal((await call('POST', '/api/tour', { body, headers: ext({ 'x-crew-token': undefined }) })).status, 403);
    assert.equal((await call('POST', '/api/tour', { body, headers: ext({ origin: OTHER }) })).status, 403);
    assert.equal((await call('POST', '/api/tour', { body, headers: ext({ origin: 'http://localhost:5173' }) })).status, 403);
    assert.equal((await call('POST', '/api/tour', { body, headers: ext({ 'x-crew': undefined }) })).status, 403);
    assert.equal((await call('GET', '/api/tour', { headers: ext() })).status, 405);
    assert.equal(getTour(id), null);
  });

  it('refuses a body over 1 MB', async () => {
    const big = JSON.stringify(tour({ id: '88888888-2222-3333-4444-555555555555', pad: 'x'.repeat(1 << 20) }));
    const r = await call('POST', '/api/tour', { raw: big, headers: ext() });
    assert.ok(r.status === 413 || r.status === 'reset', String(r.status));
  });

  it('refuses a bad shape with 400', async () => {
    const id = '77777777-2222-3333-4444-555555555555';
    const step = { selectors: ['a'], title: '', body: '', placement: 'top', waitForClick: false };
    const bads = [
      'not json',
      JSON.stringify(tour({ id: 'x' })),
      JSON.stringify(tour({ id, name: 'n'.repeat(121) })),
      JSON.stringify(tour({ id, steps: Array.from({ length: 61 }, () => step) })),
      JSON.stringify(tour({ id, steps: [{ ...step, selectors: Array.from({ length: 9 }, () => 'a') }] })),
      JSON.stringify(tour({ id, steps: [{ ...step, title: 't'.repeat(201) }] })),
      JSON.stringify(tour({ id, steps: [{ ...step, body: 'b'.repeat(2001) }] })),
      JSON.stringify(tour({ id, steps: [{ ...step, placement: 'middle' }] })),
      JSON.stringify(tour({ id, steps: [{ ...step, waitForClick: 'yes' }] })),
      JSON.stringify(tour({ id, steps: [] })),
    ];
    for (const raw of bads) assert.equal((await call('POST', '/api/tour', { raw, headers: ext() })).status, 400, raw.slice(0, 80));
    assert.equal((await call('POST', '/api/tour', { body: tour({ id, name: 'n'.repeat(120), steps: Array.from({ length: 60 }, () => step) }), headers: ext() })).status, 200);
  });

  it('the page reads the tours from its own origin only', async () => {
    const own = { 'x-crew': '1', origin: `http://crew.localhost:${port}` };
    const l = await call('GET', '/api/tours', { headers: own });
    assert.equal(l.status, 200);
    assert.ok(l.json.tours.some((t) => t.id === ID));
    assert.equal((await call('GET', '/api/tours')).status, 200);
    const one = await call('GET', `/api/tours/${ID}`, { headers: own });
    assert.equal(one.status, 200);
    assert.equal(one.json.name, 'checkout intro v2');
    assert.equal((await call('GET', '/api/tours/nope-nope-nope')).status, 404);
    assert.equal((await call('GET', '/api/tours', { headers: { origin: 'https://evil.example' } })).status, 403);
    assert.equal((await call('GET', `/api/tours/${ID}`, { headers: { origin: EXT } })).status, 403);
  });

  it('the feedback routes and other routes keep their guards', async () => {
    assert.equal((await call('POST', '/api/feedback', { body: { id: 'x' }, headers: ext({ 'x-crew-token': 'nope' }) })).status, 403);
    assert.equal((await call('POST', '/api/feedback', { body: { id: 'x' }, headers: ext() })).status, 400);
    assert.equal((await call('POST', '/api/test', { body: { repo: 'x' }, headers: ext() })).status, 403);
  });

  it('crew tours and crew tours show, with --json', () => {
    const crew = (...a) => {
      const r = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'cli', 'bin', 'crew.mjs'), 'tours', ...a], { env: process.env, encoding: 'utf8', timeout: 30_000 });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    assert.match(crew(), /7a1b2c3d\s+shop\s+checkout intro v2\s+2 step\(s\)/);
    const list = JSON.parse(crew('--json'));
    assert.deepEqual(list.find((t) => t.id === ID), { id: ID, repo: 'shop', name: 'checkout intro v2', origin: 'localhost:5173', steps: 2, createdAt: '2026-12-20T10:00:00.000Z', receivedAt: getTour(ID).receivedAt });
    assert.match(crew('show', ID), /checkout intro v2[\s\S]*1\. Your cart \[top\][\s\S]*2\. Pay \[right, waits for a click\] #pay/);
    assert.equal(JSON.parse(crew('show', ID, '--json')).id, ID);
    assert.equal(listTours().length, 2);
  });
});

describe('tours into units: Add to the project', () => {
  let server;
  let port;
  const T = '5b1b2c3d-1d4a-4c5b-9e8f-123456789abc';
  const shop = join(tmp, 'shop');
  before(async () => {
    let handler;
    server = createServer((q, s) => handler(q, s));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
    handler = createApp({ port, run: async () => 'ok' });
    mkdirSync(shop, { recursive: true });
    mkdirSync(join(tmp, 'other'), { recursive: true });
    writeJson(file.repos(), [{ name: 'shop', path: shop }, { name: 'other', path: join(tmp, 'other') }]);
    const { saveTour } = await import('../cli/engine/tours.mjs');
    saveTour(tour({ id: T, name: 'Evil <img src=x onerror=alert(1)> tour', steps: [{ selectors: ['#a'], title: '<script>alert(1)</script>', body: '', placement: 'top', waitForClick: false }] }));
  });
  after(() => server.close());
  const own = () => ({ 'x-crew': '1', origin: `http://crew.localhost:${port}`, 'content-type': 'application/json' });
  const post = (path, body) =>
    new Promise((done, fail) => {
      const req = request({ host: '127.0.0.1', port, method: 'POST', path, agent: false, headers: { host: `crew.localhost:${port}`, ...own() } }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => done({ status: res.statusCode, json: JSON.parse(text || 'null') }));
      });
      req.on('error', fail);
      req.end(JSON.stringify(body));
    });
  const plansNow = () => (existsSync(join(process.env.CREW_HOME, 'plans')) ? readdirSync(join(process.env.CREW_HOME, 'plans')).filter((n) => n.endsWith('.md')) : []);
  let path;

  it('one plan per tour: "Tour: <name>" first, the repo path early, the tour JSON inside, no snippet noted', async () => {
    const was = plansNow().length;
    const r = await post('/api/tour-send', { repo: 'shop', id: T });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    path = r.json.path;
    assert.match(path, /\d{4}-\d\d-\d\d-tour-shop-.+\.md$/);
    assert.equal(plansNow().length, was + 1);
    const text = readFileSync(path, 'utf8');
    assert.match(text.split('\n')[0], /^# Tour: Evil /);
    assert.ok(text.split('\n').slice(0, 4).join('\n').includes(shop));
    assert.equal(text.split('\n').filter((l) => l.startsWith('## ')).length, 1);
    assert.match(text, /No player snippet is configured/);
    assert.match(text, /selectors were recorded on the live page and may have drifted/);
    assert.match(text, /"title": "<script>alert\(1\)<\/script>"/);
    const { guessRepo } = await import('../cli/engine/handoff.mjs');
    assert.equal(guessRepo(text, [{ name: 'shop', path: shop }]).repo, 'shop');
    assert.equal(getTour(T).status, 'queued');
    assert.equal(getTour(T).plan, path);
  });

  it('adding twice makes no second plan', async () => {
    const was = plansNow().length;
    const r = await post('/api/tour-send', { repo: 'shop', id: T });
    assert.equal(r.status, 200);
    assert.equal(r.json.already, true);
    assert.equal(plansNow().length, was);
  });

  it('status follows the unit: queued, working, landed', async () => {
    const now = async () => (await import('../cli/engine/tours.mjs')).toursNow().find((t) => t.id === T);
    const q = (state) => writeJson(file.queue('shop'), { units: [{ id: 'tour-a', plan: path, sections: [], state }] });
    q('queued');
    assert.equal((await now()).status, 'queued');
    q('running');
    assert.deepEqual([(await now()).status, (await now()).unit], ['working', 'tour-a']);
    q('landed');
    assert.equal((await now()).status, 'landed');
    assert.equal((await post('/api/tour-send', { repo: 'shop', id: T })).json.already, true, 'landed is still sent');
  });

  it('the player snippet from feedback.json goes into the plan', async () => {
    const U = '6c1b2c3d-1d4a-4c5b-9e8f-123456789abc';
    const { saveTour } = await import('../cli/engine/tours.mjs');
    saveTour(tour({ id: U, name: 'second' }));
    assert.equal((await post('/api/feedback-snippet', { snippet: '<script src="/tour-player.js"></script>' })).status, 200);
    const r = await post('/api/tour-send', { repo: 'shop', id: U });
    const text = readFileSync(r.json.path, 'utf8');
    assert.match(text, /<script src="\/tour-player.js"><\/script>/);
    assert.doesNotMatch(text, /No player snippet is configured/);
    assert.match(text, /page includes the player snippet/);
  });

  it('move and remove', async () => {
    const V = '7d1b2c3d-1d4a-4c5b-9e8f-123456789abc';
    const { saveTour } = await import('../cli/engine/tours.mjs');
    saveTour(tour({ id: V, name: 'third' }));
    assert.equal((await post('/api/tour-move', { id: V, repo: 'other' })).status, 200);
    assert.equal(getTour(V).repo, 'other');
    assert.equal((await post('/api/tour-move', { id: V, repo: 'nope' })).status >= 400, true);
    assert.equal((await post('/api/tour-remove', { id: V })).status, 200);
    assert.equal(getTour(V), null);
  });

  it('`crew tours send` makes the plan once', () => {
    const W = '8e1b2c3d-1d4a-4c5b-9e8f-123456789abc';
    return import('../cli/engine/tours.mjs').then(({ saveTour, sendTour }) => {
      saveTour(tour({ id: W, name: 'cli one' }));
      let n = 0;
      const save = () => `${join(tmp, 'plans')}/x${++n}.md`;
      sendTour({ repo: 'shop', id: W, save });
      assert.equal(sendTour({ repo: 'shop', id: W.slice(0, 8), save }).already, true);
      assert.equal(n, 1);
    });
  });
});
