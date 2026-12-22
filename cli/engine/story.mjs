// The Progress page: what happened, day by day. Code counts (from the feed, the same events the Activity
// page shows); Haiku only puts the days into words, and only when you press Update. A day that has not
// changed since it was told is not asked about again.
//   ~/.crew/story.json  { at, now: { headline, projects: [{ name, text }] }, days: { <YYYY-MM-DD>: { key, headline, points } } }

import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { crewPath } from '../../plugin/lib/home.mjs';
import { readState, repo as repoOf, runGit } from '../../plugin/lib/lanes/core.mjs';
import { readStatus } from '../../plugin/lib/lanes/gate.mjs';
import { fixLane } from '../../plugin/lib/lanes/stabilize.mjs';
import { testsPaused } from '../../plugin/lib/runner-status.mjs';
import { events } from '../ui/web/feed.js';
import { askClaude } from './claude.mjs';
import { readLanded } from './landed.mjs';
import { planTitle } from './match.mjs';
import { baseRole } from './models.mjs';
import { parseOutput } from './planner.mjs';
import { activeRun, day, readFeed, readJson, readQueue, repos as listRepos, writeJson } from './state.mjs';

export const DAYS = 21; // what the chart shows
export const TOLD = 7; // what an update puts into words
const BATCH = 3;
const storyFile = () => crewPath('story.json');

/** The last `days` days, oldest first: [{ day, projects: { <name>: { landed: [ids], stuck: [{id, why}], red: [text], main } } }]. */
export function storyDays({ days = DAYS, now = new Date(), names = listRepos().map((r) => r.name), feed = readFeed(100_000) } = {}) {
  const out = [];
  for (let i = days - 1; i >= 0; i--) out.push({ day: day(new Date(now.getFullYear(), now.getMonth(), now.getDate() - i, 12)), projects: {} });
  const at = new Map(out.map((d) => [d.day, d]));
  for (const f of feed) {
    const d = at.get(day(new Date(f.at)));
    if (!d) continue;
    for (const e of events(f, names)) {
      if (!e.repo || !names.includes(e.repo)) continue;
      const p = (d.projects[e.repo] ||= { landed: [], stuck: [], red: [], main: 0 });
      if (e.kind === 'landed') for (const u of e.units) if (!p.landed.includes(u)) p.landed.push(u);
      if (e.kind === 'stuck') for (const u of e.units) if (!p.stuck.some((x) => x.id === u)) p.stuck.push({ id: u, why: e.text });
      if (e.kind === 'red' && /^RED/.test(e.text)) p.red.push(e.text);
      if (e.kind === 'main' && /^release/i.test(e.text)) p.main++;
    }
  }
  // stuck in the morning and landed by the evening is landed
  for (const d of out) for (const p of Object.values(d.projects)) p.stuck = p.stuck.filter((x) => !p.landed.includes(x.id));
  return out;
}

const scopes = (names) => new Map(names.flatMap((n) => readQueue(n).units.map((u) => [`${n}/${u.id}`, String(u.about || u.scope || u.id)])));
const clip = (s, n) => (String(s).length > n ? `${String(s).slice(0, n)}…` : String(s));

/** A day as Haiku gets it, or null when nothing happened. */
export function dayFacts(d, what = new Map()) {
  const say = (name, id) => clip(what.get(`${name}/${id}`) || id.replaceAll('-', ' '), 140);
  const projects = Object.entries(d.projects)
    .filter(([, p]) => p.landed.length || p.stuck.length || p.red.length || p.main)
    .map(([name, p]) => ({
      name,
      landedCount: p.landed.length,
      landed: p.landed.slice(0, 25).map((id) => say(name, id)),
      didNotLandCount: p.stuck.length,
      didNotLand: p.stuck.slice(0, 8).map((x) => ({ what: say(name, x.id), why: clip(x.why, 120) })),
      testsTurnedRed: [...new Set(p.red)].slice(0, 5).map((x) => clip(x, 140)),
      releasedToMain: p.main > 0,
    }));
  return projects.length ? { day: d.day, projects } : null;
}
// the code's facts only: a unit renamed or cleared from the queue later is no news about an old day
const keyOf = (d) => createHash('sha1').update(JSON.stringify(d.projects)).digest('hex').slice(0, 12);

