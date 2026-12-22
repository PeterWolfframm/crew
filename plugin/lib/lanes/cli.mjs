#!/usr/bin/env node
// `lanes`: the CLI over the lane pipeline that crew drives (core.mjs, land.mjs, gate.mjs and
// release.mjs do the real work; this file is argument parsing and reporting).
//
// Usage:
//   lanes status [--json] [--quiet-min <n>]
//   lanes new <lane> [--from <rev>] [--no-carry]
//   lanes land-into <lane> [--no-carry]
//   lanes carry <from-lane> [<lane>]
//   lanes pin <branch> <lane>|off
//   lanes prune [--dry-run]          stale pins + lanes main already contains
//   lanes retire <lane>               stop gating and showing a dead escape lane
//   lanes release-mode manual|auto|hold
//   lanes auto-release <HH:MM|ISO|off>  release green gates by themselves until then
//   lanes land [<branch>] [--into <lane>] [--no-verify] [--no-guard] [--no-test] [--no-push]
//   lanes gate run [--sha <sha>] [--lane <lane>] [--only <stage>] [--detach] [--dry-run]
//   lanes gate confirm [--lane <lane>]   is the lane's red the environment's? (env|code|unknown)
//   lanes gate status
//   lanes release [<sha>] [--lane <lane>] [--upto-green] [--auto] [--dry-run] [--no-push]

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  RELEASE_MODES,
  liveLanes,
  parseUntil,
  carryLocked,
  dirtyFiles,
  laneGaps,
  git,
  isAncestor,
  lockHeld,
  lockOwner,
  readState,
  repo,
  rev,
  runGit,
  switchLane,
  tryGit,
  updateState,
  worktrees,
} from './core.mjs';
import { land, verifyAfterMerge } from './land.mjs';
import { confirmRed, readStatus, runGate } from './gate.mjs';
import { stageSuffix } from './stage-report.mjs';
import { readRunner } from '../runner-status.mjs';
import { release } from './release.mjs';
import { project } from './project.mjs';
import { cachedNote } from './stage-cache.mjs';

const ROOT = process.cwd();

const flag = (args, name) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
};
const option = (args, name, fallback = null) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};

/** A command line that only *names* a watched command: a poll loop, not the work itself. */
const isWatcher = (cmd) => /\b(pgrep|pkill|killall)\b|\b(until|while)\b[^;]*\bsleep\b/.test(cmd);
const STALE_MIN = 90;
const BUILD_RE = new RegExp(project(ROOT).buildProcess);

function etimeMin(etime) {
  const [clock, days] = etime.split('-').reverse();
  const p = clock.split(':').map(Number);
  const sec = p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
  return Math.round((sec + (Number(days) || 0) * 86400) / 60);
}

function processes() {
  const ps = execFileSync('ps', ['-axo', 'pid=,etime=,command='], { encoding: 'utf8' });
  const found = { builds: [], ignored: [] };
  for (const line of ps.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    const [, pid, etime, cmd] = m;
    if (!BUILD_RE.test(cmd)) continue;
    const entry = { pid: Number(pid), etime, cmd: cmd.slice(0, 160) };
    if (isWatcher(cmd)) found.ignored.push({ ...entry, why: 'watcher' });
    else if (etimeMin(etime) >= STALE_MIN) found.ignored.push({ ...entry, why: `stale (${etimeMin(etime)} min)` });
    else found.builds.push(entry);
  }
  return found;
}

/** Minutes since the newest uncommitted file in a checkout changed (null: clean). */
function dirtyAge(path) {
  const files = dirtyFiles(path);
  if (!files.length) return { dirty: 0, minutes: null };
  let newest = 0;
  for (const f of files) {
    try {
      newest = Math.max(newest, statSync(join(path, f)).mtimeMs);
    } catch {
      // deleted file: no mtime
    }
  }
  return { dirty: files.length, minutes: newest ? Math.round((Date.now() - newest) / 60000) : null };
}

