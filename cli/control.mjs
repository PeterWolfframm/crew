// The headless controls the /crew skill (and you) use. Each prints one short answer, or JSON with
// --json. Anything that changes the run pokes the background loop so it ticks right away.
//
//   crew start [--until HH:MM] [--green-by HH:MM] [--plans a.md,b.md | --all-new] [--first-debug r1,r2]
//              [--auto r1,r2] [--json]                  a run with exactly these choices
//   crew go    [--until HH:MM] [--green-by HH:MM]       hard launch: crew decides everything (run.mjs)
//   crew plans [--json]                                 recent plans: repo, already run or not
//   crew preview [--json]                               what `crew go` would do, without starting
//   crew unit <repo> <id> drop|requeue|stop|land
//   crew pause | resume · crew cutoffs <HH:MM> [<HH:MM>] · crew test <repo> · crew poke
//   crew end                                            end the run now (running units still land)
//   crew summary [--write]                              the run summary (so far)
//   crew bg [status|start|stop]                         the background loop
//   crew stabilize <repo> [on|off|status] [--into <lane>]  freeze the red lane for fixes, new work lands in a fresh lane
//   crew force <repo> [on|off|status]                  force mode: fix units first, then the whole queue lands with no
//                                                      test holds, a test after every land, one major fix at the end

import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { updateState } from '../plugin/lib/lanes/core.mjs';
import { worktreeName } from './engine/units.mjs';
import { activeRun, feed, readQueue, readRun, repos as listRepos, requestTest, updateQueue, writeRun } from './engine/state.mjs';

