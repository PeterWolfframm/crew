// Pasting a handoff (its title, its project, a lineup), arranging a queue, and a cut's coverage in the inbox.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

const tmp = mkdtempSync(join(tmpdir(), 'crew-handoff-'));
process.env.CREW_HOME = join(tmp, 'home');
process.env.LANES_NO_NOTIFY = '1';
mkdirSync(join(tmp, 'home'), { recursive: true });

const { readInbox, readQueue, writeQueue, file } = await import('../cli/engine/state.mjs');
const { guessRepo, lineupUnits, titleFrom } = await import('../cli/engine/handoff.mjs');
const { applyArrange, arrangePrompt } = await import('../cli/engine/arrange.mjs');
const { recordCut } = await import('../cli/engine/planner.mjs');

const unit = (id, extra = {}) => ({ id, scope: id, edits: [`${id}/**`], after: [], locks: [], state: 'queued', ...extra });
const ids = (name) => readQueue(name).units.map((u) => u.id);

describe('a pasted handoff', () => {
  it('is named by its first heading, else its first line', () => {
    assert.equal(titleFrom('Intro\n\n# Dark mode for the desk\n\n## One\n'), 'Dark mode for the desk');
    assert.equal(titleFrom('\n\n**Handoff:** fix the `gate`\nmore'), 'Handoff: fix the gate');
    assert.equal(titleFrom(''), '');
  });

  it('is a lineup only when it is JSON units with ids', () => {
    assert.equal(lineupUnits('{"units":[{"id":"a"},{"id":"b"}]}').length, 2);
    assert.equal(lineupUnits('[{"id":"a"}]').length, 1);
    assert.equal(lineupUnits('# A plan\n{"units":[]}'), null);
    assert.equal(lineupUnits('{"units":[{"scope":"no id"}]}'), null);
    assert.equal(lineupUnits('{"units": [ broken'), null);
  });

  it('belongs to the project whose folder it names, else to the one it names most', () => {
    const repos = [
      { name: 'harbor', path: join(homedir(), 'Code', 'harbor') },
      { name: 'meadow', path: join(homedir(), 'Code', 'meadow') },
      { name: 'crew', path: join(homedir(), 'Code', 'crew') },
    ];
    assert.deepEqual(guessRepo(`Source: \`${repos[1].path}/docs/x.md\`. The harbor desk, harbor shell.`, repos), { repo: 'meadow', how: 'path' });
    assert.deepEqual(guessRepo('Read ~/Code/crew/cli first', repos), { repo: 'crew', how: 'path' });
    assert.notEqual(guessRepo(`${repos[2].path}-extra/x`, repos).how, 'path', 'a longer folder name is another folder');
    assert.deepEqual(guessRepo('the harbor desk, then meadow? no', repos), { repo: null, how: null });
    assert.deepEqual(guessRepo('the harbor desk, the harbor shell, the harbor tour', repos), { repo: 'harbor', how: 'keyword' });
  });
});

describe('arranging a queue', () => {
  let name;
  let n = 0;
  beforeEach(() => {
    name = `q${++n}`;
  });

  it('moves only queued units, keeps the others in their slots, and records why', () => {
    writeQueue(name, { units: [unit('a'), unit('r', { state: 'running' }), unit('b'), unit('old', { state: 'landed' }), unit('c')] });
    const res = applyArrange(name, { order: ['c', 'a', 'b'], after: [], why: [{ id: 'c', why: 'the API comes first' }], summary: 'API first' });
    assert.deepEqual(ids(name), ['c', 'r', 'a', 'old', 'b']);
    assert.equal(res.moved, 3);
    assert.equal(readQueue(name).units[0].orderWhy, 'the API comes first');
    assert.ok(readQueue(name).arrangedAt);
  });

  it('keeps left-out units at the end in their old order and ignores unknown ids', () => {
    writeQueue(name, { units: [unit('a'), unit('b'), unit('c'), unit('d')] });
    applyArrange(name, { order: ['d', 'ghost', 'b', 'd'], after: [{ id: 'ghost', after: ['a'] }], summary: '' });
    assert.deepEqual(ids(name), ['d', 'b', 'a', 'c']);
  });

  it('sets waits, drops a wait that closes a cycle, and never puts a unit before what it waits for', () => {
    writeQueue(name, { units: [unit('a'), unit('b', { after: ['a'] }), unit('c'), unit('r', { state: 'running' })] });
    const res = applyArrange(name, {
      order: ['b', 'c', 'a'],
      after: [{ id: 'a', after: ['b', 'r', 'nope', 'a'] }, { id: 'c', after: ['~r'] }],
      summary: '',
    });
    const q = new Map(readQueue(name).units.map((u) => [u.id, u]));
    assert.deepEqual(q.get('a').after, ['r'], 'a → b would close a cycle with b → a; unknown and self waits go');
    assert.deepEqual(res.dropped, ['a → b']);
    assert.deepEqual(q.get('c').after, ['~r']);
    assert.deepEqual(ids(name), ['c', 'a', 'b', 'r'], 'b waits for a, so a goes first');
    assert.deepEqual(res.linked.sort(), ['a', 'c']);
  });

  it('asks with the queued units, the running ones and the note', () => {
    const p = arrangePrompt({ repoName: 'x', queue: { units: [unit('a', { plan: '/p.md' }), unit('r', { state: 'running' })] }, lane: 'dev', laneLog: '', note: 'backend before desk' });
    assert.match(p, /"id":"a".*"plan":"\/p\.md"/);
    assert.match(p, /Running now.*"id":"r"/);
    assert.match(p, /backend before desk/);
  });
});

describe('a cut in the inbox', () => {
  it('keeps each plan’s sections, its new units and what was skipped', () => {
    writeFileSync(file.inbox(), '{"plans":{"/a.md":{"error":"old"}}}');
    recordCut('x', ['/a.md', '/b.md'], {
      added: [{ id: 'u1', plan: '/a.md' }, { id: 'u2', plan: '/b.md' }],
      updated: [],
      dropped: [],
      skipped: [{ plan: '/b.md', why: 'landed in abc123' }],
      coverage: [{ plan: '/a.md', section: 'One', units: ['u1'] }, { plan: '/a.md', section: 'Two', units: [] }, { plan: '/b.md', section: 'Three', units: [], why: 'deferred' }],
    });
    const ib = readInbox().plans;
    assert.deepEqual(ib['/a.md'].cut.rows, [{ section: 'One', units: ['u1'] }, { section: 'Two', units: [] }]);
    assert.deepEqual(ib['/a.md'].cut.units, ['u1']);
    assert.equal(ib['/a.md'].error, undefined, 'a good cut clears the last error');
    assert.equal(ib['/a.md'].status, 'added');
    assert.equal(ib['/b.md'].cut.skipped, 'landed in abc123');
  });
});
