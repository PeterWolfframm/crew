// Split suites: which files make which part, what a part reruns on, and a whole gate, land and confirm
// over them. Throwaway repos only.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

process.env.CREW_HOME = mkdtempSync(join(tmpdir(), 'crew-split-home-'));
process.env.LANES_NO_NOTIFY = '1';

const { partsOf, pick, splitProblem, splitStage, withFiles } = await import('../plugin/lib/lanes/split.mjs');
const { confirmRed, readStatus, runGate } = await import('../plugin/lib/lanes/gate.mjs');
const { runLandTests } = await import('../plugin/lib/lanes/land.mjs');
const { lookup, stageKey, storePass } = await import('../plugin/lib/lanes/stage-cache.mjs');
const { guessChecks } = await import('../cli/engine/onboard.mjs');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
let dir;
const put = (files) => {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
};
const commit = (files = {}) => {
  put(files);
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '--allow-empty', '-m', 'c');
  return git(dir, 'rev-parse', 'HEAD');
};
const ok = "import { test } from 'node:test'; test('fine', () => {});\n";
const bad = (name) => `import { test } from 'node:test'; test('${name}', () => { throw new Error('no'); });\n`;
// the stages run `node --test` inside this `node --test`: with its context they would report here and exit 0
const NODE = ['env', '-u', 'NODE_TEST_CONTEXT', process.execPath, '--test'];
const T = { name: 'test', cmd: [...NODE, '{files}'], split: 'test/**/*.test.mjs', retries: 0 };
const config = (gate, land = []) => ({ '.claude/project.json': JSON.stringify({ land: 'main', checks: { gate, land } }) });
const gate = (o = {}) => runGate({ cwd: dir, lane: 'main', ...o });
const said = (r) => r.stages.map((s) => `${s.name} ${s.status}`);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'crew-split-'));
  git(dir, 'init', '--quiet', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 'T');
  put({ '.gitignore': '.claude/worktrees/\n' });
});

describe('partsOf()', () => {
  const names = (files, max) => partsOf(files, max).map((p) => p.name);
  it('a part per directory; per file when they share one', () => {
    assert.deepEqual(names(['t/api/a.py', 't/api/v1/b.py', 't/core/c.py', 't/d.py']), ['api', 'core', 'root']);
    assert.deepEqual(names(['t/a.test.mjs', 't/b.test.mjs']), ['a', 'b']);
  });
  it('never more than max, and never loses a file', () => {
    const files = Array.from({ length: 40 }, (_, i) => `t/${String(i).padStart(2, '0')}.test.js`);
    const parts = partsOf(files, 7);
    assert.equal(parts.length, 7);
    assert.deepEqual(parts.flatMap((p) => p.files), files);
    assert.equal(new Set(parts.map((p) => p.name)).size, 7);
  });
});

describe('splitStage()', () => {
  it('fills {files} in as arguments, or quoted inside a shell line', () => {
    assert.deepEqual(withFiles(['pytest', '{files}', '-q'], ['a', 'b c']), ['pytest', 'a', 'b c', '-q']);
    assert.deepEqual(withFiles(['sh', '-c', 'cd x && pytest {files}'], ["it's", '$&']), ['sh', '-c', "cd x && pytest 'it'\\''s' '$&'"]);
  });
  it('`from`: the files as the command sees them', () => {
    commit({ 'pipelines/tests/a/test_x.py': '', 'pipelines/tests/b/test_y.py': '' });
    const c = { name: 'p', cmd: ['sh', '-c', 'cd pipelines && pytest {files}'], split: { files: 'pipelines/tests/**/test_*.py', from: 'pipelines/' } };
    assert.deepEqual(splitStage(dir, c).map((p) => [p.name, p.cmd[2]]), [['p/a', "cd pipelines && pytest 'tests/a/test_x.py'"], ['p/b', "cd pipelines && pytest 'tests/b/test_y.py'"]]);
  });
  it('runs whole when it cannot split: one file, no match, no {files}', () => {
    commit({ 'test/a.test.mjs': ok });
    assert.deepEqual(splitStage(dir, T).map((p) => [p.name, p.cmd.length]), [['test', NODE.length]]);
    assert.deepEqual(splitStage(dir, { ...T, split: 'nothing/*' }).map((p) => p.name), ['test']);
    const wrong = { ...T, cmd: ['npm', 'test'] };
    assert.match(splitProblem(wrong), /\{files\}/);
    assert.deepEqual(splitStage(dir, wrong).map((p) => p.cmd), [['npm', 'test']]);
    assert.equal(splitProblem({ name: 'x', cmd: ['true'] }), null);
  });
  it('pick(): a part, all parts, the suite before it was split, or nothing left of it', () => {
    const parts = [{ name: 'test/a', of: 'test' }, { name: 'test/b', of: 'test' }];
    assert.deepEqual(pick(parts, 'test/a').stages.map((s) => s.name), ['test/a']);
    assert.equal(pick(parts, 'test').stages.length, 2);
    assert.deepEqual(pick([{ name: 'test' }], 'test/a').stages.map((s) => s.name), ['test']);
    assert.equal(pick(parts, 'test/new').gone, true);
    assert.deepEqual(pick(parts, 'lint'), { stages: [] });
  });
});

