// The work app: crew in the browser at http://crew.localhost:4791 (`crew`). One board for every
// project (queue, running units, tests, lands, what needs you), the plans, and the controls.
//
// It owns no state: it reads and writes the same ~/.crew files as everything else, and changes go
// through the `crew` commands (a child process each, so a ten-minute land never freezes the screen).
// Closing the page or stopping the server changes nothing about a run.
//
// Only this Mac can use it: it listens on 127.0.0.1, answers only to its own host names (a page that
// points its own domain at 127.0.0.1 gets nothing), and a change needs the x-crew header, which no
// other website can send.
//   ~/.crew/app.json   optional { port }       ~/.crew/app.log   what it printed
//   CREW_APP_PORT      overrides the port

import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { crewPath } from '../../plugin/lib/home.mjs';
import { readRunner, setRunnerConfig, setTests, testsPaused } from '../../plugin/lib/runner-status.mjs';
import { answerAsk, askLine } from '../engine/asks.mjs';
import { cleanEnv, poke } from '../engine/bg.mjs';
import { buildId, newCodeReady, webId } from '../engine/build.mjs';
import { caughtUp, lookedAt } from '../engine/away.mjs';
import { BATCH, hiddenPlans, hidePlans, planChecks } from '../engine/plancheck.mjs';
import { guessRepo, lineupUnits, titleFrom } from '../engine/handoff.mjs';
import { allJobs, liveJobs, openJob, readJob, running, writeJob } from '../engine/jobs.mjs';
import { matchRepo } from '../engine/match.mjs';
import { candidates, look, onboard } from '../engine/onboard.mjs';
import { findTour, getTour, patchTour, removeTour, saveTour, sendTour, toursNow } from '../engine/tours.mjs';
import { FeedbackError, feedbackConfig, feedbackStatus, hostOf, itemsNow, listItems, mapOrigin, pinnedOrigin, readConfig, readItem, saveItem, sendFeedback, setExtension, setStatus, token, tokenOk, updateConfig, validId } from '../engine/feedback.mjs';
import { addPlan, allPlans, nicePath, planFile, planFolders, planText, planUnits, savePlan } from '../engine/plans.mjs';
import { activeRun, askFixAfter, day, dropFixAfter, feed, file, readFeed, readInbox, readJson, readQueue, removeRepo, repos, requestTest, setRepo, update, updateInbox, updateQueue } from '../engine/state.mjs';
import { storyDismiss, storyFailed, storyView } from '../engine/story.mjs';
import { refused, REFUSED } from '../engine/claude.mjs';
import { renewRunner } from '../runner/renew.mjs';
import { snapshot } from './data.mjs';
import { appState, forgetLands, landedList, lastRecord, redDetail, unitDetail, unitLive } from './work.mjs';
import { readProbe } from '../engine/probe.mjs';

const ROOT = join(import.meta.dirname, '..', '..');
const CREW = join(ROOT, 'cli', 'bin', 'crew.mjs');
const WEB = join(import.meta.dirname, 'web');
/** Who may write the progress up instead of Haiku, when Haiku will not. */
const STORY_MODELS = { sonnet: 'Sonnet' };
// preact + htm in one file, as the htm package ships it: the page needs no build step
const HTM = join(createRequire(import.meta.url).resolve('htm'), '..', '..', 'preact', 'standalone.module.js');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.json': 'application/manifest+json' };

export const appPort = () => Number(process.env.CREW_APP_PORT) || Number(readJson(crewPath('app.json'), {})?.port) || 4791;
export const appUrl = (port = appPort()) => `http://crew.localhost:${port}`;

const cap1 = (s) => s.charAt(0).toUpperCase() + s.slice(1);
class Bad extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}
const whole = (v, what, max = 50) => {
  if (v === null) return null;
  if (!Number.isInteger(v) || v < 0 || v > max) throw new Bad(`${what}: a whole number from 0 to ${max}`);
  return v;
};
const theRepo = (name) => repos().find((r) => r.name === name) || (() => { throw new Bad(`no project ${name}`, 404); })();
const theUnit = (name, id) => readQueue(name).units.find((u) => u.id === id) || (() => { throw new Bad(`${name} has no unit ${id}`, 404); })();
const hhmm = (v, what) => {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(v || '')) throw new Bad(`${what}: a time like 18:30`);
  return v;
};

/** Runs `crew <args>`; resolves with what it printed, rejects with its error line. `job`: the record it reports to (jobs.mjs). */
function crew(args, { timeout = 10 * 60_000, job = null } = {}) {
  return new Promise((done, fail) => {
    execFile(process.execPath, [CREW, ...args], { cwd: homedir(), env: { ...cleanEnv(), ...(job ? { CREW_JOB: job } : {}) }, timeout, maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
      if (!err) return done(stdout.trim());
      fail(new Bad((stderr || stdout || err.message).trim().split('\n').at(-1).replace(/^crew: /, '') || 'crew failed', 422));
    });
  });
}

