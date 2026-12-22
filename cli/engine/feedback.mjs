// Feedback from the browser extension: notes pinned on a page element, kept until they become units.
//   feedback-token        the secret the extension sends as x-crew-token (made on first use, mode 0600)
//   feedback.json         { origins: { "localhost:5173": "<repo>" }, extensionOrigins: ["chrome-extension://<id>"] }
//   feedback/<id>.json    one item: the contract's fields (no screenshot data) + screenshotPath, repo, status, receivedAt
//   feedback/<id>.jpg     its screenshot, decoded from the data URL
// Sent items (sendFeedback) carry plan: <the plan's path>; queued → working → landed is read from
// the repo's queue (the units whose section heading names the item), the same state the Plans page reads.
// HTML and text from a page are kept as plain strings and are never rendered as HTML anywhere.

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { feed, file, readJson, readQueue, repos, update, writeJson } from './state.mjs';

export const KINDS = ['feedback', 'insight', 'tour'];
export const CATEGORIES = ['bug', 'design', 'copy', 'idea'];
export const SEVERITIES = ['low', 'normal', 'high'];
export const STATUSES = ['new', 'queued', 'working', 'landed', 'dismissed'];
const SHOT_MAX = 1.5 * 1024 * 1024;

export class FeedbackError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/** The extension's secret; made on first use. */
export function token() {
  const p = file.feedbackToken();
  try {
    const t = readFileSync(p, 'utf8').trim();
    if (t) return t;
  } catch {
    // not made yet
  }
  mkdirSync(dirname(p), { recursive: true });
  const t = randomBytes(24).toString('hex');
  writeFileSync(p, `${t}\n`, { mode: 0o600 });
  chmodSync(p, 0o600);
  return t;
}
/** Constant-time check of a sent token. */
export function tokenOk(sent) {
  if (typeof sent !== 'string' || !sent) return false;
  const a = Buffer.from(sent);
  const b = Buffer.from(token());
  return a.length === b.length && timingSafeEqual(a, b);
}

const blank = () => ({ origins: {}, extensionOrigins: [], trackerSnippet: '' });
const tidy = (c) => ({
  origins: c && typeof c.origins === 'object' && !Array.isArray(c.origins) ? c.origins : {},
  extensionOrigins: Array.isArray(c?.extensionOrigins) ? c.extensionOrigins.filter((o) => typeof o === 'string' && /^chrome-extension:\/\/[a-p]{32}$/.test(o)) : [],
  trackerSnippet: typeof c?.trackerSnippet === 'string' ? c.trackerSnippet.slice(0, 2000) : '', // the player include line "Add to the project" puts in a tour's plan
});
export const readConfig = () => tidy(readJson(file.feedbackConfig(), blank()));
export const updateConfig = (fn) => tidy(update(file.feedbackConfig(), blank(), (c) => fn(tidy(c))));
/** Whether an Origin header is a pinned extension. Never a web page, never a wildcard. */
export const pinnedOrigin = (origin) => typeof origin === 'string' && readConfig().extensionOrigins.includes(origin);

/** The repo a page origin ("localhost:5173" or "http://localhost:5173") belongs to, or null.
 *  First the mapping in feedback.json; else a registered repo whose name is in the host (longest name wins). */
export function resolveRepo(origin) {
  const host = hostOf(origin);
  if (!host) return null;
  const r = readConfig().origins[host];
  if (typeof r === 'string' && r) return r;
  const name = host.replace(/:\d+$/, '').toLowerCase();
  const hit = repos()
    .map((x) => x.name)
    .filter((n) => typeof n === 'string' && n && name.includes(n.toLowerCase()))
    .sort((a, b) => b.length - a.length)[0];
  return hit || null;
}

/** Maps an origin (host:port) to a repo (null: forgets the mapping) and re-homes the unassigned
 *  items from that origin. The caller checks that the repo is registered. Returns { origin, repo, moved }. */
