// The feed's lines ("harbor: landed a, b · started c (opus) (1 running) · meadow: …") as events the
// Activity page can show one by one: { at, kind, repo, text, units }. Pure: no page, no fetch.

const NOISE = /^(\d+ (running|queued)(, \d+ (running|queued))*|width \d+: .*|not launching.*|quiet)$/;
const KINDS = [
  ['landed', /^landed |: land landed/],
  ['main', /^(released\b(?! nothing)|green \S+→|release released)/i],
  ['red', /^(RED\b|red traced|reverted\b)|\bRED\b/],
  ['stuck', /^(blocked |STALLED|stalled |skipped |failed )|\bblocked \(|failed:|failed\b.*watch|not released/],
  ['started', /^started /],
  ['queued', /^(queued \+|planned |planning |“|queue arranged|lineup imported|auto plan)|requeued|unit\(s\):/],
  ['you', /\(by you\)|^(width|auto) /],
  ['run', /^(run |launching |cutoffs|new work until|loop )|^\d+\/\d+ landed/],
];
export const FEED_KINDS = { landed: 'Landed', main: 'In main', red: 'Tests red', stuck: 'Stuck', started: 'Started', queued: 'Queued', you: 'You', run: 'Run', system: 'System' };

const kindOf = (t) => KINDS.find(([, re]) => re.test(t))?.[0] || 'system';
const TAIL = /\s*\((\d+ (running|queued)(, )?)+\)\s*$/;
/** "a, b (opus), c (x, y)" → its parts, commas in brackets left alone. */
export const split = (t) => t.split(/,\s*(?![^(]*\))/).map((x) => x.trim()).filter(Boolean);

/** One feed line → its events, noise left out. `names`: the projects crew knows. */
export function events(f, names) {
  const out = [];
  let repo = f.repo || null;
  for (const raw of String(f.text).split(' · ')) {
    let t = raw.trim();
    let unit = null;
    const p = t.match(/^([\w.-]+)(?:\/([\w.-]+))?: (.*)$/s);
    if (p && (names.includes(p[1]) || p[2])) {
      repo = p[1];
      unit = p[2] || null;
      t = p[3];
    }
    t = t.replace(TAIL, '').trim();
    if (!t || NOISE.test(t)) continue;
    const kind = kindOf(t);
    let units = unit ? [unit] : [];
    let text = t;
    const m = t.match(/^(landed|started) (.+)$/);
    if (m && !unit) {
      const parts = split(m[2]).map((x) => x.match(/^([\w.-]+)(?: \(([^)]*)\))?$/));
      if (parts.every(Boolean)) {
        units = parts.map((x) => x[1]);
        text = '';
      }
    } else if (kind === 'stuck') {
      const b = t.match(/^(?:blocked|skipped|STALLED|stalled) ([\w.-]+)(?::)?\s*(?:\((.*)\))?$/s);
      if (b) [units, text] = [[b[1]], b[2] || ''];
    }
    // "x blocked (why) → one retry x-fix" repeats the "blocked x (why)" beside it
    if (kind === 'stuck' && !units.length) {
      const again = t.match(/^([\w.-]+) blocked \(.*\) → (.*)$/s);
      const was = again && out.find((e) => e.kind === 'stuck' && e.units.includes(again[1]));
      if (was) {
        was.text = [was.text, again[2]].filter(Boolean).join(' → ');
        continue;
      }
    }
    const all = /^(gc freed|low disk)/.test(t); // the whole Mac's, whatever project was named before it
    out.push({ at: f.at, kind, repo: all ? null : repo, text: text.replace(/ \(by you\)/, ''), units });
  }
  return out;
}

/** The feed, newest first, as days of events: [{ day, events }]. `day` is the local date's string. */
export function byDay(feed, names) {
  const days = [];
  for (const f of [...feed].reverse()) {
    const day = new Date(f.at).toDateString();
    if (days.at(-1)?.day !== day) days.push({ day, events: [] });
    days.at(-1).events.push(...events(f, names));
  }
  return days.filter((d) => d.events.length);
}