/** The app's request handler. `run`: how a crew command is run (tests pass a fake). */
export function createApp({ run = crew, port = appPort(), renew = renewRunner } = {}) {
  /**
   * Long work (Claude's, minutes) goes on after the answer, as a record in ~/.crew/jobs: the board shows
   * it whoever started it, and this server can be replaced meanwhile (adopt). `follow` is what happens
   * with its result; a failure is a feed line and, for a cut, a note on the plan.
   */
  const follow = (j, res) => {
    if (['triage', 'check', 'replan', 'story', 'probe'].includes(j.kind)) return; // what they found is in their own files
    if (j.kind === 'arrange') {
      feed(`${j.repo}: queue arranged: ${res.moved} moved, ${res.linked.length} with new waits${res.dropped.length ? `, ${res.dropped.length} wait(s) left out (circular)` : ''}${res.summary ? `. ${res.summary}` : ''}`, { repo: j.repo });
      return poke();
    }
    const n = res.added.length;
    feed(`${j.repo}: “${j.title}” → ${n ? `+${n} unit(s): ${res.added.map((x) => x.split(' ')[0]).join(', ')}` : 'no new units'}${res.skipped?.length ? ` · skipped: ${res.skipped.map((x) => x.why).join('; ').slice(0, 200)}` : ''}${res.uncovered?.length ? ` · ${res.uncovered.length} section(s) in no unit` : ''}`, { repo: j.repo, level: res.uncovered?.length ? 'warn' : 'info' });
    poke();
    if (j.arrange && n && !arranging(j.repo)) arrangeQueue(j.repo);
  };
  const failed = (j, why) => {
    feed(`${j.repo ? `${j.repo}: ` : ''}${j.what} failed: ${why.slice(0, 300)}`, { level: 'error', repo: j.repo });
    if (j.kind === 'story') storyFailed(why, { refused: refused(why) || why.includes(REFUSED), model: j.model || null });
    if (j.kind === 'cut') updateInbox((ib) => ({ ...ib, plans: { ...ib.plans, ...Object.fromEntries(j.paths.map((p) => [p, { ...(ib.plans[p] || {}), repo: j.repo, status: 'new', error: why.slice(0, 300) }])) } }));
  };
  const job = async (info, args, timeout) => {
    const j = openJob({ ...info, by: 'app' });
    let res = null;
    let why = null;
    try {
      res = JSON.parse(await run(args, { timeout, job: j.id }));
    } catch (e) {
      why = String(e.message);
    }
    writeJob(j.id, { endedAt: readJob(j.id)?.endedAt || new Date().toISOString(), ok: !why, followed: true, ...(why ? { error: why.slice(0, 400) } : { result: res }) });
    if (why) failed(j, why);
    else follow(j, res);
  };
  /** Work an earlier server started: its result is waited for and followed up here. */
  const adopt = async (j) => {
    for (let now = j; ; now = readJob(j.id)) {
      if (!now || now.followed) return;
      if (now.endedAt || !running(now)) {
        const why = now.ok ? null : now.error || 'it was interrupted (the process is gone): start it again';
        writeJob(j.id, { followed: true, endedAt: now.endedAt || new Date().toISOString(), ok: !why, ...(why ? { error: why } : {}) });
        return why ? failed(now, why) : follow(now, now.result);
      }
      await new Promise((r) => setTimeout(r, 1000).unref());
    }
  };
  const guesses = new Map(); // plan version → the project it seems to belong to
  // plans being cut: jobs (from here, a terminal or the loop), and what a run just handed to the loop
  const cutting = () => new Set([...liveJobs().flatMap((j) => j.paths || []), ...Object.values(activeRun()?.toPlan || {}).flat()]);
  const plans = () => allPlans(repos(), { cutting: cutting() });
  const thePlan = (id) => plans().find((p) => p.id === id) || (() => { throw new Bad('that plan is gone', 404); })();

  /** Each plan with Claude's check (if the plan is still the one it read) and whether you removed it from the list. */
  const withChecks = (list) => {
    const checks = planChecks();
    const hidden = hiddenPlans();
    return list.map((p) => {
      const c = checks[p.path];
      return { ...p, ...(c && (p.where === 'repo' || Math.abs(c.mtime - p.mtime) < 1000) ? { check: c } : {}), ...(hidden[p.path] ? { hidden: true } : {}) };
    });
  };

  let state = { at: 0, body: null, tag: '' };
  const freshState = () => {
    if (Date.now() - state.at > 900) {
      // feedbackNew: the Feedback tab's badge, so it moves with the normal poll
      const body = JSON.stringify({ ...appState({ ui: webId(), away: lookedAt() }), feedbackNew: listItems().filter((it) => it.status === 'new').length });
      state = { at: Date.now(), body, tag: createHash('sha1').update(body).digest('hex').slice(0, 16) };
    }
    return state;
  };

  const arranging = (repo) => liveJobs().some((j) => j.kind === 'arrange' && j.repo === repo);
  /** Puts the repo's queued units into launch order (a Claude pass, a few minutes). */
  const arrangeQueue = (repo, note = '') => {
    theRepo(repo);
    if (arranging(repo)) throw new Bad(`${repo}'s queue is being arranged already`);
    job({ what: 'arranging the queue', kind: 'arrange', repo }, ['arrange', repo, ...(note.trim() ? ['--note', note.trim()] : [])], 20 * 60_000);
  };

  const cutPlans = (repo, list, { arrange = false } = {}) => {
    const r = theRepo(repo);
    const busy = cutting();
    for (const p of list) {
      if (p.repo && p.where === 'repo' && p.repo !== repo) throw new Bad(`${p.title} belongs to ${p.repo}`);
      if (busy.has(p.path)) throw new Bad(`${p.title} is being cut into units already`);
    }
    for (const p of list) {
      const path = planFile(p, repos());
      job({ what: `cutting “${p.title}” into units`, title: p.title, kind: 'cut', repo, paths: [path], arrange }, ['plan', r.name, path], 45 * 60_000);
    }
  };
  /** Saves a new plan, recorded for `repo`; queue: cut into units (then arranged, if asked).
   *  The one way the app makes a plan: POST /api/plans and the Feedback page's Send to crew. */
  const savePlanQueued = ({ title, text, repo, queue = false, arrange = false }) => {
    if (queue || repo) theRepo(repo);
    const p = thePlan(`file:${addPlan(title, text, repo || null)}`);
    if (queue) cutPlans(repo, [p], { arrange: Boolean(arrange) });
    return p;
  };
  const fbSaid = (fn) => {
    try {
      return fn();
    } catch (e) {
      throw e instanceof FeedbackError ? new Bad(e.message, e.status) : e;
    }
  };
  for (const j of allJobs()) if (j.by === 'app' && !j.followed) adopt(j);

  /** "Safe to clear": found in a child (claude, git and every queue), kept for 3 minutes. */
  let clear = { at: 0, data: null, wait: null };
  const tidyNow = () => {
    if (clear.data && Date.now() - clear.at < 3 * 60_000) return clear.data;
    clear.wait ??= run(['tidy', '--json'], { timeout: 180_000 })
      .then((t) => ((clear = { at: Date.now(), data: JSON.parse(t), wait: null }), clear.data))
      .catch((e) => {
        clear.wait = null;
        throw e;
      });
    return clear.data || clear.wait; // an old answer now beats a new one in ten seconds
  };
  const dismissStuck = (repo, ids) => {
    const gone = new Set(ids);
    updateQueue(repo, (q) => ({ ...q, units: q.units.map((x) => (gone.has(x.id) ? { ...x, state: 'dropped', result: `dismissed (was ${x.state}${x.result ? `: ${x.result}` : ''})` } : x)) }));
    feed(`${repo}: ${ids.length} stuck unit(s) dismissed (by you)`, { repo });
    poke();
  };
  const said = (fn) => {
    try {
      return fn();
    } catch (e) {
      throw new Bad(e.message, 422);
    }
  };

  const GET = {
    '/api/landed': (q) => landedList(theRepo(q.get('repo'))),
    '/api/feed': () => ({ feed: readFeed(400) }),
    '/api/story': () => storyView(),
    '/api/space': async () => ({ repos: JSON.parse(await run(['space', '--json'], { timeout: 5 * 60_000 })) }),
    '/api/tidy': async () => ({ repos: await tidyNow() }),
    '/api/folders': () => ({ folders: candidates() }),
    '/api/folder': (q) => said(() => look(q.get('path'))),
    '/api/ping': () => ({ app: 'crew', pid: process.pid, build: buildId() }),
    // the Feedback page: every item (newest first, the screenshot only as a flag), the mapping, and what the Connect box shows
    '/api/feedback-items': () => {
      const c = readConfig();
      return {
        items: itemsNow().map(({ screenshotPath, ...it }) => ({ ...it, shot: Boolean(screenshotPath), host: hostOf(it.page?.origin || it.page?.url) })),
        config: { trackerSnippet: c.trackerSnippet, origins: c.origins, extensions: c.extensionOrigins.map((o) => o.replace('chrome-extension://', '')) },
        token: token(),
        port,
        tours: toursNow(),
      };
    },
    '/api/plans': () => ({ folders: planFolders().map(nicePath), plans: withChecks(plans()).map((p) => ({ ...p, shown: p.where === 'repo' ? p.rel : nicePath(p.path) })) }),
    '/api/plan': (q) => {
      const [p] = withChecks([thePlan(q.get('id'))]);
      const text = planText(p, repos());
      return { ...p, shown: p.where === 'repo' ? p.rel : nicePath(p.path), text, parts: planUnits(p, text, repos()), cut: readInbox().plans[p.path]?.cut || null };
    },
    // on its own: it may search weeks of session transcripts
    '/api/plan-project': async (q) => {
      const p = thePlan(q.get('id'));
      if (p.repo) return { repo: p.repo };
      const key = `${p.path} ${p.mtime}`;
      if (!guesses.has(key)) guesses.set(key, (await matchRepo({ path: p.path, mtime: p.mtime }, repos()).catch(() => null))?.repo || null);
      return { repo: guesses.get(key) };
    },
    '/api/unit': (q) => {
      const r = theRepo(q.get('repo'));
      const u = theUnit(r.name, q.get('id'));
      const d = unitDetail(r, u);
      const p = u.plan && u.plan !== 'auto' ? plans().find((x) => (x.total && planUnits(x, '', [r]).some((y) => y.id === u.id))) : null;
      return { ...d, planId: p?.id || null, planTitle: p?.title || null };
    },
    '/api/unit-live': (q) => {
      const r = theRepo(q.get('repo'));
      return unitLive(r, theUnit(r.name, q.get('id')));
    },
    // in a child: hundreds of git calls for a long list
    '/api/triage': async (q) => JSON.parse(await run(['triage', theRepo(q.get('repo')).name, '--json'], { timeout: 120_000 })),
    '/api/agents': async () => JSON.parse(await run(['agents', '--json'], { timeout: 120_000 })),
    '/api/project': (q) => {
      const r = snapshot().repos.find((x) => x.name === q.get('repo'));
      if (!r) throw new Bad('no such project', 404);
      return { record: lastRecord(r) };
    },
    // a lane's red in full, for the fix panel: each failing test, new or known, with the lines that name it
    '/api/red': (q) => {
      const r = snapshot().repos.find((x) => x.name === q.get('repo'));
      if (!r) throw new Bad('no such project', 404);
      const lane = q.get('lane') || r.stabilize?.lane || r.lane;
      if (!/^[\w][\w./-]*$/.test(lane)) throw new Bad('which lane?');
      return { ...redDetail(r, lane), probe: readProbe(r.name) };
    },
    '/api/preview': async () => JSON.parse(await run(['preview', '--json'], { timeout: 120_000 })),
    '/api/summary': async () => ({ text: await run(['summary'], { timeout: 60_000 }) }),
  };

  const switchTests = (names, on) => {
    const all = repos();
    renew(); // before the config changes: an older runner would read it wrong
    setTests(names, on, all.map((r) => r.name));
    if (on) for (const r of all) if (r.gateOff && names.includes(r.name)) setRepo(r.name, { gateOff: null });
    const one = names.length === 1 && all.length > 1;
    feed(`${one ? `${names[0]}: ` : ''}tests ${on ? 'on' : 'off'}${one ? '' : ' in every project'} (by you)`, one ? { repo: names[0] } : {});
    poke();
  };

  const POST = {
    // a unit: the crew command, plus what only a board needs (order, wording, dismissing)
    '/api/unit': async ({ repo, id, action, before, patch }) => {
      theRepo(repo);
      const u = theUnit(repo, id);
      if (['drop', 'requeue', 'stop', 'land'].includes(action)) {
        const text = await run(['unit', repo, id, action]);
        forgetLands();
        return { text };
      }
      const editUnits = (fn) => {
        updateQueue(repo, (q) => ({ ...q, units: fn(q.units) }));
        poke();
      };
      if (action === 'dismiss') {
        if (!['blocked', 'stalled', 'failed', 'skipped'].includes(u.state)) throw new Bad(`${id} is ${u.state}`);
        editUnits((us) => us.map((x) => (x.id === id ? { ...x, state: 'dropped', result: `dismissed (was ${x.state}${x.result ? `: ${x.result}` : ''})` } : x)));
        feed(`${repo}/${id}: dismissed (by you)`, { repo });
        return { text: `${id} dismissed` };
      }
      if (u.state !== 'queued') throw new Bad(`${id} is ${u.state}: only a queued unit can be changed`);
      if (action === 'move') {
        // before: the queued unit it goes in front of; null: to the end
        editUnits((us) => {
          const rest = us.filter((x) => x.id !== id);
          const at = before ? rest.findIndex((x) => x.id === before) : rest.length;
          if (at < 0) throw new Bad(`no unit ${before}`, 404);
          return [...rest.slice(0, at), us.find((x) => x.id === id), ...rest.slice(at)];
        });
        return { text: `${id} moved` };
      }
      if (action === 'edit') {
        const next = {};
        for (const k of ['scope', 'done', 'brief']) if (typeof patch?.[k] === 'string') next[k] = patch[k].trim();
        if (next.scope === '') throw new Bad('a unit needs a line that says what it does');
        if (patch?.after != null) {
          if (!Array.isArray(patch.after) || patch.after.some((d) => typeof d !== 'string')) throw new Bad('starts after: a list of unit ids');
          const ids = new Set(readQueue(repo).units.map((x) => x.id));
          next.after = [...new Set(patch.after.map((d) => d.trim()).filter(Boolean))];
          for (const d of next.after) {
            const dep = d.replace(/^~/, '');
            if (dep === id) throw new Bad(`${id} cannot wait for itself`);
            if (!ids.has(dep) && !(u.after || []).includes(d)) throw new Bad(`${repo} has no unit ${dep}`);
          }
        }
        if (patch?.budgetMin != null) {
          if (!Number.isInteger(patch.budgetMin) || patch.budgetMin < 15 || patch.budgetMin > 240) throw new Bad('time budget: 15 to 240 minutes');
          next.budgetMin = patch.budgetMin;
        }
        if (patch && 'runner' in patch) {
          // 'antigravity': Gemini only, Claude never reads or launches it again; null or 'claude' clears that
          if (![null, 'claude', 'antigravity'].includes(patch.runner)) throw new Bad("runner: 'antigravity', or null to clear");
          next.runner = patch.runner === 'antigravity' ? 'antigravity' : undefined;
        }
        if (patch && 'backlog' in patch) {
          if (typeof patch.backlog !== 'boolean') throw new Bad('backlog: true or false');
          next.backlog = patch.backlog || undefined;
        }
        editUnits((us) => us.map((x) => (x.id === id ? { ...x, ...next } : x)));
        feed(`${repo}/${id}: edited (by you)`, { repo });
        return { text: `${id} saved` };
      }
      throw new Bad(`unknown action ${action}`);
    },
    // the backlog, several units at once: park (into the backlog) · queue (back to the end) · run (queue, at the front)
    '/api/backlog': ({ repo, ids, action }) => {
      theRepo(repo);
      if (!Array.isArray(ids) || !ids.length || ids.length > 500 || ids.some((x) => typeof x !== 'string')) throw new Bad('which units?');
      if (!['park', 'queue', 'run'].includes(action)) throw new Bad(`unknown action ${action}`);
      const want = new Set(ids);
      updateQueue(repo, (q) => {
        for (const id of ids) {
          const u = q.units.find((x) => x.id === id);
          if (!u) throw new Bad(`${repo} has no unit ${id}`, 404);
          if (u.state !== 'queued') throw new Bad(`${id} is ${u.state}: only a queued unit moves to or from the backlog`);
        }
        const units = q.units.map((u) => (want.has(u.id) ? { ...u, backlog: action === 'park' ? true : undefined } : u));
        if (action === 'park') return { ...q, units };
        // out of the backlog: to the end of the queue (queue) or in front of every queued unit (run)
        const moved = units.filter((u) => want.has(u.id));
        const rest = units.filter((u) => !want.has(u.id));
        const at = action === 'run' ? rest.findIndex((u) => u.state === 'queued') : -1;
        return { ...q, units: at < 0 ? [...rest, ...moved] : [...rest.slice(0, at), ...moved, ...rest.slice(at)] };
      });
      poke();
      const n = `${ids.length} unit${ids.length === 1 ? '' : 's'}`;
      feed(`${repo}: ${n} ${action === 'park' ? 'parked in the backlog' : action === 'run' ? 'out of the backlog, first in line' : 'out of the backlog, queued'} (by you)`, { repo });
      return { text: action === 'park' ? `${n} in the backlog` : action === 'run' ? `${n} first in line` : `${n} queued` };
    },
    // Claude checks a project's stuck units against the code
    '/api/triage': ({ repo }) => {
      theRepo(repo);
      if (liveJobs().some((j) => j.kind === 'triage' && j.repo === repo)) throw new Bad(`${repo} is being checked already`);
      job({ kind: 'triage', what: 'checking what did not land', repo }, ['triage', repo, '--ask', '--json'], 30 * 60_000);
      return { text: `Claude looks at what did not land in ${repo}. This takes a few minutes.` };
    },
    // waves: close the open one (it is tested and released on its own), plan the next from picked units, move units between waves
    '/api/wave': async ({ repo, action, ids = [], n = null, title = '' }) => {
      theRepo(repo);
      if (!['close', 'plan', 'assign'].includes(action)) throw new Bad(`unknown action ${action}`);
      if (!Array.isArray(ids) || ids.length > 500 || ids.some((x) => typeof x !== 'string' || !/^[\w.-]+$/.test(x))) throw new Bad('which units?');
      if (typeof title !== 'string' || title.length > 120) throw new Bad('title: up to 120 characters');
      if (action === 'assign' && n !== null && !Number.isInteger(n)) throw new Bad('which wave?');
      const args = ['wave', repo, action, ...(action === 'assign' ? [n === null ? 'none' : String(n)] : []), ...ids, ...(title.trim() ? ['--title', title.trim()] : []), '--json'];
      const x = JSON.parse(await run(args, { timeout: 4 * 60_000 }));
      forgetLands();
      poke();
      return x;
    },
    // Claude judges a lane's failing tests (real, flaky, stale, env) before a fix unit is sent
    '/api/probe': ({ repo, lane = null }) => {
      theRepo(repo);
      if (lane !== null && !/^[\w][\w./-]*$/.test(lane)) throw new Bad('which lane?');
      if (liveJobs().some((j) => j.kind === 'probe' && j.repo === repo)) throw new Bad(`${repo}'s tests are being checked already`);
      job({ kind: 'probe', what: 'checking whether the failing tests matter', repo }, ['probe', repo, ...(lane ? ['--lane', lane] : []), '--json'], 20 * 60_000);
      return { text: `Claude looks at ${repo}'s failing tests. This takes a few minutes.` };
    },
    // the clicked suggestions: dismiss · again (a new try that knows how the last one ended)
    '/api/triage-apply': async ({ repo, ids, action }) => {
      theRepo(repo);
      if (!Array.isArray(ids) || !ids.length || ids.length > 200) throw new Bad('which units?');
      const us = new Map(readQueue(repo).units.map((u) => [u.id, u]));
      for (const id of ids) if (!['blocked', 'stalled', 'failed'].includes(us.get(id)?.state)) throw new Bad(`${id} is not stuck any more: open the list again`);
      if (action === 'dismiss') {
        dismissStuck(repo, ids);
        clear.at = 0;
        return { text: `${ids.length} dismissed` };
      }
      if (action !== 'again') throw new Bad(`unknown action ${action}`);
      for (const id of ids) await run(['triage', repo, 'again', id], { timeout: 120_000 });
      return { text: `${ids.length} queued again` };
    },
    // "Safe to clear": what was on the list you saw, each kind checked again before it goes
    '/api/tidy': async ({ repo, units = [], sessions = [], folders = false }) => {
      theRepo(repo);
      for (const l of [units, sessions]) if (!Array.isArray(l) || l.length > 500 || l.some((x) => typeof x !== 'string')) throw new Bad('what should go?');
      const did = [];
      if (units.length) {
        const now = JSON.parse(await run(['tidy', repo, '--json'], { timeout: 180_000 }))[repo];
        const ok = now.units.map((x) => x.id).filter((id) => units.includes(id));
        if (ok.length) dismissStuck(repo, ok);
        did.push(`${ok.length} unit${ok.length === 1 ? '' : 's'}`);
      }
      if (sessions.length) {
        if (sessions.some((i) => !/^[\w-]{4,64}$/.test(i))) throw new Bad('which sessions?');
        const r = JSON.parse(await run(['agents', 'close', ...sessions], { timeout: 300_000 }));
        did.push(`${r.closed.length} agent${r.closed.length === 1 ? '' : 's'}`);
      }
      let errors = 0;
      if (folders) {
        const r = JSON.parse(await run(['gc', repo, '--apply', '--json'], { timeout: 600_000 }));
        errors = r.errors;
        did.push(`${r.removed} folder${r.removed === 1 ? '' : 's'}${r.freedGB ? ` (${r.freedGB} GB)` : ''}`);
        feed(`${repo}: ${r.removed} merged worktree(s) removed (by you)`, { repo });
      }
      clear = { at: 0, data: null, wait: null };
      return { text: `${repo} cleared: ${did.join(', ') || 'nothing'}${errors ? `. ${errors} folder${errors === 1 ? '' : 's'} could not be removed` : ''}` };
    },
    '/api/project-add': ({ path }) => {
      const x = said(() => onboard(path));
      feed(`${x.name}: added to crew (by you)`, { repo: x.name });
      forgetLands();
      poke();
      return { name: x.name, did: x.did, text: cap1(x.did.join(', ')) };
    },
    '/api/project-remove': ({ repo }) => {
      theRepo(repo);
      if (readQueue(repo).units.some((u) => u.state === 'running')) throw new Bad(`${repo} has a unit running: stop it first`);
      removeRepo(repo);
      feed(`${repo}: taken off crew (by you)`);
      poke();
      return { text: `${repo} is off the board. Its folder, queue and lanes stay as they are.` };
    },
    '/api/agents-close': async ({ ids }) => {
      if (!Array.isArray(ids) || !ids.length || ids.some((i) => !/^[\w-]{4,64}$/.test(i))) throw new Bad('which sessions?');
      const r = JSON.parse(await run(['agents', 'close', ...ids], { timeout: 300_000 }));
      return { ...r, text: `${r.closed.length} closed${r.left.length ? `, ${r.left.length} left open (at work, or could not be closed)` : ''}` };
    },
    '/api/away': async ({ since }) => {
      const t = Date.parse(since);
      if (!Number.isFinite(t) || t > Date.now()) throw new Bad('since when?');
      const x = JSON.parse(await run(['away', '--since', new Date(t).toISOString(), '--json'], { timeout: 240_000 }));
      caughtUp();
      return x;
    },
    // your answer to a unit's permission prompt, for this one call
    '/api/permission': ({ id, allow, hash }) => {
      if (typeof allow !== 'boolean') throw new Bad('allow: true or false');
      const a = answerAsk(id, allow, hash);
      feed(`${a.repo ? `${a.repo}/${a.unit}` : 'a session'}: ${allow ? 'allowed once' : 'denied'} (by you): ${askLine(a)}`, { repo: a.repo });
      return { text: allow ? 'Allowed, this once' : 'Denied. It is told to find another way.' };
    },
    '/api/permission-test': async () => {
      const r = JSON.parse(await run(['ask-test'], { timeout: 300_000 }));
      if (!r.asked) throw new Bad('the test session never asked: permission questions do not reach crew on this Mac', 422);
      return { ...r, text: r.late ? 'The question came, but nobody answered it.' : r.allowed ? 'It works: you allowed it, and the command ran.' : 'It works: you denied it, and the command did not run.' };
    },
    '/api/login': async ({ on }) => ({ text: cap1(await run(['app', 'login', on ? 'on' : 'off'])) }),
    '/api/away-dismiss': () => (caughtUp(), {}),
    '/api/plan-check': ({ ids }) => {
      if (!Array.isArray(ids) || !ids.length || ids.length > BATCH) throw new Bad(`one to ${BATCH} plans at a time`);
      const list = ids.map(thePlan);
      if (liveJobs().some((j) => j.kind === 'check')) throw new Bad('plans are being checked already');
      const one = new Set(list.map((p) => p.repo));
      const repo = one.size === 1 ? [...one][0] : null;
      job({ kind: 'check', what: list.length === 1 ? `checking “${list[0].title}” against the code` : `checking ${list.length} plans against the code`, repo }, ['check-plans', ...list.map((p) => `${p.repo ? `${p.repo}=` : ''}${planFile(p, repos())}`)], 60 * 60_000);
      return { text: `Claude checks ${list.length === 1 ? 'it' : `${list.length} plans`} against the code. This takes a few minutes.` };
    },
    '/api/plan-hide': ({ ids, hide = true }) => {
      if (!Array.isArray(ids) || !ids.length) throw new Bad('which plans?');
      hidePlans(ids.map((id) => thePlan(id).path), Boolean(hide));
      return { text: hide ? `${ids.length === 1 ? 'Removed' : `${ids.length} removed`} from the list. The files stay where they are.` : 'Back on the list' };
    },
    '/api/replan': ({ id, repo }) => {
      const p = thePlan(id);
      theRepo(repo);
      if (liveJobs().some((j) => j.kind === 'replan' && j.from === p.path)) throw new Bad('a new plan is being written already');
      job({ kind: 'replan', what: `writing a new plan from “${p.title}”`, repo, from: p.path }, ['replan', repo, planFile(p, repos())], 40 * 60_000);
      return { text: 'Claude writes a new plan of what is left. It shows up here in a few minutes; nothing is queued.' };
    },
    '/api/project': ({ repo, patch = {} }) => {
      theRepo(repo);
      const next = {};
      const said = [];
      if ('width' in patch) said.push(`width ${(next.width = whole(patch.width, 'width')) ?? 'default'}`);
      if ('testWidth' in patch) said.push(`width while others are tested ${(next.testWidth = whole(patch.testWidth, 'width while others are tested')) ?? 'same as width'}`);
      if ('auto' in patch) said.push(`auto ${(next.autoUnits = patch.auto === null ? null : Boolean(patch.auto)) ? 'on' : 'off'}`);
      if ('waves' in patch) said.push((next.waves = patch.waves === null ? null : Boolean(patch.waves)) ? 'lands in waves' : 'lands in one lane');
      if ('tested' in patch) said.push((next.gateOff = patch.tested ? null : true) ? 'no longer tested' : 'tested again');
      if (!said.length) throw new Bad('nothing to change');
      setRepo(repo, next);
      feed(`${repo}: ${said.join(' · ')}`, { repo });
      poke();
      return { text: `${repo}: ${said.join(', ')}` };
    },
    // on: its tests are off, and this click turns them on first
    '/api/test': ({ repo, on }) => {
      theRepo(repo);
      if (on) switchTests([repo], true);
      requestTest(repo);
      return { text: `${repo} is tested next` };
    },
    // one unit repairs a lane now, and the project's tests wait for it (fixfirst.mjs). test: its tests are off, turn them on
    // after: a test run of this repo is going on: send it once that run is over, on the fresh failures. cancel: forget that
    '/api/fix': async ({ repo, lane = null, note = '', test = false, only = null, mode = 'fix', after = false, cancel = false }) => {
      theRepo(repo);
      if (cancel) {
        dropFixAfter(repo);
        feed(`${repo}: the fix asked for after the test run is cancelled (by you)`, { repo });
        return { text: 'No fix is sent after the run' };
      }
      if (typeof note !== 'string' || note.length > 2000) throw new Bad('note: up to 2000 characters');
      if (lane !== null && !/^[\w][\w./-]*$/.test(lane)) throw new Bad('which lane?');
      if (only !== null && (!Array.isArray(only) || only.length > 200 || only.some((t) => typeof t !== 'string' || t.length > 500))) throw new Bad('only: a list of test names');
      if (!['fix', 'quarantine'].includes(mode)) throw new Bad('mode: fix or quarantine');
      const cur = readRunner();
      if (after && cur?.alive && cur.current?.repo === repo) {
        askFixAfter(repo, { lane, note: note.trim(), only: only?.length ? only : null, mode, sha: cur.current.sha || null });
        if (test) switchTests([repo], true);
        feed(`${repo}: a fix unit goes out once the test run going on now is over (by you)`, { repo });
        return { text: `The fix goes out once this test run of ${repo} is over, on what it finds red` };
      }
      const x = JSON.parse(await run(['fix', repo, ...(lane ? ['--lane', lane] : []), ...(note.trim() ? ['--note', note.trim()] : []), ...(only?.length ? ['--only', JSON.stringify(only)] : []), ...(mode !== 'fix' ? ['--mode', mode] : []), '--json'], { timeout: 4 * 60_000 }));
      if (test) switchTests([repo], true);
      return { ...x, text: `A fix unit is on its way in ${repo}. ${test || !testsPaused(repo) ? 'Its tests run once it has landed' : 'Its tests stay off'}` };
    },
    // finished worktrees, or build caches in the idle ones that stay (space.mjs finds them again before it deletes)
    '/api/space': async ({ what, repo = null }) => {
      if (!['folders', 'caches'].includes(what)) throw new Bad('what: folders or caches');
      if (repo) theRepo(repo);
      const x = JSON.parse(await run(['space', 'free', what, ...(repo ? [repo] : []), '--json'], { timeout: 15 * 60_000 }));
      clear.at = 0;
      feed(`${repo ? `${repo}: ` : ''}gc freed ~${x.freedGB} GB: ${x.removed} ${what === 'folders' ? 'finished worktree(s)' : 'build cache(s)'} (by you)`, { repo });
      return { ...x, text: `About ${x.freedGB} GB freed${x.errors.length ? `, ${x.errors.length} could not be removed` : ''}` };
    },
    '/api/story': ({ model = null } = {}) => {
      if (liveJobs().some((j) => j.kind === 'story')) throw new Bad('the progress is being written already');
      if (model && !STORY_MODELS[model]) throw new Bad(`model: ${Object.keys(STORY_MODELS).join(' or ')}`);
      storyDismiss();
      job({ kind: 'story', what: 'writing up the progress', repo: null, ...(model ? { model } : {}) }, ['progress', '--update', '--json', ...(model ? ['--model', model] : [])], 20 * 60_000);
      return { text: `${model ? STORY_MODELS[model] : 'Haiku'} writes up what is new. About a minute.` };
    },
    '/api/story-dismiss': () => {
      storyDismiss();
      return { text: 'Dismissed' };
    },
    '/api/release': async ({ repo }) => {
      theRepo(repo);
      const text = await run(['lanes', repo, 'release', '--upto-green'], { timeout: 45 * 60_000 }).catch((e) => e.message);
      const m = text.match(/"result":\s*"([^"]+)"/)?.[1] || text;
      const why = text.match(/"why":\s*"([^"]+)"/)?.[1];
      forgetLands();
      feed(`${repo}: ${m === 'released' ? 'released to main' : `not released: ${why || m}`} (by you)`, { repo, level: m === 'released' ? 'info' : 'warn' });
      if (m !== 'released') throw new Bad(m === 'nothing' ? 'nothing tested and unreleased to release' : `not released: ${why || m}`, 422);
      return { text: `${repo} released to main` };
    },
    // force mode for one project (control.mjs `force`): on turns its tests on too
    '/api/force': async ({ repo, on }) => {
      theRepo(repo);
      return { text: await run(['force', repo, on ? 'on' : 'off']) };
    },
    '/api/stabilize': async ({ repo, on }) => {
      theRepo(repo);
      return { text: await run(['stabilize', repo, on ? 'on' : 'off']) };
    },
    // automatic tests, on or off: for one project, or for all of them
    '/api/runner': ({ paused, repo }) => {
      if (repo) theRepo(repo);
      switchTests(repo ? [repo] : repos().map((r) => r.name), !paused);
      const cur = snapshot().runner?.current;
      return { text: `Tests ${paused ? 'off' : 'on'} ${repo ? `for ${repo}` : 'everywhere'}${paused && cur && (!repo || cur.repo === repo) ? `. The test running in ${cur.repo} stops within seconds` : ''}` };
    },
    '/api/settings': (b) => {
      const s = {};
      if ('heavyHold' in b) {
        if (!['all', 'repo', 'off'].includes(b.heavyHold)) throw new Bad('heavyHold: all, repo or off');
        s.heavyHold = b.heavyHold;
      }
      if ('maxLoad' in b) {
        if (!(b.maxLoad >= 0.5 && b.maxLoad <= 20)) throw new Bad('load limit: 0.5 to 20 per core');
        s.maxLoad = b.maxLoad;
      }
      if ('saver' in b) {
        if (!['off', 'smart', 'strict'].includes(b.saver)) throw new Bad('saver: off, smart or strict');
        s.saver = b.saver;
      }
      if ('askHere' in b) s.askHere = Boolean(b.askHere);
      if ('noBudget' in b) s.noBudget = Boolean(b.noBudget);
      if ('planDirs' in b) {
        if (!Array.isArray(b.planDirs) || b.planDirs.some((d) => typeof d !== 'string')) throw new Bad('planDirs: a list of folders');
        for (const d of b.planDirs) {
          const abs = resolve(d.replace(/^~(?=\/|$)/, homedir()));
          let ok = false;
          try {
            ok = statSync(abs).isDirectory();
          } catch {
            // not there
          }
          if (!ok) throw new Bad(`no folder ${d}`);
          if (abs === homedir() || abs === '/') throw new Bad('pick a folder that only holds plans');
        }
        s.planDirs = [...new Set(b.planDirs)];
      }
      if (Object.keys(s).length) update(file.settings(), {}, (x) => ({ ...x, ...s }));
      if ('cap' in b) {
        if (!(b.cap >= 0.1 && b.cap <= 1)) throw new Bad('cores for tests: 10% to 100%');
        setRunnerConfig({ cap: b.cap });
      }
      poke();
      return { text: 'Saved' };
    },
    // a real question to Claude, so the app can say whether crew reaches it
    '/api/claude': async () => {
      const c = JSON.parse(await run(['claude', '--json'], { timeout: 180_000 }).catch((e) => {
        throw new Bad(e.message, 422);
      }));
      return { ...c, text: `Claude answered in ${(c.ms / 1000).toFixed(1)} s` };
    },
    '/api/run': async ({ action, until, greenBy, plans: ids = [], auto = [], firstDebug = [] }) => {
      if (['pause', 'resume', 'end'].includes(action)) return { text: await run([action]) };
      if (action === 'loop') return { text: await run(['bg', 'start']) };
      const times = [...(until ? ['--until', hhmm(until, 'new work until')] : []), ...(greenBy ? ['--green-by', hhmm(greenBy, 'green by')] : [])];
      if (action === 'cutoffs') return { text: await run(['cutoffs', hhmm(until, 'new work until'), ...(greenBy ? [hhmm(greenBy, 'green by')] : [])]) };
      if (action === 'go') return { text: await run(['go', ...times], { timeout: 180_000 }) };
      if (action !== 'start') throw new Bad(`unknown action ${action}`);
      for (const n of [...auto, ...firstDebug]) theRepo(n);
      const picked = ids.map(({ path, repo }) => {
        const p = plans().find((x) => x.path === path);
        if (!p) throw new Bad('one of the plans is gone: open the dialog again', 404);
        theRepo(repo);
        const f = planFile(p, repos());
        if (/[,=]/.test(f)) throw new Bad(`rename ${f}: its name has a comma or an equals sign`);
        return `${repo}=${f}`;
      });
      return { text: await run(['start', ...times, ...(picked.length ? ['--plans', picked.join(',')] : []), ...(auto.length ? ['--auto', auto.join(',')] : []), ...(firstDebug.length ? ['--first-debug', firstDebug.join(',')] : [])], { timeout: 180_000 }) };
    },
    '/api/plan': ({ id, text, mtime }) => {
      if (typeof text !== 'string' || !text.trim()) throw new Bad('the plan is empty');
      return { mtime: savePlan(thePlan(id), text, mtime), text: 'Plan saved' };
    },
    '/api/plans': ({ title, text, repo, queue, arrange }) => {
      if (typeof text !== 'string' || !text.trim()) throw new Bad('paste the plan first');
      if (lineupUnits(text)) throw new Bad('that is a lineup (JSON units): import it instead');
      const p = savePlanQueued({ title: String(title || '').trim() || titleFrom(text), text, repo, queue, arrange });
      return { id: p.id, text: queue ? `Saved. ${repo} gets its units in a few minutes${arrange ? ', then its queue is put in order' : ''}.` : 'Plan saved' };
    },
    // the Feedback page's Send to crew: { repo, ids (none: every new item of the repo), note?, arrange? }
    // → one plan, saved and queued like /api/plans; the sent items become queued
    '/api/feedback-send': ({ repo, ids = [], note = '', arrange = false } = {}) => {
      theRepo(repo);
      let p;
      const r = fbSaid(() => sendFeedback({ repo, ids, note, save: (title, text) => (p = savePlanQueued({ title, text, repo, queue: true, arrange })).path }));
      return { id: p.id, path: r.path, sent: r.sent, skipped: r.skipped, text: `${r.sent} item(s) sent to crew as one plan${r.skipped ? ` (${r.skipped} skipped)` : ''}. ${repo} gets its units in a few minutes.` };
    },
    // what a pasted text is: a plan (its title, the project it seems to be for) or a lineup of units
    '/api/guess': ({ text }) => {
      const units = lineupUnits(text);
      return { title: units ? null : titleFrom(text), lineup: units ? units.length : 0, ...guessRepo(text, repos()) };
    },
    '/api/import': async ({ repo, text }) => {
      theRepo(repo);
      const units = lineupUnits(text);
      if (!units) throw new Bad('that is not a lineup: a JSON list of units (each with an id), or { "units": [...] }');
      let f;
      for (let n = 1; !f || existsSync(f); n++) f = crewPath('imports', `${day()}-${repo}${n > 1 ? `-${n}` : ''}.json`);
      mkdirSync(crewPath('imports'), { recursive: true });
      writeFileSync(f, `${text.trim()}\n`);
      const said = await run(['import', repo, f]);
      const added = Number(said.match(/imported (\d+)/)?.[1] || 0);
      feed(`${repo}: lineup imported (by you): +${added} unit(s)${units.length > added ? `, ${units.length - added} already in the queue` : ''}`, { repo });
      poke();
      return { text: `${repo}: ${added} of ${units.length} unit(s) imported${units.length > added ? ' (the rest were in the queue already)' : ''}` };
    },
    '/api/arrange': ({ repo, note = '' }) => {
      if (typeof note !== 'string') throw new Bad('note: text');
      if (readQueue(theRepo(repo).name).units.filter((u) => u.state === 'queued').length < 2) throw new Bad(`${repo} has fewer than two units queued`);
      arrangeQueue(repo, note);
      return { text: `Arranging ${repo}'s queue. This takes a few minutes.` };
    },
    // the Feedback page: { origin, repo|null, extension? } maps an origin (re-homing its unassigned
    // items) and/or pins the extension; { id, repo } moves one item to a project
    '/api/feedback-map': ({ id, origin, repo = null, extension } = {}) => {
      if (repo != null) theRepo(repo);
      const fe = (fn) => {
        try {
          return fn();
        } catch (e) {
          throw e instanceof FeedbackError ? new Bad(e.message, e.status) : e;
        }
      };
      if (id != null) {
        if (!readItem(id)) throw new Bad('no such item', 404);
        fe(() => setStatus(id, { repo }));
        return { text: `Moved to ${repo || 'unassigned'}.`, moved: 1 };
      }
      const said = [];
      let moved = 0;
      if (extension != null && extension !== '') said.push(`Extension ${fe(() => setExtension(extension))} connected.`);
      if (origin != null && origin !== '') {
        const m = fe(() => mapOrigin(origin, repo));
        moved = m.moved;
        said.push(m.repo ? `${m.origin} belongs to ${m.repo}${m.moved ? `; ${m.moved} item(s) moved there` : ''}.` : `${m.origin} is no longer mapped.`);
      }
      if (!said.length) throw new Bad('send origin, extension or id');
      return { text: said.join(' '), moved };
    },
    // the Feedback page's tours: Add to the project (one plan, queued like Send to crew; sent twice, still one),
    // Move to a project, Remove, and the player include line (trackerSnippet) the plan carries
    '/api/tour-send': ({ repo, id } = {}) => {
      theRepo(repo);
      let p;
      const r = fbSaid(() => sendTour({ repo, id, save: (title, text) => (p = savePlanQueued({ title, text, repo, queue: true })).path }));
      return { id: p?.id ?? null, path: r.path, already: r.already, text: r.already ? 'That tour was sent already: one plan only.' : `Tour sent to crew as one plan. ${repo} gets its unit in a few minutes.` };
    },
    '/api/tour-move': ({ id, repo = null } = {}) => {
      if (repo != null) theRepo(repo);
      const t = findTour(id);
      if (!t) throw new Bad('no such tour', 404);
      fbSaid(() => patchTour(t.id, { repo }));
      return { text: `Moved to ${repo || 'unassigned'}.` };
    },
    '/api/tour-remove': ({ id } = {}) => {
      const t = findTour(id);
      if (!t) throw new Bad('no such tour', 404);
      fbSaid(() => removeTour(t.id));
      return { text: 'Tour removed.' };
    },
    '/api/feedback-snippet': ({ snippet = '' } = {}) => {
      if (typeof snippet !== 'string' || snippet.length > 2000) throw new Bad('snippet: text, up to 2000 characters');
      updateConfig((c) => ({ ...c, trackerSnippet: snippet.trim() }));
      return { text: snippet.trim() ? 'Player snippet saved.' : 'Player snippet cleared.' };
    },
    // the Feedback page: Dismiss and Reopen
    '/api/feedback-item': ({ id, status } = {}) => {
      if (!['dismissed', 'new'].includes(status)) throw new Bad('status: dismissed or new');
      if (!readItem(id)) throw new Bad('no such item', 404);
      setStatus(id, { status });
      return { text: status === 'dismissed' ? 'Dismissed.' : 'Reopened.' };
    },
    '/api/queue-plan': ({ id, repo }) => {
      const p = thePlan(id);
      cutPlans(repo, [p]);
      return { text: `Cutting “${p.title}” into units for ${repo}. This takes a few minutes.` };
    },
  };

  // The feedback routes are the one way in from outside the page: the browser extension, whose
  // origin must be pinned in feedback.json and which sends the token. The app's own page passes as
  // everywhere else (x-crew: 1, its own origin or none). Every other route's guard is untouched.
  const FEEDBACK = {
    '/api/feedback': { method: 'POST', run: (_q, body) => {
      const it = saveItem(body);
      return { ok: true, id: it.id, repo: it.repo, status: it.status };
    } },
    // a guided tour (tours.mjs): the same guard, its own 1 MB cap
    '/api/tour': { method: 'POST', limit: 1 << 20, run: (_q, body) => {
      const t = saveTour(body);
      return { ok: true, id: t.id, repo: t.repo };
    } },
    '/api/feedback-config': { method: 'GET', run: () => feedbackConfig() },
    '/api/feedback-status': { method: 'GET', run: (q) => feedbackStatus((q.get('ids') || '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 500)) },
  };
  const feedbackRoute = async (req, res, url, send) => {
    const route = FEEDBACK[url.pathname];
    const origin = req.headers.origin;
    const own = !origin || origin === `http://${req.headers.host}`;
    const ext = !own && pinnedOrigin(origin);
    const cors = ext ? { 'access-control-allow-origin': origin, vary: 'Origin' } : {};
    if (req.method === 'OPTIONS') {
      if (!ext) throw new Bad('not allowed', 403);
      return send(204, '', 'text/plain', { ...cors, 'access-control-allow-methods': `${route.method}, OPTIONS`, 'access-control-allow-headers': 'content-type, x-crew, x-crew-token', 'access-control-max-age': '600' });
    }
    if (req.method !== route.method) throw new Bad('not allowed', 405);
    if (!own && !ext) throw new Bad('this origin is not a connected extension', 403);
    if (req.headers['x-crew'] !== '1') throw new Bad('missing x-crew', 403);
    // the page itself (own origin, x-crew: 1, no token sent) needs no token; anything else does
    const page = own && req.headers['x-crew'] === '1' && req.headers['x-crew-token'] == null;
    if (!page && !tokenOk(req.headers['x-crew-token'])) throw new Bad('wrong token', 403);
    let body = null;
    if (req.method === 'POST') {
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        if ((size += c.length) > (route.limit ?? 8 << 20)) throw new Bad('too large', 413);
        chunks.push(c);
      }
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        throw new Bad('not JSON');
      }
    }
    try {
      const out = await route.run(url.searchParams, body);
      if (req.method === 'POST') state.at = 0;
      return send(200, out, undefined, cors);
    } catch (e) {
      if (e instanceof FeedbackError) return send(e.status, { error: e.message }, undefined, cors);
      throw e;
    }
  };

  const hosts = () => new Set(['crew.localhost', 'localhost', '127.0.0.1'].map((h) => `${h}:${port}`));

  return async (req, res) => {
    const send = (status, body, type = 'application/json; charset=utf-8', extra = {}) => {
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'", ...extra });
      res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    };
    try {
      if (!hosts().has(req.headers.host)) throw new Bad('not this host', 403);
      const url = new URL(req.url, `http://${req.headers.host}`);
      if (Object.hasOwn(FEEDBACK, url.pathname)) return await feedbackRoute(req, res, url, send);
      if (req.method === 'GET') {
        if (url.pathname === '/api/state') {
          const s = freshState();
          return url.searchParams.get('have') === s.tag ? send(200, { same: true }) : send(200, `{"tag":"${s.tag}","state":${s.body}}`);
        }
        // the page's reads of the tours: same origin only (no Origin header, or the app's own)
        if (url.pathname === '/api/tours' || url.pathname.startsWith('/api/tours/')) {
          const origin = req.headers.origin;
          if (origin && origin !== `http://${req.headers.host}`) throw new Bad('not allowed', 403);
          if (url.pathname === '/api/tours') return send(200, { tours: toursNow() });
          const t = getTour(url.pathname.slice('/api/tours/'.length));
          if (!t) throw new Bad('no such tour', 404);
          return send(200, t);
        }
        if (url.pathname === '/api/feedback-shot') {
          const id = url.searchParams.get('id');
          const it = validId(id) && readItem(id);
          if (!it?.screenshotPath) throw new Bad('no screenshot', 404);
          let data;
          try {
            data = readFileSync(file.feedbackShot(id));
          } catch {
            throw new Bad('no screenshot', 404);
          }
          return send(200, data, 'image/jpeg');
        }
        const get = Object.hasOwn(GET, url.pathname) ? GET[url.pathname] : null;
        if (get) return send(200, await get(url.searchParams));
        if (url.pathname.startsWith('/api/')) throw new Bad('not found', 404);
        if (url.pathname === '/htm.js') return send(200, readFileSync(HTM), TYPES['.js']);
        const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
        if (!/^[\w-]+(\/[\w-]+)?\.(html|js|css|woff2|svg|json)$/.test(rel)) throw new Bad('not found', 404);
        let data;
        try {
          data = readFileSync(join(WEB, rel));
        } catch {
          throw new Bad('not found', 404);
        }
        return send(200, data, TYPES[extname(rel)]);
      }
      if (req.method !== 'POST') throw new Bad('not allowed', 405);
      const origin = req.headers.origin;
      if (req.headers['x-crew'] !== '1' || (origin && origin !== `http://${req.headers.host}`)) throw new Bad('changes only come from the app itself', 403);
      // the tutorial's board (cli/tutorial.mjs) is for looking: its buttons could reach launchd or a real folder
      if (process.env.CREW_TUTORIAL === '1') throw new Bad('This is the tutorial’s board: look around, nothing can be changed here.', 403);
      const post = Object.hasOwn(POST, url.pathname) ? POST[url.pathname] : null;
      if (!post) throw new Bad('not found', 404);
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        if ((size += c.length) > 4 << 20) throw new Bad('too large', 413);
        chunks.push(c);
      }
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        throw new Bad('not JSON');
      }
      const out = await post(body);
      state.at = 0; // the next poll shows the change
      return send(200, { ok: true, ...out });
    } catch (e) {
      if (!e.status) console.error(`${new Date().toISOString()} ${req.method} ${req.url}: ${e.stack || e}`);
      return send(e.status || 500, { error: e.message });
    }
  };
}

