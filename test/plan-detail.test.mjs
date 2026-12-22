// A plan's detail reaches the unit: sections cut out of the plan by code and pasted verbatim into the
// unit prompt, the planner's brief/wiring/done kept at length, coverage of the plan's sections.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const tmp = mkdtempSync(join(tmpdir(), 'crew-plan-detail-'));
process.env.CREW_HOME = join(tmp, 'home');
process.env.LANES_NO_NOTIFY = '1';

const { headings, cutSections, planSections } = await import('../cli/engine/sections.mjs');
const { unitPrompt } = await import('../cli/engine/prompt.mjs');
const { applyPlan, coverageMarkdown, plannerPrompt } = await import('../cli/engine/planner.mjs');
const { writeQueue } = await import('../cli/engine/state.mjs');

const PLAN = `# Big plan

## 2. Coordination rules
- Never touch \`main\`.

## 7. Phased plan

### Step 0.3 — Ship the bridge (2 hours)
- [ ] Backend: \`POST /v1/prompts/assemble\` returns \`{prompt_markdown, token_estimate}\`.

\`\`\`python
# not a heading inside a fence
@router.post("/v1/prompts/assemble")
def assemble(body: AssembleIn) -> AssembleOut: ...
\`\`\`

#### Wire it
- mount in \`api/app.py\`

### Step 0.4 — Narrative analysis (2 hours)
- [ ] skill \`news-narrative-analysis\`

## 8. Decisions
- Projects, not Modules.
`;

