// Which version of crew's code this is: the newest change under cli/ and plugin/lib. A process that
// stays up (the loop, the app's server) notes it when it starts; when it differs later, that process
// runs old code and is replaced (bg.mjs renewLoop, ui/server.mjs ensureApp).

import { spawnSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..', '..');
const CREW = join(ROOT, 'cli', 'bin', 'crew.mjs');

function newest(dir, match, n = 0) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) n = newest(join(dir, e.name), match, n);
    else if (match.test(e.name)) n = Math.max(n, statSync(join(dir, e.name)).mtimeMs);
  }
  return n;
}

export const buildId = () => String(Math.round(newest(join(ROOT, 'plugin', 'lib'), /\.(mjs|json)$/, newest(join(ROOT, 'cli'), /\.(mjs|json)$/))));
/** The page's own files: an open page reloads itself when they change. */
export const webId = () => String(Math.round(newest(join(ROOT, 'cli', 'ui', 'web'), /\.(js|css|html)$/)));

/** The code changed since `mine`, nobody is still saving files (20 s quiet), and the new code loads. */
export function newCodeReady(mine, { quietMs = 20_000, check = () => spawnSync(process.execPath, [CREW, 'loop', '--check'], { stdio: 'ignore', timeout: 30_000 }).status === 0 } = {}) {
  const now = buildId();
  return now !== mine && Date.now() - Number(now) >= quietMs && check();
}
