// `crew tutorial`: a guided first run. It writes a small example project (an emoji regatta) and takes
// one plan through all of crew: units, worktrees, landing, a refused land and its retry, the gate, the
// release to main. Everything is crew's own code (tick, land, runner, release) except the Claude
// sessions: their work is written down below, so it costs no tokens and always goes the same way.
//
//   crew tutorial [--fast] [--dir <path>] [--no-board]     --fast: no pauses · default dir ~/crew-tutorial
//   crew tutorial clean [--dir <path>]                     remove it again
//
// It keeps apart from your own crew: its state is <dir>/state (CREW_HOME), its board has its own port
// (4799, CREW_TUTORIAL_PORT) and changes nothing (CREW_TUTORIAL, ui/server.mjs), and it starts no
// loop, no launchd runner and no notification. A folder it did not make is never touched (MARK).

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';

const MARK = '.crew-tutorial';
export const NAME = 'emoji-regatta';
const HOOK = join(import.meta.dirname, '..', 'plugin', 'hooks', 'worktree-create.mjs');
const MIN = 60_000;

/* ---------- the example project ---------- */

const CHECK = "git ls-files '*.mjs' | while read -r f; do node --check \"$f\" || exit 1; done";
const TESTS = ['sh', '-c', 'node --test test/*.test.mjs'];

export const PROJECT = {
  '.gitignore': 'node_modules/\n.claude/worktrees/\n.claude/settings.local.json\n',
  '.claude/project.json': `${JSON.stringify(
    {
      name: NAME,
      land: 'dev',
      checks: {
        quick: [{ name: 'syntax', cmd: ['sh', '-c', CHECK], timeoutMin: 1 }],
        land: [{ name: 'test', cmd: TESTS, timeoutMin: 2, retries: 0 }],
        gate: [
          { name: 'syntax', cmd: ['sh', '-c', CHECK], timeoutMin: 1 },
          { name: 'test', cmd: TESTS, timeoutMin: 2, cache: false },
        ],
      },
      crew: { maxParallel: 3 },
    },
    null,
    2,
  )}\n`,
  'package.json': `${JSON.stringify({ name: NAME, private: true, type: 'module', scripts: { start: 'node src/cli.mjs', test: 'node --test test/*.test.mjs' } }, null, 2)}\n`,
  'README.md': '# 🚣 emoji-regatta\n\nA boat race in your terminal. Made by `crew tutorial`.\n\n    npm start\n    npm test\n',
  'src/boats.mjs': "// Who races. `speed` is metres per second.\nexport const boats = [\n  { name: 'Rowers', emoji: '🚣', speed: 5 },\n];\n",
  'src/cli.mjs': "import { boats } from './boats.mjs';\n\nfor (const b of boats) console.log(`${b.emoji} ${b.name} is ready. The race is not built yet.`);\n",
  'test/boats.test.mjs': "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { boats } from '../src/boats.mjs';\n\ntest('every boat has a name, an emoji and a speed', () => {\n  assert.ok(boats.length > 0);\n  for (const b of boats) assert.ok(b.name && b.emoji && b.speed > 0);\n});\n",
  'docs/plans/race-day.md': `# 🏁 Race day

Turn the regatta into a real race: more boats, some weather, a podium, and one command that shows it all.

## 🦆 More boats
Add a duck, a turtle and a shark to \`src/boats.mjs\`.

## 🌦️ Weather
New \`src/weather.mjs\`: \`weather(day)\` gives the sky and how much it slows the boats.

## 🏆 Podium
New \`src/podium.mjs\`: \`podium(results)\` gives medals to the three **fastest** boats.

## 🏁 Race day
\`npm start\` runs the race with all of the above. Needs the other three.
`,
};

