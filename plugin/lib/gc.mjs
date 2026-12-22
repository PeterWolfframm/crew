#!/usr/bin/env node
// Lists worktrees under .claude/worktrees/ and what each one is holding, so disk can be reclaimed
// without guessing. Default is a dry run: it only reports. `--apply` removes worktrees this script
// finds merged, clean and idle (git worktree remove + delete the branch); `--build-only` only clears
// their build output (`crew.buildDirs` in project.json, default dist/ and target/), leaving the
// worktree itself. It never touches the main checkout, a lane, a dirty worktree, one with a live
// session, one somebody locked (a lock left by a dead Claude session does not count), or the one branch a land is merging right now (a fresh <common>/land.lock naming it — a
// stale lock holds nothing back); any doubt about merged state is reported as "unknown", never
// guessed away. "Merged" means in a lane or in main. crew runs `--apply` for every repo when a run
// starts, and again when disk runs low.
//
// Usage: crew gc [repo]             dry run: table of every worktree
//        crew gc [repo] --json      same, as JSON
//        crew gc [repo] --apply     remove eligible worktrees and their branches
//        crew gc [repo] --build-only  clear build output of eligible worktrees only

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readState, repo } from './lanes/core.mjs';
import { project } from './lanes/project.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const tryGit = (cwd, ...args) => {
  try {
    return git(cwd, ...args);
  } catch {
    return null;
  }
};

/** Every worktree git knows about, main included, in `git worktree list` order. */
export function listWorktrees(root) {
  const out = [];
  let cur = null;
  for (const line of git(root, 'worktree', 'list', '--porcelain').split('\n')) {
    if (line.startsWith('worktree ')) out.push((cur = { path: line.slice(9), branch: null, prunable: false, lock: null }));
    else if (line.startsWith('branch ')) cur.branch = line.slice(7).replace('refs/heads/', '');
    else if (line === 'detached') cur.branch = null;
    else if (line === 'locked' || line.startsWith('locked ')) cur.lock = line.slice(7) || 'locked';
    else if (line === 'prunable' || line.startsWith('prunable ')) cur.prunable = true;
  }
  return out;
}

/**
 * Who holds a worktree's git lock: null (nobody) · 'dead' (a Claude session whose process is gone: it
 * never unlocked, and git then refuses to remove the folder) · 'held' (a live session, or your own lock).
 */
export function lockHolder(reason, alive = pidAlive) {
  if (!reason) return null;
  const pid = Number(reason.match(/^claude (?:session|agent)\b.*\(pid (\d+)\b/)?.[1]);
  return pid && !alive(pid) ? 'dead' : 'held';
}
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** 'yes' | 'no' | 'unknown' — whether `branch` is fully merged into one of `into` (main, or a lane). */
export function mergedStatus(cwd, branch, into = ['main']) {
  const targets = [into].flat();
  if (!branch || targets.includes(branch)) return 'unknown';
  const sha = tryGit(cwd, 'rev-parse', '--verify', `refs/heads/${branch}`);
  if (!sha) return 'unknown';
  let doubt = false;
  for (const t of targets) {
    if (!tryGit(cwd, 'rev-parse', '--verify', '--quiet', `refs/heads/${t}`)) continue;
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', sha, t], { cwd, stdio: 'ignore' });
      return 'yes';
    } catch (err) {
      if (err.status !== 1) doubt = true;
    }
  }
  return doubt ? 'unknown' : 'no';
}

/** Number of uncommitted entries (tracked + untracked), or null if the path isn't readable. */
export function dirtyCount(cwd) {
  const out = tryGit(cwd, 'status', '--porcelain', '-z', '--untracked-files=all');
  if (out === null) return null;
  return out.split('\0').filter((e) => e.length > 3).length;
}

