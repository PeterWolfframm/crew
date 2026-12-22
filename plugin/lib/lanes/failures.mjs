// The failing tests named in a stage's output, so two reds can be compared test by test instead of
// stage by stage: a lane red in `test` with 6 failures, of which 1 also fails at the last green, is
// a code red with 5 new failures, not the environment's.
//
// Understands the summary lines of pytest, vitest, jest, playwright, cargo test, node:test and go
// test. Names are normalised (no ANSI, no line:col, no durations, no retry suffixes) so the same test
// compares equal across commits. Returns [] when nothing is recognised: the caller falls back to
// stage-level pass/fail.

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

const PATTERNS = [
  /^FAILED\s+(\S+::\S+?)(?:\s+-\s.*)?$/, // pytest short summary
  /^ERROR\s+(\S+::\S+?)(?:\s+-\s.*)?$/, // pytest collection/fixture errors
  /^\s*FAIL\s+(\S+\s+>\s+.+)$/, // vitest:  FAIL  src/a.test.ts > suite > name
  /^\s*[×✗]\s+(.+?)(?:\s+\d+(?:\.\d+)?m?s)?$/, // vitest verbose
  /^\s*●\s+(.+?›.+)$/, // jest:  ● suite › name
  /^\s*\d+\)\s+\[[^\]]+\]\s+›\s+(.+?)(?:\s+─+)?$/, // playwright summary:  1) [chromium] › a.spec.ts:3:5 › title
  /^\s*✘\s+\d+\s+\[[^\]]+\]\s+›\s+(.+)$/, // playwright list reporter
  /^test\s+(\S+)\s+\.\.\.\s+FAILED$/, // cargo test
  /^\s*✖\s+(.+?)(?:\s+\(\d+(?:\.\d+)?m?s\))?$/, // node:test
  /^\s*not ok \d+ - (.+?)(?:\s+#.*)?$/, // TAP: node:test before 23 when its output is not a terminal
  /^\s*--- FAIL:\s+(\S+)/, // go test
];

const NOISE = /^(failing tests?:?|\d+ (?:failed|failing|tests? failed).*|tests? failed.*)$/i;

/** One test name, made comparable across commits. */
export function normalise(name) {
  return name
    .replace(ANSI, '')
    .replace(/:\d+(?::\d+)?(?=\s|$| ›|›)/g, '') // file.ts:12:5 → file.ts
    .replace(/\s*\((?:\d+(?:\.\d+)?m?s|retry #\d+)\)\s*$/g, '')
    .replace(/\s+\[\d+(?:\.\d+)?m?s\]$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The distinct failing test names in `tail`, sorted. */
export function failedTests(tail) {
  const out = new Set();
  for (const raw of String(tail || '').split('\n')) {
    const line = raw.replace(ANSI, '').replace(/\r$/, '');
    for (const re of PATTERNS) {
      const m = line.match(re);
      if (!m) continue;
      const name = normalise(m[1]);
      if (name && !NOISE.test(name)) out.add(name);
      break;
    }
  }
  return [...out].sort();
}

/** a − b. */
export const minus = (a, b) => {
  const drop = new Set(b);
  return a.filter((x) => !drop.has(x));
};
