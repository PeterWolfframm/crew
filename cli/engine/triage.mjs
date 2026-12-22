// What to do with the units that did not land (the app's "What should I do?"). Two passes:
//   facts()   by code, free: is its work in the lane after all, did a later unit do it, is the lane it
//             was to repair long gone, did it leave commits or loose files, what did it say at the end,
//             was it refused a permission? Each unit gets a cause and a suggestion.
//   askTriage() one read-only Claude pass that checks those suggestions against the code in the lane.
// Nothing is changed here: the app applies what you click.
//   ~/.crew/triage/<repo>.json  { at, summary, units: { <id>: { verdict, why, action, ended } } }   Claude's last answer

import { join } from 'node:path';
import { dirtyFiles, isAncestor, readState, repo as repoOf, rev, tryGit } from '../../plugin/lib/lanes/core.mjs';
import { readStatus } from '../../plugin/lib/lanes/gate.mjs';
import { crewPath } from '../../plugin/lib/home.mjs';
import { askClaude, refused } from './claude.mjs';
import { asJob } from './jobs.mjs';
import { role, saverMode } from './models.mjs';
import { parseOutput } from './planner.mjs';
import { unitSession } from './sessions.mjs';
import { readJson, readQueue, updateQueue, writeJson } from './state.mjs';
import { isAntigravityOnly, worktreeName } from './units.mjs';

export const STUCK = ['blocked', 'stalled', 'failed'];
export const stuckUnits = (units) => units.filter((u) => STUCK.includes(u.state) && !u.fixedBy && !isAntigravityOnly(u));
export const triageFile = (name) => crewPath('triage', `${name}.json`);