export function mapOrigin(hostPort, repo) {
  const host = hostOf(hostPort);
  if (!host || /[*\s]/.test(host)) throw new FeedbackError('origin: host:port, e.g. localhost:5173');
  if (repo != null && (typeof repo !== 'string' || !repo)) throw new FeedbackError('repo: a project name or null');
  updateConfig((c) => {
    const origins = { ...c.origins };
    if (repo) origins[host] = repo;
    else delete origins[host];
    return { ...c, origins };
  });
  let moved = 0;
  if (repo) {
    for (const it of listItems()) {
      if (it.repo || hostOf(it.page?.origin) !== host) continue;
      setStatus(it.id, { repo });
      moved++;
    }
  }
  return { origin: host, repo: repo || null, moved };
}

/** Pins an extension: "<id>" or "chrome-extension://<id>", a Chrome id only (32 letters a-p). */
export function setExtension(id) {
  const m = typeof id === 'string' && /^(?:chrome-extension:\/\/)?([a-p]{32})\/?$/.exec(id.trim());
  if (!m) throw new FeedbackError('extension: a Chrome extension id (32 letters a to p)');
  const origin = `chrome-extension://${m[1]}`;
  updateConfig((c) => ({ ...c, extensionOrigins: [...new Set([...c.extensionOrigins, origin])] }));
  return origin;
}
export function hostOf(origin) {
  if (typeof origin !== 'string' || !origin) return '';
  try {
    return new URL(origin.includes('://') ? origin : `http://${origin}`).host;
  } catch {
    return '';
  }
}

export const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/.test(id);

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const obj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const iso = (v) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);
const pick = (v, list, fallback) => (list.includes(v) ? v : fallback);

/** The contract's item with only known fields, sizes capped. Throws FeedbackError on a bad shape. */
export function clean(body) {
  if (!obj(body)) throw new FeedbackError('not an item');
  if (!validId(body.id)) throw new FeedbackError('bad id');
  if (body.kind != null && !KINDS.includes(body.kind)) throw new FeedbackError('bad kind');
  if (body.category != null && !CATEGORIES.includes(body.category)) throw new FeedbackError('bad category');
  if (body.severity != null && !SEVERITIES.includes(body.severity)) throw new FeedbackError('bad severity');
  if (typeof body.comment !== 'string') throw new FeedbackError('comment missing');
  if (!obj(body.page) || typeof body.page.url !== 'string') throw new FeedbackError('page missing');
  const kind = pick(body.kind, KINDS, 'feedback');
  const p = body.page;
  const page = {
    url: str(p.url, 2000),
    title: str(p.title, 300),
    origin: str(p.origin, 300),
    viewport: { w: num(p.viewport?.w), h: num(p.viewport?.h) },
    scroll: { x: num(p.scroll?.x), y: num(p.scroll?.y) },
    dpr: num(p.dpr) || 1,
  };
  if (!page.origin) page.origin = hostOf(page.url) ? new URL(page.url.includes('://') ? page.url : `http://${page.url}`).origin : '';
  let target = null;
  if (obj(body.target)) {
    const t = body.target;
    const styles = {};
    if (obj(t.styles)) for (const [k, v] of Object.entries(t.styles).slice(0, 30)) if (/^[a-z-]{1,40}$/.test(k) && typeof v === 'string') styles[k] = v.slice(0, 200);
    target = {
      selectors: Array.isArray(t.selectors) ? t.selectors.filter((s) => typeof s === 'string').slice(0, 10).map((s) => s.slice(0, 500)) : [],
      tag: str(t.tag, 40),
      text: str(t.text, 300),
      html: str(t.html, 2000),
      bbox: { x: num(t.bbox?.x), y: num(t.bbox?.y), w: num(t.bbox?.w), h: num(t.bbox?.h) },
      component: typeof t.component === 'string' && t.component ? t.component.slice(0, 200) : null,
      styles,
    };
  } else if (kind === 'feedback') throw new FeedbackError('target missing');
  const console = Array.isArray(body.console)
    ? body.console.filter(obj).slice(-50).map((c) => ({ level: str(c.level, 20) || 'log', text: str(c.text, 2000), t: iso(c.t) }))
    : [];
  let shot = null;
  if (body.screenshot != null && body.screenshot !== '') {
    const m = typeof body.screenshot === 'string' && /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(body.screenshot);
    if (!m) throw new FeedbackError('screenshot is not an image data URL');
    shot = Buffer.from(m[2], 'base64');
    if (shot.length > SHOT_MAX) throw new FeedbackError('screenshot over 1.5 MB', 413);
  } else if (kind === 'feedback') throw new FeedbackError('screenshot missing');
  return {
    item: {
      id: body.id,
      kind,
      category: pick(body.category, CATEGORIES, 'bug'),
      severity: pick(body.severity, SEVERITIES, 'normal'),
      comment: body.comment.slice(0, 10_000),
      page,
      target,
      console,
      createdAt: iso(body.createdAt) || new Date().toISOString(),
    },
    shot,
  };
}

