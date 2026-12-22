// Did a plan land? For the app's Plans page:
//   standing()      by code, free: what its units say
//   checkPlans()    Claude reads plans and looks in the code whether what they ask for is there
//   replan()        Claude writes a new plan of only what is left of one
//   hidden plans    removed from the list, never deleted from disk
//   ~/.crew/plan-checks.json  { <path>: { at, mtime, repo, verdict, why, left: [], advice } }
//   ~/.crew/plans-hidden.json { <path>: <when> }

import { statSync } from 'node:fs';
import { readState, tryGit } from '../../plugin/lib/lanes/core.mjs';
import { crewPath } from '../../plugin/lib/home.mjs';
import { askClaude } from './claude.mjs';
import { asJob } from './jobs.mjs';
import { matchRepo, planTitle } from './match.mjs';
import { role } from './models.mjs';
import { parseOutput } from './planner.mjs';
import { newPlan } from './plans.mjs';
import { readInbox, readJson, readQueue, repos as listRepos, update, updateInbox } from './state.mjs';
import { isAntigravityOnly } from './units.mjs';

const checksFile = () => crewPath('plan-checks.json');
const hiddenFile = () => crewPath('plans-hidden.json');
export const planChecks = () => readJson(checksFile(), {}) || {};
export const hiddenPlans = () => readJson(hiddenFile(), {}) || {};
export const hidePlans = (paths, hide = true) =>
  update(hiddenFile(), {}, (h) => {
    for (const p of paths) hide ? (h[p] = new Date().toISOString()) : delete h[p];
    return h;
  });

/** How many plans one Claude pass looks at: each is read and its claims looked up. */
export const BATCH = 10;

export const CHECK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['plans'],
  properties: {
    plans: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['plan', 'verdict', 'why', 'left', 'advice'],
        properties: {
          plan: { type: 'string', description: 'its path, as given' },
          verdict: { type: 'string', enum: ['landed', 'partly', 'missing', 'outdated', 'no-work'], description: 'landed: all in the lane; partly: some; missing: none; outdated: the project went another way; no-work: an analysis or a note, nothing to build' },
          why: { type: 'string', description: 'two or three plain sentences: what is there, what is not, and why it did not land as far as you can tell' },
          left: { type: 'array', items: { type: 'string' }, description: 'what is still missing, one short line each, at most 12; empty when nothing is' },
          advice: { type: 'string', enum: ['remove', 'queue', 'new-plan', 'keep'], description: 'remove: nothing left to do; queue: mostly missing and still right as written; new-plan: worth finishing, but only part is left or the plan no longer fits the code; keep: cannot tell' },
        },
      },
    },
  },
};

const unitsOf = (repoName, path) => {
  const us = readQueue(repoName).units.filter((u) => u.plan === path && !isAntigravityOnly(u));
  return us.map((u) => ({ id: u.id, state: u.state, scope: String(u.scope || '').slice(0, 120), ...(u.state !== 'landed' && u.result ? { result: String(u.result).slice(0, 120) } : {}) }));
};

export function checkPrompt({ repoName, lane, plans, laneLog }) {
  return [
    `You check old plans for the repo ${repoName} against its code, for the person who wrote them. Finished work is in the lane \`${lane}\`. For each plan: was what it asks for built?`,
    '',
    'Read the plan (headings first, then what you need), pick the concrete things it asks for (files, functions, routes, screens, tests) and look for them in the lane: `git grep -n <name> ' + lane + '`, `git log --oneline ' + lane + ' -- <path>`. A checked box or a unit marked landed is a hint, not proof; the code decides. Spend a few lookups per plan, not dozens. If you cannot tell, say so and advise keep.',
    '',
    'Plans, each with the units crew cut from it (none: it was never queued):',
    ...plans.map((p) => `- ${p.path} (“${p.title}”): ${p.units.length ? JSON.stringify(p.units) : 'never queued'}`),
    '',
    `The lane's last 80 lands:\n${laneLog || '(none)'}`,
    '',
    'Write plain, short sentences for someone who does not read the code every day. Change nothing. Reply only with the structured output: every plan exactly once.',
  ].join('\n');
}

