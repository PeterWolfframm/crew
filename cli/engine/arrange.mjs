// Arrange: one read-only `claude -p` per repo that looks at every queued unit (whatever plan it came
// from) and returns the order they should launch in and the waits between them. Launch order is the
// queue's array order plus `after` (units.mjs nextUnit), so that is all this changes. Everything it
// returns is checked against the queue as it is when the answer comes back: only queued units move,
// unknown ids are ignored, a wait that would close a cycle is dropped, and a unit never ends up in
// front of a queued unit it waits for. The person can rearrange by hand afterwards (the app).

import { readState, tryGit } from '../../plugin/lib/lanes/core.mjs';
import { askClaude } from './claude.mjs';
import { asJob } from './jobs.mjs';
import { role } from './models.mjs';
import { parseOutput } from './planner.mjs';
import { readQueue, updateQueue } from './state.mjs';
import { isAntigravityOnly, isParked } from './units.mjs';

export const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['order', 'after', 'summary'],
  properties: {
    order: { type: 'array', items: { type: 'string' }, description: 'every queued unit id, in the order they should launch' },
    after: {
      type: 'array',
      description: 'per unit whose waits should change: its complete new wait list ("id" must land first, "~id" must only have ended); [] removes all waits',
      items: { type: 'object', additionalProperties: false, required: ['id', 'after'], properties: { id: { type: 'string' }, after: { type: 'array', items: { type: 'string' } } } },
    },
    why: {
      type: 'array',
      description: 'one short line per unit you moved or linked: why it sits where it does',
      items: { type: 'object', additionalProperties: false, required: ['id', 'why'], properties: { id: { type: 'string' }, why: { type: 'string' } } },
    },
    summary: { type: 'string', description: 'one or two sentences: the order in plain words' },
  },
};

const slim = (u) => ({ id: u.id, scope: u.scope, plan: u.plan || null, sections: u.sections || (u.section ? [u.section] : []), edits: u.edits, after: u.after || [], locks: u.locks || [], tags: u.tags || [], ...(u.kind ? { kind: u.kind } : {}) });

export function arrangePrompt({ repoName, queue, lane, laneLog, note = '' }) {
  const queued = queue.units.filter((u) => u.state === 'queued' && !isParked(u)).map(slim);
  const running = queue.units.filter((u) => u.state === 'running' && !isAntigravityOnly(u)).map((u) => ({ id: u.id, scope: u.scope, edits: u.edits }));
  const ended = queue.units.filter((u) => !['queued', 'running'].includes(u.state) && !isAntigravityOnly(u)).slice(-30).map((u) => ({ id: u.id, state: u.state, scope: u.scope }));
  return [
    `You arrange the queue of crew, the orchestrator that runs coding agents on the repo ${repoName}. Each queued unit becomes one background Claude Code session in its own git worktree, branched from the lane \`${lane}\`; when it finishes, its branch lands in the lane. Units launch in queue order, as many at once as the repo's width allows, skipping a unit while one of its waits is open or while a running unit edits the same files.`,
    '',
    'The units come from different plans, cut at different times. Put them into one sensible launch order:',
    '- foundations first: shared code, schemas, APIs, shells and seams that other units build on; then the units that use them; `integrate-*` units and acceptance checks last',
    '- fix units (`kind: fix`) and bug fixes before new features unless they depend on them',
    '- set a wait only for a real dependency: "id" when a unit needs the other unit\'s code in the lane, "~id" when they only must not run at the same time (crew already keeps units with overlapping `edits` apart, so overlap alone needs no wait)',
    '- keep the ordering a plan writes down ("plan 3 waits for plan 2 section 2"): read the plan files named in `plan` (their headings and ordering notes, not the whole file) and the code where you need to judge a dependency',
    '- waits on units that already landed are done; waits on units that ended without landing make a unit never start: remove those unless the work truly cannot go without them',
    '- keep the current order where you have no reason to change it',
    ...(note.trim() ? ['', `The person who owns the queue says: ${note.trim()}`] : []),
    '',
    `Queued units, in their current order: ${JSON.stringify(queued)}`,
    `Running now (fixed, they keep running): ${JSON.stringify(running)}`,
    `Recently ended: ${JSON.stringify(ended)}`,
    '',
    `The lane's last 30 lands (\`git log --first-parent --oneline ${lane}\`):`,
    laneLog || '(none)',
    '',
    '`order` lists every queued id exactly once. `after` lists only the units whose waits change, each with its complete new list. Change nothing on disk. Reply only with the structured output.',
  ].join('\n');
}

