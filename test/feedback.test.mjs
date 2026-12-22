// Feedback intake: the extension's way in (pinned origin + token), the item and screenshot store,
// and that every other route keeps its guard and its 4 MB cap.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

const tmp = mkdtempSync(join(tmpdir(), 'crew-feedback-'));
process.env.CREW_HOME = join(tmp, 'home');
process.env.CREW_PLANS_DIR = join(tmp, 'plans');
process.env.CREW_PROJECTS_DIR = join(tmp, 'projects');
process.env.LANES_NO_NOTIFY = '1';
for (const d of ['home', 'plans', 'projects']) mkdirSync(join(tmp, d), { recursive: true });

const { file, readFeed, writeJson } = await import('../cli/engine/state.mjs');
const { createApp } = await import('../cli/ui/server.mjs');
const { readConfig, readItem, resolveRepo, saveItem, setExtension, setStatus, token, updateConfig } = await import('../cli/engine/feedback.mjs');
const { guessRepo } = await import('../cli/engine/handoff.mjs');

const EXT = `chrome-extension://${'a'.repeat(32)}`;
const OTHER = `chrome-extension://${'b'.repeat(32)}`;
const ID = '0b6f3c2e-1d4a-4c5b-9e8f-123456789abc';
const SHOT = `data:image/jpeg;base64,${Buffer.from('fake jpeg bytes').toString('base64')}`;
const item = (over = {}) => ({
  id: ID,
  kind: 'feedback',
  category: 'bug',
  severity: 'high',
  comment: 'The button overlaps the title',
  page: { url: 'http://localhost:5173/settings', title: 'Settings', origin: 'http://localhost:5173', viewport: { w: 1280, h: 800 }, scroll: { x: 0, y: 120 }, dpr: 2 },
  target: { selectors: ['[data-testid="save"]'], tag: 'button', text: 'Save', html: '<button data-testid="save">Save</button>', bbox: { x: 10, y: 20, w: 80, h: 30 }, component: 'SaveButton', styles: { color: 'red', 'font-size': '14px' } },
  screenshot: SHOT,
  console: [{ level: 'error', text: 'boom', t: '2026-12-20T10:00:00.000Z' }],
  createdAt: '2026-12-20T10:00:00.000Z',
  evil: 'dropped',
  ...over,
});

