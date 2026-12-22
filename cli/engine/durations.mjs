// How long a project's tests usually take, from the gate's own records (<git common dir>/gate/runs/*.json).
// Each record keeps `ms` per stage and per part of a split suite; nothing per single test. That is enough
// for an ETA ("about 3 min left") and an overview per codebase. Runs the Mac interrupted (slept,
// overloaded) or that were served from the pass cache say nothing about the time a stage takes, so
// they are left out.

import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { repo as repoOf } from '../../plugin/lib/lanes/core.mjs';
import { readJson } from './state.mjs';

/** How many recent records to learn from, per project. */
export const LOOK_BACK = 30;
const SKIP = new Set(['cached', 'slept', 'overloaded']);

const pick = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
/** { median, p90, n, last } of a list of ms, newest last. */
export function summary(ms) {
  if (!ms.length) return null;
  const sorted = [...ms].sort((a, b) => a - b);
  return { median: pick(sorted, 0.5), p90: pick(sorted, 0.9), n: ms.length, last: ms.at(-1) };
}

/**
 * From run records (any order): per stage or part name its times, per suite (`of`) the sum of its
 * parts in one run, and per lane the time of a whole run where every stage really ran.
 */
export function durationsOf(records, { lookBack = LOOK_BACK } = {}) {
  const recent = records.filter((r) => r?.at && Array.isArray(r.stages) && !r.probe).sort((a, b) => String(a.at).localeCompare(String(b.at))).slice(-lookBack);
  const stages = {};
  const lanes = {};
  const wholes = [];
  const add = (into, k, v) => (into[k] ||= []).push(v);
  for (const r of recent) {
    const suites = {};
    let whole = 0;
    let full = true;
    for (const s of r.stages) {
      const ran = !SKIP.has(s.status) && s.ms > 0;
      // a split suite counts as a whole only when every one of its parts ran
      if (s.of) suites[s.of] = { ms: (suites[s.of]?.ms || 0) + (s.ms || 0), full: (suites[s.of]?.full ?? true) && ran };
      if (!ran) {
        full = false;
        continue;
      }
      add(stages, s.name, s.ms);
      whole += s.ms;
    }
    for (const [name, x] of Object.entries(suites)) if (x.full) add(stages, name, x.ms);
    if (full && whole) {
      wholes.push(whole);
      if (r.lane) add(lanes, r.lane, whole);
    }
  }
  const out = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, summary(v)]));
  return { stages: out(stages), lanes: out(lanes), whole: summary(wholes), runs: recent.length, since: recent[0]?.at || null };
}

const cache = new Map(); // gate runs dir → { mtime, value }
/** The index for one project (its main checkout's path), cached until a new record lands. */
export function durationIndex(path, { lookBack = LOOK_BACK } = {}) {
  let dir;
  let mtime;
  try {
    dir = join(repoOf(path).gate, 'runs');
    mtime = statSync(dir).mtimeMs;
  } catch {
    return { stages: {}, lanes: {}, whole: null, runs: 0, since: null };
  }
  const hit = cache.get(dir);
  if (hit && hit.mtime === mtime) return hit.value;
  // newest files first by mtime, so a long history costs a stat each, not a read each
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      try {
        return [f, statSync(join(dir, f)).mtimeMs];
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b[1] - a[1])
    .slice(0, lookBack * 2);
  const value = durationsOf(files.map(([f]) => readJson(join(dir, f), null)).filter(Boolean), { lookBack });
  cache.set(dir, { mtime, value });
  return value;
}
