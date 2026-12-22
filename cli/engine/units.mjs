// Pure scheduling rules for queued units: no I/O, so the tests can drive them with plain objects.
//
// Unit states:
//   queued     waiting for a slot (or a dependency, a lock, an edit overlap)
//   running    its session is working (agent set)
//   landed     its branch is in the lane (the Stop hook landed it, or crew did)
//   blocked    its land was refused (conflict, build, guard) or it stopped with nothing landable
//   stalled    its session waited on a question too long, or ran past its budget: stopped by crew
//   failed     its session crashed
//   skipped    a hard dependency ended without landing
//   dropped    taken out of the queue by hand or by the planner

export const OPEN = new Set(['queued', 'running']);
export const ENDED = new Set(['landed', 'blocked', 'stalled', 'failed', 'skipped', 'dropped']);
export const BAD_END = new Set(['blocked', 'stalled', 'failed', 'skipped', 'dropped']);

/** Units reserved for Antigravity: Claude never reads, plans against, arranges, or launches them. */
export const isAntigravityOnly = (u) => Boolean(u && (u.runner === 'antigravity' || u.neverReadForClaude === true));
/** Backlog units: worth doing some day, not now. Parked until a person moves them into the queue. */
export const isBacklog = (u) => Boolean(u && u.backlog === true);
/** Queued units crew leaves alone: Antigravity's and the backlog. */
export const isParked = (u) => isAntigravityOnly(u) || isBacklog(u);

const glob = (pattern) =>
  new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\/?/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*')}$`);
const stem = (p) => p.replace(/\*.*$/, '').replace(/\/$/, '');

/** Whether two edit patterns (paths, dirs or globs) can touch the same file. */
export function patternsOverlap(a, b) {
  if (a === b) return true;
  const sa = stem(a);
  const sb = stem(b);
  if (!sa || !sb) return true; // "**": everything
  if (sa.startsWith(sb) || sb.startsWith(sa)) return true;
  return glob(a).test(b) || glob(b).test(a);
}
export const editsOverlap = (x = [], y = []) => x.some((a) => y.some((b) => patternsOverlap(a, b)));

/** after: "id" is hard (must land), "~id" is soft (must have ended, any way). */
export function depsState(unit, byId) {
  for (const dep of unit.after || []) {
    const soft = dep.startsWith('~');
    const d = byId.get(soft ? dep.slice(1) : dep);
    if (!d) continue; // unknown dep (dropped from the plan): ignore
    if (!soft && BAD_END.has(d.state) && d.fixedBy) {
      // a blocked unit with a retry: its fix stands in for it
      const f = byId.get(d.fixedBy);
      if (f?.state === 'landed') continue;
      if (f && OPEN.has(f.state)) return { ok: false, wait: f.id };
    }
    if (soft ? !ENDED.has(d.state) : d.state !== 'landed') {
      if (!soft && BAD_END.has(d.state)) return { ok: false, dead: `${d.id} ${d.state}` };
      return { ok: false, wait: d.id };
    }
  }
  return { ok: true };
}

/** Units whose `after` names `id`, hard or soft (`~id`). */
export const successors = (units, id) => units.filter((u) => (u.after || []).some((d) => d === id || d === `~${id}`));

/**
 * The next unit of `units` that may start now, or null, plus why the first held one waits.
 * `busy`: units holding locks and edits (running ones). Exclusive units start only alone.
 */
export function nextUnit(units) {
  const byId = new Map(units.map((u) => [u.id, u]));
  const running = units.filter((u) => u.state === 'running');
  if (running.some((u) => (u.locks || []).includes('exclusive'))) return { unit: null, why: 'an exclusive unit is running' };
  let why = null;
  for (const u of units) {
    if (u.state !== 'queued') continue;
    if (isParked(u)) continue;
    const d = depsState(u, byId);
    if (!d.ok) {
      why ??= d.dead ? `${u.id}: ${d.dead}` : `${u.id} waits on ${d.wait}`;
      continue;
    }
    if ((u.locks || []).includes('exclusive') && running.length) {
      why ??= `${u.id} needs the repo to itself`;
      continue;
    }
    const lock = (u.locks || []).find((l) => running.some((r) => (r.locks || []).includes(l)));
    if (lock) {
      why ??= `${u.id} waits on lock ${lock}`;
      continue;
    }
    const clash = running.find((r) => editsOverlap(u.edits, r.edits));
    if (clash) {
      why ??= `${u.id} overlaps ${clash.id}`;
      continue;
    }
    return { unit: u, why: null };
  }
  return { unit: null, why };
}

/** Queued units whose hard dependency ended without landing: they can never start. */
export function deadUnits(units) {
  const byId = new Map(units.map((u) => [u.id, u]));
  return units.filter((u) => u.state === 'queued' && depsState(u, byId).dead).map((u) => ({ unit: u, why: depsState(u, byId).dead }));
}

/** How many more units the disk can hold: (free − floor) / per-unit, never negative. */
export const diskSlots = (freeGB, floorGB, unitGB) => Math.max(0, Math.floor((freeGB - floorGB) / Math.max(0.5, unitGB)));

/** Counts by state for a list of units. */
export function counts(units) {
  const c = {};
  for (const u of units) c[u.state] = (c[u.state] || 0) + 1;
  return c;
}

/** A unit's worktree name: `worktree` may be a name or (imported lineup units) a path; else its id. Its branch is worktree-<name>. */
export const worktreeName = (u) => String(u.worktree || u.id).replace(/\/+$/, '').split('/').pop();
