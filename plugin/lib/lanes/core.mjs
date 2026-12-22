// Lanes: the shared ground of the crew pipeline. Agent branches land in the integration lane ("dev"
// by default) without tests; the crew runner tests the lane in the background (gate.mjs); main only
// moves by a release to a gate-green lane commit. Everything here takes `cwd` (any checkout of the
// repo), so the hooks, the `lanes` CLI, the crew engine and the tests in throwaway repos share it.
//
// State that every worktree sees lives in the git common dir, untracked:
//   <common>/lanes.json        lanes, the active land lane, per-branch pins, release mode, auto-release
//   <common>/land.lock         one land at a time (stale after 10 min)
//   <common>/release.lock      one release at a time (stale after 4 h: a release pushes + gates)
//   <common>/gate/             status.json, runs/<sha>.json, releases.json (gate.mjs)

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { uptime } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const DEFAULTS = Object.freeze({
  land: 'dev',
  lanes: ['dev'],
  pins: {},
  predecessors: {},
  retired: [],
  release: { mode: 'manual' },
  autoReleaseUntil: null,
  gate: { lastFullE2eSha: null, lastGateAt: null },
});
export const RELEASE_MODES = ['manual', 'auto', 'hold'];

// every sync git call is bounded: a hung git would block the runner's event loop (and its heartbeat)
const GIT_TIMEOUT_MS = 5 * 60_000;
export const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20, timeout: GIT_TIMEOUT_MS }).trim();
export const tryGit = (cwd, ...args) => {
  try {
    return git(cwd, ...args);
  } catch {
    return null;
  }
};
/** Runs git and returns { ok, out } instead of throwing (out: stdout + stderr). */
export function runGit(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20, timeout: GIT_TIMEOUT_MS });
  return { ok: r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}`.trim() };
}
export const rev = (cwd, ref) => tryGit(cwd, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`);
export const isAncestor = (cwd, a, b) => runGit(cwd, 'merge-base', '--is-ancestor', a, b).ok;
export const readJson = (file, fallback = null) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
};
export function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** The git common dir (shared by all worktrees) and the main checkout M (the non-bare worktree that owns it). */
export function repo(cwd) {
  const common = resolve(cwd, git(cwd, 'rev-parse', '--git-common-dir'));
  return { common, main: dirname(common), gate: join(common, 'gate') };
}

export function readState(cwd) {
  const s = readJson(join(repo(cwd).common, 'lanes.json'), {}) || {};
  const state = { ...DEFAULTS, ...s, pins: { ...s.pins }, predecessors: { ...s.predecessors }, retired: [...(s.retired || [])], release: { ...DEFAULTS.release, ...s.release }, gate: { ...DEFAULTS.gate, ...s.gate } };
  // lanes.json written before crew (the per-repo pipelines) called the auto-release end `nightUntil`
  if (state.autoReleaseUntil == null && s.nightUntil) state.autoReleaseUntil = s.nightUntil;
  delete state.nightUntil;
  delete state.ci;
  if (!state.lanes.includes(state.land)) state.lanes = [...state.lanes, state.land];
  state.retired = state.retired.filter((l) => l !== state.land); // the land lane is never retired
  return state;
}
export function writeState(cwd, state) {
  writeJson(join(repo(cwd).common, 'lanes.json'), state);
  return state;
}
export const updateState = (cwd, fn) => writeState(cwd, fn(readState(cwd)) || readState(cwd));

/**
 * The lane a branch lands in: its pin when it has one, else the land lane. A pin keeps the units
 * that branched from a red lane landing there (with the fix unit) while the rest of the run lands
 * in a fresh escape lane (red-lane recovery in the crew engine, cli/engine/tick.mjs).
 */
export const laneFor = (state, branch) => state.pins?.[branch] || state.land;

/** Lanes the runner gates and status shows: every known lane except the retired ones. */
export const liveLanes = (state) => state.lanes.filter((l) => !state.retired.includes(l));

/** Timed auto-release (a crew run sets it until its green-by time) is on while it is in the future. */
export const autoReleaseActive = (state, now = Date.now()) => Boolean(state.autoReleaseUntil) && Date.parse(state.autoReleaseUntil) > now;
/** Whether a green gate should release by itself: mode auto, or a crew run's window (unless hold). */
export const autoRelease = (state, now = Date.now()) => state.release.mode === 'auto' || (state.release.mode !== 'hold' && autoReleaseActive(state, now));

