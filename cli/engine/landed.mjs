// Everything that landed in a repo's lane, wherever it came from: crew units, plain Claude Code
// sessions (their Stop hook lands worktree-<name> the same way), lane merges and commits made on
// the lane by hand. Git is the record (the lane's first-parent history), the queue only names the
// crew units. Each land is placed against main, the last green, the red and the runner, so
// `crew landed` answers "what is in the lane and where do I stand".
//
//   readLanded(r, { all, sinceMs }) → { lane, head, main, gate, lands: [...], stand }   (git + files)
//   classify(chain, ctx)            → the same lands, pure (the tests drive it with plain objects)

import { readState, repo as repoOf, rev, runGit, isAncestor } from '../../plugin/lib/lanes/core.mjs';
import { readStatus } from '../../plugin/lib/lanes/gate.mjs';
import { cachedNote } from '../../plugin/lib/lanes/stage-cache.mjs';
import { readRunner } from '../../plugin/lib/runner-status.mjs';
import { readQueue } from './state.mjs';
import { worktreeName } from './units.mjs';

/** Where a land stands, best first. */
export const WHERE = {
  released: 'in main',
  green: 'tested green, not released',
  clean: 'before the first bad (bisect passed, not gate-green)',
  firstBad: 'first bad land of the red',
  red: 'in a red head',
  testing: 'being tested',
  inconclusive: 'test inconclusive',
  untested: 'not tested yet',
  reverted: 'reverted out of the lane by the runner',
};

/** branch → unit for a queue's units (worktree-<name>). */
export const unitsByBranchOf = (units) => new Map(units.map((u) => [`worktree-${worktreeName(u)}`, u]));

/** The crew unit a branch belongs to (a renamed worktree-<id>-2 is still the unit), or null. */
export const unitForBranch = (unitsByBranch, branch) => (branch ? unitsByBranch.get(branch) || unitsByBranch.get(branch.replace(/-\d+$/, '')) || null : null);

/** Which branch a land brought in, and from where: crew unit, Claude Code session, a lane, or by hand. */
export function sourceOf(c, unitsByBranch) {
  const merged = c.subject.match(/^Merge branch '([^']+)'/)?.[1] || null;
  if (!merged || c.parents.length < 2) return { source: /^crew revert: /.test(c.subject) ? 'revert' : 'direct', branch: null };
  const u = unitForBranch(unitsByBranch, merged);
  if (u) return { source: u.kind === 'fix' || u.fixOf ? 'crew-fix' : 'crew', branch: merged, unit: u };
  if (merged.startsWith('worktree-')) return { source: 'session', branch: merged };
  return { source: 'lane', branch: merged };
}

/**
 * Places each land (oldest first) on the lane's first-parent chain. `chain` is every first-parent sha
 * of the lane head, oldest first, so "x is in y" is an index compare; refs off the chain (main moved
 * by hand) go through ctx.isIn.
 */
export function classify(commits, { chain, main, gate = {}, testingSha = null, isIn = () => false }) {
  const pos = new Map(chain.map((sha, i) => [sha, i]));
  const at = (sha) => (sha && pos.has(sha) ? pos.get(sha) : null);
  const within = (sha, ref) => {
    if (!ref) return false;
    const a = at(sha);
    const b = at(ref);
    return a != null && b != null ? a <= b : isIn(sha, ref);
  };
  const red = gate.lastRed && (!gate.lastGreen || gate.lastRed.at > gate.lastGreen.at) ? gate.lastRed : null;
  const reverted = new Map((gate.reverted || []).map((x) => [x.land, x.revert]));
  return commits.map((c) => {
    let where = 'untested';
    if (within(c.sha, main)) where = 'released';
    else if (reverted.has(c.sha) && within(reverted.get(c.sha), chain.at(-1))) return { ...c, where: 'reverted', revertedBy: reverted.get(c.sha) };
    else if (within(c.sha, gate.lastGreen?.sha)) where = 'green';
    else if (red && gate.firstBad?.sha === c.sha) where = 'firstBad';
    else if (red && gate.firstBad?.sha && within(c.sha, gate.firstBad.sha)) where = 'clean';
    else if (red && within(c.sha, red.sha)) where = 'red';
    else if (testingSha && within(c.sha, testingSha)) where = 'testing';
    else if (gate.inconclusive?.sha && within(c.sha, gate.inconclusive.sha)) where = 'inconclusive';
    return { ...c, where };
  });
}

