// `crew migrate <repo> [--lane <old>] [--dev-ci]`: one-time moves from the per-repo pipelines.
//   --lane <old>  rename a land lane into the dev scheme: branch `dev` (or the repo's project.json
//                 land) at <old>'s tip, lanes.json land → it, <old> retired with `dev` as its
//                 successor, pins on <old> move over, and the gate records of <old> are copied so the
//                 last green carries across. The old branch stays (retired) until `lanes prune`.
//   --dev-ci      copy the repo's <common>/dev-ci/status.json records into <common>/gate/status.json
//                 (the crew runner's), lane by lane, without overwriting newer crew records.
// Both are idempotent and print what they did; --dry-run prints only.
import { join } from 'node:path';
import { readJson, readState, repo as repoOf, rev, runGit, writeState } from '../plugin/lib/lanes/core.mjs';
import { readStatus, writeStatus } from '../plugin/lib/lanes/gate.mjs';

const ref = (x) => (typeof x === 'string' ? { sha: x } : x && x.sha ? x : null);

export function renameLane(path, from, { to = 'dev', dryRun = false } = {}) {
  const out = [];
  if (from === to) return [`lane is already ${to}`];
  const tip = rev(path, `refs/heads/${from}`);
  if (!tip) throw new Error(`no branch ${from}`);
  const have = rev(path, `refs/heads/${to}`);
  if (have && have !== tip) {
    const anc = runGit(path, 'merge-base', '--is-ancestor', have, tip).ok;
    if (!anc) throw new Error(`branch ${to} exists at ${have.slice(0, 9)} and is not an ancestor of ${from} ${tip.slice(0, 9)}: merge by hand`);
  }
  out.push(have === tip ? `${to} already at ${from} (${tip.slice(0, 9)})` : `${to} → ${tip.slice(0, 9)} (${from}'s tip)`);
  if (!dryRun && have !== tip) {
    const r = runGit(path, 'update-ref', '-m', `crew migrate: ${from} → ${to}`, `refs/heads/${to}`, tip, ...(have ? [have] : ['']));
    if (!r.ok) throw new Error(r.out);
  }
  const s = readState(path);
  s.land = to;
  s.lanes = [...new Set([...(s.lanes || []).filter((l) => l !== from), to])];
  s.retired = [...new Set([...(s.retired || []), from])].filter((l) => l !== to);
  s.predecessors = { ...s.predecessors, [to]: from };
  for (const [b, l] of Object.entries(s.pins || {})) if (l === from) s.pins[b] = to;
  out.push(`lanes.json: land ${to}, ${from} retired${s.autoReleaseUntil ? `, auto-release until ${s.autoReleaseUntil}` : ''}`);
  const { gate } = repoOf(path);
  const st = readStatus(gate);
  if (st.lanes[from] && !st.lanes[to]) {
    st.lanes[to] = { ...st.lanes[from], running: null };
    out.push(`gate records of ${from} copied to ${to}${st.lanes[to].lastGreen ? ` (last green ${st.lanes[to].lastGreen.sha.slice(0, 9)})` : ''}`);
  }
  if (!dryRun) {
    writeState(path, s);
    writeStatus(gate, st);
  }
  return out;
}

export function importDevCi(path, { dryRun = false } = {}) {
  const { common, gate } = repoOf(path);
  const old = readJson(join(common, 'dev-ci', 'status.json'), null);
  if (!old) return ['no dev-ci/status.json'];
  const st = readStatus(gate);
  const out = [];
  for (const [lane, v] of Object.entries(old.lanes || old)) {
    if (!v || typeof v !== 'object') continue;
    const cur = st.lanes[lane] || {};
    const pick = (a, b) => (!a ? b : !b ? a : Date.parse(a.at || 0) >= Date.parse(b.at || 0) ? a : b);
    const lastGreen = pick(cur.lastGreen, ref(v.lastGreen) && { sha: ref(v.lastGreen).sha, at: ref(v.lastGreen).at });
    const red = ref(v.lastRed);
    const lastRed = pick(cur.lastRed, red && { sha: red.sha, at: red.at, stage: (v.redSuites || []).join(', ') || red.stage || 'gate' });
    const tested = ref(v.lastTested);
    const lastRun = pick(cur.lastRun, tested && { sha: tested.sha, at: tested.at, ok: Boolean(lastGreen && lastGreen.sha === tested.sha) });
    const fb = ref(v.firstBad);
    const next = { ...cur, lastGreen, lastRun };
    if (lastRed && (!lastGreen || Date.parse(lastRed.at || 0) > Date.parse(lastGreen.at || 0))) {
      next.lastRed = lastRed;
      if (fb && !cur.firstBad) next.firstBad = { sha: fb.sha, land: fb.land || fb.branch || null };
    }
    st.lanes[lane] = next;
    out.push(`${lane}: last green ${lastGreen ? lastGreen.sha.slice(0, 9) : 'none'}${next.lastRed ? ` · red ${next.lastRed.stage} @ ${next.lastRed.sha.slice(0, 9)}${next.firstBad ? ` (first bad ${next.firstBad.sha.slice(0, 9)})` : ''}` : ''}`);
  }
  if (!dryRun) writeStatus(gate, st);
  return out;
}