const BUILD_AT_START = buildId();

/** Runs the server in this process (`crew app serve`). */
export function serve({ port = appPort() } = {}) {
  const handler = createApp({ port });
  const server = createServer((req, res) => {
    // the build this process started with, not the one on disk now
    if (req.url === '/api/ping' && req.headers.host?.endsWith(`:${port}`)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ app: 'crew', pid: process.pid, build: BUILD_AT_START }));
    }
    return handler(req, res);
  });
  // without a run there is no loop: a unit sent by itself (fixfirst.mjs) is still landed and closed
  setInterval(() => {
    if (!activeRun() && repos().some((r) => readQueue(r.name).units.some((u) => u.state === 'running'))) crew(['tick']).catch(() => {});
  }, 90_000).unref();
  return new Promise((done, fail) => {
    server.on('error', (e) => fail(e.code === 'EADDRINUSE' ? new Error(`port ${port} is taken: set another in ${crewPath('app.json')} {"port": …}`) : e));
    server.listen(port, '127.0.0.1', () => {
      console.log(`${new Date().toISOString()} app up at ${appUrl(port)} (pid ${process.pid})`);
      setTimeout(() => {
        try {
          appState();
        } catch {
          // the page's own request says what is wrong
        }
      }, 50); // the lands are being read before the page asks
    });
    server.on('close', done);
  });
}

