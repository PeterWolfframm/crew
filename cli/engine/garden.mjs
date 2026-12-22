// The garden: nightgarden (a live pixel greenhouse of the run) served next to crew, so it is always at
// one address: http://garden.localhost:4790 (macOS and every browser resolve *.localhost to loopback,
// no /etc/hosts entry). crew starts it when it starts (the status screen, crew start/go, the loop) and
// the loop checks it every tick, so a garden that died comes back within one tick. It runs detached:
// it outlives the crew process that started it, and one garden serves every crew window.
//   ~/.crew/garden.json  optional { dir, port, host, off }: dir defaults to ~/Code/nightgarden
//   ~/.crew/garden.log   what it printed
//   CREW_GARDEN=off      never start it

import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { crewPath } from '../../plugin/lib/home.mjs';
import { cleanEnv } from './bg.mjs';
import { readJson } from './state.mjs';

export const gardenLog = () => crewPath('garden.log');

/** { dir, port, host, off, url, cli } from ~/.crew/garden.json over the defaults. */
export function gardenConfig(env = process.env) {
  const c = readJson(crewPath('garden.json'), {}) || {};
  const port = Number(c.port) || 4790;
  const host = c.host || 'garden.localhost';
  const dir = c.dir || join(homedir(), 'Code', 'nightgarden');
  const off = c.off === true || /^(off|0|false|no)$/i.test(env.CREW_GARDEN || '');
  return { dir, port, host, off, url: `http://${host}:${port}`, cli: join(dir, 'src', 'cli.mjs') };
}

/** True when something answers /api/garden on the port within `ms`. */
export function gardenUp(port, ms = 800) {
  return new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/garden', method: 'GET', timeout: ms }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
    req.end();
  });
}

let lastSpawn = 0;
/**
 * Starts the garden unless it answers. Returns { state, url, pid?, why? }:
 * up (already serving) · started · starting (spawned < 60 s ago, not up yet) · off · missing (no
 * nightgarden at dir).
 */
export async function ensureGarden({ spawnFn = spawn, up = gardenUp, now = Date.now(), env = process.env } = {}) {
  const c = gardenConfig(env);
  if (c.off) return { state: 'off', url: c.url };
  if (await up(c.port)) return { state: 'up', url: c.url };
  if (!existsSync(c.cli)) return { state: 'missing', url: c.url, why: `no ${c.cli} (set dir in ${crewPath('garden.json')})` };
  if (now - lastSpawn < 60_000) return { state: 'starting', url: c.url };
  lastSpawn = now;
  mkdirSync(crewPath(), { recursive: true });
  const fd = openSync(gardenLog(), 'a');
  const child = spawnFn(process.execPath, [c.cli, '--port', String(c.port)], { cwd: c.dir, detached: true, stdio: ['ignore', fd, fd], env: cleanEnv(env) });
  child.on?.('error', () => {});
  child.unref?.();
  closeSync(fd);
  return { state: 'started', url: c.url, pid: child.pid };
}

/** One line for a person: where the garden is, or why it is not there. */
export function gardenLine(r) {
  if (r.state === 'off') return 'garden: off (CREW_GARDEN / garden.json)';
  if (r.state === 'missing') return `garden: not started, ${r.why}`;
  return `garden: ${r.url}${r.state === 'started' ? ` (started, pid ${r.pid})` : r.state === 'starting' ? ' (starting)' : ''}`;
}
