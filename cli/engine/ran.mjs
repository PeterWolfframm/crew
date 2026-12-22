// Which plans are the most recent, and which of them crew has already cut into units.
//
// A plan counts as run when a unit in some repo's queue names it and that unit was added after the
// plan's last edit (planners often write a repo-relative path, so plans are matched by file name), or
// when the dashboard's inbox says it was planned ('added') after that edit. A plan edited after it
// was run shows as new again.

import { basename } from 'node:path';
import { listPlans } from './match.mjs';
import { readInbox, readQueue } from './state.mjs';

/** The plan window: the newest `max` plans modified in the last `hours`. */
export const RECENT = { hours: 36, max: 8 };
const EDIT_SLACK_MS = 60_000;

/** Plans modified in the window, newest first, at most RECENT.max of them. */
export function recentPlans(repos, now = Date.now()) {
  return listPlans(now - RECENT.hours * 3_600_000, repos).slice(0, RECENT.max);
}

/** file name → [{ repo, unit }] over every repo's queue. */
export function unitsByPlan(repos) {
  const idx = new Map();
  for (const r of repos) {
    for (const unit of readQueue(r.name).units) {
      if (!unit.plan) continue;
      const key = basename(unit.plan);
      if (!idx.has(key)) idx.set(key, []);
      idx.get(key).push({ repo: r.name, unit });
    }
  }
  return idx;
}

/**
 * { repo, units, landed } when crew already planned `plan` (a plan with `path`, `mtime` and maybe
 * `repo`), else null. `inbox` is the inbox's plans map.
 */
export function ranOf(plan, idx, inbox = readInbox().plans) {
  const since = (plan.mtime || 0) - EDIT_SLACK_MS;
  const mine = (idx.get(basename(plan.path)) || []).filter((x) => !plan.repo || x.repo === plan.repo);
  const units = mine.filter((x) => !x.unit.addedAt || Date.parse(x.unit.addedAt) >= since);
  if (units.length) {
    return {
      repo: units[0].repo,
      units: units.length,
      landed: units.filter((x) => x.unit.state === 'landed').length,
    };
  }
  const rec = inbox[plan.path];
  if (rec?.status === 'added' && (rec.mtime || 0) >= since) return { repo: rec.repo || plan.repo || null, units: 0, landed: 0 };
  return null;
}