/** { state: 'up'|'down'|'taken', pid, build, url }: who answers on the port. */
export function appUp(port = appPort(), ms = 1500) {
  return new Promise((done) => {
    const url = appUrl(port);
    const req = request({ host: '127.0.0.1', port, path: '/api/ping', headers: { host: `crew.localhost:${port}` }, timeout: ms }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => {
        try {
          const p = JSON.parse(text);
          if (p.app === 'crew') return done({ state: 'up', url, pid: p.pid, build: p.build });
        } catch {
          // something else lives there
        }
        done({ state: 'taken', url });
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => done({ state: 'down', url }));
    req.end();
  });
}

export async function stopApp() {
  const up = await appUp();
  if (up.state !== 'up') return false;
  process.kill(up.pid, 'SIGTERM');
  for (let i = 0; i < 20 && (await appUp()).state === 'up'; i++) await new Promise((r) => setTimeout(r, 100));
  return true;
}

/** A running app on older code is replaced (the loop asks after each tick). True when it was. */
export async function refreshApp() {
  const up = await appUp();
  if (up.state !== 'up' || up.build === buildId() || !newCodeReady(up.build)) return false;
  return (await ensureApp()).state === 'started';
}

/** Starts the server detached unless the current code already runs. */
export async function ensureApp() {
  const up = await appUp();
  if (up.state === 'up' && up.build === buildId()) return up;
  if (up.state === 'taken') return { state: 'failed', why: `something else uses port ${appPort()}: set another in ${crewPath('app.json')} {"port": …}` };
  if (up.state === 'up') await stopApp();
  mkdirSync(crewPath(), { recursive: true });
  const fd = openSync(crewPath('app.log'), 'a');
  const child = spawn(process.execPath, [CREW, 'app', 'serve'], { cwd: homedir(), detached: true, stdio: ['ignore', fd, fd], env: cleanEnv() });
  child.unref();
  closeSync(fd);
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const now = await appUp();
    if (now.state === 'up') return { ...now, state: 'started' };
  }
  return { state: 'failed', why: `it did not start: ${crewPath('app.log')}` };
}

export const appLine = (a) =>
  a.state === 'failed' ? `app: not started, ${a.why}` : a.state === 'down' ? 'app: not running (crew starts it)' : a.state === 'taken' ? `app: port ${appPort()} is used by something else` : `app: ${a.url}${a.state === 'started' ? ` (started, pid ${a.pid})` : ''}`;
