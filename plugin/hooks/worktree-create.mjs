#!/usr/bin/env node
// WorktreeCreate hook: new worktrees (`claude -w <name>`, background sessions, isolation:
// "worktree") branch from the land lane (dev, or whatever `lanes land-into` set) instead of
// origin's default branch, so an agent starts from what other agents already landed. Replaces
// Claude Code's own git step: prints the worktree's absolute path on stdout, nothing else.
// Then, from .claude/project.json `worktree`:
//   gitConfig  { key: value } set once on the shared repo config ({main} = the main checkout), e.g.
//              a merge driver that .gitattributes names
//   links      paths symlinked from the main checkout (node_modules always, when it exists)
//   init       commands run in the new worktree (best effort)
//   jobs       build parallelism for the session (a cores share ≤ 1, or a count; default 0.5): set
//              as CARGO_BUILD_JOBS / CREW_JOBS in the worktree's .claude/settings.local.json `env`
// and submodules are checked out (checkoutSubmodules: a pin the remote lacks comes from the main checkout).

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, symlinkSync, readFileSync, writeFileSync } from 'node:fs';
import { sessionJobs } from '../lib/governor.mjs';
import { basename, join, resolve } from 'node:path';
import { checkoutSubmodules, laneFor, readState, repo, rev, runGit, worktrees } from '../lib/lanes/core.mjs';
import { expand, project } from '../lib/lanes/project.mjs';
import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { mkdirSync } from 'node:fs';

let input = {};
try {
  input = JSON.parse(readFileSync(0, 'utf8') || '{}');
} catch {
  // defaults below
}
const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
const { main } = repo(cwd);
const name = input.worktree_name || input.name || (input.worktree_path ? basename(input.worktree_path) : null);
if (!name && !input.worktree_path) {
  console.error('worktree-create: no worktree_path or name in the hook input');
  process.exit(1);
}
const path = resolve(input.worktree_path || join(main, '.claude', 'worktrees', name));
const branch = input.branch || `worktree-${basename(path)}`;
const git = (...args) => execFileSync('git', args, { cwd: main, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();

if (!worktrees(main).some((w) => resolve(w.path) === path)) {
  const lane = laneFor(readState(main), branch); // a pinned branch (a stabilize's fix unit) starts from its own lane
  const base = rev(main, `refs/heads/${lane}`) ? lane : 'main';
  if (rev(main, `refs/heads/${branch}`)) git('worktree', 'add', path, branch);
  else git('worktree', 'add', '-b', branch, path, base);
}
const wt = project(path).worktree;
for (const [key, value] of Object.entries(wt.gitConfig || {})) runGit(main, 'config', key, expand([value], { main })[0]);
// A pin on no remote branch (committed in the main checkout's submodule, never pushed) comes from
// the main checkout's clone instead: without it every new worktree had an empty kit/ that read
// ` M kit`, and every land was refused as dirty. Said on stderr, loudly: it still needs a push.
const subs = checkoutSubmodules(path, { force: true });
for (const l of subs.local) console.error(`worktree-create: ${l.path} pin ${l.sha.slice(0, 9)} is on no remote branch — taken from the main checkout; push it (cd ${l.path} && git push origin <branch>) or fresh clones, CI and other repos break`);
for (const l of subs.missing) console.error(`worktree-create: ${l.path} pin ${l.sha.slice(0, 9)} is on no remote and not in the main checkout: ${l.path}/ is not checked out`);
for (const rel of ['node_modules', ...(wt.links || [])]) {
  if (existsSync(join(path, rel)) || !existsSync(join(main, rel))) continue;
  try {
    mkdirSync(dirname(join(path, rel)), { recursive: true });
    symlinkSync(join(main, rel), join(path, rel));
  } catch {
    // already linked
  }
}
for (const cmd of wt.init || []) {
  const [bin, ...args] = expand(Array.isArray(cmd) ? cmd : ['sh', '-c', cmd], { main });
  spawnSync(bin, args, { cwd: path, stdio: ['ignore', 'ignore', 'inherit'], timeout: 120_000 });
}
// A session's own builds (a unit compiling for its one test) must not take every core: the
// session's env comes from the claude daemon, not from whoever launched it, so it goes in settings.
try {
  const file = join(path, '.claude', 'settings.local.json');
  // never a change of the unit's: a tracked file is left alone, an untracked one is ignored in this clone
  const at = ['.claude/settings.local.json'];
  if (runGit(path, 'ls-files', '--error-unmatch', ...at).ok) throw new Error('tracked');
  if (!runGit(path, 'check-ignore', '-q', ...at).ok) {
    mkdirSync(join(repo(path).common, 'info'), { recursive: true });
    appendFileSync(join(repo(path).common, 'info', 'exclude'), `\n/${at[0]}\n`);
  }
  const cur = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const jobs = String(sessionJobs(wt.jobs));
  cur.env = { CARGO_BUILD_JOBS: jobs, CREW_JOBS: jobs, ...(cur.env || {}) };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(cur, null, 2)}\n`);
} catch {
  // best effort: a session without the cap still works
}
process.stdout.write(`${path}\n`);
