#!/usr/bin/env node
// SessionStart hook: remember the working tree as this Claude Code session found it, so the Stop
// hook (verify-on-stop.mjs) verifies only sessions that changed something, and only from here.
// It names the land lane and its last green commit, and when the runner last saw the lane red it
// says so once, so nobody chases a failure that is already known and blamed. State lives under
// <common>/hooks/ (inside .git, untracked by design), so nothing here needs gitignoring.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fingerprint, git, readState, repo, rev, writeJson } from '../lib/lanes/core.mjs';
import { real } from './main-guard.mjs';
import { project } from '../lib/lanes/project.mjs';
import { readStatus } from '../lib/lanes/gate.mjs';

let input = {};
try {
  input = JSON.parse(readFileSync(0, 'utf8') || '{}');
} catch {
  // no or malformed hook input: still record a baseline
}
const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
const { common } = repo(cwd);
const file = join(common, 'hooks', 'sessions', `${(input.session_id || 'unknown').replace(/[^\w-]/g, '_')}.json`);

// A resumed, cleared or compacted session keeps the baseline it started with
if (!existsSync(file)) {
  writeJson(file, { head: rev(cwd, 'HEAD'), fingerprint: fingerprint(cwd), at: new Date().toISOString() });
}

const notes = [];
try {
  const top = real(git(cwd, 'rev-parse', '--show-toplevel'));
  if (top === real(repo(cwd).main) && project(cwd).crew?.mainGuard === true) notes.push('main checkout: edits to tracked files are blocked; use a worktree (EnterWorktree / claude -w <id>)');
} catch {
  // not a work tree
}
try {
  const lane = readState(cwd).land;
  const l = readStatus(repo(cwd).gate).lanes[lane];
  if (l?.lastRed) {
    notes.push(`crew: ${lane} red since ${l.lastRed.sha.slice(0, 9)} (${l.lastRed.stage})${l.firstBad ? ` — first bad land ${l.firstBad.land} ${l.firstBad.sha.slice(0, 9)}` : ''}; known and blamed: don't chase it unless that is the task. Last green: ${l.lastGreen ? l.lastGreen.sha.slice(0, 9) : 'none'}. Details: lanes status`);
  }
} catch {
  // no lanes yet
}
if (notes.length) {
  const note = notes.join('\n');
  process.stdout.write(JSON.stringify({ systemMessage: note, hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: note } }));
}