describe('feedback intake', () => {
  let server;
  let port;
  before(async () => {
    let handler;
    server = createServer((q, s) => handler(q, s));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
    handler = createApp({ port, run: async () => 'ok' });
    updateConfig((c) => ({ ...c, origins: { 'localhost:5173': 'meadow' }, extensionOrigins: [EXT] }));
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

  it('makes the token once, readable only by its owner', () => {
    const t = token();
    assert.equal(token(), t);
    assert.equal(statSync(file.feedbackToken()).mode & 0o777, 0o600);
  });

  it('a pinned extension with the token creates the item and its screenshot', async () => {
    const r = await call('POST', '/api/feedback', { body: item(), headers: ext() });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true, id: ID, repo: 'meadow', status: 'new' });
    assert.equal(r.headers['access-control-allow-origin'], EXT);
    const it = readItem(ID);
    assert.equal(it.screenshotPath, file.feedbackShot(ID));
    assert.equal(readFileSync(file.feedbackShot(ID), 'utf8'), 'fake jpeg bytes');
    assert.equal(it.screenshot, undefined, 'no base64 in the item');
    assert.equal(it.evil, undefined, 'unknown fields are dropped');
    assert.equal(it.target.html, '<button data-testid="save">Save</button>');
    assert.equal(it.status, 'new');
    assert.ok(it.receivedAt);
    assert.ok(readFeed().some((f) => f.text === 'meadow: feedback from localhost:5173'));
  });

  it('the same id twice is one item, updated in place', async () => {
    const r = await call('POST', '/api/feedback', { body: item({ comment: 'edited' }), headers: ext() });
    assert.equal(r.status, 200);
    assert.equal(readItem(ID).comment, 'edited');
    assert.deepEqual(readdirSync(file.feedbackDir()).filter((n) => n.endsWith('.json')), [`${ID}.json`]);
  });

  it('caps sizes and refuses a bad shape', async () => {
    const id = '11111111-2222-3333-4444-555555555555';
    const long = await call('POST', '/api/feedback', { body: item({ id, target: { ...item().target, text: 'x'.repeat(900), html: 'y'.repeat(9000) } }), headers: ext() });
    assert.equal(long.status, 200);
    assert.equal(readItem(id).target.text.length, 300);
    assert.equal(readItem(id).target.html.length, 2000);
    assert.equal((await call('POST', '/api/feedback', { body: item({ id: '../../etc/passwd' }), headers: ext() })).status, 400);
    assert.equal((await call('POST', '/api/feedback', { body: item({ id, category: 'rant' }), headers: ext() })).status, 400);
    const big = `data:image/jpeg;base64,${Buffer.alloc(1.6 * 1024 * 1024).toString('base64')}`;
    assert.equal((await call('POST', '/api/feedback', { body: item({ id, screenshot: big }), headers: ext() })).status, 413);
  });

  it('refuses a wrong token, an unpinned or web origin, and a missing x-crew', async () => {
    const id = '99999999-2222-3333-4444-555555555555';
    const body = item({ id });
    assert.equal((await call('POST', '/api/feedback', { body, headers: ext({ 'x-crew-token': 'nope' }) })).status, 403);
    assert.equal((await call('POST', '/api/feedback', { body, headers: ext({ 'x-crew-token': undefined }) })).status, 403);
    assert.equal((await call('POST', '/api/feedback', { body, headers: ext({ origin: OTHER }) })).status, 403);
    assert.equal((await call('POST', '/api/feedback', { body, headers: ext({ origin: 'http://localhost:5173' }) })).status, 403);
    assert.equal((await call('POST', '/api/feedback', { body, headers: ext({ 'x-crew': undefined }) })).status, 403);
    assert.equal((await call('GET', '/api/feedback-config', { headers: ext({ origin: 'https://evil.example' }) })).status, 403);
    assert.equal((await call('GET', '/api/feedback-config', { headers: ext({ 'x-crew-token': 'nope' }) })).status, 403);
    assert.equal(readItem(id), null);
  });

  it('the app’s own page needs no token', async () => {
    const id = '22222222-2222-3333-4444-555555555555';
    const r = await call('POST', '/api/feedback', { body: item({ id }), headers: { 'x-crew': '1', origin: `http://crew.localhost:${port}` } });
    assert.equal(r.status, 200);
    assert.equal(r.headers['access-control-allow-origin'], undefined);
  });

  it('an oversized body is refused: 8 MB for feedback, 4 MB stays for the rest', async () => {
    const huge = JSON.stringify({ pad: 'x'.repeat(9 << 20) });
    const f = await call('POST', '/api/feedback', { raw: huge, headers: ext() });
    assert.ok(f.status === 413 || f.status === 'reset', String(f.status)); // the client may still be writing when the 413 closes it
    const five = JSON.stringify({ repo: 'x', pad: 'x'.repeat(5 << 20) });
    const o = await call('POST', '/api/test', { raw: five, headers: { 'x-crew': '1' } });
    assert.ok(o.status === 413 || o.status === 'reset', String(o.status)); // the client may still be writing when the 413 closes it
    // 5 MB to feedback is read (and then judged on its shape)
    const okSize = await call('POST', '/api/feedback', { raw: five, headers: ext() });
    assert.equal(okSize.status, 400);
  });

  it('other routes keep their guard: an extension origin cannot reach them', async () => {
    assert.equal((await call('POST', '/api/test', { body: { repo: 'x' }, headers: ext() })).status, 403);
  });

  it('answers the preflight only for a pinned extension', async () => {
    const ok = await call('OPTIONS', '/api/feedback', { headers: { origin: EXT } });
    assert.equal(ok.status, 204);
    assert.equal(ok.headers['access-control-allow-origin'], EXT);
    assert.equal((await call('OPTIONS', '/api/feedback', { headers: { origin: OTHER } })).status, 403);
  });

  it('config and status answer with the contract shapes', async () => {
    const c = await call('GET', '/api/feedback-config', { headers: ext() });
    assert.equal(c.status, 200);
    assert.deepEqual(c.json, { repos: [{ name: 'meadow', origins: ['localhost:5173'] }], version: 1 });
    setStatus(ID, { status: 'dismissed' });
    const s = await call('GET', `/api/feedback-status?ids=${ID},nope-nope-nope,../x`, { headers: ext() });
    assert.equal(s.status, 200);
    assert.deepEqual(s.json, { items: { [ID]: { status: 'dismissed', unit: null, repo: 'meadow' } } });
  });

  it('an origin with no project is unassigned', () => {
    assert.equal(resolveRepo('http://localhost:9999'), null);
    assert.equal(resolveRepo('localhost:5173'), 'meadow');
    assert.ok(existsSync(file.feedbackConfig()));
  });

  // U2: project mapping, re-homing, the page's /api/feedback-map and the `crew feedback` command
  const own = () => ({ 'x-crew': '1', origin: `http://crew.localhost:${port}`, 'content-type': 'application/json' });
  const LATE = '1c2d3e4f-0000-4000-8000-00000000aaaa';
  const register = () => {
    const shop = join(tmp, 'shop');
    mkdirSync(shop, { recursive: true });
    writeJson(file.repos(), [{ name: 'shop', path: shop }]);
  };

  it('falls back to a registered repo named in the host, below the explicit mapping', () => {
    register();
    assert.equal(resolveRepo('http://shop.localhost:3000'), 'shop');
    assert.equal(resolveRepo('http://localhost:9999'), null);
    updateConfig((c) => ({ ...c, origins: { ...c.origins, 'shop.localhost:3001': 'meadow' } }));
    assert.equal(resolveRepo('shop.localhost:3001'), 'meadow');
  });

  it('mapping an origin later re-homes its unassigned items, and only those', async () => {
    register();
    const r = await call('POST', '/api/feedback', { body: item({ id: LATE, page: { ...item().page, url: 'http://localhost:7000/', origin: 'http://localhost:7000' } }), headers: ext() });
    assert.equal(r.status, 200);
    assert.equal(r.json.repo, null);
    assert.equal((await call('POST', '/api/feedback-map', { body: { origin: 'localhost:7000', repo: 'nope' }, headers: own() })).status, 404);
    assert.equal((await call('POST', '/api/feedback-map', { body: { origin: 'localhost:7000', repo: 'shop' }, headers: { ...own(), origin: EXT } })).status, 403);
    const m = await call('POST', '/api/feedback-map', { body: { origin: 'localhost:7000', repo: 'shop' }, headers: own() });
    assert.equal(m.status, 200);
    assert.equal(m.json.ok, true);
    assert.equal(m.json.moved, 1);
    assert.equal(readItem(LATE).repo, 'shop');
    assert.equal(readItem(ID).repo, 'meadow');
    assert.equal(resolveRepo('localhost:7000'), 'shop');
  });

  it('moves one item by hand, and a retry from the extension keeps it there', async () => {
    register();
    const m = await call('POST', '/api/feedback-map', { body: { id: LATE, repo: null }, headers: own() });
    assert.equal(m.status, 200);
    assert.equal(readItem(LATE).repo, null);
    await call('POST', '/api/feedback-map', { body: { id: ID, repo: 'shop' }, headers: own() });
    await call('POST', '/api/feedback', { body: item(), headers: ext() });
    assert.equal(readItem(ID).repo, 'shop');
  });

  it('pins an extension from the page; only Chrome ids pass', async () => {
    assert.equal((await call('POST', '/api/feedback-map', { body: { extension: '*' }, headers: own() })).status, 400);
    assert.equal((await call('POST', '/api/feedback-map', { body: { extension: 'moz-extension://abc' }, headers: own() })).status, 400);
    assert.equal(setExtension(`chrome-extension://${'c'.repeat(32)}`), `chrome-extension://${'c'.repeat(32)}`);
    const m = await call('POST', '/api/feedback-map', { body: { extension: 'd'.repeat(32) }, headers: own() });
    assert.equal(m.status, 200);
    const r = await call('POST', '/api/feedback', { body: item(), headers: ext({ origin: `chrome-extension://${'d'.repeat(32)}` }) });
    assert.equal(r.status, 200);
    assert.ok(readConfig().extensionOrigins.includes(EXT));
  });

  it('crew feedback: token, map, extension and --json', () => {
    register();
    const crew = (...a) => {
      const r = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'cli', 'bin', 'crew.mjs'), 'feedback', ...a], { env: process.env, encoding: 'utf8', timeout: 30_000 });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    assert.equal(crew('token'), token());
    const list = JSON.parse(crew('--json'));
    assert.ok([ID, LATE].every((id) => list.some((x) => x.id === id)));
    assert.equal(list.find((x) => x.id === LATE).repo, null);
    assert.match(crew('map', 'localhost:7000', 'shop'), /localhost:7000 → shop \(1 /);
    assert.match(crew(), /1c2d3e4f\s+shop\s+new\s+The button/);
    assert.match(crew('extension', 'e'.repeat(32)), /chrome-extension:\/\/e{32}/);
    assert.ok(readConfig().extensionOrigins.includes(`chrome-extension://${'e'.repeat(32)}`));
  });
});

