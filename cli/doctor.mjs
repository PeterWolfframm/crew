// `crew doctor` — is this machine wired for crew? FAIL rows exit 1, WARN rows don't.
//   claude      every claude binary on PATH is new enough for --bg / --permission-mode auto
//   runner      com.crew.runner is loaded and its heartbeat is fresh
//   per repo    project.json valid, the crew plugin enabled, the land lane exists, no leftover copy
//               of the old per-repo pipelines that would shadow the plugin
//   leftovers   old night watchdog plists, the old user-level nights skill
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readState, rev } from '../plugin/lib/lanes/core.mjs';
import { readRunner } from '../plugin/lib/runner-status.mjs';
import { loaded } from './runner/install.mjs';
import { repos } from './engine/state.mjs';
import { splitProblem } from '../plugin/lib/lanes/split.mjs';

export const MIN_CLAUDE = '2.1.0';
const readJ = (f) => {
  try {
    return JSON.parse(readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
};
export const versionOf = (bin) => spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 20_000 }).stdout?.match(/\d+\.\d+\.\d+/)?.[0] || null;
export const older = (a, b) => {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i];
  return false;
};

/** Files whose presence means a repo still runs its own copy of the pipeline. */
export const LEFTOVERS = [
  'scripts/lanes/core.mjs',
  'scripts/lanes/gate.mjs',
  'scripts/lanes/ci.mjs',
  'scripts/worktree-gc.mjs',
  'scripts/night-watchdog.sh',
  'scripts/lineup-md.mjs',
  'scripts/lineup',
  '.claude/hooks/land-check.mjs',
  '.claude/hooks/worktree-create.mjs',
  '.claude/hooks/worktree-remove.mjs',
  '.claude/skills/night',
  '.claude/skills/lineup',
  '.claude/skills/chain',
];

