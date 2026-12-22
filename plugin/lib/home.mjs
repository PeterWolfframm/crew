// Where crew keeps its machine-wide state (registered repos, the current run, queues, the feed, the
// runner's status and the notification log). CREW_HOME overrides it (tests use a temp dir).
import { homedir } from 'node:os';
import { join } from 'node:path';

export const crewHome = () => process.env.CREW_HOME || join(homedir(), '.crew');
export const crewPath = (...parts) => join(crewHome(), ...parts);