describe('plan sections', () => {
  it('finds headings outside code fences, with subsections in range', () => {
    const hs = headings(PLAN);
    assert.ok(!hs.some((h) => h.title.startsWith('not a heading')));
    const step = hs.find((h) => h.title.startsWith('Step 0.3'));
    const lines = PLAN.split('\n').slice(step.start, step.end).join('\n');
    assert.match(lines, /#### Wire it/);
    assert.doesNotMatch(lines, /Step 0\.4/);
  });
  it('cuts sections verbatim, matching headings loosely, without repeats', () => {
    const r = cutSections(PLAN, ['Step 0.3 — Ship the bridge', '### Wire it', 'nope']);
    assert.match(r.text, /def assemble\(body: AssembleIn\)/, 'code blocks come through');
    assert.equal(r.text.match(/#### Wire it/g).length, 1, 'a subsection inside a taken section is not repeated');
    assert.deepEqual(r.missing, ['nope']);
    assert.equal(r.cut, false);
  });
  it('cuts at the budget and says so', () => {
    const r = cutSections(PLAN, ['7. Phased plan'], 50);
    assert.equal(r.cut, true);
    assert.match(r.text, /read the rest/);
  });
  it('an unreadable plan gives all headings missing', () => {
    assert.deepEqual(planSections(join(tmp, 'none.md'), ['a']).missing, ['a']);
  });
});

describe('unit prompt', () => {
  it('carries the sections, plan-wide rules, brief and wiring verbatim', () => {
    const plan = join(tmp, 'plan.md');
    writeFileSync(plan, PLAN);
    const p = unitPrompt({
      repoName: 'r',
      lane: 'dev',
      unit: { id: 'u', scope: 'bridge api', plan, sections: ['Step 0.3 — Ship the bridge (2 hours)'], shared: ['2. Coordination rules', '8. Decisions'], brief: 'Only the backend; web-bridge does the Svelte part.', wiring: 'include_router in src/api/app.py', done: 'POST /v1/prompts/assemble answers 200 on the running app.' },
    });
    for (const s of ['## Plan-wide rules', 'Never touch `main`', 'Projects, not Modules', '## Your sections', 'def assemble(body: AssembleIn)', '#### Wire it', 'web-bridge does the Svelte part', 'include_router in src/api/app.py', 'answers 200 on the running app']) assert.ok(p.includes(s), s);
    assert.doesNotMatch(p, /Step 0\.4/);
  });
  it('links the plan and its headings, and lists the must-do checklist', () => {
    const plan = join(tmp, 'plan.md');
    writeFileSync(plan, PLAN);
    const p = unitPrompt({ repoName: 'r', lane: 'dev', unit: { id: 'u', scope: 's', plan, sections: ['Step 0.3 — Ship the bridge (2 hours)'], must: ['mount the router in `api/app.py` [§ Wire it]', 'test POST /v1/prompts/assemble [§ Step 0.3]'] } });
    assert.ok(p.includes(`Plan: ${plan} · § Step 0.3 — Ship the bridge (2 hours)`));
    assert.match(p, /## Must do \(binding/);
    assert.ok(p.includes('- [ ] mount the router in `api/app.py` [§ Wire it]'));
    assert.ok(p.indexOf('## Must do') < p.indexOf('Do only this'));
  });
  it('falls back to the Grep hint for a unit without sections', () => {
    const p = unitPrompt({ repoName: 'r', lane: 'dev', unit: { id: 'u', scope: 's', plan: join(tmp, 'none.md') } });
    assert.match(p, /Grep its heading/);
  });
});

describe('planner: detail and coverage', () => {
  it('keeps long briefs and done-conditions, attaches plan-wide sections, reports uncovered sections', () => {
    const repo = join(tmp, 'repo');
    mkdirSync(join(repo, '.claude'), { recursive: true });
    execFileSync('git', ['init', '--quiet', '-b', 'main'], { cwd: repo });
    writeFileSync(join(repo, '.claude', 'project.json'), JSON.stringify({ name: 'pd', land: 'dev' }));
    writeQueue('pd', { units: [] });
    const brief = 'x'.repeat(5000);
    const done = 'd'.repeat(1500);
    const res = applyPlan('pd', repo, {
      units: [{ id: 'bridge-api', plan: '/p.md', sections: ['Step 0.3'], scope: 's', must: ['fix A [§ Step 0.3]', '', 7, 'm'.repeat(900)], brief, wiring: 'app.py', done, edits: ['src/**'], after: [] }],
      updates: [],
      skipped: [],
      context: [{ plan: '/p.md', sections: ['2. Coordination rules'] }],
      coverage: [
        { plan: '/p.md', section: 'Step 0.3', units: ['bridge-api'] },
        { plan: '/p.md', section: 'Step 0.4', units: [] },
        { plan: '/p.md', section: 'Phase 9', units: [], why: 'deferred by the plan' },
      ],
    });
    const u = res.added[0];
    assert.equal(u.brief.length, 5000);
    assert.equal(u.must.length, 2, 'empty and non-string items are dropped');
    assert.equal(u.must[0], 'fix A [§ Step 0.3]');
    assert.ok(u.must[1].length < 700, 'a long item is clipped');
    assert.equal(u.done.length, 1500);
    assert.deepEqual(u.sections, ['Step 0.3']);
    assert.equal(u.section, 'Step 0.3');
    assert.deepEqual(u.shared, ['2. Coordination rules']);
    assert.deepEqual(res.uncovered.map((c) => c.section), ['Step 0.4']);
    const md = coverageMarkdown('pd', ['/p.md'], res);
    assert.match(md, /✓ \*\*Step 0\.3\*\* → bridge-api/);
    assert.match(md, /✗ \*\*Step 0\.4\*\* → NO UNIT/);
    assert.match(md, /Not carried by any unit/);
  });
  it('tells the planner to name sections, wire, integrate and account for coverage', () => {
    const p = plannerPrompt({ repoName: 'a', plans: ['/p.md'], queue: { units: [] }, lane: 'dev', laneLog: '' });
    for (const s of ['`sections`', 'full text', 'integrate-<plan-slug>', '`coverage`', '`must`', '[§ <heading>]', 'wiring', 'mock']) assert.ok(p.includes(s), s);
  });
});
