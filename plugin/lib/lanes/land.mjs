// Land a branch in a lane. The branch has passed the build checks (the Stop hook ran them); landing
// merges the lane into the branch first, reruns the build checks only when that merge brought
// something in, runs the land guards and the land tests on the merged tree, then merges the branch
// into the lane with --no-ff.
//
// The lane is landed into where it lives:
//   - checked out in a worktree (the user on the lane in the main checkout): `git merge` there, as
//     a teammate's pull would; git refuses when the user's uncommitted files are in the way
//     (`lane-dirty`), and nothing is touched
//   - checked out nowhere: the merge is made in the scratch worktree .claude/worktrees/land and the
//     lane ref moves by compare-and-swap (`update-ref <new> <old>`), so a land never rewinds another
//
// A conflict only in generated files (attribute `generated` in .gitattributes, e.g. lineage.md)
// does not block: the land takes one side, reruns the generator on the merged tree, stages the
// files and commits the merge (`resolveGenerated`). Any other conflicted file still hands back.
//
// Land guards (`landGuards` in .claude/project.json, { name, cmd, when?, whenCmd? }) run in the
// branch's own worktree after the lane is merged in, with {base} = the lane rev it lands on. Exit 0
// passes (a guard may commit a fix-up on the branch, e.g. a regenerated golden file); stdout lines
// starting with `note:` are passed on. Non-zero refuses the land (`guard-failed`) with its output.
//
// Land tests (`checks.land`, stages shaped like `checks.gate`) run after the guards, in the branch's
// worktree on the merged tree, with {base} = the lane rev and {jobs}, so a unit finds and fixes its
// own breakage before it lands instead of a fix unit finding it in the lane later. Each stage runs
// as the gate runs it (land-stage.mjs → gate.mjs `runCheck`). A pass is remembered per (stage cmd,
// merged tree) in <common>/hooks/land-passes.json, so a repeated stop does not rerun it. At most
// `landSlots` land-test runs at once on the machine (~/.crew/runner/config.json, default 2; mkdir
// locks in ~/.crew/land-slots, a dead owner's slot is freed); a land waits `landWaitMin` (default
// 10) for one, else it is `busy`. A failure is `test-failed`, unless every failing test also fails
// at the lane head in the gate's records (<common>/gate): that is the lane's red, the land goes on
// with a note. A timeout, a stage interrupted by sleep, or a stage that could not run lands with a
// note: the runner's gate still covers it, a land never blocks on infrastructure.
//
// Results: landed | nothing (already in the lane) | dirty | conflict | build-failed | guard-failed |
// test-failed | lane-dirty | lane-behind (the lane lacks unreleased commits of the lane it took over
// from) | busy (another land holds the lock, or no land-test slot came free) | error

import { applies, expand, project, runChecks } from './project.mjs';
import { notify } from '../notify.mjs';
import { crewPath } from '../home.mjs';
import { readRunnerConfig } from '../runner-status.mjs';
import { forcingAt } from '../force.mjs';
import { readStatus } from './gate.mjs';
import { splitStages } from './split.mjs';
import { inputTree, lookup as lookupGatePass, stageKey, storePass as storeGatePass } from './stage-cache.mjs';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { carryLocked, conflictFiles, dirtyFiles, git, isAncestor, lock, lockOwner, merging, readJson, readState, repo, rev, runGit, snapshot, syncSubmodules, tryGit, unreleased, worktreeOf, writeJson } from './core.mjs';

/**
 * The build checks a land reruns after merging the lane in: `checks.quick` from .claude/project.json,
 * with {base} = the branch before the merge (so a `--changed` check covers what the lane brought in).
 */
export function verifyAfterMerge(cwd, base = 'HEAD') {
  const r = runChecks(cwd, project(cwd).checks.quick, { tokens: { base, main: repo(cwd).main } });
  return { ok: r.ok, out: r.out };
}

