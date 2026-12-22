#!/usr/bin/env node
// PreToolUse hook (Edit|Write|NotebookEdit): keep agent sessions out of the main checkout. When the
// session's cwd is the main checkout itself (not a linked worktree), an edit to a tracked path of
// that checkout is denied with a pointer to a worktree. Paths under .claude/worktrees/, git-ignored
// paths (runs/, data/ …) and paths outside the repo pass. A person gets through with
// CREW_ALLOW_MAIN=1 or a file .claude/main.edit in the main checkout (git-ignored).
// Opt-in per repo: only active when .claude/project.json sets `crew.mainGuard: true`.
// Any failure here (not a repo, no git, odd input) allows: this hook only ever narrows.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { project } from '../lib/lanes/project.mjs';

export const REASON =
  'The main checkout is for releases only. Start this work on its own branch: `claude -w <id>` or EnterWorktree, then edit there.';

/** True when `p` is `dir` or lies below it. Both absolute and normalised. */
export const inside = (p, dir) => {
  const r = relative(dir, p);
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
};

/**
 * The pure decision. `top` is the session cwd's worktree root, `main` the main checkout, `file` the
 * absolute target, `ignored` whether git ignores it, `allow` the escape hatch.
 * @returns {'allow'|'deny'}
 */
export function decide({ top, main, file, ignored, allow }) {
  if (allow || !top || !main || !file) return 'allow';
  if (top !== main) return 'allow'; // a linked worktree (or another repo)
  if (!inside(file, main)) return 'allow';
  if (inside(file, join(main, '.claude', 'worktrees'))) return 'allow';
  if (inside(file, join(main, '.git'))) return 'allow'; // not a working-tree file
  return ignored ? 'allow' : 'deny';
}

/** realpath of `p`, or of its nearest existing ancestor joined with the rest (new files). */
export function real(p) {
  let head = resolve(p);
  const rest = [];
  for (;;) {
    try {
      return join(realpathSync(head), ...rest);
    } catch {
      const up = dirname(head);
      if (up === head) return resolve(p);
      rest.unshift(basename(head));
      head = up;
    }
  }
}

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

/** The facts `decide` needs, read from git and the environment. */
export function facts(cwd, target, env = process.env) {
  const top = real(git(cwd, 'rev-parse', '--show-toplevel'));
  const main = real(dirname(resolve(cwd, git(cwd, 'rev-parse', '--git-common-dir'))));
  const file = target ? real(resolve(cwd, target)) : '';
  const allow = env.CREW_ALLOW_MAIN === '1' || existsSync(join(main, '.claude', 'main.edit')) || project(main).crew?.mainGuard !== true;
  let ignored = false;
  if (!allow && top === main && file && inside(file, main)) {
    try {
      execFileSync('git', ['check-ignore', '-q', '--', relative(main, file).split(sep).join('/')], { cwd: main, stdio: 'ignore' });
      ignored = true; // exit 0
    } catch {
      ignored = false; // exit 1: not ignored (or an error: treat as tracked)
    }
  }
  return { top, main, file, ignored, allow };
}

function main() {
  let input = {};
  try {
    input = JSON.parse(readFileSync(0, 'utf8') || '{}');
  } catch {
    return;
  }
  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const target = input.tool_input?.file_path || input.tool_input?.notebook_path || '';
  let verdict = 'allow';
  try {
    verdict = decide(facts(cwd, target));
  } catch {
    return; // not a git repo or git missing: allow
  }
  if (verdict === 'deny') {
    process.stdout.write(
      JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: REASON } }),
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
