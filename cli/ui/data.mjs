// One read of everything the status screen and `crew status` show: the run, the runner, and per repo
// the lane, its head, the last green, what the runner is testing, the queue and main. Only file
// reads and cheap git calls, so the status screen can poll it every couple of seconds.
import { freeGB, readState, repo as repoOf, rev } from '../../plugin/lib/lanes/core.mjs';
import { readStatus } from '../../plugin/lib/lanes/gate.mjs';
import { stageSuffix } from '../../plugin/lib/lanes/stage-report.mjs';
import { readRunner, readRunnerConfig } from '../../plugin/lib/runner-status.mjs';
import { crewHome, crewPath } from '../../plugin/lib/home.mjs';
import { cachedNote } from '../../plugin/lib/lanes/stage-cache.mjs';
import { parseTail } from '../../plugin/lib/lanes/progress.mjs';
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { file, readFeed, readInbox, readJson, readQueue, readRun, repos } from '../engine/state.mjs';
import { counts, isBacklog } from '../engine/units.mjs';

/** Counts by state, with backlog units apart: they are queued but wait for a person, not a slot. */
const shelf = (units) => {
  const back = units.filter((u) => u.state === 'queued' && isBacklog(u)).length;
  return { ...counts(units.filter((u) => !(u.state === 'queued' && isBacklog(u)))), ...(back ? { backlog: back } : {}) };
};
import { readLanded } from '../engine/landed.mjs';
import { fixLane, stabilizing } from '../../plugin/lib/lanes/stabilize.mjs';
import { reconcile } from '../../plugin/lib/lanes/waves.mjs';

const runnerPaused = () => Boolean(readRunnerConfig().paused);

/** The last `n` lines of the runner's log (one line per gate, plus its waits), read from the file's end. */
export function runnerLog(n = 40, path = crewPath('runner', 'runner.log')) {
  try {
    const size = statSync(path).size;
    const len = Math.min(size, 16_000);
    const buf = Buffer.alloc(len);
    const fd = openSync(path, 'r');
    try {
      readSync(fd, buf, 0, len, size - len);
    } finally {
      closeSync(fd);
    }
    const lines = buf.toString('utf8').split('\n').filter(Boolean);
    if (len < size) lines.shift(); // cut mid-line
    return lines.slice(-n);
  } catch {
    return [];
  }
}

export function snapshot() {
  const run = readRun();
  const list = repos().map((r) => {
    let lane = r.project.land;
    let head = null;
    let main = null;
    let gate = {};
    let state = null;
    try {
      state = readState(r.path);
      lane = fixLane(state); // stabilizing: the frozen lane is the one the stand is about
      head = rev(r.path, `refs/heads/${lane}`);
      main = rev(r.path, 'refs/heads/main');
      gate = readStatus(repoOf(r.path).gate).lanes[lane] || {};
    } catch {
      // not readable right now
    }
    const units = readQueue(r.name).units;
    let waves = null;
    if (r.project.crew.waves && state) {
      try {
        // what the tick wrote; before its first look, the lanes as they are now
        const list = state.waves?.length ? state.waves : reconcile(state);
        const lanes = readStatus(repoOf(r.path).gate).lanes;
        waves = list.map((w) => {
          const g = (w.lane && lanes[w.lane]) || {};
          const red = Boolean(g.lastRed && !(g.lastGreen && g.lastGreen.at > g.lastRed.at));
          const mine = units.filter((u) => u.wave === w.n || (w.state === 'open' && u.wave == null && ['queued', 'running'].includes(u.state) && u.kind !== 'fix' && !u.backlog));
          return { ...w, gate: g.running ? 'testing' : red ? 'red' : g.lastGreen ? 'green' : null, units: counts(mine), ids: mine.map((u) => u.id) };
        });
      } catch {
        // not readable right now
      }
    }
    return { ...r, lane, stabilize: state ? stabilizing(state) : null, waves, head, main, gate, units, counts: shelf(units), release: state?.release?.mode, autoReleaseUntil: state?.autoReleaseUntil };
  });
  let free = null;
  try {
    free = freeGB(list[0]?.path || crewHome());
  } catch {
    // df failed
  }
  const runner = readRunner();
  let live = runner?.current?.repo ? readJson(file.live(runner.current.repo), null) : null;
  if (live && !live.tests) live = { ...live, tests: parseTail(live.tail) }; // written by an older runner
  return {
    at: new Date(),
    run: run && !run.endedAt ? run : null,
    lastRun: run,
    runner,
    // the runner view: the running stage's output and tests, the test requests, the gate history
    live,
    requests: readJson(file.requests(), {}) || {},
    fixAfter: readJson(file.fixAfter(), {}) || {},
    runnerPaused: runnerPaused(),
    runnerLog: runnerLog(),
    cap: readRunnerConfig().cap,
    repos: list,
    inbox: readInbox(),
    feed: readFeed(60),
    usage: readJson(crewPath('usage.json'), null),
    freeGB: free,
  };
}