/** Runs the land guards of .claude/project.json in `cwd` against `base`. { ok, why?, detail?, notes[] } */
export function runGuards(cwd, base) {
  const notes = [];
  const tokens = { base, main: repo(cwd).main };
  for (const g of project(cwd).landGuards) {
    if (!applies(cwd, g, tokens)) continue;
    const [bin, ...args] = expand(g.cmd, tokens);
    const r = spawnSync(bin, args, { cwd, encoding: 'utf8', timeout: (g.timeoutMin || 20) * 60_000, maxBuffer: 64 << 20, env: { ...process.env, NO_COLOR: '1' } });
    const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
    notes.push(...out.split('\n').filter((l) => l.startsWith('note:')).map((l) => `${g.name}: ${l.slice(5).trim()}`));
    if (r.status !== 0) return { ok: false, why: `land guard ${g.name} refused`, detail: out.split('\n').slice(-40).join('\n'), notes };
  }
  return { ok: true, notes };
}

const STAGE_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'land-stage.mjs');
const PASSES_MAX = 200;
/** A slot older than this is free even with a live owner pid (a pid reused after a crash). */
const SLOT_STALE_MIN = 6 * 60;
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ms));

const passKey = (c, tree) => `${createHash('sha1').update(JSON.stringify(c.cmd)).digest('hex').slice(0, 16)}:${tree}`;
const passesFile = (cwd) => join(repo(cwd).common, 'hooks', 'land-passes.json');

/** Records a land-test pass for (stage cmd, tree); keeps the newest PASSES_MAX. */
function recordPass(cwd, c, tree) {
  const file = passesFile(cwd);
  const passes = { ...(readJson(file, {})?.passes || {}), [passKey(c, tree)]: new Date().toISOString() };
  const kept = Object.entries(passes).sort((a, b) => (a[1] < b[1] ? 1 : -1)).slice(0, PASSES_MAX);
  try {
    writeJson(file, { passes: Object.fromEntries(kept) });
  } catch {
    // the record only saves a rerun
  }
}

/** The minutes a land may hold the repo's land.lock: the build-check land, plus the wait for a slot and every land stage. */
export function landLockMin(cwd, waitMin = readRunnerConfig().landWaitMin) {
  const stages = splitStages(cwd, project(cwd).checks.land);
  if (!stages.length) return 10;
  return 10 + Number(waitMin ?? readRunnerConfig().landWaitMin) + stages.reduce((n, c) => n + (c.timeoutMin || 20) * ((c.retries ?? 1) + 1), 0);
}

/**
 * One of `slots` machine-wide land-test slots (mkdir locks in <crew home>/land-slots; a slot whose
 * owner pid is gone is free). Waits up to `waitMin`. Returns a release function, or null.
 */
export function takeLandSlot({ owner, slots = 2, waitMin = 10, pollMs = 5_000 }) {
  const dir = crewPath('land-slots');
  mkdirSync(dir, { recursive: true });
  const until = Date.now() + Number(waitMin || 0) * 60_000;
  for (;;) {
    for (let i = 0; i < Math.max(1, Number(slots) || 1); i++) {
      const release = lock(join(dir, `slot-${i}`), owner, SLOT_STALE_MIN);
      if (release) return release;
    }
    const left = until - Date.now();
    if (left <= 0) return null;
    sleepSync(Math.min(pollMs, left));
  }
}

/** The failing tests the gate's records give the lane head: its run record, and a lastRed at or below it. */
export function laneFailures(cwd, lane, laneSha) {
  const { gate } = repo(cwd);
  const names = new Set();
  for (const s of readJson(join(gate, 'runs', `${laneSha}.json`), null)?.stages || []) {
    if (!s.ok) for (const f of s.failures || []) names.add(f);
  }
  const red = readStatus(gate).lanes?.[lane]?.lastRed;
  if (red?.sha && (red.sha === laneSha || isAncestor(cwd, red.sha, laneSha))) for (const f of red.failures || []) names.add(f);
  return names;
}

/** One land stage, run as the gate runs it, in a child process. { status: pass|fail|timeout|slept|error, tail, failures } */
function runLandStage(cwd, c, { cap, tokens }) {
  const minutes = (c.timeoutMin || 20) * ((c.retries ?? 1) + 1) + 5;
  const r = spawnSync(process.execPath, [STAGE_SCRIPT, JSON.stringify({ cwd, check: c, cap, tokens })], { cwd, encoding: 'utf8', timeout: minutes * 60_000, maxBuffer: 64 << 20 });
  try {
    return JSON.parse(r.stdout);
  } catch {
    return { status: 'error', tail: `${r.stdout || ''}${r.stderr || ''}${r.error || ''}`.trim().split('\n').slice(-5).join('\n'), failures: [] };
  }
}

