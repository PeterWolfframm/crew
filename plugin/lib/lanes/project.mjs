// The one place the lane pipeline learns about *this* repo. Everything project-specific (the build
// checks, the gate stages, land guards, worktree setup, run limits) lives in .claude/project.json, so
// crew serves every repo unchanged. Keys are documented in docs/project-json.md.
//
// A check is { name, cmd: [bin, ...args], when?, whenCmd?, timeoutMin?, retries?, blocking?, inputs?, cache?, split? }:
//   when      a path (relative to the checkout) that must exist, else the check is skipped
//   whenCmd   a command that must exit 0, else the check is skipped (e.g. a CLI being installed)
//   blocking  false: the stage runs and is recorded but never makes the gate red (default true)
//   inputs    gate only: git pathspecs of the files the stage reads (its pass-cache key, stage-cache.mjs)
//   cache     gate only: false runs the stage every time, even on inputs it passed on before
//   split     gate and land: the suite's test files, run as parts (split.mjs); {files} in cmd takes them
// Tokens in cmd: {base} the rev the change is measured against (the Stop hook: the session's start;
// a land: the branch before the lane came in; a land test: the lane rev it lands on; the gate: the
// lane's last green), {jobs} the parallel job budget (the runner's CPU cap), {main} the main
// checkout's path.
//
// Check lists: checks.quick (the Stop hook's build checks), checks.land (the fast test suites a land
// runs on the merged tree before it lands, shaped like gate stages), checks.gate (the runner's stages).

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const CREW_DEFAULTS = Object.freeze({
  maxParallel: 3, // units of this repo at once (crew's own maxParallel caps all repos together)
  unitDiskGB: 3, // disk one unit's worktree may grow to
  floorGB: 15, // never launch below this much free disk
  stallMin: 20,
  idleKillMin: 60,
  budgetMin: 90, // default per-unit budget when the planner gives none
  locks: {},
  planKeywords: [],
  planDirs: [],
  planRules: [],
  unitRules: [],
  autoUnits: false, // true | { max, sources, commands, everyMin }: plan work itself when nothing is queued
  onRed: 'revert', // a code red bisected to a land: 'revert' it mechanically first, or 'fix' (a fix unit)
  // a land lane red by code this long (during a run) is frozen and stabilized while new work lands in a
  // fresh build lane (lanes/stabilize.mjs); false = never by itself (crew stabilize <repo> still works)
  stabilize: { afterRedMin: 60 },
});

const FALLBACK = {
  name: 'project',
  land: 'dev',
  checks: { quick: [], gate: [], land: [] },
  buildProcess: '\\b(pytest|ruff|basedpyright|mypy|cargo|vitest|playwright)\\b',
  landGuards: [],
  worktree: { links: [], gitConfig: {}, init: [], jobs: 0.5 }, // jobs: cores share (or count) a session's builds get
  crew: CREW_DEFAULTS,
};

/** Normalise a parsed project.json: `night` (pre-crew) reads as `crew`, `checks.full` as gate stages after quick. */
export function normalize(raw) {
  const p = { ...FALLBACK, ...raw };
  p.crew = { ...CREW_DEFAULTS, ...(raw.night || {}), ...(raw.crew || {}) };
  p.crew.onRed = p.crew.onRed === 'fix' ? 'fix' : 'revert';
  // stabilize: false | true | <minutes> | { afterRedMin }
  const stab = p.crew.stabilize;
  const min = Number(typeof stab === 'object' && stab ? stab.afterRedMin : stab);
  p.crew.stabilize = stab === false ? false : { afterRedMin: typeof stab !== 'boolean' && min > 0 ? min : CREW_DEFAULTS.stabilize.afterRedMin };
  // waves: false | true | { closeWhenDone }: work lands in numbered waves, each on its own branch (waves.mjs)
  const wv = p.crew.waves;
  p.crew.waves = wv ? { closeWhenDone: typeof wv === 'object' && wv.closeWhenDone === false ? false : true } : false;
  if (p.crew.gateFloorGB != null && raw.crew?.floorGB == null) p.crew.floorGB = Math.max(p.crew.floorGB, p.crew.gateFloorGB);
  delete p.night;
  const checks = raw.checks || {};
  p.checks = { quick: checks.quick || [], gate: checks.gate || [...(checks.quick || []), ...(checks.full || [])], land: checks.land || [] };
  p.worktree = { ...FALLBACK.worktree, ...(raw.worktree || {}) };
  p.landGuards = raw.landGuards || [];
  return p;
}

