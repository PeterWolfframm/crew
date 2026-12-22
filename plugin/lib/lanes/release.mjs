// Release: the only way into main. Fast-forwards main to a lane commit that passed the gate
// (checks.gate from .claude/project.json: every blocking stage green), then pushes it when origin
// exists; CI on push to main. Never merges into main, never forces.
//   1. mode hold refuses; one release at a time (<common>/release.lock)
//   2. the candidate: the given sha, or the lane's current head; with `uptoGreen`, the newest land on
//      the lane whose gate record qualifies (a head the runner hasn't finished releases the lands
//      before it instead of nothing)
//   3. main must be an ancestor of it; when origin/main has commits the lane lacks (a hotfix), they
//      land in the lane first, and the release waits for the next gate
//   4. a green gate record of exactly that commit is reused; otherwise the gate runs now
//      (an auto release only takes a commit the gate has already passed — it never gates itself)
//   5. git push origin <sha>:refs/heads/main, then the local main ref
// Results: released | nothing | hold | not-green | not-ff | waiting-main | gate-failed | busy |
// push-rejected | dry-run | error

import { join } from 'node:path';
import { firstParentSince, isAncestor, lock, lockOwner, readJson, readState, repo, rev, runGit, worktreeOf, writeJson } from './core.mjs';
import { gateRecord, qualifies, runGate } from './gate.mjs';
import { notify as notifyEvent } from '../notify.mjs';
import { land } from './land.mjs';

function appendRelease(cwd, entry) {
  const { gate } = repo(cwd);
  const file = join(gate, 'releases.json');
  const list = readJson(file, []) || [];
  list.push(entry);
  writeJson(file, list.slice(-200));
}

/**
 * @param {object} o
 * @param {string} o.cwd
 * @param {string} [o.sha]      the commit to release (default: the lane's current head)
 * @param {string} [o.lane]     default: the active land lane
 * @param {boolean} [o.auto]    started by crew or the runner: never runs a gate of its own
 * @param {boolean} [o.uptoGreen]  release the newest qualifying land, not only the head
 * @param {boolean} [o.dryRun]  say what would happen, change nothing
 * @param {boolean} [o.push]    push to origin (false in tests)
 * @param {(msg: string) => void} [o.log]
 */
export async function release({ cwd, sha = null, lane = null, auto = false, uptoGreen = false, dryRun = false, push = true, log = () => {} }) {
  const state = readState(cwd);
  lane ||= state.land;
  const { common } = repo(cwd);
  const out = (result, extra = {}) => ({ result, lane, mode: state.release.mode, ...extra });
  if (state.release.mode === 'hold') return out('hold', { why: 'release mode is hold (lanes release-mode manual|auto)' });

  let candidate = sha ? rev(cwd, sha) : rev(cwd, `refs/heads/${lane}`);
  if (uptoGreen && !sha && candidate && !qualifies(gateRecord(cwd, candidate))) {
    const lands = firstParentSince(cwd, `refs/heads/${lane}`, rev(cwd, 'refs/heads/main') ? 'refs/heads/main' : null);
    const good = [...lands].reverse().find((c) => qualifies(gateRecord(cwd, c)));
    if (good) candidate = good;
  }
  if (!candidate) return out('not-green', { why: sha ? `no commit ${sha}` : `${lane} has no commits yet` });
  const hasOrigin = push && runGit(cwd, 'remote', 'get-url', 'origin').ok;
  if (hasOrigin) runGit(cwd, 'fetch', '--quiet', 'origin', 'main');
  const mainRef = hasOrigin && rev(cwd, 'refs/remotes/origin/main') ? 'origin/main' : 'main';
  const mainTip = rev(cwd, mainRef);
  if (mainTip === candidate || isAncestor(cwd, candidate, mainTip)) return out('nothing', { sha: candidate, why: 'main already has it' });
  if (!isAncestor(cwd, mainTip, candidate)) {
    const behind = !isAncestor(cwd, mainTip, `refs/heads/${lane}`);
    if (behind && !dryRun) {
      const l = land({ cwd, branch: mainRef, into: lane, push });
      return out('waiting-main', { sha: candidate, why: `main has commits ${lane} lacked: ${l.result === 'landed' ? `landed them in ${lane} (${l.sha.slice(0, 9)}); the next gate tests that` : `landing main in ${lane}: ${l.result} ${l.why || ''}`}` });
    }
    return out('not-ff', { sha: candidate, why: `main ${mainTip.slice(0, 9)} is not an ancestor of ${candidate.slice(0, 9)}` });
  }

  const rec = gateRecord(cwd, candidate);
  const hasFullGreen = qualifies(rec);
  if (dryRun) {
    return out('dry-run', {
      sha: candidate,
      why: `would fast-forward main ${mainTip.slice(0, 9)} → ${candidate.slice(0, 9)}; gate: ${hasFullGreen ? 'green record, reused' : auto ? 'no green record: an auto release stops here' : 'no green record: runs the gate first'}`,
    });
  }

  const releaseLock = lock(join(common, 'release.lock'), `${lane} ${candidate.slice(0, 9)}`, 240);
  if (!releaseLock) return out('busy', { why: `another release in progress: ${lockOwner(join(common, 'release.lock'))}` });
  try {
    let gate = hasFullGreen ? rec : null;
    if (!gate) {
      if (auto) return out('not-green', { sha: candidate, why: 'no green gate run of this commit' });
      log(`release: no green record of ${candidate.slice(0, 9)}; running the gate`);
      gate = await runGate({ cwd, sha: candidate, lane, log });
      if (gate.busy) return out('busy', { why: `gate busy: ${gate.busy}` });
      if (!qualifies(gate)) return out('gate-failed', { sha: candidate, gate });
    }

    if (hasOrigin) {
      const p = runGit(cwd, 'push', '--quiet', 'origin', `${candidate}:refs/heads/main`);
      if (!p.ok) return out('push-rejected', { sha: candidate, why: p.out.split('\n').slice(-3).join(' ') });
    }
    const local = rev(cwd, 'refs/heads/main');
    const mainWt = worktreeOf(cwd, 'main');
    let localMain = 'moved';
    if (mainWt) {
      // main is checked out (the user's checkout): fast-forward it like a pull; uncommitted files in the
      // way make git refuse, and then only origin's main moved
      const ff = runGit(mainWt, 'merge', '--ff-only', '--quiet', candidate);
      if (!ff.ok) localMain = `not moved (${ff.out.split('\n').slice(0, 2).join(' ')}); run git merge --ff-only ${candidate.slice(0, 9)} in ${mainWt}`;
    } else if (!local || isAncestor(cwd, local, candidate)) runGit(cwd, 'update-ref', '-m', `release ${lane}`, 'refs/heads/main', candidate, ...(local ? [local] : []));
    const entry = { sha: candidate, lane, from: mainTip, at: new Date().toISOString(), auto, pushed: hasOrigin, localMain };
    appendRelease(cwd, entry);
    const subjects = (runGit(cwd, 'log', '--format=%s', `${mainTip}..${candidate}`).out || '').split('\n').filter(Boolean);
    notifyEvent('released', { sha: candidate, lane, auto, commits: subjects.length, subjects, localMain: localMain === 'moved' ? undefined : localMain }, { cwd });
    return out('released', { sha: candidate, from: mainTip, reusedGate: hasFullGreen, localMain });
  } finally {
    releaseLock();
  }
}

export const readReleases = (cwd) => readJson(join(repo(cwd).gate, 'releases.json'), []) || [];