const weather = "const SKIES = [\n  { sky: '☀️', drag: 1 },\n  { sky: '🌧️', drag: 0.8 },\n  { sky: '🌬️', drag: 0.6 },\n];\n\n/** The sky on a day, and what is left of a boat's speed under it. */\nexport const weather = (day) => SKIES[day % SKIES.length];\n";
const podium = (sort) => `const MEDALS = ['🥇', '🥈', '🥉'];\n\n/** The three fastest of [{ name, seconds }], with their medals. */\nexport const podium = (results) =>\n  [...results].sort((a, b) => ${sort}).slice(0, 3).map((r, i) => ({ ...r, medal: MEDALS[i] }));\n`;
const cli = `import { boats } from './boats.mjs';
import { podium } from './podium.mjs';
import { weather } from './weather.mjs';

const METRES = 100;
const today = weather(Number(process.argv[2]) || 0);
const results = boats.map((b) => ({ ...b, seconds: METRES / (b.speed * today.drag) }));
const best = Math.min(...results.map((r) => r.seconds));

console.log(\`\${today.sky}  Race day!\\n\`);
for (const r of results) {
  const at = Math.round((best / r.seconds) * 20);
  console.log(\`🏁\${'〰️'.repeat(20 - at)}\${r.emoji}\${'💦'.repeat(Math.ceil(at / 5))}  \${r.name}\`);
}
console.log('');
for (const p of podium(results)) console.log(\`\${p.medal} \${p.emoji} \${p.name} (\${p.seconds.toFixed(1)} s)\`);
`;

/** The plan as units, as crew's planner would cut it. */
export const UNITS = [
  { id: 'boats', section: '🦆 More boats', scope: '🦆 Add a duck, a turtle and a shark', done: 'four boats race', edits: ['src/boats.mjs'] },
  { id: 'weather', section: '🌦️ Weather', scope: '🌦️ Weather that slows the boats', done: 'weather(day) is tested', edits: ['src/weather.mjs', 'test/weather.test.mjs'] },
  { id: 'podium', section: '🏆 Podium', scope: '🏆 Medals for the three fastest', done: 'podium(results) is tested', edits: ['src/podium.mjs', 'test/podium.test.mjs'] },
  { id: 'race-day', section: '🏁 Race day', scope: '🏁 npm start runs the whole race', done: 'npm start shows the race', edits: ['src/cli.mjs', 'test/race.test.mjs'], after: ['boats', 'weather', 'podium'] },
];

/** What each session "writes": the files and the commit. `from`: a branch it takes over first. */
export const SESSIONS = {
  boats: {
    commit: '🦆 Add a duck, a turtle and a shark',
    files: { 'src/boats.mjs': "// Who races. `speed` is metres per second.\nexport const boats = [\n  { name: 'Rowers', emoji: '🚣', speed: 5 },\n  { name: 'Duck', emoji: '🦆', speed: 3 },\n  { name: 'Turtle', emoji: '🐢', speed: 2 },\n  { name: 'Shark', emoji: '🦈', speed: 8 },\n];\n" },
  },
  weather: {
    commit: '🌦️ Weather that slows the boats',
    files: {
      'src/weather.mjs': weather,
      'test/weather.test.mjs': "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { weather } from '../src/weather.mjs';\n\ntest('sun does not slow a boat, wind does', () => {\n  assert.equal(weather(0).drag, 1);\n  assert.ok(weather(2).drag < 1);\n});\n",
    },
  },
  podium: {
    commit: '🏆 Medals for the three fastest',
    files: {
      'src/podium.mjs': podium('b.seconds - a.seconds'), // the planted bug: the slowest wins
      'test/podium.test.mjs': "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { podium } from '../src/podium.mjs';\n\ntest('the fastest boat gets gold', () => {\n  const p = podium([{ name: 'slow', seconds: 9 }, { name: 'fast', seconds: 1 }]);\n  assert.equal(p[0].name, 'fast');\n  assert.equal(p[0].medal, '🥇');\n});\n",
    },
  },
  'podium-fix': { from: 'worktree-podium', commit: '🩹 Podium: the fastest wins, not the slowest', files: { 'src/podium.mjs': podium('a.seconds - b.seconds') } },
  'race-day': {
    commit: '🏁 npm start runs the whole race',
    files: {
      'src/cli.mjs': cli,
      'test/race.test.mjs': "import assert from 'node:assert/strict';\nimport { execFileSync } from 'node:child_process';\nimport { test } from 'node:test';\n\ntest('the race runs and the shark wins', () => {\n  const out = execFileSync(process.execPath, ['src/cli.mjs'], { encoding: 'utf8' });\n  assert.match(out, /🥇 🦈 Shark/);\n});\n",
    },
  },
};

