// The planner: one `claude -p` per repo (read-only, structured output) that reads the chosen plans
// next to the repo's current queue and returns how to append them: new units, changes to queued
// units, and plans (or parts) it judged already done or superseded. Models come from routing
// (models.mjs), never from the planner. Everything it returns is validated before it reaches the
// queue: unknown fields are dropped, ids are made unique, and edits must be non-empty patterns.

import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { crewPath } from '../../plugin/lib/home.mjs';
import { readState, tryGit } from '../../plugin/lib/lanes/core.mjs';
import { askClaude } from './claude.mjs';
import { asJob } from './jobs.mjs';
import { planTitle } from './match.mjs';
import { assign, role } from './models.mjs';
import { readQueue, updateInbox, updateQueue } from './state.mjs';
import { OPEN, isAntigravityOnly } from './units.mjs';

export const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['units', 'updates', 'skipped', 'coverage'],
  properties: {
    units: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'plan', 'sections', 'scope', 'about', 'must', 'brief', 'done', 'edits', 'after'],
        properties: {
          id: { type: 'string', description: 'kebab-case, at most 40 characters, unique in the queue' },
          plan: { type: 'string', description: 'absolute path of the plan this unit comes from' },
          sections: { type: 'array', items: { type: 'string' }, description: 'the plan headings (copied exactly, without the #) whose text this unit implements; crew pastes their full text into the unit prompt' },
          section: { type: 'string', description: 'deprecated: use sections' },
          scope: { type: 'string', description: 'one line: what this unit does (its title)' },
          about: { type: 'string', description: 'one or two plain sentences for the person who owns the project: what will be different once this is done, in everyday words, no file names' },
          must: { type: 'array', items: { type: 'string' }, description: 'the binding checklist: every concrete thing this unit must deliver, one item each (a fix, a file change, a test, a wiring step, a rule it must keep), with the exact names/paths from the plan, each ending with the plan heading it comes from as "[§ <heading>]"' },
          brief: { type: 'string', description: 'Markdown for this unit only, on top of the pasted sections: which bullets/steps of those sections are its share and which belong to other units (by id), the files and symbols it starts from, interfaces it must match (exact routes, request/response shapes, names other units call), code examples, and where its work gets wired in (router mount, nav entry, registry, generated client)' },
          wiring: { type: 'string', description: 'where this unit\'s new route/page/node/step becomes reachable (file and what to add), or "none"' },
          done: { type: 'string', description: 'how the unit knows it is done: concrete checks against the real code (not only mocks); several sentences or a checklist are fine' },
          edits: { type: 'array', items: { type: 'string' }, description: 'paths, dirs or globs it may edit' },
          after: { type: 'array', items: { type: 'string' }, description: 'ids it waits for: "id" must land first, "~id" must only have ended' },
          locks: { type: 'array', items: { type: 'string' } },
          tags: { type: 'array', items: { type: 'string' }, description: 'routing tags: bugfix, critical, security, architecture, caution, tests, mechanical, docs, ui, research …' },
          budgetMin: { type: 'integer', minimum: 15, maximum: 240 },
          backlog: { type: 'boolean', description: 'true only when the plan itself calls this optional, nice-to-have or "later": crew parks it in the backlog until the person queues it. Never for a unit another unit waits for.' },
        },
      },
    },
    updates: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id'],
        properties: {
          id: { type: 'string' },
          drop: { type: 'boolean' },
          why: { type: 'string' },
          scope: { type: 'string' },
          must: { type: 'array', items: { type: 'string' } },
          brief: { type: 'string' },
          sections: { type: 'array', items: { type: 'string' } },
          done: { type: 'string' },
          edits: { type: 'array', items: { type: 'string' } },
          after: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    skipped: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['plan', 'why'], properties: { plan: { type: 'string' }, why: { type: 'string' } } },
    },
    context: {
      type: 'array',
      description: 'per plan: the plan-wide sections every unit of it must see (decisions, coordination rules, conventions, not-to-touch)',
      items: { type: 'object', additionalProperties: false, required: ['plan', 'sections'], properties: { plan: { type: 'string' }, sections: { type: 'array', items: { type: 'string' } } } },
    },
    coverage: {
      type: 'array',
      description: 'every actionable section of every plan (each step, work package, checklist group, acceptance test): which units carry it, or why none does',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['plan', 'section', 'units'],
        properties: { plan: { type: 'string' }, section: { type: 'string' }, units: { type: 'array', items: { type: 'string' } }, why: { type: 'string', description: 'when units is empty: done already (where), deferred by the plan, or not code work' } },
      },
    },
  },
};

