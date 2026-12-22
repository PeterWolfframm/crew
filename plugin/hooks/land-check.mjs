// Land check, called by verify-on-stop.mjs once the build checks pass: on a worktree branch with
// work that is not in its lane yet (its pin, or the land lane: dev, or whatever `lanes land-into` /
// `pin` set), it lands the branch right here, with the build checks rerun on the merge, the
// project's land guards and its land tests (`checks.land`: the fast suites, on the merged tree;
// lib/lanes/land.mjs). The hook runs as the user's shell, not under the session's Bash permissions,
// so background crew units land themselves too. The crew runner tests the lane in the background;
// main only moves by a release.
//
//   - uncommitted work → the stop is blocked: commit it, then finish again
//   - the lane conflicts with the branch → blocked: merge the lane in, resolve, commit, finish again
//   - a land guard or a land test fails → blocked: the stage, the failing tests and the tail go back
//     to Claude to fix; a test that already fails at the lane head is the lane's, the land goes on
//   - landed → a one-line note; lane-dirty / build-failed / busy → a note, the next stop retries
//
// Lets the stop through at once when:
//   - .claude/ship.off exists (or SHIP_OFF=1): auto-land off for this checkout
//   - this is the main checkout, or HEAD is detached, a lane, or main
//   - the branch is already in the lane
//   - the last land of this exact HEAD failed (<common>/hooks/last-land.json): a note instead of a loop
//
// Claude stopping again unchanged right after failing land tests (`again`, the Stop hook's
// stop_hook_active) is its judgement that the failure is not its change: the branch lands without
// the land tests, with a note, and the runner's gate has the last word.

import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { dirtyFiles, git, isAncestor, laneFor, readJson, readState, repo, rev, syncSubmodules, writeJson } from '../lib/lanes/core.mjs';
import { land, verifyAfterMerge } from '../lib/lanes/land.mjs';

/**
 * @param {string} cwd
 * @param {{ again?: boolean }} [o]  again: Claude stopped again without changes after a block
 * @returns {{ block?: string, message?: string }} block: reason handed back to Claude; message: note for the user
 */
export function landCheck(cwd, { again = false } = {}) {
  syncSubmodules(cwd); // a lane merged in earlier moved a gitlink: not the agent's uncommitted work
  try {
    return landCheckInner(cwd, again);
  } finally {
    syncSubmodules(cwd);
  }
}

function landCheckInner(cwd, again) {
  if (process.env.SHIP_OFF === '1' || existsSync(join(cwd, '.claude', 'ship.off'))) return {};
  let branch;
  try {
    if (resolve(cwd, git(cwd, 'rev-parse', '--git-dir')) === resolve(cwd, git(cwd, 'rev-parse', '--git-common-dir'))) return {};
    branch = git(cwd, 'symbolic-ref', '--quiet', '--short', 'HEAD');
  } catch {
    return {}; // detached HEAD or no git
  }
  const state = readState(cwd);
  const lane = laneFor(state, branch); // a pinned branch keeps landing in its own lane
  if (!branch || branch === 'main' || state.lanes.includes(branch) || !rev(cwd, `refs/heads/${lane}`)) return {};

  const head = rev(cwd, 'HEAD');
  const dirty = dirtyFiles(cwd);
  if (!dirty.length && isAncestor(cwd, head, lane)) return {};

  const { common } = repo(cwd);
  const lastFile = join(common, 'hooks', 'last-land.json');
  const last = readJson(lastFile, null);
  const overrule = again && !dirty.length && last?.head === head && last.result === 'test-failed';
  if (again && !overrule) return {};
  if (!overrule && !dirty.length && last?.head === head && last.result !== 'landed') {
    return { message: `land: not landed (${last.result}${last.why ? `: ${last.why}` : ''}) — fix it and finish again.` };
  }
  if (dirty.length) {
    return {
      block: [
        `Build checks passed on worktree branch \`${branch}\`. It lands in \`${lane}\` when you stop with a clean tree (after the project's land tests, if it has any; the crew runner tests ${lane} in the background).`,
        `Commit your work now: \`git add -A\` and one commit in the repo's style (subject line, body only if it helps), then finish again.`,
        `Uncommitted: ${dirty.slice(0, 8).join(', ')}${dirty.length > 8 ? ` … (${dirty.length})` : ''}`,
      ].join('\n'),
    };
  }

  const r = land({ cwd, branch, into: lane, verify: verifyAfterMerge, tests: !overrule });
  const after = rev(cwd, 'HEAD');
  try {
    writeJson(lastFile, { branch, head: after, lane, result: r.result, why: r.why || null, sha: r.sha || null, ...(r.failures?.length ? { failures: r.failures.slice(0, 50) } : {}), at: new Date().toISOString() });
  } catch {
    // the record only stops loops
  }
  if (r.result === 'landed' || r.result === 'nothing') {
    const notes = [...(overrule ? [`land tests skipped: they failed on this HEAD (${last.why || 'see last-land.json'}) and Claude judged it not its change`] : []), ...(r.notes || [])];
    const how = r.tested?.length ? `land tests ✓ ${r.tested.join(', ')}` : 'untested';
    return { message: `land: ${branch} → ${lane} @ ${r.sha ? r.sha.slice(0, 9) : 'already in'} (${how}; the crew runner tests ${lane})${notes.length ? ` · ${notes.join(' · ')}` : ''}${r.pushed && r.pushed !== true ? ` · push failed: ${r.pushed}` : ''}` };
  }
  if (r.result === 'conflict' && r.where === branch) {
    return {
      block: [
        `Landing \`${branch}\` in \`${lane}\`: ${lane} conflicts with your branch in ${r.files.join(', ') || '(see git)'}. The merge was aborted.`,
        `You know this code: run \`git merge ${lane}\`, resolve the conflicts, commit the merge, and finish again (the build checks rerun, then it lands).`,
      ].join('\n'),
    };
  }
  if (r.result === 'build-failed') {
    return {
      block: [
        `Landing \`${branch}\` in \`${lane}\`: after merging ${lane} into your branch the build checks fail:`,
        '',
        r.detail || '',
        '',
        `Fix it if your change is involved (commit, then finish again). If it is ${lane}'s own breakage, say so to the user and stop.`,
      ].join('\n'),
    };
  }
  if (r.result === 'guard-failed') {
    return {
      block: [
        `Landing \`${branch}\` in \`${lane}\` refused: ${r.why}.`,
        '',
        r.detail || '',
        '',
        'Fix what it names, commit, and finish again.',
      ].join('\n'),
    };
  }
  if (r.result === 'test-failed') {
    const names = r.failures || [];
    return {
      block: [
        `Landing \`${branch}\` in \`${lane}\` refused: land test \`${r.stage}\` fails on your branch with ${lane} merged in.`,
        names.length ? `Failing tests (${names.length}): ${names.slice(0, 15).join(', ')}${names.length > 15 ? ', …' : ''}` : 'No test names recognised in the output; see the tail.',
        '',
        r.detail || '',
        '',
        `Fix it, commit, and finish again (the land tests rerun). If you are sure it isn't caused by your change, say so plainly to the user and stop again without changes: the branch then lands without the land tests and the crew runner's gate judges ${lane}.`,
      ].join('\n'),
    };
  }
  return { message: `land: ${branch} not landed (${r.result}${r.why ? `: ${r.why}` : ''})` };
}