function status(cwd, quietMin) {
  const state = readState(cwd);
  const lane = state.land;
  const { common, gate: gateDir } = repo(cwd);
  // a lock whose owner died (killed gate, reboot) is free: show only the live ones
  const held = (dir, staleMin) => (lockHeld(dir, staleMin) ? lockOwner(dir) : null);
  const landing = held(join(common, 'land.lock'), 10);
  const releasing = held(join(common, 'release.lock'), 240);
  const gating = held(join(gateDir, 'gate.lock'), 240);
  const snapshots = ['gate', 'land'].map((n) => resolve(repo(cwd).main, '.claude', 'worktrees', n));

  const trees = worktrees(cwd).map((w) => {
    const isLane = !w.branch || w.branch === 'main' || state.lanes.includes(w.branch);
    const isSnapshot = snapshots.includes(resolve(w.path));
    const ahead = !isLane && !isSnapshot ? Number(tryGit(w.path, 'rev-list', '--count', `${lane}..${w.branch}`) || 0) : 0;
    return { path: w.path, branch: w.branch || '(detached)', lane: isLane, snapshot: isSnapshot, ahead, ...dirtyAge(w.path) };
  });
  const procs = processes();
  const recent = trees.filter((t) => !t.snapshot && t.dirty && t.minutes !== null && t.minutes < quietMin);
  const reasons = [
    landing && `land in progress: ${landing}`,
    releasing && `release in progress: ${releasing}`,
    gating && `gate in progress: ${gating}`,
    procs.builds.length && `${procs.builds.length} build/test process(es) running`,
    recent.length && `files changed in the last ${quietMin} min: ${recent.map((t) => `${t.branch} (${t.minutes} min)`).join(', ')}`,
  ].filter(Boolean);

  const gateStatus = readStatus(gateDir);
  return {
    lane,
    laneHead: rev(cwd, lane),
    main: rev(cwd, 'main'),
    releaseMode: state.release.mode,
    autoReleaseUntil: state.autoReleaseUntil,
    lanes: liveLanes(state),
    landing,
    releasing,
    gating,
    gate: gateStatus.lanes[lane] || null,
    quiet: !reasons.length,
    reasons,
    worktrees: trees,
    processes: procs,
    pins: state.pins,
    stalePins: stalePins(cwd, state),
    behind: laneGaps(cwd, state, lane),
  };
}

/**
 * Pins nothing needs any more: the branch is gone, its lane is gone, or it is merged into its lane
 * and no worktree has it checked out. A pin outliving its run sends the next session on that
 * branch name to the old lane (2026-11-23: a fix landed in a week-old escape lane).
 */
function stalePins(cwd, state) {
  const checkedOut = new Set(worktrees(cwd).map((w) => w.branch).filter(Boolean));
  return Object.entries(state.pins || {})
    .map(([branch, lane]) => {
      if (!rev(cwd, `refs/heads/${branch}`)) return { branch, lane, why: 'branch gone' };
      if (!rev(cwd, `refs/heads/${lane}`)) return { branch, lane, why: 'lane gone' };
      if (!checkedOut.has(branch) && isAncestor(cwd, branch, lane)) return { branch, lane, why: `merged into ${lane}, no worktree` };
      return null;
    })
    .filter(Boolean);
}

/**
 * Tidy up after a run: drop stale pins, and delete lane branches that `main` already contains —
 * never the land lane, `main`, or a lane checked out somewhere. Branch deletes are `-d`, so git
 * itself refuses anything unmerged.
 */
function prune(cwd, { dryRun = false } = {}) {
  const state = readState(cwd);
  const pins = stalePins(cwd, state);
  const checkedOut = new Set(worktrees(cwd).map((w) => w.branch).filter(Boolean));
  const lanes = state.lanes
    .filter((l) => l !== state.land && l !== 'main' && !checkedOut.has(l))
    .filter((l) => !rev(cwd, `refs/heads/${l}`) || isAncestor(cwd, l, 'main'));
  if (!dryRun) {
    for (const l of lanes) if (rev(cwd, `refs/heads/${l}`)) runGit(cwd, 'branch', '-d', l);
    updateState(cwd, (s) => {
      const keep = { ...s.pins };
      for (const p of pins) delete keep[p.branch];
      return { ...s, pins: keep, lanes: s.lanes.filter((l) => !lanes.includes(l)) };
    });
  }
  return { result: dryRun ? 'dry-run' : 'pruned', lanes, pins };
}