/** "off" | "HH:MM" (the next one: earlier than now means tomorrow) | an ISO string → ISO string or null. */
export function parseUntil(arg, now = new Date()) {
  if (!arg || arg === 'off') return null;
  if (/^\d{1,2}:\d{2}$/.test(arg)) {
    const [h, m] = arg.split(':').map(Number);
    if (h > 23 || m > 59) throw new Error(`not a time: ${arg}`);
    const d = new Date(now);
    d.setHours(h, m, 0, 0);
    if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
    return d.toISOString();
  }
  const d = new Date(arg);
  if (Number.isNaN(d.getTime())) throw new Error(`not a time: ${arg} (HH:MM, an ISO string, or off)`);
  return d.toISOString();
}

/** First-parent commits of `ref` after `since` (exclusive), oldest first: the lands since a known commit. */
export function firstParentSince(cwd, ref, since) {
  const range = since ? [`${since}..${ref}`] : [ref];
  return (tryGit(cwd, 'rev-list', '--first-parent', '--reverse', ...range) || '').split('\n').filter(Boolean);
}

/** Every worktree git knows about: { path, branch|null, head, detached, prunable }. */
export function worktrees(cwd) {
  const list = [];
  let cur = null;
  for (const line of git(cwd, 'worktree', 'list', '--porcelain').split('\n')) {
    if (line.startsWith('worktree ')) list.push((cur = { path: line.slice(9), branch: null, head: null, detached: false, prunable: false }));
    else if (!cur) continue;
    else if (line.startsWith('HEAD ')) cur.head = line.slice(5);
    else if (line.startsWith('branch ')) cur.branch = line.slice(7).replace('refs/heads/', '');
    else if (line === 'detached') cur.detached = true;
    else if (line === 'prunable' || line.startsWith('prunable ')) cur.prunable = true;
  }
  return list.filter((w) => !w.prunable && existsSync(w.path));
}
/** The worktree that has `branch` checked out, or null. */
export const worktreeOf = (cwd, branch) => worktrees(cwd).find((w) => w.branch === branch)?.path || null;

/** Files git reports as uncommitted in a checkout (porcelain paths). */
// not tryGit: its trim() eats the first entry's leading status space, so ` M kit` read as `it`
export const dirtyFiles = (cwd) =>
  (spawnSync('git', ['status', '--porcelain', '-z', '--untracked-files=all'], { cwd, encoding: 'utf8', maxBuffer: 64 << 20, timeout: GIT_TIMEOUT_MS }).stdout || '')
    .split('\0')
    .filter((e) => e.length > 3)
    .map((e) => e.slice(3));

/** A hash of HEAD plus every uncommitted change, so a hook can tell "nothing changed" from "something did". */
export function fingerprint(cwd) {
  const h = createHash('sha256');
  h.update(tryGit(cwd, 'rev-parse', 'HEAD') || '');
  h.update(tryGit(cwd, 'diff', 'HEAD') || '');
  h.update((tryGit(cwd, 'status', '--porcelain', '--untracked-files=all') || '').split('\n').sort().join('\n'));
  return h.digest('hex');
}

/**
 * Whether the process that wrote something at `sinceMs` is still running. A pid alone is not
 * enough: after a reboot the same number belongs to some other process, so anything written before
 * the boot is dead whatever `kill -0` says.
 */
export function alive(pid, sinceMs = Date.now()) {
  if (sinceMs < Date.now() - uptime() * 1000) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/**
 * Whether the mkdir lock at `dir` is held: it exists, is younger than staleMin, and the owner pid
 * lock() wrote into it is still running. A dead owner (a gate killed by a Bash timeout, OOM, a
 * reboot) never ran its release function, so its lock would otherwise block everyone until stale.
 */
export function lockHeld(dir, staleMin) {
  let mtimeMs;
  try {
    mtimeMs = statSync(dir).mtimeMs;
  } catch {
    return false;
  }
  if ((Date.now() - mtimeMs) / 60000 >= staleMin) return false;
  const pid = Number(/ pid (\d+)$/.exec(lockOwner(dir) || '')?.[1]);
  return !pid || alive(pid, mtimeMs);
}

/**
 * A mkdir lock in the common dir. Returns a release function, or null when someone else holds it
 * (see lockHeld: a live owner, not older than staleMin).
 */
export function lock(dir, owner, staleMin) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(dir);
      writeFileSync(join(dir, 'owner'), `${owner} ${new Date().toISOString()} pid ${process.pid}\n`);
      return () => rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (!existsSync(dir)) continue; // released between mkdir and the check
      if (lockHeld(dir, staleMin)) return null;
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return null;
}
export const lockOwner = (dir) => {
  try {
    return readFileSync(join(dir, 'owner'), 'utf8').trim() || 'unknown';
  } catch {
    return existsSync(dir) ? 'unknown' : null;
  }
};