// U4: feedback into units: one plan per project, saved and queued like the Plans page's, and
// queued → working → landed read from the repo's queue.
describe('feedback into units', () => {
  let server;
  let port;
  const shop = join(tmp, 'shop');
  const A = 'aaaa0000-0000-4000-8000-000000000001';
  const B = 'bbbb0000-0000-4000-8000-000000000002';
  const C = 'cccc0000-0000-4000-8000-000000000003';
  const D = 'dddd0000-0000-4000-8000-000000000004';
  const DIS = 'eeee0000-0000-4000-8000-000000000005';
  const page = { url: 'http://localhost:7100/cart', title: 'Cart', origin: 'http://localhost:7100', viewport: { w: 1280, h: 800 }, scroll: { x: 0, y: 0 }, dpr: 1 };
  const plansNow = () => readdirSync(join(process.env.CREW_HOME, 'plans')).filter((f) => f.endsWith('.md'));
  before(async () => {
    mkdirSync(join(process.env.CREW_HOME, 'plans'), { recursive: true });
    mkdirSync(shop, { recursive: true });
    writeJson(file.repos(), [{ name: 'shop', path: shop }]);
    updateConfig((c) => ({ ...c, origins: { ...c.origins, 'localhost:7100': 'shop' } }));
    for (const [id, comment] of [[A, 'Total is wrong'], [B, 'Button too small\nsecond line'], [C, 'Typo in the heading'], [D, 'Late one'], [DIS, 'Never mind']]) saveItem(item({ id, comment, page }));
    setStatus(DIS, { status: 'dismissed' });
    let handler;
    server = createServer((q, s) => handler(q, s));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
    handler = createApp({ port, run: async () => 'ok' });
  });
  after(() => server.close());
  const call = (method, path, body) =>
    new Promise((done, fail) => {
      const req = request({ host: '127.0.0.1', port, method, path, agent: false, headers: { host: `crew.localhost:${port}`, 'x-crew': '1', 'content-type': 'application/json' } }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => done({ status: res.statusCode, json: JSON.parse(text || 'null') }));
      });
      req.on('error', fail);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  let path;

  it('three items become one plan for the repo, a section and a screenshot path each; dismissed is skipped', async () => {
    const was = plansNow().length;
    const r = await call('POST', '/api/feedback-send', { repo: 'shop', ids: [A, B, C, DIS], note: 'backend first' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.sent, 3);
    assert.equal(r.json.skipped, 1);
    path = r.json.path;
    assert.match(path, /\d{4}-\d\d-\d\d-feedback-shop\.md$/);
    assert.equal(plansNow().length, was + 1);
    const text = readFileSync(path, 'utf8');
    assert.equal(text.split('\n')[0], '# Feedback: shop, 3 items');
    assert.ok(text.split('\n').slice(0, 4).join('\n').includes(shop), 'the repo path is in the first lines');
    assert.equal(guessRepo(text, [{ name: 'shop', path: shop }]).repo, 'shop');
    const sections = text.split('\n').filter((l) => l.startsWith('## '));
    assert.equal(sections.length, 3);
    for (const id of [A, B, C]) {
      assert.ok(sections.some((s) => s.includes(`(feedback ${id})`)));
      assert.ok(text.includes(`Screenshot: ${file.feedbackShot(id)}`));
      assert.ok(file.feedbackShot(id).endsWith('.jpg'));
    }
    assert.ok(!text.includes(DIS));
    assert.match(text, /each `##` section below is one unit/i);
    assert.match(text, /may be stale/);
    assert.match(text, /backend first/);
    assert.match(text, /SaveButton/);
    assert.match(text, /\[error\] boom/);
    assert.match(text, /data-testid="save"/);
    for (const id of [A, B, C]) assert.deepEqual([readItem(id).status, readItem(id).plan], ['queued', path]);
    assert.equal(readItem(DIS).status, 'dismissed');
    const plans = await call('GET', '/api/plans');
    assert.equal(plans.json.plans.find((x) => x.path === path)?.repo, 'shop');
  });

  it('sending them again makes no second plan', async () => {
    const was = plansNow().length;
    const r = await call('POST', '/api/feedback-send', { repo: 'shop', ids: [A, B, C] });
    assert.equal(r.status, 400);
    assert.equal(plansNow().length, was);
  });

  it('status follows the units: queued, working, landed', async () => {
    const st = async () => (await call('GET', `/api/feedback-status?ids=${A},${B},${C}`)).json.items;
    assert.equal((await st())[A].status, 'queued');
    const heading = (id) => readFileSync(path, 'utf8').split('\n').find((l) => l.includes(`(feedback ${id})`)).slice(3);
    const queue = (states) => writeJson(file.queue('shop'), { units: [[A, 'fb-a'], [B, 'fb-b'], [C, 'fb-c']].map(([id, u], i) => ({ id: u, plan: path, sections: [heading(id)], state: states[i] })) });
    queue(['running', 'landed', 'queued']);
    let s = await st();
    assert.deepEqual(s[A], { status: 'working', unit: 'fb-a', repo: 'shop' });
    assert.deepEqual(s[B], { status: 'landed', unit: 'fb-b', repo: 'shop' });
    assert.deepEqual(s[C], { status: 'queued', unit: 'fb-c', repo: 'shop' });
    // a skipped unit never lands: it does not hold its item at working
    writeJson(file.queue('shop'), { units: [{ id: 'fb-a', plan: path, sections: [heading(A)], state: 'landed' }, { id: 'fb-a2', plan: path, sections: [heading(A)], state: 'skipped' }] });
    assert.equal((await st())[A].status, 'landed');
    queue(['landed', 'landed', 'landed']);
    s = await st();
    assert.ok([A, B, C].every((id) => s[id].status === 'landed'));
    assert.equal(readItem(A).status, 'landed');
  });

  it('crew feedback send writes the plan from the terminal and queues the item', () => {
    const was = plansNow().length;
    const r = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'cli', 'bin', 'crew.mjs'), 'feedback', 'send', 'shop', D.slice(0, 8), DIS, '--note', 'ignore', 'the', 'copy', '--json'], { env: { ...process.env, CREW_CLAUDE: join(tmp, 'no-claude') }, encoding: 'utf8', timeout: 30_000 });
    const said = JSON.parse(r.stdout.split('\n')[0]);
    assert.equal(said.sent, 1);
    assert.equal(said.skipped, 1);
    assert.equal(plansNow().length, was + 1);
    assert.match(readFileSync(said.path, 'utf8'), /ignore the copy/);
    assert.deepEqual([readItem(D).status, readItem(D).plan], ['queued', said.path]);
  });
});

