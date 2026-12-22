// Taking a project into crew from the board: what crew finds in a folder (look), which folders next to
// your projects could be added (candidates), and the setup itself (onboard): a starter
// .claude/project.json when there is none, the land lane, the registry entry. Nothing is committed.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { readState, repo as repoOf, rev, runGit } from '../../plugin/lib/lanes/core.mjs';
import { addRepo, file, readJson, setRepo } from './state.mjs';

const json = (p) => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
};

/** Tracked files matching git globs. */
const tracked = (dir, globs) => {
  const r = runGit(dir, 'ls-files', '-z', '--', ...globs.map((g) => `:(glob)${g}`));
  return r.ok ? r.out.split('\0').filter(Boolean) : [];
};

/**
 * `test` as a stage that runs in parts (plugin/lib/lanes/split.mjs), when crew can tell which files the
 * suite is made of: the same runner over the same files. Anything less certain stays whole, since a
 * test file the glob misses would never run.
 */
function splitGuess(dir, whole, cmd, files) {
  return tracked(dir, files).length > 1 ? { ...whole, cmd, split: files.length === 1 ? files[0] : files } : whole;
}
const VITEST_FILES = ['test', 'spec'].flatMap((k) => ['js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx'].map((x) => `**/*.${k}.${x}`));
const PY_FILES = (d) => [`${d}/**/test_*.py`, `${d}/**/*_test.py`];