/**
 * Points a dedicated detached worktree of M at `rev` (created on first use). Only for checkouts
 * nobody edits: `gate` (the gate's own snapshot), `land` (scratch merges when the lane is checked
 * out nowhere). node_modules is linked from M, so typecheck/test/e2e work in the snapshot too.
 */
export function snapshot(cwd, ref = 'main', name = 'gate', { scratch = false } = {}) {
  const { main } = repo(cwd);
  const path = join(main, '.claude', 'worktrees', name);
  const sha = git(cwd, 'rev-parse', '--verify', `${ref}^{commit}`);
  if (!existsSync(path)) git(main, 'worktree', 'add', '--detach', path, sha);
  else {
    if (scratch) {
      // Our own merge scratch: whatever a crashed land left behind goes
      runGit(path, 'merge', '--abort');
      git(path, 'reset', '--quiet', '--hard');
      git(path, 'clean', '-fdq');
    } else if (tryGit(path, 'status', '--porcelain', '--untracked-files=no', '--ignore-submodules=all')) {
      // (a submodule's checkout is ours to reset below: a stale one is no edit)
      throw new Error(`${path} has local changes; it is the ${name} snapshot and should never be edited`);
    }
    git(path, 'checkout', '--quiet', '--detach', sha);
  }
  const subs = checkoutSubmodules(path, { force: true });
  if (!subs.ok) throw new Error(`the ${name} snapshot can't check out ${subs.missing.map((m) => `${m.path} ${m.sha.slice(0, 9)}`).join(', ')}: submodule pin missing (on no remote and not in the main checkout); push it`);
  if (!existsSync(join(path, 'node_modules')) && existsSync(join(main, 'node_modules'))) {
    try {
      execFileSync('ln', ['-s', join(main, 'node_modules'), join(path, 'node_modules')]);
    } catch {
      // a race with another snapshot user: the link is there
    }
  }
  return { path, sha, subject: git(cwd, 'log', '-1', '--format=%s', sha) };
}

/** The submodule gitlinks `ref` records in `cwd`: [{ path, sha }]. */
export const gitlinks = (cwd, ref = 'HEAD') =>
  (tryGit(cwd, 'ls-tree', '-r', ref) || '')
    .split('\n')
    .map((line) => /^160000 commit ([0-9a-f]{40})\t(.+)$/.exec(line))
    .filter(Boolean)
    .map(([, sha, path]) => ({ path, sha }));

/**
 * Makes commit `sha` present in the submodule clone at `cwd`/`path`: from its remote, else from the
 * main checkout's own clone of that submodule — where a pin that was committed but never pushed
 * lives. Returns 'here' | 'remote' | 'local' | null (nowhere).
 */
export function fetchPin(cwd, path, sha) {
  const sub = join(cwd, path);
  if (!existsSync(join(sub, '.git'))) return null; // never let `git -C` fall through to the superproject
  const present = () => runGit(sub, 'cat-file', '-e', `${sha}^{commit}`).ok;
  if (present()) return 'here';
  if (runGit(sub, 'fetch', '--quiet', 'origin').ok && present()) return 'remote';
  if (runGit(sub, 'fetch', '--quiet', 'origin', sha).ok && present()) return 'remote';
  const from = join(repo(cwd).main, path);
  if (resolve(from) === resolve(sub) || !existsSync(join(from, '.git'))) return null;
  return runGit(sub, 'fetch', '--quiet', from, sha).ok && present() ? 'local' : null;
}

/**
 * Checks out every submodule (or `paths`) at the commit HEAD records. When `git submodule update`
 * fails — the pin is on no remote branch, so a fresh clone gets "not our ref" and is left with an
 * empty index that reads ` M kit` — the pin is fetched from the main checkout's clone (`local`) and
 * the checkout retried, so a worktree never ends with an empty submodule. `force` discards the
 * submodule's checkout: only for fresh worktrees, snapshots and checkouts that never happened.
 * @returns {{ ok: boolean, local: {path: string, sha: string}[], missing: {path: string, sha: string}[], out?: string }}
 */
