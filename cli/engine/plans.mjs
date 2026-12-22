// Every plan there is, for the app's Plans screen (ran.mjs only looks at the last 36 hours, for a run):
//   claude   ~/.claude/plans/*.md            what plan mode writes
//   crew     ~/.crew/plans/*.md              what /crew and the app write
//   repo     a repo's crew.planDirs          committed plans, read from its land lane: read-only here
//   folder   ~/.crew/settings.json planDirs  any other folder you keep plans in
// A plan is named by an id, never by a raw path, so the app can only open files this list found.

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { crewPath } from '../../plugin/lib/home.mjs';
import { readState, rev, runGit } from '../../plugin/lib/lanes/core.mjs';
import { planTitle, plansDir } from './match.mjs';
import { findHeading, headings } from './sections.mjs';
import { beingPlanned, day, file, readInbox, readJson, readQueue, updateInbox } from './state.mjs';

const SKIP = new Set(['node_modules', 'target', 'dist', 'build', 'vendor']);
const titleOf = (text, path) => text.match(/^#\s+(.+)$/m)?.[1].trim().slice(0, 140) || basename(path, '.md');

/** The extra plan folders of ~/.crew/settings.json (~ allowed), absolute. */
export const planFolders = () =>
  (readJson(file.settings(), {})?.planDirs || []).filter((d) => typeof d === 'string' && d.trim()).map((d) => resolve(d.replace(/^~(?=\/|$)/, homedir())));

function mdFiles(dir, depth) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) => {
    if (e.name.startsWith('.')) return [];
    const path = join(dir, e.name);
    if (e.isDirectory()) return depth > 0 && !SKIP.has(e.name) ? mdFiles(path, depth - 1) : [];
    return e.isFile() && e.name.endsWith('.md') && !e.name.includes('-agent-') ? [path] : [];
  });
}

const titles = new Map(); // path → { mtime, title }: a list of hundreds of plans is read once
function onDisk(path, where, extra = {}) {
  let mtime;
  try {
    mtime = statSync(path).mtimeMs;
  } catch {
    return [];
  }
  let t = titles.get(path);
  if (t?.mtime !== mtime) titles.set(path, (t = { mtime, title: planTitle(path) }));
  return [{ id: `file:${path}`, path, where, title: t.title, mtime, editable: true, ...extra }];
}

const committed = new Map(); // repo → { key, list }: git is asked again only when the lane moved
function repoPlanList(r) {
  const dirs = r.project?.crew?.planDirs || [];
  if (!dirs.length) return [];
  let lane = r.project.land;
  let head;
  try {
    lane = readState(r.path).land;
    head = rev(r.path, `refs/heads/${lane}`);
  } catch {
    return [];
  }
  if (!head) return [];
  const key = `${head} ${dirs.join(' ')}`;
  const hit = committed.get(r.name);
  if (hit?.key === key) return hit.list;
  const files = (runGit(r.path, 'ls-tree', '-r', '--name-only', head, '--', ...dirs).out || '').split('\n').filter((f) => f.endsWith('.md'));
  const at = new Map();
  let t = 0;
  for (const line of (runGit(r.path, 'log', '--format=@%ct', '--name-only', head, '--', ...dirs).out || '').split('\n')) {
    if (line.startsWith('@')) t = Number(line.slice(1)) * 1000;
    else if (line && !at.has(line)) at.set(line, t);
  }
  const list = files.map((rel) => {
    const text = runGit(r.path, 'show', `${head}:${rel}`).out || '';
    return { id: `repo:${r.name}:${rel}`, path: mirror(r.name, rel), rel, where: 'repo', title: titleOf(text, rel), mtime: at.get(rel) || 0, editable: false, repo: r.name, lane };
  });
  committed.set(r.name, { key, list });
  return list;
}
/** Where a committed plan is copied to when a planner needs a plain file (the same place match.mjs uses). */
const mirror = (name, rel) => crewPath('plans', name, rel.replaceAll('/', '__'));

/** How far a plan's units are: new · cutting · queued · working · stuck · done. */
export function planStatus(units, { cutting = false, inbox = null, mtime = 0 } = {}) {
  if (cutting) return 'cutting';
  if (!units.length) return inbox?.status === 'added' && (inbox.mtime || 0) >= mtime - 60_000 ? 'done' : 'new';
  const n = (...st) => units.filter((u) => st.includes(u.state)).length;
  if (n('running')) return 'working';
  if (units.some((u) => ['blocked', 'stalled', 'failed'].includes(u.state) && !u.fixedBy)) return 'stuck';
  if (n('queued')) return n('landed') ? 'working' : 'queued';
  return 'done';
}

