// "Send a fix unit": one unit that repairs a lane, started the moment you ask, and the project's tests
// wait for it. A red lane tested again without a change is red again, so the repair comes first:
//   fix unit runs → lands in the lane → that lane is tested next.
// It starts whatever the run says (paused, no run, no free slot): you asked for exactly this one.
// Such a unit carries `first: true`; the runner leaves the project alone while one is open (dueLanes).

import { liveLanes, readState, repo as repoOf, rev } from '../../plugin/lib/lanes/core.mjs';
import { gateRecord, readStatus } from '../../plugin/lib/lanes/gate.mjs';
import { fixLane } from '../../plugin/lib/lanes/stabilize.mjs';
import { role } from './models.mjs';
import { fixPrompt } from './prompt.mjs';
import { day, dropFixAfter, feed, file, hhmm, readJson, readQueue } from './state.mjs';

/** Past this a fix unit no longer holds the tests, whatever became of it. */
const HOLD_MS = 4 * 3_600_000;

/** The open unit a project's tests wait for, or null. */
export const fixingFirst = (name, { queue = readQueue(name), now = Date.now() } = {}) => queue.units.find((u) => u.first && u.state === 'running' && now - Date.parse(u.startedAt || 0) < HOLD_MS) || null;

/** The red of a lane as the gate left it, or null when its last verdict was green (or there is none). */
export function redOf(r, lane) {
  const g = readStatus(repoOf(r.path).gate).lanes[lane] || {};
  return g.lastRed && !(g.lastGreen && Date.parse(g.lastGreen.at) > Date.parse(g.lastRed.at)) ? { red: g.lastRed, firstBad: g.firstBad || null } : null;
}

/** The tests a red asks to fix: the new failures when the gate knows them, else every failure. */
export const redTests = (red) => ((red?.newFailures?.length ? red.newFailures : red?.failures) || []).filter(Boolean);

/** The last `lines` lines of the red stage's output (all its failed parts), from the gate record. '' when there is none. */
export function redTail(cwd, red, lines = 60) {
  try {
    const rec = gateRecord(cwd, red.sha);
    const bad = (rec?.stages || []).filter((x) => (x.name === red.stage || x.of === red.stage) && x.ok === false && x.tail);
    const text = bad.map((x) => (bad.length > 1 ? `== ${x.name}\n${x.tail.trimEnd()}` : x.tail.trimEnd())).join('\n');
    return text.split('\n').slice(-lines).join('\n').trim();
  } catch {
    return '';
  }
}

