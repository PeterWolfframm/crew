// What can go without losing anything, per project, for the board's "Safe to clear" and `crew tidy`:
//   units     stuck units whose work landed another way, was redone, or is no longer needed (triage: dismiss)
//   sessions  Claude sessions of the project whose turn is over (agentlist: passive, asleep)
//   folders   worktrees that are merged, clean and idle (gc: eligible)
// Only finds them. Removing goes through the same checks again: triage-apply, closeAgents, gc apply.

import { report as gcReport } from '../../plugin/lib/gc.mjs';
import { agentOverview } from './agentlist.mjs';
import { triage } from './triage.mjs';

const tryOr = (fn, other) => {
  try {
    return fn();
  } catch {
    return other; // one unreadable project or a silent `claude` never hides the rest
  }
};

export function tidy(repos, { agents = () => agentOverview().agents, gc = (p) => gcReport(p, { measure: false }), stuck = triage } = {}) {
  const open = tryOr(agents, []);
  return Object.fromEntries(
    repos.map((r) => [
      r.name,
      {
        units: tryOr(() => stuck(r).rows, []).filter((x) => x.action === 'dismiss').map((x) => ({ id: x.id, scope: x.scope, why: x.why })),
        sessions: open.filter((a) => a.repo === r.name && a.id && !a.inUse && ['passive', 'asleep'].includes(a.group)).map((a) => ({ id: a.id, name: a.unit?.scope || a.name || a.id, idleMin: a.idleMin ?? a.ageMin ?? null })),
        folders: tryOr(() => gc(r.path).entries, []).filter((e) => e.eligible).map((e) => ({ path: e.path, branch: e.branch })),
      },
    ]),
  );
}
