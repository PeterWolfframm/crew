// The runner's launchd agent: ~/Library/LaunchAgents/com.crew.runner.plist, kept alive, at
// standard priority and normal nice (the stages inherit both: Background QoS pinned them to the
// efficiency cores with throttled IO, nice 10 left them the scraps of a machine busy with units, and
// the gates ran out of time or failed their timing tests). PATH is the one of
// the shell that installs it, so the check commands (cargo, uv, node …) resolve as they do for you.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { crewPath } from '../../plugin/lib/home.mjs';

export const LABEL = 'com.crew.runner';
export const plistPath = () => join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
const RUNNER = join(import.meta.dirname, 'runner.mjs');
const domain = () => `gui/${process.getuid()}`;
const x = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function plist({ node = process.execPath, path = process.env.PATH, home = process.env.CREW_HOME } = {}) {
  const env = { PATH: path, HOME: homedir(), ...(home ? { CREW_HOME: home } : {}) };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>${x(node)}</string><string>${x(RUNNER)}</string><string>loop</string></array>
  <key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${k}</key><string>${x(v)}</string>`).join('')}</dict>
  <key>KeepAlive</key><true/>
  <key>RunAtLoad</key><true/>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>ProcessType</key><string>Standard</string>
  <key>StandardOutPath</key><string>${x(crewPath('runner', 'launchd.log'))}</string>
  <key>StandardErrorPath</key><string>${x(crewPath('runner', 'launchd.log'))}</string>
</dict>
</plist>
`;
}

export const loaded = () => spawnSync('launchctl', ['print', `${domain()}/${LABEL}`], { stdio: 'ignore' }).status === 0;
/** The pid launchd runs it as, or null. */
export function runningPid() {
  const r = spawnSync('launchctl', ['print', `${domain()}/${LABEL}`], { encoding: 'utf8' });
  const m = r.status === 0 && r.stdout.match(/^\s*pid = (\d+)/m);
  return m ? Number(m[1]) : null;
}
const pause = (ms) => spawnSync('sleep', [String(ms / 1000)]);

/**
 * (Re)loads the agent. A bootout returns before launchd has let go of the job, and a bootstrap in
 * that window fails with "5: Input/output error" while `loaded()` still sees the old job: that
 * reported a runner that was gone as loaded. So: wait for the bootout, retry the bootstrap, and
 * count it only once launchd runs the new job.
 */
export function install({ waitMs = 15_000 } = {}) {
  mkdirSync(crewPath('runner'), { recursive: true });
  mkdirSync(join(homedir(), 'Library', 'LaunchAgents'), { recursive: true });
  if (loaded()) spawnSync('launchctl', ['bootout', `${domain()}/${LABEL}`], { stdio: 'ignore' });
  for (let t = 0; loaded() && t < waitMs; t += 250) pause(250);
  writeFileSync(plistPath(), plist());
  let out = '';
  for (let attempt = 0; attempt < 5; attempt++) {
    const r = spawnSync('launchctl', ['bootstrap', domain(), plistPath()], { encoding: 'utf8' });
    out = `${r.stdout || ''}${r.stderr || ''}`.trim();
    if (r.status === 0) break;
    pause(1000 * (attempt + 1));
  }
  for (let t = 0; !runningPid() && t < waitMs; t += 250) pause(250);
  const pid = runningPid();
  return { ok: Boolean(pid), pid, out };
}

export function uninstall() {
  spawnSync('launchctl', ['bootout', `${domain()}/${LABEL}`], { stdio: 'ignore' });
  rmSync(plistPath(), { force: true });
  return { ok: !loaded() };
}

/** Loads the runner if it isn't: what a run start calls. */
export const ensure = () => (runningPid() && existsSync(plistPath()) ? { ok: true, already: true } : install());
