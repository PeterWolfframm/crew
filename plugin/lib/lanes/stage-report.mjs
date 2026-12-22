// A stage's own structured result, and what the gate keeps of it per stage.
//
// A stage command may print, as its last stdout line, `CREW-STAGE {json}`:
//   { ok, failures: [{suite, test, error}], timedOut, inflight: [{suite, test}], skipped: [suite],
//     waived: [{suite, test, expires}], stale: [{suite, lastRun}], neverGreen: [suite] }
// When it does, the gate takes the stage's verdict and failure names from it instead of scraping the
// output tail (other repos print nothing and keep the tail parsing). Conservative: a stage is red if
// either its exit code or its report says so.
//
// status.json keeps, per lane, `stages: {<name>: {state: green|red|timeout, since, at, failures}}`
// so a stage that turns red is announced once (`stage-red`), advisory stages included, and
// `crew status` can say what is red, waived, stale or never green behind a green lane.

import { failureLine } from '../notify.mjs';

export const MARK = 'CREW-STAGE ';
const MAX_LINE = 8 << 20;

const str = (v) => (v == null ? '' : String(v));
const list = (v) => (Array.isArray(v) ? v : []);
const short = (sha) => str(sha).slice(0, 7);

/**
 * Collects the last `CREW-STAGE ` line of a stream fed in chunks (lines may span chunks). Keeps only
 * that line, never the whole output.
 */
export function markScanner() {
  let pending = '';
  let last = null;
  return {
    take(chunk) {
      const parts = (pending + chunk.toString()).split('\n');
      pending = parts.pop();
      for (const l of parts) if (l.startsWith(MARK)) last = l.replace(/\r$/, '');
      // a partial line that cannot become a mark: keep a stub, not its text
      if (pending.length > MARK.length && !pending.startsWith(MARK)) pending = pending.slice(0, MARK.length);
      if (pending.length > MAX_LINE) pending = '';
    },
    line() {
      return pending.startsWith(MARK) ? pending.replace(/\r$/, '') : last;
    },
  };
}

/**
 * The report in the last `CREW-STAGE ` line of `text`, normalised; null when there is none or it is
 * malformed (not JSON, not an object, `ok` not a boolean): the caller falls back to the tail.
 */
export function parseCrewStage(text) {
  const lines = str(text).split('\n');
  let line = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith(MARK)) {
      line = lines[i];
      break;
    }
  }
  if (!line) return null;
  let j;
  try {
    j = JSON.parse(line.slice(MARK.length));
  } catch {
    return null;
  }
  if (!j || typeof j !== 'object' || Array.isArray(j) || typeof j.ok !== 'boolean') return null;
  const obj = (x) => x && typeof x === 'object';
  return {
    ok: j.ok,
    timedOut: j.timedOut === true,
    failures: list(j.failures).filter(obj).map((f) => ({ suite: str(f.suite), test: str(f.test), error: str(f.error) })),
    inflight: list(j.inflight).filter(obj).map((f) => ({ suite: str(f.suite), test: str(f.test) })),
    skipped: list(j.skipped).map(str),
    waived: list(j.waived).filter(obj).map((f) => ({ suite: str(f.suite), test: str(f.test), expires: str(f.expires) })),
    stale: list(j.stale).filter(obj).map((f) => ({ suite: str(f.suite), lastRun: f.lastRun == null ? null : str(f.lastRun) })),
    neverGreen: list(j.neverGreen).map(str),
  };
}

/** `suite › test`, or whichever of the two is there. */
export const failureName = (f) => [f.suite, f.test].filter(Boolean).join(' › ') || '?';

/**
 * One finished attempt of a stage ({status, tail, failures, report}) → its verdict. With a report:
 * - an unfinished attempt (timeout, slept, overloaded) stays that; a report with `timedOut` and no
 *   real failures is `timeout`;
 * - otherwise `pass` only when the exit code was 0 AND `ok` is true, else `fail`;
 * - `failures` = the failing tests by name (`suite › test`, the form failures.mjs gives, so reds
 *   compare across commits), in-flight tests of a timeout included; `details` = the same with
 *   {suite, test, error};
 * - `line` = the first failure, else the tail's failing line.
 * Without one: the attempt as it was, `line` from the tail.
 */
export function judge(attempt) {
  const { report, ...a } = attempt;
  if (!report) return { ...a, ...(a.status === 'pass' ? {} : { line: failureLine(a.tail) }) };
  const real = report.failures;
  const status = report.timedOut && !real.length ? 'timeout' : a.status !== 'pass' ? a.status : report.ok ? 'pass' : 'fail';
  const timedOut = status === 'timeout' || report.timedOut;
  const details = [...real, ...(timedOut ? report.inflight.map((t) => ({ suite: t.suite, test: t.test, error: `timed out in ${t.test || t.suite}` })) : [])];
  const first = details[0];
  return {
    ...a,
    status,
    structured: true,
    failures: [...new Set(details.map(failureName))].sort(),
    ...(details.length ? { details } : {}),
    ...(status === 'pass' ? {} : { line: first ? `${failureName(first)}: ${first.error}`.slice(0, 300) : failureLine(a.tail) }),
    ...(report.skipped.length ? { skipped: report.skipped } : {}),
    ...(report.waived.length ? { waived: report.waived } : {}),
    ...(report.stale.length ? { stale: report.stale } : {}),
    ...(report.neverGreen.length ? { neverGreen: report.neverGreen } : {}),
  };
}

