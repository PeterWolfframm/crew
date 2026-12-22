// The one place crew asks Claude something itself (cutting a plan, arranging a queue, a watch, the
// connection check): `claude -p`, read-only, with its events streamed, so the app can show what it is
// doing while it works, and with a reason a person can act on when it fails. (`claude -p` prints its
// error to stdout and exits 1, so node's own "Command failed: claude -p <the whole prompt>" hid it.)
// Units are started in agents.mjs.
//   ~/.crew/claude.json   { ok, at, error?, ms?, version? }   how the last answer went, for the app

import { execFile, spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { crewPath } from '../../plugin/lib/home.mjs';
import { baseRole } from './models.mjs';
import { readJson, writeJson } from './state.mjs';

const bin = () => process.env.CREW_CLAUDE || 'claude';
export const claudeFile = () => crewPath('claude.json');
const note = (rec) => {
  try {
    writeJson(claudeFile(), { ...rec, at: new Date().toISOString() });
  } catch {
    // only the app's status line misses it
  }
};
/** How the last question to Claude went: { ok, at, error? }, or null when none was asked yet. */
export const lastClaude = () => readJson(claudeFile(), null);

const oneLine = (s, n = 300) => String(s || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\s+/g, ' ').trim().slice(0, n);

/** Claude answered, but its safety check refused the text: the connection is fine, and asking the same again changes nothing. */
export const REFUSED = 'Claude’s safety check refused this one. It sometimes does that with harmless text; asking the same again will not change it.';
export const refused = (text) => /safeguards flagged|violate our usage policy|can'?t help with this\. Start a new session|\/legal\/aup|\[?general_harms\]?/i.test(String(text || ''));

/** Why a `claude -p` failed, in one line. */
export function whyFailed({ result = null, stderr = '', code = null, signal = null, error = null, timeoutMin = null } = {}) {
  if (timeoutMin) return `Claude did not finish within ${timeoutMin} min`;
  if (error?.code === 'ENOENT') return 'the claude command was not found (install Claude Code, or start crew from a terminal where `claude` works)';
  if (error) return `claude did not start: ${oneLine(error.message)}`;
  const said = oneLine(typeof result?.result === 'string' && result.result ? result.result : result?.subtype && result.subtype !== 'success' ? result.subtype.replaceAll('_', ' ') : '') || oneLine(String(stderr).trim().split('\n').slice(-3).join(' '));
  if (!said) return `claude stopped without an answer (${signal || `exit ${code}`})`;
  if (refused(said)) return REFUSED;
  const signIn = /authenticat|not (logged|signed) in|isn't signed in|\/login|invalid api key|oauth|\b401\b/i.test(said);
  return `${/^claude\b/i.test(said) ? '' : 'Claude: '}${said}${signIn ? ' (run `claude` in a terminal and sign in)' : ''}`;
}

const tail = (p) => String(p || '').split('/').slice(-2).join('/');
/** One tool call in words, for the progress line. */
export function saying(name, input = {}) {
  if (name === 'Read') return `reading ${tail(input.file_path)}`;
  if (/^(Edit|MultiEdit|NotebookEdit)$/.test(name)) return `editing ${tail(input.file_path || input.notebook_path)}`;
  if (name === 'Write') return `writing ${tail(input.file_path)}`;
  if (name === 'TodoWrite' || name.startsWith('Task') && name !== 'Task') return 'planning its steps';
  if (name === 'WebFetch' || name === 'WebSearch') return 'looking something up on the web';
  if (name === 'Grep') return `searching for “${oneLine(input.pattern, 40)}”`;
  if (name === 'Glob') return `looking for ${oneLine(input.pattern, 50)}`;
  if (name === 'Bash') return oneLine(input.description, 70) || 'running a command';
  if (name === 'Task' || name === 'Agent') return `sent a helper: ${oneLine(input.description, 50)}`;
  return 'working';
}

/**
 * Follows the event stream. Progress: { step: 'start'|'read'|'write', now, looks, wrote }: what it is
 * at, how many times it looked something up, how many `count` items (units) it has written so far.
 */
export function follower(onProgress = () => {}, { count = /"scope"\s*:/g } = {}) {
  const p = { step: 'start', now: 'starting a Claude session', looks: 0, wrote: 0 };
  let answer = '';
  let writing = false;
  const tell = (patch) => {
    const was = JSON.stringify(p);
    Object.assign(p, patch);
    if (JSON.stringify(p) !== was) onProgress({ ...p });
  };
  return (ev) => {
    if (ev.type === 'system' && ev.subtype === 'init') tell({ step: 'read', now: 'reading' });
    if (ev.parent_tool_use_id) return; // a helper's own steps
    const s = ev.type === 'stream_event' ? ev.event : null;
    if (s?.type === 'content_block_start') {
      writing = s.content_block?.type === 'tool_use' && s.content_block.name === 'StructuredOutput';
      if (writing) {
        answer = '';
        tell({ step: 'write', now: 'writing the answer', wrote: 0 });
      }
    } else if (writing && s?.type === 'content_block_delta' && s.delta?.type === 'input_json_delta') {
      answer += s.delta.partial_json || '';
      tell({ wrote: (answer.match(count) || []).length });
    }
    if (ev.type === 'assistant') {
      for (const b of ev.message?.content || []) {
        if (b.type !== 'tool_use') continue;
        if (b.name === 'StructuredOutput') tell({ step: 'write', now: 'writing the answer', wrote: (JSON.stringify(b.input || {}).match(count) || []).length });
        else tell({ step: 'read', now: saying(b.name, b.input), looks: p.looks + 1 });
      }
    }
  };
}

// a question whose prompt holds all it needs: no tools, MCP servers, hooks or plugins to start first
const BARE = ['--tools', '', '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence'];

/**
 * Asks Claude and resolves with everything it printed (planner.mjs parseOutput takes the answer out of
 * it: the last line is the same `result` object `--output-format json` prints). Rejects with whyFailed().
 * `plain`: it only gets to see the prompt (quick); else it may read the repo at `cwd`.
 */
export function askClaude({ prompt, schema = null, model, effort, cwd, timeoutMin = 30, claude = bin(), onProgress, count, plain: bare = false }) {
  const args = ['-p', prompt, ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []), ...(bare ? BARE : ['--permission-mode', 'plan']), '--output-format', 'stream-json', '--verbose', '--include-partial-messages', ...(schema ? ['--json-schema', JSON.stringify(schema)] : [])];
  const env = { ...process.env, CREW_PLANNER: '1' };
  if (bare) env.MAX_THINKING_TOKENS = '0'; // a short retelling needs no long thought
  delete env.CREW_JOB; // that job is this process, not whatever Claude runs
  return new Promise((done, fail) => {
    const follow = follower(onProgress, count ? { count } : {});
    let stderr = '';
    let rest = '';
    let plain = ''; // lines that are no events (an older claude, a wrapper)
    let result = null;
    let timedOut = false;
    const finish = (err) => {
      clearTimeout(timer);
      if (!err) {
        note({ ok: true });
        return done(result ? JSON.stringify(result) : plain);
      }
      note(err === REFUSED ? { ok: true } : { ok: false, error: err });
      fail(Object.assign(new Error(err), { claude: true }));
    };
    const line = (l) => {
      if (!l.trim()) return;
      let ev = null;
      try {
        ev = JSON.parse(l);
      } catch {
        // not an event
      }
      if (!ev || typeof ev !== 'object' || !ev.type) return void (plain += `${l}\n`);
      if (ev.type === 'result') result = ev;
      else follow(ev);
    };
    const child = spawn(claude, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000).unref();
    }, timeoutMin * 60_000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      const lines = (rest + d).split('\n');
      rest = lines.pop();
      lines.forEach(line);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-4000)));
    child.on('error', (error) => finish(whyFailed({ error })));
    child.on('close', (code, signal) => {
      line(rest);
      if (timedOut) return finish(whyFailed({ timeoutMin }));
      if (code !== 0 || result?.is_error) return finish(whyFailed({ result: result || { result: plain }, stderr, code, signal }));
      finish(null);
    });
  });
}

/** A real, tiny question to Claude: { ok, ms, version, model, error }. The app's connection check. */
export async function checkClaude({ claude = bin() } = {}) {
  const version = await new Promise((r) => execFile(claude, ['--version'], { timeout: 20_000 }, (e, out) => r(e ? null : String(out).match(/\d+\.\d+\.\d+/)?.[0] || null)));
  const { model } = baseRole('away');
  const t = Date.now();
  let error = null;
  try {
    await askClaude({ prompt: 'Reply with the single word: ready', model, cwd: homedir(), timeoutMin: 2, claude, plain: true });
  } catch (e) {
    error = e.message;
  }
  const res = { ok: !error, ms: Date.now() - t, version, model, ...(error ? { error } : {}) };
  note(res);
  return res;
}