/** Stores (or, for a known id, updates in place) one item. Returns the stored item. */
export function saveItem(body, { now = new Date() } = {}) {
  const { item, shot } = clean(body);
  const was = readItem(item.id);
  const repo = was?.repo ?? resolveRepo(item.page.origin) ?? null; // a project picked by hand stays
  let screenshotPath = was?.screenshotPath ?? null;
  if (shot) {
    screenshotPath = file.feedbackShot(item.id);
    mkdirSync(dirname(screenshotPath), { recursive: true });
    const tmp = `${screenshotPath}.${process.pid}.tmp`;
    writeFileSync(tmp, shot);
    renameSync(tmp, screenshotPath);
  }
  const stored = { ...item, screenshotPath, repo, status: was?.status ?? 'new', ...(was?.unit ? { unit: was.unit } : {}), receivedAt: was?.receivedAt ?? now.toISOString(), ...(was ? { updatedAt: now.toISOString() } : {}) };
  writeJson(file.feedbackItem(item.id), stored);
  if (!was) feed(`${repo || 'unassigned'}: feedback from ${hostOf(item.page.origin) || 'a page'}`, { repo, now });
  return stored;
}

export const readItem = (id) => (validId(id) ? readJson(file.feedbackItem(id), null) : null);

/** Every stored item, newest first. */
export function listItems() {
  let names = [];
  try {
    names = readdirSync(file.feedbackDir());
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith('.json') && validId(n.slice(0, -5)))
    .map((n) => readItem(n.slice(0, -5)))
    .filter(Boolean)
    .sort((a, b) => String(b.receivedAt).localeCompare(String(a.receivedAt)));
}

/** Changes status / unit / repo of one item. */
export function setStatus(id, patch = {}) {
  const was = readItem(id);
  if (!was) throw new FeedbackError('no such item', 404);
  if (patch.status != null && !STATUSES.includes(patch.status)) throw new FeedbackError('bad status');
  const next = { ...was };
  for (const k of ['status', 'unit', 'repo', 'plan']) if (Object.hasOwn(patch, k)) next[k] = patch[k];
  return writeJson(file.feedbackItem(id), next);
}

/** For /api/feedback-config. */
export function feedbackConfig() {
  const by = Object.fromEntries(repos().map((r) => [r.name, []]));
  for (const [origin, name] of Object.entries(readConfig().origins)) (by[name] ||= []).push(origin);
  return { repos: Object.entries(by).map(([name, origins]) => ({ name, origins })), version: 1 };
}

/** For /api/feedback-status. */
export function feedbackStatus(ids) {
  const items = {};
  const queues = new Map();
  for (const id of ids) {
    const it = readItem(id);
    if (!it) continue;
    const now = settle(it, queues);
    items[id] = { status: now.status, unit: now.unit ?? null, repo: now.repo ?? null };
  }
  return { items };
}

/* ---------- U4: feedback into units ---------- */

