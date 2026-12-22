// What a background session is doing or how it ended, read from the transcript Claude Code keeps of it
// (~/.claude/projects/<folder>/<session>.jsonl). Free and instant: no question to Claude.

import { closeSync, fstatSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { refused, saying } from './claude.mjs';
import { projectsDir, slug } from './match.mjs';
import { turnEndedAt } from './reap.mjs';
import { worktreeName } from './units.mjs';

function tail(path, bytes) {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/** The transcript of a unit's session: its worktree's newest one, the one of its agent first. */
export function unitTranscript(r, u) {
  const found = [];
  for (const [cwd, any] of [[join(r.path, '.claude', 'worktrees', worktreeName(u)), true], [r.path, false]]) {
    const dir = join(projectsDir(), slug(cwd));
    let files = [];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith('.jsonl') && (any || (u.agent && f.startsWith(u.agent))));
    } catch {
      continue;
    }
    for (const f of files) found.push({ path: join(dir, f), mine: Boolean(u.agent && f.startsWith(u.agent)), at: statSync(join(dir, f)).mtimeMs });
    if (found.length) break;
  }
  return found.sort((a, b) => b.mine - a.mine || b.at - a.at)[0]?.path || null;
}

const DENIED = /permission|not allowed|denied|requires approval|was refused|blocked by (a )?hook/i;
const flat = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x?.text || '').join(' ') : '');
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * A transcript's text in short: { steps: [{ at, text, say? }] (newest last), now, last (its last words),
 * denied (refused actions), edited (files), at, over (its turn ended, ms) }. Pure, so a test can feed it.
 */
export function readTranscript(text, { steps: max = 12 } = {}) {
  const steps = [];
  const denied = [];
  const edited = new Set();
  let last = null;
  let at = null;
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue;
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      continue; // the tail's first line is cut
    }
    if (j.isSidechain) continue; // a helper's own steps
    if (j.timestamp) at = j.timestamp;
    const content = Array.isArray(j.message?.content) ? j.message.content : [];
    if (j.type === 'assistant') {
      for (const b of content) {
        if (b.type === 'text' && b.text?.trim()) {
          last = b.text.trim();
          steps.push({ at: j.timestamp, say: true, text: clip(last.replace(/\s+/g, ' '), 400) });
        } else if (b.type === 'tool_use') {
          if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(b.name) && b.input?.file_path) edited.add(b.input.file_path);
          const say = saying(b.name, b.input);
          if (steps.at(-1)?.text !== say) steps.push({ at: j.timestamp, text: say });
        }
      }
    } else if (j.type === 'user') {
      for (const b of content) if (b.type === 'tool_result' && b.is_error && DENIED.test(flat(b.content))) denied.push(clip(flat(b.content).replace(/\s+/g, ' ').trim(), 160));
    }
  }
  return { steps: steps.slice(-max), now: steps.at(-1)?.text || null, last: last && clip(last, 1500), denied: [...new Set(denied)], edited: [...edited], at, over: turnEndedAt(text) };
}

/** readTranscript of a unit, or null when there is no transcript (any more). */
export function unitSession(r, u, { bytes = 512 << 10, steps } = {}) {
  try {
    const path = unitTranscript(r, u);
    return path ? readTranscript(tail(path, bytes), { steps }) : null;
  } catch {
    return null;
  }
}

const seen = new Map(); // unit → { path, at, now }: a transcript is read again only when it grew
/** Why a session ended without work, when something outside it ended it: for the unit's result line. */
export function endNote(r, u) {
  const last = unitSession(r, u, { bytes: 64 << 10 })?.last || '';
  if (refused(last)) return 'Claude’s safety check stopped it';
  return /^API Error/i.test(last) ? last.replace(/\s+/g, ' ').slice(0, 120) : null;
}

/** One line: what a running unit is doing right now. */
export function unitNow(r, u) {
  const key = `${r.name}/${u.id}`;
  try {
    const hit = seen.get(key);
    const path = hit?.agent === u.agent ? hit.path : unitTranscript(r, u);
    if (!path) return null;
    const at = statSync(path).mtimeMs;
    if (hit?.at === at && hit.path === path) return hit.now;
    const now = readTranscript(tail(path, 96 << 10)).now;
    seen.set(key, { agent: u.agent, path, at, now });
    return now;
  } catch {
    return null;
  }
}

const sentence = (s) => {
  const t = String(s || '').replace(/```[\s\S]*?```/g, ' ').split('\n').map((l) => l.replace(/^[#>\s*-]+/, '').trim()).filter(Boolean).join(' ').replace(/[*`]/g, '').replace(/\s+/g, ' ');
  const end = t.slice(60).search(/[.!?](\s|$)/);
  return clip(end >= 0 ? t.slice(0, 61 + end) : t, 240);
};
/** What a unit is about, in a sentence or two for a person: the planner's `about`, else made from what the unit carries. */
export function about(u) {
  if (u.about) return u.about;
  if (u.carry) return `Brings the repairs of ${u.carry.from} into ${u.carry.into} and sorts out where both changed the same code.`;
  const red = u.kind === 'fix' && String(u.scope || '').match(/red lane (\S+): (\S+) since (\S+)/);
  if (red) return `The ${red[2]} tests broke in ${red[1]} after ${red[3].replace(/^worktree-/, '')} landed. This finds out why and repairs it, or takes that change back out.`;
  return sentence(u.brief) || sentence(u.must?.[0]?.replace(/\s*\[§.*\]$/, '')) || sentence(u.done) || null;
}