const NOTHING = /\b(already (landed|done|fixed|finished|committed|exists?|implemented|resolves|(in|on) (the |this )?`?(lane|place|branch|dev\d*|main)|green|passes|present|complete)|(made|there are) no changes|changed nothing|committed nothing|nothing (left |more )?to (do|commit|fix|land|change)|no (code |file )?(changes?|commit|fix) (is |are |was |were )?(needed|necessary|required))\b/i;
/** The work a unit's id stands for, without its try number: cda-w1-x-3 and cda-w1-x-fix are tries of cda-w1-x. */
export const stem = (id) => {
  let s = id;
  for (let was = null; was !== s; ) {
    was = s;
    s = s.replace(/-(r?\d{1,2}|fix|land|retry|finish)$/, '');
  }
  return s.replace(/^((?:[a-z]+-)?[a-z]+\d+)[a-z]-/, '$1-'); // nf-u14b-x is another try of nf-u14-x (if it reads alike)
};

const words = (s) => new Set(String(s || '').toLowerCase().match(/[a-z][\w-]{3,}/g) || []);
const alike = (a, b) => {
  const [x, y] = [words(a), words(b)];
  const both = [...x].filter((w) => y.has(w)).length;
  return both >= 0.4 * Math.min(x.size, y.size);
};
const escaped = (id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** The text says that it does `id` again ("Re-run of the blocked x", "Retry the stalled x"), not just that it knows of it. */
const redoes = (text, id, verbs) => new RegExp(`\\b(${verbs})\\b[^.:;]{0,60}?(?<![\\w-])(worktree-)?${escaped(id)}(?![\\w-])`, 'i').test(String(text || ''));
const IN_SCOPE = 're-?run of|retry|redo|finish|bring|replaces|takes over|(second|third|fourth|fifth) (run|try) of';
const IN_BRIEF = 're-?run of|retry of|redo of|replaces|takes over';

/** Later units that did the same work again: the same name and much the same words, or saying that they retry it. */
export function laterTries(u, units) {
  const at = Date.parse(u.endedAt) || 0;
  const plain = u.kind !== 'fix' && stem(u.id).includes('-');
  return units.filter((x) => x !== u && x.state !== 'dropped' && (Date.parse(x.addedAt || x.startedAt) || 0) >= at - 60_000 && ((plain && x.kind !== 'fix' && stem(x.id) === stem(u.id) && alike(x.scope, u.scope)) || x.fixOf === u.id || redoes(x.scope, u.id, IN_SCOPE) || redoes(x.brief, u.id, IN_BRIEF)));
}

/** What ended a session from outside, if anything did: Claude's safety check or an API error (its last words say so). */
export const endedBy = (session) => (refused(session?.last) ? 'flagged' : /^API Error/i.test(session?.last || '') ? 'connection' : null);

/** One unit's cause and suggestion from plain evidence. Pure. */
export function judge(u, ev) {
  const s = (cause, why, action) => ({ cause, why, action });
  const { later = [], lane = null, laneGone = null, inLane = null, ahead = 0, dirty = 0, session = null } = ev;
  if (inLane) return s('landed', `Its work is in ${inLane} after all.`, 'dismiss');
  const done = later.find((x) => x.state === 'landed');
  if (done) return s('replaced', `${done.id} did this work later and landed.`, 'dismiss');
  const open = later.find((x) => ['queued', 'running'].includes(x.state));
  if (open) return s('replaced', `${open.id} is doing this work again (${open.state}).`, 'dismiss');
  if (u.kind === 'fix' && laneGone) return s('outdated', `It was to repair ${lane}, and ${laneGone}. Nothing left to repair there.`, 'dismiss');
  if (later.length) return s('replaced', `An older try: ${later.at(-1).id} tried the same work again. Only that one still matters.`, 'dismiss');
  const r = String(u.result || '');
  const stopped = endedBy(session) === 'flagged';
  if (ahead > 0 && !dirty && /conflict/.test(r)) return s('conflict', 'Its work is committed, but others changed the same code since. A new try can merge it.', 'finish');
  if (ahead > 0 && /build-failed|test-failed|guard-failed/.test(r)) return s('checks', `Its work is committed, but the checks refused it: ${r.replace(/^.*?land /, '').slice(0, 140)}.`, 'finish');
  if (ahead > 0 && !dirty) return s('unlanded', `It has ${ahead} commit${ahead === 1 ? '' : 's'} that never landed.`, 'land');
  if (dirty || ahead > 0) return s('loose', `It stopped with ${dirty || 'some'} changed file${dirty === 1 ? '' : 's'} not committed. They are still in its folder; a new try can pick them up.`, 'finish');
  if (stopped) return s('flagged', 'Claude’s safety check stopped it in the middle of the work. That happens with harmless work too. Nothing was saved.', 'retry');
  if (session?.last && NOTHING.test(session.last)) return s('nothing', 'It looked and found the work already there, so there was nothing to commit.', 'dismiss');
  if (/^API Error/i.test(session?.last || '')) return s('connection', `The connection to Claude broke off: ${session.last.slice(0, 120)}`, 'retry');
  if (/\b(waiting (for|on)|i'?ll (continue|carry on|wait)|once (it|that|the \w+) (is|has|reports|finish))/i.test((session?.last || '').slice(-400))) return s('waited', 'It ended its turn while it waited for something it had started, and was never woken up.', 'retry');
  if (session?.denied?.length) return s('permission', `It was refused a permission: ${session.denied.at(-1)}`, 'retry');
  if (/^waiting: .*permission/i.test(r)) return s('permission', 'It stopped at a permission prompt that nobody could answer.', 'retry');
  if (/^waiting/.test(r)) return s('question', 'It asked a question, and nobody was there to answer.', 'retry');
  if (/budget/.test(r)) return s('time', 'It ran out of time before it committed anything.', 'retry');
  if (/^launch failed/.test(r) || u.state === 'failed') return s('crash', `Its session did not start or crashed${r ? `: ${r.slice(0, 120)}` : ''}.`, 'retry');
  if (/reverted twice/.test(r)) return s('reverted', 'It broke the tests twice and was taken back out both times. It needs a different approach.', 'rewrite');
  if (/uncommitted file/.test(r)) return s('loose', `It left ${r.match(/\d+/)?.[0] || 'some'} changed files without saving them, and its folder is gone since.`, 'retry');
  if (/build-failed|test-failed|guard-failed|conflict/.test(r)) return s('checks', `It was refused when it tried to land: ${r.replace(/^land /, '').slice(0, 160)}.`, 'retry');
  if (/without a commit/.test(r)) return s('empty', 'Its session ended without saving any work.', 'retry');
  return s('other', r || 'No reason was recorded.', 'retry');
}

/**
 * Tries before a retry turns into a rewrite: flagged 2, others 3; with the token saver on (smart or
 * strict, also smart by itself at 80% weekly usage) flagged 1, others 2. Claude's check of the stuck
 * units (askTriage) never starts by itself: only /api/triage and `crew triage --ask` start it.
 */
export const retryCap = (cause, saver = 'off') => (cause === 'flagged' ? 2 : 3) - (saver === 'smart' || saver === 'strict' ? 1 : 0);
const saverNow = () => saverMode(readJson(crewPath('settings.json'), {})?.saver, readJson(crewPath('usage.json'), null)).effective;

/** Evidence and code's judgement for every stuck unit of a repo, newest first. */
export function facts(r) {
  const saver = saverNow();
  const units = readQueue(r.name).units;
  const state = readState(r.path);
  const gates = readStatus(repoOf(r.path).gate).lanes;
  const targets = [...new Set([state.land, state.stabilize?.lane, 'main'])].filter(Boolean);
  // how often this work was tried: the runs of the same name that read alike, this one included
  const tries = (u) => (u.kind === 'fix' || !stem(u.id).includes('-') ? 1 : units.filter((x) => x === u || (x.kind !== 'fix' && x.startedAt && stem(x.id) === stem(u.id) && alike(x.scope, u.scope))).length);
  const rows = stuckUnits(units)
    .map((u) => {
      const branch = `worktree-${worktreeName(u)}`;
      const tip = rev(r.path, `refs/heads/${branch}`);
      const ahead = tip && u.base ? Number(tryGit(r.path, 'rev-list', '--count', `${u.base}..${tip}`) || 0) : 0;
      let dirty = 0;
      try {
        dirty = tip ? dirtyFiles(join(r.path, '.claude', 'worktrees', worktreeName(u))).length : 0;
      } catch {
        // its folder is gone
      }
      const lane = u.lane || String(u.scope || '').match(/red lane (\S+):/)?.[1] || null;
      const g = lane ? gates[lane] || {} : {};
      const laneGone = !lane ? null : (state.retired || []).includes(lane) ? 'that lane is finished with' : g.lastGreen && Date.parse(g.lastGreen.at) > (Date.parse(u.endedAt) || 0) ? 'its tests passed later' : null;
      const session = unitSession(r, u, { steps: 1 });
      const ev = { later: laterTries(u, units), lane, laneGone, inLane: ahead > 0 ? targets.find((t) => isAncestor(r.path, tip, `refs/heads/${t}`)) || null : null, ahead, dirty, session };
      return { id: u.id, scope: u.scope || u.id, kind: u.kind || null, state: u.state, result: u.result || null, endedAt: u.endedAt || null, plan: u.plan && u.plan !== 'auto' ? u.plan : null, tries: tries(u), ahead, dirty, last: session?.last?.slice(0, 700) || null, denied: session?.denied || [], ...judge(u, ev) };
    })
    .map((x) => (x.action === 'retry' && x.tries >= retryCap(x.cause, saver) ? { ...x, action: 'rewrite', why: `${x.why} That happened ${x.tries} times, so another try as it is will not help.` } : x))
    .sort((a, b) => (String(a.endedAt) < String(b.endedAt) ? 1 : -1));
  // Claude's safety check ended it: say so on the unit too, so the board shows it (older units never had the flag)
  const flag = new Set(rows.filter((x) => x.cause === 'flagged' && !units.find((u) => u.id === x.id)?.flagged).map((x) => x.id));
  if (flag.size) updateQueue(r.name, (q) => ({ ...q, units: q.units.map((u) => (flag.has(u.id) ? { ...u, flagged: true } : u)) }));
  return rows;
}

export const ACTIONS = ['dismiss', 'land', 'finish', 'retry', 'rewrite'];
export const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'units'],
  properties: {
    summary: { type: 'string', description: 'two or three plain sentences for the owner: what went wrong overall, and what to do first' },
    units: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'verdict', 'why', 'action'],
        properties: {
          id: { type: 'string' },
          verdict: { type: 'string', enum: ['landed', 'partly', 'missing', 'outdated'], description: 'is the work this unit was for in the lane today?' },
          why: { type: 'string', description: 'one or two plain sentences: what you found in the code (name the file or commit), and why it did not land' },
          action: { type: 'string', enum: ACTIONS },
        },
      },
    },
  },
};

export function triagePrompt({ repoName, lane, rows, laneLog }) {
  return [
    `You look through the units of crew (it runs coding agents on the repo ${repoName}) that ended without landing, for the person who owns the project. Work lands in the lane \`${lane}\`. For each unit find out whether the work it was for is in \`${lane}\` today, and say what to do with it.`,
    '',
    'Each entry has what code already worked out (`cause`, `why`, `action`), how often it was tried, and the last words of its session (`last`). Check that against the code: `git grep` or `git show` in the lane for the names in its scope, `git log --oneline` for a commit that did it. Do not trust a unit\'s own claim. Units that are only an older try, or a repair of a lane that is gone, need no look.',
    '',
    'action:',
    '- dismiss: the work is in the lane, or is no longer wanted',
    '- land: its own commits are good as they are and only need landing',
    '- finish: it left commits or files worth keeping; a new try starts from them',
    '- retry: the work is missing and the unit is fine as written',
    '- rewrite: the work is missing and the unit as written will fail again (tried three times, too large, its plan is out of date): it needs a new plan',
    '',
    'Write for someone who does not read the code every day: plain words, short sentences, no ids of other units unless needed.',
    '',
    `Units: ${JSON.stringify(rows)}`,
    '',
    `The lane's last 60 lands:\n${laneLog || '(none)'}`,
    '',
    'Change nothing. Reply only with the structured output: every unit exactly once.',
  ].join('\n');
}