/* ---------- making it ---------- */

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (dir, files) => {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
};

/** Removes an earlier tutorial at `dir`. Throws when something else is there. True when it removed one. */
export function clean(dir) {
  if (!existsSync(dir)) return false;
  if (!existsSync(join(dir, MARK))) {
    if (!readdirSync(dir).length) return false;
    throw new Error(`${dir} exists and is not from crew tutorial: pick another with --dir <path>`);
  }
  rmSync(dir, { recursive: true, force: true });
  return true;
}

/** Writes the example project as a git repo with its lane. Returns its path. */
export function plant(dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, MARK), 'Made by `crew tutorial`. `crew tutorial clean` removes this folder.\n');
  const at = join(dir, NAME);
  mkdirSync(at);
  git(at, 'init', '--quiet');
  git(at, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  // its own identity, and none of your global signing or hooks
  for (const [k, v] of [['user.name', 'crew tutorial'], ['user.email', 'tutorial@crew.invalid'], ['commit.gpgsign', 'false'], ['core.hooksPath', '.git/hooks']]) git(at, 'config', k, v);
  put(at, PROJECT);
  git(at, 'add', '-A');
  git(at, 'commit', '--quiet', '-m', '🌱 A regatta with one boat');
  git(at, 'branch', 'dev');
  return realpathSync(at);
}

/** tick()'s environment with scripted sessions: a launch makes the real worktree and `work()` does the turn. */
export function scriptedEnv(base) {
  const sessions = new Map();
  let n = 0;
  return {
    env: {
      ...base,
      agents: () => [...sessions.values()].map(({ id, state }) => ({ id, state })),
      launch: ({ cwd, id }) => {
        const r = spawnSync(process.execPath, [HOOK], { cwd, input: JSON.stringify({ cwd, name: id }), encoding: 'utf8' });
        if (r.status !== 0) return { ok: false, agent: null, out: r.stderr };
        const agent = `demo${String(++n).padStart(4, '0')}`;
        sessions.set(agent, { id: agent, unit: id, wt: r.stdout.trim(), state: 'working' });
        return { ok: true, agent, out: '' };
      },
      stop: () => true,
      nudge: () => false,
      turnOver: () => null,
      reap: () => [],
      gc: () => ({ freedGB: 0 }),
      notify: () => {},
      // the example is tiny: a full disk or a busy machine does not matter here
      freeGB: () => 999,
      load: () => 0,
      usage: () => null,
    },
    /** Every working session does its work and commits. Returns [{ unit, commit }]. */
    work: () =>
      [...sessions.values()].filter((s) => s.state === 'working').map((s) => {
        const todo = SESSIONS[s.unit];
        if (!todo) throw new Error(`the tutorial has no script for ${s.unit}`);
        if (todo.from) git(s.wt, 'merge', '--quiet', '--no-edit', todo.from);
        put(s.wt, todo.files);
        git(s.wt, 'add', '-A');
        git(s.wt, 'commit', '--quiet', '-m', todo.commit);
        s.state = 'done';
        return { unit: s.unit, commit: todo.commit };
      }),
  };
}

/* ---------- the tour ---------- */

const ICON = { queued: '⏳', running: '🚣', landed: '🛬', blocked: '🚧' };

/**
 * The whole tour. `say` prints, `next(what)` waits between chapters. Returns what happened, for the
 * test: { path, units, release, race }. Sets this process's CREW_HOME: run it in a process of its own.
 */