function printStatus(s) {
  console.log(`lane ${s.lane} @ ${(s.laneHead || '-').slice(0, 9)}  ·  main @ ${(s.main || '-').slice(0, 9)}`);
  console.log(`release: ${s.releaseMode}${s.autoReleaseUntil ? `  ·  auto-release until ${new Date(s.autoReleaseUntil).toLocaleString()}` : ''}`);
  const g = s.gate || {};
  console.log(`last green: ${g.lastGreen ? `${g.lastGreen.sha.slice(0, 9)} (${g.lastGreen.at})` : 'none yet'}`);
  const extra = stageSuffix(g);
  if (extra) console.log(`stages: ${extra}`);
  if (g.lastRed) console.log(`RED since ${g.lastRed.sha.slice(0, 9)} (${g.lastRed.stage}${g.lastRed.cause ? `, ${g.lastRed.cause}` : ''})${g.firstBad ? ` · first bad land ${g.firstBad.land} ${g.firstBad.sha.slice(0, 9)}` : ''}`);
  if (g.running) console.log(`runner: testing ${g.running.sha.slice(0, 9)} · ${g.running.stage || ''} ${g.running.idx != null ? `${g.running.idx + 1}/${g.running.of}` : ''}${g.running.cached?.length ? ` (${cachedNote(g.running.cached)})` : ''}`);
  else if (g.inconclusive) console.log(`inconclusive: ${g.inconclusive.sha.slice(0, 9)} (${g.inconclusive.stage} timed out ${g.inconclusive.count || 1}×)`);
  if (g.lastRun?.cached?.length) console.log(`last run ${g.lastRun.sha.slice(0, 9)}: ${cachedNote(g.lastRun.cached)}`);
  const r = readRunner();
  if (r) console.log(`crew runner: ${r.alive ? `up (cap ${Math.round((r.cap || 0) * 100)}%)` : 'not running (crew runner install)'}`);
  for (const g of s.behind) {
    console.log(`WARN: ${s.lane} lacks ${g.commits.length} unreleased commit(s) of lane ${g.lane} (lanes carry ${g.lane} ${s.lane}):`);
    for (const c of g.commits.slice(0, 5)) console.log(`  ${c}`);
  }
  for (const p of s.stalePins) console.log(`WARN: stale pin ${p.branch} → ${p.lane} (${p.why}; lanes prune)`);
  console.log(s.quiet ? 'QUIET' : 'BUSY');
  for (const r of s.reasons) console.log(`  reason: ${r}`);
  for (const t of s.worktrees) {
    if (t.lane || t.snapshot || !(t.dirty || t.ahead)) continue;
    console.log(`  wt: ${t.branch} ahead ${t.ahead}${t.dirty ? ` dirty ${t.dirty}${t.minutes !== null ? ` (${t.minutes} min)` : ''}` : ''} (${t.path})`);
  }
}

