#!/usr/bin/env node
// WorktreeRemove hook, the pair of worktree-create.mjs: removes the worktree with plain
// `git worktree remove` (git refuses while it has uncommitted changes: then the removal fails and
// nothing is lost), and deletes its branch only when that branch is already merged into a lane or
// main.

import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isAncestor, readState, repo, worktrees } from '../lib/lanes/core.mjs';

let input = {};
try {
  input = JSON.parse(readFileSync(0, 'utf8') || '{}');
} catch {
  process.exit(1);
}
if (!input.worktree_path) process.exit(1);
const path = resolve(input.worktree_path);
const { main } = repo(input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd());
const wt = worktrees(main).find((w) => resolve(w.path) === path);
if (!wt) process.exit(0);
if (resolve(path) === resolve(main)) process.exit(1);
const r = spawnSync('git', ['worktree', 'remove', path], { cwd: main, encoding: 'utf8' });
if (r.status !== 0) {
  process.stderr.write(r.stderr || 'git worktree remove failed\n');
  process.exit(1);
}
const state = readState(main);
if (wt.branch && !state.lanes.includes(wt.branch) && wt.branch !== 'main' && [...state.lanes, 'main'].some((l) => isAncestor(main, wt.branch, l))) {
  execFileSync('git', ['branch', '-D', wt.branch], { cwd: main, stdio: 'ignore' });
}