export async function tour({ dir, say = console.log, next = async () => {}, board = async () => null }) {
  Object.assign(process.env, {
    CREW_HOME: join(dir, 'state'),
    CREW_TUTORIAL: '1',
    CREW_GARDEN: 'off',
    LANES_NO_NOTIFY: '1',
    CREW_CLAUDE: join(import.meta.dirname, 'tutorial-claude.mjs'),
    CREW_APP_PORT: process.env.CREW_TUTORIAL_PORT || '4799',
  });
  const state = await import('./engine/state.mjs');
  const { defaultEnv, endRun, tick } = await import('./engine/tick.mjs');
  const { startRun } = await import('./engine/run.mjs');
  const { applyPlan } = await import('./engine/planner.mjs');
  const { round, writeStatusFile } = await import('./runner/runner.mjs');
  const { loopFile } = await import('./engine/bg.mjs');
  const { buildId } = await import('./engine/build.mjs');

  const units = () => state.readQueue(NAME).units;
  const show = () => say(units().map((u) => `   ${ICON[u.state] || '▫️'}  ${u.id.padEnd(11)} ${u.state.padEnd(8)} ${u.state === 'blocked' ? u.result : u.scope}`).join('\n'));
  let chapter = 0;
  const title = (t) => say(`\n${++chapter}/7  ${t}\n`);

  title('🌱 A project');
  const path = plant(dir);
  // this process is the loop and the runner here: the board should not say that they are missing
  state.writeJson(loopFile(), { pid: process.pid, startedAt: new Date().toISOString(), build: buildId() });
  writeStatusFile({ current: null, build: buildId() });
  setInterval(() => existsSync(dir) && writeStatusFile(), MIN).unref();
  state.addRepo(path);
  say(`   ${path}\n   A tiny boat race with one boat. main is the release branch; dev is the 🏊 lane where work lands.\n   .claude/project.json tells crew how to check it.`);
  const url = await board();
  if (url) say(`\n   📺 The board: ${url}   (watch it change as you go)`);
  await next('read the plan');

  title('📋 A plan becomes 🧩 units');
  const plan = join(path, 'docs', 'plans', 'race-day.md');
  say(PROJECT['docs/plans/race-day.md'].trim().split('\n').map((l) => `   │ ${l}`).join('\n'));
  applyPlan(NAME, path, { units: UNITS.map((u) => ({ ...u, plan, sections: [u.section], budgetMin: 20 })) });
  say('\n   Normally Claude cuts the plan. Here is the result:\n');
  show();
  say('\n   race-day waits for the other three.');
  await next('start the crew');

  title('🚣 The crew rows');
  const now = Date.now();
  await startRun({ stopLaunchAt: new Date(now + 240 * MIN).toISOString(), greenBy: new Date(now + 300 * MIN).toISOString() });
  const { env, work } = scriptedEnv(defaultEnv());
  await tick(env);
  show();
  say('\n   Three units at once, each in a 🌳 worktree of its own, so nobody steps on your checkout:\n');
  say(git(path, 'worktree', 'list').split('\n').slice(1).map((l) => `   🌳 ${l.replace(`${path}/`, '')}`).join('\n'));
  await next('let them finish');

  title('🛬 Landing, and a 🚧 refused one');
  for (const w of work()) say(`   ✍️  ${w.unit.padEnd(11)} committed “${w.commit}”`);
  say('\n   Before a branch lands, crew merges it with the lane and runs your quick tests on the result…\n');
  await tick(env);
  show();
  const refused = units().find((u) => u.id === 'podium')?.state === 'blocked';
  if (refused) say('\n   podium gave gold to the slowest boat. Its test caught that, so it never reached the lane.\n   crew sent one retry, podium-fix, and told it why.');
  await next('see the retry');

  title('🩹 The retry lands');
  for (let i = 0; i < 6 && units().some((u) => ['queued', 'running'].includes(u.state)); i++) {
    for (const w of work()) say(`   ✍️  ${w.unit.padEnd(11)} committed “${w.commit}”`);
    await tick(env);
  }
  say('');
  show();
  const open = units().filter((u) => u.state !== 'landed' && units().find((x) => x.id === u.fixedBy)?.state !== 'landed');
  if (open.length) throw new Error(`the tutorial got stuck: ${open.map((u) => `${u.id} ${u.state} (${u.result || 'no reason'})`).join(', ')}`);
  say('\n   race-day started by itself once everything it waited for was in.');
  await next('test the lane');

  title('🧪 The gate, then 🚀 main');
  const before = git(path, 'rev-parse', '--short', 'main');
  state.requestTest(NAME, { reason: 'tutorial' });
  const line = await round({ free: () => 999, quiet: true });
  const after = git(path, 'rev-parse', '--short', 'main');
  if (before === after) throw new Error(`the tutorial's lane was not released: ${line}`);
  say(`   The runner tests the lane as a whole. 🟢 Green, so main moved: ${before} → ${after}.\n   Red never gets there: crew finds the land that broke it and takes it out again.\n`);
  say(git(path, 'log', '--no-merges', '--topo-order', '--reverse', '--format=🟢 %h %s', 'main').split('\n').map((l) => `   ${l}`).join('\n'));
  await next('race!');

  title('🏁 Race day');
  const race = execFileSync(process.execPath, ['src/cli.mjs'], { cwd: path, encoding: 'utf8' });
  say(race.trimEnd().split('\n').map((l) => `   ${l}`).join('\n'));
  const run = state.activeRun();
  if (run) await endRun(run, state.repos(), { [NAME]: state.readQueue(NAME) }, env);
  return { path, units: units(), release: { before, after }, race };
}

