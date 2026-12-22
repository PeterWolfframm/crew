// `crew import <repo> <lineup.json…>`: carries the open units of an old /lineup file into the repo's
// crew queue, so a run that was going under the old loop continues under crew. Running units keep
// their session id and worktree (the tick settles and lands them); reserve and queued units queue;
// landed ones come along only so `after` dependencies on them resolve. Units already in the queue
// are left alone.
import { readFileSync } from 'node:fs';
import { updateQueue } from './state.mjs';

const MAP = { running: 'running', queued: 'queued', reserve: 'queued', landed: 'landed', blocked: 'blocked', stalled: 'stalled', failed: 'failed', skipped: 'skipped', gated: 'blocked', dropped: 'dropped' };
const KEEP = ['id', 'plan', 'section', 'sections', 'shared', 'scope', 'must', 'brief', 'wiring', 'done', 'edits', 'after', 'locks', 'tags', 'model', 'effort', 'budgetMin', 'routing', 'agent', 'worktree', 'startedAt', 'endedAt', 'result'];

export function importLineup(repoName, files) {
  const added = [];
  updateQueue(repoName, (q) => {
    const have = new Set(q.units.map((u) => u.id));
    for (const f of files) {
      const j = JSON.parse(readFileSync(f, 'utf8'));
      for (const u of j.units || j) {
        if (have.has(u.id)) continue;
        const unit = Object.fromEntries(KEEP.filter((k) => u[k] != null).map((k) => [k, u[k]]));
        unit.state = MAP[u.state] || 'queued';
        if (u.state === 'gated') unit.result = `held by the old lineup's gate (${u.gate || 'gated'}): r to queue it again`;
        if (unit.worktree === unit.id) delete unit.worktree;
        if (unit.state === 'running') unit.base = j.base || null;
        unit.edits ||= ['**'];
        unit.after ||= [];
        unit.locks ||= [];
        unit.imported = f;
        q.units.push(unit);
        have.add(u.id);
        added.push(unit);
      }
    }
    return q;
  });
  return added;
}
