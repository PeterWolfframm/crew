// Green first (test mode): a repo picked for it gets its lane tested before anything else, holds
// every new unit until the lane head is green, and gets a watch every WATCH_MIN minutes: one cheap
// read-only `claude -p` that reads the test status, the runner log and the live output, and says
// whether the tests are getting anywhere. The verdict is only advice: code checks every action
// before it acts (retest only while nothing runs, at most MAX_FIXES fix units, give up only after
// three watches). Once the head is green the hold lifts for the rest of the run and the queue,
// plans and auto units start.
//
//   run.greenFirst  [repo]               picked on the start screen (the tick reads it)
//   run.greenAt     { repo: iso }        when the hold lifted (the tick writes it)
//   watch.json      { run, repos: { repo: { at, verdict, why, action, n, fixes, gaveUp } } }

import { readFileSync } from 'node:fs';
import { readState, repo as repoOf, rev } from '../../plugin/lib/lanes/core.mjs';
import { readStatus } from '../../plugin/lib/lanes/gate.mjs';
import { readRunner, testsPaused } from '../../plugin/lib/runner-status.mjs';
import { crewPath } from '../../plugin/lib/home.mjs';
import { stabilizing } from '../../plugin/lib/lanes/stabilize.mjs';

const isStabilizing = (r) => {
  try {
    return Boolean(r.path && stabilizing(readState(r.path)));
  } catch {
    return false;
  }
};
import { askClaude } from './claude.mjs';
import { role } from './models.mjs';
import { fixPrompt } from './prompt.mjs';
import { day, file, hhmm, readJson, requestTest, update, updateQueue } from './state.mjs';

export const WATCH_MIN = 15;
export const MAX_FIXES = 3;

/** green · red · testing · untested, for the lane head. */
export function greenState(head, g = {}) {
  if (!head) return 'untested';
  if (g.lastGreen?.sha === head) return 'green';
  if (g.running?.sha === head) return 'testing';
  if (g.lastRun?.sha === head) return g.lastRun.ok ? 'green' : 'red';
  if (g.lastRed?.sha === head) return 'red';
  return 'untested';
}

export const readWatch = (runId) => {
  const w = readJson(file.watch(), null);
  return w?.run === runId ? w.repos || {} : {};
};
export const noteWatch = (runId, name, patch) =>
  update(file.watch(), null, (w) => {
    const repos = w?.run === runId ? w.repos || {} : {};
    return { run: runId, repos: { ...repos, [name]: { ...(repos[name] || {}), ...patch } } };
  });

/** Whether `name` still holds its units: picked for green first, not green yet, not given up. */
export const holding = (run, name, watchRec) => Boolean(run.greenFirst?.includes(name) && !run.greenAt?.[name] && !watchRec?.gaveUp);

/** Green-first repos due a watch: holding, the run started WATCH_MIN ago, the last watch as long ago, none running. */
export function watchDue({ run, repos, watch = {}, busy = new Set(), now = new Date(), everyMin = WATCH_MIN }) {
  if (!run || run.endedAt) return [];
  const since = (iso) => (now.getTime() - Date.parse(iso)) / 60_000;
  // a stabilizing repo has its own fix loop (frozen lane, reverts, pinned fix units): no watch
  return repos.filter((r) => holding(run, r.name, watch[r.name]) && !testsPaused(r.name) && !busy.has(r.name) && !isStabilizing(r) && since(watch[r.name]?.at || run.startedAt) >= everyMin);
}

export const WATCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'why', 'action'],
  properties: {
    verdict: { type: 'string', enum: ['progressing', 'stuck', 'failing', 'green'] },
    why: { type: 'string', description: 'one or two sentences, from the evidence above' },
    action: { type: 'string', enum: ['wait', 'retest', 'fix', 'give-up'] },
    focus: { type: 'string', description: 'with fix: the failing test or cause the fix unit should start from' },
  },
};

