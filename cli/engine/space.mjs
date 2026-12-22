// Free up disk: what crew's worktrees hold, per project, and giving it back.
//   folders   worktrees that are merged, clean and idle: removed with their branch (gc.mjs, its rules)
//   caches    build output (`crew.buildDirs`) in the idle worktrees that stay: their work is untouched,
//             the next build there takes longer. Only dirs git ignores and nothing tracked is in.
// Never the main checkout, a lane, the gate's or the land's own checkout, a locked worktree, or one a
// session or a unit works in. Every removal finds its targets again: the list you saw may be old.

import { existsSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { runGit } from '../../plugin/lib/lanes/core.mjs';
import { apply, report, sizeGB } from '../../plugin/lib/gc.mjs';
import { project } from '../../plugin/lib/lanes/project.mjs';
import { readQueue } from './state.mjs';
import { worktreeName } from './units.mjs';

const round = (n) => Math.round(n * 10) / 10;
const sum = (l) => round(l.reduce((n, x) => n + (x.gb || 0), 0));

/** The build dirs in a worktree that can go: there, ignored, nothing tracked inside. */
export function cacheDirs(path, dirs) {
  return dirs.filter((d) => existsSync(join(path, d)) && runGit(path, 'check-ignore', '-q', d).ok && !runGit(path, 'ls-files', '--', d).out);
}

/** Pure: may this worktree's caches go? (It need not be merged, or clean: its files stay.) */
export const idle = (e, busy = new Set()) => !e.eligible && e.reason !== 'main checkout' && !e.prunable && !e.lane && !e.locked && e.holder !== 'held' && !e.snapshot && e.session === false && !busy.has(basename(e.path));

function find(r, { measure = true, gc = report } = {}) {
  const rep = gc(r.path, { measure });
  const busy = new Set(readQueue(r.name).units.filter((u) => u.state === 'running').map(worktreeName));
  // a unit at work counts even when `claude agents` does not list it yet
  rep.entries = rep.entries.map((e) => (e.eligible && busy.has(basename(e.path)) ? { ...e, eligible: false, reason: 'a unit works in it' } : e));
  const dirs = project(r.path).crew?.buildDirs || ['dist', 'target'];
  const caches = rep.entries.filter((e) => idle(e, busy)).map((e) => ({ path: e.path, dirs: cacheDirs(e.path, dirs) })).filter((x) => x.dirs.length);
  return { rep, caches };
}

/** { <project>: { folders: [{ name, gb }], caches: [{ name, gb }], foldersGB, cachesGB } } */
export function space(repos, o = {}) {
  return Object.fromEntries(
    repos.map((r) => {
      try {
        const { rep, caches } = find(r, o);
        const folders = rep.entries.filter((e) => e.eligible).map((e) => ({ name: basename(e.path), gb: e.sizeGB }));
        const held = caches.map((c) => ({ name: basename(c.path), gb: round(c.dirs.reduce((n, d) => n + (sizeGB(join(c.path, d)) || 0), 0)) }));
        return [r.name, { folders, caches: held, foldersGB: sum(folders), cachesGB: sum(held) }];
      } catch (e) {
        return [r.name, { folders: [], caches: [], foldersGB: 0, cachesGB: 0, error: String(e.message).split('\n')[0] }];
      }
    }),
  );
}

/** Frees `what` ('folders' | 'caches') in the given projects. { removed, freedGB, errors: [{ path, why }] } */
export function freeUp(repos, what, o = {}) {
  const out = { removed: 0, freedGB: 0, errors: [] };
  for (const r of repos) {
    const { rep, caches } = find(r, { ...o, measure: what === 'folders' });
    if (what === 'folders') {
      const x = apply(rep);
      out.removed += x.removed.length;
      out.freedGB += x.freedGB;
      out.errors.push(...x.errors);
      continue;
    }
    for (const c of caches) {
      for (const d of c.dirs) {
        const gb = sizeGB(join(c.path, d)) || 0;
        try {
          rmSync(join(c.path, d), { recursive: true, force: true });
          out.freedGB += gb;
        } catch (e) {
          out.errors.push({ path: join(c.path, d), why: String(e.message).split('\n')[0] });
        }
      }
      out.removed++;
    }
  }
  out.freedGB = round(out.freedGB);
  return out;
}
