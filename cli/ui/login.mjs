// Start the app when you log in: a launchd agent that runs `crew app start` once per login. It only
// starts the app; a run and its loop are not touched. The app keeps replacing itself as before, so
// launchd does not keep it alive.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { crewPath } from '../../plugin/lib/home.mjs';

export const LABEL = 'com.crew.app';
export const loginPlist = () => process.env.CREW_LOGIN_PLIST || join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
const CREW = join(import.meta.dirname, '..', 'bin', 'crew.mjs');
const x = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function plist({ node = process.execPath, path = process.env.PATH, home = process.env.CREW_HOME } = {}) {
  const env = { PATH: path, HOME: homedir(), ...(home ? { CREW_HOME: home } : {}) };
  const log = x(crewPath('app.log'));
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>${x(node)}</string><string>${x(CREW)}</string><string>app</string><string>start</string></array>
  <key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${k}</key><string>${x(v)}</string>`).join('')}</dict>
  <key>RunAtLoad</key><true/>
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key><string>${log}</string>
  <key>StandardErrorPath</key><string>${log}</string>
</dict>
</plist>
`;
}

export const atLogin = () => existsSync(loginPlist());
const launchctl = (...args) => spawnSync('launchctl', args, { encoding: 'utf8', timeout: 20_000 });

export function setLogin(on, { platform = process.platform, ctl = launchctl } = {}) {
  if (platform !== 'darwin') throw new Error('starting at login works on a Mac only');
  const domain = `gui/${process.getuid()}`;
  ctl('bootout', `${domain}/${LABEL}`); // not loaded: nothing to do
  if (!on) {
    rmSync(loginPlist(), { force: true });
    return false;
  }
  mkdirSync(crewPath(), { recursive: true });
  mkdirSync(dirname(loginPlist()), { recursive: true });
  writeFileSync(loginPlist(), plist());
  let r;
  for (let i = 0; i < 4; i++) {
    r = ctl('bootstrap', domain, loginPlist());
    if (r.status === 0) return true;
    spawnSync('sleep', ['0.7']); // launchd has not let go of the old one yet
  }
  rmSync(loginPlist(), { force: true });
  throw new Error(`launchd did not take it: ${String(r.stderr || r.stdout || '').trim().slice(0, 200)}`);
}
