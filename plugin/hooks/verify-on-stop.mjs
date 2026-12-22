#!/usr/bin/env node
// Stop hook: when Claude finishes a turn that changed the working tree, run the build checks
// (`checks.quick` in .claude/project.json, with {base} = the commit the session started from) on
// what's there. A failure blocks the stop and hands the errors back to Claude to fix (tail only:
// token-cheap). Test suites are not part of this step. On a worktree branch, a pass goes on to the
// land check (land-check.mjs), which runs the project's fast land tests (`checks.land`) on the
// branch merged with its lane and lands it; a failing land test blocks the stop the same way. The
// full suites stay with the crew runner, which tests the lane in the background.
//
// Lets the stop through at once when:
//   - .claude/verify.off exists (or VERIFY_OFF=1), or tests are off for the project (crew runner pause)
//   - nothing changed since the session started (session-baseline.mjs) or since the last pass
//   - Claude stopped again without changing anything after a failure (it judged the failure
//     unrelated), or the same session already failed 3 times: a warning instead of a loop. After
//     failing land tests that judgement lands the branch without them (land-check.mjs `again`)
// Subagents fire SubagentStop, not Stop: verification runs once, when the main agent is done.
// State lives under <common>/hooks/ (inside .git, untracked by design).

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fingerprint, readJson, repo, writeJson } from '../lib/lanes/core.mjs';
import { verifyAfterMerge } from '../lib/lanes/land.mjs';
import { landCheck } from './land-check.mjs';
import { project } from '../lib/lanes/project.mjs';
import { testsPausedAt } from '../lib/runner-status.mjs';

const MAX_ATTEMPTS = 3;

const allow = (message) => {
  if (message) process.stdout.write(JSON.stringify({ systemMessage: message }));
  process.exit(0);
};

let input = {};
try {
  input = JSON.parse(readFileSync(0, 'utf8') || '{}');
} catch {
  // run with defaults
}
const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
if (process.env.VERIFY_OFF === '1' || existsSync(join(cwd, '.claude', 'verify.off'))) allow();

const { common, main } = repo(cwd);
// tests are off for this project (the board's Tests switch, crew runner pause [<repo>]): no checks, no land tests
if (testsPausedAt(main)) allow('verify skipped: tests are off for this project (crew runner resume)');
// `crew.verifyMainCheckout: false` (project.json): the user's own checkout is never verified at Stop.
if (project(cwd).crew?.verifyMainCheckout === false && realpathSync(cwd) === realpathSync(main)) allow();
const session = (input.session_id || 'unknown').replace(/[^\w-]/g, '_');
const baseline = readJson(join(common, 'hooks', 'sessions', `${session}.json`), null);
const stateFile = join(common, 'hooks', 'stop-state.json');
const state = readJson(stateFile, { lastPass: null, sessions: {} });
const mine = state.sessions[session] || { attempts: 0, lastFail: null };
const save = () => {
  state.sessions[session] = mine;
  writeJson(stateFile, state);
};

const fp = fingerprint(cwd);
if (baseline && fp === baseline.fingerprint) allow();
if (fp === state.lastPass) {
  // stopped again unchanged right after a block: after failing land tests, Claude's call lands it
  if (input.stop_hook_active) allow(landCheck(cwd, { again: true }).message);
  allow();
}
if (input.stop_hook_active && fp === mine.lastFail) {
  allow('verify: stopping with failures left — Claude made no further changes.');
}
if (mine.attempts >= MAX_ATTEMPTS) {
  allow(`verify: still failing after ${MAX_ATTEMPTS} attempts this session.`);
}

const v = verifyAfterMerge(cwd, baseline?.head || 'HEAD');

if (v.ok) {
  state.lastPass = fp;
  mine.attempts = 0;
  mine.lastFail = null;
  save();
  const ship = landCheck(cwd);
  if (ship.block) {
    process.stdout.write(JSON.stringify({ decision: 'block', reason: `verify ✓\n\n${ship.block}` }));
    process.exit(0);
  }
  if (ship.message) {
    // A land reruns the build checks on the merge itself; the tree it leaves behind is clean
    state.lastPass = fingerprint(cwd);
    save();
    allow(ship.message);
  }
  allow(`verify ✓ (${project(cwd).checks.quick.map((c) => c.name).join(' + ')})`);
}

mine.attempts += 1;
mine.lastFail = fp;
save();
process.stdout.write(
  JSON.stringify({
    decision: 'block',
    reason: [
      `Post-coding check: build checks failed (attempt ${mine.attempts}/${MAX_ATTEMPTS}). Failing output (tail):`,
      '',
      v.out,
      '',
      'Fix what your change broke, then finish again (the check reruns). If a failure is pre-existing or',
      'unrelated to your change, say so plainly to the user and stop without further edits.',
      'Once the build is clean, the coding step is done: do not run tests or the gate unless the user asked',
      'for them — the crew runner tests the lane in the background.',
    ].join('\n'),
  }),
);
process.exit(0);
