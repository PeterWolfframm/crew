// The go-live review: everything a run is about to do, as checklist rows the start screen shows
// before you type `go`. Pure: it reads only what it is handed, so tests drive it with objects.
//   row = { level: 'ok' | 'info' | 'warn' | 'fail', what, detail?, repo? }
// A `fail` means the run would do nothing useful or harm something; the screen then asks for
// `go anyway` instead of `go`.

import { autoConfig } from './auto.mjs';
import { diskSlots } from './units.mjs';

const hm = (iso) => new Date(iso).toTimeString().slice(0, 5);
const inH = (iso, now) => {
  const m = Math.round((Date.parse(iso) - now.getTime()) / 60_000);
  return m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}` : `${m} min`;
};

export function preflight({ repos, snap, doctor = [], plansByRepo = {}, green = new Set(), times, disk, now = new Date(), dryRun = false }) {
  const rows = [];
  const width = repos.reduce((n, r) => n + (r.project.crew.maxParallel || 0), 0);

  for (const d of doctor.filter((x) => x.level === 'FAIL')) rows.push({ level: 'fail', what: d.what, detail: d.detail });
  const warns = doctor.filter((x) => x.level === 'WARN');
  if (doctor.length) rows.push(warns.length ? { level: 'warn', what: `doctor: ${warns.length} warning(s)`, detail: warns.map((w) => w.what).join(' · ') } : { level: 'ok', what: `doctor: ${doctor.length} checks fine` });

  if (snap?.runner?.alive) rows.push({ level: 'ok', what: 'runner up', detail: 'it tests each lane head and releases main only on a green gate' });
  else rows.push({ level: 'warn', what: 'runner down', detail: dryRun ? 'a dry run does not start it' : 'crew starts it when the run goes live' });

  const u = snap?.usage?.sevenDay;
  if (u != null) rows.push({ level: u >= 94 ? 'fail' : u >= 80 ? 'warn' : 'ok', what: `weekly usage ${Math.round(u)}%`, detail: u >= 94 ? 'crew launches nothing at 94% or more' : null });

  if (disk?.free != null) {
    const slots = diskSlots(disk.free, disk.floor, disk.perUnit || Math.max(3, ...repos.map((r) => r.project.crew.unitDiskGB)));
    if (disk.free < disk.floor) rows.push({ level: 'fail', what: `disk ${disk.free.toFixed(0)} GB free`, detail: `below the floor of ${disk.floor} GB: nothing launches` });
    else rows.push({ level: slots < width ? 'warn' : 'ok', what: `disk ${disk.free.toFixed(0)} GB free`, detail: slots < width ? `room for ~${slots} worktrees, widths add up to ${width}` : `room for ~${slots} worktrees` });
  }

  let anyWork = false;
  for (const r of repos) {
    const w = r.project.crew.maxParallel || 0;
    const q = snap?.repos?.find((x) => x.name === r.name);
    const queued = q?.counts?.queued || 0;
    const running = q?.counts?.running || 0;
    const plans = plansByRepo[r.name] || 0;
    const auto = autoConfig(r.project.crew);
    const g = q?.gate || {};
    const red = g.lastRed && (!g.lastGreen || g.lastRed.at > g.lastGreen.at);
    const gf = green.has(r.name);
    const work = [gf && 'first debug', queued && `${queued} queued`, running && `${running} still running`, plans && `${plans} plan(s) to cut`, auto && 'auto units'].filter(Boolean);
    if (!w) {
      rows.push({ level: 'info', repo: r.name, what: 'width 0', detail: 'nothing launches here' });
      continue;
    }
    if (work.length) anyWork = true;
    rows.push({ level: work.length ? 'ok' : 'warn', repo: r.name, what: `width ${w}`, detail: work.length ? work.join(' · ') : 'nothing queued, no plan, auto off: its slots stay idle' });
    if (gf) rows.push({ level: 'info', repo: r.name, what: 'first debug', detail: `tests ${q?.lane || 'the lane'} now, a watch every 15 min, fix units only; the rest waits for green` });
    else if (red && g.lastRed.cause === 'env') rows.push({ level: 'warn', repo: r.name, what: `lane ${q.lane} is red (${g.lastRed.stage}) by the environment`, detail: 'it fails on the last green too (a flaky or machine-bound test): no fix unit; main waits for a green' });
    else if (red) rows.push({ level: 'warn', repo: r.name, what: `lane ${q.lane} is red (${g.lastRed.stage})`, detail: g.firstBad ? `traced to ${g.firstBad.land}: a fix unit starts first; main stays at the last green` : 'main stays at the last green until the runner traces it (then a fix unit starts)' });
  }
  if (!anyWork) rows.push({ level: 'fail', what: 'no work anywhere', detail: 'pick a plan, queue units or turn auto on for a repo' });

  if (times) {
    const soon = Date.parse(times.stopLaunchAt) - now.getTime() < 30 * 60_000;
    rows.push({ level: soon ? 'warn' : 'ok', what: `new work until ${hm(times.stopLaunchAt)} (in ${inH(times.stopLaunchAt, now)})`, detail: `everything green and released by ${hm(times.greenBy)}` });
  }
  rows.push({ level: 'info', what: `up to ${width} unit(s) at once`, detail: 'each in its own worktree; lands go to the lane untested, main moves only by a green release' });
  if (dryRun) rows.push({ level: 'info', what: 'dry run', detail: 'a throwaway copy of ~/.crew: nothing launches, lands or releases' });
  return rows;
}

/** The word to type: `go`, or `go anyway` when a row fails. */
export const goWord = (rows) => (rows.some((r) => r.level === 'fail') ? 'go anyway' : 'go');
