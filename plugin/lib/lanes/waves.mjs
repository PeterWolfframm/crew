// Waves: work lands in numbered batches, each on its own branch, instead of one long-lived dev lane.
//
// A wave is a lane with a number and a lifecycle:
//   open      the land lane: every new unit lands here
//   closed    frozen: only fixes and reverts land, it is tested first and released to main once green
//   released  its head is in main; its branch is retired
//   folded    it was closed, but nothing new had landed after it: its content simply goes on in the next wave
// plus `planned`: a number units are assigned to (u.wave) that opens after the open wave closes.
//
// Closing a wave is the stabilize split (stabilize.mjs): the closed wave is S, the next one (forked from
// its head, `wave-<n+1>`) is B. So carrying fixes forward, testing the closed wave first, releasing it
// when green, retiring it and folding an idle split are the stabilize code, unchanged. This file only
// keeps the numbers: syncWaves() reads the lanes and writes what each wave is, every tick, so a split
// started by the red trigger, by hand, or by closeWave() all show up as waves. One closed wave at a time.
//
// State in lanes.json: waves: [{ n, lane, state, title?, openedAt, closedAt?, releasedAt?, by? }].

import { isAncestor, readState, rev, updateState } from './core.mjs';
import { startStabilize, stabilizing } from './stabilize.mjs';

export const WAVE_STATES = ['planned', 'open', 'closed', 'released', 'folded'];
const LIVE = new Set(['open', 'closed']);

/** The waves of a repo, oldest first ([] when it does not use them). */
export const waves = (state) => (Array.isArray(state?.waves) ? state.waves : []);
export const openWave = (state) => waves(state).find((w) => w.state === 'open') || null;
export const closedWave = (state) => waves(state).find((w) => w.state === 'closed') || null;
/** The number the next new wave gets. */
export const nextNumber = (state) => Math.max(0, ...waves(state).map((w) => w.n)) + 1;

/** The branch of wave `n`: wave-<n>, or the next free name after it. */
export function waveLane(cwd, n, state = readState(cwd)) {
  let k = n;
  while (rev(cwd, `refs/heads/wave-${k}`) || state.lanes.includes(`wave-${k}`)) k++;
  return `wave-${k}`;
}

/**
 * Brings the wave records in line with the lanes (pure: state in, waves out). The land lane is the open
 * wave; while a split is open its frozen lane is the closed wave. A wave whose lane is no longer live
 * ended: released when its head reached main (`inMain`), else folded into the next.
 */
export function reconcile(state, { now = new Date(), inMain = () => false } = {}) {
  const list = waves(state).map((w) => ({ ...w }));
  const at = now.toISOString();
  const st = stabilizing(state);
  const byLane = (lane) => list.find((w) => w.lane === lane && w.state !== 'released' && w.state !== 'folded');
  const add = (lane, s, extra = {}) => {
    const n = Math.max(0, ...list.map((w) => w.n)) + 1;
    // a planned number with no lane yet takes this lane
    const planned = list.find((w) => w.state === 'planned' && !w.lane);
    if (planned && s === 'open') return Object.assign(planned, { lane, state: s, openedAt: at, ...extra });
    const w = { n, lane, state: s, openedAt: at, ...extra };
    list.push(w);
    return w;
  };
  if (st) {
    const s = byLane(st.lane) || add(st.lane, 'closed');
    if (s.state !== 'closed') Object.assign(s, { state: 'closed', closedAt: s.closedAt || st.since || at, by: s.by || st.by });
    const b = byLane(st.into) || add(st.into, 'open');
    if (b.state !== 'open') Object.assign(b, { state: 'open', openedAt: b.openedAt || at });
  } else {
    const o = byLane(state.land) || add(state.land, 'open');
    if (o.state !== 'open') Object.assign(o, { state: 'open' });
  }
  const keep = new Set([st?.lane, st?.into, state.land].filter(Boolean));
  for (const w of list) {
    if (!LIVE.has(w.state) || keep.has(w.lane)) continue;
    // the lane is no longer one crew lands in: the wave ended
    if (inMain(w.lane)) Object.assign(w, { state: 'released', releasedAt: w.releasedAt || at });
    else Object.assign(w, { state: 'folded', endedAt: w.endedAt || at });
  }
  // only one open wave: an older "open" one that is not the land lane was caught above; keep the order by n
  return list.sort((a, b) => a.n - b.n);
}

/** Whether lane `lane`'s head is in main (or the lane is gone). */
export const laneInMain = (cwd, lane) => {
  const head = rev(cwd, `refs/heads/${lane}`);
  const main = rev(cwd, 'refs/heads/main');
  return !head || (Boolean(main) && isAncestor(cwd, head, main));
};

/** Writes the reconciled waves to lanes.json and returns them. The first call adopts the lanes as they are. */
export function syncWaves(cwd, { now = new Date() } = {}) {
  let out = [];
  updateState(cwd, (s) => {
    out = reconcile(s, { now, inMain: (lane) => laneInMain(cwd, lane) });
    return { ...s, waves: out };
  });
  return out;
}

/**
 * Closes the open wave: it freezes (fixes and reverts only, tested first, released when green) and the
 * next wave opens on its own branch, forked from its head. One closed wave at a time: a second close
 * waits until the first is in main.
 * Results: closed | already-closed | busy | error | refused
 */
export function closeWave({ cwd, by = 'you', title = null, now = new Date() }) {
  const state = readState(cwd);
  if (!waves(state).length) syncWaves(cwd, { now });
  const s = readState(cwd);
  const open = openWave(s);
  const shut = closedWave(s) || (stabilizing(s) ? { lane: stabilizing(s).lane } : null);
  if (shut) return { result: 'already-closed', lane: shut.lane, why: `wave ${shut.n ?? ''} ${shut.lane} is still closed: it has to reach main first`.replace('  ', ' ') };
  const planned = waves(s).find((w) => w.state === 'planned' && !w.lane);
  const n = planned?.n || nextNumber(s);
  const res = startStabilize({ cwd, into: waveLane(cwd, n, s), by, now });
  if (res.result !== 'started') return { ...res, result: res.result === 'already' ? 'already-closed' : res.result };
  const list = syncWaves(cwd, { now });
  if (title) updateState(cwd, (x) => ({ ...x, waves: waves(x).map((w) => (w.lane === res.into && !w.title ? { ...w, title } : w)) }));
  return { result: 'closed', closed: list.find((w) => w.lane === res.lane), open: list.find((w) => w.lane === res.into), lane: res.lane, into: res.into };
}

/** Reserves the next wave's number (it opens when the open wave closes). Returns its record. */
export function planWave({ cwd, title = null, now = new Date() }) {
  if (!waves(readState(cwd)).length) syncWaves(cwd, { now });
  let made = null;
  updateState(cwd, (s) => {
    const have = waves(s).find((w) => w.state === 'planned');
    if (have) {
      made = title && !have.title ? { ...have, title } : have;
      return { ...s, waves: waves(s).map((w) => (w === have ? made : w)) };
    }
    made = { n: nextNumber(s), state: 'planned', ...(title ? { title } : {}), plannedAt: now.toISOString() };
    return { ...s, waves: [...waves(s), made] };
  });
  return made;
}