/** Where every project stands now, as facts. */
export function standing({ repos = listRepos() } = {}) {
  const run = activeRun();
  return {
    run: run ? (run.paused ? 'paused' : 'going') : 'none',
    projects: repos.map((r) => {
      const us = readQueue(r.name).units;
      let red = null;
      try {
        const g = readStatus(repoOf(r.path).gate).lanes[fixLane(readState(r.path))] || {};
        if (g.lastRed && !(g.lastGreen && g.lastGreen.at > g.lastRed.at)) red = { stage: g.lastRed.stage, failing: (g.lastRed.newFailures || g.lastRed.failures || []).length };
      } catch {
        // its lane is not readable now
      }
      return {
        name: r.name,
        runningNow: us.filter((u) => u.state === 'running').map((u) => clip(u.about || u.scope || u.id, 140)),
        queuedCount: us.filter((u) => u.state === 'queued').length,
        nextInQueue: us.filter((u) => u.state === 'queued').slice(0, 3).map((u) => clip(u.about || u.scope || u.id, 140)),
        didNotLandCount: us.filter((u) => ['blocked', 'stalled', 'failed'].includes(u.state)).length,
        testsOn: !r.gateOff && !testsPaused(r.name),
        redTest: red,
      };
    }),
  };
}

const RULES = 'Plain words for the person who owns these projects: what it means for the project, not ids, branch names or commit hashes. Claim nothing the facts do not say. The counts are shown beside your text already, so do not repeat them. Use no tools. Reply only with the structured output.';
const POINT = { type: 'object', additionalProperties: false, required: ['kind', 'project', 'text'], properties: { kind: { type: 'string', enum: ['landed', 'stuck', 'tests', 'main'], description: 'main: it was released' }, project: { type: 'string' }, text: { type: 'string', description: 'one plain sentence, at most 22 words: the gist' } } };
const DAYS_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['days'],
  properties: { days: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['day', 'headline', 'points'], properties: { day: { type: 'string' }, headline: { type: 'string', description: 'at most 12 words: what this day was about' }, points: { type: 'array', maxItems: 5, items: POINT } } } } },
};
const NOW_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['headline', 'projects'],
  properties: { headline: { type: 'string', description: 'one sentence, at most 18 words: where things stand' }, projects: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['name', 'text'], properties: { name: { type: 'string' }, text: { type: 'string', description: 'one or two short sentences: where it stands and what it waits for' } } } } },
};

/** A write-up that did not work: kept on the page until you dismiss it or the next one works. */
export function storyFailed(why, { refused = false, model = null } = {}) {
  writeJson(storyFile(), { ...readStory(), failed: { error: String(why).slice(0, 400), refused, model, at: new Date().toISOString() } });
}
export function storyDismiss() {
  const { failed, ...rest } = readStory();
  if (failed) writeJson(storyFile(), rest);
}

export const readStory = () => ({ at: null, now: null, days: {}, ...(readJson(storyFile(), {}) || {}) });

const stats = new Map(); // merge sha → { files, plus, minus }: a land never changes, so git is asked once
const statOf = (text) => {
  const n = (re) => Number(text.match(re)?.[1] || 0);
  return { files: n(/(\d+) files? changed/), plus: n(/(\d+) insertions?/), minus: n(/(\d+) deletions?/) };
};
/** What the lane's lands since `since` changed, each against the lane before it: one git call for all of them. */
function laneStats(path, lane, since) {
  const out = runGit(path, 'log', '--first-parent', '--diff-merges=first-parent', '--shortstat', '--format=%x1e%H', `--since=${since}`, `refs/heads/${lane}`, '--').out || '';
  for (const chunk of out.split('\x1e').filter(Boolean)) {
    const [sha, ...rest] = chunk.trim().split('\n');
    if (/^[0-9a-f]{40}$/.test(sha) && !stats.has(sha)) stats.set(sha, statOf(rest.join(' ')));
  }
}

/**
 * The units that landed, as the page lists them: title, what it is for, its plan, where it stands now (in main,
 * tested, waiting) and what it changed. `wanted`: { <repo>: Set(ids) }. Units git no longer shows keep their title.
 */
export function landedUnits(wanted, { repos = listRepos(), statDays = true } = {}) {
  const out = {};
  for (const r of repos) {
    const ids = wanted[r.name];
    if (!ids?.size) continue;
    const us = new Map(readQueue(r.name).units.map((u) => [u.id, u]));
    let lands = new Map();
    try {
      const got = readLanded(r, { all: true, cheap: true });
      lands = new Map(got.lands.filter((l) => l.unit && ids.has(l.unit)).map((l) => [l.unit, l]));
      // only the window the missing ones are in: after the first look a new land costs one short log
      const missing = [...lands.values()].filter((l) => !stats.has(l.sha)).map((l) => Date.parse(l.at)).filter(Number.isFinite);
      if (statDays && missing.length) laneStats(r.path, got.lane, new Date(Math.min(...missing) - 60_000).toISOString());
    } catch {
      // the lane is not readable now: titles only
    }
    out[r.name] = {};
    for (const id of ids) {
      const u = us.get(id);
      const l = lands.get(id);
      out[r.name][id] = {
        id,
        title: String(u?.scope || l?.title || id),
        ...(u?.about ? { about: clip(u.about, 240) } : {}),
        ...(u?.plan && u.plan !== 'auto' ? { plan: planTitle(u.plan) } : u?.plan === 'auto' ? { plan: 'found by crew' } : {}),
        ...(u?.kind === 'fix' ? { fix: true } : {}),
        ...(u?.endedAt ? { at: u.endedAt } : l?.at ? { at: l.at } : {}),
        ...(l ? { sha: l.sha, where: l.where, ...(stats.get(l.sha) || {}) } : {}),
      };
    }
  }
  return out;
}

