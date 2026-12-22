// Permission prompts of crew's units, answered in the app. Units are started with a PermissionRequest
// hook (agents.mjs unitFlags → cli/hooks/permission.mjs). When Claude Code is about to ask for a
// permission, the hook writes the question here and waits; the app shows it, and your click goes back
// as the hook's answer, for this one call. Not answered in time: the hook says nothing, and it goes on
// as before (Claude Code's own prompt, which the tick handles).
//   ~/.crew/permissions/<id>.json     { id, at, until, pid, sessionId, cwd, repo, unit, tool, input, hash }
//   ~/.crew/permissions/<id>.answer   { allow, hash, at }
// Claude Code checks an allowed call against the project's deny rules all the same.

import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { crewPath } from '../../plugin/lib/home.mjs';
import { alive, file, readJson, readQueue, writeJson } from './state.mjs';
import { worktreeName } from './units.mjs';

const dir = () => crewPath('permissions');
export const askFile = (id) => join(dir(), `${id}.json`);
export const answerFile = (id) => join(dir(), `${id}.answer`);
const ID = /^[a-z0-9-]{6,60}$/;
/** Minutes a question waits for you (settings.json askMin). */
export const ASK_MIN = 10;

export const askHash = (tool, input) => createHash('sha256').update(JSON.stringify([tool, input])).digest('hex').slice(0, 24);

/** Which unit of which project a session's folder belongs to. */
export function whoseFolder(cwd) {
  const m = String(cwd || '').match(/^(.*)\/\.claude\/worktrees\/([^/]+)/);
  const r = m && (readJson(file.repos(), []) || []).find((x) => x.path === m[1]);
  if (!r) return { repo: null, unit: null };
  const u = readQueue(r.name).units.filter((x) => worktreeName(x) === m[2]).at(-1);
  return { repo: r.name, unit: u?.id || m[2] };
}

export function putAsk({ sessionId, cwd, tool, input, waitMs, now = Date.now() }) {
  mkdirSync(dir(), { recursive: true });
  const id = `${now.toString(36)}-${process.pid}`;
  return writeJson(askFile(id), { id, at: new Date(now).toISOString(), until: new Date(now + waitMs).toISOString(), pid: process.pid, sessionId, cwd, ...whoseFolder(cwd), tool, input, hash: askHash(tool, input) });
}
export const dropAsk = (id) => [askFile(id), answerFile(id)].forEach((f) => rmSync(f, { force: true }));

/** The questions someone still waits on, oldest first. What a dead session left is cleaned up. */
export function openAsks(now = Date.now()) {
  let names = [];
  try {
    names = readdirSync(dir()).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  return names
    .map((f) => readJson(join(dir(), f), null))
    .filter((a) => {
      if (!a?.id || !ID.test(a.id)) return false;
      if (alive(a.pid) && Date.parse(a.until) > now) return !readJson(answerFile(a.id), null);
      if (!alive(a.pid)) dropAsk(a.id);
      return false;
    })
    .sort((a, b) => (a.at < b.at ? -1 : 1));
}

/** Your answer. `hash` is the one of the question you saw: a question that is not exactly that one is refused. */
export function answerAsk(id, allow, hash) {
  const a = ID.test(String(id)) ? openAsks().find((x) => x.id === id) : null;
  if (!a) throw Object.assign(new Error('that question is gone: it was answered already, or its time ran out'), { status: 409 });
  if (a.hash !== hash || askHash(a.tool, a.input) !== hash) throw Object.assign(new Error('that question changed: look at it again'), { status: 409 });
  writeJson(answerFile(id), { allow: allow === true, hash, at: new Date().toISOString() });
  return a;
}

/** The unit waits for your answer in the app: the tick leaves its session alone meanwhile. */
export const asking = (repo, unit) => openAsks().some((a) => a.repo === repo && a.unit === unit);

/** A question in one line, for the feed and the notification. */
export const askLine = (a) => {
  const i = a.input || {};
  return `${a.tool}: ${String(i.command || i.file_path || i.url || i.path || JSON.stringify(i)).replace(/\s+/g, ' ')}`.slice(0, 200);
};