// fb2-insights: insights are items too: no target or screenshot needed, one "Insights:" plan per send.
describe('insights', () => {
  let server;
  let port;
  const lab = join(tmp, 'insightlab');
  const I1 = '11110000-0000-4000-8000-0000000000a1';
  const I2 = '11110000-0000-4000-8000-0000000000a2';
  const M1 = '11110000-0000-4000-8000-0000000000a3';
  const pg = { url: 'http://localhost:7200/pay', title: 'Pay', origin: 'http://localhost:7200', viewport: { w: 1280, h: 800 }, scroll: { x: 0, y: 0 }, dpr: 1 };
  const plansNow = () => readdirSync(join(process.env.CREW_HOME, 'plans')).filter((f) => f.endsWith('.md'));
  before(async () => {
    mkdirSync(join(process.env.CREW_HOME, 'plans'), { recursive: true });
    mkdirSync(lab, { recursive: true });
    writeJson(file.repos(), [{ name: 'insightlab', path: lab }]);
    updateConfig((c) => ({ ...c, origins: { ...c.origins, 'localhost:7200': 'insightlab' } }));
    let handler;
    server = createServer((q, s) => handler(q, s));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
    handler = createApp({ port, run: async () => 'ok' });
  });
  after(() => server.close());
  const call = (method, path, body) =>
    new Promise((done, fail) => {
      const req = request({ host: '127.0.0.1', port, method, path, agent: false, headers: { host: `crew.localhost:${port}`, 'x-crew': '1', 'content-type': 'application/json' } }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => done({ status: res.statusCode, json: JSON.parse(text || 'null') }));
      });
      req.on('error', fail);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  const ins = (id, over = {}) => ({ id, kind: 'insight', category: 'bug', comment: `Rage clicks on Pay (${id.slice(-2)}): 7 clicks in 2s, 12 sessions`, page: pg, createdAt: '2026-12-20T10:00:00.000Z', ...over });

  it('an insight needs neither target nor screenshot; a feedback item still needs both', () => {
    const a = saveItem(ins(I1));
    assert.equal(a.kind, 'insight');
    assert.equal(a.target, null);
    assert.equal(a.screenshotPath, null);
    assert.equal(a.repo, 'insightlab');
    assert.ok(saveItem(ins(I2, { screenshot: SHOT })).screenshotPath);
    assert.ok(saveItem(ins('11110000-0000-4000-8000-0000000000b1', { target: item().target })).target.selectors.length);
    assert.throws(() => saveItem(item({ id: '11110000-0000-4000-8000-0000000000c1', screenshot: undefined })), /screenshot missing/);
    saveItem(item({ id: M1, page: pg }));
  });

  it('two insights make one "Insights:" plan for the right repo; sending again makes no second', async () => {
    for (const x of ['11110000-0000-4000-8000-0000000000b1']) setStatus(x, { status: 'dismissed' });
    const was = plansNow().length;
    const r = await call('POST', '/api/feedback-send', { repo: 'insightlab', ids: [I1, I2] });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.sent, 2);
    const text = readFileSync(r.json.path, 'utf8');
    assert.equal(text.split('\n')[0], '# Insights: insightlab, 2 items');
    assert.match(text, /finding from real usage/);
    assert.match(text, /find the cause/i);
    assert.equal(plansNow().length, was + 1);
    assert.equal(guessRepo(text, [{ name: 'insightlab', path: lab }]).repo, 'insightlab');
    assert.equal((await call('GET', '/api/plans')).json.plans.find((x) => x.path === r.json.path)?.repo, 'insightlab');
    const again = await call('POST', '/api/feedback-send', { repo: 'insightlab', ids: [I1, I2] });
    assert.equal(again.status, 400);
    assert.equal(plansNow().length, was + 1);
  });

  it('a mixed selection keeps the "Feedback:" heading and labels each section with its kind', async () => {
    saveItem(ins('11110000-0000-4000-8000-0000000000d1'));
    const r = await call('POST', '/api/feedback-send', { repo: 'insightlab', ids: ['11110000-0000-4000-8000-0000000000d1', M1] });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const text = readFileSync(r.json.path, 'utf8');
    assert.equal(text.split('\n')[0], '# Feedback: insightlab, 2 items');
    assert.match(text, /Kind: insight/);
    assert.match(text, /Kind: feedback/);
  });
});
