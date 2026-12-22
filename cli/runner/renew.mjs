// A runner that still runs an older crew does not know newer settings: one from before the per-project
// Tests switch would test the projects you just switched off. It is asked to stop and launchd starts it
// again on today's code (runner.mjs does the same by itself when it is idle).
import { buildId } from '../engine/build.mjs';
import { readRunner } from '../../plugin/lib/runner-status.mjs';

/** Restarts an idle runner on older code. True when it did. A test in progress is never cut off. */
export function renewRunner({ runner = readRunner(), build = buildId(), kill = process.kill } = {}) {
  if (!runner?.alive || !runner.pid || runner.current || runner.build === build) return false;
  try {
    kill(runner.pid, 'SIGTERM');
    return true;
  } catch {
    return false; // gone already
  }
}
