// "While you were away": what happened since you last looked, from the feed, the queues and the running
// sessions (gathered by code), told in a few lines by Haiku. Asked only when you click.
//   ~/.crew/seen.json  { last, from? }   when the app was last looked at, and since when you were gone

import { homedir } from 'node:os';
import { crewPath } from '../../plugin/lib/home.mjs';
import { askClaude } from './claude.mjs';
import { baseRole } from './models.mjs';
import { parseOutput } from './planner.mjs';
import { about, unitNow } from './sessions.mjs';
import { activeRun, readFeed, readJson, readQueue, repos as listRepos, writeJson } from './state.mjs';

const seenFile = () => crewPath('seen.json');
export const AWAY_MIN = 20;

/** The page is open and looked at now. Returns since when you were away, or null. */
export function lookedAt(now = Date.now()) {
  const s = readJson(seenFile(), {}) || {};
  const gap = now - (Date.parse(s.last) || now);
  if (gap >= AWAY_MIN * 60_000) s.from = s.from || s.last;
  if (!s.last || gap >= 60_000) writeJson(seenFile(), { ...s, last: new Date(now).toISOString() });
  return s.from || null;
}
export const caughtUp = () => writeJson(seenFile(), { last: new Date().toISOString() });

const hm = (at) => new Date(at).toTimeString().slice(0, 5);

export function awayFacts(since, { repos = listRepos(), feed = readFeed(400) } = {}) {
  const t = Date.parse(since);
  const after = (x) => Date.parse(x) >= t;
  const run = activeRun();
  return {
    since: hm(since),
    now: hm(Date.now()),
    run: run ? { newWorkUntil: hm(run.stopLaunchAt), testsGreenBy: hm(run.greenBy), paused: Boolean(run.paused) } : null,
    projects: repos
      .map((r) => {
        const us = readQueue(r.name).units;
        const ended = us.filter((u) => u.endedAt && after(u.endedAt));
        const say = (u) => ({ what: String(u.scope || u.id).slice(0, 160) });
        return {
          name: r.name,
          landed: ended.filter((u) => u.state === 'landed').slice(-25).map(say),
          didNotLand: ended.filter((u) => ['blocked', 'stalled', 'failed', 'skipped'].includes(u.state)).slice(-15).map((u) => ({ ...say(u), reason: u.result, triedAgain: Boolean(u.fixedBy) })),
          runningNow: us.filter((u) => u.state === 'running').map((u) => ({ ...say(u), about: about(u), since: hm(u.startedAt), rightNow: unitNow(r, u) })),
          queued: us.filter((u) => u.state === 'queued').length,
        };
      })
      .filter((p) => p.landed.length || p.didNotLand.length || p.runningNow.length || p.queued),
    feed: feed.filter((f) => after(f.at) && !/^(quiet|[\w-]+: \d+ (running|queued))/.test(f.text)).slice(-40).map((f) => `${hm(f.at)} ${f.level === 'info' ? '' : `${f.level} `}${f.text.slice(0, 180)}`),
  };
}

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['headline', 'points'],
  properties: {
    headline: { type: 'string', description: 'one sentence, at most 18 words: the most important thing that happened' },
    points: {
      type: 'array',
      maxItems: 6,
      items: { type: 'object', additionalProperties: false, required: ['kind', 'text'], properties: { kind: { type: 'string', enum: ['landed', 'running', 'stuck', 'tests', 'you'], description: 'you: something only the person can decide or do' }, project: { type: 'string' }, text: { type: 'string', description: 'one plain sentence, at most 22 words: the gist, not a list of everything' } } },
    },
  },
};

export async function tellAway(since, { claude, facts = awayFacts(since) } = {}) {
  if (!facts.projects.length && !facts.feed.length) return { since, headline: 'Nothing happened while you were away.', points: [] };
  const { model } = baseRole('away');
  const prompt = [
    'Someone who runs coding agents on their projects was away and wants to know what happened. Tell them from the facts below, like a colleague who kept an eye on things: plain words, what it means for the project rather than ids, branch names or commit hashes. Keep it short: at most one `landed` point per project, and group the rest the same way. Say what landed, what is being worked on right now, what got stuck and why, how the tests stand, and what (if anything) needs them. Claim nothing the facts do not say; times are local.',
    '',
    JSON.stringify(facts),
    '',
    'Use no tools. Reply only with the structured output.',
  ].join('\n');
  const out = parseOutput(await askClaude({ prompt, schema: SCHEMA, model, effort: 'low', cwd: homedir(), timeoutMin: 3, claude, plain: true }), 'headline');
  return { since, headline: String(out.headline), points: (out.points || []).slice(0, 6) };
}