/** Every plan, newest first, with its units and how far they are. `cutting`: paths being cut right now. */
export function allPlans(repos, { cutting = new Set() } = {}) {
  const inbox = readInbox().plans;
  const byFile = new Map();
  for (const r of repos) {
    for (const u of readQueue(r.name).units) {
      if (!u.plan || u.plan === 'auto') continue;
      const key = basename(u.plan).split('__').at(-1);
      if (!byFile.has(key)) byFile.set(key, []);
      byFile.get(key).push({ repo: r.name, u });
    }
  }
  const seen = new Set();
  return [
    ...mdFiles(plansDir(), 0).flatMap((p) => onDisk(p, 'claude')),
    ...mdFiles(crewPath('plans'), 0).flatMap((p) => onDisk(p, 'crew')),
    ...planFolders().flatMap((d) => mdFiles(d, 3).flatMap((p) => onDisk(p, 'folder', { folder: d }))),
    ...repos.flatMap(repoPlanList),
  ]
    .filter((p) => !seen.has(p.id) && seen.add(p.id))
    .map((p) => {
      const rec = inbox[p.path];
      const named = byFile.get(basename(p.rel || p.path)) || [];
      // a unit names its plan by absolute path, or relative to its repo: the same file name elsewhere is another plan
      const mine = named.filter(({ repo, u }) => (p.repo ? repo === p.repo : !isAbsolute(u.plan) || resolve(u.plan) === p.path));
      const units = mine.map((x) => x.u);
      const c = {};
      for (const u of units) c[u.state] = (c[u.state] || 0) + 1;
      const repo = p.repo || rec?.repo || mine[0]?.repo || null;
      const busy = cutting.has(p.path) || beingPlanned(rec);
      const lastAdded = Math.max(0, ...units.map((u) => Date.parse(u.addedAt) || 0));
      return {
        ...p,
        repo,
        units: c,
        total: units.length,
        status: planStatus(units, { cutting: busy, inbox: rec, mtime: p.mtime }),
        changed: Boolean(lastAdded && p.mtime > lastAdded + 60_000),
        ...(rec?.error ? { error: rec.error } : {}),
        ...(rec?.cut ? { uncovered: (rec.cut.rows || []).filter((c) => !c.units?.length && !c.why).length } : {}),
      };
    })
    .sort((a, b) => b.mtime - a.mtime);
}

/** The text of a listed plan. */
export function planText(p, repos) {
  if (p.where !== 'repo') return readFileSync(p.path, 'utf8');
  const r = repos.find((x) => x.name === p.repo);
  const show = runGit(r.path, 'show', `refs/heads/${p.lane}:${p.rel}`);
  if (!show.ok) throw new Error(`${p.rel} is no longer in ${p.lane}`);
  return `${show.out}\n`;
}

/** The plan's units, each with the line its section starts on (to show it next to its heading). */
export function planUnits(p, text, repos) {
  const hs = headings(text);
  const out = [];
  for (const r of repos) {
    if (p.repo && r.name !== p.repo) continue;
    for (const u of readQueue(r.name).units) {
      if (!u.plan || basename(u.plan).split('__').at(-1) !== basename(p.rel || p.path)) continue;
      if (p.where !== 'repo' && isAbsolute(u.plan) && resolve(u.plan) !== p.path) continue;
      const lines = [...new Set((u.sections?.length ? u.sections : u.section ? [u.section] : []).map((s) => findHeading(hs, s)?.start).filter((n) => n != null))];
      out.push({ repo: r.name, id: u.id, scope: u.scope, state: u.state, fixedBy: u.fixedBy || null, result: u.state === 'landed' ? null : u.result || null, lines });
    }
  }
  return out;
}

/** A plain file with the plan's text, for the planner: a committed plan is copied out of the lane first. */
export function planFile(p, repos) {
  if (p.where !== 'repo') return p.path;
  mkdirSync(dirname(p.path), { recursive: true });
  writeFileSync(p.path, planText(p, repos));
  return p.path;
}

/** Saves an edited plan. `mtime`: the version that was edited; a file changed since is not overwritten. */
export function savePlan(p, text, mtime) {
  if (!p.editable) throw Object.assign(new Error('this plan is committed in its project: change it there'), { status: 400 });
  if (mtime != null && Math.abs(statSync(p.path).mtimeMs - mtime) > 1) throw Object.assign(new Error('this plan changed on disk while you were editing it'), { status: 409 });
  writeText(p.path, text);
  return statSync(p.path).mtimeMs;
}

/** A new plan in ~/.crew/plans/<date>-<slug>.md. */
export function newPlan(title, text, now = new Date()) {
  const name = String(title || '').trim();
  if (!name) throw Object.assign(new Error('a plan needs a title'), { status: 400 });
  const slug = name.toLowerCase().replaceAll('ä', 'ae').replaceAll('ö', 'oe').replaceAll('ü', 'ue').replaceAll('ß', 'ss').normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'plan';
  let path;
  for (let n = 1; !path || existsSync(path); n++) path = crewPath('plans', `${day(now)}-${slug}${n > 1 ? `-${n}` : ''}.md`);
  const body = String(text || '').trim();
  writeText(path, /^#\s/.test(body) ? body : `# ${name}\n\n${body}`);
  return path;
}

/** A new plan (newPlan), recorded in the inbox for `repo` when one is given, as the Plans page
 *  saves a pasted plan. Cutting it into units is the caller's: the app's cutPlans, or `crew plan`. */
export function addPlan(title, text, repo = null, now = new Date()) {
  const path = newPlan(title, text, now);
  if (repo) {
    const mtime = statSync(path).mtimeMs;
    updateInbox((ib) => ({ ...ib, plans: { ...ib.plans, [path]: { repo, how: 'you', title: planTitle(path), mtime, status: 'new' } } }));
  }
  return path;
}

function writeText(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text.endsWith('\n') ? text : `${text}\n`);
  renameSync(tmp, path);
}

/** A path for people: relative to the home directory when inside it. */
export const nicePath = (p) => {
  const rel = relative(homedir(), p);
  return rel.startsWith('..') || isAbsolute(rel) ? p : `~/${rel}`;
};