const tailOf = (s, n) => String(s || '').split('\n').slice(-n).join('\n');

/** What the watch sees, gathered by code. */
export function watchContext(r, { now = new Date(), watchRec = {}, queue = { units: [] } } = {}) {
  const lane = readState(r.path).land;
  const head = rev(r.path, `refs/heads/${lane}`);
  const { gate } = repoOf(r.path);
  const g = readStatus(gate).lanes[lane] || {};
  const runner = readRunner() || { alive: false, current: null };
  const live = readJson(file.live(r.name), null);
  let redTail = '';
  if (g.lastRed?.sha) {
    const rec = readJson(`${gate}/runs/${g.lastRed.sha}.json`, null);
    redTail = tailOf(rec?.stages?.find((s) => s.name === g.lastRed.stage)?.tail, 60);
  }
  let log = '';
  try {
    log = readFileSync(crewPath('runner', 'runner.log'), 'utf8').split('\n').filter((l) => l.includes(r.name)).slice(-20).join('\n');
  } catch {
    // no log yet
  }
  const fixes = queue.units.filter((u) => u.kind === 'fix' && u.greenFirst).map((u) => ({ id: u.id, state: u.state, result: u.result }));
  return { repo: r.name, lane, head, state: greenState(head, g), gate: g, runner: { alive: runner.alive, current: runner.current }, live: live && { age: Math.round((now.getTime() - Date.parse(live.at)) / 60_000), tail: tailOf(live.tail, 40) }, redTail, log, fixes, previous: watchRec.history || [], stages: (r.project.checks?.gate || []).map((c) => `${c.name} (timeout ${c.timeoutMin || 20} min)`) };
}

export function watchPrompt(ctx) {
  return [
    `You watch the tests of the repo ${ctx.repo} for crew. The goal of this run: its lane \`${ctx.lane}\` turns green (every gate stage passes on the lane head) before any new work starts. A background runner runs the gate; it times a stage out by itself and bisects a red to the land that broke it.`,
    `Judge from the evidence below whether the tests are getting anywhere, and pick one action:`,
    '- wait: tests are running and moving (output is fresh, stages advance), or a fix unit is still working',
    '- retest: nothing is running and the head is untested or the last run was inconclusive (a timeout or an environment problem)',
    '- fix: the head is red with a real failure (a test, a build error) and no fix unit is open; say in `focus` where the fix should start',
    '- give-up: three or more watches saw no progress and fixes did not help; new work then starts on a lane that is not green',
    'verdict green only when the gate status shows the head green.',
    '',
    `Gate stages: ${ctx.stages.join(', ') || '(none)'}`,
    `Lane head: ${ctx.head?.slice(0, 9) || '-'} · state: ${ctx.state}`,
    `Gate status of the lane: ${JSON.stringify(ctx.gate)}`,
    `Runner: ${JSON.stringify(ctx.runner)}`,
    ctx.live ? `Live output of the running stage (${ctx.live.age} min old):\n\`\`\`\n${ctx.live.tail}\n\`\`\`` : 'No live output.',
    ctx.redTail ? `Output of the failing stage at the last red:\n\`\`\`\n${ctx.redTail}\n\`\`\`` : '',
    `Runner log for this repo:\n\`\`\`\n${ctx.log || '(empty)'}\n\`\`\``,
    `Fix units so far: ${JSON.stringify(ctx.fixes)}`,
    `Earlier watches: ${JSON.stringify(ctx.previous)}`,
    '',
    'Change nothing. Reply only with the structured output.',
  ]
    .filter(Boolean)
    .join('\n');
}

