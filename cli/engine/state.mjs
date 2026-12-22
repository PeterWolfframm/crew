// crew's machine-wide state, all under ~/.crew (CREW_HOME in tests):
//   repos.json            [{ name, path, width?, testWidth?, autoUnits? }]   registered repos (crew add <repo>);
//                         width / testWidth / autoUnits (crew set) win over the repo's project.json
//   run.json              the current run: { id, startedAt, stopLaunchAt, greenBy, paused, endedAt,
//                         maxParallel? (unset: the sum of the repos' widths), fixes: { <repo>: { ids, reds } }, snapshot, finalAsked }
//   queues/<repo>.json    { units: [...] }                        the work, in launch order
//   auto.json             { run, repos: { <repo>: { at, added } } }  auto plans of the current run
//   inbox.json            { plans: { <path>: { repo, status, mtime, title, match } } }
//   feed.jsonl            one line per tick summary / event       (the status screen's feed)
//   log/<date>.md         the same lines, readable
//   jobs/<id>.json        what Claude is doing for crew right now     (jobs.mjs)
//   feedback-token        the browser extension's secret (0600)       (feedback.mjs)
//   feedback.json         { origins: { <host:port>: <repo> }, extensionOrigins: [...] }
//   feedback/<id>.json    one feedback item, feedback/<id>.jpg its screenshot
//   tours/<id>.json       one guided tour from the extension            (tours.mjs)
// Writes go through a temp file + rename, so a reader never sees half a file.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { crewPath } from '../../plugin/lib/home.mjs';
import { laneProject } from '../../plugin/lib/lanes/project.mjs';
import { repo as repoOf } from '../../plugin/lib/lanes/core.mjs';

export const file = {
  repos: () => crewPath('repos.json'),
  run: () => crewPath('run.json'),
  queue: (name) => crewPath('queues', `${name}.json`),
  inbox: () => crewPath('inbox.json'),
  auto: () => crewPath('auto.json'),
  feed: () => crewPath('feed.jsonl'),
  log: (date) => crewPath('log', `${date}.md`),
  requests: () => crewPath('runner', 'requests.json'),
  // fixes asked for while a test run was going on: sent once that run is over (fixfirst.mjs fixAfterRun)
  fixAfter: () => crewPath('runner', 'fix-after.json'),
  live: (name) => crewPath('runner', 'live', `${name}.json`),
  watch: () => crewPath('watch.json'),
  settings: () => crewPath('settings.json'),
  feedbackToken: () => crewPath('feedback-token'),
  feedbackConfig: () => crewPath('feedback.json'),
  feedbackDir: () => crewPath('feedback'),
  feedbackItem: (id) => crewPath('feedback', `${id}.json`),
  feedbackShot: (id) => crewPath('feedback', `${id}.jpg`),
  toursDir: () => crewPath('tours'),
  tourFile: (id) => crewPath('tours', `${id}.json`),
};

/** Whether a process is still there. */
export const alive = (pid) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

export function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}
export function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
  return value;
}
export const update = (path, fallback, fn) => writeJson(path, fn(readJson(path, fallback)) ?? readJson(path, fallback));

/** Registered repos with their project.json: [{ name, path, project }]. Missing checkouts are left out. */
export function repos() {
  return (readJson(file.repos(), []) || [])
    .filter((r) => existsSync(r.path))
    .map((r) => withSettings(r, laneProject(r.path)));
}
/** Machine-local settings from repos.json (crew set) laid over the repo's project.json `crew` block. */
export function withSettings(r, project) {
  const crew = { ...project.crew };
  if (Number.isInteger(r.width) && r.width >= 0) crew.maxParallel = r.width;
  if (Number.isInteger(r.testWidth) && r.testWidth >= 0) crew.testWidth = r.testWidth;
  if (r.autoUnits != null) crew.autoUnits = r.autoUnits;
  // waves turned on from the app: the project.json setting (or its defaults) unless it says false itself
  if (r.waves === true) crew.waves = crew.waves || { closeWhenDone: true };
  if (r.waves === false) crew.waves = false;
  return { ...r, project: { ...project, crew } };
}
/** Sets (or, with null, clears) machine-local settings of a registered repo. */
export function setRepo(name, patch) {
  let found = false;
  update(file.repos(), [], (list) =>
    list.map((r) => {
      if (r.name !== name) return r;
      found = true;
      const next = { ...r, ...patch };
      for (const [k, v] of Object.entries(patch)) if (v == null) delete next[k];
      return next;
    }),
  );
  if (!found) throw new Error(`no repo ${name}: crew repos`);
}
/** Registers the repo that holds `path` (its main checkout), named by project.json `name` or the folder. */
export function addRepo(path) {
  const main = repoOf(resolve(path)).main;
  const p = laneProject(main);
  const name = p.repo || (p.name && p.name !== 'project' ? p.name : basename(main));
  update(file.repos(), [], (list) => {
    const was = list.find((r) => r.path === main || r.name === name) || {}; // keeps its settings (width, testWidth, autoUnits, gateOff …)
    return [...list.filter((r) => r.path !== main && r.name !== name), { ...was, name, path: main }];
  });
  return { name, path: main };
}
export const removeRepo = (name) => update(file.repos(), [], (list) => list.filter((r) => r.name !== name));

