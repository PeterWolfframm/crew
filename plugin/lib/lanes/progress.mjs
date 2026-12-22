// What a running stage is doing, read from its output: which tests are in flight, which finished
// (newest first), which failed, and how far along it is. The runner writes it into the live file
// (file.live(<repo>)) and the runner view draws it.
//
// Understands pytest verbose (xdist prints a test's name when it starts and "[gw0] [ 12%] PASSED …"
// when it ends; without xdist "… PASSED [ 12%]"), pytest -q ("[ 47%]" only), vitest file lines,
// the Playwright list reporter, and step lists ("✓ web/lint 14.7s", "… wasm/build still running").
// Pure; returns empty lists when nothing is recognised (the view then shows the raw output).

import { failedTests, normalise } from './failures.mjs';

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const PY_STATUS = { PASSED: 'pass', FAILED: 'fail', ERROR: 'fail', SKIPPED: 'skip', XFAIL: 'skip', XPASS: 'fail' };
const MARK = { '✓': 'pass', '✔': 'pass', ok: 'pass', '×': 'fail', '✘': 'fail', '✗': 'fail', x: 'fail', '❯': 'fail', '↓': 'skip', '-': 'skip' };

const RULES = [
  // pytest-xdist verbose: [gw0] [ 12%] PASSED tests/x.py::test_y
  [/^\[gw\d+\]\s+\[\s*(\d+)%\]\s+(PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS)\s+(\S+)/, (m, t) => t.end(m[3], PY_STATUS[m[2]], Number(m[1]))],
  // pytest verbose, one process: tests/x.py::test_y PASSED [ 12%]
  [/^(\S+::\S+)\s+(PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS)\b.*?\[\s*(\d+)%\]\s*$/, (m, t) => t.end(m[1], PY_STATUS[m[2]], Number(m[3]))],
  // pytest-xdist verbose, a test handed to a worker: the bare node id
  [/^(\S+\.py::\S+)\s*$/, (m, t) => t.start(m[1])],
  // pytest -q: dots, then the percentage
  [/^[.FEsxX]+\s+\[\s*(\d+)%\]\s*$/, (m, t) => t.at(Number(m[1]))],
  // vitest: ✓ src/a.test.ts (12 tests) 34ms · ❯ src/b.test.ts (3 tests | 1 failed)
  [/^\s*([✓×❯↓])\s+(\S+\.(?:test|spec)\.[cm]?[jt]sx?)\s+\((\d+) tests?(?:\s*\|\s*(\d+) failed)?/, (m, t) => t.end(m[2], m[4] && Number(m[4]) > 0 ? 'fail' : MARK[m[1]] === 'fail' ? 'fail' : MARK[m[1]], null, false, Number(m[3]))],
  // pytest: collected 1980 items · xdist: 8 workers [1980 items]
  [/^collected (\d+) items?\b/, (m, t) => (t.total = Number(m[1]))],
  [/^\d+ workers? \[(\d+) items?\]/, (m, t) => (t.total = Number(m[1]))],
  // playwright: Running 40 tests using 4 workers
  [/^Running (\d+) tests? using/, (m, t) => (t.total = Number(m[1]))],
  // playwright list: ✓  12 [chromium] › a.spec.ts:3:5 › title (2.1s)
  [/^\s*(✓|✘|-|ok|x)\s+(\d+)\s+(\[[^\]]+\]\s+›\s+.+)$/, (m, t) => t.end(m[3], MARK[m[1]], null, true)],
  // step lists: ✓ web/lint 14.7s · ✗ rust/test 3.1s · … wasm/build still running (60s, …)
  [/^\s*…\s+(\S+)\s+still running/, (m, t) => t.start(m[1])],
  [/^\s*([✓✗×])\s+(\S+)\s+(?:\d+(?:\.\d+)?m?s|fresh|cached)\s*$/, (m, t) => t.end(m[2], MARK[m[1]])],
];

/**
 * @param {string} tail  the stage's output so far (its last kilobytes)
 * @returns {{ progress: number|null, running: string[], recent: {name: string, status: string}[], failed: string[], passed: number, skipped: number, total: number|null, finished: [string, number][] }}
 *   progress 0–100 when the output says; running: started and not finished yet; recent: finished,
 *   newest first (at most 40); failed: every failing test the tail names (the summary's too).
 */
export function parseTail(tail) {
  const open = new Map(); // name → order started
  const done = [];
  const t = {
    total: 0,
    pct: null,
    playwright: 0,
    start(name) {
      open.set(normalise(name), open.size);
    },
    end(name, status, pct = null, counted = false, tests = 1) {
      const n = normalise(name);
      open.delete(n);
      done.push({ name: n, status: status || 'pass', tests });
      if (pct != null) this.pct = pct;
      if (counted) this.playwright++;
    },
    at(pct) {
      this.pct = pct;
    },
  };
  for (const raw of String(tail || '').split('\n')) {
    const line = raw.replace(ANSI, '').replace(/\r$/, '');
    for (const [re, fn] of RULES) {
      const m = line.match(re);
      if (m) {
        fn(m, t);
        break;
      }
    }
  }
  const failed = new Set([...done.filter((d) => d.status === 'fail').map((d) => d.name), ...failedTests(tail)]);
  const progress = t.pct ?? (t.total ? Math.min(100, Math.round((t.playwright / t.total) * 100)) : null);
  return {
    progress,
    running: [...open.keys()].slice(-12),
    recent: done.slice(-40).reverse().map(({ name, status }) => ({ name, status })),
    failed: [...failed].sort(),
    passed: done.filter((d) => d.status === 'pass').length,
    skipped: done.filter((d) => d.status === 'skip').length,
    // how many tests the run has (null when the output never said) and each finished one with the tests it held
    total: t.total || null,
    finished: done.map((d) => [d.name, d.tests]),
  };
}

/**
 * A parse that remembers failures across calls for one stage: the tail is a rolling window, so a
 * failure early in a long suite would scroll out of it. `key` (stage + sha) resets the memory.
 */
export function progressTracker() {
  let key = null;
  let seen = new Set();
  let ended = new Map(); // finished test (or test file) → the tests it held
  let total = null;
  return (k, tail) => {
    if (k !== key) {
      key = k;
      seen = new Set();
      ended = new Map();
      total = null;
    }
    const { finished, ...p } = parseTail(tail);
    for (const f of p.failed) seen.add(f);
    for (const [name, n] of finished) ended.set(name, n);
    total = p.total || total;
    return { ...p, failed: [...seen].sort().slice(0, 50), failedN: seen.size, count: countOf(ended, total, p.progress) };
  };
}

/**
 * Which test the run is on: { done, total, about }. done counts the finished tests by name; when the
 * output names none (pytest -q, dots only), it is the percentage of the total, and `about` says so.
 * null when neither a count nor a total is known.
 */
export function countOf(ended, total, pct) {
  let done = 0;
  for (const n of ended.values()) done += n;
  if (!done && total && pct != null) return { done: Math.round((pct / 100) * total), total, about: true };
  if (!done && !total) return null;
  return { done: total ? Math.min(done, total) : done, total, about: false };
}
