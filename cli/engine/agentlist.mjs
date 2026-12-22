// Every Claude session on this Mac, sorted by whether it does anything: the app's Agents page and
// `crew agents`. Closing one is `claude stop`: its conversation is kept (`claude attach <id>`).

import { NUDGE, listAgents, phase, stop } from './agents.mjs';
import { turnOverMin } from './reap.mjs';
import { feed, readQueue, repos as listRepos } from './state.mjs';

const ENDED = ['done', 'stopped', 'failed', 'error'];

/** Its name; a session crew woke up is listed under the words that woke it, so its folder names it better. */
const nameOf = (a) => {
  const folder = a.cwd?.split('/').at(-1) || null;
  if (!a.name || a.name.startsWith(NUDGE.slice(0, 30))) return folder;
  return a.name.replace(/^crew [\w.-]+\//, '').replace(/\s+/g, ' ').slice(0, 120);
};

/**
 * group: 'working' · 'waiting' (at a prompt right now, or a unit crew will wake) · 'passive' (its turn is over,
 *   its process still open) · 'asleep' (it stopped at an open question and its process is gone: only an entry) ·
 * 'yours' (a window you have open yourself: never closed from here). Ended ones are only counted.
 */
export function sortAgents(agents, repos, { over = turnOverMin, now = Date.now() } = {}) {
  const units = new Map();
  for (const r of repos) for (const u of readQueue(r.name).units) if (u.agent) units.set(u.agent, { repo: r.name, id: u.id, scope: u.scope, state: u.state });
  const out = [];
  let ended = 0;
  for (const a of agents) {
    if (ENDED.includes(a.state ?? a.status)) {
      ended++;
      continue;
    }
    const unit = units.get(a.id) || null;
    const idle = over(a);
    const p = phase(a);
    const mine = !a.id || a.kind === 'interactive';
    // a session that still reads busy with its turn long over only holds a leftover process
    const group = mine ? 'yours' : p === 'waiting' && (a.waitingFor || unit?.state === 'running') ? 'waiting' : p === 'waiting' && !a.pid ? 'asleep' : p === 'busy' && !(idle != null && idle >= 30) ? 'working' : 'passive';
    const repo = unit?.repo || repos.find((r) => a.cwd === r.path || a.cwd?.startsWith(`${r.path}/`))?.name || null;
    const t = a.startedAt ? new Date(a.startedAt).getTime() : NaN;
    out.push({ id: a.id || null, name: nameOf(a), cwd: a.cwd || null, repo, unit, group, asked: p === 'waiting' && !a.waitingFor, waitingFor: a.waitingFor ? String(a.waitingFor).slice(0, 160) : null, idleMin: idle == null ? null : Math.round(idle), ageMin: Number.isFinite(t) ? Math.round((now - t) / 60_000) : null, inUse: unit?.state === 'running' });
  }
  return { agents: out, ended };
}

export function agentOverview() {
  const list = listAgents();
  if (!list) throw new Error('claude did not list its sessions (is it installed and signed in?)');
  return sortAgents(list, listRepos());
}

/** Closes sessions by id. Only ones that are in the list, are not your own window and not at work. */
export function closeAgents(ids, { overview = agentOverview, end = stop } = {}) {
  const by = new Map(overview().agents.map((a) => [a.id, a]));
  const closed = [];
  const left = [];
  for (const id of ids) {
    const a = by.get(id);
    if (!a || ['yours', 'working'].includes(a.group)) left.push(id);
    else (end(id) ? closed : left).push(id);
  }
  if (closed.length) feed(`closed ${closed.length} session${closed.length === 1 ? '' : 's'} that did nothing (by you)`);
  return { closed, left };
}