export function checkoutSubmodules(cwd, { force = false, paths = null } = {}) {
  const none = { ok: true, local: [], missing: [] };
  if (!existsSync(join(cwd, '.gitmodules'))) return none;
  const links = gitlinks(cwd).filter((l) => !paths || paths.includes(l.path));
  if (!links.length) return none;
  const update = () => runGit(cwd, 'submodule', 'update', '--init', '--quiet', ...(force ? ['--force'] : []), '--', ...links.map((l) => l.path));
  const first = update();
  if (first.ok) return none;
  const local = [];
  const missing = [];
  for (const l of links) {
    const got = fetchPin(cwd, l.path, l.sha);
    if (got === 'local') local.push(l);
    else if (!got) missing.push(l);
  }
  const again = update();
  return { ok: again.ok && !missing.length, local, missing, out: again.ok ? undefined : again.out || first.out };
}

/**
 * Brings each submodule checkout of a worktree to the commit its branch records, when that is not
 * the agent's work: the checkout is merely behind (merging the lane in moves the gitlink in HEAD,
 * not the checkout, so the worktree reads ` M kit` and looks dirty), or it never happened (an empty
 * index: the pin couldn't be fetched when the worktree was made). A submodule with its own work
 * (local edits, or commits the pointer lacks) is left alone. Never the main checkout: its
 * submodules are the user's.
 */
export function syncSubmodules(cwd) {
  try {
    if (!existsSync(join(cwd, '.gitmodules'))) return [];
    if (resolve(cwd, git(cwd, 'rev-parse', '--git-dir')) === resolve(cwd, git(cwd, 'rev-parse', '--git-common-dir'))) return [];
    const moved = [];
    for (const { path, sha: want } of gitlinks(cwd)) {
      const sub = join(cwd, path);
      if (!existsSync(join(sub, '.git'))) continue;
      const has = tryGit(sub, 'rev-parse', 'HEAD');
      if (has === want) continue;
      if (tryGit(sub, 'ls-files') === '') {
        if (checkoutSubmodules(cwd, { force: true, paths: [path] }).ok) moved.push(path);
        continue;
      }
      if (!has || tryGit(sub, 'status', '--porcelain')) continue;
      if (!fetchPin(cwd, path, want)) continue;
      if (!runGit(sub, 'merge-base', '--is-ancestor', has, want).ok) continue;
      if (checkoutSubmodules(cwd, { paths: [path] }).ok) moved.push(path);
    }
    return moved;
  } catch {
    return [];
  }
}

/** Free GB on the volume that holds `path`. */
export function freeGB(path) {
  const out = execFileSync('df', ['-k', path], { encoding: 'utf8', timeout: 30_000 }).trim().split('\n').pop().split(/\s+/);
  return Number(out[3]) / 1048576;
}