/**
 * The land tests (`checks.land`) in the branch worktree `cwd` on its merged tree, {base} = `laneSha`.
 * Stages with `inputs` are skipped when zero matching files changed relative to `laneSha`, and
 * passes are keyed by the stage's scoped input tree and shared with the gate's `stage-pass.json`.
 * { ok: true, tested: [names], notes } | { ok: false, busy: true, why } | { ok: false, stage, failures, detail, why, notes }
 */
export function runLandTests(cwd, { lane, laneSha, slots, waitMin, cap, runStage = runLandStage, log = () => {} }) {
  const cfg = readRunnerConfig();
  slots ??= cfg.landSlots;
  waitMin ??= cfg.landWaitMin;
  cap ??= cfg.cap;
  const r = repo(cwd);
  // ~/.crew/runner/config.json { noLandTests: true | ["<repo dir name>", …] }: land untested (machine-local)
  const off = cfg.noLandTests === true || (Array.isArray(cfg.noLandTests) && cfg.noLandTests.includes(basename(r.main)));
  if (off) return { ok: true, tested: [], notes: ['land tests: off on this machine (runner config noLandTests)'] };
  if (forcingAt(r.main)) return { ok: true, tested: [], notes: ['land tests: off, the project is in force mode'] };
  const tokens = { base: laneSha, main: r.main };
  const stages = splitStages(cwd, project(cwd).checks.land.filter((c) => applies(cwd, c, tokens))); // a split suite: only the parts the change reaches
  if (!stages.length) return { ok: true, tested: [], notes: [] };
  const headSha = tryGit(cwd, 'rev-parse', '--verify', '--quiet', 'HEAD');
  const fullTree = tryGit(cwd, 'rev-parse', '--verify', '--quiet', 'HEAD^{tree}');
  if (!fullTree || !headSha) return { ok: true, tested: [], notes: ['land tests: no tree to test (no HEAD)'] };
  const passes = readJson(passesFile(cwd), {})?.passes || {};
  const notes = [];
  const skipped = [];
  const cached = [];
  const todo = [];
  const meta = new Map();
  for (const c of stages) {
    const scoped = Array.isArray(c.inputs) && c.inputs.length > 0;
    const stageTree = scoped ? inputTree(cwd, headSha, c) || fullTree : fullTree;
    const gKey = stageKey(cwd, headSha, c, tokens);
    meta.set(c, { stageTree, gKey });
    if (scoped && laneSha) {
      const baseTree = inputTree(cwd, laneSha, c);
      if (baseTree && baseTree === stageTree) {
        skipped.push(c.name);
        continue;
      }
    }
    if (passes[passKey(c, stageTree)] || (gKey && lookupGatePass(r.gate, gKey))) {
      cached.push(c.name);
      continue;
    }
    todo.push(c);
  }
  if (skipped.length) notes.push(`land tests: skipped unchanged inputs (${skipped.join(', ')})`);
  if (!todo.length) {
    if (cached.length) notes.push(`land tests: passed before on this tree (${cached.join(', ')})`);
    return { ok: true, tested: cached, notes };
  }

  const release = takeLandSlot({ owner: `land tests ${cwd}`, slots, waitMin });
  if (!release) return { ok: false, busy: true, why: `all ${slots} land-test slots busy for ${waitMin} min` };
  const tested = [...cached];
  try {
    for (const c of todo) {
      log(`land: land test ${c.name}`);
      const s = runStage(cwd, c, { cap, tokens });
      if (s.status === 'pass') {
        const { stageTree, gKey } = meta.get(c);
        if (!s.waived) {
          // a waiver expires: a pass that rests on one is not kept
          recordPass(cwd, c, stageTree);
          if (gKey) storeGatePass(r.gate, gKey, { stage: c.name, sha: headSha });
        }
        tested.push(c.name);
        continue;
      }
      if (s.status !== 'fail') {
        const what = s.status === 'timeout' ? 'timed out' : s.status === 'slept' ? 'was interrupted by sleep' : s.status === 'overloaded' ? 'failed on timeouts with the machine overloaded' : 'could not run';
        notes.push(`land tests: ${c.name} ${what}; landed untested there (the crew runner's gate covers it)`);
        continue;
      }
      const failures = s.failures || [];
      if (c.blocking === false) {
        notes.push(`land tests: ${c.name} failed (advisory)`);
        continue;
      }
      if (failures.length) {
        const known = laneFailures(cwd, lane, laneSha);
        if (failures.every((f) => known.has(f))) {
          notes.push(`land tests: ${c.name} fails only in tests already red at ${lane} (${failures.slice(0, 5).join(', ')}${failures.length > 5 ? ', …' : ''}); landed anyway`);
          continue;
        }
      }
      return { ok: false, stage: c.name, failures, detail: String(s.tail || '').split('\n').slice(-40).join('\n'), why: `land test ${c.name} failed${failures.length ? ` (${failures.length} test${failures.length > 1 ? 's' : ''})` : ''}`, notes };
    }
  } finally {
    release();
  }
  return { ok: true, tested, notes };
}

