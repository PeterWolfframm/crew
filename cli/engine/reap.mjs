// A unit whose turn is over but whose session still reads `busy`: a background shell task it left
// running (a dev server, a watcher) keeps claude reporting the session as working, so the tick would
// wait on it forever. These helpers find that case from the session's transcript and stop what the
// unit left running in its worktree, so the tick can settle (land) the unit and close the session.
import { execFileSync } from 'node:child_process';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Minutes a turn has to be over, with the session still `busy`, before its leftovers are stopped. */
export const TURN_OVER_MIN = 30;

/** The transcript claude keeps for a session started in `cwd`. */
export const transcriptPath = (cwd, sessionId, home = homedir()) => join(home, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), `${sessionId}.jsonl`);

function tail(path, bytes = 64 << 10) {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * When the session's last turn ended: the newest timestamped transcript entry, if it is the turn's
 * end (`turn_duration` or `stop_hook_summary`). Null while a turn is going or nothing is readable.
 * Pure on its text, so a test can feed it lines.
 */
export function turnEndedAt(text) {
  let last = null;
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue;
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      continue; // the first line of a tail is cut
    }
    if (!j.timestamp) continue;
    if (!last || j.timestamp >= last.timestamp) last = j;
  }
  if (!last || last.type !== 'system' || !['turn_duration', 'stop_hook_summary'].includes(last.subtype)) return null;
  const t = Date.parse(last.timestamp);
  return Number.isFinite(t) ? t : null;
}

/** Minutes since the agent's turn ended, or null (turn going, no transcript). */
export function turnOverMin(agent, { now = Date.now(), home = homedir() } = {}) {
  if (!agent?.cwd || !agent?.sessionId) return null;
  try {
    const t = turnEndedAt(tail(transcriptPath(agent.cwd, agent.sessionId, home)));
    return t == null ? null : (now - t) / 60_000;
  } catch {
    return null;
  }
}

/** Processes running in or from `dir`: their cwd is under it, or their command names it. */
export function processesIn(dir, { except = [] } = {}) {
  const under = (p) => p === dir || p.startsWith(`${dir}/`);
  const pids = new Set();
  try {
    const ps = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', maxBuffer: 16 << 20 });
    for (const line of ps.split('\n')) {
      const m = line.match(/^\s*(\d+)\s+(.*)$/);
      if (m && m[2].includes(`${dir}/`)) pids.add(Number(m[1]));
    }
  } catch {
    // no ps: cwd only
  }
  try {
    // -Fpn: p<pid> then n<cwd> lines; lsof exits 1 when some process can't be read
    let out = '';
    try {
      out = execFileSync('lsof', ['-a', '-d', 'cwd', '-Fpn'], { encoding: 'utf8', maxBuffer: 32 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (e) {
      out = String(e.stdout || '');
    }
    let pid = 0;
    for (const line of out.split('\n')) {
      if (line[0] === 'p') pid = Number(line.slice(1));
      else if (line[0] === 'n' && pid && under(line.slice(1))) pids.add(pid);
    }
  } catch {
    // no lsof: command lines only
  }
  for (const p of [process.pid, ...except]) pids.delete(Number(p));
  return [...pids].filter((p) => p > 1);
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** SIGTERM, then SIGKILL after `graceMs` for what is left. Returns the pids it signalled. */
export function stopProcesses(pids, { graceMs = 3000 } = {}) {
  const hit = pids.filter((p) => {
    try {
      process.kill(p, 'SIGTERM');
      return true;
    } catch {
      return false;
    }
  });
  if (hit.length) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, graceMs);
  for (const p of hit) {
    if (!alive(p)) continue;
    try {
      process.kill(p, 'SIGKILL');
    } catch {
      // gone in between
    }
  }
  return hit;
}

/** Stops what a unit left running in its worktree (never the agent itself). */
export const reapWorktree = (wt, agent) => stopProcesses(processesIn(wt, { except: agent?.pid ? [agent.pid] : [] }));
