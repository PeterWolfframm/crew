// Background Claude sessions, as crew sees them: `claude agents --json --all` to read their state,
// `claude --bg -w <id>` to launch a unit in its own worktree, `claude stop <id>` to cut one off.
// CREW_CLAUDE overrides the binary (tests point it at a fake).

import { execFileSync, spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ASK_MIN } from './asks.mjs';
import { file, readJson } from './state.mjs';

const bin = () => process.env.CREW_CLAUDE || 'claude';

/** Every session claude knows about (active and finished), or null when claude can't be asked. */
export function listAgents() {
  // cwd: home, so a caller whose own directory was removed (a gc'd worktree) can still ask
  const opts = { cwd: homedir(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20, timeout: 60_000 };
  for (const argv of [[bin(), ['agents', '--json', '--all']], ['sh', ['-c', `${bin()} agents --json --all`]]]) {
    try {
      return JSON.parse(execFileSync(argv[0], argv[1], opts));
    } catch {
      // a broken claude earlier in PATH (ELOOP) fails execFile but not a shell: try that next
    }
  }
  return null;
}

/**
 * What a session is doing, for a unit's state machine:
 *   busy      working on its turn
 *   waiting   blocked on a question or a permission prompt (waitingFor)
 *   finished  its turn is over (done, or idle in the background): the Stop hook has run
 *   stopped   stopped by hand or by crew
 *   failed    crashed or errored
 *   gone      not in the list at all
 */
export function phase(a) {
  if (!a) return 'gone';
  const state = a.state ?? a.status;
  if (a.waitingFor || state === 'blocked' || a.status === 'waiting') return 'waiting';
  if (state === 'failed' || state === 'error') return 'failed';
  if (state === 'stopped') return 'stopped';
  if (state === 'working' && a.status !== 'idle') return 'busy';
  if (state === 'busy') return 'busy';
  return 'finished';
}

/** A session that still holds a process: its turn is over or it waits, but it was never stopped. */
export const lingers = (a) => Boolean(a) && (a.state === 'blocked' || a.waitingFor || a.status === 'idle' || a.status === 'waiting' || (a.state === 'working' && a.status !== 'busy'));

/**
 * Starts a unit: `claude --bg -w <id>` from the repo's main checkout, so the worktree lands in
 * <main>/.claude/worktrees/<id> on branch worktree-<id> (the WorktreeCreate hook branches it from
 * the land lane). Returns { ok, agent, out }.
 */
export function launch({ cwd, id, name, model, effort, prompt }) {
  const args = ['--bg', '-w', id, '-n', name || id, ...unitFlags({ model, effort }), prompt];
  const r = spawnSync(bin(), args, { cwd, encoding: 'utf8', timeout: 120_000, maxBuffer: 16 << 20 });
  const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
  const agent = out.match(/\b([0-9a-f]{8})\b/)?.[1] || null;
  return { ok: r.status === 0 && Boolean(agent), agent, out: out.split('\n').slice(-3).join(' ') };
}

export function stop(agent) {
  const r = spawnSync(bin(), ['stop', agent], { cwd: homedir(), encoding: 'utf8', timeout: 60_000 });
  return r.status === 0;
}

/** The hook that asks for permissions in the app (asks.mjs), as --settings; null when switched off (settings.json askHere: false). */
export function askSettings() {
  const s = readJson(file.settings(), {}) || {};
  if (s.askHere === false) return null;
  const q = (p) => `'${p.replaceAll("'", `'\\''`)}'`;
  const home = process.env.CREW_HOME ? `CREW_HOME=${q(process.env.CREW_HOME)} ` : '';
  const timeout = (Math.min(Number(s.askMin) || ASK_MIN, 55) + 1) * 60; // longer than the hook itself waits
  return JSON.stringify({ hooks: { PermissionRequest: [{ hooks: [{ type: 'command', command: `${home}${q(process.execPath)} ${q(join(import.meta.dirname, '..', 'hooks', 'permission.mjs'))}`, timeout, statusMessage: 'Asking in crew…' }] }] } });
}

/**
 * Tries the whole way once: a small background session that has to ask before it runs one harmless
 * command (it makes an empty file). Resolves { asked, allowed } once you answered, or the time is up.
 */
export async function tryAsking({ cwd, mark, model, waitMs = 150_000, openAsks, gone }) {
  const prompt = `Run exactly this one shell command with the Bash tool, then stop, whatever comes of it: touch '${mark}'`;
  const r = spawnSync(bin(), ['--bg', '-n', 'crew permission test', '--setting-sources', '', '--settings', askSettings() || '{}', '--strict-mcp-config', '--tools=Bash', '--permission-mode', 'default', '--model', model, prompt], { cwd, encoding: 'utf8', timeout: 120_000 });
  const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
  const agent = out.match(/\b([0-9a-f]{8})\b/)?.[1];
  if (r.status !== 0 || !agent) throw new Error(`the test session did not start: ${out.split('\n').at(-1).slice(0, 200)}`);
  let asked = false;
  let quiet = 0;
  const end = Date.now() + waitMs;
  try {
    while (Date.now() < end) {
      await new Promise((go) => setTimeout(go, 500));
      const mine = openAsks().some((a) => String(a.input?.command || '').includes(mark));
      if (mine) asked = true;
      if (gone()) return { asked, allowed: true };
      if (asked && !mine && ++quiet > 16) return { asked, allowed: false }; // answered, and the file is not there
    }
    return { asked, allowed: false, late: true };
  } finally {
    stop(agent);
  }
}

/** The flags every unit session gets, at launch and on a nudge. */
export function unitFlags({ model, effort } = {}) {
  // No AskUserQuestion / plan mode: a unit takes the recommended option itself (prompt.mjs) instead
  // of stalling on a question nobody answers. `=` form: the flag is variadic and would eat the prompt.
  const args = ['--permission-mode', 'auto', '--disallowed-tools=AskUserQuestion,EnterPlanMode,ExitPlanMode'];
  const ask = askSettings();
  if (ask) args.push('--settings', ask);
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  return args;
}

export const NUDGE = [
  'Nobody is watching this session: no one will answer a question or approve a prompt.',
  'If you stopped to ask, take the recommended option yourself (or else the smallest one) and list it under `decisions:` in your last commit message.',
  'If an action was refused, take another route that needs no approval, or leave that part out and write it under `known:`.',
  'Then finish the unit as the original instructions say: commit, and let the Stop hook land it. If the unit is already done and committed, reply only "done".',
].join(' ');

/**
 * Wakes a unit that ended its turn on an open question or sat in a prompt: resumes the session in
 * the background under the same id with NUDGE. The caller stops it first.
 */
export function nudge({ cwd, sessionId, model, effort, message = NUDGE }) {
  const r = spawnSync(bin(), ['--bg', '--resume', sessionId, ...unitFlags({ model, effort }), message], { cwd, encoding: 'utf8', timeout: 120_000, maxBuffer: 16 << 20 });
  return r.status === 0;
}