describe('a gate over a split suite', () => {
  const tree = { 'src.mjs': '1', 'test/api/a.test.mjs': ok, 'test/core/b.test.mjs': ok, 'test/db/c.test.mjs': ok };
  it('a changed test reruns its part, changed code reruns all', async () => {
    commit({ ...config([T]), ...tree });
    assert.deepEqual(said(await gate()), ['test/api pass', 'test/core pass', 'test/db pass']);
    commit({ 'test/api/a.test.mjs': `${ok}// more\n` });
    assert.deepEqual(said(await gate()), ['test/api pass', 'test/core cached', 'test/db cached']);
    commit({ 'src.mjs': '2' });
    assert.deepEqual(said(await gate()), ['test/api pass', 'test/core pass', 'test/db pass']);
  });
  it('names every red part, stops before the next stage, and reruns only what was red', async () => {
    commit({ ...config([T, { name: 'after', cmd: ['true'] }]), ...tree, 'test/api/a.test.mjs': bad('one'), 'test/db/c.test.mjs': bad('two') });
    const r = await gate();
    assert.deepEqual(said(r), ['test/api fail', 'test/core pass', 'test/db fail']);
    assert.equal(r.ok, false);
    const red = readStatus(join(dir, '.git', 'gate')).lanes.main.lastRed;
    assert.deepEqual([red.stage, red.failures], ['test/api', ['one']]);
    commit({ 'test/api/a.test.mjs': ok, 'test/db/c.test.mjs': ok });
    assert.deepEqual(said(await gate()), ['test/api pass', 'test/core cached', 'test/db pass', 'after pass']);
  });
  it('`uses`: a part reruns only on what it depends on, shared test files included', async () => {
    const s = { ...T, split: { files: T.split, uses: { api: ['api.mjs'] } } };
    commit({ ...config([s]), ...tree, 'api.mjs': '1', 'test/helper.mjs': '1' });
    await gate();
    const api = async () => said(await gate())[0];
    commit({ 'src.mjs': '2' });
    assert.equal(await api(), 'test/api cached');
    commit({ 'api.mjs': '2' });
    assert.equal(await api(), 'test/api pass');
    commit({ 'test/helper.mjs': '2' });
    assert.equal(await api(), 'test/api pass');
    const part = splitStage(dir, s)[0];
    const key = stageKey(dir, 'HEAD', part, {});
    const g = join(dir, '.git', 'gate');
    storePass(g, key, { stage: part.name, sha: 'x', at: new Date(Date.now() - 25 * 3_600_000).toISOString() });
    assert.ok(lookup(g, key));
    assert.equal(lookup(g, key, part), null, 'a day old: run it for real');
  });
  it('a suite that hangs in two parts is not waited for in all of them', async () => {
    const hang = { name: 'test', cmd: ['sh', '-c', 'sleep 30 # {files}'], split: T.split, timeoutMin: 0.005, retries: 0 };
    commit({ ...config([hang]), ...tree });
    const r = await gate();
    assert.deepEqual(said(r), ['test/api timeout', 'test/core timeout']);
    assert.equal(r.inconclusive, 'test/api');
  });
  it('confirm and probe: the suite before it was split counts, and a part that did not exist cannot have failed', async () => {
    const first = commit({ ...config([{ ...T, split: undefined, cmd: [...NODE, 'test/api/a.test.mjs', 'test/core/b.test.mjs'] }]), ...tree });
    await gate();
    commit({ ...config([T]), 'test/api/a.test.mjs': bad('one') });
    assert.equal((await gate()).ok, false);
    assert.deepEqual([(await confirmRed({ cwd: dir, lane: 'main' })).result, readStatus(join(dir, '.git', 'gate')).lanes.main.lastRed.reference], ['code', first]);
    const here = commit({ 'test/api/a.test.mjs': ok });
    assert.deepEqual(await gate({ sha: here, only: 'test/new' }), { sha: here, lane: 'main', probe: true, ok: true, stages: [] });
    const all = await gate({ sha: here, only: 'test' });
    assert.deepEqual([all.ok, all.stages.at(-1).name], [true, 'test']);
  });
  it('a file name does not make a part heavy', async () => {
    commit({ ...config([T]), 'test/live/a.test.mjs': ok, 'test/b/b.test.mjs': ok });
    const heavy = [];
    await gate({ beforeStage: async (c) => heavy.push(c.heavy) });
    assert.deepEqual(heavy, [false, false]);
  });
});