export function doctor() {
  const rows = [];
  const add = (level, what, detail = '') => rows.push({ level, what, detail });

  const seen = new Set();
  for (const d of (process.env.PATH || '').split(':').concat(['/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.local/bin')])) {
    const f = join(d, 'claude');
    if (!existsSync(f)) continue;
    let real = f;
    try {
      real = realpathSync(f);
    } catch {
      continue;
    }
    if (seen.has(real)) continue;
    seen.add(real);
    const v = versionOf(f);
    add(v && !older(v, MIN_CLAUDE) ? 'ok' : 'FAIL', `claude ${v || '?'}`, `${f}${v && !older(v, MIN_CLAUDE) ? '' : ` — older than ${MIN_CLAUDE}`}`);
  }
  if (!seen.size) add('FAIL', 'claude', 'no claude binary on PATH');

  const r = readRunner();
  if (!loaded()) add('WARN', 'runner', 'not loaded: `crew runner install` (a run start loads it too)');
  else if (!r?.alive) add('WARN', 'runner', `loaded but no fresh heartbeat${r?.heartbeat ? ` (last ${r.heartbeat})` : ''}: see ~/.crew/runner/launchd.log`);
  else add('ok', 'runner', `up, cap ${Math.round((r.cap || 0) * 100)}%`);

  const list = repos();
  if (!list.length) add('WARN', 'repos', 'none registered: `crew add <path>`');
  for (const repo of list) {
    const label = repo.name;
    // what the land lane has: the main checkout may sit on main, behind it, until the next release
    let lane = null;
    try {
      lane = readState(repo.path).land;
    } catch {
      // no lane state
    }
    const ref = lane && rev(repo.path, `refs/heads/${lane}`) ? `refs/heads/${lane}` : 'HEAD';
    const show = (f) => {
      const r = spawnSync('git', ['show', `${ref}:${f}`], { cwd: repo.path, encoding: 'utf8' });
      return r.status === 0 ? r.stdout : null;
    };
    const tracked = new Set((spawnSync('git', ['ls-tree', '-r', '--name-only', ref, '--', 'scripts', '.claude'], { cwd: repo.path, encoding: 'utf8' }).stdout || '').split('\n').filter(Boolean));
    const parse = (t) => {
      try {
        return t ? JSON.parse(t) : null;
      } catch {
        return null;
      }
    };
    const p = parse(show('.claude/project.json'));
    if (!p) {
      add('FAIL', `${label}: .claude/project.json`, `missing or not valid JSON on ${ref.replace('refs/heads/', '')}`);
      continue;
    }
    for (const k of ['name', 'land', 'checks']) if (p[k] == null) add('FAIL', `${label}: project.json`, `missing key "${k}"`);
    if (!p.checks?.quick?.length) add('WARN', `${label}: checks.quick`, 'empty: every land passes unchecked');
    const gate = repo.project.checks.gate;
    if (!gate.length) add('WARN', `${label}: checks.gate`, 'empty: the runner has nothing to test, so nothing ever goes green');
    // lands that pass build checks only pile up test breakage until the gate finds it, hours and many lands later
    if (gate.length && !p.checks?.land?.length) add('WARN', `${label}: checks.land`, 'empty: lands are build-checked only, test breakage piles up until the gate (add the fast suites, docs/project-json.md)');
    // a stage the gate never makes red (blocking: false) cannot keep a broken build out of main
    for (const c of gate) if (c.blocking === false && /\b(build|live)\b/i.test(c.name)) add('WARN', `${label}: gate ${c.name}`, 'advisory (blocking: false): main releases even when it fails');
    for (const c of [...(p.checks?.quick || []), ...gate]) if (!Array.isArray(c.cmd)) add('FAIL', `${label}: check ${c.name}`, '`cmd` must be an array [bin, ...args]');
    for (const c of [...gate, ...(p.checks?.land || [])]) if (splitProblem(c)) add('FAIL', `${label}: check ${c.name}`, splitProblem(c));
    const s = parse(show('.claude/settings.json')) || {};
    if (!s.enabledPlugins?.['crew@crew']) add('FAIL', `${label}: plugin`, 'crew@crew not enabled in .claude/settings.json');
    if (/land-check|worktree-create|verify-on-stop|session-baseline/.test(JSON.stringify(s.hooks || {}))) add('FAIL', `${label}: settings hooks`, "local pipeline hooks still wired: they run next to the plugin's");
    const left = LEFTOVERS.filter((f) => tracked.has(f) || [...tracked].some((t) => t.startsWith(`${f}/`)));
    if (left.length) add('FAIL', `${label}: leftover copies`, left.join(', '));
    if (lane && /night/i.test(lane)) add('WARN', `${label}: land lane`, `${lane}: rename to the dev scheme (crew migrate ${label} --lane ${lane})`);
    else if (lane && !rev(repo.path, `refs/heads/${lane}`)) add('WARN', `${label}: land lane`, `branch ${lane} does not exist (lanes new ${lane})`);
    const behind = rev(repo.path, 'refs/heads/main') && ref !== 'HEAD' && spawnSync('git', ['rev-list', '--count', `main..${ref}`], { cwd: repo.path, encoding: 'utf8' }).stdout.trim();
    if (!rows.some((x) => x.level !== 'ok' && x.what.startsWith(`${label}:`))) add('ok', label, `plugin enabled, land lane ${lane}${behind && behind !== '0' ? ` (main checkout gets it with the next release: ${behind} commits behind)` : ''}`);
  }

  const agents = join(homedir(), 'Library', 'LaunchAgents');
  const old = existsSync(agents) ? readdirSync(agents).filter((f) => /night-watchdog|nightshift|^com\.[\w-]+\.dev-ci/.test(f)) : [];
  if (old.length) add('FAIL', 'old watchdogs', `${old.join(', ')}: launchctl bootout gui/$(id -u)/<label> and delete the plist`);
  if (!existsSync(join(homedir(), '.claude', 'skills', 'crew', 'SKILL.md'))) add('WARN', 'the /crew skill is not installed', 'crew skill install');
  if (existsSync(join(homedir(), '.claude', 'skills', 'nights'))) add('FAIL', 'old nights skill', '~/.claude/skills/nights still exists');
  return rows;
}