export const ago = (iso, now = Date.now()) => {
  if (!iso) return '';
  const m = Math.round((now - Date.parse(iso)) / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h${m % 60 ? ` ${m % 60}m` : ''} ago` : `${Math.round(h / 24)}d ago`;
};
export const until = (iso, now = Date.now()) => {
  const m = Math.round((Date.parse(iso) - now) / 60_000);
  if (m <= 0) return 'now';
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60 ? `${String(m % 60).padStart(2, '0')}` : ''}`;
};
export const clock = (iso) => (iso ? new Date(iso).toTimeString().slice(0, 5) : '--:--');
export const short = (sha) => (sha ? sha.slice(0, 7) : '-------');

/** The plain-text status (`crew status`). */
export function statusText(s = snapshot()) {
  const out = [];
  if (s.run) out.push(`run: new work until ${clock(s.run.stopLaunchAt)} · green by ${clock(s.run.greenBy)}${s.run.paused ? ' · PAUSED' : ''}`);
  else out.push(`no run${s.lastRun?.endedAt ? ` (last ended ${ago(s.lastRun.endedAt)})` : ''}`);
  out.push(`runner: ${s.runner?.alive ? `up · cap ${Math.round(s.cap * 100)}%${s.runner.current ? ` · testing ${s.runner.current.repo} ${short(s.runner.current.sha)} ${s.runner.current.stage || ''}${s.runner.current.cached?.length ? ` (${cachedNote(s.runner.current.cached)})` : ''}${s.runner.current.waiting ? ` · waiting for ${s.runner.current.waiting}` : ''}` : ' · idle'}${runnerPaused() ? ' · PAUSED (crew runner resume)' : ''}` : 'down (crew runner install)'}`);
  for (const r of s.repos) {
    const g = r.gate;
    const red = g.lastRed && (!g.lastGreen || g.lastRed.at > g.lastGreen.at);
    const extra = stageSuffix(g);
    out.push(
      `${r.name.padEnd(10)} ${r.lane} @ ${short(r.head)} · last green ${g.lastGreen ? `${short(g.lastGreen.sha)} (${ago(g.lastGreen.at)})${g.lastGreen.sha === r.head ? ' = head' : ''}` : 'none'}${red ? ` · RED ${g.lastRed.stage} @ ${short(g.lastRed.sha)}${g.firstBad ? ` (first bad ${g.firstBad.land})` : ''}` : ''}${extra ? ` · ${extra}` : ''} · main ${short(r.main)} · units ${Object.entries(r.counts).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`,
    );
    if (r.width === 0 && r.counts.queued) out.push(`${' '.repeat(10)} WIDTH 0: ${r.counts.queued} queued unit(s) never launch (crew set ${r.name} width default)`);
    if (r.stabilize) out.push(`${' '.repeat(10)} stabilizing ${r.stabilize.lane} since ${ago(r.stabilize.since)}: only fixes and reverts land there; new work lands in ${r.stabilize.into} (crew stabilize ${r.name} off ends it)`);
    if (g.lastRun?.cached?.length) out.push(`${' '.repeat(10)} last run ${short(g.lastRun.sha)} reused ${cachedNote(g.lastRun.cached)}`);
    try {
      const st = readLanded(r).stand;
      const parts = [st.green && `${st.green} green`, st.clean && `${st.clean} before the first bad`, st.red && `${st.red} red`, (st.untested + st.testing) && `${st.untested + st.testing} untested`].filter(Boolean).join(' · ');
      out.push(`${' '.repeat(10)} ${st.unreleased ? `${st.unreleased} land(s) not in main (${parts}; crew ${st.crew} · sessions ${st.session}${st.other ? ` · other ${st.other}` : ''})` : 'all lands in main'} → ${st.next.replaceAll('<repo>', r.name)} · crew landed ${r.name}`);
    } catch {
      // lane unreadable: the line above says so
    }
  }
  return out.join('\n');
}
