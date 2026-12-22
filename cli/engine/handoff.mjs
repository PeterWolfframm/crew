// A pasted handoff (the app's Add plan, or a file): what it is called, which project it is for, and
// whether it is a lineup JSON (units ready to queue) rather than a plan to cut.

import { homedir } from 'node:os';
import { keywordRepo } from './match.mjs';

/** The first `# ` heading, else the first non-empty line (without Markdown marks), at most 140 chars. */
export function titleFrom(text) {
  const s = String(text || '');
  const h = s.match(/^#\s+(.+)$/m)?.[1];
  const line = h || s.split('\n').find((l) => l.trim()) || '';
  return line.replace(/^[#>*\-\s]+/, '').replace(/[*_`]/g, '').trim().slice(0, 140);
}

/** The units of a lineup JSON ({ units: [...] } or [...] of objects with an id), else null. */
export function lineupUnits(text) {
  const s = String(text || '').trim();
  if (!/^[[{]/.test(s)) return null;
  let j;
  try {
    j = JSON.parse(s);
  } catch {
    return null;
  }
  const units = Array.isArray(j) ? j : j?.units;
  if (!Array.isArray(units) || !units.length || !units.every((u) => u && typeof u === 'object' && typeof u.id === 'string' && u.id.trim())) return null;
  return units;
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The project a pasted text is for: a repo whose path it names (absolute or ~/…) wins; then the
 * keyword scoring of match.mjs. → { repo, how: 'path'|'keyword'|null }
 */
export function guessRepo(text, repos) {
  const s = String(text || '');
  const home = homedir();
  const hits = repos
    .map((r) => {
      const forms = [r.path, r.path.startsWith(`${home}/`) ? `~${r.path.slice(home.length)}` : null].filter(Boolean);
      const n = forms.reduce((k, f) => k + (s.match(new RegExp(`${esc(f)}(?![\\w.-])`, 'g'))?.length || 0), 0);
      return { repo: r.name, n };
    })
    .filter((x) => x.n)
    .sort((a, b) => b.n - a.n);
  if (hits.length && (hits.length === 1 || hits[0].n > hits[1].n)) return { repo: hits[0].repo, how: 'path' };
  return keywordRepo(s, repos);
}