/** project.json of the checkout at `cwd` (the defaults when it has none). */
export function project(cwd = null) {
  const file = cwd && join(cwd, '.claude', 'project.json');
  if (file && existsSync(file)) {
    try {
      return normalize(JSON.parse(readFileSync(file, 'utf8')));
    } catch {
      // unreadable: defaults
    }
  }
  return normalize({});
}

/**
 * The config as the land lane has it: the main checkout may sit on main, behind the lane where a
 * project.json change lands (crew's registry, the tick and the runner read this one; hooks read
 * their own worktree's file). Falls back to the checkout's file.
 */
export function laneProject(main) {
  try {
    const lanes = JSON.parse(readFileSync(join(gitCommon(main), 'lanes.json'), 'utf8'));
    const lane = lanes.land || project(main).land;
    const r = spawnSync('git', ['show', `refs/heads/${lane}:.claude/project.json`], { cwd: main, encoding: 'utf8', timeout: 60_000 });
    if (r.status === 0) return normalize(JSON.parse(r.stdout));
  } catch {
    // no lanes.json, no lane, or not JSON: the checkout's file
  }
  return project(main);
}
const gitCommon = (cwd) => {
  const r = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd, encoding: 'utf8', timeout: 60_000 });
  return r.stdout.trim();
};

/** cmd with its {tokens} filled in. Unknown tokens stay as they are. */
export const expand = (cmd, tokens = {}) => cmd.map((a) => String(a).replace(/\{(\w+)\}/g, (m, k) => (tokens[k] != null ? String(tokens[k]) : m)));

/** Whether a check applies in `cwd`: its `when` path exists and its `whenCmd` exits 0. */
export function applies(cwd, c, tokens = {}) {
  if (c.when && !existsSync(join(cwd, c.when))) return false;
  if (c.whenCmd) {
    const [bin, ...args] = expand(Array.isArray(c.whenCmd) ? c.whenCmd : ['sh', '-c', c.whenCmd], tokens);
    if (spawnSync(bin, args, { cwd, stdio: 'ignore', timeout: 30_000 }).status !== 0) return false;
  }
  return true;
}

/** Whether any tracked or untracked file matching `inputs` changed since `base` (conservative: true on any doubt). */
export function inputsChanged(cwd, base, inputs) {
  if (!Array.isArray(inputs) || !inputs.length) return true;
  if (!base || base === 'HEAD') return true;
  const specs = inputs.map(String);
  const valid = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${base}^{commit}`], { cwd, stdio: 'ignore', timeout: 10_000 });
  if (valid.status !== 0) return true;
  const diff = spawnSync('git', ['diff', '--quiet', base, '--', ...specs], { cwd, stdio: 'ignore', timeout: 15_000 });
  if (diff.status !== 0) return true;
  const untracked = spawnSync('git', ['ls-files', '--others', '--exclude-standard', '--', ...specs], { cwd, encoding: 'utf8', timeout: 15_000 });
  if (untracked.status !== 0 || (untracked.stdout || '').trim().length > 0) return true;
  return false;
}

/**
 * Run a list of checks in `cwd`, stopping at the first failure. Output is trimmed to the tail: a
 * failing check hands back its last 60 lines, not the log. A check with `inputs` is skipped when
 * `tokens.base` is a real commit and zero files matching `inputs` changed since it.
 */
export function runChecks(cwd, checks, { tailLines = 60, tokens = {} } = {}) {
  const stages = [];
  for (const c of checks) {
    if (!applies(cwd, c, tokens)) continue; // not built yet / not installed: nothing to check
    if (!inputsChanged(cwd, tokens.base, c.inputs)) {
      stages.push({ name: c.name, ok: true, status: 'skipped', ms: 0, tail: `skipped ${c.name}: inputs unchanged` });
      continue;
    }
    const started = Date.now();
    const [bin, ...args] = expand(c.cmd, tokens);
    const r = spawnSync(bin, args, {
      cwd,
      encoding: 'utf8',
      timeout: (c.timeoutMin || 10) * 60_000,
      maxBuffer: 64 << 20,
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
    });
    const timedOut = r.error?.code === 'ETIMEDOUT';
    const out = `${r.stdout || ''}${r.stderr || ''}${r.error && !timedOut ? String(r.error) : ''}`.trim();
    const ok = !timedOut && r.status === 0;
    stages.push({
      name: c.name,
      ok,
      status: timedOut ? 'timeout' : ok ? 'pass' : 'fail',
      ms: Date.now() - started,
      tail: `$ ${[bin, ...args].join(' ')}\n${out.split('\n').slice(ok ? -5 : -tailLines).join('\n')}`,
    });
    if (!ok) break;
  }
  return { ok: stages.every((s) => s.ok), stages, out: stages.map((s) => s.tail).join('\n') };
}