const oneLine = (t, max) => String(t || '').split('\n').map((l) => l.trim()).find(Boolean)?.replace(/^#+\s*/, '').replace(/\s+/g, ' ').slice(0, max) || '(no comment)';
/** A code fence longer than any backtick run in the text. */
const fenced = (text, lang = '') => {
  const f = '`'.repeat(Math.max(2, ...(String(text).match(/`+/g) || []).map((x) => x.length)) + 1);
  return `${f}${lang}\n${text}\n${f}`;
};
/** The heading that ties a unit to its item: the planner copies it into the unit's sections. */
export const itemHeading = (it) => `${oneLine(it.comment, 80)} (feedback ${it.id})`;

/** The plan for a repo's items: one `##` section per item, each meant to become one unit. */
export function feedbackPlanText(repo, repoPath, items, note = '') {
  const n = items.length;
  const allInsights = n > 0 && items.every((it) => it.kind === 'insight');
  const mixed = !allInsights && items.some((it) => it.kind === 'insight');
  const out = [
    `# ${allInsights ? 'Insights' : 'Feedback'}: ${repo}, ${n} item${n === 1 ? '' : 's'}`,
    '',
    `Project: ${repo}, at ${repoPath}`,
    '',
    allInsights
      ? "Findings from real usage of the running app (rage clicks, dead clicks, drop-offs), collected by the crew browser extension. Each `##` section below is one unit: find the cause and fix it, or propose a fix if you cannot be sure. Do not just change the exact element a finding names: it shows where people struggled, not necessarily where the bug is. Each section may name a heatmap screenshot: look at that image first."
      : "Notes Pete left on the running app's pages with the crew browser extension. Each `##` section below is one unit: fix that one thing, nothing else. The selectors were taken from the live page and may be stale: find the code from the element's text, the component name and the page URL first, and use a selector only to confirm. Each section names a screenshot file: look at that image before you change anything.",
  ];
  if (String(note || '').trim()) out.push('', `Pete's note for this batch: ${String(note).trim()}`);
  for (const it of items) {
    const t = it.target || {};
    out.push('', `## ${itemHeading(it)}`, '');
    if (it.kind === 'insight') out.push(allInsights ? 'This is a finding from real usage (rage click, dead click or drop-off), not a note someone wrote. Find the cause and fix it or propose a fix; do not only change the exact element named.' : 'Kind: insight, a finding from real usage (rage click, dead click or drop-off): find the cause and fix it or propose a fix.');
    else if (mixed) out.push('Kind: feedback, a note Pete left on the page.');
    if (mixed || it.kind === 'insight') out.push('');
    out.push(`- Category: ${it.category}, severity: ${it.severity}${it.kind && it.kind !== 'feedback' ? `, kind: ${it.kind}` : ''}`, `- Page: ${it.page?.url || '(unknown)'}${it.page?.title ? ` (“${it.page.title}”)` : ''}`);
    if (it.page?.viewport?.w) out.push(`- Window: ${it.page.viewport.w}×${it.page.viewport.h}, scrolled to ${it.page.scroll?.x || 0},${it.page.scroll?.y || 0}`);
    if (it.target) out.push(`- Component: ${t.component || '(not found)'}`);
    if (t.tag || t.text) out.push(`- Element: ${t.tag ? `<${t.tag}>` : ''}${t.text ? ` with the text “${oneLine(t.text, 300)}”` : ''}`);
    if (t.selectors?.length) out.push(`- Selectors (may be stale): ${t.selectors.map((x) => `\`${x.replaceAll('`', "'")}\``).join(', ')}`);
    out.push('', 'What Pete wrote:', '', fenced(it.comment || '(no comment)', 'text'));
    if (t.html) out.push('', 'HTML of the element:', '', fenced(t.html, 'html'));
    if (it.console?.length) out.push('', 'Console:', '', fenced(it.console.map((c) => `[${c.level}] ${c.text}`).join('\n')));
    out.push('', it.screenshotPath ? `Screenshot: ${it.screenshotPath}. Look at this image (open it with the Read tool) before you change code: it shows the element and what is around it.` : 'Screenshot: none was sent.');
  }
  return `${out.join('\n')}\n`;
}

/** Which items go: the given ids (a unique 8+ character start will do) or, none given, every item
 *  of the repo. Only new items of that repo go; dismissed, sent already and other projects' are skipped. */
export function pickToSend(repo, ids = []) {
  const all = listItems();
  const find = (id) => {
    const starts = id.length >= 8 ? all.filter((it) => it.id.startsWith(id)) : [];
    return all.find((it) => it.id === id) || (starts.length === 1 ? starts[0] : null);
  };
  const asked = ids.length ? [...new Set(ids)].map((id) => find(id) || { id, missing: true }) : all.filter((it) => it.repo === repo);
  const items = [...new Map(asked.filter((it) => !it.missing && it.repo === repo && it.status === 'new').map((it) => [it.id, it])).values()];
  items.sort((a, b) => String(a.receivedAt).localeCompare(String(b.receivedAt)));
  return { items, skipped: asked.length - items.length };
}

/**
 * Sends a repo's items to crew as one plan. `save(title, text)` saves and queues the plan the way the
 * Plans page does and returns its path. Each sent item becomes { status: 'queued', plan: path }.
 * → { path, text, sent, skipped }
 */
export function sendFeedback({ repo, ids = [], note = '', save }) {
  const r = repos().find((x) => x.name === repo);
  if (!r) throw new FeedbackError(`no project ${repo}`, 404);
  if (!Array.isArray(ids) || ids.some((x) => typeof x !== 'string')) throw new FeedbackError('ids: a list of item ids');
  if (typeof note !== 'string') throw new FeedbackError('note: text');
  const { items, skipped } = pickToSend(repo, ids);
  if (!items.length) throw new FeedbackError(`nothing to send for ${repo}: no new item${ids.length ? ' among those' : ''}${skipped ? ` (${skipped} skipped: dismissed, sent already or another project's)` : ''}`);
  const text = feedbackPlanText(repo, r.path, items, note);
  const path = save(`feedback ${repo}`, text);
  for (const it of items) setStatus(it.id, { status: 'queued', plan: path, unit: null });
  feed(`${repo}: ${items.length} feedback item(s) sent to crew`, { repo });
  return { path, text, sent: items.length, skipped };
}

/** The units of a sent item: those whose sections name it; else every unit of its plan. */
function unitsOf(it, queues) {
  if (!it.plan || !it.repo) return [];
  if (!queues.has(it.repo)) queues.set(it.repo, readQueue(it.repo).units);
  const name = basename(it.plan);
  const ofPlan = queues.get(it.repo).filter((u) => u.plan && basename(u.plan).split('__').at(-1) === name && (!isAbsolute(u.plan) || resolve(u.plan) === it.plan));
  const tag = `feedback ${it.id}`;
  const mine = ofPlan.filter((u) => [...(u.sections || []), u.section || ''].some((s) => String(s).includes(tag)));
  return mine.length ? mine : ofPlan;
}

/** queued → working → landed, read from the queue: all its units landed (dropped and skipped ones aside) is
 *  landed; one running, or some landed and some to go, is working. New and dismissed stay as they are. */
export function settle(it, queues = new Map(), write = setStatus) {
  if (!['queued', 'working', 'landed'].includes(it.status)) return it;
  const units = unitsOf(it, queues).filter((u) => u.state !== 'dropped' && u.state !== 'skipped'); // neither will ever land
  if (!units.length) return it;
  const running = units.find((u) => u.state === 'running');
  const status = units.every((u) => u.state === 'landed') ? 'landed' : running || units.some((u) => u.state === 'landed') ? 'working' : 'queued';
  const unit = (running || units[0]).id;
  if (status === it.status && unit === it.unit) return it;
  return write(it.id, { status, unit });
}

/** Every item, the sent ones' status brought up to date from the queues. */
export function itemsNow() {
  const queues = new Map();
  return listItems().map((it) => settle(it, queues));
}