/** What the page shows: the counted days, with the words told so far (`old`: more happened that day since). */
export function storyView(o = {}) {
  const s = readStory();
  const days = storyDays(o);
  // the units that landed, for the days the page lists them (the last `detailDays`)
  const listed = days.slice(-(o.detailDays ?? TOLD));
  const wanted = {};
  for (const d of listed) for (const [n, p] of Object.entries(d.projects)) for (const id of p.landed) (wanted[n] ||= new Set()).add(id);
  let info = {};
  try {
    info = o.detail === false ? {} : landedUnits(wanted, o.repos ? { repos: o.repos } : {});
  } catch {
    // titles from git are a nicety: the counts stand without them
  }
  return {
    at: s.at,
    now: s.now,
    failed: s.failed || null,
    days: days.map((d) => {
      const t = s.days[d.day];
      const projects = Object.fromEntries(Object.entries(d.projects).map(([n, p]) => [n, { landed: p.landed.length, stuck: p.stuck.length, red: p.red.length, main: p.main, ...(listed.includes(d) && p.landed.length ? { units: p.landed.map((id) => info[n]?.[id] || { id, title: id.replaceAll('-', ' ') }) } : {}) }]).filter(([, p]) => p.landed || p.stuck || p.red || p.main));
      return { day: d.day, projects, ...(t ? { headline: t.headline, points: t.points, ...(t.key !== keyOf(d) ? { old: true } : {}) } : {}) };
    }),
  };
}

/** Puts the days that changed into words, newest first, saving as it goes, then where everything stands. */
export async function tellStory({ ask = askClaude, onProgress = () => {}, now = new Date(), days = storyDays({ now }), told = TOLD, where = standing(), model = baseRole('away').model } = {}) {
  const one = async (prompt, schema, key) => parseOutput(await ask({ prompt, schema, model, effort: 'low', cwd: homedir(), timeoutMin: 4, plain: true }), key);
  const what = scopes(listRepos().map((r) => r.name));
  const due = days.slice(-told).reverse().filter((d) => readStory().days[d.day]?.key !== keyOf(d)).map((d) => ({ d, facts: dayFacts(d, what) })).filter((x) => x.facts);
  let wrote = 0;
  for (let i = 0; i < due.length; i += BATCH) {
    const some = due.slice(i, i + BATCH);
    onProgress({ step: 'write', now: 'writing', looks: 0, wrote });
    const out = await one([`Coding agents work on someone's projects. Tell each of these days in a few lines. At most one \`landed\` point per project and day. ${RULES}`, '', JSON.stringify(some.map((x) => x.facts))].join('\n'), DAYS_SCHEMA, 'days');
    const s = readStory();
    for (const { d, facts } of some) {
      const t = (out.days || []).find((x) => x.day === d.day);
      if (!t) continue; // left out: the next update asks again
      const names = facts.projects.map((p) => p.name);
      s.days[d.day] = { key: keyOf(d), headline: clip(t.headline, 160), points: (t.points || []).filter((p) => names.includes(p.project)).slice(0, 5).map((p) => ({ kind: p.kind, project: p.project, text: clip(p.text, 300) })) };
      wrote++;
    }
    writeJson(storyFile(), s);
  }
  onProgress({ step: 'write', now: 'writing', looks: 0, wrote });
  const n = await one([`Coding agents work on someone's projects. Say where each project stands right now and what it is waiting for, if anything. ${RULES}`, '', JSON.stringify(where)].join('\n'), NOW_SCHEMA, 'headline');
  const names = where.projects.map((p) => p.name);
  const s = readStory();
  const keep = new Set(days.map((d) => d.day));
  writeJson(storyFile(), { at: new Date().toISOString(), now: { headline: clip(n.headline, 240), projects: (n.projects || []).filter((p) => names.includes(p.name)).map((p) => ({ name: p.name, text: clip(p.text, 400) })) }, days: Object.fromEntries(Object.entries(s.days).filter(([k]) => keep.has(k))) });
  return { days: wrote };
}