/** The files of `files` marked `generated` in .gitattributes (as seen from `cwd`). */
export function generatedFiles(cwd, files) {
  if (!files.length) return [];
  const r = runGit(cwd, 'check-attr', 'generated', '--', ...files);
  return r.out
    .split('\n')
    .map((l) => l.match(/^(.*): generated: (.*)$/))
    .filter((m) => m && !['unspecified', 'unset', 'false'].includes(m[2]))
    .map((m) => m[1]);
}

/**
 * The command that rewrites the generated files in `cwd`: `crew.regenerate` (or the older `generate`)
 * in .claude/project.json, else null.
 */
export function generator(cwd) {
  const p = project(cwd);
  const cmd = p.crew?.regenerate ?? p.generate;
  if (typeof cmd === 'string') return ['sh', '-c', cmd];
  return Array.isArray(cmd) && cmd.length ? cmd : null;
}

/**
 * In a merge stopped on conflicts at `cwd`: when every conflicted file is generated, take our side,
 * run the generator on the merged tree, stage the files and commit the merge. Returns
 * { ok: true, files } once committed, else { ok: false, why } with the merge left as it was.
 */
export function resolveGenerated(cwd, { generate = undefined, log = () => {} } = {}) {
  const files = conflictFiles(cwd);
  if (!files.length || !merging(cwd)) return { ok: false, why: 'no conflicted merge' };
  const gen = generatedFiles(cwd, files);
  if (gen.length !== files.length) return { ok: false, why: 'conflicts outside generated files' };
  const cmd = generate === undefined ? generator(cwd) : generate;
  if (!cmd) return { ok: false, why: 'no generator configured (project.json `crew.regenerate`)' };
  log(`land: only generated files conflict (${files.join(', ')}); regenerating on the merged tree`);
  for (const f of files) {
    // a side that deleted the file has no "ours": drop it, the generator writes it again if owed
    if (!runGit(cwd, 'checkout', '--ours', '--', f).ok) runGit(cwd, 'rm', '--quiet', '--cached', '--ignore-unmatch', '--', f);
  }
  const [bin, ...args] = cmd;
  const r = spawnSync(bin, args, { cwd, encoding: 'utf8', timeout: 5 * 60_000, maxBuffer: 64 << 20, env: { ...process.env, NO_COLOR: '1' } });
  if (r.status !== 0) return { ok: false, why: `generator failed: ${cmd.join(' ')}: ${`${r.stdout || ''}${r.stderr || ''}${r.error || ''}`.trim().split('\n').slice(-3).join(' ')}` };
  // stage what the generator wrote: the conflicted files plus any other generated file it touched
  const touched = dirtyFiles(cwd);
  for (const f of new Set([...files, ...generatedFiles(cwd, touched)])) runGit(cwd, 'add', '-A', '--', f);
  if (conflictFiles(cwd).length) return { ok: false, why: 'files still unmerged after regenerating' };
  const c = runGit(cwd, 'commit', '--no-edit', '--quiet');
  if (!c.ok) return { ok: false, why: `commit failed: ${c.out.split('\n').slice(-2).join(' ')}` };
  return { ok: true, files };
}