const CREW = join(import.meta.dirname, 'bin', 'crew.mjs');
const hm = (iso) => new Date(iso).toTimeString().slice(0, 5);
const flag = (args, name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const list = (v) => (v ? v.split(',').map((x) => x.trim()).filter(Boolean) : []);

async function ensureRunner() {
  spawnSync(process.execPath, [CREW, 'runner', 'ensure'], { stdio: 'ignore', timeout: 60_000 });
}

async function choose(args, { hard }) {
  const { candidates, hardChoices, resolveTimes } = await import('./engine/run.mjs');
  const { snapshot } = await import('./ui/data.mjs');
  const repos = listRepos();
  const plans = await candidates(repos);
  const times = resolveTimes({ until: flag(args, '--until'), greenBy: flag(args, '--green-by') });
  const snap = snapshot();
  if (hard) return { repos, plans, ...hardChoices({ repos, snap, plans, times }) };
  const want = flag(args, '--plans');
  const { resolve } = await import('node:path');
  let picked = [];
  if (args.includes('--all-new')) picked = plans.filter((p) => p.repo && !p.ran);
  else if (want) {
    for (const spec of list(want)) {
      // "path" or "repo=path" (to say which repo an unmatched plan belongs to)
      const [maybeRepo, maybePath] = spec.includes('=') ? spec.split('=') : [null, spec];
      const path = resolve(maybePath);
      const p = plans.find((x) => x.path === path) || { path, title: path.split('/').pop(), mtime: Date.now(), repo: null, how: 'you' };
      const repo = maybeRepo || p.repo;
      if (!repo) throw new Error(`no repo for ${path}: pass it as <repo>=<path>`);
      picked.push({ ...p, repo, how: maybeRepo ? 'you' : p.how });
    }
  }
  return { repos, plans: picked, all: plans, greenFirst: list(flag(args, '--first-debug')), autoOn: list(flag(args, '--auto')), times, why: [] };
}

function previewRows(c) {
  return {
    times: { stopLaunchAt: c.times.stopLaunchAt, greenBy: c.times.greenBy, stop: hm(c.times.stopLaunchAt), green: hm(c.times.greenBy) },
    plans: c.plans.map((p) => ({ repo: p.repo, title: p.title, path: p.path })),
    firstDebug: c.greenFirst,
    autoUnits: c.autoOn,
    widths: Object.fromEntries(c.repos.map((r) => [r.name, r.project.crew.maxParallel || 0])),
    why: c.why,
  };
}

const say = (json, obj, text) => (json ? JSON.stringify(obj) : text);

export async function control(cmd, args, { dryRun = false } = {}) {
  const json = args.includes('--json');
  const bg = await import('./engine/bg.mjs');
  switch (cmd) {
    case 'plans': {
      const { candidates } = await import('./engine/run.mjs');
      const ps = await candidates();
      if (json) return JSON.stringify(ps);
      if (!ps.length) return 'no plans in the last 36 h';
      return ps.map((p) => `${p.ran ? '✓ ran ' : p.repo ? '○ new ' : '? ----'} ${(p.repo || 'no repo').padEnd(10)} ${p.title}\n         ${p.path}${p.ran ? ` (${p.ran.units} unit(s), ${p.ran.landed} landed)` : ''}`).join('\n');
    }
    case 'preview': {
      // what a hard launch would do, plus the go-live checks (doctor, runner, usage, disk, per repo)
      const c = await choose(args, { hard: true });
      const p = previewRows(c);
      const { preflight } = await import('./engine/preflight.mjs');
      const { doctor } = await import('./doctor.mjs');
      const { snapshot } = await import('./ui/data.mjs');
      const snap = snapshot();
      const plansByRepo = {};
      for (const x of c.plans) plansByRepo[x.repo] = (plansByRepo[x.repo] || 0) + 1;
      const floor = Math.max(15, ...c.repos.map((r) => r.project.crew.floorGB || 0));
      const perUnit = Math.max(3, ...c.repos.map((r) => r.project.crew.unitDiskGB || 0));
      const repos = c.repos.map((r) => (c.autoOn.includes(r.name) ? { ...r, project: { ...r.project, crew: { ...r.project.crew, autoUnits: true } } } : r));
      p.checks = preflight({ repos, snap, doctor: doctor(), plansByRepo, green: new Set(c.greenFirst), times: c.times, disk: { free: snap.freeGB, floor, perUnit }, dryRun });
      const icon = { ok: '✓', info: '·', warn: '!', fail: '✗' };
      return say(json, p, [`hard launch would: new work until ${p.times.stop}, green by ${p.times.green}`, ...p.plans.map((x) => `  plan ${x.repo}: ${x.title}`), ...c.why.map((w) => `  · ${w}`), 'checks:', ...p.checks.map((r) => `  ${icon[r.level]} ${r.repo ? `${r.repo}: ` : ''}${r.what}${r.detail ? ` — ${r.detail}` : ''}`)].join('\n'));
    }
    case 'start':
    case 'go': {
      const hard = cmd === 'go';
      const c = await choose(args, { hard });
      const { startRun } = await import('./engine/run.mjs');
      const { snapshot } = await import('./ui/data.mjs');
      const snap = snapshot();
      const floor = Math.max(15, ...c.repos.map((r) => r.project.crew.floorGB || 0));
      if (snap.freeGB != null && snap.freeGB < floor) throw new Error(`only ${snap.freeGB.toFixed(0)} GB free (floor ${floor} GB): crew gc --all --apply, or free some space`);
      const run = await startRun({
        ...c.times,
        plans: c.plans,
        greenFirst: c.greenFirst,
        autoOn: c.autoOn,
        hard,
        dryRun,
        ensureRunner,
        // a dry run lives in a throwaway ~/.crew that goes when this process exits: one tick here instead of a loop
        startLoop: dryRun ? null : () => bg.startLoop(),
      });
      const p = previewRows(c);
      if (!dryRun) {
        const { ensureGarden, gardenLine } = await import('./engine/garden.mjs');
        p.garden = gardenLine(await ensureGarden().catch((e) => ({ state: 'missing', why: e.message })));
      }
      if (dryRun) {
        const { defaultEnv, tick } = await import('./engine/tick.mjs');
        const { planHandedOver } = await import('./engine/run.mjs');
        await planHandedOver({ planFn: null, say: () => {}, dryRun: true });
        const t = await tick({ ...defaultEnv(), dryRun: true, gc: () => ({ freedGB: 0 }), release: async () => ({ result: 'dry-run' }) });
        p.firstTick = t.line;
      }
      return say(json, { run: run.id, ...p, loop: bg.loopStatus() }, [`run started${hard ? ' (hard launch)' : ''}: new work until ${p.times.stop}, green by ${p.times.green}`, ...p.plans.map((x) => `  planning ${x.repo}: ${x.title}`), ...c.why.map((w) => `  · ${w}`), ...(p.firstTick ? [`  first tick (dry run): ${p.firstTick}`] : []), dryRun ? 'dry run: nothing launched; the throwaway state is gone' : `the background loop ticks every 3 min (crew bg) · watch it: crew`, ...(p.garden ? [p.garden] : [])].join('\n'));
    }
    case 'unit': {
      const [repo, id, action] = args.filter((a) => !a.startsWith('--'));
      const r = listRepos().find((x) => x.name === repo);
      if (!r || !id || !action) throw new Error('usage: crew unit <repo> <id> drop|requeue|stop|land');
      const u = readQueue(repo).units.find((x) => x.id === id);
      if (!u) throw new Error(`${repo} has no unit ${id}`);
      const set = (patch) => updateQueue(repo, (q) => ({ ...q, units: q.units.map((x) => (x.id === id ? { ...x, ...patch } : x)) }));
      if (action === 'drop') {
        if (u.state !== 'queued') throw new Error(`${id} is ${u.state}: only a queued unit can be dropped (stop a running one)`);
        set({ state: 'dropped', result: 'dropped by you' });
      } else if (action === 'requeue') {
        if (['queued', 'running'].includes(u.state)) throw new Error(`${id} is already ${u.state}`);
        set({ state: 'queued', result: null, agent: null, startedAt: null, endedAt: null, landTries: 0, stoppedBy: undefined, fixedBy: undefined });
      } else if (action === 'stop') {
        if (u.state !== 'running' || !u.agent) throw new Error(`${id} is not running`);
        if (!dryRun) {
          const { stop } = await import('./engine/agents.mjs');
          stop(u.agent);
        }
      } else if (action === 'land') {
        const res = spawnSync(process.execPath, [CREW, 'lanes', r.path, 'land', `worktree-${worktreeName(u)}`], { encoding: 'utf8', timeout: 600_000 });
        const outText = `${res.stdout || ''}${res.stderr || ''}`;
        const result = outText.match(/"result":\s*"([^"]+)"/)?.[1] || 'error';
        if (result === 'landed' || result === 'nothing') set({ state: 'landed', result: 'landed by you', endedAt: new Date().toISOString() });
        feed(`${repo}/${id}: land ${result}`);
        bg.poke();
        return `${repo}/${id}: land ${result}${outText.match(/"why":\s*"([^"]+)"/)?.[1] ? ` — ${outText.match(/"why":\s*"([^"]+)"/)[1]}` : ''}`;
      } else throw new Error('usage: crew unit <repo> <id> drop|requeue|stop|land');
      feed(`${repo}/${id}: ${action} (by you)`);
      bg.poke();
      return `${repo}/${id}: ${action === 'stop' ? 'stopped; the next tick lands what it committed' : action === 'drop' ? 'dropped' : 'queued again'}`;
    }
    case 'pause':
    case 'resume': {
      const run = activeRun();
      if (!run) throw new Error('no run');
      writeRun({ ...readRun(), paused: cmd === 'pause' });
      feed(cmd === 'pause' ? 'launching paused (running units go on)' : 'launching resumed');
      bg.poke();
      return cmd === 'pause' ? 'paused: nothing new launches, running units go on' : 'resumed';
    }
    case 'cutoffs': {
      const run = activeRun();
      if (!run) throw new Error('no run');
      const { resolveTimes } = await import('./engine/run.mjs');
      const [until, greenBy] = args.filter((a) => !a.startsWith('--'));
      if (!until) throw new Error('usage: crew cutoffs <stop HH:MM> [<green-by HH:MM>]');
      const t = resolveTimes({ until, greenBy });
      writeRun({ ...readRun(), ...t, finalAsked: null });
      if (!dryRun) for (const r of listRepos()) updateState(r.path, (s) => ({ ...s, autoReleaseUntil: t.greenBy }));
      feed(`cutoffs: new work until ${hm(t.stopLaunchAt)} · green by ${hm(t.greenBy)}`);
      bg.poke();
      return `new work until ${hm(t.stopLaunchAt)}, green by ${hm(t.greenBy)}`;
    }
    case 'test': {
      const name = args.find((a) => !a.startsWith('--'));
      if (!listRepos().some((r) => r.name === name)) throw new Error('usage: crew test <repo>');
      requestTest(name);
      return `${name}: the runner tests the lane head next`;
    }
    case 'wave': {
      const w = await import('../plugin/lib/lanes/waves.mjs');
      const { readState } = await import('../plugin/lib/lanes/core.mjs');
      const { pinFixes } = await import('./engine/tick.mjs');
      const words = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--title');
      const [name, sub = 'status', ...rest] = words;
      const r = listRepos().find((x) => x.name === name);
      const usage = 'usage: crew wave <repo> [status] | close [--title t] | plan <unit…> [--title t] | assign <n|none> <unit…>';
      if (!r || !['status', 'close', 'plan', 'assign'].includes(sub)) throw new Error(usage);
      const title = flag(args, '--title') || null;
      if (sub === 'status') {
        const list = w.syncWaves(r.path);
        return say(json, { waves: list }, list.map((x) => `wave ${x.n} ${x.state.padEnd(8)} ${x.lane || '(no branch yet)'}${x.title ? ` · ${x.title}` : ''}`).join('\n') || `${name}: no waves`);
      }
      if (dryRun) return `${name}: would ${sub} a wave`;
      if (sub === 'close') {
        const res = w.closeWave({ cwd: r.path, by: 'you', title });
        if (res.result !== 'closed') throw new Error(`${name}: ${res.why || res.result}`);
        updateQueue(name, (q) => {
          pinFixes(r, q, res.lane);
          // units still at work land in the next wave now: they carry its number
          for (const u of q.units) if (u.state === 'running' && u.kind !== 'fix' && u.wave === res.closed?.n) u.wave = res.open?.n;
          return q;
        });
        requestTest(name, { reason: `wave ${res.closed?.n} closed` });
        feed(`${name}: wave ${res.closed?.n} closed by you · ${res.lane} is tested and released on its own, wave ${res.open?.n} opens on ${res.into}`, { repo: name });
        bg.poke();
        return say(json, { ...res, text: `Wave ${res.closed?.n} is closed. It is tested and released on its own; new work lands in wave ${res.open?.n} (${res.into})` }, `${name}: wave ${res.closed?.n} closed, wave ${res.open?.n} open on ${res.into}`);
      }
      const ids = sub === 'assign' ? rest.slice(1) : rest;
      if (!ids.length) throw new Error(usage);
      let target = null;
      if (sub === 'plan') target = w.planWave({ cwd: r.path, title }).n;
      else if (rest[0] !== 'none') {
        target = Number(rest[0]);
        const known = w.syncWaves(r.path).find((x) => x.n === target);
        if (!known || !['open', 'planned'].includes(known.state)) throw new Error(`${name}: wave ${rest[0]} takes no new units (open or planned waves do)`);
      }
      updateQueue(name, (q) => {
        const want = new Set(ids);
        for (const id of ids) {
          const u = q.units.find((x) => x.id === id);
          if (!u) throw new Error(`${name} has no unit ${id}`);
          if (u.state !== 'queued') throw new Error(`${id} is ${u.state}: only queued units change wave`);
        }
        // a unit cannot wait for one that only comes in a later wave
        const byId = new Map(q.units.map((u) => [u.id, u]));
        for (const u of q.units) {
          if (!want.has(u.id) || target == null) continue;
          for (const d of u.after || []) {
            const dep = byId.get(d.replace(/^~/, ''));
            const dw = dep && (want.has(dep.id) ? target : dep.wave);
            if (dep && dep.state === 'queued' && dw != null && dw > target) throw new Error(`${u.id} waits for ${dep.id}, which is in a later wave`);
          }
        }
        return { ...q, units: q.units.map((u) => (want.has(u.id) ? { ...u, wave: target ?? undefined, backlog: undefined } : u)) };
      });
      const text = target == null ? `${ids.length} unit(s) go with the open wave` : sub === 'plan' ? `${ids.length} unit(s) planned for wave ${target}: they start once wave ${target - 1} is closed` : `${ids.length} unit(s) in wave ${target}`;
      feed(`${name}: ${text} (by you)`, { repo: name });
      bg.poke();
      return say(json, { n: target, ids, text }, `${name}: ${text}`);
    }
    case 'force': {
      const { forcing, setForce } = await import('../plugin/lib/force.mjs');
      const [name, sub = 'status'] = args.filter((a) => !a.startsWith('--'));
      const all = listRepos();
      const r = all.find((x) => x.name === name);
      if (!r || !['on', 'off', 'status'].includes(sub)) throw new Error('usage: crew force <repo> [on|off|status]');
      const f = forcing(name);
      if (sub === 'status') return say(json, { force: f }, f ? `${name}: force mode since ${hm(f.since)}${f.finalFix ? ` · the major fix ${f.finalFix} is out` : ''}` : `${name}: force mode off`);
      if (dryRun) return `${name}: would turn force mode ${sub}`;
      if (sub === 'off') {
        if (!f) return `${name}: force mode is off already`;
        setForce(name, null);
        feed(`${name}: force mode off (by you)${f.finalFix ? ` · the major fix ${f.finalFix} goes on as a plain fix unit` : ''}`, { repo: name });
        bg.poke();
        return `${name}: force mode off`;
      }
      if (f) return `${name}: force mode is on already (since ${hm(f.since)})`;
      setForce(name, { since: new Date().toISOString(), by: 'you' });
      // every land is tested at once: the tests must be on
      const { setTests, testsPaused } = await import('../plugin/lib/runner-status.mjs');
      const wasOff = testsPaused(name);
      if (wasOff) {
        (await import('./runner/renew.mjs')).renewRunner();
        setTests([name], true, all.map((x) => x.name));
      }
      const q = readQueue(name);
      const fixes = q.units.filter((u) => u.kind === 'fix' && ['queued', 'running'].includes(u.state)).length;
      const waiting = q.units.filter((u) => u.state === 'queued' && u.kind !== 'fix').length;
      feed(`${name}: force mode on (by you)${wasOff ? ' · tests on' : ''}`, { repo: name });
      bg.poke();
      return `${name}: force mode on${wasOff ? ' · tests on' : ''} · ${fixes ? `${fixes} fix unit(s) first, then ` : ''}${waiting} queued unit(s) land without test holds, a test after each land, one major fix once all are in`;
    }
    case 'stabilize': {
      const { carryStabilize, stabilizing, startStabilize, stopStabilize } = await import('../plugin/lib/lanes/stabilize.mjs');
      const { readState } = await import('../plugin/lib/lanes/core.mjs');
      const words = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--into');
      const [name, sub = 'on'] = words;
      const r = listRepos().find((x) => x.name === name);
      if (!r || !['on', 'off', 'status'].includes(sub)) throw new Error('usage: crew stabilize <repo> [on|off|status] [--into <lane>]');
      const st = stabilizing(readState(r.path));
      if (sub === 'status') return say(json, { stabilize: st }, st ? `${name}: stabilizing ${st.lane} since ${hm(st.since)} (by ${st.by}) · new work lands in ${st.into}` : `${name}: not stabilizing · land lane ${readState(r.path).land}`);
      if (dryRun) return `${name}: would ${sub === 'on' ? 'start' : 'end'} a stabilize`;
      if (sub === 'off') {
        const res = stopStabilize({ cwd: r.path, retire: false });
        if (res.result !== 'stopped') return `${name}: not stabilizing`;
        feed(`${name}: stabilize ended by hand · ${res.lane} stays a live lane, ${res.into} is the land lane`, { repo: name });
        bg.poke();
        return say(json, res, `${name}: stabilize ended · ${res.lane} stays live (the runner still gates it), ${res.into} is the land lane${res.carry === 'conflict' ? ` · carry conflicts: lanes carry ${res.lane} ${res.into}` : ''}`);
      }
      const res = startStabilize({ cwd: r.path, into: flag(args, '--into') || null, by: 'you' });
      if (res.result === 'already') return `${name}: already stabilizing ${res.lane} → ${res.into}`;
      if (res.result !== 'started') throw new Error(`${name}: stabilize ${res.result}${res.why ? `: ${res.why}` : ''}`);
      // as the tick's trigger does: fix units already queued or running belong to the frozen lane
      const fixes = [];
      updateQueue(name, (q) => ({ ...q, units: q.units.map((u) => (u.kind === 'fix' && ['queued', 'running'].includes(u.state) ? (fixes.push(u), { ...u, lane: res.lane }) : u)) }));
      if (fixes.length) updateState(r.path, (s) => ({ ...s, pins: { ...s.pins, ...Object.fromEntries(fixes.map((u) => [`worktree-${worktreeName(u)}`, res.lane])) } }));
      carryStabilize(r.path);
      requestTest(name, { reason: 'stabilize' });
      feed(`${name}: stabilize started by hand · ${res.lane} frozen for fixes and reverts, new work lands in ${res.into}`, { repo: name, level: 'warn' });
      bg.poke();
      return say(json, res, `${name}: ${res.lane} frozen (fixes and reverts only, tested first, released when green) · new work lands in ${res.into}`);
    }
    case 'poke':
      bg.poke();
      return bg.loopStatus().running ? 'the loop ticks now' : 'no loop running (crew bg start)';
    case 'end': {
      const run = activeRun();
      if (!run) throw new Error('no run');
      const { defaultEnv, endRun } = await import('./engine/tick.mjs');
      const repos = listRepos();
      await endRun(run, repos, Object.fromEntries(repos.map((r) => [r.name, readQueue(r.name)])), { ...defaultEnv(), dryRun });
      bg.stopLoop();
      return 'run ended: running units still finish and land by themselves · crew summary';
    }
    case 'summary': {
      const { summaryText, writeSummary } = await import('./engine/summary.mjs');
      if (args.includes('--write')) return `written: ${writeSummary()}`;
      return summaryText();
    }
    case 'bg': {
      const sub = args.find((a) => !a.startsWith('--')) || 'status';
      if (sub === 'start') {
        if (!activeRun()) return 'no run: nothing to loop over (crew go, or /crew)';
        const r = dryRun ? bg.startLoop({ dryRun }) : await bg.renewLoop();
        if (r.replaced) feed(`loop restarted on the new code (pid ${r.pid})`);
        if (r.busy) return `the loop (pid ${r.pid}) runs older code but is busy: try again in a minute`;
        return r.started ? `loop started (pid ${r.pid}) · log ${bg.loopLog()}` : `loop already running (pid ${r.pid})`;
      }
      if (sub === 'stop') return bg.stopLoop() ? 'loop stopped: nothing ticks until crew bg start' : 'no loop running';
      const s = bg.loopStatus();
      return say(json, s, s.running ? `loop running (pid ${s.pid}, since ${hm(s.startedAt)}) · log ${bg.loopLog()}` : 'no loop running');
    }
    default:
      return null;
  }
}

export const CONTROL = ['plans', 'preview', 'start', 'go', 'unit', 'pause', 'resume', 'cutoffs', 'test', 'poke', 'end', 'summary', 'bg', 'stabilize', 'wave', 'force'];