/** The verdict as code allows it: { action, note } (an action the evidence does not permit becomes wait). */
export function vetVerdict(v, ctx, { n = 0 } = {}) {
  const busy = ctx.runner.current?.repo === ctx.repo || ctx.state === 'testing';
  const openFix = ctx.fixes.some((f) => ['queued', 'running'].includes(f.state));
  const why = (s) => ({ action: 'wait', note: `${v.action} refused: ${s}` });
  if (ctx.state === 'green') return { action: 'green', note: null };
  switch (v.action) {
    case 'retest':
      return busy ? why('a test is running') : { action: 'retest', note: null };
    case 'fix':
      if (ctx.state !== 'red' || !ctx.gate.lastRed) return why('the head is not red');
      if (openFix) return why('a fix unit is open');
      if (ctx.fixes.length >= MAX_FIXES) return why(`${MAX_FIXES} fix units already`);
      return { action: 'fix', note: null };
    case 'give-up':
      return n + 1 >= 3 ? { action: 'give-up', note: null } : why('fewer than three watches');
    default:
      return { action: 'wait', note: null };
  }
}

/** A green-first fix unit for the red head (no bisect needed: the lane may never have been green). */
export function greenFixUnit(r, ctx, focus, now = new Date()) {
  const id = `green-fix-${day(now)}-${hhmm(now).replace(':', '')}`;
  const { model, effort } = role('fix', r.path);
  const red = { sha: ctx.gate.lastRed.sha, stage: ctx.gate.lastRed.stage };
  const base = fixPrompt({ repoName: r.name, lane: ctx.lane, red, firstBad: ctx.gate.firstBad || null, branch: `worktree-${id}`, deadlineMin: 60 });
  return {
    id,
    kind: 'fix',
    greenFirst: true,
    scope: `make ${ctx.lane} green: ${red.stage}${focus ? ` (${focus.slice(0, 120)})` : ''}`,
    budgetMin: 60,
    model,
    effort,
    edits: [],
    after: [],
    locks: [],
    state: 'queued',
    prompt: `${base}\n\nThis run is green first: no other work starts until the lane is green, so a narrow, certain fix beats a broad one.${focus ? `\nThe watch says: ${focus}` : ''}`,
  };
}

/**
 * One watch of repo `r`: gather, ask, vet, act. Resolves { verdict, action, why, note }.
 * `ask(prompt, r)` returns the parsed verdict (default: claude -p with WATCH_SCHEMA).
 */
export async function watchOnce(r, { runId, queue, watchRec = {}, now = new Date(), ask = askWatch, dryRun = false }) {
  const ctx = watchContext(r, { now, watchRec, queue });
  const v = ctx.state === 'green' ? { verdict: 'green', why: 'the head is green', action: 'wait' } : await ask(watchPrompt(ctx), r);
  const n = watchRec.n || 0;
  const { action, note } = vetVerdict(v, ctx, { n });
  if (!dryRun) {
    if (action === 'retest') requestTest(r.name, { reason: 'green-first' });
    if (action === 'fix') updateQueue(r.name, (q) => (q.units.unshift(greenFixUnit(r, ctx, v.focus, now)), q));
  }
  const rec = { at: now.toISOString(), verdict: v.verdict, why: String(v.why || '').slice(0, 300), action, n: n + 1, history: [...(watchRec.history || []), { at: hhmm(now), verdict: v.verdict, action }].slice(-6), ...(action === 'give-up' ? { gaveUp: true } : {}) };
  noteWatch(runId, r.name, rec);
  return { verdict: v.verdict, action, why: rec.why, note };
}

export async function askWatch(prompt, r, { claude = process.env.CREW_CLAUDE || 'claude' } = {}) {
  const { model, effort } = role('watch', r.path);
  const stdout = await askClaude({ prompt, schema: WATCH_SCHEMA, model, effort, cwd: r.path, timeoutMin: 10, claude });
  const top = JSON.parse(stdout.trim());
  const out = top.structured_output || (typeof top.result === 'string' ? JSON.parse(top.result) : top);
  if (!WATCH_SCHEMA.properties.verdict.enum.includes(out?.verdict) || !WATCH_SCHEMA.properties.action.enum.includes(out?.action)) throw new Error(`watch: no verdict in ${String(stdout).slice(0, 160)}`);
  return out;
}
