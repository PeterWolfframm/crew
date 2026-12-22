// The job budget for test stages: CREW_JOBS = max(1, floor(cores × cap)), also exported as
// CARGO_BUILD_JOBS and the {jobs} token, so well-behaved tools size their worker pools to it.
// That is the whole CPU cap now. Background QoS, nice and SIGSTOP/SIGCONT duty-cycling were
// removed: under load they starved the gates (stages ran 3–4× slower and timed out) and froze
// processes mid-test, which no wall-clock test, browser or server survives.

import { availableParallelism } from 'node:os';

export const cores = () => availableParallelism();
export const jobsFor = (cap) => Math.max(1, Math.floor(cores() * Math.min(1, Math.max(0.05, Number(cap) || 1))));

/** Build jobs for one agent session: a share of the cores (≤ 1) or a count (> 1); default half. */
export const sessionJobs = (v = 0.5) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return jobsFor(0.5);
  return n > 1 ? Math.min(cores(), Math.floor(n)) : jobsFor(n);
};
