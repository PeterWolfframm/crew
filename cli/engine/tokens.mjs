// Tokens a unit's session used, read from its transcript (~/.claude/projects/<folder>/<session>.jsonl).
// Free: the transcript carries each answer's `message.usage`.

import { readFileSync, statSync } from 'node:fs';
import { unitTranscript } from './sessions.mjs';

const ZERO = () => ({ in: 0, out: 0, cacheRead: 0, cacheWrite: 0 });
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/**
 * Sums `message.usage` over a transcript's JSONL lines: { in, out, cacheRead, cacheWrite }. Claude Code
 * writes one line per content block of an answer, each with the same usage: an answer counts once (by
 * `message.id`, its last line). Bad lines are skipped. Pure, so a test can feed it.
 */
export function usageOf(text) {
  const byMsg = new Map();
  let n = 0;
  for (const line of String(text || '').split('\n')) {
    if (!line.startsWith('{')) continue;
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    const u = j?.message?.usage;
    if (!u || typeof u !== 'object') continue;
    byMsg.set(j.message.id || `#${n++}`, u);
  }
  const sum = ZERO();
  for (const u of byMsg.values()) {
    sum.in += num(u.input_tokens);
    sum.out += num(u.output_tokens);
    sum.cacheRead += num(u.cache_read_input_tokens);
    sum.cacheWrite += num(u.cache_creation_input_tokens);
  }
  return sum;
}

const cache = new Map(); // path → { mtime, usage }

/** A unit's tokens from its session's transcript, or null when it has none. Cached by path + mtime. */
export function unitUsage(r, u) {
  try {
    const path = unitTranscript(r, u);
    if (!path) return null;
    const mtime = statSync(path).mtimeMs;
    const hit = cache.get(path);
    if (hit && hit.mtime === mtime) return { ...hit.usage };
    const usage = usageOf(readFileSync(path, 'utf8'));
    cache.set(path, { mtime, usage });
    return { ...usage };
  } catch {
    return null;
  }
}

export const totalOf = (t) => (t ? num(t.in) + num(t.out) + num(t.cacheRead) + num(t.cacheWrite) : 0);

const add = (a, t) => {
  for (const k of ['in', 'out', 'cacheRead', 'cacheWrite']) a[k] += num(t[k]);
  return a;
};

/**
 * A repo's tokens for the app: { today, week, top: [{ id, scope, total, landed }] (most expensive this
 * week, max 5), wasted (tokens on units that ended without landing this week), cacheHit (cacheRead /
 * (in + cacheRead + cacheWrite) this week, 0..1) }. A unit counts on the day it ended.
 */
export function repoTokens(units, now = Date.now()) {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const weekAgo = now - 7 * 86_400_000;
  const today = ZERO();
  const week = ZERO();
  const all = [];
  let wasted = 0;
  for (const u of units || []) {
    if (!u.tokens) continue;
    const at = Date.parse(u.endedAt) || 0;
    if (at < weekAgo) continue;
    add(week, u.tokens);
    if (at >= midnight.getTime()) add(today, u.tokens);
    const total = totalOf(u.tokens);
    const landed = u.state === 'landed';
    if (!landed) wasted += total;
    all.push({ id: u.id, scope: u.scope || '', total, landed });
  }
  const top = all.sort((a, b) => b.total - a.total).slice(0, 5);
  const seen = week.in + week.cacheRead + week.cacheWrite;
  return { today, week, top, wasted, cacheHit: seen ? week.cacheRead / seen : 0 };
}

/**
 * `crew tokens --backfill`: fills `tokens` on units that ended in the last `days` days and have none
 * (landed ones, and the ones that did not land, so the wasted count has them too). Idempotent.
 */
export function backfill(list, { days = 14, now = Date.now(), readQueue, updateQueue }) {
  const since = now - days * 86_400_000;
  const out = [];
  for (const r of list) {
    const found = new Map();
    for (const u of readQueue(r.name).units || []) {
      if (u.tokens || !u.endedAt || ['queued', 'running'].includes(u.state) || (Date.parse(u.endedAt) || 0) < since) continue;
      const t = unitUsage(r, u);
      if (t && totalOf(t)) found.set(u.id, t);
    }
    if (found.size)
      updateQueue(r.name, (q) => {
        for (const u of q.units || []) if (!u.tokens && found.has(u.id)) u.tokens = found.get(u.id);
        return q;
      });
    out.push({ repo: r.name, filled: found.size });
  }
  return out;
}