/** Claude's check of the stuck units of `r`, saved for the app. */
export async function askTriage(r, { claude, timeoutMin = 20 } = {}) {
  return asJob({ kind: 'triage', what: 'checking what did not land', repo: r.name }, async (onProgress) => {
    const rows = facts(r);
    if (!rows.length) return { summary: 'Nothing is stuck.', units: 0 };
    const lane = readState(r.path).land;
    const { model, effort } = role('triage', r.path);
    const slim = rows.map(({ id, scope, cause, why, action, tries, ahead, dirty, last, plan }) => ({ id, scope, cause, why, action, tries, commits: ahead, looseFiles: dirty, ...(['replaced', 'outdated', 'landed'].includes(cause) ? {} : { last: last?.slice(0, 500), plan }) }));
    const laneLog = tryGit(r.path, 'log', '--first-parent', '--oneline', '-60', `refs/heads/${lane}`) || '';
    const out = parseOutput(await askClaude({ prompt: triagePrompt({ repoName: r.name, lane, rows: slim, laneLog }), schema: SCHEMA, model, effort, cwd: r.path, timeoutMin, claude, onProgress, count: /"verdict"\s*:/g }));
    const by = new Map(rows.map((x) => [x.id, x]));
    const units = {};
    for (const x of out.units || []) if (by.has(x?.id) && ACTIONS.includes(x.action)) units[x.id] = { verdict: x.verdict, why: String(x.why || '').slice(0, 500), action: x.action, ended: by.get(x.id).endedAt };
    writeJson(triageFile(r.name), { at: new Date().toISOString(), lane, summary: String(out.summary || '').slice(0, 900), units });
    return { summary: out.summary, units: Object.keys(units).length };
  });
}