const valueOf = (args, name) => {
  const i = args.indexOf(name);
  if (i < 0) return null;
  if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`${name} needs a value`);
  return args[i + 1];
};

/** `crew tutorial …` */
export async function tutorial(args) {
  const dir = resolve(valueOf(args, '--dir') || join(homedir(), 'crew-tutorial'));
  if (args[0] === 'clean') return console.log(clean(dir) ? `🧹 removed ${dir}` : `nothing to remove at ${dir}`);
  const live = process.stdin.isTTY && process.stdout.isTTY && !args.includes('--fast');
  let app = null;
  let up = false;
  const board = async () => {
    if (!live || args.includes('--no-board')) return null;
    app = await import('./ui/server.mjs');
    const a = await app.ensureApp();
    if (a.state === 'failed') return console.log(`\n   (no board: ${a.why})`), null;
    up = true;
    if (process.platform === 'darwin') spawnSync('open', [a.url]);
    return a.url;
  };
  const rl = live ? createInterface({ input: process.stdin, output: process.stdout }) : null;
  const quit = new AbortController();
  rl?.on('SIGINT', () => quit.abort());
  const next = async (what) => rl && void (await rl.question(`\n   ⏎  Enter: ${what} `, { signal: quit.signal }));

  console.log('\n🚣 crew tutorial\n\n   One small project, one plan, all the way to main. About 3 minutes.\n   The crew here is scripted: no Claude, no tokens. The git, the tests and the board are real.');
  if (clean(dir)) console.log(`   (started over: the last tutorial in ${dir} is replaced)`);
  try {
    const { path } = await tour({ dir, next, board });
    console.log(`\n🎉 That is all of crew.\n\n   Look around      cd ${path} && git log --graph --oneline\n   Your own project crew add ~/Code/my-app --setup     (then see “Your first project” in the README)\n   Clean up         crew tutorial clean${valueOf(args, '--dir') ? ` --dir ${dir}` : ''}\n`);
    if (up) await next('close the board');
  } catch (e) {
    if (e.name !== 'AbortError') throw e;
    console.log(`\n\n   Stopped. crew tutorial starts over; crew tutorial clean removes ${dir}.`);
  } finally {
    rl?.close();
    if (up) await app.stopApp();
  }
}
