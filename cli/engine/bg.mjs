// The background loop: `crew loop` started detached, so a run goes on with no window open (what
// /night's loop and watchdog did). One loop at a time: ~/.crew/loop.json holds its pid.
//   ~/.crew/loop.json   { pid, startedAt, dryRun, build }   build: the code it runs (build.mjs). A loop
//                       on old code is replaced between two ticks (renewLoop), by itself or by crew.
//   ~/.crew/loop.log    what it printed
//   ~/.crew/wake        touched by anything that wants the next tick now (crew poke): the loop
//                       sleeps in short steps and checks its mtime
// Keeping the Mac awake: `keepAwake()` holds `caffeinate -i -s -w <loop pid>` and is called every
// tick, so a caffeinate that died (it did, overnight: the Mac idle-slept at 04:44 mid-run) comes back
// within one tick instead of never.
// Environment: the loop is often started from inside a Claude Code session (the /crew skill). The
// session's CLAUDECODE / CLAUDE_CODE_* variables are dropped, so the units it launches start as
// ordinary top-level sessions. It runs in the home directory, not the caller's: started from a unit's
// worktree, gc removed that worktree under it and every `claude agents` it spawned then failed (no
// cwd), so the loop stopped settling units without a word.

import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { crewPath } from '../../plugin/lib/home.mjs';
import { buildId } from './build.mjs';
import { liveJobs } from './jobs.mjs';
import { activeRun, alive, beingPlanned, feed, readInbox, readJson, readQueue, repos, writeJson } from './state.mjs';

const CREW = join(import.meta.dirname, '..', 'bin', 'crew.mjs');
export const loopFile = () => crewPath('loop.json');
export const loopLog = () => crewPath('loop.log');
export const wakeFile = () => crewPath('wake');

export { alive };

/** { running, pid, startedAt, old } of the background loop. old: it runs an earlier version of crew's code. */
export function loopStatus() {
  const rec = readJson(loopFile(), null);
  return rec && alive(rec.pid) ? { running: true, ...rec, old: rec.build !== buildId() } : { running: false, ...(rec || {}) };
}

/** The environment for a detached crew: the parent's, minus a Claude Code session's markers. */
export function cleanEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!/^(CLAUDECODE|CLAUDE_CODE_.*|CLAUDE_AGENT_.*|CREW_JOB)$/.test(k)) out[k] = v;
  return out;
}

/** Starts the loop unless one runs. Returns { started, pid }. */
export function startLoop({ dryRun = false } = {}) {
  const s = loopStatus();
  if (s.running) return { started: false, pid: s.pid };
  mkdirSync(crewPath(), { recursive: true });
  const fd = openSync(loopLog(), 'a');
  const child = spawn(process.execPath, [CREW, 'loop', ...(dryRun ? ['--dry-run'] : [])], { detached: true, cwd: homedir(), stdio: ['ignore', fd, fd], env: cleanEnv() });
  child.unref();
  closeSync(fd);
  writeJson(loopFile(), { pid: child.pid, startedAt: new Date().toISOString(), dryRun, build: buildId() });
  return { started: true, pid: child.pid };
}

/**
 * Starts the loop, and replaces one that runs old code. It is only stopped between two ticks (this
 * holds the tick's lock meanwhile) and never while it cuts a plan; when it stays busy for `waitMs`
 * it is left alone. Units are sessions of their own and notice nothing.
 * Returns { started, pid, replaced?, busy? }.
 */
