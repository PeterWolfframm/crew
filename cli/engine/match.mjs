// Which repo a plan belongs to. Plans all land in ~/.claude/plans, whichever repo the session that
// wrote them was in, so crew works it out, most certain first:
//   1. transcript: a session transcript of the repo (~/.claude/projects/<repo slug>[--claude-worktrees-…])
//      that Write/Edit-ed exactly this plan file. Only transcripts touched since a day before the
//      plan's mtime are read. Merely *mentioning* the plan counts only when one repo alone does.
//   2. keyword: the repo's `crew.planKeywords` (or its name) appear in the plan
//   3. otherwise unmatched: the dashboard asks.
// CREW_PLANS_DIR and CREW_PROJECTS_DIR override the two folders (tests).

import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { crewPath } from '../../plugin/lib/home.mjs';
import { readState } from '../../plugin/lib/lanes/core.mjs';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const plansDir = () => process.env.CREW_PLANS_DIR || join(homedir(), '.claude', 'plans');
export const projectsDir = () => process.env.CREW_PROJECTS_DIR || join(homedir(), '.claude', 'projects');

/** Claude Code's folder name for a cwd: every non-alphanumeric character becomes '-'. */
export const slug = (path) => path.replace(/[^A-Za-z0-9]/g, '-');

/** The title of a plan: its first markdown heading, else the file name. */
export function planTitle(path) {
  try {
    const h = readFileSync(path, 'utf8').match(/^#\s+(.+)$/m);
    if (h) return h[1].trim().slice(0, 100);
  } catch {
    // unreadable: the name will do
  }
  return basename(path, '.md');
}

/** Plans modified since `sinceMs`, newest first: [{ path, mtime, title }]. */
/**
 * Plans committed in a repo's `crew.planDirs` (e.g. docs/plans), read from its land lane — the main
 * checkout may sit on main, behind the lane where plan commits land. Each changed plan is copied to
 * ~/.crew/plans/<repo>/ so the planner and the viewer get a plain file; the repo is known.
 */
export function repoPlans(r, sinceMs = 0) {
  const dirs = r.project?.crew?.planDirs || [];
  if (!dirs.length) return [];
  let lane = r.project.land;
  try {
    lane = readState(r.path).land;
  } catch {
    // no lane state yet
  }
  const g = spawnSync('git', ['log', `--since=${Math.floor(sinceMs / 1000)}`, '--format=@%ct', '--name-only', '--diff-filter=AM', lane, '--', ...dirs], { cwd: r.path, encoding: 'utf8' });
  if (g.status !== 0) return [];
  const seen = new Map();
  let t = 0;
  for (const line of g.stdout.split('\n')) {
    if (line.startsWith('@')) t = Number(line.slice(1)) * 1000;
    else if (line.endsWith('.md') && !seen.has(line)) seen.set(line, t);
  }
  const out = [];
  for (const [rel, mtime] of seen) {
    const show = spawnSync('git', ['show', `${lane}:${rel}`], { cwd: r.path, encoding: 'utf8' });
    if (show.status !== 0) continue; // deleted since
    const path = crewPath('plans', r.name, rel.replaceAll('/', '__'));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, show.stdout);
    out.push({ path, mtime, title: planTitle(path), repo: r.name, how: rel });
  }
  return out;
}

export function listPlans(sinceMs = 0, repos = []) {
  const local = repos.flatMap((r) => repoPlans(r, sinceMs));
  return [...local, ...userPlans(sinceMs)].sort((a, b) => b.mtime - a.mtime);
}

function userPlans(sinceMs) {
  const dir = plansDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.md') && !f.includes('-agent-'))
    .map((f) => {
      const path = join(dir, f);
      return { path, mtime: statSync(path).mtimeMs };
    })
    .filter((p) => p.mtime >= sinceMs)
    .sort((a, b) => b.mtime - a.mtime)
    .map((p) => ({ ...p, title: planTitle(p.path) }));
}

/** Transcript files of a repo touched since `sinceMs` (top level only: subagents don't write plans). */
export function transcripts(repoPath, sinceMs) {
  const dir = projectsDir();
  if (!existsSync(dir)) return [];
  const s = slug(repoPath);
  const out = [];
  for (const d of readdirSync(dir)) {
    if (d !== s && !d.startsWith(`${s}--`)) continue;
    let files;
    try {
      files = readdirSync(join(dir, d));
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.endsWith('.jsonl')) continue;
      const path = join(dir, d, f);
      try {
        if (statSync(path).mtimeMs >= sinceMs) out.push(path);
      } catch {
        // gone
      }
    }
  }
  return out;
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function grepFiles(args, files) {
  const hits = [];
  for (let i = 0; i < files.length; i += 200) {
    try {
      const { stdout } = await run('grep', ['-l', ...args, '--', ...files.slice(i, i + 200)], { maxBuffer: 16 << 20 });
      hits.push(...stdout.split('\n').filter(Boolean));
    } catch (err) {
      if (err.code !== 1) throw err; // 1: no match
    }
  }
  return hits;
}

/**
 * @param {{ path: string, mtime: number }} plan
 * @param {{ name: string, path: string, project?: object }[]} repos
 * @returns {Promise<{ repo: string|null, how: 'transcript'|'mention'|'keyword'|null }>}
 */
export async function matchRepo(plan, repos) {
  if (plan.repo) return { repo: plan.repo, how: 'repo' };
  const name = basename(plan.path);
  const since = plan.mtime - 24 * 3_600_000;
  const writes = {};
  const mentions = {};
  for (const r of repos) {
    const files = transcripts(r.path, since);
    if (!files.length) continue;
    const w = await grepFiles(['-E', `"name":"(Write|Edit)","input":\\{"file_path":"[^"]*/plans/${esc(name)}"`], files);
    if (w.length) writes[r.name] = w.length;
    else {
      const m = await grepFiles(['-F', name], files);
      if (m.length) mentions[r.name] = m.length;
    }
  }
  const best = Object.entries(writes).sort((a, b) => b[1] - a[1])[0];
  if (best) return { repo: best[0], how: 'transcript' };
  const mentioned = Object.keys(mentions);
  if (mentioned.length === 1) return { repo: mentioned[0], how: 'mention' };

  let text = '';
  try {
    text = readFileSync(plan.path, 'utf8');
  } catch {
    return { repo: null, how: null };
  }
  return keywordRepo(text, repos);
}

/** The repo whose name or `crew.planKeywords` the text names clearly more often than any other. */
export function keywordRepo(text, repos) {
  const low = String(text || '').toLowerCase();
  const scored = repos
    .map((r) => {
      const words = [r.name, ...(r.project?.crew?.planKeywords || [])].map((w) => w.toLowerCase()).filter(Boolean);
      return { repo: r.name, score: words.reduce((n, w) => n + (low.split(w).length - 1), 0) };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score);
  if (scored.length && (scored.length === 1 || scored[0].score >= 2 * scored[1].score)) return { repo: scored[0].repo, how: 'keyword' };
  return { repo: null, how: null };
}
