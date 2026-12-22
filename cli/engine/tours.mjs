// Guided tours from the browser extension (POST /api/tour), one file each:
//   tours/<id>.json   { id, name, origin, urlPatterns, steps, createdAt, repo, receivedAt, updatedAt? }
// Same id = same tour, updated in place; a project picked by hand stays. The repo comes from
// origin with the feedback mapping (feedback.mjs resolveRepo). A tour is never executed or
// rendered as HTML by crew: names and step text are plain strings.

import { readdirSync, rmSync } from 'node:fs';
import { FeedbackError, hostOf, readConfig, resolveRepo, settle, validId } from './feedback.mjs';
import { feed, file, readJson, repos, writeJson } from './state.mjs';

export const PLACEMENTS = ['top', 'bottom', 'left', 'right'];
export const LIMITS = { name: 120, steps: 60, selectors: 8, selector: 500, title: 200, body: 2000, patterns: 20, pattern: 500, origin: 300 };

const obj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const bad = (m) => new FeedbackError(m);

/** The contract's tour with only known fields. Throws FeedbackError (400) on a bad shape or a field over its limit. */
export function cleanTour(body) {
  if (!obj(body)) throw bad('not a tour');
  if (!validId(body.id)) throw bad('bad id');
  if (typeof body.name !== 'string' || !body.name.trim()) throw bad('name missing');
  if (body.name.length > LIMITS.name) throw bad(`name over ${LIMITS.name} characters`);
  if (body.origin != null && (typeof body.origin !== 'string' || body.origin.length > LIMITS.origin)) throw bad('bad origin');
  const pats = body.urlPatterns ?? [];
  if (!Array.isArray(pats) || pats.length > LIMITS.patterns || pats.some((u) => typeof u !== 'string' || u.length > LIMITS.pattern)) throw bad('bad urlPatterns');
  if (!Array.isArray(body.steps) || !body.steps.length) throw bad('steps missing');
  if (body.steps.length > LIMITS.steps) throw bad(`over ${LIMITS.steps} steps`);
  const steps = body.steps.map((s, i) => {
    const n = `step ${i + 1}`;
    if (!obj(s)) throw bad(`${n}: not a step`);
    if (!Array.isArray(s.selectors) || s.selectors.length > LIMITS.selectors || s.selectors.some((x) => typeof x !== 'string' || x.length > LIMITS.selector)) throw bad(`${n}: selectors (up to ${LIMITS.selectors} strings)`);
    if (s.title != null && (typeof s.title !== 'string' || s.title.length > LIMITS.title)) throw bad(`${n}: title (up to ${LIMITS.title} characters)`);
    if (s.body != null && (typeof s.body !== 'string' || s.body.length > LIMITS.body)) throw bad(`${n}: body (up to ${LIMITS.body} characters)`);
    if (s.placement != null && !PLACEMENTS.includes(s.placement)) throw bad(`${n}: placement (${PLACEMENTS.join(', ')})`);
    if (s.waitForClick != null && typeof s.waitForClick !== 'boolean') throw bad(`${n}: waitForClick is true or false`);
    return { selectors: [...s.selectors], title: s.title ?? '', body: s.body ?? '', placement: s.placement ?? 'bottom', waitForClick: s.waitForClick ?? false };
  });
  const at = typeof body.createdAt === 'string' && !Number.isNaN(Date.parse(body.createdAt)) ? new Date(body.createdAt).toISOString() : new Date().toISOString();
  return { id: body.id, name: body.name, origin: body.origin ?? '', urlPatterns: [...pats], steps, createdAt: at };
}

export const getTour = (id) => (validId(id) ? readJson(file.tourFile(id), null) : null);

/** Stores (or, for a known id, updates in place) one tour. Returns the stored tour. */
export function saveTour(body, { now = new Date() } = {}) {
  const tour = cleanTour(body);
  const was = getTour(tour.id);
  const host = hostOf(tour.origin) || hostOf(tour.urlPatterns[0]?.replace(/\*.*$/, ''));
  const repo = was?.repo ?? resolveRepo(tour.origin || host) ?? null;
  const keep = was ? Object.fromEntries(Object.entries(was).filter(([k]) => !(k in tour) && !['repo', 'receivedAt', 'updatedAt'].includes(k))) : {}; // status/queue fields fb2-tours-ui adds
  const stored = { ...keep, ...tour, repo, receivedAt: was?.receivedAt ?? now.toISOString(), ...(was ? { updatedAt: now.toISOString() } : {}) };
  writeJson(file.tourFile(tour.id), stored);
  if (!was) feed(`${repo || 'unassigned'}: tour "${tour.name.replace(/\s+/g, ' ')}" from ${host || 'a page'}`, { repo, now });
  return stored;
}