/** The package.json test script, split when it is a bare `vitest run` with default files, or `node --test <glob>`. */
function jsTest(dir, bin, script) {
  const whole = { name: 'test', cmd: [bin, 'run', 'test'] };
  const glob = script.trim().match(/^node --test (['"]?)([\w./*-]+)\1$/)?.[2];
  if (glob && /\*/.test(glob)) return splitGuess(dir, whole, ['node', '--test', '{files}'], [glob.replace(/^\.\//, '')]);
  if (script.trim() !== 'vitest run') return whole;
  const own = tracked(dir, ['vite.config.*', 'vitest.config.*', 'vitest.workspace.*']).some((f) => /workspace/.test(f) || /\b(include|exclude|projects|workspace|dir|root)\b/.test(readFileSync(join(dir, f), 'utf8')));
  return own ? whole : splitGuess(dir, whole, [bin, 'run', 'test', ...(bin === 'npm' ? ['--'] : []), '{files}'], VITEST_FILES);
}

/** pytest over tests/ (or test/), split when the project keeps pytest's own idea of a test file. */
function pyTest(dir) {
  const cmd = existsSync(join(dir, 'uv.lock')) ? ['uv', 'run', 'pytest'] : ['pytest'];
  const whole = { name: 'pytest', cmd };
  const cfg = tracked(dir, ['pyproject.toml', 'pytest.ini', 'tox.ini', 'setup.cfg']).map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
  // own file patterns, or options that leave tests out: a part could then be empty, which pytest fails
  if (/\b(python_files|testpaths|addopts|collect_ignore)\b/.test(cfg)) return whole;
  const at = existsSync(join(dir, 'tests')) ? 'tests' : 'test';
  // tests kept elsewhere too: only the whole run finds them
  if (tracked(dir, ['**/test_*.py', '**/*_test.py']).some((f) => !f.startsWith(`${at}/`))) return whole;
  return splitGuess(dir, whole, [...cmd, '{files}'], PY_FILES(at));
}

/** Checks a project most likely has, from its own files. Quick: build checks; gate: the tests. Pure on the folder. */
export function guessChecks(dir) {
  const quick = [];
  const gate = [];
  const pkg = json(join(dir, 'package.json'));
  if (pkg) {
    const bin = existsSync(join(dir, 'pnpm-lock.yaml')) ? 'pnpm' : existsSync(join(dir, 'yarn.lock')) ? 'yarn' : existsSync(join(dir, 'bun.lock')) || existsSync(join(dir, 'bun.lockb')) ? 'bun' : 'npm';
    const s = pkg.scripts || {};
    const build = ['typecheck', 'check', 'lint'].find((k) => s[k]);
    if (build) quick.push({ name: build, cmd: [bin, 'run', build] });
    if (s.test && !/no test specified/.test(s.test)) gate.push(jsTest(dir, bin, s.test));
  }
  if (existsSync(join(dir, 'Cargo.toml'))) {
    quick.push({ name: 'cargo-check', cmd: ['cargo', 'check'] });
    gate.push({ name: 'cargo-test', cmd: ['cargo', 'test'] });
  }
  if (existsSync(join(dir, 'pyproject.toml')) && (existsSync(join(dir, 'tests')) || existsSync(join(dir, 'test')))) {
    gate.push(pyTest(dir));
  }
  return { quick, gate };
}

/** What crew finds in `path`. Throws a sentence for the person when it cannot be a project. */
export function look(path) {
  const dir = resolve(String(path || '').trim().replace(/^~(?=\/|$)/, homedir()));
  if (!path || !existsSync(dir)) throw new Error(`no folder ${path || ''}`.trim());
  let main;
  try {
    main = repoOf(dir).main;
  } catch {
    throw new Error(`${basename(dir)} is not a git repo: run git init and commit once`);
  }
  if (!rev(main, 'refs/heads/main')) throw new Error(`${basename(main)} has no branch called main: crew releases to main`);
  const list = readJson(file.repos(), []) || [];
  const cfg = json(join(main, '.claude', 'project.json'));
  const lane = (cfg && tryLane(main)) || cfg?.land || 'dev';
  return {
    path: main,
    name: cfg?.name || basename(main),
    known: list.some((r) => r.path === main),
    taken: list.some((r) => r.path !== main && r.name === (cfg?.name || basename(main))),
    hasConfig: Boolean(cfg),
    lane,
    laneExists: Boolean(rev(main, `refs/heads/${lane}`)),
    checks: cfg ? { quick: cfg.checks?.quick || [], gate: cfg.checks?.gate || cfg.checks?.full || [] } : guessChecks(main),
  };
}
const tryLane = (main) => {
  try {
    return readState(main).land;
  } catch {
    return null;
  }
};

/** Sets a folder up and registers it. Returns { name, did: [sentence] }. */
export function onboard(path) {
  const x = look(path);
  if (x.known) throw new Error(`${x.name} is in crew already`);
  if (x.taken) throw new Error(`there is another project called ${x.name}: set "name" in its .claude/project.json`);
  const did = [];
  if (!x.hasConfig) {
    mkdirSync(join(x.path, '.claude'), { recursive: true });
    writeFileSync(join(x.path, '.claude', 'project.json'), `${JSON.stringify({ name: x.name, land: x.lane, checks: x.checks, crew: { maxParallel: 1 } }, null, 2)}\n`);
    did.push('wrote .claude/project.json (not committed)');
  }
  if (!x.laneExists) {
    const b = runGit(x.path, 'branch', x.lane, 'main');
    if (!b.ok) throw new Error(`could not create the branch ${x.lane}: ${b.err || b.out || 'git failed'}`);
    did.push(`created the branch ${x.lane}`);
  }
  const { name } = addRepo(x.path);
  setRepo(name, { width: 1, autoUnits: false });
  did.push(`${name} is in crew: one unit at once, lands in ${x.lane}`);
  return { name, did };
}

/** Git folders next to your projects that are not in crew yet. */
export function candidates() {
  const list = readJson(file.repos(), []) || [];
  const have = new Set(list.map((r) => r.path));
  // a worktree has a .git file, a project a .git folder
  const isRepo = (p) => existsSync(join(p, '.git', 'HEAD'));
  return [...new Set(list.map((r) => dirname(r.path)))]
    .flatMap((d) => {
      try {
        return readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => join(d, e.name));
      } catch {
        return [];
      }
    })
    .filter((p) => !have.has(p) && isRepo(p))
    .map((p) => ({ path: p, name: basename(p) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
