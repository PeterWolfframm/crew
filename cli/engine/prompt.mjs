// The prompt a unit starts with. It carries the unit's share of the plan verbatim (the sections the
// planner named, cut out of the plan file by code: sections.mjs), the planner's brief for this unit,
// and the unattended rules. Everything else it points at instead of pasting.

import { doneFor } from './planner.mjs';
import { planSections } from './sections.mjs';
import { readJson } from './state.mjs';
import { crewPath } from '../../plugin/lib/home.mjs';

/** The plan part of a unit prompt: plan-wide rules, the unit's sections verbatim, its brief and wiring. */
export function planBlock(unit, read = planSections) {
  const wanted = unit.sections?.length ? unit.sections : unit.section ? [unit.section] : [];
  if (!unit.plan || unit.plan === 'auto') return [unit.must?.length ? `\n## Must do\n${unit.must.map((m) => `- [ ] ${m}`).join('\n')}` : null, unit.brief ? `\n## Brief\n${unit.brief}` : null, unit.wiring ? `\n## Wiring\n${unit.wiring}` : null];
  const own = wanted.length ? read(unit.plan, wanted) : { text: '', found: [], missing: [] };
  const shared = unit.shared?.length ? read(unit.plan, unit.shared.filter((h) => !own.found.includes(h))) : { text: '', missing: [] };
  const missing = [...own.missing, ...shared.missing];
  const heads = own.found.length ? own.found : wanted;
  return [
    `Plan: ${unit.plan}${heads.length ? ` · ${heads.map((h) => `§ ${h}`).join(' · ')}` : ''}`,
    `From the plan ${unit.plan}. ${own.text ? 'The sections below are pasted from it verbatim and are your spec: implement every concrete item in them that is your share (the brief says which), with the file paths, code examples, names, fields and steps exactly as written. Where the code shows the plan is wrong or out of date, follow the code and say so under `decisions:`. Items of your share you could not do go under `known:`, never silently dropped.' : "Read the plan's section for this unit first (Grep its heading, then Read that range, not the whole plan)."}`,
    missing.length ? `These headings were not found in the plan; Grep for them: ${missing.map((m) => `"${m}"`).join(', ')}.` : null,
    shared.text ? `\n## Plan-wide rules (verbatim from the plan)\n\n${shared.text}` : null,
    own.text ? `\n## Your sections (verbatim from the plan)\n\n${own.text}` : null,
    unit.must?.length ? `\n## Must do (binding: each item is checked; one you could not do goes under \`known:\` with why)\n${unit.must.map((m) => `- [ ] ${m}`).join('\n')}` : null,
    unit.brief ? `\n## Brief for this unit\n${unit.brief}` : null,
    unit.wiring ? `\n## Wiring\nMake it reachable, not just written: ${unit.wiring}` : null,
    '',
  ];
}

export function unitPrompt({ repoName, unit, others = [], lane, rules = [], read }) {
  const lines = [
    `crew unit ${unit.id} (${repoName}): ${unit.scope}`,
    ...planBlock(unit, read),
    `Do only this. Done when: ${doneFor(unit.id, unit.done) || 'the scope above works and the build checks pass'}`.replace(/\.*$/, '.'),
    'Done is checked against the real code: what you add is reachable (mounted, linked in the nav, registered), and anything you mock in a test exists for real.',
    unit.edits?.length ? `You may edit: ${unit.edits.join(', ')}.` : null,
    others.length ? `Other units are working on ${others.map((o) => `${o.id} (${(o.edits || []).join(', ') || 'see the plan'})`).join('; ')}: don't touch their files.` : null,
    unit.fixOf ? `This is a fix-up of unit ${unit.fixOf}: first \`git merge worktree-${unit.fixOf}\`, read why it did not land (${unit.fixWhy || 'see its last commit'}) and fix only that.` : null,
    unit.reverted?.length ? revertNote(unit.reverted.at(-1), lane) : null,
    unit.extra || null,
    '',
    'This runs unattended. These rules are binding:',
    '- Save tokens. CLAUDE.md and the READMEs say where things are: go there, don\'t survey the tree. `git grep -n` before opening files; Read big files by offset/limit. Use an Explore subagent for any search over ~5 tool calls. Your final message is at most 25 lines.',
    '- Never ask a question. If the plan leaves a choice open, take its recommended option, or else the smallest one, and list it under `decisions:` in your last commit message.',
    '- Run no test suites. The Stop hook runs the build checks, and before it lands the project\'s fast land tests, and hands back only what fails; the crew runner tests the lane in the background after you land. While iterating, run at most the single test you are writing.',
    '- Fix budget: fix check failures your diff caused, at most two tries per failure. A failure in code your diff doesn\'t touch isn\'t yours: write it under `known:` in your last commit message and go on.',
    '- If you are stuck on one problem for 45 minutes, cut it: commit what works (behind a flag or off by default if half done), write what is missing in the commit message, and finish.',
    ...(readJson(crewPath('settings.json'), {})?.noBudget === true ? [] : [`- Aim to finish within ${unit.budgetMin || 90} minutes; crew stops sessions that run well over.`]),
    ...rules.map((x) => `- ${x}`),
    `When the build checks pass, commit your work (\`decisions:\` and \`known:\` lines in the body). The Stop hook then lands your branch in \`${lane}\`. If it reports a conflict with the lane, merge the lane in, resolve it, commit, and finish again; if it reports failing land tests, fix them, commit, and finish again. Never merge into or push \`main\`.`,
  ];
  return lines.filter((l) => l !== null).join('\n');
}