export async function renewLoop({ waitMs = 60_000, start = startLoop } = {}) {
  const s = loopStatus();
  if (!s.running || !s.old) return start();
  const lock = crewPath('tick.lock');
  const planning = () => liveJobs().some((j) => j.pid === s.pid) || (!s.build && Object.values(readInbox().plans).some((p) => beingPlanned(p)));
  const end = Date.now() + waitMs;
  for (;;) {
    if (!planning()) {
      try {
        mkdirSync(lock);
        break;
      } catch {
        // a tick is running
      }
    }
    if (Date.now() >= end) return { started: false, pid: s.pid, busy: true };
    await new Promise((r) => setTimeout(r, 500));
  }
  try {
    process.kill(s.pid, 'SIGTERM');
    for (let i = 0; i < 50 && alive(s.pid); i++) await new Promise((r) => setTimeout(r, 100));
  } catch {
    // it went by itself
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
  if (alive(s.pid)) return { started: false, pid: s.pid, busy: true };
  return { ...start(), replaced: s.pid };
}

/** The loop hands over to a fresh one that runs the new code (called by the loop itself, between ticks). */
export function handOver() {
  rmSync(loopFile(), { force: true });
  return startLoop();
}

/**
 * What opening crew (the app or the text screen) puts right: a run whose loop died, or runs old code,
 * gets a fresh one;
 * no run, but units still marked running, get one tick that settles them. Returns what it did, or null.
 */
export async function catchUp({ start = startLoop, renew = renewLoop, tick = () => spawn(process.execPath, [CREW, 'tick'], { stdio: 'ignore', detached: true }).unref() } = {}) {
  const run = activeRun();
  if (run) {
    const s = loopStatus();
    if (run.dryRun || (s.running && !s.old)) return null;
    if (s.running) {
      const r = await renew();
      if (r.busy) return 'the background loop runs an older crew and is busy: it is replaced the next time crew opens';
      feed(`loop restarted on the new code (pid ${r.pid})`);
      return 'the background loop ran an older crew: restarted it';
    }
    const r = start();
    feed(`loop restarted when crew was opened (pid ${r.pid})`);
    return 'the background loop was not running: started it';
  }
  if (repos().some((r) => readQueue(r.name).units.some((u) => u.state === 'running'))) tick();
  return null;
}

/** The loop process itself registers (when run by hand: crew loop) and clears its record on exit. */
export function claimLoop({ dryRun = false } = {}) {
  const s = loopStatus();
  if (s.running && s.pid !== process.pid) return false;
  writeJson(loopFile(), { pid: process.pid, startedAt: s.pid === process.pid ? s.startedAt : new Date().toISOString(), dryRun, build: buildId() });
  process.on('exit', () => {
    if (readJson(loopFile(), null)?.pid === process.pid) rmSync(loopFile(), { force: true });
  });
  return true;
}

export function stopLoop() {
  const s = loopStatus();
  if (!s.running) return false;
  try {
    process.kill(s.pid, 'SIGTERM');
  } catch {
    return false;
  }
  return true;
}

/** Ask the loop for a tick now. */
export function poke() {
  const f = wakeFile();
  mkdirSync(crewPath(), { recursive: true });
  if (!existsSync(f)) writeFileSync(f, '');
  const t = new Date();
  utimesSync(f, t, t);
}

export const wakeAt = () => {
  try {
    return statSync(wakeFile()).mtimeMs;
  } catch {
    return 0;
  }
};

/**
 * Sleeps up to `ms`, returning early when poked. `since`: the wake time the caller last acted on
 * (the loop passes the one it read before its tick), so a poke during the tick is not lost.
 */
export async function nap(ms, step = 3000, since = wakeAt()) {
  if (wakeAt() > since) return 'poked';
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await new Promise((r) => setTimeout(r, Math.min(step, end - Date.now())));
    if (wakeAt() > since) return 'poked';
  }
  return 'slept';
}

/**
 * Holds a no-idle-sleep assertion for as long as this process lives. Call it every tick: it starts
 * caffeinate again when the last one has exited. Returns { started, pid } (started: a new one now).
 */
let caff = null;
export function keepAwake({ spawnFn = spawn } = {}) {
  if (process.platform !== 'darwin') return { started: false, pid: null };
  if (caff && caff.exitCode === null && caff.signalCode === null && alive(caff.pid)) return { started: false, pid: caff.pid };
  caff = spawnFn('caffeinate', ['-i', '-s', '-w', String(process.pid)], { stdio: 'ignore' });
  caff.on?.('error', () => {});
  caff.unref?.(); // caffeinate -w ends with this process; it must not keep it alive
  return { started: true, pid: caff.pid };
}
export function releaseAwake() {
  try {
    caff?.kill();
  } catch {
    // gone
  }
  caff = null;
}