/** Checks plans (files on disk) in their projects (`in`: path → project, else worked out), one Claude pass per project. Resolves { checked, noRepo }. */
export async function checkPlans(paths, { in: known_ = {}, claude, timeoutMin = 25 } = {}) {
  return asJob({ kind: 'check', what: `checking ${paths.length === 1 ? `“${planTitle(paths[0])}”` : `${paths.length} plans`} against the code`, repo: null, paths: [] }, async (onProgress) => {
    const all = listRepos();
    const by = new Map();
    const noRepo = [];
    for (const path of paths.slice(0, BATCH)) {
      const mtime = statSync(path).mtimeMs;
      const name = known_[path] || readInbox().plans[path]?.repo || all.find((r) => unitsOf(r.name, path).length)?.name || (await matchRepo({ path, mtime }, all).catch(() => null))?.repo;
      if (!name) {
        noRepo.push(path);
        continue;
      }
      if (!by.has(name)) by.set(name, []);
      by.get(name).push({ path, mtime, title: planTitle(path), units: unitsOf(name, path) });
    }
    const checked = [];
    for (const [name, plans] of by) {
      const r = all.find((x) => x.name === name);
      if (!r) continue;
      const lane = readState(r.path).land;
      const laneLog = tryGit(r.path, 'log', '--first-parent', '--oneline', '-80', `refs/heads/${lane}`) || '';
      const { model, effort } = role('triage', r.path);
      const out = parseOutput(await askClaude({ prompt: checkPrompt({ repoName: name, lane, plans, laneLog }), schema: CHECK_SCHEMA, model, effort, cwd: r.path, timeoutMin, claude, onProgress, count: /"verdict"\s*:/g }), 'plans');
      const known = new Map(plans.map((p) => [p.path, p]));
      const rows = (out.plans || []).filter((x) => known.has(x?.plan));
      update(checksFile(), {}, (c) => {
        for (const x of rows) c[x.plan] = { at: new Date().toISOString(), mtime: known.get(x.plan).mtime, repo: name, verdict: x.verdict, why: String(x.why || '').slice(0, 900), left: (x.left || []).slice(0, 12).map((l) => String(l).slice(0, 300)), advice: x.advice };
        return c;
      });
      checked.push(...rows.map((x) => ({ path: x.plan, verdict: x.verdict })));
    }
    for (const path of noRepo) update(checksFile(), {}, (c) => ({ ...c, [path]: { at: new Date().toISOString(), mtime: statSync(path).mtimeMs, repo: null, verdict: 'no-project', why: 'It matches none of your projects, so there is no code to check it against.', left: [], advice: 'keep' } }));
    return { checked, noRepo: noRepo.length };
  });
}

const REPLAN_SCHEMA = { type: 'object', additionalProperties: false, required: ['title', 'plan'], properties: { title: { type: 'string' }, plan: { type: 'string', description: 'the whole plan as Markdown, starting with "# <title>"' } } };

/** A new plan of what is left of an old one, written against the code as it is. Saved, not queued. Resolves { path, title }. */
export async function replan(path, { repo, claude, timeoutMin = 25 } = {}) {
  const r = listRepos().find((x) => x.name === repo);
  if (!r) throw new Error(`no project ${repo}`);
  return asJob({ kind: 'replan', what: `writing a new plan from “${planTitle(path)}”`, repo: r.name, paths: [] }, async (onProgress) => {
    const lane = readState(r.path).land;
    const check = planChecks()[path];
    const prompt = [
      `The plan ${path} for the repo ${r.name} was only partly built, or failed. Write a new plan with only what is still missing in the lane \`${lane}\` and still worth doing.`,
      '',
      `What became of it: ${JSON.stringify(unitsOf(r.name, path))}`,
      ...(check ? [`An earlier check found: ${check.why} Missing: ${JSON.stringify(check.left)}`] : []),
      '',
      'Read the old plan in full and check each point against the code in the lane. Leave out what is there. Where units failed, say what went wrong and cut that work differently: smaller pieces, other boundaries, the missing groundwork first.',
      'The plan: "# <title>", a short "Why" with what is already there and why the rest did not land, the rules of the old plan that still hold, then one "##" section per piece of work: what changes, in which files, exact names, and how you know it is done. Every section must be something one agent can finish in 30 to 150 minutes.',
      '',
      'Change nothing on disk. Reply only with the structured output.',
    ].join('\n');
    const { model, effort } = role('planner', r.path);
    const out = parseOutput(await askClaude({ prompt, schema: REPLAN_SCHEMA, model, effort, cwd: r.path, timeoutMin, claude, onProgress, count: /\\n## /g }), 'plan');
    const made = newPlan(out.title, `${out.plan.trim()}\n\n---\n\nMade by crew from \`${path}\`.`);
    const mtime = statSync(made).mtimeMs;
    updateInbox((ib) => ({ ...ib, plans: { ...ib.plans, [made]: { repo: r.name, how: 'you', title: planTitle(made), mtime, status: 'new', from: path } } }));
    return { path: made, title: planTitle(made) };
  });
}
