// "What's best now": the next useful things to do, best first, worked out from what the board knows.
// Rules, not a model: the same state always gives the same answer, at once and for free. Pure.

const n_ = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const STUCK = ['blocked', 'stalled', 'failed'];
const isRed = (g) => Boolean(g?.lastRed && (!g.lastGreen || g.lastRed.at > g.lastGreen.at) && g.lastRed.cause !== 'env');
/** Under this much free disk, units stop starting soon (a unit needs a few GB, and crew keeps a reserve). */
export const LOW_GB = 40;

/**
 * [{ id, repo?, title, why, button, go }], best first. go: { href } | { show, preset } | { post, body }.
 * The order: someone waits for you → nothing can start → broken → finished work to ship → work that
 * could be moving → tidying up → new work.
 */
export function nextSteps(s, clear = {}) {
  const out = [];
  const add = (x) => out.push(x);
  const queued = s.repos.reduce((n, r) => n + r.units.filter((u) => u.state === 'queued' && u.runner !== 'antigravity' && !u.neverReadForClaude && !u.backlog).length, 0);
  for (const a of s.asks || []) add({ id: `ask:${a.id}`, repo: a.repo, title: 'Answer a unit that asks you', why: `${a.scope || a.unit} waits for your OK and gives up after a few minutes.`, button: 'Look at it', go: { href: `#/unit/${encodeURIComponent(a.repo)}/${encodeURIComponent(a.unit)}` } });
  if (s.freeGB != null && s.freeGB < LOW_GB) add({ id: 'disk', title: 'Free up disk space', why: `${s.freeGB} GB left. Units and tests stop starting when it runs low.`, button: 'See what can go', go: { show: 'space' } });
  for (const r of s.repos) {
    if (!isRed(r.gate) || r.fixing) continue;
    const n = (r.gate.lastRed.newFailures || r.gate.lastRed.failures || []).length;
    add({ id: `fix:${r.name}`, repo: r.name, title: `Send a fix unit to ${r.name}`, why: `Its tests are red in ${r.gate.lastRed.stage}${n ? ` (${n_(n, 'test')})` : ''} and nobody is on it. Until that is fixed, nothing new reaches main.`, button: 'Send a fix unit', go: { show: 'fix', preset: { repo: r.name } } });
  }
  for (const r of s.repos) {
    const ready = r.stand?.green || 0;
    if (ready && r.release !== 'hold') add({ id: `release:${r.name}`, repo: r.name, title: `Release ${r.name}`, why: `${n_(ready, 'change is', 'changes are')} tested and not in main yet.`, button: `Release ${ready}`, go: { post: '/api/release', body: { repo: r.name } } });
  }
  if (s.run?.paused && queued) add({ id: 'resume', title: 'Let the run go on', why: `It is paused, with ${n_(queued, 'unit')} waiting in the queue.`, button: 'Resume', go: { post: '/api/run', body: { action: 'resume' } } });
  if (!s.run && queued) add({ id: 'start', title: 'Start a run', why: `${n_(queued, 'unit')} waiting, and no run is going.`, button: 'Start a run', go: { show: 'start' } });
  for (const r of s.repos) {
    const un = (r.stand?.unreleased || 0) - (r.stand?.green || 0);
    if (r.hasTests && !r.tested && un > 0 && !r.fixing && !isRed(r.gate)) add({ id: `test:${r.name}`, repo: r.name, title: `Test ${r.name}`, why: `Its tests are off, and ${n_(un, 'change has', 'changes have')} landed untested.`, button: 'Turn on and test', go: { post: '/api/test', body: { repo: r.name, on: true } } });
  }
  for (const r of [...s.repos].sort((a, b) => (b.stuck || 0) - (a.stuck || 0))) {
    const n = r.stuck ?? r.units.filter((u) => STUCK.includes(u.state)).length;
    if (n) add({ id: `stuck:${r.name}`, repo: r.name, title: `Sort out what did not land in ${r.name}`, why: `${n_(n, 'unit')} ended without landing. crew suggests what to do with each.`, button: 'Sort them out', go: { href: `#/stuck/${encodeURIComponent(r.name)}` } });
  }
  const gone = Object.values(clear || {}).reduce((n, c) => n + c.units.length + c.sessions.length + c.folders.length, 0);
  if (gone) add({ id: 'clear', title: 'Clear what is finished', why: `${n_(gone, 'thing')} can go without losing work.`, button: 'See the list', go: { href: '#/needs' } });
  if (!queued && !s.repos.some((r) => r.counts?.running)) add({ id: 'plan', title: 'Add a plan', why: 'The queue is empty and nothing is running.', button: 'Add a plan', go: { href: '#/plans?add' } });
  return out;
}