/** Du'd size of `dir` in GB (0 if absent), or null if it can't be measured. Symlinks are not followed. */
export function sizeGB(dir) {
  if (!existsSync(dir)) return 0;
  try {
    const kb = Number(execFileSync('du', ['-sk', dir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\t')[0]);
    return Math.round((kb / (1024 * 1024)) * 10) / 10;
  } catch {
    return null;
  }
}

/** Session states that are over: such a row does not hold a worktree. */
const DONE_STATES = new Set(['done', 'idle', 'stopped', 'completed', 'failed', 'error']);

/**
 * Whether a Claude Code session is running with its cwd inside `path`. 'unknown' if `claude agents`
 * can't be asked — doubt, which keeps the worktree out. The state field has been called both
 * `state` and `status`, so read either.
 */
export function liveSession(path, agents) {
  if (agents === null) return 'unknown';
  const abs = resolve(path);
  return agents.some((a) => a.cwd && resolve(a.cwd) === abs && !DONE_STATES.has(a.state ?? a.status));
}

function listAgents() {
  const opts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 << 20 };
  // A broken `claude` earlier in PATH (a self-symlink: ELOOP) stops execFile dead, while a shell
  // walks on to the next entry. Without the fallback every worktree reads "session: unknown" and
  // the GC reclaims nothing, so try the shell before giving up (null means "cannot ask").
  for (const argv of [['claude', ['agents', '--json']], ['sh', ['-c', 'claude agents --json']]]) {
    try {
      return JSON.parse(execFileSync(argv[0], argv[1], opts));
    } catch {
      // not installed, shadowed, or not JSON: try the next way of asking
    }
  }
  return null;
}

/** The same staleness rule as `lock()` in lanes/core.mjs: a land lock older than this is dead. */
export const LOCK_STALE_MIN = 10;

/**
 * The live land lock, from the raw facts: { owner, branch } while a land really is in progress, or
 * null. A lock past LOCK_STALE_MIN is stale — core.mjs breaks it on the next land — so it must
 * never be able to disable the GC. `branch` is the branch named at the start of the owner string
 * ("<branch> → <lane> <ISO> pid <n>"), or null when there is no owner file to read.
 */
export function landLock({ owner, ageMin }) {
  if (!owner || !(ageMin < LOCK_STALE_MIN)) return null;
  const first = owner.trim().split(/\s+/)[0];
  return { owner, branch: first && first !== 'unknown' ? first : null };
}

/** Whether a live land lock makes `branch` ineligible: it names that branch, or names nobody. */
export const lockedBy = (lock, branch) => Boolean(lock) && (lock.branch === null || lock.branch === branch);

/** The land lock in `common` as { owner, ageMin }, or null (no lock directory). */
function readLandLock(common) {
  const lockDir = join(common, 'land.lock');
  let ageMin;
  try {
    ageMin = (Date.now() - statSync(lockDir).mtimeMs) / 60000;
  } catch {
    return null; // no lock, or it went away while we looked
  }
  let owner = 'unknown';
  try {
    owner = readFileSync(join(lockDir, 'owner'), 'utf8').trim() || 'unknown';
  } catch {
    // held, but the owner file isn't there (yet): unknown owner blocks everything while it is fresh
  }
  return { owner, ageMin };
}

/**
 * Pure selection logic: given one worktree's facts, is it safe to reclaim? Never guesses: any
 * 'unknown' field keeps it out. Kept separate from disk/git access so it can be unit tested on
 * fake inputs.
 */
export function classify(entry) {
  const { path, branch, main, merged, dirty, session, locked, prunable, lane } = entry;
  if (resolve(path) === resolve(main)) return { eligible: false, reason: 'main checkout' };
  if (prunable) return { eligible: false, reason: 'prunable (already gone)' };
  if (!branch) return { eligible: false, reason: 'detached' };
  if (lane) return { eligible: false, reason: 'a lane' };
  if (locked) return { eligible: false, reason: 'land in progress' };
  if (entry.holder === 'held') return { eligible: false, reason: 'locked' };
  if (session === 'unknown') return { eligible: false, reason: 'session: unknown' };
  if (session === true) return { eligible: false, reason: 'live session' };
  if (dirty === null) return { eligible: false, reason: 'unreadable' };
  if (dirty > 0) return { eligible: false, reason: `dirty (${dirty})` };
  if (merged !== 'yes') return { eligible: false, reason: `merged: ${merged}` };
  return { eligible: true, reason: 'merged, clean, idle' };
}

export function report(root, { measure = true } = {}) {
  // The main checkout, not whatever checkout this was run from: run from a worktree, `resolve(root)`
  // would call that worktree the main one and treat the real main checkout as a candidate.
  const { main: mainPath, common } = repo(root);
  const main = resolve(mainPath);
  const lock = landLock(readLandLock(common) || {});
  const agents = listAgents();
  const lanes = readState(root).lanes;
  const entries = listWorktrees(root)
    .filter((w) => existsSync(w.path))
    .map((w) => {
      const dirty = dirtyCount(w.path);
      const session = liveSession(w.path, agents);
      const locked = resolve(w.path) !== main && lockedBy(lock, w.branch);
      const entry = {
        path: w.path,
        branch: w.branch,
        main,
        merged: resolve(w.path) === main ? 'unknown' : w.prunable ? 'unknown' : mergedStatus(w.path, w.branch, [...lanes, 'main']),
        lane: lanes.includes(w.branch) || w.branch === 'main',
        dirty,
        session,
        locked,
        prunable: w.prunable,
        holder: lockHolder(w.lock),
        snapshot: ['gate', 'land'].some((n) => resolve(w.path) === resolve(join(main, '.claude', 'worktrees', n))),
      };
      const c = classify(entry);
      // only eligible worktrees are measured: du over every cargo target/ would take minutes
      return { ...entry, ...c, sizeGB: c.eligible && measure ? sizeGB(w.path) : null };
    });
  const reclaimableGB = Math.round(entries.filter((e) => e.eligible).reduce((s, e) => s + (e.sizeGB || 0), 0) * 10) / 10;
  return { main, landLock: lock?.owner || null, entries, reclaimableGB };
}

function printTable(rep) {
  const rows = rep.entries.map((e) => ({
    worktree: e.path.replace(rep.main, '.'),
    branch: e.branch || '(detached)',
    merged: e.merged,
    dirty: e.dirty === null ? '?' : e.dirty,
    session: e.session === 'unknown' ? '?' : e.session ? 'yes' : 'no',
    GB: e.sizeGB ?? '',
    eligible: e.eligible ? 'yes' : 'no',
    reason: e.reason,
  }));
  console.table(rows);
  console.log(`reclaimable: ${rep.reclaimableGB} GB across ${rep.entries.filter((e) => e.eligible).length} worktree(s)`);
  if (rep.landLock) console.log(`land lock held by: ${rep.landLock}`);
}

/**
 * Removes (or, with buildOnly, empties the build dirs of) every eligible worktree of `rep`.
 * Returns { removed: [{ path, branch }], freedGB, errors: [{ path, why }] }. Never throws.
 */
export function apply(rep, { buildOnly = false, log = () => {} } = {}) {
  const out = { removed: [], freedGB: 0, errors: [] };
  const dirs = project(rep.main).crew?.buildDirs || ['dist', 'target'];
  for (const e of rep.entries.filter((x) => x.eligible)) {
    try {
      if (buildOnly) {
        for (const d of dirs) rmSync(join(e.path, d), { recursive: true, force: true });
        log(`cleared ${dirs.join(', ')}: ${e.path}`);
      } else {
        if (e.holder === 'dead') tryGit(rep.main, 'worktree', 'unlock', e.path); // its session is gone
        // git refuses to remove a worktree that has submodules checked out: deinit them first
        const hasSubmodule = existsSync(join(e.path, '.gitmodules'));
        if (hasSubmodule) tryGit(e.path, 'submodule', 'deinit', '-f', '--all');
        git(rep.main, 'worktree', 'remove', ...(hasSubmodule ? ['--force'] : []), e.path);
        tryGit(rep.main, 'branch', '-D', e.branch);
        log(`removed worktree + branch: ${e.path} (${e.branch})`);
      }
      out.removed.push({ path: e.path, branch: e.branch });
      out.freedGB += e.sizeGB || 0;
    } catch (err) {
      out.errors.push({ path: e.path, why: String(err.message || err).split('\n')[0] });
    }
  }
  out.freedGB = Math.round(out.freedGB * 10) / 10;
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const target = args.find((a) => !a.startsWith('--')) || process.cwd();
  const rep = report(target);
  if (args.includes('--apply') || args.includes('--build-only')) {
    const r = apply(rep, { buildOnly: args.includes('--build-only'), log: console.log });
    console.log(`freed ~${r.freedGB} GB, ${r.removed.length} worktree(s)${r.errors.length ? `, ${r.errors.length} error(s)` : ''}`);
    for (const e of r.errors) console.log(`  ${e.path}: ${e.why}`);
  } else if (args.includes('--json')) console.log(JSON.stringify(rep, null, 2));
  else printTable(rep);
}
