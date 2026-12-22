// "Are these worth fixing?": one read-only Claude pass over a lane's failing tests before a fix unit is sent.
// For each test it says whether it shows a real bug, is flaky, is a stale test (it checks behaviour the
// code changed on purpose, or code that is gone), or fails because of the machine (env). Nothing is changed.
//   ~/.crew/probe/<repo>.json  { at, lane, redSha, summary, tests: { <name>: { verdict, why } } }

import { readState, tryGit } from '../../plugin/lib/lanes/core.mjs';
import { crewPath } from '../../plugin/lib/home.mjs';
import { fixLane } from '../../plugin/lib/lanes/stabilize.mjs';
import { askClaude } from './claude.mjs';
import { asJob } from './jobs.mjs';
import { role } from './models.mjs';
import { parseOutput } from './planner.mjs';
import { readJson, writeJson } from './state.mjs';

export const VERDICTS = ['real', 'flaky', 'stale', 'env'];
export const probeFile = (name) => crewPath('probe', `${name}.json`);

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'tests'],
  properties: {
    summary: { type: 'string', description: 'two or three plain sentences for the owner: is this red worth a fix unit, and what kind' },
    tests: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'verdict', 'why'],
        properties: {
          name: { type: 'string', description: 'the test name exactly as given' },
          verdict: { type: 'string', enum: VERDICTS },
          why: { type: 'string', description: 'one plain sentence: what you found in the code or history' },
        },
      },
    },
  },
};

export function probePrompt({ repoName, lane, red, firstBad, tests, tail, log }) {
  return [
    `The lane \`${lane}\` of ${repoName} is red in the test stage \`${red.stage}\` at ${String(red.sha).slice(0, 9)}. Before anyone spends a coding agent on it, judge for each failing test whether it is worth fixing.`,
    firstBad ? `The runner bisected the red to the land ${firstBad.land} (${String(firstBad.sha).slice(0, 9)}).` : 'No first bad land is known.',
    '',
    'verdict:',
    '- real: the test catches a real bug in the product code; fix the code',
    '- flaky: it fails on timing, order, randomness or shared state, not on what it checks',
    '- stale: it checks behaviour the code changed on purpose, or code that is gone; the test, not the code, is wrong',
    '- env: it fails because of the machine (a missing tool, port, browser, network, disk), not the code',
    '',
    'Look before you judge: read the test, `git log -5 --format="%h %ar %s" -- <test file>` and the code it checks, and `git show --stat` of the first bad land. "new" means it passed at the last green.',
    '',
    `Failing tests: ${JSON.stringify(tests)}`,
    tail ? `\nThe end of the stage output:\n\`\`\`\n${tail}\n\`\`\`` : '',
    `\nThe lane's last lands:\n${log || '(none)'}`,
    '',
    'Change nothing. Reply only with the structured output: every test exactly once, plain words.',
  ].join('\n');
}

/** Claude's verdict on a lane's red, saved for the fix panel. `detail`: work.mjs redDetail() of that lane. */
export async function askProbe(r, detail, { claude, timeoutMin = 15 } = {}) {
  return asJob({ kind: 'probe', what: 'checking whether the failing tests matter', repo: r.name }, async (onProgress) => {
    if (!detail?.red) return { summary: 'Nothing is red.', tests: 0 };
    const tests = detail.tests.slice(0, 60).map((t) => ({ name: t.name, new: t.new, ...(t.part ? { part: t.part } : {}), ...(t.lines.length ? { lines: t.lines.slice(0, 4) } : {}) }));
    const { model, effort } = role('triage', r.path);
    const log = tryGit(r.path, 'log', '--first-parent', '--oneline', '-25', `refs/heads/${detail.lane}`) || '';
    const out = parseOutput(await askClaude({ prompt: probePrompt({ repoName: r.name, lane: detail.lane, red: detail.red, firstBad: detail.firstBad, tests, tail: detail.tail.split('\n').slice(-40).join('\n'), log }), schema: SCHEMA, model, effort, cwd: r.path, timeoutMin, claude, onProgress, count: /"verdict"\s*:/g }), 'tests');
    const saved = keep(out, tests.map((t) => t.name));
    writeJson(probeFile(r.name), { at: new Date().toISOString(), lane: detail.lane, redSha: detail.red.sha, ...saved });
    return { summary: saved.summary, tests: Object.keys(saved.tests).length };
  });
}

/** Claude's answer, cut to the tests that were asked about and the verdicts there are. */
export function keep(out, names) {
  const asked = new Set(names);
  const tests = {};
  for (const t of out?.tests || []) if (asked.has(t?.name) && VERDICTS.includes(t.verdict)) tests[t.name] = { verdict: t.verdict, why: String(t.why || '').slice(0, 400) };
  return { summary: String(out?.summary || '').slice(0, 900), tests };
}

/** The last probe of a project, or null. The panel shows it only while it is about the red on screen (redSha). */
export const readProbe = (name) => readJson(probeFile(name), null);

/** Lane of a project the probe looks at by default: the one a fix unit would go to. */
export const probeLane = (r) => fixLane(readState(r.path));