/** The one-paragraph answer to "where do I stand" from the classified lands. */
export function standOf({ lane, head, main, gate = {}, lands, testingSha }) {
  const open = lands.filter((l) => l.where !== 'released');
  const n = (w) => open.filter((l) => l.where === w).length;
  const by = (src) => open.filter((l) => l.source === src || (src === 'crew' && l.source === 'crew-fix')).length;
  const red = gate.lastRed && (!gate.lastGreen || gate.lastRed.at > gate.lastGreen.at) ? gate.lastRed : null;
  const bad = open.find((l) => l.where === 'firstBad');
  let next;
  if (!open.length) next = `nothing to release: ${lane} = main`;
  else if (red && red.cause === 'env') next = `${red.stage} fails on the last green too (machine/flaky): retest or fix the test, not a land`;
  else if (red) next = `fix the red (${red.stage}${bad ? `, first bad ${bad.unit?.id || bad.unit || bad.branch || bad.subject}` : ', not bisected yet'})${n('green') ? `; ${n('green')} green land(s) can be released (crew lanes <repo> release --upto-green)` : ''}`;
  else if (testingSha) next = `wait: the runner is testing ${testingSha.slice(0, 9)}`;
  else if (n('green') && !n('untested')) next = `head is green: release it (/release, or crew lanes <repo> release)`;
  else if (n('green')) next = `${n('green')} green land(s) releasable now; ${n('untested')} newer not tested yet (crew test <repo>)`;
  else next = `${n('untested')} land(s) not tested yet (crew test <repo>)`;
  return {
    unreleased: open.length,
    green: n('green'),
    clean: n('clean'),
    red: n('red') + n('firstBad'),
    testing: n('testing'),
    untested: n('untested') + n('inconclusive'),
    crew: by('crew'),
    session: by('session'),
    other: by('lane') + by('direct') + by('revert'),
    reverted: n('reverted'),
    headIsGreen: Boolean(head && gate.lastGreen?.sha === head),
    mainIsHead: Boolean(head && head === main),
    next,
  };
}

const SEP = '\u001f';
const told = new Map(); // repo + merge sha → its commits' subjects: a merge never changes, so git is asked once

/** `cheap`: titles from the queue and the branch names, for a list of hundreds. */
/** The lane's lands for one registered repo. Default: every land not in main + the last day's released ones (at most 10). */
export function readLanded(r, { all = false, sinceMs = null, now = Date.now(), cheap = false } = {}) {
  const state = readState(r.path);
  const lane = state.land;
  const head = rev(r.path, `refs/heads/${lane}`);
  const main = rev(r.path, 'refs/heads/main');
  const gate = readStatus(repoOf(r.path).gate).lanes[lane] || {};
  const runner = readRunner();
  const testingSha = (runner?.alive && runner.current?.repo === r.name ? runner.current.sha : null) || gate.running?.sha || null;
  if (!head) return { repo: r.name, lane, head, main, gate, lands: [], stand: standOf({ lane, head, main, gate, lands: [] }) };

  const log = runGit(r.path, 'log', '--first-parent', `--format=%H${SEP}%P${SEP}%ct${SEP}%s`, lane).out || '';
  const all_ = log
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha, parents, ct, subject] = line.split(SEP);
      return { sha, parents: parents.split(' ').filter(Boolean), at: new Date(Number(ct) * 1000).toISOString(), subject };
    })
    .reverse();
  const chain = all_.map((c) => c.sha);

  const unitsByBranch = unitsByBranchOf(readQueue(r.name).units);

  // a ref off the first-parent chain (main moved by hand, a forked lane): one rev-list per ref instead
  // of one merge-base per commit. A commit of the lane is in `ref` unless `lane ^ref` lists it.
  const onLane = new Set(chain);
  const notIn = new Map();
  const isIn = (a, b) => {
    if (!onLane.has(a)) return isAncestor(r.path, a, b);
    if (!notIn.has(b)) {
      const out = runGit(r.path, 'rev-list', lane, `^${b}`);
      notIn.set(b, out.ok ? new Set(out.out.split('\n').filter(Boolean)) : null);
    }
    const set = notIn.get(b);
    return set ? !set.has(a) : isAncestor(r.path, a, b);
  };
  const classified = classify(all_, { chain, main, gate, testingSha, isIn }).map((c) => ({ ...c, ...sourceOf(c, unitsByBranch) }));
  const open = classified.filter((c) => c.where !== 'released');
  let window = classified;
  if (sinceMs != null) window = classified.filter((c) => Date.parse(c.at) >= sinceMs);
  else if (!all) window = [...classified.filter((c) => c.where === 'released' && Date.parse(c.at) >= now - 24 * 3_600_000).slice(-10), ...open];
  const lands = window.map((c) => {
    const out = { sha: c.sha, at: c.at, where: c.where, source: c.source, branch: c.branch, subject: c.subject, ...(c.revertedBy ? { revertedBy: c.revertedBy } : {}) };
    if (c.unit) Object.assign(out, { unit: c.unit.id, section: c.unit.section || null, plan: c.unit.plan || null });
    if (cheap) out.title = c.unit?.scope || (c.branch ? c.branch.replace(/^worktree-/, '') : c.subject); // no git call per land
    else if (c.parents.length > 1) {
      // what the branch was about: its own commits (the merge subject says nothing), oldest is the title
      const key = `${r.path} ${c.sha}`;
      if (!told.has(key)) told.set(key, (runGit(r.path, 'log', '--format=%s', `${c.parents[0]}..${c.parents[1]}`).out || '').split('\n').filter(Boolean));
      const subjects = told.get(key);
      out.commits = subjects.length;
      out.title = subjects[subjects.length - 1] || c.subject;
    } else out.title = c.subject;
    return out;
  });
  return { repo: r.name, lane, head, main, gate, testingSha, lands, stand: standOf({ lane, head, main, gate, lands: open, testingSha }) };
}