/** How much of the planner's own text a unit keeps. The plan's sections come in verbatim on top. */
export const LIMITS = { scope: 400, done: 3000, brief: 12_000, wiring: 1000, must: 600, mustItems: 40 };
const mustList = (v) => strList(v).slice(0, LIMITS.mustItems).map((x) => clip(x, LIMITS.must));
const clip = (v, n) => {
  const s = String(v || '');
  return s.length > n ? `${s.slice(0, n)} […]` : s;
};

/** The opening of an auto plan: no plan given, the planner finds the work (auto.mjs). */
function autoBrief(repoName, auto, planDirs = []) {
  return [
    `No plan was given: crew has free slots in ${repoName} and nothing queued, so find the next work yourself.`,
    `Look where this repo keeps its open work${planDirs.length ? ` (plan dirs: ${planDirs.join(', ')})` : ''}: CLAUDE.md and README, plans not yet done, backlog and TODO files, follow-ups the recent lands below left open.`,
    ...auto.sources.map((x) => `- ${x}`),
    ...auto.outputs.flatMap((o) => ['', `Output of \`${o.cmd}\`:`, '```', o.out, '```']),
    '',
    `Cut at most ${auto.max} units. Take only work that is clearly wanted (written down in a plan, a backlog, a gap list or a TODO) and has a concrete done-condition; no speculative refactors, no work a running or queued unit already covers. Set \`plan\` to the file the work is written down in (or "auto"). Nothing worth doing: return no units.`,
  ];
}

export function plannerPrompt({ repoName, plans, queue, lane, laneLog, rules = [], auto = null, planDirs = [] }) {
  const open = queue.units.filter((u) => OPEN.has(u.state) && !isAntigravityOnly(u)).map((u) => ({ id: u.id, state: u.state, scope: u.scope, edits: u.edits, after: u.after, plan: u.plan, ...(u.backlog ? { backlog: true } : {}) }));
  const recent = queue.units.filter((u) => !OPEN.has(u.state) && !isAntigravityOnly(u)).slice(-30).map((u) => ({ id: u.id, state: u.state, scope: u.scope }));
  return [
    `You plan work for crew, the orchestrator that runs coding agents on the repo ${repoName}. Each unit becomes one background Claude Code session in its own git worktree, branched from the lane \`${lane}\`; when it finishes, its branch lands in the lane untested and a background runner tests the lane.`,
    '',
    ...(auto
      ? [...autoBrief(repoName, auto, planDirs), 'Check the code and the lane history below: work that already landed is done.']
      : [
          'Read these plans in full (Read long ones range by range; every heading counts, the coverage list below must account for each actionable one):',
          ...plans.map((p) => `- ${p}`),
          '',
          'For each plan, judge what is still to do. Check the code and the lane history below: a part that already landed is done. A plan that is fully done or superseded goes in `skipped` with one line why.',
        ]),
    'Cut what is left into units:',
    '- one unit = one bounded change one agent can finish in 30–150 minutes, with a concrete done-condition',
    '- the plan is the spec and its detail must reach the agent intact. Name the plan headings a unit implements in `sections`, copied exactly: crew pastes the full text under them (subsections, code blocks, file:line refs, root causes) into that unit\'s prompt. Never paraphrase a section instead of naming it. A section shared by several units goes into each of them; `brief` then says which part of it is whose',
    '- `about`: for the person, not the agent: what changes for someone using or owning the project, in one or two plain sentences',
    '- `must`: the unit\'s binding checklist, the items it is checked against. Walk its sections and list every concrete item that is its share: each root cause to fix, file/symbol to change, test to write, wiring step, and plan rule it must keep (migrations, not-to-touch, interfaces other units rely on). One item per line, exact names and paths from the plan, each ending with its source heading as "[§ <heading>]" so it links back to the plan. Items of a shared section that belong to another unit are not in this list; `brief` names that unit',
    '- `brief`: what the pasted sections don\'t say about this unit: its share of them, the other units that do the rest (by id), the exact interfaces it must match with them (route paths, request/response fields, slugs, function names, migration numbers), the files it starts from, and code examples where they settle a shape. Keep plan code examples in the plan; add your own only for interfaces between units',
    '- wiring: a unit that adds something that has to be reached (an API router, a page, a nav entry, a workflow node, a collector, a CLI command, a generated client) also wires it in: the mounting file (app.py, nav, registry, main) is in its `edits` and `wiring` names it. If several parallel units would wire into the same file, chain them with "~id" in `after` rather than leaving the wiring out',
    '- `done` is checked against the real code: the endpoint answers when the app runs, the page is in the nav, the button calls something that exists. A test against a mock is not done unless what it mocks exists too',
    '- `done` never asks for a test suite, a full build or a gate stage (no `verify --all`, `scripts/test.mjs`, `cargo test` over a crate, `pytest`, `--suite`): units run no suites, crew tests what lands. A unit that writes a test may say "the new test <name> passes". Only the `integrate-…` unit runs the plan\'s acceptance tests',
    '- integration: for every plan that has more than one unit, add one last unit `integrate-<plan-slug>` with `after` on all the plan\'s other units, `edits` on the wiring files (app routers, nav, registries, generated API client, compose/env) and `tags` [architecture]. It runs the plan\'s acceptance tests (or, if the plan has none, its done-whens end to end) against the running app, fixes the seams between the units, and lists what still fails under `known:`. Its `sections` are the plan\'s acceptance/done sections plus every section with a unit in this plan',
    '- `context`: per plan, the plan-wide headings every unit must obey (decisions taken, coordination rules, conventions, not to touch); crew pastes them into each of its units',
    '- `coverage`: walk the plan\'s headings top to bottom and list every actionable one (steps, work packages, checklists, acceptance tests) with the unit ids that carry it. A section with no unit needs a `why` (landed already: where; deferred by the plan itself; not code work). Leaving a section out is a mistake: the coverage list is shown to the person who wrote the plan',
    '- `edits`: the paths/dirs/globs it may touch, as narrow as you can name them; units that run at the same time must not overlap, so split along file boundaries',
    '- `after`: only real dependencies (it needs the other unit\'s code); prefer "~id" when it only must not run at the same time',
    '- `locks`: "exclusive" only for repo-wide changes (tooling, renames across the tree); otherwise leave empty',
    '- `tags`: what kind of work it is, for model routing (bugfix, critical, security, architecture, schema, caution, tests, mechanical, docs, ui, research). Opus high goes only to `bugfix` (fixing a bug or regression) and `critical`/`security` (a mistake is costly to undo); everything else runs at medium or on Sonnet',
    '- order units the way they should launch; ids are kebab-case and new (not in the queue below)',
    ...(rules.length ? ['', `Rules of ${repoName} for cutting units:`, ...rules.map((x) => `- ${x}`)] : []),
    '',
    'This is the queue as it is now. Append to it. If a queued unit is the same work as a new one, update it instead (in `updates`), or drop it (`drop: true`, with `why`) when the plan replaced it. Never touch running units.',
    `Open units: ${JSON.stringify(open)}`,
    `Recently ended units: ${JSON.stringify(recent)}`,
    '',
    `The lane's last 30 lands (\`git log --first-parent --oneline ${lane}\`):`,
    laneLog || '(none)',
    '',
    'Change nothing on disk. Reply only with the structured output.',
  ].join('\n');
}