/** Every stored tour, newest first. */
export function listTours() {
  let names = [];
  try {
    names = readdirSync(file.toursDir());
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith('.json') && validId(n.slice(0, -5)))
    .map((n) => getTour(n.slice(0, -5)))
    .filter(Boolean)
    .sort((a, b) => String(b.receivedAt).localeCompare(String(a.receivedAt)));
}

/* ---------- U3: tours into units ("Add to the project") ---------- */

export const slugOf = (name) => String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'tour';
/** A code fence longer than any backtick run in the text. */
const fenced = (text, lang = '') => {
  const f = '`'.repeat(Math.max(2, ...(String(text).match(/`+/g) || []).map((x) => x.length)) + 1);
  return `${f}${lang}\n${text}\n${f}`;
};
const flat = (t) => String(t).replace(/\s+/g, ' ').trim();

/** The plan for one tour: one `##` section, one unit. `snippet` is feedback.json's trackerSnippet. */
export function tourPlanText(tour, repo, repoPath, snippet = '') {
  const slug = slugOf(tour.name);
  const json = JSON.stringify({ id: tour.id, name: tour.name, origin: tour.origin, urlPatterns: tour.urlPatterns, steps: tour.steps, createdAt: tour.createdAt }, null, 2);
  const snip = String(snippet || '').trim();
  return `${[
    `# Tour: ${flat(tour.name)}`,
    '',
    `Project: ${repo}, at ${repoPath}`,
    '',
    'A guided tour recorded with the crew browser extension. The one `##` section below is one unit: add the tour to the project, nothing else.',
    '',
    `## Add the guided tour "${flat(tour.name)}" (tour ${tour.id})`,
    '',
    `- Put the tour at \`tours/${slug}.json\` in the repo, or in the folder the repo's CLAUDE.md names for tours, and commit it. The file is exactly the JSON below.`,
    snip ? "- Make the page load the tour player: add this include line where the app's other scripts are included (one line, nothing else around it):" : '- No player snippet is configured (feedback.json has no trackerSnippet), so add only the tour file and say so in your summary.',
    ...(snip ? ['', fenced(snip, 'html'), ''] : []),
    "- The selectors were recorded on the live page and may have drifted. Check each step's selectors against the code (the component, the element's text, the page URL). Fix the ones that no longer match, and list in your summary every step you could not fix.",
    '',
    'The tour:',
    '',
    fenced(json, 'json'),
    '',
    `Done when: \`tours/${slug}.json\` (or the folder CLAUDE.md names) is valid JSON with these steps${snip ? ', and the page includes the player snippet above' : ' (no player snippet is configured, so none is added)'}.`,
  ].join('\n')}\n`;
}

export function patchTour(id, patch = {}) {
  const was = getTour(id);
  if (!was) throw new FeedbackError('no such tour', 404);
  const next = { ...was };
  for (const k of ['status', 'unit', 'repo', 'plan']) if (Object.hasOwn(patch, k)) next[k] = patch[k];
  return writeJson(file.tourFile(id), next);
}

export function removeTour(id) {
  if (!getTour(id)) throw new FeedbackError('no such tour', 404);
  rmSync(file.tourFile(id), { force: true });
}

/** Every tour, a sent one's status (queued, working, landed) read from its repo's queue like feedback's. */
export function toursNow() {
  const queues = new Map();
  return listTours().map((t) => settle(t, queues, patchTour));
}

/** A tour by full id or a unique 8+ character start. */
export function findTour(id) {
  const all = listTours();
  const starts = typeof id === 'string' && id.length >= 8 ? all.filter((t) => t.id.startsWith(id)) : [];
  return all.find((t) => t.id === id) || (starts.length === 1 ? starts[0] : null);
}

/**
 * Sends one tour to crew as one plan; `save(title, text)` saves and queues it like feedback does and returns the
 * plan's path. A tour already sent (queued, working, landed) makes no second plan. → { path, already, tour }
 */
export function sendTour({ repo, id, save }) {
  const r = repos().find((x) => x.name === repo);
  if (!r) throw new FeedbackError(`no project ${repo}`, 404);
  const t = findTour(id);
  if (!t) throw new FeedbackError('no such tour', 404);
  if (t.plan && ['queued', 'working', 'landed'].includes(t.status)) return { path: t.plan, already: true, tour: t };
  const text = tourPlanText(t, repo, r.path, readConfig().trackerSnippet);
  const path = save(`tour ${repo} ${slugOf(t.name)}`, text);
  const tour = patchTour(t.id, { status: 'queued', plan: path, unit: null, repo });
  feed(`${repo}: tour "${flat(t.name)}" sent to crew`, { repo });
  return { path, already: false, tour };
}