/** The names to fix: the confirmed new failures, else whatever the red run listed. */
const listed = (red) => (red.newFailures?.length ? null : (red.failures || []).filter(Boolean));

/** `tail`: the end of the red stage's output (redTail), pasted so the unit starts from the error. */
export function fixPrompt({ repoName, lane, red, firstBad, branch, deadlineMin = 35, tail = '' }) {
  const plain = listed(red);
  return [
    `crew fix (${repoName}): the lane \`${lane}\` is red at ${red.sha.slice(0, 9)} in stage \`${red.stage}\`.`,
    firstBad ? `The runner bisected it to the land ${firstBad.land} (${firstBad.sha.slice(0, 9)}): \`git show --stat ${firstBad.sha.slice(0, 9)}\`.` : 'No first bad land is known.',
    `The full stage output is in the gate record: \`$(git rev-parse --git-common-dir)/gate/runs/${red.sha}.json\` (field stages[].tail).`,
    red.newFailures?.length ? `New failures (they pass at the last green ${String(red.reference || '').slice(0, 9)}): ${red.newFailures.slice(0, 15).map((f) => `\`${f}\``).join(', ')}${red.newFailures.length > 15 ? ` and ${red.newFailures.length - 15} more` : ''}. Fix these.` : null,
    plain?.length && !red.knownFailures?.length ? `Failing: ${plain.slice(0, 15).map((f) => `\`${f}\``).join(', ')}${plain.length > 15 ? ` and ${plain.length - 15} more` : ''}. Fix these.` : null,
    red.knownFailures?.length ? `Already failing at the last green (not yours, leave them unless they block you): ${red.knownFailures.slice(0, 10).map((f) => `\`${f}\``).join(', ')}.` : null,
    tail ? `The end of the output:\n\`\`\`\n${tail}\n\`\`\`` : null,
    `You are on \`${branch}\`, branched from \`${lane}\`; it lands back there when you stop.`,
    '',
    'Reproduce narrowly: run only the failing stage\'s command from .claude/project.json (checks.gate), or the single failing test inside it.',
    `You have ${deadlineMin} minutes. At ${deadlineMin - 10} minutes stop fixing and commit the best state you have, so the lane is landable.`,
    firstBad ? `If the cause is not clearly a small mistake, revert the bad land instead of repairing it: \`git revert -m 1 ${firstBad.sha.slice(0, 9)}\`, resolve, commit, and say in the body whose work was reverted and why.` : null,
    'Never reset, rebase or force-push a lane. Never touch main, another worktree or the main checkout. Never ask a question.',
  ]
    .filter((l) => l !== null)
    .join('\n');
}

/**
 * For the one major fix that ends force mode: every queued unit landed without waiting for a test, so
 * the lane may be red in many places. `red`: the gate's last red of the lane head (or null), `gate`:
 * the gate's commands, `landed`: the units that landed in force mode.
 */
