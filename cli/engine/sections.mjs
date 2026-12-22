// Plan sections, cut out of the plan file by code. The planner only names headings; crew pastes
// the text under them into the unit's prompt verbatim (code blocks, file:line refs, root causes),
// so nothing the plan author wrote is lost to a model's summary.

import { readFileSync } from 'node:fs';

/** Up to this much plan text goes into one unit's prompt; past it the unit reads the rest itself. */
export const SECTION_BUDGET = 60_000;

const norm = (s) =>
  String(s || '')
    .replace(/^#+\s*/, '')
    .replace(/[`*_]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

/** The headings of a Markdown text, outside fenced code: { level, title, start, end } (line indexes, end exclusive). */
export function headings(text) {
  const lines = String(text).split('\n');
  const out = [];
  let fence = null;
  lines.forEach((l, i) => {
    const f = l.match(/^\s*(```+|~~~+)/);
    if (f) {
      if (!fence) fence = f[1][0];
      else if (f[1][0] === fence) fence = null;
      return;
    }
    if (fence) return;
    const h = l.match(/^(#{1,6})\s+(.*\S)\s*$/);
    if (h) out.push({ level: h[1].length, title: h[2], start: i, end: lines.length });
  });
  for (let i = 0; i < out.length; i++) {
    const next = out.slice(i + 1).find((h) => h.level <= out[i].level);
    if (next) out[i].end = next.start;
  }
  return out;
}

/** Finds `want` among the headings: exact, then prefix either way, then containment. */
export function findHeading(hs, want) {
  const w = norm(want);
  if (!w) return null;
  return (
    hs.find((h) => norm(h.title) === w) ||
    hs.find((h) => norm(h.title).startsWith(w) || w.startsWith(norm(h.title))) ||
    hs.find((h) => norm(h.title).includes(w) || w.includes(norm(h.title))) ||
    null
  );
}

/**
 * The text of the named sections of one plan, each with its subsections, in plan order and without
 * repeats (a section inside another one already taken is skipped). Returns
 * { text, found: [titles], missing: [wanted], cut: boolean }.
 */
export function cutSections(planText, wanted, budget = SECTION_BUDGET) {
  const lines = String(planText).split('\n');
  const hs = headings(planText);
  const found = [];
  const missing = [];
  for (const w of wanted || []) {
    const h = findHeading(hs, w);
    if (!h) missing.push(w);
    else if (!found.includes(h)) found.push(h);
  }
  found.sort((a, b) => a.start - b.start);
  const keep = found.filter((h) => !found.some((o) => o !== h && o.start <= h.start && h.end <= o.end && (o.start < h.start || o.end > h.end)));
  let text = keep.map((h) => lines.slice(h.start, h.end).join('\n').trimEnd()).join('\n\n');
  let cut = false;
  if (text.length > budget) {
    text = `${text.slice(0, budget)}\n\n[… cut at ${budget} characters: read the rest of these sections in the plan file]`;
    cut = true;
  }
  return { text, found: keep.map((h) => h.title), missing, cut };
}

/** cutSections over a plan file; a missing or unreadable file gives empty text and all headings missing. */
export function planSections(path, wanted, budget) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return { text: '', found: [], missing: [...(wanted || [])], cut: false, unreadable: true };
  }
  return cutSections(text, wanted, budget);
}
