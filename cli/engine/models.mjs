// Model routing for crew units. The base policy (plugin/templates/model-routing.base.json), overlaid
// with the repo's .claude/model-routing.json, matches each unit by its `tags` and `edits` (first rule
// wins) and fills `model`, `effort` and `budgetMin` (unless the unit sets `"pin": true`) plus
// `routing: "<rule id>: <why>"`. Deterministic and free: the planner calls it instead of reasoning
// about models.
//
// Overlay shape: { "extend": { "<rule id>": { "edits": [...], "editsOnly": [...], "tags": [...] } },
//                  "rules": [ full rules, inserted before "default" ], "roles": { ... } }
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { repo } from '../../plugin/lib/lanes/core.mjs';

const BASE = join(import.meta.dirname, '..', '..', 'plugin', 'templates', 'model-routing.base.json');

/** The merged routing policy for the checkout at `cwd`. */
export function policy(cwd = process.cwd()) {
  const base = JSON.parse(readFileSync(BASE, 'utf8'));
  const file = join(repo(cwd).main, '.claude', 'model-routing.json');
  const over = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const rules = base.rules.map((r) => ({ ...r }));
  for (const [id, add] of Object.entries(over.extend || {})) {
    const r = rules.find((x) => x.id === id);
    if (!r) throw new Error(`model-routing.json: extend.${id} names no base rule (${rules.map((x) => x.id).join(', ')})`);
    for (const k of ['tags', 'edits', 'editsOnly']) if (add[k]) r[k] = [...new Set([...(r[k] || []), ...add[k]])];
  }
  const at = rules.findIndex((r) => r.id === 'default');
  rules.splice(at < 0 ? rules.length : at, 0, ...(over.rules || []));
  return { rules, roles: { ...base.roles, ...(over.roles || {}) } };
}

const glob = (pattern) =>
  new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\/?/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*')}$`);
const hits = (path, patterns) => patterns.some((p) => glob(p).test(path) || (path.startsWith(p.replace(/\*.*$/, '')) && p.endsWith('**')));

export function route(unit, rules = policy().rules) {
  const tags = unit.tags || [];
  const edits = unit.edits || [];
  for (const r of rules) {
    const byTag = r.tags?.some((t) => tags.includes(t));
    const byEdit = r.edits && edits.some((e) => hits(e, r.edits));
    const only = r.editsOnly && edits.length > 0 && edits.every((e) => hits(e, r.editsOnly));
    const isDefault = !r.tags && !r.edits && !r.editsOnly;
    if (byTag || byEdit || only || isDefault) return r;
  }
  return rules.at(-1);
}

/**
 * The user's Sonnet policy (2026-11-30), applied to every unit, pinned ones too: Sonnet runs only at
 * medium; a unit that would get Sonnet at high gets Opus at medium instead.
 */
export function sonnetPolicy(u) {
  if (!/sonnet/.test(u.model || '')) return u;
  if (u.effort === 'high' || u.effort === 'xhigh' || u.effort === 'max') Object.assign(u, { model: 'claude-opus-5-5', effort: 'medium' });
  else u.effort = 'medium';
  return u;
}

export const SAVER_MODES = ['off', 'smart', 'strict'];
/** Weekly usage (%) from which crew saves tokens by itself, as if the setting were smart. */
export const SAVER_AUTO = 80;
const SONNET = 'claude-sonnet-5-5';
const OPUS = 'claude-opus-5-5';
const SAVER_CHEAP = ['mechanical', 'tests', 'ui'];
const SAVER_KEEP = ['architecture', 'caution'];

/**
 * The saver mode in force: the setting (~/.crew/settings.json { saver }), or smart by itself when the
 * weekly usage is at SAVER_AUTO or more and the setting is off.
 */
export function saverMode(setting, usage) {
  const s = SAVER_MODES.includes(setting) ? setting : 'off';
  const sevenDay = typeof usage?.sevenDay === 'number' ? usage.sevenDay : null;
  const auto = s === 'off' && sevenDay != null && sevenDay >= SAVER_AUTO;
  return { setting: s, effective: auto ? 'smart' : s, auto, sevenDay };
}

/**
 * Token saver (applied at launch, after sonnetPolicy; pinned units are left alone). Re-applying it is
 * safe: the routed values are kept in `u.saverFrom` and every call starts from them, so turning the
 * mode down gives the unit its routed model back.
 *   smart:  routes mechanical, tests, ui → Sonnet medium; Opus effort at most medium unless the rule
 *           is architecture or caution.
 *   strict: Sonnet medium for every unit, budgetMin 30% smaller.
 * `dflt.budgetMin` is the repo's budget for a unit that sets none.
 */
export function saverPolicy(u, mode, dflt = {}) {
  if (u.pin) return u;
  if (u.saverFrom) {
    const f = u.saverFrom;
    Object.assign(u, { model: f.model, effort: f.effort, budgetMin: f.budgetMin });
    if (f.budgetMin === undefined) delete u.budgetMin;
    delete u.saverFrom;
  }
  if (mode !== 'smart' && mode !== 'strict') return u;
  const from = { model: u.model, effort: u.effort, budgetMin: u.budgetMin };
  const rule = String(u.routing || '').split(':')[0];
  if (mode === 'strict') {
    const budget = u.budgetMin ?? dflt.budgetMin;
    Object.assign(u, { model: SONNET, effort: 'medium' });
    if (budget) u.budgetMin = Math.max(1, Math.round(budget * 0.7));
  } else if (SAVER_CHEAP.includes(rule)) Object.assign(u, { model: SONNET, effort: 'medium' });
  else if (/opus/.test(u.model || '') && !SAVER_KEEP.includes(rule) && ['high', 'xhigh', 'max'].includes(u.effort)) u.effort = 'medium';
  if (u.model !== from.model || u.effort !== from.effort || u.budgetMin !== from.budgetMin) u.saverFrom = from;
  return u;
}

/** Fills model/effort/budgetMin/routing on each unit (in place) and returns the units. */
export function assign(units, cwd, { saver = 'off' } = {}) {
  const { rules } = policy(cwd);
  for (const u of units) {
    const r = route(u, rules);
    u.budgetMin ??= r.budgetMin;
    if (!u.pin) Object.assign(u, { model: r.model, effort: r.effort });
    sonnetPolicy(u);
    u.routing = `${r.id}: ${r.why}`;
    saverPolicy(u, saver);
  }
  return units;
}

/** A role of the base policy, for questions that belong to no repo. */
export const baseRole = (name) => JSON.parse(readFileSync(BASE, 'utf8')).roles[name];

/** A role's model and effort (planner, fix, …) from the merged policy. */
export const role = (name, cwd) => policy(cwd).roles[name] || { model: 'claude-opus-5-5', effort: 'medium' };
