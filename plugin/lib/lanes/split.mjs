// Splitting a test stage into parts. One big suite is one verdict: a single failing or hanging test
// reruns everything, and one changed test file runs them all again. A check with `split` becomes
// several stages instead, `<name>/<part>`, and everything the gate and the land tests do per stage
// then works per part: the pass cache, the one retry, the timeout, the failing tests, the bisect.
//
//   split: "tests/**/test_*.py"                  the test files, as a git glob
//   split: { files: <glob> | [globs],
//            from?: "pipelines",                 the dir the command runs in: {files} is relative to it
//            max?: 12,                           at most this many parts
//            uses?: { <part>: [pathspecs] } }    what a part depends on (see below)
//
// `cmd` takes the part's files as {files}: an argument of its own becomes one argument per file; inside
// a longer argument (sh -c "… {files}") they are put in quoted. Files share a part by directory; files
// all in one directory are a part each. More than `max` parts are joined, neighbours first.
//
// What a part reruns on (its pass-cache inputs): anything in the stage's `inputs` except the other
// parts' test files. So a changed test reruns its own part, and changed code reruns all: crew does not
// guess what a test imports. `uses` narrows that for one part to its own files, what is listed, the
// shared files beside the tests (fixtures, conftest) and the root manifests; a part narrowed this way
// still runs for real at least every `MAX_AGE_H` hours, so a forgotten path shows within a day.

import { posix } from 'node:path';
import { runGit } from './core.mjs';

export const MAX_PARTS = 12;
export const MAX_AGE_H = 24;

const list = (v) => (Array.isArray(v) ? v : v ? [v] : []).map(String);
const quote = (f) => `'${f.replaceAll("'", `'\\''`)}'`;
/** A change here can change any verdict, whatever a part says it uses. */
const MANIFESTS = ['.claude/project.json', 'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'pyproject.toml', 'uv.lock', 'Cargo.toml', 'Cargo.lock'];

/** The split settings of a check, or null when it has none (or none that can work: `splitProblem`). */
export function splitOf(c) {
  if (!c?.split) return null;
  const s = typeof c.split === 'object' && !Array.isArray(c.split) ? c.split : { files: c.split };
  return { files: list(s.files), from: s.from ? posix.normalize(String(s.from)).replace(/\/$/, '') : null, max: Math.max(1, Math.floor(Number(s.max)) || MAX_PARTS), uses: s.uses || {} };
}

/** What is wrong with a check's `split`, in words; null when nothing is. */
export function splitProblem(c) {
  const s = splitOf(c);
  if (!s) return null;
  if (!s.files.length) return '`split` names no test files';
  if (!Array.isArray(c.cmd) || !c.cmd.some((a) => String(a).includes('{files}'))) return '`split` needs {files} in `cmd`: without it every part would run the whole suite';
  return null;
}

/** cmd with {files} filled in. */
export const withFiles = (cmd, files) => cmd.flatMap((a) => (String(a) === '{files}' ? files : [String(a).replaceAll('{files}', () => files.map(quote).join(' '))]));

const dirsOf = (f) => f.split('/').slice(0, -1);
/** The directory all `files` are under. */
function rootOf(files) {
  let root = dirsOf(files[0]);
  for (const f of files) {
    const d = dirsOf(f);
    let i = 0;
    while (i < root.length && root[i] === d[i]) i++;
    root = root.slice(0, i);
  }
  return root.join('/');
}

/** Files → parts [{ name, files }], in name order. Pure. */
export function partsOf(files, max = MAX_PARTS) {
  if (!files.length) return [];
  const sorted = [...new Set(files)].sort();
  const root = rootOf(sorted);
  const rel = (f) => (root ? f.slice(root.length + 1) : f);
  const oneDir = sorted.every((f) => !rel(f).includes('/'));
  const groups = new Map();
  for (const f of sorted) {
    const r = rel(f);
    // the top directory under the root; files right in the root share the part `root`
    const name = oneDir ? r.replace(/(\.(test|spec))?\.[^.]+$/, '') : r.includes('/') ? r.split('/')[0] : 'root';
    groups.set(name, [...(groups.get(name) || []), f]);
  }
  let parts = [...groups].map(([name, fs]) => ({ name, files: fs })).sort((a, b) => (a.name < b.name ? -1 : 1));
  while (parts.length > max) {
    // join the two neighbours with the fewest files between them
    let at = 0;
    for (let i = 1; i < parts.length - 1; i++) if (parts[i].files.length + parts[i + 1].files.length < parts[at].files.length + parts[at + 1].files.length) at = i;
    const [a, b] = [parts[at], parts[at + 1]];
    parts = [...parts.slice(0, at), { name: `${a.name.split('..')[0]}..${b.name.split('..').at(-1)}`, files: [...a.files, ...b.files] }, ...parts.slice(at + 2)];
  }
  return parts;
}

/**
 * One check → the stages it runs as in the checkout at `cwd`: its parts (`of` = the check's name), or
 * the check itself when it has no usable split. With no file to split it runs whole, {files} left out,
 * so a glob that stops matching is the suite's own verdict and never a pass over nothing.
 */
export function splitStage(cwd, c) {
  const s = splitOf(c);
  if (!s) return [c];
  const { split: _split, ...whole } = c;
  if (splitProblem(c)) return [whole];
  const r = runGit(cwd, 'ls-files', '-z', '--', ...s.files.map((g) => `:(glob)${g}`));
  const files = r.ok ? r.out.split('\0').filter(Boolean) : [];
  const parts = partsOf(files, s.max);
  if (parts.length < 2) return [{ ...whole, cmd: withFiles(c.cmd, []) }];
  const root = rootOf([...files].sort());
  return parts.map((p) => {
    const others = parts.filter((x) => x !== p).flatMap((x) => x.files);
    const uses = s.uses[p.name] ? list(s.uses[p.name]) : null;
    const inputs = uses ? [...p.files.map((f) => `:(literal)${f}`), ...uses, ...(root ? [root] : []), ...MANIFESTS] : list(c.inputs);
    return {
      ...whole,
      name: `${c.name}/${p.name}`,
      of: c.name,
      cmd: withFiles(c.cmd, p.files.map((f) => (s.from ? posix.relative(s.from, f) : f))),
      inputs: [...inputs, ...others.map((f) => `:(exclude,literal)${f}`)],
      ...(uses ? { maxAgeH: MAX_AGE_H } : {}),
    };
  });
}

export const splitStages = (cwd, checks) => checks.flatMap((c) => splitStage(cwd, c));

/** Whether stage `name` is `of` or a part of it: `test/api` is of `test`. */
export const partOf = (name, of) => name !== of && String(name).startsWith(`${of}/`);

/**
 * The stages a rerun of just `only` means among `stages` (a probe at another commit): the stage or part
 * of that name; every part of it when it is split here; the whole stage when it was not split yet.
 * `gone`: it is split here too and this part has no files, so there is nothing that could fail.
 */
export function pick(stages, only) {
  const same = stages.filter((c) => c.name === only || c.of === only);
  if (same.length) return { stages: same };
  if (stages.some((c) => c.of && partOf(only, c.of))) return { stages: [], gone: true };
  return { stages: stages.filter((c) => partOf(only, c.name)) };
}
