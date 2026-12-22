#!/usr/bin/env node
// crew: one orchestrator for every repo you register. With no command it opens the work
// app in the browser; the /crew skill (skill/crew) starts and steers runs through the commands in control.mjs.
// See README.md.
//
//   crew                             the work app in the browser: board, tests, plans (ui/server.mjs)
//   crew tutorial [--fast] [--dir <path>] [--no-board] | clean   a guided first run on an example project, no
//                                    tokens used (tutorial.mjs)
//   crew screen [--dry-run]          the same run as a text screen in the terminal (dry run: a throwaway copy of ~/.crew,
//                                    nothing launches, lands or releases)
//   crew status                      the run, the runner and each repo's last green commit
//   crew landed [<repo>] [--all] [--since <Nh|Nd>] [--json]   every land in the lane (crew units,
//                                    Claude Code sessions, by hand) against main, last green and red
//   crew add <path> | remove <name> | repos
//   crew set <repo> width <n>|default · testwidth <n>|default · auto on|off|default   machine-local,
//                                    over project.json (testwidth: units at once while another repo is tested)
//   crew app [start|stop|status|serve]   the app's server: start it without opening it, stop it, or ask where it is
//   crew app login [on|off]          start the app when you log in (ui/login.mjs)
//   crew ask-test                    tries a permission question in the app once
//   crew migrate <repo> [--lane <old>] [--dev-ci]  one-time moves from the per-repo pipelines
//   crew import <repo> <lineup.json…>  carry an old /lineup file's open units into the queue
//   crew tick [--json] [--dry-run]   one tick, headless (the loop runs these)
//   crew loop                        the loop in the foreground (crew bg starts it detached)
//   crew plan <repo> <plan.md…>|--auto  cut plans into units (--auto: find the work) and append them
//   crew arrange <repo> [--note "…"]  put the queued units (from every plan) into launch order and set
//                                    the waits between them (a read-only Claude pass); the app shows it
//   crew runner                      a short tour (width, auto, testing per repo), then the runner view
//   crew runner install|uninstall|ensure|status|once|log|pause|resume
//                                    pause: no new gate starts (the one running finishes; a stage
//                                    group stays alive) · resume: gates again
//   crew gc [<repo>|--all] [--apply] [--build-only] [--json]
//   crew doctor [--json]
//   crew claude [--json]             asks Claude one tiny question: does crew reach it, and how fast
//   crew triage <repo> [--ask] [--json]   the units that did not land: why, and what to do with each
//                                    (--ask: Claude checks them against the code) · crew triage <repo> again <id>
//   crew check-plans [<repo>=]<plan.md…>   did these plans land? (Claude looks in the code)
//   crew replan <repo> <plan.md>     a new plan of what is left of an old one (saved, not queued)
//   crew agents [--json] | close <id…>    every Claude session, and which of them do nothing
//   crew fix <repo> [--lane <lane>] [--note "…"]   one unit repairs the lane now; the project's tests wait for it
//   crew space [<repo>] | free folders|caches [<repo>]   what the worktrees hold, and giving it back
//   crew progress [--update] [--model m]  what happened day by day (--update: Haiku, or model m, tells what is new)
//   crew away [--since <time>] [--json]   what happened since then, in a few lines
//   crew feedback [--json]           the browser extension's notes: id, project, status, comment start
//   crew feedback token              the extension's secret (made on first use, ~/.crew/feedback-token 0600)
//   crew feedback map <host:port> <repo>   pages from that origin belong to the repo (re-homes its unassigned notes)
//   crew feedback extension <id>     pin the Chrome extension id allowed to send feedback
//   crew feedback send <repo> [ids…] [--note "…"]   the repo's new notes (or those ids) to crew as one
//                                    plan, cut into units; queued → working → landed follows its units
//   crew tours [--json]              the extension's guided tours: id, project, name, steps
//   crew tours show <id> [--json]    one tour's steps (plain text; crew never runs a tour)
//   crew tours send <repo> <id>      "Add to the project": one plan (tour JSON + the trackerSnippet player line),
//                                    cut into units; sent twice, still one plan; queued → working → landed
//   crew lanes <repo> <lanes args…>  the plugin's `lanes` CLI, run in that repo
//   crew notify <event> [--k v …] | recent
//   crew statusline                  Claude Code statusLine command (caches weekly usage)
//   crew garden [open]               the live greenhouse (nightgarden) at http://garden.localhost:4790,
//                                    started with crew (engine/garden.mjs); open: in the browser

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { crewHome } from '../../plugin/lib/home.mjs';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const rest = args.filter((a) => a !== '--dry-run');
const [cmd, ...more] = rest;
const LANES = join(import.meta.dirname, '..', '..', 'plugin', 'lib', 'lanes', 'cli.mjs');

// A dry run works on a copy of ~/.crew so its run, queues and feed never touch the real ones.
if (dryRun && !process.env.CREW_DRY_HOME) {
  const tmp = mkdtempSync(join(tmpdir(), 'crew-dry-'));
  for (const f of ['repos.json', 'queues', 'inbox.json', 'usage.json', 'runner']) {
    if (existsSync(join(crewHome(), f))) cpSync(join(crewHome(), f), join(tmp, f), { recursive: true });
  }
  process.env.CREW_HOME = tmp;
  process.env.CREW_DRY_HOME = tmp;
  process.on('exit', () => rmSync(tmp, { recursive: true, force: true }));
}