/** What the app shows: code's facts, with Claude's word over them where it has looked since the unit ended. */
export function triage(r) {
  const said = readJson(triageFile(r.name), null);
  const rows = facts(r).map((x) => {
    const c = said?.units?.[x.id];
    return c && c.ended === x.endedAt ? { ...x, why: c.why, action: c.action === 'land' && !x.ahead ? 'retry' : c.action, verdict: c.verdict, checked: true } : x;
  });
  return { repo: r.name, rows, asked: said ? { at: said.at, summary: said.summary } : null };
}

/** Another try of a stuck unit that knows how the last one ended (and where its loose work is). */
export function tryAgain(r, id) {
  const x = facts(r).find((f) => f.id === id);
  if (!x) throw new Error(`${id} is not stuck`);
  const u = readQueue(r.name).units.find((y) => y.id === id);
  const left = x.ahead ? `Its ${x.ahead} commit(s) are on \`worktree-${worktreeName(u)}\`: \`git merge\` that branch first and go on from there.` : x.dirty ? `It left ${x.dirty} uncommitted file(s) in \`${join(r.path, '.claude', 'worktrees', worktreeName(u))}\`: read them there (\`git -C <that folder> diff\`, \`status\`), take over what is good, and do not edit that folder.` : null;
  const extra = [`This is another try. The last one did not land: ${x.why}`, left, x.denied.length ? `It was refused: ${x.denied.slice(-3).join(' · ')}. Use another way that needs no approval.` : null, 'Commit as soon as something works, even if it is only part of it: a session that ends without a commit is lost.'].filter(Boolean).join(' ');
  updateQueue(r.name, (q) => ({ ...q, units: q.units.map((y) => (y.id === id ? { ...y, state: 'queued', result: null, agent: null, startedAt: null, endedAt: null, landTries: 0, nudges: undefined, nudgedAt: undefined, stoppedBy: undefined, fixedBy: undefined, flagged: undefined, after: [], extra } : y)) }));
  return `${id} is queued again`;
}