/** The unit itself. Pure but for the gate's records. Throws a sentence when there is nothing to fix. */
export function fixUnit(r, { lane, note = '', only = null, mode = 'fix', now = new Date() } = {}) {
  const state = readState(r.path);
  lane = lane || fixLane(state);
  if (!liveLanes(state).includes(lane) || !rev(r.path, `refs/heads/${lane}`)) throw new Error(`${r.name} has no open lane ${lane}`);
  const said = String(note || '').trim().slice(0, 2000);
  const known = redOf(r, lane);
  if (!known && !said) throw new Error(`no test is red in ${lane}: write what should be fixed`);
  const pick = Array.isArray(only) && only.length ? only.map(String).slice(0, 200) : null;
  if (mode === 'quarantine' && !pick) throw new Error('which tests should be taken out?');
  const id = `fix-${day(now)}-${hhmm(now).replace(':', '')}${String(now.getSeconds()).padStart(2, '0')}`;
  const { model, effort } = role('fix', r.path);
  const what = mode === 'quarantine' ? `take ${pick.length} stale or flaky test${pick.length === 1 ? '' : 's'} out of ${lane}` : known ? `fix the red lane ${lane}: ${known.red.stage}${known.firstBad ? ` since ${known.firstBad.land}` : ''}` : `fix in ${lane}: ${said.split('\n')[0].slice(0, 120)}`;
  const brief = known
    ? fixPrompt({ repoName: r.name, lane, red: known.red, firstBad: known.firstBad, branch: `worktree-${id}`, tail: redTail(r.path, known.red) })
    : [
        `crew fix (${r.name}): repair the lane \`${lane}\`.`,
        `You are on \`worktree-${id}\`, branched from \`${lane}\`; it lands back there when you stop.`,
        'You have 35 minutes. Run only the tests that show the problem. Commit the best state you have by then, so the lane is landable.',
        'Never reset, rebase or force-push a lane. Never touch main, another worktree or the main checkout. Never ask a question.',
      ].join('\n');
  const focus = !pick
    ? null
    : mode === 'quarantine'
      ? `Only this, nothing else: these tests were judged stale or flaky, not real bugs. Delete each one, or mark it skipped with the test runner's own skip and a one-line reason, whichever the project already does. Do not change product code.\n${pick.map((t) => `- \`${t}\``).join('\n')}`
      : `Work only on these tests; the other failures were judged not worth fixing now, leave them:\n${pick.map((t) => `- \`${t}\``).join('\n')}`;
  const tests = pick || (known ? redTests(known.red).slice(0, 50) : []);
  const prompt = [brief, focus, said ? `What the person who sent you says about it:\n${said}` : null].filter(Boolean).join('\n\n');
  return { id, kind: 'fix', first: true, by: 'you', lane, scope: what, budgetMin: 35, model, effort, edits: [], after: [], locks: [], state: 'queued', addedAt: now.toISOString(), ...(tests.length ? { tests } : {}), ...(known ? { stage: known.red.stage, redSha: known.red.sha } : {}), ...(mode === 'quarantine' ? { fixMode: 'quarantine' } : {}), prompt };
}

/**
 * A fix you asked for while a test run was going on (`crew fix --after`, the board's "Fix after this
 * run"): once no run tests the repo, it is sent with the fresh failures, or dropped when the lane went
 * green by itself. `send(r, opts)` sends it (sendFix in the runner). Returns a log line or null.
 */
export async function fixAfterRun(r, { testing = null, asked = readJson(file.fixAfter(), {}) || {}, send } = {}) {
  const want = asked[r.name];
  if (!want || testing === r.name) return null;
  dropFixAfter(r.name);
  const lane = want.lane || fixLane(readState(r.path));
  const known = redOf(r, lane);
  const red = new Set(known ? redTests(known.red) : []);
  // the tests you picked that the run found green again are fixed: leave them out
  const only = Array.isArray(want.only) && want.only.length ? want.only.filter((t) => red.has(t)) : null;
  const note = String(want.note || '').trim();
  const gone = !known ? !note : Array.isArray(want.only) && want.only.length && !only.length;
  if (gone) {
    const line = `${r.name}: the fix you asked for after the test run is not sent: ${lane} ${known ? 'no longer fails the tests you picked' : 'went green by itself'}`;
    feed(line, { repo: r.name });
    return line;
  }
  try {
    const x = await send(r, { lane, note, only, mode: want.mode || 'fix' });
    return `${r.name}: fix unit ${x.id} sent after the test run, on the fresh failures`;
  } catch (err) {
    const line = `${r.name}: the fix asked for after the test run did not start: ${String(err.message || err).split('\n')[0]}`;
    feed(line, { repo: r.name });
    return line;
  }
}

/**
 * Sends one. `engine`: the tick's own pieces (its lock, start, queue merge), so a fix unit starts
 * exactly as every unit does and never beside a tick. Returns { id, lane, agent }.
 */
export async function sendFix(r, { lane = null, note = '', only = null, mode = 'fix' } = {}, { env, engine, waitMs = 60_000, step = 1000 } = {}) {
  let unlock = null;
  for (const end = Date.now() + waitMs; !(unlock = engine.takeLock(env.now())); ) {
    if (Date.now() >= end) throw new Error('crew is busy landing something: try again in a minute');
    await new Promise((done) => setTimeout(done, step));
  }
  try {
    const now = env.now();
    const q = readQueue(r.name);
    const before = JSON.stringify(q);
    const u = fixUnit(r, { lane, note, only, mode, now });
    const open = q.units.find((x) => x.kind === 'fix' && x.state === 'running' && (x.lane || readState(r.path).land) === u.lane);
    if (open) throw new Error(`${u.lane} is being fixed already (${open.id})`);
    const { floorGB, unitDiskGB } = r.project.crew;
    const free = env.freeGB(r.path);
    if (free < floorGB + unitDiskGB) throw new Error(`not enough free disk for a unit: ${Math.round(free)} GB, ${r.name} needs ${floorGB + unitDiskGB}`);
    // crew's own fix unit for this lane, still waiting for a slot: this one does its work
    for (const x of q.units) if (x.kind === 'fix' && !x.carry && x.state === 'queued' && (x.lane || u.lane) === u.lane) Object.assign(x, { state: 'dropped', result: `replaced by ${u.id}`, endedAt: now.toISOString() });
    q.units.unshift(u);
    const ok = engine.start(r, u, q, env, now, []);
    engine.mergeQueue(r.name, q, before);
    if (!ok) throw new Error(u.result || 'the unit did not start');
    feed(`${r.name}: fix unit ${u.id} sent to ${u.lane}, its tests wait for it (by you)`, { repo: r.name, now });
    return { id: u.id, lane: u.lane, agent: u.agent };
  } finally {
    unlock();
  }
}