function report(result) {
  console.log(JSON.stringify(result, null, 2));
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const args = [...rest];
  switch (cmd) {
    case undefined:
    case 'status': {
      const json = flag(args, 'json');
      const quietMin = Number(option(args, 'quiet-min', '10'));
      const s = status(ROOT, quietMin);
      json ? report(s) : printStatus(s);
      break;
    }
    case 'new':
    case 'land-into': {
      const noCarry = flag(args, 'no-carry');
      const from = option(args, 'from', null);
      const [laneName] = args;
      if (!laneName) throw new Error(cmd === 'new' ? 'usage: lanes new <lane> [--from <rev>] [--no-carry]' : 'usage: lanes land-into <existing lane> [--no-carry]');
      const r = switchLane(ROOT, { lane: laneName, from, create: cmd === 'new', activate: cmd === 'land-into', noCarry });
      if (!['created', 'switched'].includes(r.result)) {
        report(r);
        process.exitCode = 1;
        break;
      }
      const carried = r.carried.length ? ` (carried ${r.carried.length} unreleased commit(s) of ${r.from})` : '';
      console.log(cmd === 'new' ? `new lane ${laneName} from ${from || r.from}${carried}` : `land lane: ${laneName}${carried}`);
      break;
    }
    case 'carry': {
      const [fromLane, laneName = readState(ROOT).land] = args;
      if (!fromLane) throw new Error('usage: lanes carry <from-lane> [<lane>]');
      const r = carryLocked(ROOT, fromLane, laneName);
      report(r);
      if (!['carried', 'nothing'].includes(r.result)) process.exitCode = 1;
      break;
    }
    case 'pin': {
      const [branch, laneName] = args;
      if (!branch || !laneName) throw new Error('usage: lanes pin <branch> <lane>|off');
      updateState(ROOT, (s) => {
        const pins = { ...s.pins };
        if (laneName === 'off') delete pins[branch];
        else pins[branch] = laneName;
        return { ...s, pins };
      });
      console.log(laneName === 'off' ? `unpinned ${branch}` : `pinned ${branch} → ${laneName}`);
      break;
    }
    case 'release-mode': {
      const [mode] = args;
      if (!RELEASE_MODES.includes(mode)) throw new Error(`usage: lanes release-mode ${RELEASE_MODES.join('|')}`);
      updateState(ROOT, (s) => ({ ...s, release: { ...s.release, mode } }));
      console.log(`release mode: ${mode}`);
      break;
    }
    case 'auto-release': {
      const until = parseUntil(args[0]);
      updateState(ROOT, (s) => ({ ...s, autoReleaseUntil: until }));
      console.log(until ? `auto-release until ${new Date(until).toLocaleString()}` : 'auto-release off');
      break;
    }
    case 'retire': {
      const [laneName] = args;
      const state = readState(ROOT);
      if (!laneName) throw new Error('usage: lanes retire <lane>');
      if (!state.lanes.includes(laneName)) throw new Error(`retire ${laneName}: not a known lane`);
      if (laneName === state.land) throw new Error(`retire ${laneName}: it is the land lane`);
      updateState(ROOT, (s) => ({ ...s, retired: [...new Set([...(s.retired || []), laneName])] }));
      console.log(`${laneName} retired: the runner stops gating it`);
      break;
    }
    case 'land': {
      const noVerify = flag(args, 'no-verify');
      const noGuard = flag(args, 'no-guard');
      const noTest = flag(args, 'no-test');
      const noPush = flag(args, 'no-push');
      const into = option(args, 'into', null);
      const branch = args[0] || git(ROOT, 'symbolic-ref', '--quiet', '--short', 'HEAD');
      const r = land({ cwd: ROOT, branch, into, verify: noVerify ? null : verifyAfterMerge, guards: !noGuard, tests: !noTest, push: !noPush, log: (m) => console.log(m) });
      report(r);
      if (!['landed', 'nothing'].includes(r.result)) process.exitCode = 1;
      break;
    }
    case 'gate': {
      const [sub, ...gargs] = args;
      if (sub === 'status') {
        report(readStatus(repo(ROOT).gate));
        break;
      }
      if (sub === 'confirm') {
        const r = await confirmRed({ cwd: ROOT, lane: option(gargs, 'lane', null), log: (m) => console.log(m) });
        report(r);
        if (r.result === 'busy') process.exitCode = 1;
        break;
      }
      if (sub !== 'run') throw new Error('usage: lanes gate run|confirm|status');
      const sha = option(gargs, 'sha', null);
      const laneName = option(gargs, 'lane', null);
      const only = option(gargs, 'only', null);
      flag(gargs, 'full'); // every gate is the full stage list now; kept so old commands still parse
      const dryRun = flag(gargs, 'dry-run');
      const detach = flag(gargs, 'detach');
      if (dryRun) {
        const target = sha ? rev(ROOT, sha) : rev(ROOT, `refs/heads/${laneName || readState(ROOT).land}`);
        report({ dryRun: true, sha: target, only });
        break;
      }
      if (detach) {
        // A full gate outlives the Bash tool's 10-minute cap: run it on its own and read the result
        // from `gate status` on a later tick. Killing a foreground gate mid-run strands its lock.
        const { gate: gateDir } = repo(ROOT);
        mkdirSync(gateDir, { recursive: true });
        if (lockHeld(join(gateDir, 'gate.lock'), 240)) {
          report({ busy: lockOwner(join(gateDir, 'gate.lock')) });
          process.exitCode = 1;
          break;
        }
        const target = sha || rev(ROOT, `refs/heads/${laneName || readState(ROOT).land}`);
        const logFile = join(gateDir, 'last.log');
        const fd = openSync(logFile, 'w');
        const argv = [process.argv[1], 'gate', 'run', '--sha', target, ...(laneName ? ['--lane', laneName] : []), ...(only ? ['--only', only] : [])];
        const child = spawn(process.execPath, argv, { cwd: ROOT, detached: true, stdio: ['ignore', fd, fd] });
        child.unref();
        report({ result: 'started', sha: target, pid: child.pid, log: logFile });
        break;
      }
      const r = await runGate({ cwd: ROOT, sha, lane: laneName, only, log: (m) => console.log(m) });
      report(r);
      if (r.busy || r.ok === false) process.exitCode = 1;
      break;
    }
    case 'release': {
      const sha = args[0] && !args[0].startsWith('--') ? args.shift() : null;
      const laneName = option(args, 'lane', null);
      const auto = flag(args, 'auto');
      const uptoGreen = flag(args, 'upto-green');
      const dryRun = flag(args, 'dry-run');
      const noPush = flag(args, 'no-push');
      const r = await release({ cwd: ROOT, sha, lane: laneName, auto, uptoGreen, dryRun, push: !noPush, log: (m) => console.log(m) });
      report(r);
      if (!['released', 'nothing', 'dry-run'].includes(r.result)) process.exitCode = 1;
      break;
    }
    case 'prune': {
      const r = prune(ROOT, { dryRun: flag(args, 'dry-run') });
      report(r);
      break;
    }
    default:
      throw new Error(`unknown command ${cmd} (status | new | land-into | carry | pin | prune | retire | release-mode | auto-release | land | gate run|confirm|status | release)`);
  }
}

main().catch((err) => {
  console.error(`lanes: ${err.message}`);
  process.exit(2);
});
