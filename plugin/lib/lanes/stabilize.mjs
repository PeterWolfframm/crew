// Stabilize: a red land lane gets green in the background while new work keeps landing.
// It only pays while new work lands: with none waiting the tick does not start one, and an open one
// whose B holds nothing of its own is folded back (foldStabilize): S retired, fixes go to B.
//
// The red lane S is frozen: only fix units (pinned to it) and the runner's reverts land there, the
// runner gates it first and releases it to main once it is green. A build lane B, forked from S's
// head, becomes the land lane: every new unit and every Claude Code session lands in B. Whatever lands
// in S is carried into B (the tick after every change, and land() before a land into B), so B never
// builds without the fixes. Once S is in main the stabilize ends: S is retired, B stays the land lane
// and becomes the next candidate.
//
// State in lanes.json: stabilize: { lane: S, into: B, since, by }.
// Results: started | already | not-red | refused | busy | error (start) · stopped | none (stop)
// · folded | not-idle | conflict | busy | error | none (fold)

import { carryLocked, readState, repo, rev, switchLane, tryGit, unreleased, updateState, isAncestor } from './core.mjs';
import { readStatus, writeStatus } from './gate.mjs';

/** The open stabilize of a repo ({ lane, into, since, by }), or null. */
export const stabilizing = (state) => (state?.stabilize?.lane && state.stabilize.into ? state.stabilize : null);

/** The lane the runner should gate first and crew should fix: S while stabilizing, else the land lane. */
export const fixLane = (state) => stabilizing(state)?.lane || state.land;

/** The next free lane name after `lane`: dev → dev2, dev4 → dev5 (skipping names that exist or were used). */
export function nextLane(cwd, lane, state = readState(cwd)) {
  const m = /^(.*?)(\d*)$/.exec(lane);
  const stem = m[1] || lane;
  let n = m[2] ? Number(m[2]) + 1 : 2;
  while (rev(cwd, `refs/heads/${stem}${n}`) || state.lanes.includes(`${stem}${n}`)) n++;
  return `${stem}${n}`;
}

/**
 * Freezes the land lane as S and forks B from its head as the new land lane.
 * @param {object} o
 * @param {string} o.cwd
 * @param {string} [o.into]  B's name (default nextLane)
 * @param {string} [o.by]    who started it (crew, a person), for status
 */
export function startStabilize({ cwd, into = null, by = 'crew', now = new Date() }) {
  const state = readState(cwd);
  const open = stabilizing(state);
  if (open) return { result: 'already', ...open };
  const lane = state.land;
  if (!rev(cwd, `refs/heads/${lane}`)) return { result: 'error', lane, why: `no lane ${lane}` };
  const b = into || nextLane(cwd, lane, state);
  const sw = switchLane(cwd, { lane: b, from: lane, create: true, activate: true });
  if (!['created', 'switched'].includes(sw.result)) return { ...sw, result: sw.result === 'busy' ? 'busy' : sw.result === 'error' ? 'error' : 'refused' };
  const stabilize = { lane, into: b, since: now.toISOString(), by };
  updateState(cwd, (s) => ({ ...s, stabilize }));
  return { result: 'started', ...stabilize, sha: sw.sha };
}

/**
 * Carries what landed in S (fixes, reverts) into B. Holds land.lock.
 * Results: carried | nothing | conflict | busy | error | none (no stabilize open)
 */
export function carryStabilize(cwd) {
  const st = stabilizing(readState(cwd));
  if (!st) return { result: 'none' };
  if (!unreleased(cwd, st.lane, st.into).length) return { result: 'nothing', from: st.lane, lane: st.into, commits: [] };
  return carryLocked(cwd, st.lane, st.into);
}

/** Whether S is done: its head is in main (released), or S is gone. */
export function stabilized(cwd, state = readState(cwd)) {
  const st = stabilizing(state);
  if (!st) return false;
  const head = rev(cwd, `refs/heads/${st.lane}`);
  const main = rev(cwd, 'refs/heads/main');
  return !head || (Boolean(main) && isAncestor(cwd, head, main));
}

/**
 * Ends the stabilize: carries S into B one last time (best effort), drops the pins that point at S,
 * and retires S (unless `retire` is false: S stays a live lane the runner keeps gating).
 */
export function stopStabilize({ cwd, retire = true }) {
  const state = readState(cwd);
  const st = stabilizing(state);
  if (!st) return { result: 'none' };
  const carried = rev(cwd, `refs/heads/${st.lane}`) ? carryStabilize(cwd) : { result: 'nothing' };
  updateState(cwd, (s) => {
    const pins = Object.fromEntries(Object.entries(s.pins || {}).filter(([, l]) => l !== st.lane));
    const next = { ...s, pins, retired: retire ? [...new Set([...(s.retired || []), st.lane])] : s.retired };
    delete next.stabilize;
    return next;
  });
  return { result: 'stopped', ...st, carry: carried.result, retired: retire };
}

/** Whether B holds nothing of its own: every non-merge commit in B (not in main) is in S. */
export function idleB(cwd, st = stabilizing(readState(cwd))) {
  if (!st || !rev(cwd, `refs/heads/${st.lane}`) || !rev(cwd, `refs/heads/${st.into}`)) return false;
  const notMain = rev(cwd, 'refs/heads/main') ? ['^refs/heads/main'] : [];
  const own = tryGit(cwd, 'rev-list', '--no-merges', `refs/heads/${st.into}`, `^refs/heads/${st.lane}`, ...notMain);
  return own !== null && own === '';
}

/**
 * Folds an open stabilize whose B is idle back into one lane: carries S into B one last time, retires
 * S, moves S's pins (running fix units) to B, and, when B's tree is S's, copies S's gate record to B
 * so B is not tested and bisected again from zero. B stays the land lane; fixes go there from now on.
 */
export function foldStabilize({ cwd }) {
  const st = stabilizing(readState(cwd));
  if (!st) return { result: 'none' };
  if (!idleB(cwd, st)) return { result: 'not-idle', ...st };
  const c = carryStabilize(cwd);
  if (!['carried', 'nothing'].includes(c.result)) return { ...st, result: c.result, why: c.why };
  updateState(cwd, (s) => {
    const pins = Object.fromEntries(Object.entries(s.pins || {}).map(([b, l]) => [b, l === st.lane ? st.into : l]));
    const next = { ...s, pins, retired: [...new Set([...(s.retired || []), st.lane])] };
    delete next.stabilize;
    return next;
  });
  const tree = (l) => tryGit(cwd, 'rev-parse', `refs/heads/${l}^{tree}`);
  let gate = false;
  if (tree(st.lane) && tree(st.lane) === tree(st.into)) {
    const { gate: dir } = repo(cwd);
    const status = readStatus(dir);
    if (status.lanes?.[st.lane]) {
      const head = rev(cwd, `refs/heads/${st.into}`);
      const from = status.lanes[st.lane];
      // the verdicts are about S's head; the same tree under B's head reads as that head
      const at = (x) => (x && x.sha === rev(cwd, `refs/heads/${st.lane}`) ? { ...x, sha: head } : x);
      status.lanes[st.into] = { ...from, running: null, lastRed: at(from.lastRed), lastGreen: at(from.lastGreen) };
      writeStatus(dir, status);
      gate = true;
    }
  }
  return { result: 'folded', ...st, carry: c.result, gate };
}