describe('a land over a split suite', () => {
  it('tests only the parts the branch changed, and says which one broke', () => {
    const laneSha = commit({ ...config([], [T]), 'test/api/a.test.mjs': ok, 'test/core/b.test.mjs': ok });
    git(dir, 'checkout', '--quiet', '-b', 'unit');
    commit({ 'test/api/a.test.mjs': `${ok}// more\n` });
    const o = { lane: 'main', laneSha, slots: 1, waitMin: 0, cap: 1 };
    const r = runLandTests(dir, o);
    assert.deepEqual([r.ok, r.tested], [true, ['test/api']]);
    commit({ 'test/core/b.test.mjs': bad('two') });
    const b = runLandTests(dir, o);
    assert.deepEqual([b.ok, b.stage, b.failures], [false, 'test/core', ['two']]);
  });
});

describe('a new project gets a split only when its test files are certain', () => {
  const test = (files) => {
    rmSync(join(dir, 'package.json'), { force: true });
    commit(files);
    return guessChecks(dir).gate[0];
  };
  const pkg = (script) => ({ 'package.json': JSON.stringify({ scripts: { test: script } }) });
  it('node --test and vitest', () => {
    const files = { 'test/a.test.mjs': ok, 'test/b.test.mjs': ok };
    assert.deepEqual(test({ ...pkg("node --test 'test/*.test.mjs'"), ...files }), { name: 'test', cmd: ['node', '--test', '{files}'], split: 'test/*.test.mjs' });
    assert.deepEqual(test({ ...pkg('X=1 node --test'), ...files }), { name: 'test', cmd: ['npm', 'run', 'test'] });
    assert.deepEqual(test({ ...pkg('vitest run'), ...files }).cmd, ['npm', 'run', 'test', '--', '{files}']);
    assert.equal(test({ ...pkg('vitest run'), 'vite.config.js': 'export default { test: { include: ["x"] } }' }).split, undefined);
  });
  it('pytest, unless it has options or files of its own', () => {
    const py = { 'pyproject.toml': '[project]\n', 'tests/a/test_a.py': '', 'tests/b/test_b.py': '' };
    assert.deepEqual(test(py), { name: 'pytest', cmd: ['pytest', '{files}'], split: ['tests/**/test_*.py', 'tests/**/*_test.py'] });
    assert.equal(test({ ...py, 'src/test_inline.py': '' }).split, undefined);
    git(dir, 'rm', '--quiet', 'src/test_inline.py');
    assert.equal(test({ 'pyproject.toml': '[tool.pytest.ini_options]\naddopts = "-m fast"\n' }).split, undefined);
    assert.ok(readFileSync(join(dir, 'pyproject.toml')));
  });
});