export function forceFixPrompt({ repoName, lane, branch, red = null, tests = [], tail = '', gate = [], landed = [], deadlineMin = 120 }) {
  return [
    `crew force fix (${repoName}): every queued unit just landed in \`${lane}\` in force mode, without waiting for tests. Your job: make \`${lane}\` green, all of it.`,
    landed.length ? `What landed (newest last): ${landed.slice(-40).join(', ')}${landed.length > 40 ? ` and ${landed.length - 40} more before them` : ''}.` : null,
    red ? `The last test run of the lane was red in stage \`${red.stage}\` at ${String(red.sha).slice(0, 9)}; it may be older than the lane head.` : 'No test run of the lane head is known yet: run the tests yourself first.',
    tests.length ? `Failing then: ${tests.slice(0, 30).map((t) => `\`${t}\``).join(', ')}${tests.length > 30 ? ` and ${tests.length - 30} more` : ''}.` : null,
    tail ? `The end of that output:\n\`\`\`\n${tail}\n\`\`\`` : null,
    gate.length ? `The lane's tests (checks.gate in .claude/project.json), in order:\n${gate.map((c) => `- ${c.name}: \`${(c.cmd || []).join(' ')}\``).join('\n')}` : 'The lane\'s tests are checks.gate in .claude/project.json.',
    `You are on \`${branch}\`, branched from \`${lane}\`; it lands back there when you stop.`,
    '',
    '1. Run the gate stages in order. Stop at the first red one.',
    '2. Fix the cause, not the test, unless the test is plainly out of date with what landed. Units that landed together may conflict in meaning: keep both features working.',
    '3. Rerun that stage until it passes, commit, then go on to the next stage.',
    `You have ${deadlineMin} minutes. Commit after every stage you turn green, so the lane is landable whenever you stop. At ${deadlineMin - 10} minutes stop and commit the best state you have.`,
    'Never reset, rebase or force-push a lane. Never touch main, another worktree or the main checkout. Never ask a question.',
  ]
    .filter((l) => l !== null)
    .join('\n');
}

/** For a carry unit: the stabilize's frozen lane S does not merge cleanly into the build lane B. */
export function carryPrompt({ repoName, from, into, files, commits, branch }) {
  return [
    `crew carry (${repoName}): the frozen lane \`${from}\` (fixes and reverts) does not merge cleanly into the build lane \`${into}\`, so every land into \`${into}\` waits.`,
    files.length ? `Conflicting files: ${files.map((f) => `\`${f}\``).join(', ')}.` : null,
    commits.length ? `\`${from}\` has ${commits.length} commit(s) \`${into}\` lacks: ${commits.slice(0, 8).join('; ')}.` : null,
    `You are on \`${branch}\`, branched from \`${into}\`; it lands back there when you stop.`,
    '',
    `1. \`git merge --no-ff refs/heads/${from} -m "Carry lane '${from}' into ${into}"\`.`,
    `2. Resolve each conflict. Both lanes often fixed the same thing: keep one working version. \`${from}\`'s fixes must survive; keep \`${into}\`'s new work too. Never take a whole side blindly when the hunks differ in meaning.`,
    '3. Run the tests of the conflicting files narrowly (the matching test files only), fix what the merge broke, then commit the merge.',
    `4. Check \`git merge-base --is-ancestor refs/heads/${from} HEAD\` succeeds, then stop.`,
    'Do no other work. Never reset, rebase or force-push a lane. Never touch main, another worktree or the main checkout. Never ask a question.',
  ]
    .filter((l) => l !== null)
    .join('\n');
}

/** For a unit requeued after the runner reverted its land: what broke and how to bring the work back. */
export function revertNote(x, lane) {
  const tests = (x.failures || []).slice(0, 10).map((f) => `\`${f}\``).join(', ');
  const tail = String(x.tail || '').split('\n').slice(-30).join('\n');
  return [
    `Your earlier branch ${x.branch || ''} landed in \`${lane}\` as ${x.merge.slice(0, 9)} and was reverted at ${x.revert.slice(0, 9)} because the gate stage \`${x.stage}\` failed${tests ? `: ${tests}` : ''}.`,
    tail ? `The stage's last lines:\n\`\`\`\n${tail}\n\`\`\`` : null,
    `To re-land: you are on a fresh branch from \`${lane}\`; \`git revert --no-edit ${x.revert.slice(0, 9)}\` brings the work back, then fix those failures (run the failing tests narrowly), commit and finish. This is the one retry: a second revert hands the unit to a person.`,
  ]
    .filter(Boolean)
    .join('\n');
}