const clip = (s, n) => (String(s || '').length > n ? `${String(s).slice(0, n)} […]` : String(s || ''));
const strList = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : []);
const bare = (d) => d.replace(/^~/, '');

/** Validates an arrange answer against the queue as it is now and applies it. */
export function applyArrange(name, out, { now = new Date() } = {}) {
  const res = { moved: 0, linked: [], dropped: [], summary: clip(out?.summary, 600) };
  updateQueue(name, (q) => {
    const byId = new Map(q.units.map((u) => [u.id, u]));
    const queued = q.units.filter((u) => u.state === 'queued' && !isParked(u));
    const isQueued = new Set(queued.map((u) => u.id));
    // waits: only ids in the queue, not the unit itself, and none that would close a cycle
    const waits = new Map(q.units.map((u) => [u.id, [...(u.after || [])]]));
    const reaches = (from, to, seen = new Set()) => {
      if (from === to) return true;
      if (seen.has(from)) return false;
      seen.add(from);
      return (waits.get(from) || []).some((d) => reaches(bare(d), to, seen));
    };
    for (const a of Array.isArray(out?.after) ? out.after : []) {
      if (!isQueued.has(a?.id)) continue;
      const want = [...new Set(strList(a.after))];
      waits.set(a.id, []);
      const keep = [];
      for (const d of want) {
        if (!byId.has(bare(d)) || bare(d) === a.id) continue;
        if (reaches(bare(d), a.id)) {
          res.dropped.push(`${a.id} → ${d}`);
          continue;
        }
        keep.push(d);
        waits.set(a.id, [...keep]);
      }
      const was = byId.get(a.id).after || [];
      if (keep.join(' ') !== was.join(' ')) {
        byId.get(a.id).after = keep;
        res.linked.push(a.id);
      }
    }
    // order: the answer's ids first (queued, once each), then the ones it left out, in their old order
    const said = [...new Set(strList(out?.order))].filter((id) => isQueued.has(id));
    const wanted = [...said, ...queued.map((u) => u.id).filter((id) => !said.includes(id))];
    // a unit never sits in front of a queued unit it waits for
    const placed = [];
    const left = [...wanted];
    while (left.length) {
      const i = left.findIndex((id) => (byId.get(id).after || []).every((d) => !left.includes(bare(d)) || bare(d) === id));
      placed.push(...left.splice(i < 0 ? 0 : i, 1));
    }
    let k = 0;
    const units = q.units.map((u) => (u.state === 'queued' && !isParked(u) ? byId.get(placed[k++]) : u));
    res.moved = units.filter((u, i) => u.state === 'queued' && !isParked(u) && q.units[i].id !== u.id).length;
    const why = new Map((Array.isArray(out?.why) ? out.why : []).filter((w) => isQueued.has(w?.id) && typeof w.why === 'string').map((w) => [w.id, clip(w.why, 300)]));
    for (const u of units) if (why.has(u.id)) u.orderWhy = why.get(u.id);
    return { ...q, units, arrangedAt: now.toISOString() };
  });
  return res;
}

/** Arranges repo `r`'s queued units. Resolves { moved, linked, dropped, summary }. */
export async function arrange(r, { note = '', claude = process.env.CREW_CLAUDE || 'claude', timeoutMin = 15 } = {}) {
  const queue = readQueue(r.name);
  if (queue.units.filter((u) => u.state === 'queued' && !isParked(u)).length < 2) return { moved: 0, linked: [], dropped: [], summary: 'fewer than two units queued: nothing to arrange' };
  const lane = readState(r.path).land;
  const laneLog = tryGit(r.path, 'log', '--first-parent', '--oneline', '-30', `refs/heads/${lane}`) || '';
  const prompt = arrangePrompt({ repoName: r.name, queue, lane, laneLog, note });
  const { model, effort } = role('planner', r.path);
  return asJob({ kind: 'arrange', what: 'arranging the queue', repo: r.name }, async (onProgress) => applyArrange(r.name, parseOutput(await askClaude({ prompt, schema: SCHEMA, model, effort, cwd: r.path, timeoutMin, claude, onProgress }), 'order')));
}