/** The files git names in "would be overwritten by merge" refusals. */
export function blockingFiles(out) {
  const files = [];
  let inList = false;
  for (const line of out.split('\n')) {
    if (/would be (overwritten|removed) by merge/.test(line)) inList = true;
    else if (inList && /^\s+\S/.test(line)) files.push(line.trim());
    else inList = false;
  }
  return files;
}

/**
 * @param {object} o
 * @param {string} o.cwd       any checkout of the repo
 * @param {string} o.branch    the branch (or rev, e.g. origin/main) to land
 * @param {string} [o.into]    the lane (default: the active land lane)
 * @param {(cwd: string, base: string) => {ok: boolean, out: string}} [o.verify]  build checks after merging the lane in
 * @param {boolean} [o.guards]  run the project's land guards on the merged branch (default true)
 * @param {boolean} [o.tests]   run the project's land tests (`checks.land`) on the merged branch (default true)
 * @param {number} [o.landWaitMin]  minutes to wait for a land-test slot (default: ~/.crew/runner/config.json `landWaitMin`)
 * @param {string[] | null} [o.generate]  generator for conflicted generated files (default: `generator(cwd)`)
 * @param {boolean} [o.push]   push the lane to origin afterwards (best effort)
 * @param {(msg: string) => void} [o.log]
 */