const out = (x) => console.log(typeof x === 'string' ? x : JSON.stringify(x, null, 2));

/** The text screen in the terminal. */
async function screen() {
  if (!dryRun) await (await import('../engine/garden.mjs')).ensureGarden().catch(() => {});
  const { runApp } = await import('../ui/app.mjs');
  await runApp({ dryRun });
}

/** The app in the browser. `fallback`: when it cannot start, the text screen opens instead. */
async function openApp({ show = true, fallback = false } = {}) {
  const app = await import('../ui/server.mjs');
  const { catchUp } = await import('../engine/bg.mjs');
  const said = await catchUp();
  if (said) out(said);
  await (await import('../engine/garden.mjs')).ensureGarden().catch(() => {});
  const a = await app.ensureApp();
  out(app.appLine(a));
  if (a.state === 'failed') {
    if (fallback) return screen();
    process.exitCode = 1;
    return;
  }
  if (show && spawnSync('open', [a.url]).status !== 0) out(`open ${a.url} in your browser`);
}

async function main() {
  const { CONTROL, control } = await import('../control.mjs');
  if (CONTROL.includes(cmd)) return out(await control(cmd, more, { dryRun }));
  switch (cmd) {
    case undefined:
      // on a terminal, crew is the app in the browser; piped (a script, a Claude session) it prints the status
      if (!dryRun && process.stdout.isTTY) return openApp({ fallback: true });
      return screen();
    case 'screen':
      return screen();
    case 'tutorial': {
      const { tutorial } = await import('../tutorial.mjs');
      return tutorial(more);
    }
    case 'app': {
      const app = await import('../ui/server.mjs');
      if (more[0] === 'serve') return app.serve();
      if (more[0] === 'stop') return out((await app.stopApp()) ? 'app stopped (runs go on without it)' : 'the app is not running');
      if (more[0] === 'status') return out(app.appLine(await app.appUp()));
      if (more[0] === 'start') {
        const a = await app.ensureApp(); // only the app: a run's loop is yours to start
        if (a.state === 'failed') process.exitCode = 1;
        return out(app.appLine(a));
      }
      if (more[0] === 'login') {
        const { atLogin, setLogin } = await import('../ui/login.mjs');
        const on = ['on', 'off'].includes(more[1]) ? setLogin(more[1] === 'on') : atLogin();
        return out(on ? 'crew starts when you log in' : 'crew does not start when you log in');
      }
      return openApp({ show: !more.includes('--no-open') });
    }
    case 'garden': {
      const { ensureGarden, gardenLine, gardenUp } = await import('../engine/garden.mjs');
      const g = await ensureGarden();
      if (more[0] === 'open' && g.state !== 'off' && g.state !== 'missing') {
        for (let i = 0; i < 20 && !(await gardenUp(new URL(g.url).port)); i++) await new Promise((r) => setTimeout(r, 250));
        spawnSync('open', [g.url]);
      }
      return out(more.includes('--json') ? g : gardenLine(g));
    }
    case 'status': {
      const { statusText, snapshot } = await import('../ui/data.mjs');
      return out(more.includes('--json') ? snapshot() : statusText());
    }
    case 'landed': {
      const { readLanded, landedText } = await import('../engine/landed.mjs');
      const { repos } = await import('../engine/state.mjs');
      const si = more.indexOf('--since');
      const name = more.find((a, i) => !a.startsWith('--') && (si < 0 || i !== si + 1));
      const list = repos().filter((r) => !name || r.name === name);
      if (name && !list.length) throw new Error(`no repo ${name} (crew repos)`);
      const sinceArg = si >= 0 ? more[si + 1] : null;
      const m = sinceArg?.match(/^(\d+)([hd])$/);
      if (sinceArg && !m) throw new Error('--since takes Nh or Nd, e.g. 12h or 3d');
      const sinceMs = m ? Date.now() - Number(m[1]) * (m[2] === 'h' ? 3_600_000 : 86_400_000) : null;
      const data = list.map((r) => readLanded(r, { all: more.includes('--all'), sinceMs }));
      return out(more.includes('--json') ? data : landedText(data));
    }
    case 'add': {
      const { addRepo } = await import('../engine/state.mjs');
      if (!more[0]) throw new Error('usage: crew add <path>');
      if (more.includes('--setup')) {
        // what the board's "Add a project" does: registry, project file, lane
        const { onboard } = await import('../engine/onboard.mjs');
        return out(onboard(resolve(more[0])).did.join('\n'));
      }
      const r = addRepo(resolve(more[0]));
      return out(`registered ${r.name} → ${r.path}`);
    }
    case 'import': {
      const { importLineup } = await import('../engine/import.mjs');
      const [name, ...files] = more;
      if (!name || !files.length) throw new Error('usage: crew import <repo> <lineup.json…>');
      const added = importLineup(name, files.map((f) => resolve(f)));
      const c = {};
      for (const u of added) c[u.state] = (c[u.state] || 0) + 1;
      return out(`${name}: imported ${added.length} unit(s) ${JSON.stringify(c)}`);
    }
    case 'migrate': {
      const { renameLane, importDevCi } = await import('../migrate.mjs');
      const { repos } = await import('../engine/state.mjs');
      const [where, ...flags] = more;
      const path = repos().find((r) => r.name === where)?.path || resolve(where || '.');
      const i = flags.indexOf('--lane');
      const lines = [];
      if (flags.includes('--dev-ci')) lines.push(...importDevCi(path, { dryRun }));
      const j = flags.indexOf('--to');
      if (i >= 0) lines.push(...renameLane(path, flags[i + 1], { dryRun, to: j >= 0 ? flags[j + 1] : 'dev' }));
      if (!lines.length) throw new Error('usage: crew migrate <repo> [--lane <old> [--to dev]] [--dev-ci] [--dry-run]');
      return out(lines.map((l) => `${dryRun ? '(dry run) ' : ''}${l}`).join('\n'));
    }
    case 'remove': {
      const { removeRepo } = await import('../engine/state.mjs');
      removeRepo(more[0]);
      return out(`removed ${more[0]}`);
    }
    case 'repos': {
      const { repos } = await import('../engine/state.mjs');
      const { autoConfig } = await import('../engine/auto.mjs');
      return out(repos().map((r) => `${r.name.padEnd(12)} ${r.path}  (land ${r.project.land} · width ${r.project.crew.maxParallel}${r.width != null ? ' (set)' : ''} · auto ${autoConfig(r.project.crew) ? 'on' : 'off'}${r.autoUnits != null ? ' (set)' : ''})`).join('\n') || 'none: crew add <path>');
    }
    case 'set': {
      const { setRepo } = await import('../engine/state.mjs');
      const [name, key, val] = more;
      const usage = 'usage: crew set <repo> width <n>|default · crew set <repo> testwidth <n>|default · crew set <repo> auto on|off|default';
      if (!name || !key || val == null) throw new Error(usage);
      if (key === 'width') {
        const n = val === 'default' ? null : Number(val);
        if (n !== null && !(Number.isInteger(n) && n >= 0 && n <= 50)) throw new Error('width: a whole number 0–50 (0: launch nothing in this repo), or default');
        setRepo(name, { width: n });
        return out(`${name}: width ${n ?? 'from project.json'}`);
      }
      if (key === 'testwidth') {
        const n = val === 'default' ? null : Number(val);
        if (n !== null && !(Number.isInteger(n) && n >= 0 && n <= 50)) throw new Error('testwidth: a whole number 0–50 (units at once here while another repo is tested), or default');
        setRepo(name, { testWidth: n });
        return out(`${name}: width while another repo is tested ${n ?? 'same as its width'}`);
      }
      if (key === 'auto') {
        if (!['on', 'off', 'default'].includes(val)) throw new Error(usage);
        setRepo(name, { autoUnits: val === 'default' ? null : val === 'on' });
        return out(`${name}: auto units ${val === 'default' ? 'from project.json' : val}`);
      }
      throw new Error(usage);
    }
    case 'tick': {
      const { defaultEnv, tick } = await import('../engine/tick.mjs');
      const env = { ...defaultEnv(), dryRun };
      if (dryRun) Object.assign(env, { gc: () => ({ freedGB: 0 }), release: async () => ({ result: 'dry-run' }) });
      const r = await tick(env);
      return out(more.includes('--json') ? r : r.line || 'no run');
    }
    case 'triage': {
      const { repos } = await import('../engine/state.mjs');
      const t = await import('../engine/triage.mjs');
      const [name, sub, id] = more.filter((a) => !a.startsWith('--'));
      const r = repos().find((x) => x.name === name);
      if (!r) throw new Error('usage: crew triage <repo> [--ask] [--json] | crew triage <repo> again <id>');
      if (sub === 'again') {
        const said = t.tryAgain(r, id);
        (await import('../engine/state.mjs')).feed(`${name}/${id}: queued again, told why the last try failed (by you)`, { repo: name });
        (await import('../engine/bg.mjs')).poke();
        return out(said);
      }
      if (more.includes('--ask')) {
        const res = await t.askTriage(r);
        if (more.includes('--json')) return out(JSON.stringify(res));
      }
      const x = t.triage(r);
      if (more.includes('--json')) return out(JSON.stringify(x));
      return out([...(x.asked ? [x.asked.summary, ''] : []), ...x.rows.map((u) => `${u.action.padEnd(8)} ${u.id}\n         ${u.why}`)].join('\n') || 'nothing is stuck');
    }
    case 'check-plans': {
      const { checkPlans } = await import('../engine/plancheck.mjs');
      if (!more.length) throw new Error('usage: crew check-plans [<repo>=]<plan.md…>');
      const where = {};
      const files = more.map((a) => {
        const [, repo, f] = a.match(/^(?:([\w.-]+)=)?(.+)$/);
        if (repo) where[resolve(f)] = repo;
        return resolve(f);
      });
      return out(await checkPlans(files, { in: where }));
    }
    case 'replan': {
      const { replan } = await import('../engine/plancheck.mjs');
      if (!more[1]) throw new Error('usage: crew replan <repo> <plan.md>');
      return out(await replan(resolve(more[1]), { repo: more[0] }));
    }
    case 'agents': {
      const a = await import('../engine/agentlist.mjs');
      if (more[0] === 'close') return out(a.closeAgents(more.slice(1)));
      const x = a.agentOverview();
      if (more.includes('--json')) return out(JSON.stringify(x));
      return out([...x.agents.map((s) => `${s.group.padEnd(8)} ${(s.id || '-').padEnd(9)} ${s.unit ? `${s.unit.repo}/${s.unit.id}` : s.name || s.cwd || ''}${s.idleMin != null ? ` · idle ${s.idleMin} min` : ''}${s.waitingFor ? ` · ${s.waitingFor}` : ''}`), `${x.ended} ended`].join('\n'));
    }
    case 'feedback': {
      const fb = await import('../engine/feedback.mjs');
      const json = more.includes('--json');
      if (more[0] === 'send') {
        // the same as the Feedback page's Send to crew: one plan (plans.mjs addPlan), cut like `crew plan`
        const at = more.indexOf('--note');
        const [repo, ...ids] = more.slice(1, at >= 0 ? at : undefined).filter((x) => x !== '--json');
        const note = at >= 0 ? more.slice(at + 1).filter((x) => x !== '--json').join(' ') : '';
        const { repos } = await import('../engine/state.mjs');
        const r = repos().find((x) => x.name === repo);
        if (!r) throw new Error('usage: crew feedback send <repo> [ids…] [--note "…"]');
        const { addPlan } = await import('../engine/plans.mjs');
        const sent = fb.sendFeedback({ repo, ids, note, save: (title, text) => addPlan(title, text, repo) });
        console.log(json ? JSON.stringify({ path: sent.path, sent: sent.sent, skipped: sent.skipped }) : `${sent.sent} item(s) sent${sent.skipped ? `, ${sent.skipped} skipped` : ''}: ${sent.path}\ncutting it into units for ${repo}…`);
        const { plan, planAnswer } = await import('../engine/planner.mjs');
        const res = await plan(r, [sent.path]);
        return json ? undefined : out(planAnswer(res));
      }
      const [sub, a, b] = more.filter((x) => x !== '--json');
      if (sub === 'token') {
        const t = fb.token();
        return out(json ? JSON.stringify({ token: t }) : t);
      }
      if (sub === 'map') {
        if (!a || !b) throw new Error('usage: crew feedback map <host:port> <repo>');
        const { repos } = await import('../engine/state.mjs');
        if (!repos().some((r) => r.name === b)) throw new Error(`no project ${b} (crew repos lists them)`);
        const m = fb.mapOrigin(a, b);
        return out(json ? JSON.stringify(m) : `${m.origin} → ${m.repo}${m.moved ? ` (${m.moved} unassigned item(s) moved there)` : ''}`);
      }
      if (sub === 'extension') {
        if (!a) throw new Error('usage: crew feedback extension <chrome-extension-id>');
        const o = fb.setExtension(a);
        return out(json ? JSON.stringify({ extensionOrigins: fb.readConfig().extensionOrigins }) : `${o} may send feedback`);
      }
      if (sub) throw new Error('usage: crew feedback [token | map <host:port> <repo> | extension <id> | send <repo> [ids…] [--note …]] [--json]');
      const items = fb.itemsNow();
      if (json) return out(JSON.stringify(items.map(({ id, repo, status, comment, kind, category, severity, page, unit, receivedAt }) => ({ id, repo: repo ?? null, status, comment, kind, category, severity, url: page?.url ?? '', unit: unit ?? null, receivedAt }))));
      if (!items.length) return out('no feedback yet');
      return out(items.map((it) => `${it.id.slice(0, 8)}  ${(it.repo || 'unassigned').padEnd(12)} ${String(it.status).padEnd(9)} ${it.comment.replace(/\s+/g, ' ').slice(0, 60)}`).join('\n'));
    }
    case 'tours': {
      const { getTour, listTours, sendTour, toursNow } = await import('../engine/tours.mjs');
      const json = more.includes('--json');
      const [sub, a] = more.filter((x) => x !== '--json');
      const flat = (v) => String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ');
      if (sub === 'show') {
        const t = a && (getTour(a) || listTours().find((x) => x.id.startsWith(a)));
        if (!t) throw new Error(a ? `no tour ${a} (crew tours lists them)` : 'usage: crew tours show <id>');
        if (json) return out(JSON.stringify(t));
        return out([
          `${flat(t.name)}  (${t.id})`,
          `project: ${t.repo || 'unassigned'} · origin: ${flat(t.origin) || '-'} · ${t.steps.length} step(s)`,
          ...(t.urlPatterns.length ? [`pages: ${t.urlPatterns.map(flat).join(', ')}`] : []),
          ...t.steps.map((s, i) => `${String(i + 1).padStart(2)}. ${flat(s.title) || '(no title)'} [${s.placement}${s.waitForClick ? ', waits for a click' : ''}] ${s.selectors.map(flat).join(' | ')}${s.body ? `\n    ${flat(s.body)}` : ''}`),
        ].join('\n'));
      }
      if (sub === 'send') {
        // the same as the Feedback page's "Add to the project": one plan (plans.mjs addPlan), cut like `crew plan`
        const [, repo, id] = more.filter((x) => x !== '--json');
        const { repos } = await import('../engine/state.mjs');
        const r = repos().find((x) => x.name === repo);
        if (!r || !id) throw new Error('usage: crew tours send <repo> <id>');
        const { addPlan } = await import('../engine/plans.mjs');
        const sent = sendTour({ repo, id, save: (title, text) => addPlan(title, text, repo) });
        console.log(json ? JSON.stringify({ path: sent.path, already: sent.already }) : sent.already ? `already sent: ${sent.path}` : `tour sent: ${sent.path}\ncutting it into units for ${repo}…`);
        if (sent.already) return;
        const { plan, planAnswer } = await import('../engine/planner.mjs');
        const res = await plan(r, [sent.path]);
        return json ? undefined : out(planAnswer(res));
      }
      if (sub) throw new Error('usage: crew tours [show <id> | send <repo> <id>] [--json]');
      const tours = toursNow();
      if (json) return out(JSON.stringify(tours.map(({ id, repo, name, origin, steps, createdAt, receivedAt }) => ({ id, repo: repo ?? null, name, origin, steps: steps.length, createdAt, receivedAt }))));
      if (!tours.length) return out('no tours yet');
      return out(tours.map((t) => `${t.id.slice(0, 8)}  ${(t.repo || 'unassigned').padEnd(12)} ${flat(t.name).slice(0, 60).padEnd(60)} ${t.steps.length} step(s)`).join('\n'));
    }
    case 'away': {
      const { tellAway } = await import('../engine/away.mjs');
      const i = more.indexOf('--since');
      const since = new Date(i >= 0 ? more[i + 1] : Date.now() - 8 * 3_600_000);
      if (Number.isNaN(since.getTime())) throw new Error('--since takes a date and time');
      const x = await tellAway(since.toISOString());
      return out(more.includes('--json') ? JSON.stringify(x) : [x.headline, ...x.points.map((p) => `- ${p.project ? `${p.project}: ` : ''}${p.text}`)].join('\n'));
    }
    case 'fix': {
      const { repos } = await import('../engine/state.mjs');
      const opt = (k) => (more.includes(k) ? more[more.indexOf(k) + 1] : null);
      const r = repos().find((x) => x.name === more[0]);
      if (!r) throw new Error('usage: crew fix <repo> [--lane <lane>] [--note "…"]');
      const { sendFix } = await import('../engine/fixfirst.mjs');
      const engine = await import('../engine/tick.mjs');
      const only = opt('--only') ? JSON.parse(opt('--only')) : null;
      const x = await sendFix(r, { lane: opt('--lane'), note: opt('--note') || '', only, mode: opt('--mode') || 'fix' }, { env: engine.defaultEnv(), engine });
      (await import('../engine/bg.mjs')).poke();
      return out(more.includes('--json') ? JSON.stringify(x) : `${x.id} is fixing ${x.lane}; ${r.name}'s tests wait for it`);
    }
    case 'probe': {
      const { repos } = await import('../engine/state.mjs');
      const opt = (k) => (more.includes(k) ? more[more.indexOf(k) + 1] : null);
      const r = repos().find((x) => x.name === more[0]);
      if (!r) throw new Error('usage: crew probe <repo> [--lane <lane>] [--json]');
      const p = await import('../engine/probe.mjs');
      const { redDetail } = await import('../ui/work.mjs');
      const x = await p.askProbe(r, redDetail(r, opt('--lane') || p.probeLane(r)));
      return out(more.includes('--json') ? JSON.stringify(x) : x.summary);
    }
    case 'space': {
      const { repos } = await import('../engine/state.mjs');
      const { freeUp, space } = await import('../engine/space.mjs');
      const words = more.filter((a) => !a.startsWith('--'));
      const freeing = words[0] === 'free';
      if (freeing && !['folders', 'caches'].includes(words[1])) throw new Error('usage: crew space [<repo>] | crew space free folders|caches [<repo>]');
      const name = words[freeing ? 2 : 0];
      const list = repos().filter((r) => !name || r.name === name);
      if (!list.length) throw new Error(`no project ${name || ''}`.trim());
      const x = freeing ? freeUp(list, words[1]) : space(list);
      if (more.includes('--json')) return out(JSON.stringify(x));
      return out(freeing ? `about ${x.freedGB} GB freed (${x.removed})${x.errors.length ? `, ${x.errors.length} could not be removed` : ''}` : Object.entries(x).map(([n, r]) => `${n.padEnd(14)} finished folders ${r.foldersGB} GB (${r.folders.length}) · build caches ${r.cachesGB} GB (${r.caches.length})`).join('\n'));
    }
    case 'progress': {
      const { storyView, tellStory } = await import('../engine/story.mjs');
      const { asJob } = await import('../engine/jobs.mjs');
      const res = more.includes('--update') || more.includes('--json') ? await asJob({ kind: 'story', what: 'writing up the progress', repo: null }, (onProgress) => tellStory({ onProgress, ...(more.includes('--model') ? { model: more[more.indexOf('--model') + 1] } : {}) })) : null;
      if (more.includes('--json')) return out(JSON.stringify(res));
      const v = storyView();
      return out([v.now?.headline || 'Nothing told yet: crew progress --update', ...(v.now?.projects || []).map((p) => `${p.name}: ${p.text}`), ...v.days.filter((d) => d.headline).reverse().flatMap((d) => ['', `${d.day}  ${d.headline}`, ...d.points.map((p) => `  - ${p.project}: ${p.text}`)])].join('\n'));
    }
    case 'ask-test': {
      const { existsSync: there, rmSync: rm } = await import('node:fs');
      const { crewPath } = await import('../../plugin/lib/home.mjs');
      const { tryAsking } = await import('../engine/agents.mjs');
      const { openAsks } = await import('../engine/asks.mjs');
      const { baseRole } = await import('../engine/models.mjs');
      const { repos } = await import('../engine/state.mjs');
      const cwd = repos()[0]?.path;
      if (!cwd) throw new Error('add a project first: crew add <path>');
      const mark = crewPath(`permission-test-${process.pid}`);
      try {
        return out(JSON.stringify(await tryAsking({ cwd, mark, model: baseRole('away').model, openAsks, gone: () => there(mark) })));
      } finally {
        rm(mark, { force: true });
      }
    }
    case 'claude': {
      const { checkClaude } = await import('../engine/claude.mjs');
      const c = await checkClaude();
      if (!c.ok && !more.includes('--json')) process.exitCode = 1;
      return out(more.includes('--json') ? JSON.stringify(c) : c.ok ? `Claude answered in ${(c.ms / 1000).toFixed(1)} s (${c.model}, Claude Code ${c.version || '?'})` : `no answer: ${c.error}`);
    }
    case 'loop': {
      const { defaultEnv, tick, TICK_MS } = await import('../engine/tick.mjs');
      const { autoPlanDue } = await import('../engine/auto.mjs');
      const { plan } = await import('../engine/planner.mjs');
      const { planHandedOver } = await import('../engine/run.mjs');
      const bg = await import('../engine/bg.mjs');
      const st = await import('../engine/state.mjs');
      const { buildId, newCodeReady } = await import('../engine/build.mjs');
      const app = await import('../ui/server.mjs');
      const gfm = await import('../engine/greenfirst.mjs');
      if (more.includes('--check')) return out('ok'); // the code loads: what a loop asks before it hands over to it
      const build = buildId();
      if (!bg.claimLoop({ dryRun })) return out(`a loop is already running (pid ${bg.loopStatus().pid})`);
      if (!dryRun) bg.keepAwake();
      const garden = await import('../engine/garden.mjs');
      let gardenWas = null;
      const tendGarden = async () => {
        if (dryRun) return;
        const g = await garden.ensureGarden().catch((e) => ({ state: 'missing', why: e.message }));
        const quiet = g.state === gardenWas && g.state === 'missing'; // say a missing garden once, not every tick
        gardenWas = g.state;
        if (!quiet && (g.state === 'started' || g.state === 'missing')) console.log(`${new Date().toTimeString().slice(0, 5)}  ${garden.gardenLine(g)}`);
      };
      process.on('exit', () => bg.releaseAwake());
      process.on('SIGTERM', () => process.exit(0));
      const stamp = () => new Date().toTimeString().slice(0, 5);
      const say = (name, text, level = 'info') => {
        st.feed(`${name}: ${text}`, { level });
        console.log(`${stamp()}  ${name}: ${text}`);
      };
      console.log(`${stamp()}  loop up (pid ${process.pid})`);
      for (;;) {
        const seen = bg.wakeAt(); // a poke during this tick (resume, a fix sent…) cuts the next nap short
        if (!dryRun && bg.keepAwake().started) console.log(`${stamp()}  keep-awake: caffeinate had exited, started again`);
        await tendGarden();
        await planHandedOver({ planFn: plan, say, dryRun });
        const r = await tick({ ...defaultEnv(), dryRun });
        if (r.line) console.log(`${stamp()}  ${r.line}`);
        const run = st.activeRun();
        if (run && !dryRun) {
          const all = st.repos();
          const watch = gfm.readWatch(run.id);
          for (const x of gfm.watchDue({ run, repos: all, watch })) {
            try {
              const v = await gfm.watchOnce(x, { runId: run.id, queue: st.readQueue(x.name), watchRec: watch[x.name] });
              say(x.name, `first-debug watch · ${v.verdict} → ${v.action}${v.note ? ` (${v.note})` : ''} · ${v.why}`);
            } catch (e) {
              gfm.noteWatch(run.id, x.name, { at: new Date().toISOString() });
              say(x.name, `first-debug watch failed: ${String(e.message).slice(0, 300)}`, 'warn');
            }
          }
          const added = await autoPlanDue({ run, repos: all, queues: Object.fromEntries(all.map((x) => [x.name, st.readQueue(x.name)])), inbox: st.readInbox().plans, auto: st.readAuto(run.id), planFn: plan, note: st.noteAuto, say });
          if (added) continue; // new units: tick again right away so they launch
        }
        if (r.phase === 'idle' || r.ended) {
          console.log(`${stamp()}  loop done: ${r.ended ? 'the run ended' : 'no run'}`);
          return;
        }
        if (!dryRun && newCodeReady(build)) {
          console.log(`${stamp()}  crew's code changed: handing over to a loop that runs it`);
          st.feed('loop restarted on the new code');
          bg.handOver();
          return;
        }
        if (!dryRun && (await app.refreshApp().catch(() => false))) console.log(`${stamp()}  the app ran an older crew: restarted it`);
        await bg.nap(TICK_MS, 3000, seen);
      }
    }
    case 'plan': {
      const { repos } = await import('../engine/state.mjs');
      const { plan, planAnswer } = await import('../engine/planner.mjs');
      const { autoContext } = await import('../engine/auto.mjs');
      const [name, ...args] = more;
      const auto = args.includes('--auto');
      const plans = args.filter((a) => a !== '--auto');
      const r = repos().find((x) => x.name === name);
      if (!r || (!plans.length && !auto)) throw new Error('usage: crew plan <repo> <plan.md…> | crew plan <repo> --auto');
      const res = await plan(r, plans.map((p) => resolve(p)), auto && !plans.length ? { auto: autoContext(r) } : {});
      return out(planAnswer(res));
    }
    case 'arrange': {
      const { repos } = await import('../engine/state.mjs');
      const { arrange } = await import('../engine/arrange.mjs');
      const [name, ...args] = more;
      const at = args.indexOf('--note');
      const note = at >= 0 ? args.slice(at + 1).join(' ') : '';
      const r = repos().find((x) => x.name === name);
      if (!r) throw new Error('usage: crew arrange <repo> [--note "…"]');
      return out(await arrange(r, { note }));
    }
    case 'tokens': {
      // one-off: fills `tokens` on units that ended in the last 14 days from their transcripts (idempotent)
      const { repos, readQueue, updateQueue } = await import('../engine/state.mjs');
      const { backfill } = await import('../engine/tokens.mjs');
      if (!more.includes('--backfill')) throw new Error('usage: crew tokens --backfill');
      const res = backfill(repos(), { readQueue, updateQueue });
      return out(res.map((x) => `${x.repo}: ${x.filled} unit${x.filled === 1 ? '' : 's'} filled`).join('\n') || 'no projects');
    }
    case 'runner': {
      if (!more[0] && process.stdout.isTTY) {
        // bare `crew runner` on a terminal: the tour (width, auto, testing per repo), then the runner view
        const { runApp } = await import('../ui/app.mjs');
        return runApp({ view: 'tour' });
      }
      const sub = more[0] || 'status';
      const inst = await import('../runner/install.mjs');
      if (sub === 'install' || sub === 'ensure') {
        const r = sub === 'install' ? inst.install() : inst.ensure();
        return out(r.ok ? `runner ${r.already ? 'already running' : 'running'} (${inst.LABEL}${r.pid ? `, pid ${r.pid}` : ''})` : `runner failed to start: ${r.out || 'launchd runs no process for it'}`);
      }
      if (sub === 'uninstall') return out(inst.uninstall().ok ? 'runner unloaded' : 'runner still loaded');
      if (sub === 'pause' || sub === 'resume') {
        const { setRunnerConfig, setTests, readRunner } = await import('../../plugin/lib/runner-status.mjs');
        const { feed, repos } = await import('../engine/state.mjs');
        if (more[1]) {
          const all = repos().map((r) => r.name);
          if (!all.includes(more[1])) throw new Error(`no repo ${more[1]}: crew repos`);
          (await import('../runner/renew.mjs')).renewRunner();
          setTests([more[1]], sub === 'resume', all);
          feed(`${more[1]}: tests ${sub === 'pause' ? 'off' : 'on'} (by you)`, { repo: more[1] });
          return out(`${more[1]}: tests ${sub === 'pause' ? 'off' : 'on'}`);
        }
        if (sub === 'resume') setRunnerConfig({ pausedRepos: [] });
        setRunnerConfig({ paused: sub === 'pause' });
        feed(`runner ${sub === 'pause' ? 'paused: no new gate starts (crew runner resume)' : 'resumed'}`);
        const cur = readRunner()?.current;
        return out(sub === 'pause' ? `runner paused: no new gate starts${cur ? ` · the test in ${cur.repo} stops within seconds` : ''} · crew runner resume` : 'runner resumed');
      }
      if (sub === 'once') {
        const { round } = await import('../runner/runner.mjs');
        return out((await round()) || 'nothing due');
      }
      if (sub === 'run') {
        const { loop } = await import('../runner/runner.mjs');
        return loop();
      }
      if (sub === 'log') {
        const f = join(crewHome(), 'runner', 'runner.log');
        return out(existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').slice(-40).join('\n') : 'no log yet');
      }
      const { readRunner } = await import('../../plugin/lib/runner-status.mjs');
      return out({ loaded: inst.loaded(), ...readRunner() });
    }
    case 'gc': {
      const { report, apply } = await import('../../plugin/lib/gc.mjs');
      const { repos } = await import('../engine/state.mjs');
      const all = more.includes('--all');
      const target = more.find((a) => !a.startsWith('--'));
      const list = all ? repos().map((r) => r.path) : [target ? repos().find((r) => r.name === target)?.path || resolve(target) : process.cwd()];
      const total = { removed: 0, freedGB: 0, errors: 0, repos: {} };
      for (const path of list) {
        const rep = report(path);
        if (more.includes('--apply') || more.includes('--build-only')) {
          const r = dryRun ? { removed: rep.entries.filter((e) => e.eligible), freedGB: rep.reclaimableGB, errors: [] } : apply(rep, { buildOnly: more.includes('--build-only') });
          total.removed += r.removed.length;
          total.freedGB += r.freedGB;
          total.errors += r.errors.length;
          total.repos[path] = { removed: r.removed.length, freedGB: r.freedGB, errors: r.errors };
        } else total.repos[path] = { eligible: rep.entries.filter((e) => e.eligible).map((e) => e.branch), reclaimableGB: rep.reclaimableGB, kept: rep.entries.filter((e) => !e.eligible).map((e) => `${e.branch || e.path}: ${e.reason}`) };
      }
      total.freedGB = Math.round(total.freedGB * 10) / 10;
      return out(more.includes('--json') ? JSON.stringify(total) : total);
    }
    case 'tidy': {
      // what can go without losing anything: settled units, finished sessions, merged worktrees
      const { tidy } = await import('../engine/tidy.mjs');
      const { repos } = await import('../engine/state.mjs');
      const x = tidy(repos().filter((r) => !more[0] || more[0].startsWith('--') || r.name === more[0]));
      if (more.includes('--json')) return out(JSON.stringify(x));
      return out(Object.entries(x).map(([name, t]) => `${name.padEnd(14)} ${t.units.length} unit(s) · ${t.sessions.length} session(s) · ${t.folders.length} worktree(s)`).join('\n') || 'no projects');
    }
    case 'doctor': {
      const { doctor } = await import('../doctor.mjs');
      const rows = doctor();
      if (more.includes('--json')) return out(JSON.stringify(rows));
      for (const r of rows) console.log(`${r.level === 'ok' ? '\x1b[32mok  \x1b[0m' : r.level === 'WARN' ? '\x1b[33mWARN\x1b[0m' : '\x1b[31mFAIL\x1b[0m'}  ${r.what}${r.detail ? ` — ${r.detail}` : ''}`);
      process.exitCode = rows.some((r) => r.level === 'FAIL') ? 1 : 0;
      return;
    }
    case 'lanes': {
      const { repos } = await import('../engine/state.mjs');
      const [where, ...largs] = more;
      const path = repos().find((r) => r.name === where)?.path || resolve(where || '.');
      const r = spawnSync(process.execPath, [LANES, ...largs], { cwd: path, stdio: 'inherit' });
      process.exitCode = r.status ?? 1;
      return;
    }
    case 'notify': {
      const { cli } = await import('../../plugin/lib/notify.mjs');
      process.exitCode = cli(more);
      return;
    }
    case 'skill': {
      // `crew skill install`: ~/.claude/skills/crew → this checkout's skill/crew, so /crew is in every session
      const { existsSync: ex, lstatSync, mkdirSync, readlinkSync, symlinkSync } = await import('node:fs');
      const { homedir } = await import('node:os');
      const target = join(import.meta.dirname, '..', '..', 'skill', 'crew');
      const link = join(homedir(), '.claude', 'skills', 'crew');
      let cur = null;
      try {
        cur = lstatSync(link).isSymbolicLink() ? readlinkSync(link) : 'not a link';
      } catch {
        // none yet
      }
      if (more[0] !== 'install') return out(cur ? `${link} → ${cur}` : 'not installed: crew skill install');
      if (cur === resolve(target)) return out(`already installed: ${link}`);
      if (cur) throw new Error(`${link} exists (${cur}); move it away first`);
      mkdirSync(join(homedir(), '.claude', 'skills'), { recursive: true });
      if (!ex(target)) throw new Error(`no skill at ${target}`);
      symlinkSync(resolve(target), link);
      return out(`installed: /crew → ${resolve(target)}`);
    }
    case 'statusline': {
      const { statusline } = await import('../statusline.mjs');
      return statusline();
    }
    default:
      throw new Error(`unknown command ${cmd}: crew [tutorial|app|screen|status|add|remove|repos|set|tick|loop|plan|arrange|triage|check-plans|replan|agents|away|fix|progress|space|runner|gc|doctor|claude|lanes|notify|statusline]`);
  }
}

main().catch((err) => {
  console.error(`crew: ${err.message}`);
  process.exit(2);
});
