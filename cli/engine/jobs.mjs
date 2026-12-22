// Work Claude does for crew that takes minutes (cutting a plan, finding work, arranging a queue), one
// file each, so every window shows the same thing whoever started it, and a restarted app still knows.
//   ~/.crew/jobs/<id>.json  { id, kind: 'cut'|'auto'|'arrange', repo, what, title?, paths?, by: 'app'|'crew',
//                             at, pid, progress?, endedAt?, ok?, error?, result?, followed? }
// The app writes the record when you click and passes its id on (CREW_JOB); the `crew plan` it starts
// takes it over with its own pid. A record whose process is gone without an end was interrupted.

import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { crewPath } from '../../plugin/lib/home.mjs';
import { alive, readJson, writeJson } from './state.mjs';

const dir = () => crewPath('jobs');
const path = (id) => crewPath('jobs', `${id}.json`);
const KEEP_MS = 24 * 3_600_000;
const GRACE_MS = 5000; // between the click and the child taking over
let n = 0;

export const readJob = (id) => readJson(path(id), null);
export function writeJob(id, patch) {
  mkdirSync(dir(), { recursive: true });
  return writeJson(path(id), { ...readJob(id), ...patch });
}

export function openJob(info) {
  for (const j of allJobs()) if (Date.now() - Date.parse(j.at) > KEEP_MS && !running(j)) rmSync(path(j.id), { force: true });
  const id = `${Date.now().toString(36)}-${process.pid}-${++n}`;
  return writeJob(id, { id, by: 'crew', ...info, at: new Date().toISOString(), pid: process.pid });
}

/** Every record, oldest first. */
export function allJobs() {
  let files = [];
  try {
    files = readdirSync(dir());
  } catch {
    return [];
  }
  return files.filter((f) => f.endsWith('.json')).flatMap((f) => readJob(f.slice(0, -5)) || []).filter((j) => j.id && j.at).sort((a, b) => (a.at < b.at ? -1 : 1));
}
export const running = (j) => !j.endedAt && (alive(j.pid) || Date.now() - Date.parse(j.at) < GRACE_MS);
export const liveJobs = () => allJobs().filter(running);

/**
 * Does `work(progress)` under a record: the app's (CREW_JOB) or a new one. `answer(result)` is what
 * the record keeps of the result.
 */
export async function asJob(info, work, answer = (x) => x) {
  const given = process.env.CREW_JOB && readJob(process.env.CREW_JOB);
  const { id } = given ? writeJob(given.id, { pid: process.pid }) : openJob(info);
  let last = 0;
  let step = null;
  const progress = (p) => {
    if (p.step === step && Date.now() - last < 700) return;
    last = Date.now();
    step = p.step;
    writeJob(id, { progress: p });
  };
  try {
    const res = await work(progress);
    writeJob(id, { endedAt: new Date().toISOString(), ok: true, result: answer(res) });
    return res;
  } catch (e) {
    writeJob(id, { endedAt: new Date().toISOString(), ok: false, error: String(e.message).slice(0, 400) });
    throw e;
  }
}