export const readRun = () => readJson(file.run(), null);
export const writeRun = (run) => writeJson(file.run(), run);
/** The run that is still going (started, not ended), or null. */
export const activeRun = () => {
  const r = readRun();
  return r && !r.endedAt ? r : null;
};

export const readQueue = (name) => readJson(file.queue(name), { units: [] }) || { units: [] };
export const writeQueue = (name, q) => writeJson(file.queue(name), q);
export const updateQueue = (name, fn) => update(file.queue(name), { units: [] }, fn);

/** This run's auto-plan records: { <repo>: { at, added } } (auto.mjs). */
export const readAuto = (runId) => {
  const a = readJson(file.auto(), null);
  return a?.run === runId ? a.repos || {} : {};
};
export const noteAuto = (runId, repoName, rec) =>
  update(file.auto(), null, (a) => ({ run: runId, repos: { ...(a?.run === runId ? a.repos : {}), [repoName]: rec } }));

export const readInbox = () => readJson(file.inbox(), { plans: {} }) || { plans: {} };
/** The plan is being cut by a run right now. A record left over from a run that died stops counting after 45 min. */
export const beingPlanned = (rec, now = Date.now()) => rec?.status === 'planning' && now - (Date.parse(rec.at) || 0) < 45 * 60_000;
export const updateInbox = (fn) => update(file.inbox(), { plans: {} }, fn);

const hhmm = (d = new Date()) => d.toTimeString().slice(0, 5);
const day = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** One feed line: { at, text, level: info|warn|error, repo? }. Also appended to log/<date>.md. */
export function feed(text, { level = 'info', repo = null, now = new Date() } = {}) {
  const entry = { at: now.toISOString(), text, level, ...(repo ? { repo } : {}) };
  mkdirSync(dirname(file.feed()), { recursive: true });
  appendFileSync(file.feed(), `${JSON.stringify(entry)}\n`);
  const log = file.log(day(now));
  mkdirSync(dirname(log), { recursive: true });
  appendFileSync(log, `${hhmm(now)}  ${level === 'info' ? '' : `${level.toUpperCase()} `}${text}\n`);
  return entry;
}
/** The last `n` feed entries, oldest first. */
export function readFeed(n = 200) {
  try {
    return readFileSync(file.feed(), 'utf8')
      .trim()
      .split('\n')
      .slice(-n)
      .flatMap((l) => {
        try {
          return [JSON.parse(l)];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

/** Ask the runner to test a repo's lane head next, ahead of its own schedule. */
export function requestTest(repoName, { reason = 'asked' } = {}) {
  update(file.requests(), {}, (r) => ({ ...r, [repoName]: { at: new Date().toISOString(), reason } }));
}

/** Send a fix unit for a repo once the test run going on now is over: `{ lane, note, only, mode }`. */
export function askFixAfter(repoName, { lane = null, note = '', only = null, mode = 'fix', sha = null } = {}) {
  update(file.fixAfter(), {}, (r) => ({ ...r, [repoName]: { at: new Date().toISOString(), lane, note, only, mode, sha } }));
}

/** Forget a fix asked for after the run; returns what was asked, or null. */
export function dropFixAfter(repoName) {
  let was = null;
  update(file.fixAfter(), {}, (r) => {
    was = r[repoName] || null;
    delete r[repoName];
    return r;
  });
  return was;
}

export { hhmm, day, join };
