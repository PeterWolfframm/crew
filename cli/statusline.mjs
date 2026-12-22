// `crew statusline`: Claude Code's statusLine command (user settings). Shows the model, 5h/7d usage
// and each crew repo's last green commit, and caches the weekly percentage to ~/.crew/usage.json —
// the only way a script can read rate_limits.seven_day, which Claude Code hands only to this hook.
// crew's tick reads that cache to stop launching near the weekly cap.
import { readFileSync } from 'node:fs';
import { crewPath } from '../plugin/lib/home.mjs';
import { readStatus } from '../plugin/lib/lanes/gate.mjs';
import { readState, repo as repoOf } from '../plugin/lib/lanes/core.mjs';
import { readJson, repos, writeJson } from './engine/state.mjs';

export function statusline() {
  let input = {};
  try {
    input = JSON.parse(readFileSync(0, 'utf8') || '{}');
  } catch {
    // no input: still print something
  }
  const five = input.rate_limits?.five_hour?.used_percentage;
  const week = input.rate_limits?.seven_day?.used_percentage;
  if (typeof week === 'number') {
    try {
      writeJson(crewPath('usage.json'), { sevenDay: week, fiveHour: five ?? null, at: new Date().toISOString() });
    } catch {
      // best effort
    }
  }
  const parts = [input.model?.display_name, typeof five === 'number' ? `5h:${Math.round(five)}%` : null, typeof week === 'number' ? `7d:${Math.round(week)}%` : null];
  // the repo this session is in: its lane's last green
  try {
    const cwd = input.workspace?.current_dir || input.cwd || process.cwd();
    const main = repoOf(cwd).main;
    const r = repos().find((x) => x.path === main);
    if (r) {
      const lane = readState(main).land;
      const g = readStatus(repoOf(main).gate).lanes[lane] || {};
      parts.push(`${lane} ${g.lastRed && g.lastRed.sha !== g.lastGreen?.sha ? '✗' : '✓'}${g.lastGreen ? g.lastGreen.sha.slice(0, 7) : 'none'}`);
    }
  } catch {
    // not in a repo
  }
  const run = readJson(crewPath('run.json'), null);
  if (run && !run.endedAt) parts.push('crew ▶');
  process.stdout.write(parts.filter(Boolean).join(' · '));
}
