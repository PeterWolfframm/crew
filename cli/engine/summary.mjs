// The run summary (night's "## Morning"): what landed, what didn't and why, the decisions the units
// took (the `decisions:` lines of their commits: review those first), each lane's green and release,
// and what to look at next. Written to ~/.crew/log/summary-<run date>.md when a run ends, and on
// demand (`crew summary`, "so far" while the run goes on).

import { readState, repo as repoOf, rev, tryGit, isAncestor } from '../../plugin/lib/lanes/core.mjs';
import { readStatus } from '../../plugin/lib/lanes/gate.mjs';
import { crewPath } from '../../plugin/lib/home.mjs';
import { day, readQueue, readRun, repos as listRepos } from './state.mjs';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const short = (s) => (s ? s.slice(0, 9) : '-');
const hm = (iso) => (iso ? new Date(iso).toTimeString().slice(0, 5) : '--:--');

/** `decisions:` / `known:` blocks of the lane's commits since `since`: [{ kind, line, subject }]. */
export function commitNotes(cwd, lane, since) {
  const raw = tryGit(cwd, 'log', `refs/heads/${lane}`, `--since=${since}`, '--no-merges', '--format=%x1e%s%x1f%b') || '';
  const out = [];
  for (const rec of raw.split('\x1e').filter(Boolean)) {
    const [subject, body = ''] = rec.split('\x1f');
    let kind = null;
    for (const l of body.split('\n')) {
      const m = l.match(/^\s*(decisions|known):\s*(.*)$/i);
      if (m) {
        kind = m[1].toLowerCase();
        if (m[2].trim()) out.push({ kind, line: m[2].trim(), subject: subject.trim() });
        continue;
      }
      if (kind && /^(\s*[-*]\s+|\s+\S)/.test(l)) out.push({ kind, line: l.replace(/^\s*([-*]\s+)?/, '').trim(), subject: subject.trim() });
      else kind = null;
    }
  }
  return out;
}

export function summaryText({ run = readRun(), repos = listRepos(), now = new Date() } = {}) {
  if (!run) return 'no run yet';
  const sofar = !run.endedAt;
  const since = run.startedAt;
  const L = [];
  let landed = 0;
  let bad = 0;
  let still = 0;
  const unitLines = [];
  const decisions = [];
  const laneLines = [];
  const next = [];
  for (const r of repos) {
    const units = readQueue(r.name).units.filter((u) => (u.startedAt && u.startedAt >= since) || (u.endedAt && u.endedAt >= since));
    let lane = r.project.land;
    let g = {};
    let head = null;
    let main = null;
    try {
      lane = readState(r.path).land;
      g = readStatus(repoOf(r.path).gate).lanes[lane] || {};
      head = rev(r.path, `refs/heads/${lane}`);
      main = rev(r.path, 'refs/heads/main');
    } catch {
      // repo not readable now
    }
    for (const u of units) {
      if (u.state === 'landed') landed++;
      else if (u.state === 'running') still++;
      else if (['blocked', 'stalled', 'failed', 'skipped'].includes(u.state)) bad++;
      const what = u.state === 'landed' ? `landed${u.result ? ` (${u.result})` : ''}` : u.state === 'running' ? 'still running' : `${u.state}${u.result ? `: ${u.result}` : ''}`;
      unitLines.push(`- \`${r.name}/${u.id}\` — ${what} — ${u.scope || ''}`);
      if (['blocked', 'stalled'].includes(u.state) && !u.fixedBy) next.push(`${r.name}/${u.id} ${u.state}: ${String(u.result || '').slice(0, 100)}`);
    }
    if (head) for (const d of commitNotes(r.path, lane, since)) decisions.push(`- ${d.kind === 'known' ? '(known) ' : ''}${d.line} — _${r.name}: ${d.subject.slice(0, 70)}_`);
    const red = g.lastRed && (!g.lastGreen || g.lastRed.at > g.lastGreen.at);
    const released = g.lastGreen && main && isAncestor(r.path, g.lastGreen.sha, 'refs/heads/main');
    laneLines.push(
      `- **${r.name}** ${lane} @ ${short(head)} · last green ${g.lastGreen ? `${short(g.lastGreen.sha)}${g.lastGreen.sha === head ? ' (= head)' : ''}` : 'none'}${red ? ` · RED ${g.lastRed.stage}${g.lastRed.cause === 'env' ? ' (environment: fails on the last green too)' : g.firstBad ? ` (first bad ${g.firstBad.land})` : ''}` : ''} · main ${short(main)}${released ? ' (released)' : g.lastGreen ? ' (green not released yet)' : ''}`,
    );
    if (red && g.lastRed.cause !== 'env') next.push(`${r.name}: lane red in ${g.lastRed.stage}${g.firstBad ? ` since ${g.firstBad.land}` : ''}`);
    if (red && g.lastRed.cause === 'env') next.push(`${r.name}: ${g.lastRed.stage} fails on the last green too: a flaky or machine-bound test, not a land`);
  }
  L.push(`## Run ${day(new Date(run.startedAt))} ${hm(run.startedAt)}–${run.endedAt ? hm(run.endedAt) : `${hm(now.toISOString())} (so far)`}`);
  L.push('');
  L.push(`**${landed} landed, ${bad} not landed, ${still} still running.** New work until ${hm(run.stopLaunchAt)}, green by ${hm(run.greenBy)}${run.hard ? ' · hard launch' : ''}.`);
  L.push('', '### Units', ...(unitLines.length ? unitLines : ['none']));
  L.push('', '### Decisions the units took', ...(decisions.length ? decisions.slice(0, 60) : ['none']));
  L.push('', '### Lanes', ...(laneLines.length ? laneLines : ['none']));
  L.push('', '### Next', ...(next.length ? next.slice(0, 5).map((x) => `- ${x}`) : [sofar ? '- nothing needs you yet' : '- nothing: everything landed and shipped']));
  return L.join('\n');
}

export const summaryFile = (run) => crewPath('log', `summary-${day(new Date(run.startedAt))}-${hm(run.startedAt).replace(':', '')}.md`);

export function writeSummary(run = readRun()) {
  if (!run) return null;
  const f = summaryFile(run);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, `${summaryText({ run })}\n`);
  return f;
}