const stateOf = (s) => (s.status === 'timeout' ? 'timeout' : s.ok ? 'green' : 'red');
const staleKeys = (e) => [...list(e?.stale).map((x) => `stale:${x.suite}`), ...list(e?.neverGreen).map((x) => `never:${x}`)];

/**
 * The lane's per-stage state after a gate run, and the events to announce. Stages that did not run
 * this time, or gave no answer (slept, overloaded), keep their entry. Events: `stage-red` when a stage leaves green (or is new and not
 * green) — never again while it stays red or timed out — except a blocking `fail`, which the
 * gate's own `gate-red` already announces; `stage-stale` once for stale / never-green entries that
 * were not there the run before.
 */
export function nextStages(prev = {}, stages, { sha, at }) {
  const next = { ...prev };
  const events = [];
  for (const s of stages) {
    if (s.status === 'slept' || s.status === 'overloaded') continue; // no answer: the entry stays as it was
    const before = prev[s.name];
    const state = stateOf(s);
    const names = list(s.failures);
    const suites = [...new Set(list(s.details).map((f) => f.suite).filter(Boolean))];
    const entry = {
      state,
      since: before?.state === state ? before.since : sha,
      at: before?.state === state ? before.at : at,
      lastSha: sha,
      blocking: s.blocking,
      failures: names.slice(0, 5),
      ...(names.length > 5 ? { more: names.length - 5 } : {}),
      ...(suites.length ? { suites: suites.slice(0, 5) } : {}),
      ...(s.waived?.length ? { waived: s.waived.length } : {}),
      // a cached pass prints no report: what its last real run said about coverage still holds
      ...((s.status === 'cached' ? before : s)?.stale?.length ? { stale: (s.status === 'cached' ? before : s).stale } : {}),
      ...((s.status === 'cached' ? before : s)?.neverGreen?.length ? { neverGreen: (s.status === 'cached' ? before : s).neverGreen } : {}),
    };
    next[s.name] = entry;
    const turned = state !== 'green' && (!before || before.state === 'green');
    if (turned && !(s.blocking && s.status === 'fail')) {
      events.push({ event: 'stage-red', stage: s.name, state, blocking: s.blocking, line: s.line || names[0] || '', failures: names.length });
    }
    const seen = new Set(staleKeys(before));
    const fresh = staleKeys(entry).filter((k) => !seen.has(k));
    if (fresh.length) events.push({ event: 'stage-stale', stage: s.name, detail: fresh.map((k) => k.replace(/^stale:/, 'stale ').replace(/^never:/, 'never green ')).join(', ') });
  }
  return { stages: next, events };
}

const age = (iso, now) => {
  if (!iso) return 'never run';
  const h = (now - Date.parse(iso)) / 3_600_000;
  if (!Number.isFinite(h)) return '?';
  return h < 24 ? `${Math.max(1, Math.round(h))} h` : `${Math.round(h / 24)} d`;
};

/**
 * The compact stage line of a lane's gate status, '' when there is nothing to say: advisory reds
 * and timeouts (blocking ones already show as RED / inconclusive), waived known-reds, stale suites,
 * suites never green. e.g. `advisory red: browser/gunnery (since 1a2b3c4) · waived 2 known-red ·
 * stale: browser/coop (3 d) · never green: browser/studio`
 */
export function stageSuffix(gate = {}, now = Date.now()) {
  const entries = Object.entries(gate.stages || {});
  const parts = [];
  for (const [name, e] of entries) {
    if (e.blocking !== false || e.state === 'green') continue;
    const what = e.suites?.length ? e.suites.join(', ') : name;
    parts.push(`advisory ${e.state === 'timeout' ? 'timeout' : 'red'}: ${what}${e.more ? ` +${e.more}` : ''} (since ${short(e.since)})`);
  }
  const waived = entries.reduce((n, [, e]) => n + (e.waived || 0), 0);
  if (waived) parts.push(`waived ${waived} known-red`);
  const stale = entries.flatMap(([, e]) => list(e.stale)).map((x) => `${x.suite} (${age(x.lastRun, now)})`);
  if (stale.length) parts.push(`stale: ${stale.join(', ')}`);
  const never = [...new Set(entries.flatMap(([, e]) => list(e.neverGreen)))];
  if (never.length) parts.push(`never green: ${never.join(', ')}`);
  return parts.join(' · ');
}