const ID = /[^a-z0-9-]+/g;

/** Full-suite and full-build runs a done-condition must not hand a unit (the gate's job). A single named test is fine. */
export const SUITE = /verify\.mjs\s+--all|\bscripts\/test(?:\.mjs)?\b|gate-stage|--suite\b|\b(?:npm|pnpm|yarn) (?:run )?test\b|\bvitest(?: run)?\s*`|\bplaywright test\s*`|\bcargo (?:test|nextest)(?: --workspace| --all)\b|\bpytest(?: -q)?\s*`|-m db\b|checks\.gate|\b(?:the|all)(?: full| whole)?(?: test)? suites? pass/i;

/** Drops the clauses of a done-condition that ask for a suite run; keeps the rest (or the default). */
export function suiteFree(done) {
  if (!SUITE.test(done)) return done;
  const kept = done
    .split(/;\s*|,\s+(?:and\s+)?|\s+and\s+(?=`)/)
    .map((c) => c.trim().replace(/\.$/, ''))
    .filter((c) => c && !SUITE.test(c))
    .join(', ');
  return kept ? `${kept}; build checks pass.` : 'the scope above works and the build checks pass.';
}

/** A unit's done-condition as it may be used: no suite runs, except for the unit whose job is the plan's acceptance tests. */
export const doneFor = (id, done) => (/^integrate-/.test(id || '') ? String(done || '') : suiteFree(String(done || '')));
const strList = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : []);