const ICON = { released: '●', green: '✓', clean: '○', firstBad: '✗', red: '✗', testing: '◐', inconclusive: '?', untested: '·', reverted: '↩' };
const SRC = { crew: 'crew', 'crew-fix': 'crew fix', session: 'session', lane: 'lane', direct: 'by hand', revert: 'revert' };
const hhmm = (iso) => new Date(iso).toTimeString().slice(0, 5);
const day = (iso) => new Date(iso).toISOString().slice(5, 10);

/** Plain text for `crew landed`. */
export function landedText(list) {
  const out = [];
  for (const x of list) {
    const st = x.stand;
    out.push(
      `${x.repo} · ${x.lane} @ ${x.head?.slice(0, 9) || '?'} · main ${x.main?.slice(0, 9) || '?'} · last green ${x.gate.lastGreen?.sha?.slice(0, 9) || 'none'}${st.headIsGreen ? ' (= head)' : ''}${x.gate.lastRun?.sha && x.gate.lastRun.sha === x.gate.lastGreen?.sha && x.gate.lastRun.cached?.length ? ` [${cachedNote(x.gate.lastRun.cached)}]` : ''}`,
    );
    out.push(
      `  ${st.unreleased} land(s) not in main: ${st.green} green ·${st.clean ? ` ${st.clean} before the first bad ·` : ''} ${st.red} in red ·${st.reverted ? ` ${st.reverted} reverted ·` : ''} ${st.testing} testing · ${st.untested} untested  —  from crew ${st.crew} · sessions ${st.session}${st.other ? ` · other ${st.other}` : ''}`,
    );
    out.push(`  next: ${st.next.replaceAll('<repo>', x.repo)}`);
    if (!x.lands.length) out.push('  (no lands in the window)');
    for (const l of x.lands) {
      const what = l.unit ? `${l.unit}${l.section ? ` (${l.section})` : ''}` : l.branch || '';
      out.push(
        `  ${ICON[l.where] || '·'} ${day(l.at)} ${hhmm(l.at)} ${l.sha.slice(0, 9)} ${(SRC[l.source] || l.source).padEnd(8)} ${what ? `${what} — ` : ''}${l.title}${l.commits > 1 ? ` (+${l.commits - 1})` : ''}  [${WHERE[l.where]}${l.revertedBy ? ` at ${l.revertedBy.slice(0, 9)}` : ''}]`,
      );
    }
    out.push('');
  }
  out.push('● in main  ✓ green  ○ before the first bad  ✗ red  ↩ reverted  ◐ testing  · untested   (--all: the whole lane, --since <Nh|Nd>)');
  return out.join('\n');
}
