// The gate's per-stage pass cache: a stage that passed on these inputs with this command is not run
// again. gate.mjs looks a stage up before running it and stores its clean passes; everything else
// (a fail, a timeout, a sleep, a flaky pass) is never stored.
//
// Key: sha256 of the stage name, its cmd with the tokens that change results filled in ({base},
// {main}; never {jobs}, which only sizes the run), its `inputs`, and its input tree:
//   no `inputs`          the commit's tree id (`<sha>^{tree}`)
//   `inputs: [pathspec]` the hash of the file listing those pathspecs select at that commit (mode,
//                        blob id, path; read with `git diff-tree` against the empty tree, since
//                        `git ls-tree` takes no `:(exclude)` magic), so `["web"]` ignores a Python
//                        change and `[":(exclude)web"]` ignores a web one
// A stage with `cache: false` is never looked up or stored.
//
// Store: <common>/gate/stage-pass.json  { entries: { <key>: { stage, sha, at } } }, the newest
// MAX_ENTRIES kept. A hit is recorded as { status: 'cached', ok: true, from: <sha it passed at> }.

import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readJson, runGit, writeJson } from './core.mjs';
import { expand } from './project.mjs';

export const MAX_ENTRIES = 2000;
const FILE = 'stage-pass.json';

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

/** The input tree id of stage `c` at commit `sha`, or null when git cannot say. */
export function inputTree(cwd, sha, c) {
  if (!Array.isArray(c.inputs) || !c.inputs.length) {
    const r = runGit(cwd, 'rev-parse', '--verify', '--quiet', `${sha}^{tree}`);
    return r.ok ? r.out : null;
  }
  const empty = runGit(cwd, 'hash-object', '-t', 'tree', '/dev/null');
  if (!empty.ok) return null;
  const r = runGit(cwd, 'diff-tree', '-r', '--no-renames', '--no-commit-id', empty.out, sha, '--', ...c.inputs.map(String));
  return r.ok ? sha256(r.out) : null;
}

/** The cache key of stage `c` at `sha`, or null when the stage opts out or the tree is unreadable. */
export function stageKey(cwd, sha, c, tokens = {}) {
  if (c.cache === false) return null;
  const tree = inputTree(cwd, sha, c);
  if (!tree) return null;
  const { jobs: _jobs, ...rest } = tokens;
  const cmd = expand(c.cmd || [], rest); // {jobs} stays a literal: it changes speed, not the result
  return sha256(JSON.stringify({ name: c.name, cmd, inputs: c.inputs || null, tree }));
}

const read = (gateDir) => readJson(join(gateDir, FILE), null)?.entries || {};

/** The stored pass for `key`: { stage, sha, at } or null. `maxAgeH`: an older one does not count (a part whose inputs are a list someone wrote, split.mjs `uses`). */
export function lookup(gateDir, key, { maxAgeH = null } = {}) {
  const hit = key ? read(gateDir)[key] || null : null;
  return hit && maxAgeH && !(Date.now() - Date.parse(hit.at) < maxAgeH * 3_600_000) ? null : hit;
}

/** Stores a clean pass of `stage` at `sha` under `key`, keeping the newest MAX_ENTRIES. */
export function storePass(gateDir, key, { stage, sha, at = new Date().toISOString() }) {
  if (!key) return;
  const entries = { ...read(gateDir), [key]: { stage, sha, at } };
  const keep = Object.entries(entries)
    .sort((a, b) => String(b[1].at).localeCompare(String(a[1].at)))
    .slice(0, MAX_ENTRIES);
  writeJson(join(gateDir, FILE), { entries: Object.fromEntries(keep) });
}

/** The stage record of a hit: counts as a pass, says where it came from. */
export const cachedStage = (c, hit) => ({
  name: c.name,
  blocking: c.blocking !== false,
  ok: true,
  status: 'cached',
  from: hit.sha,
  ms: 0,
  sleptMs: 0,
  tail: `cached: passed on the same inputs at ${String(hit.sha).slice(0, 9)} (${hit.at})`,
  failures: [],
});

/** `lint:cached, test:cached` for a run's (or a running gate's) cached stage names; '' for none. */
export const cachedNote = (names) => (names?.length ? names.map((n) => `${n}:cached`).join(', ') : '');