/** Validates planner output against the queue and merges it in. Returns what changed. */
export function applyPlan(name, cwd, out, { now = new Date(), max = Infinity, auto = false } = {}) {
  const added = [];
  const updated = [];
  const dropped = [];
  updateQueue(name, (q) => {
    const taken = new Set(q.units.map((u) => u.id));
    const rename = {};
    const fresh = [];
    for (const raw of (out.units || []).slice(0, max)) {
      let id = String(raw.id || raw.scope || 'unit').toLowerCase().replace(ID, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'unit';
      const want = id;
      for (let n = 2; taken.has(id); n++) id = `${want}-${n}`;
      taken.add(id);
      rename[raw.id] = id;
      const edits = strList(raw.edits);
      const sections = strList(raw.sections);
      if (!sections.length && typeof raw.section === 'string' && raw.section.trim()) sections.push(raw.section.trim());
      const shared = strList((out.context || []).find((c) => c?.plan === raw.plan)?.sections);
      fresh.push({
        id,
        plan: raw.plan || null,
        section: sections[0] || null,
        sections,
        ...(shared.length ? { shared } : {}),
        scope: clip(raw.scope, LIMITS.scope),
        ...(raw.about ? { about: clip(raw.about, LIMITS.scope) } : {}),
        ...(mustList(raw.must).length ? { must: mustList(raw.must) } : {}),
        ...(raw.brief ? { brief: clip(raw.brief, LIMITS.brief) } : {}),
        ...(raw.wiring && raw.wiring !== 'none' ? { wiring: clip(raw.wiring, LIMITS.wiring) } : {}),
        done: clip(doneFor(id, raw.done), LIMITS.done),
        edits: edits.length ? edits : ['**'],
        after: strList(raw.after),
        locks: edits.length ? strList(raw.locks) : ['exclusive'],
        tags: strList(raw.tags),
        ...(auto ? { auto: true } : {}),
        ...(Number.isInteger(raw.budgetMin) ? { budgetMin: raw.budgetMin } : {}),
        ...(raw.backlog === true ? { backlog: true } : {}),
        state: 'queued',
        addedAt: now.toISOString(),
      });
    }
    for (const u of fresh) u.after = u.after.map((d) => (d.startsWith('~') ? `~${rename[d.slice(1)] || d.slice(1)}` : rename[d] || d));
    // a unit others wait for cannot sit in the backlog: the queue would stall behind it
    const needed = new Set(fresh.filter((u) => !u.backlog).flatMap((u) => u.after.map((d) => d.replace(/^~/, ''))));
    for (const u of fresh) if (u.backlog && needed.has(u.id)) delete u.backlog;
    assign(fresh, cwd);
    for (const up of out.updates || []) {
      const u = q.units.find((x) => x.id === up.id && x.state === 'queued' && !isAntigravityOnly(x));
      if (!u) continue;
      if (up.drop) {
        u.state = 'dropped';
        u.result = up.why || 'dropped by the planner';
        dropped.push(u.id);
        continue;
      }
      for (const k of ['scope', 'done', 'brief']) if (typeof up[k] === 'string' && up[k]) u[k] = clip(k === 'done' ? doneFor(u.id, up[k]) : up[k], LIMITS[k]);
      for (const k of ['edits', 'after']) if (Array.isArray(up[k])) u[k] = strList(up[k]);
      if (Array.isArray(up.must)) u.must = mustList(up.must);
      if (strList(up.sections).length) [u.sections, u.section] = [strList(up.sections), strList(up.sections)[0]];
      updated.push(u.id);
    }
    q.units.push(...fresh);
    added.push(...fresh);
    return q;
  });
  const coverage = Array.isArray(out.coverage) ? out.coverage.filter((c) => c && typeof c.section === 'string') : [];
  const uncovered = coverage.filter((c) => !strList(c.units).length && !String(c.why || '').trim());
  return { added, updated, dropped, skipped: out.skipped || [], coverage, uncovered };
}

/** Pulls the structured output out of `claude -p --output-format json` (or a bare JSON reply). `key`: a field it must have. */
export function parseOutput(stdout, key = 'units') {
  const tryJson = (s) => {
    try {
      return JSON.parse(s);
    } catch {
      return null;
    }
  };
  const top = tryJson(stdout.trim());
  if (top?.[key]) return top;
  if (top?.structured_output?.[key]) return top.structured_output;
  const text = typeof top?.result === 'string' ? top.result : stdout;
  const direct = tryJson(text);
  if (direct?.[key]) return direct;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/)?.[1];
  const f = fenced && tryJson(fenced);
  if (f?.[key]) return f;
  const err = top?.is_error ? `claude: ${String(top.result || top.subtype).slice(0, 200)}` : `no structured output in: ${String(text).slice(0, 200)}`;
  throw new Error(err);
}