export function land({ cwd, branch, into, verify = null, guards = true, tests = true, landWaitMin = undefined, generate = undefined, push = true, log = () => {} }) {
  const state = readState(cwd);
  const lane = into || state.land;
  const { common, main } = repo(cwd);
  const out = (result, extra = {}) => ({ result, branch, lane, ...extra });
  if (!rev(cwd, `refs/heads/${lane}`)) return out('error', { why: `lane ${lane} does not exist (lanes new ${lane})` });
  if (!rev(cwd, branch)) return out('error', { why: `no branch or rev ${branch}` });
  if (branch === lane) return out('error', { why: 'a lane cannot land in itself' });
  const pred = state.predecessors?.[lane];
  let behind = pred ? unreleased(cwd, pred, lane) : [];
  // a stabilize's build lane takes what landed in the frozen lane (fixes, reverts) by itself
  if (behind.length && state.stabilize?.lane === pred && state.stabilize?.into === lane) {
    const c = carryLocked(cwd, pred, lane);
    if (c.result === 'carried') log(`land: carried ${c.commits.length} commit(s) of ${pred} into ${lane} first`);
    behind = unreleased(cwd, pred, lane);
  }
  // a branch that already has the predecessor's head merged in brings the missing commits itself
  if (behind.length && rev(cwd, `refs/heads/${pred}`) && isAncestor(cwd, `refs/heads/${pred}`, branch)) behind = [];
  if (behind.length) {
    return out('lane-behind', {
      from: pred,
      commits: behind,
      why: `${lane} lacks ${behind.length} unreleased commit(s) of ${pred}, the lane it took over from; a land would build without them. Carry them first (lanes carry ${pred} ${lane}): ${behind.slice(0, 5).join('; ')}`,
    });
  }

  const release = lock(join(common, 'land.lock'), `${branch} → ${lane}`, landLockMin(cwd, landWaitMin));
  if (!release) return out('busy', { why: `another land in progress: ${lockOwner(join(common, 'land.lock'))}` });
  try {
    const src = worktreeOf(cwd, branch);
    if (src) syncSubmodules(src); // a stale submodule checkout reads ` M kit`: not work to hand back
    if (src && dirtyFiles(src).length) return out('dirty', { files: dirtyFiles(src), why: 'commit the work first' });
    if (isAncestor(cwd, branch, lane)) return out('nothing', { why: `${branch} is already in ${lane}` });

    // 1. The lane into the branch, in the branch's own worktree (where its agent can fix a conflict)
    if (src && !isAncestor(cwd, lane, branch)) {
      const before = rev(cwd, branch);
      log(`land: merging ${lane} into ${branch}`);
      const m = runGit(src, 'merge', '--no-edit', lane);
      if (!m.ok && !resolveGenerated(src, { generate, log }).ok) {
        const files = conflictFiles(src);
        if (merging(src)) runGit(src, 'merge', '--abort');
        return out('conflict', { files, where: branch, why: files.length ? `${lane} conflicts with ${branch}` : m.out.split('\n').slice(-3).join(' ') });
      }
      if (verify) {
        log(`land: build checks on the merge of ${lane}`);
        const v = verify(src, before);
        if (!v.ok) return out('build-failed', { why: `build checks failed after merging ${lane} in`, detail: v.out });
      }
      syncSubmodules(src);
    }

    // 1b. Land guards on the merged branch (they may commit a fix-up there)
    let notes = [];
    if (src && guards) {
      const g = runGuards(src, rev(cwd, `refs/heads/${lane}`));
      if (!g.ok) return out('guard-failed', { why: g.why, detail: g.detail, notes: g.notes });
      notes = g.notes;
    }

    // 1c. Land tests on the merged tree (a pass for this tree is remembered)
    let tested = [];
    if (src && tests) {
      const t = runLandTests(src, { lane, laneSha: rev(cwd, `refs/heads/${lane}`), waitMin: landWaitMin, log });
      if (t.busy) return out('busy', { why: t.why, notes });
      if (!t.ok) return out('test-failed', { why: t.why, stage: t.stage, failures: t.failures, detail: t.detail, notes: [...notes, ...t.notes] });
      notes = [...notes, ...t.notes];
      tested = t.tested;
    }

    // 2. The branch into the lane
    const subject = `Merge branch '${branch}' into ${lane}`;
    const trailer = tested.length ? `Landed: build checks and land tests (${tested.join(', ')}); the crew runner tests the lane` : 'Landed: build checks only, untested (the crew runner tests the lane)';
    const laneWt = worktreeOf(cwd, lane);
    let sha;
    if (laneWt) {
      log(`land: ${branch} → ${lane} in ${laneWt}`);
      const m = runGit(laneWt, 'merge', '--no-ff', '--no-edit', '-m', subject, '-m', trailer, branch);
      if (!m.ok && !(merging(laneWt) && resolveGenerated(laneWt, { generate, log }).ok)) {
        if (merging(laneWt)) {
          const files = conflictFiles(laneWt);
          runGit(laneWt, 'merge', '--abort');
          return out('conflict', { files, where: lane, why: `conflict while landing in ${lane} at ${laneWt}` });
        }
        const files = blockingFiles(m.out);
        return out('lane-dirty', {
          files,
          where: laneWt,
          why: `uncommitted files in ${laneWt} (${lane}) are in the way${files.length ? `: ${files.slice(0, 5).join(', ')}` : `: ${m.out.split('\n')[0]}`}. Commit them, or switch that checkout to another lane, or send lands elsewhere (lanes land-into <lane>)`,
        });
      }
      sha = rev(laneWt, 'HEAD');
    } else {
      for (let attempt = 0; ; attempt++) {
        const old = rev(cwd, `refs/heads/${lane}`);
        const scratch = snapshot(cwd, old, 'land', { scratch: true }).path;
        log(`land: ${branch} → ${lane} in the scratch worktree`);
        const m = runGit(scratch, 'merge', '--no-ff', '--no-edit', '-m', subject, '-m', trailer, branch);
        if (!m.ok && !resolveGenerated(scratch, { generate, log }).ok) {
          const files = conflictFiles(scratch);
          runGit(scratch, 'merge', '--abort');
          return out('conflict', { files, where: lane, why: `conflict while landing in ${lane}` });
        }
        const next = rev(scratch, 'HEAD');
        if (runGit(cwd, 'update-ref', '-m', `land: ${branch}`, `refs/heads/${lane}`, next, old).ok) {
          sha = next;
          break;
        }
        if (attempt >= 1) return out('error', { why: `${lane} kept moving during the land; try again` });
      }
    }

    let pushed = null;
    if (push && runGit(main, 'remote', 'get-url', 'origin').ok) {
      const p = runGit(main, 'push', '--quiet', 'origin', `refs/heads/${lane}:refs/heads/${lane}`);
      pushed = p.ok ? true : p.out.split('\n').slice(-2).join(' ');
    }
    const landedSubject = git(cwd, 'log', '-1', '--format=%s', sha);
    notify('landed', { branch, lane, sha, subject: landedSubject }, { cwd });
    return out('landed', { sha, pushed, notes, tested, subject: landedSubject });
  } finally {
    release();
  }
}