/** A macOS notification; quiet everywhere else and in tests. */
export function notify(title, message) {
  // legacy two-string form; structured events go through lib/notify.mjs (crew notify <event>)
  if (process.platform !== 'darwin' || process.env.LANES_NO_NOTIFY === '1' || process.env.CREW_NOTIFY === 'off') return;
  const q = (s) => String(s).replace(/["\\]/g, ' ').slice(0, 200);
  spawnSync('osascript', ['-e', `display notification "${q(message)}" with title "${q(title)}"`], { stdio: 'ignore', timeout: 10_000 });
}

export const conflictFiles = (cwd) => (runGit(cwd, 'diff', '--name-only', '--diff-filter=U').out || '').split('\n').filter(Boolean);
export const merging = (cwd) => runGit(cwd, 'rev-parse', '-q', '--verify', 'MERGE_HEAD').ok;

/**
 * The commits on lane `from` that are on neither main nor `to` ("<short sha> <subject>", newest
 * first): what a lane switch from `from` to `to` would leave behind unreleased.
 */
export function unreleased(cwd, from, to) {
  const toSha = rev(cwd, `refs/heads/${to}`) || rev(cwd, to);
  if (!rev(cwd, `refs/heads/${from}`) || !toSha) return [];
  const notMain = rev(cwd, 'refs/heads/main') ? ['^refs/heads/main'] : [];
  return (tryGit(cwd, 'log', '--format=%h %s', `refs/heads/${from}`, `^${toSha}`, ...notMain) || '').split('\n').filter(Boolean);
}

/** Every other known lane whose unreleased commits `lane` lacks: [{ lane, commits }] (status warns on these). */
export const laneGaps = (cwd, state, lane = state.land) =>
  state.lanes
    .filter((l) => l !== lane)
    .map((l) => ({ lane: l, commits: unreleased(cwd, l, lane) }))
    .filter((g) => g.commits.length);

/**
 * Merges lane `from` into lane `to` when `to` lacks some of its unreleased commits: in `to`'s
 * worktree when it is checked out, else in the land scratch worktree with a compare-and-swap ref
 * move. A conflict is aborted and nothing moves. Callers hold land.lock (the scratch is shared).
 * Results: nothing | carried | conflict | error
 */
export function carry(cwd, from, to) {
  const commits = unreleased(cwd, from, to);
  if (!commits.length) return { result: 'nothing', from, lane: to, commits };
  const msg = `Carry lane '${from}' into ${to}`;
  const trailer = `Carried: ${commits.length} unreleased commit(s) of ${from} that ${to} lacked`;
  const wt = worktreeOf(cwd, to);
  const old = rev(cwd, `refs/heads/${to}`);
  const where = wt || snapshot(cwd, old, 'land', { scratch: true }).path;
  const m = runGit(where, 'merge', '--no-ff', '--no-edit', '-m', msg, '-m', trailer, `refs/heads/${from}`);
  if (!m.ok) {
    const files = conflictFiles(where);
    if (merging(where)) runGit(where, 'merge', '--abort');
    return { result: 'conflict', from, lane: to, commits, files, why: files.length ? `conflicts in ${files.join(', ')}` : m.out.split('\n').slice(-2).join(' ') };
  }
  const sha = rev(where, 'HEAD');
  if (!wt && !runGit(cwd, 'update-ref', '-m', `carry: ${from}`, `refs/heads/${to}`, sha, old).ok) {
    return { result: 'error', from, lane: to, commits, why: `${to} moved during the carry; try again` };
  }
  return { result: 'carried', from, lane: to, commits, sha };
}

/** carry() under land.lock (it shares the land scratch worktree). Adds result `busy`. */
export function carryLocked(cwd, from, to) {
  const lockDir = join(repo(cwd).common, 'land.lock');
  const release = lock(lockDir, `carry ${from} → ${to}`, 10);
  if (!release) return { result: 'busy', from, lane: to, commits: [], why: `another land in progress: ${lockOwner(lockDir)}` };
  try {
    return carry(cwd, from, to);
  } finally {
    release();
  }
}

/**
 * Creates and/or switches to a lane without dropping the old land lane's unreleased commits: they
 * are carried (merged in) when that merges cleanly, else the switch is refused, naming them (a
 * lane created for the switch is deleted again). `noCarry` skips this on purpose (a red-lane escape
 * that must not take the red commits). Only a checked switch records the old lane as the new one's
 * predecessor, which land() checks before every land.
 * Results: created | switched | refused | busy | error
 */
export function switchLane(cwd, { lane, from = null, create = false, activate = true, noCarry = false }) {
  const prev = readState(cwd).land;
  if (create) {
    if (rev(cwd, `refs/heads/${lane}`)) return { result: 'error', lane, why: `${lane} already exists` };
    git(cwd, 'branch', lane, from || prev);
  } else if (!rev(cwd, `refs/heads/${lane}`)) return { result: 'error', lane, why: `no lane ${lane}` };
  const undo = () => create && runGit(cwd, 'branch', '-D', lane);
  const check = prev !== lane && !noCarry;

  let c = { result: 'nothing', commits: [] };
  if (check) {
    c = carryLocked(cwd, prev, lane);
    if (c.result === 'busy') {
      undo();
      return { ...c, from: prev };
    }
    if (c.result === 'conflict' || c.result === 'error') {
      undo();
      return {
        result: 'refused',
        lane,
        from: prev,
        commits: c.commits,
        files: c.files || [],
        why: `${lane} would lack ${c.commits.length} unreleased commit(s) of ${prev} that do not merge cleanly (${c.why}). Release or fix them first, or pass --no-carry to leave them behind on purpose: ${c.commits.slice(0, 5).join('; ')}`,
      };
    }
  }
  updateState(cwd, (s) => ({
    ...s,
    land: activate ? lane : s.land,
    lanes: [...new Set([...s.lanes, lane])],
    predecessors: check ? { ...s.predecessors, [lane]: prev } : s.predecessors,
  }));
  return { result: create ? 'created' : 'switched', lane, from: prev, active: activate, carried: c.result === 'carried' ? c.commits : [], sha: rev(cwd, `refs/heads/${lane}`) };
}
