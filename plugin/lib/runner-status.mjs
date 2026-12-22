// What the crew runner (cli/runner) is doing, as it last wrote it: ~/.crew/runner/status.json.
// { pid, heartbeat, cap, current: { repo, lane, sha, stage, idx, of, since, pgid } | null }
// Shared by `lanes status`, the SessionStart hook, `crew status` and the dashboard.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { crewPath } from './home.mjs';

export const runnerFile = () => crewPath('runner', 'status.json');
export const runnerConfigFile = () => crewPath('runner', 'config.json');

/** The runner's status, with `alive` = its heartbeat is under 3 minutes old. null when it never ran. */
export function readRunner(now = Date.now()) {
  try {
    const s = JSON.parse(readFileSync(runnerFile(), 'utf8'));
    return { ...s, alive: now - Date.parse(s.heartbeat) < 3 * 60_000 };
  } catch {
    return null;
  }
}

/**
 * The machine's test settings, as crew last wrote them: cap (share of the cores for {jobs}, 0–1,
 * default all), landSlots (land-test runs at once across all repos, default 2), landWaitMin (how
 * long a land waits for a slot before it reports busy, default 10), quietLoad (load per core under
 * which a heavy gate stage starts, default 1.0), paused (true: tests are off in every project),
 * pausedRepos (names of the projects whose tests are off).
 */
export const RUNNER_DEFAULTS = Object.freeze({ cap: 1, landSlots: 2, landWaitMin: 10, quietLoad: 1.0, paused: false });
export function readRunnerConfig() {
  try {
    return { ...RUNNER_DEFAULTS, ...JSON.parse(readFileSync(runnerConfigFile(), 'utf8')) };
  } catch {
    return { ...RUNNER_DEFAULTS };
  }
}

/** Merges `patch` into ~/.crew/runner/config.json (only the keys the file already has, plus the patch). */
export function setRunnerConfig(patch) {
  let cur = {};
  try {
    cur = JSON.parse(readFileSync(runnerConfigFile(), 'utf8'));
  } catch {
    // none yet
  }
  mkdirSync(dirname(runnerConfigFile()), { recursive: true });
  writeFileSync(runnerConfigFile(), `${JSON.stringify({ ...cur, ...patch }, null, 2)}\n`);
  return { ...RUNNER_DEFAULTS, ...cur, ...patch };
}

/** Whether automatic tests are off for a project: its gate, its test units and its sessions' Stop checks. */
export const testsPaused = (name, cfg = readRunnerConfig()) => Boolean(cfg.paused || (cfg.pausedRepos || []).includes(name));

/** The same for a main checkout's path (the Stop hook knows no names): looked up in crew's registry. */
export function testsPausedAt(main, cfg = readRunnerConfig()) {
  if (cfg.paused) return true;
  if (!cfg.pausedRepos?.length) return false;
  try {
    const name = JSON.parse(readFileSync(crewPath('repos.json'), 'utf8')).find((r) => r.path === main)?.name;
    return Boolean(name && cfg.pausedRepos.includes(name));
  } catch {
    return false;
  }
}

/**
 * Turns automatic tests on or off for `names`. `all`: every registered name, so that turning one project
 * on while everything is off leaves only the others off.
 */
export function setTests(names, on, all = names) {
  const cfg = readRunnerConfig();
  const off = new Set(cfg.paused ? all : cfg.pausedRepos || []);
  for (const n of names) on ? off.delete(n) : off.add(n);
  return setRunnerConfig({ paused: false, pausedRepos: [...off].filter((n) => all.includes(n)).sort() });
}