/**
 * Plans `plans` into repo `r`'s queue. Resolves { added, updated, dropped, skipped }. It is a job
 * (jobs.mjs) while it runs, so the app shows it and how far it is.
 * With `auto` (auto.mjs autoContext) and no plans, the planner finds the work itself.
 * @param {{ name: string, path: string }} r
 */
export async function plan(r, plans, { claude = process.env.CREW_CLAUDE || 'claude', timeoutMin = 30, auto = null } = {}) {
  const lane = readState(r.path).land;
  const laneLog = tryGit(r.path, 'log', '--first-parent', '--oneline', '-30', `refs/heads/${lane}`) || '';
  const prompt = plannerPrompt({ repoName: r.name, plans, queue: readQueue(r.name), lane, laneLog, rules: r.project?.crew?.planRules || [], auto, planDirs: r.project?.crew?.planDirs || [] });
  const { model, effort } = role('planner', r.path);
  const title = plans.length === 1 ? planTitle(plans[0]) : null;
  const info = auto ? { kind: 'auto', what: 'looking for work' } : { kind: 'cut', what: title ? `cutting “${title}” into units` : `cutting ${plans.length} plans into units`, title, paths: plans };
  return asJob(
    { ...info, repo: r.name },
    async (onProgress) => {
      const res = applyPlan(r.name, r.path, parseOutput(await askClaude({ prompt, schema: SCHEMA, model, effort, cwd: r.path, timeoutMin, claude, onProgress })), auto ? { max: auto.max, auto: true } : {});
      if (!auto) {
        res.report = writeCoverage(r.name, plans, res);
        recordCut(r.name, plans, res);
      }
      return res;
    },
    planAnswer,
  );
}

/** What `crew plan` prints and a job keeps of a cut. */
export const planAnswer = (res) => ({ added: res.added.map((u) => `${u.id} (${u.model}/${u.effort}, ${u.budgetMin}m)`), updated: res.updated, dropped: res.dropped, skipped: res.skipped, uncovered: (res.uncovered || []).map((c) => c.section), coverage: res.report || null });

/** Each plan's cut (its coverage rows, what was skipped, its new units) in the inbox, for the app. */
export function recordCut(repoName, plans, res, now = new Date()) {
  try {
    updateInbox((ib) => {
      for (const p of plans) {
        const rows = res.coverage.filter((c) => c.plan === p || !plans.includes(c.plan)).map((c) => ({ section: c.section, units: strList(c.units), ...(c.why ? { why: clip(c.why, 300) } : {}) }));
        const skipped = res.skipped.find((x) => x.plan === p)?.why || null;
        const units = res.added.filter((u) => u.plan === p || plans.length === 1).map((u) => u.id);
        let mtime = now.getTime();
        try {
          mtime = statSync(p).mtimeMs;
        } catch {
          // gone since: the cut time will do
        }
        ib.plans[p] = { ...(ib.plans[p] || {}), repo: repoName, status: 'added', mtime, at: now.toISOString(), cut: { at: now.toISOString(), rows, skipped, units, updated: res.updated, dropped: res.dropped, report: res.report || null } };
        delete ib.plans[p].error;
      }
      return ib;
    });
  } catch {
    // the cut stands; only the app's coverage view misses it
  }
}

/** The plan → units map as Markdown, for the person who wrote the plan. Returns its path. */
export function coverageMarkdown(repoName, plans, res, now = new Date()) {
  const L = [`# Coverage: ${repoName}, ${now.toISOString().slice(0, 16).replace('T', ' ')}`, ''];
  for (const p of plans) {
    L.push(`## ${p}`, '');
    const rows = res.coverage.filter((c) => c.plan === p || !plans.includes(c.plan));
    if (!rows.length) L.push('- (the planner listed no sections for this plan)');
    for (const c of rows) L.push(`- ${c.units?.length ? '✓' : c.why ? '–' : '✗'} **${c.section}** → ${c.units?.length ? c.units.join(', ') : c.why || 'NO UNIT'}`);
    const sk = res.skipped.find((x) => x.plan === p);
    if (sk) L.push('', `Skipped as done: ${sk.why}`);
    L.push('');
  }
  if (res.uncovered.length) L.push('## Not carried by any unit', '', ...res.uncovered.map((c) => `- ${c.section} (${String(c.plan).split('/').pop()})`), '');
  return L.join('\n');
}

function writeCoverage(repoName, plans, res, now = new Date()) {
  const path = crewPath('log', `coverage-${repoName}-${now.toISOString().slice(0, 16).replace(/[:T]/g, '')}.md`);
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, coverageMarkdown(repoName, plans, res, now));
    return path;
  } catch {
    return null;
  }
}
