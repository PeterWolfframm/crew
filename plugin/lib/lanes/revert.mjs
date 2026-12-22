// Revert a land that broke the lane: the runner's answer to a confirmed code red whose first bad
// land it bisected (crew.onRed "revert", the default). No LLM: `git revert -m 1` of the land's merge
// commit on the current lane head, made where land.mjs makes a land, under the same land lock:
//   - the lane checked out in a worktree: there, refused when that checkout is dirty (`lane-dirty`)
//   - checked out nowhere: in the scratch worktree .claude/worktrees/land, and the lane ref moves by
//     compare-and-swap, so a revert never rewinds a land that came in meanwhile
// Results: reverted | nothing (the revert would change nothing) | not-merge | conflict | lane-dirty |
// busy | error. Anything but `reverted` leaves the lane as it was (the fix unit takes over).

import { join } from 'node:path';
import { git, isAncestor, lock, lockOwner, repo, rev, runGit, snapshot, tryGit, worktreeOf } from './core.mjs';

/** A failing test's short name: its last part (`tests/x.py::test_a` → `test_a`). */
export const shortTest = (name) => String(name).split(/::| › | > /).pop().trim();

/** `crew revert: <branch> broke <stage> (<tests>)`, at most ~150 characters. */
export function revertSubject(branch, stage, failures = []) {
  const names = [...new Set(failures.map(shortTest))];
  let tests = names.slice(0, 3).join(', ');
  if (names.length > 3) tests += ` +${names.length - 3} more`;
  const s = `crew revert: ${branch} broke ${stage}${tests ? ` (${tests})` : ''}`;
  return s.length > 150 ? `${s.slice(0, 147)}...` : s;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {object} o
 * @param {string} o.cwd      any checkout of the repo
 * @param {string} o.lane
 * @param {string} o.merge    the land (a merge commit on the lane) to revert
 * @param {string} o.branch   the branch it brought in (for the message)
 * @param {string} o.stage    the gate stage it broke
 * @param {string[]} [o.failures]  the new failing tests
 * @param {number} [o.waitMs]  how long to wait for a land holding the lock (default 3 min)
 * @param {boolean} [o.push]  push the lane to origin afterwards (best effort)
 */
export async function revertLand({ cwd, lane, merge, branch, stage, failures = [], waitMs = 180_000, push = true, log = () => {} }) {
  const out = (result, extra = {}) => ({ result, lane, merge, ...extra });
  const head0 = rev(cwd, `refs/heads/${lane}`);
  if (!head0) return out('error', { why: `no lane ${lane}` });
  const parents = (runGit(cwd, 'rev-list', '--parents', '-n', '1', merge).out || '').split(' ').slice(1).filter(Boolean);
  if (parents.length < 2) return out('not-merge', { why: `${merge.slice(0, 9)} is not a merge commit` });
  if (!isAncestor(cwd, merge, head0)) return out('error', { why: `${merge.slice(0, 9)} is not in ${lane}` });

  const { common, main } = repo(cwd);
  const lockDir = join(common, 'land.lock');
  let release = null;
  for (const until = Date.now() + waitMs; ; ) {
    release = lock(lockDir, `revert ${branch} in ${lane}`, 10);
    if (release || Date.now() >= until) break;
    await sleep(Math.min(10_000, Math.max(0, until - Date.now())));
  }
  if (!release) return out('busy', { why: `a land holds the lock: ${lockOwner(lockDir)}` });
  const subject = revertSubject(branch, stage, failures);
  const body = [
    `Reverts the land ${merge} (${branch}): the crew runner bisected a code red in ${stage} to it.`,
    failures.length ? `Failing: ${failures.slice(0, 10).join(', ')}${failures.length > 10 ? ` and ${failures.length - 10} more` : ''}` : null,
    `To bring the work back: git revert <this commit>, fix, land again.`,
  ]
    .filter(Boolean)
    .join('\n');
  // revert + commit in `wt`; on a conflict the revert is aborted and nothing changes
  const apply = (wt) => {
    const r = runGit(wt, 'revert', '-m', '1', '--no-commit', merge);
    if (!r.ok) {
      const files = (runGit(wt, 'diff', '--name-only', '--diff-filter=U').out || '').split('\n').filter(Boolean);
      runGit(wt, 'revert', '--abort');
      return { result: 'conflict', files, why: files.length ? `the revert conflicts in ${files.slice(0, 5).join(', ')}` : r.out.split('\n').slice(-2).join(' ') };
    }
    if (!runGit(wt, 'diff', '--cached', '--quiet').ok) {
      const c = runGit(wt, 'commit', '--quiet', '--no-verify', '-m', subject, '-m', body);
      if (!c.ok) {
        runGit(wt, 'revert', '--abort');
        return { result: 'error', why: `commit failed: ${c.out.split('\n').slice(-2).join(' ')}` };
      }
      return { result: 'reverted', sha: rev(wt, 'HEAD') };
    }
    runGit(wt, 'revert', '--abort');
    return { result: 'nothing', why: `reverting ${merge.slice(0, 9)} changes nothing on the lane head` };
  };
  try {
    let done;
    const laneWt = worktreeOf(cwd, lane);
    if (laneWt) {
      // tracked changes only, as a land: untracked files never block a revert
      const dirty = (tryGit(laneWt, 'status', '--porcelain', '--untracked-files=no') || '').split('\n').filter(Boolean).map((l) => l.slice(3));
      if (dirty.length) return out('lane-dirty', { files: dirty, where: laneWt, why: `uncommitted files in ${laneWt} (${lane})` });
      log(`revert: ${merge.slice(0, 9)} in ${laneWt}`);
      done = apply(laneWt);
    } else {
      for (let attempt = 0; ; attempt++) {
        const old = rev(cwd, `refs/heads/${lane}`);
        const scratch = snapshot(cwd, old, 'land', { scratch: true }).path;
        log(`revert: ${merge.slice(0, 9)} in the scratch worktree`);
        done = apply(scratch);
        if (done.result !== 'reverted') break;
        if (runGit(cwd, 'update-ref', '-m', `crew revert: ${branch}`, `refs/heads/${lane}`, done.sha, old).ok) break;
        if (attempt >= 1) return out('error', { why: `${lane} kept moving during the revert` });
      }
    }
    if (done.result !== 'reverted') return out(done.result, done);
    let pushed = null;
    if (push && runGit(main, 'remote', 'get-url', 'origin').ok) {
      const p = runGit(main, 'push', '--quiet', 'origin', `refs/heads/${lane}:refs/heads/${lane}`);
      pushed = p.ok ? true : p.out.split('\n').slice(-2).join(' ');
    }
    return out('reverted', { sha: done.sha, subject: git(cwd, 'log', '-1', '--format=%s', done.sha), pushed });
  } finally {
    release();
  }
}
