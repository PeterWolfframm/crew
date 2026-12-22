// Force mode, per project (~/.crew/force.json { <name>: { since, by, finalFix? } }): everything queued
// lands as fast as its width allows and nothing waits for a test. While fix units are open only they
// start; then the queue goes. No first-debug hold, no later wave, no land tests, no revert, no
// stabilize, no fix unit per red. The lane is tested after every land. Once the queue is empty and
// everything is in, one major fix unit makes the lane green; when it ends, force mode ends.
// Shared by the tick, the runner, the land (no land tests) and the app.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { crewPath } from './home.mjs';

export const forceFile = () => crewPath('force.json');

export function readForce() {
  try {
    return JSON.parse(readFileSync(forceFile(), 'utf8')) || {};
  } catch {
    return {};
  }
}

/** The force record of a project, or null when force mode is off there. */
export const forcing = (name, all = readForce()) => all[name] || null;

/** The same for a main checkout's path (the land knows no names): looked up in crew's registry. */
export function forcingAt(main, all = readForce()) {
  if (!Object.keys(all).length) return null;
  try {
    const name = JSON.parse(readFileSync(crewPath('repos.json'), 'utf8')).find((r) => r.path === main)?.name;
    return name ? forcing(name, all) : null;
  } catch {
    return null;
  }
}

/** Sets (a record), merges (a patch, when on already) or clears (null) a project's force mode. Returns the record. */
export function setForce(name, rec) {
  const all = readForce();
  if (rec) all[name] = { ...(all[name] || {}), ...rec };
  else delete all[name];
  mkdirSync(dirname(forceFile()), { recursive: true });
  const tmp = `${forceFile()}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`);
  renameSync(tmp, forceFile());
  return all[name] || null;
}
