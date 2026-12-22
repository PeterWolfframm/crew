// The CREW-STAGE contract: parsing (present, absent, malformed), the verdict (exit code and report,
// red if either says red), timeouts with in-flight tests, per-stage state and its once-only
// notifications, and the `crew status` stage suffix. Throwaway repos only.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

const home = mkdtempSync(join(tmpdir(), 'crew-stage-home-'));
process.env.CREW_HOME = home;
process.env.LANES_NO_NOTIFY = '1';

const { judge, markScanner, nextStages, parseCrewStage, stageSuffix } = await import('../plugin/lib/lanes/stage-report.mjs');
const { readStatus, runCheck, runGate } = await import('../plugin/lib/lanes/gate.mjs');
const { compose } = await import('../plugin/lib/notify.mjs');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const line = (o) => `CREW-STAGE ${JSON.stringify(o)}`;
const report = (o = {}) => ({ ok: true, failures: [], timedOut: false, inflight: [], skipped: [], waived: [], stale: [], neverGreen: [], ...o });

let tmp;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'crew-stage-'));
});

function initRepo(dir, projectJson) {
  mkdirSync(join(dir, '.claude'), { recursive: true });
  git(dir, 'init', '--quiet', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  writeFileSync(join(dir, '.gitignore'), '.claude/worktrees/\n');
  writeFileSync(join(dir, '.claude', 'project.json'), JSON.stringify(projectJson));
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', 'root');
  git(dir, 'branch', 'dev');
  return dir;
}

/** A stage script whose output and exit code the test sets between gates. */
function stageScript(dir, name) {
  const script = join(dir, `${name}.sh`);
  writeFileSync(script, `cat "${script}.out"; exit "$(cat "${script}.code")"\n`);
  const set = (out, code = 0) => {
    writeFileSync(`${script}.out`, `${out}\n`);
    writeFileSync(`${script}.code`, String(code));
  };
  set('ok');
  return { cmd: ['sh', script], set };
}

describe('parseCrewStage()', () => {
  it('reads the last CREW-STAGE line and normalises it', () => {
    const out = ['noise', line(report({ ok: true })), 'more noise', line({ ok: false, failures: [{ suite: 'browser/gunnery', test: 'fires', error: 'boom' }, 'junk'], stale: [{ suite: 'browser/coop', lastRun: null }] })].join('\n');
    const r = parseCrewStage(out);
    assert.equal(r.ok, false);
    assert.deepEqual(r.failures, [{ suite: 'browser/gunnery', test: 'fires', error: 'boom' }]);
    assert.deepEqual(r.stale, [{ suite: 'browser/coop', lastRun: null }]);
    assert.deepEqual(r.inflight, []);
    assert.equal(r.timedOut, false);
  });

  it('is null without a CREW-STAGE line, or when it is malformed', () => {
    assert.equal(parseCrewStage('all tests passed\n'), null);
    assert.equal(parseCrewStage(''), null);
    assert.equal(parseCrewStage('CREW-STAGE {not json'), null);
    assert.equal(parseCrewStage('CREW-STAGE {"failures":[]}'), null, 'ok must be a boolean');
    assert.equal(parseCrewStage('CREW-STAGE [true]'), null);
    assert.equal(parseCrewStage(`${line(report())}\nCREW-STAGE oops`), null, 'the last line counts, even malformed');
    assert.equal(parseCrewStage(`  ${line(report())}`), null, 'only at the start of a line');
  });

  it('markScanner finds the line across chunks and keeps nothing else', () => {
    const m = markScanner();
    const full = `x`.repeat(50_000) + `\n${line(report({ ok: false }))}`;
    for (let i = 0; i < full.length; i += 7) m.take(full.slice(i, i + 7));
    assert.equal(parseCrewStage(m.line()).ok, false);
    const n = markScanner();
    n.take('a\nCREW-ST');
    n.take('AGE {"ok":true}\nafter\n');
    assert.equal(parseCrewStage(n.line()).ok, true);
  });
});

describe('judge()', () => {
  it('falls back to the tail without a report', () => {
    const j = judge({ status: 'fail', tail: 'building\nerror: x is not defined\ndone', report: null });
    assert.equal(j.status, 'fail');
    assert.equal(j.line, 'error: x is not defined');
    assert.equal(j.failures, undefined);
  });

  it('is red if either the exit code or the report says red', () => {
    assert.equal(judge({ status: 'pass', tail: '', report: parseCrewStage(line(report({ ok: false }))) }).status, 'fail');
    assert.equal(judge({ status: 'fail', tail: '', report: parseCrewStage(line(report({ ok: true }))) }).status, 'fail');
    assert.equal(judge({ status: 'pass', tail: '', report: parseCrewStage(line(report({ ok: true }))) }).status, 'pass');
  });

  it('names the in-flight tests of a timeout as failures', () => {
    const r = parseCrewStage(line(report({ ok: false, timedOut: true, inflight: [{ suite: 'browser/coop', test: 'joins' }] })));
    const j = judge({ status: 'fail', tail: '', report: r });
    assert.equal(j.status, 'timeout');
    assert.deepEqual(j.failures, ['browser/coop › joins']);
    assert.deepEqual(j.details, [{ suite: 'browser/coop', test: 'joins', error: 'timed out in joins' }]);
    assert.equal(j.line, 'browser/coop › joins: timed out in joins');
    // the runner's own timeout, too
    assert.equal(judge({ status: 'timeout', tail: '', report: r }).failures.length, 1);
  });

  it('runCheck records the report on the stage and leaves the line out of the tail', async () => {
    const s = await runCheck(tmp, { name: 'b', retries: 0, cmd: ['sh', '-c', `echo hi; echo '${line(report({ ok: false, failures: [{ suite: 's', test: 't', error: 'e' }], waived: [{ suite: 's', test: 'w', expires: '2026-12-01' }] }))}'`] });
    assert.equal(s.status, 'fail', 'exit 0 but ok: false');
    assert.deepEqual(s.failures, ['s › t'], 'by name, as the bisect compares them');
    assert.deepEqual(s.details, [{ suite: 's', test: 't', error: 'e' }]);
    assert.equal(s.waived.length, 1);
    assert.ok(!s.tail.split('\n').some((l) => l.startsWith('CREW-STAGE ')), 'the report line is not kept in the tail');
  });
});

describe('CREW-STAGE beside the newer gate', () => {
  const r = (o) => parseCrewStage(line(report(o)));
  it('an unfinished attempt stays unfinished, whatever the report says', () => {
    for (const status of ['slept', 'overloaded', 'timeout']) assert.equal(judge({ status, tail: '', report: r({ ok: false, failures: [{ suite: 's', test: 't', error: 'e' }] }) }).status, status);
  });
  it('a report longer than the kept tail is read, and its cut end is not left in the tail', async () => {
    const script = join(tmp, 'long.mjs');
    writeFileSync(script, `console.log('before'); console.log('CREW-STAGE ' + JSON.stringify({ ok: false, failures: [{ suite: 's', test: 't', error: 'x'.repeat(40000) }] }));`);
    const s = await runCheck(tmp, { name: 'l', retries: 0, cmd: [process.execPath, script] });
    assert.deepEqual([s.status, s.failures], ['fail', ['s › t']]);
    assert.ok(s.tail.length < 2000, `tail of ${s.tail.length}`);
  });
  it('a sleep or an overload says nothing about a stage: no event, the entry stays', () => {
    const prev = nextStages({}, [{ name: 'b', blocking: true, status: 'pass', ok: true }], { sha: 'a', at: 't' }).stages;
    for (const status of ['slept', 'overloaded']) assert.deepEqual(nextStages(prev, [{ name: 'b', blocking: true, status, ok: false }], { sha: 'b', at: 'u' }), { stages: prev, events: [] });
  });
  it('a pass that rests on a waiver is not cached: the waiver expires', async () => {
    const dir = join(tmp, 'repo-w');
    mkdirSync(dir);
    const w = stageScript(tmp, 'waived');
    initRepo(dir, { land: 'dev', checks: { gate: [{ name: 'web', cmd: w.cmd, retries: 0 }] } });
    w.set(line(report({ waived: [{ suite: 's', test: 'w', expires: '2026-12-31' }] })));
    assert.equal((await runGate({ cwd: dir, lane: 'dev' })).stages[0].status, 'pass');
    assert.equal((await runGate({ cwd: dir, lane: 'dev' })).stages[0].status, 'pass');
    w.set(line(report()));
    await runGate({ cwd: dir, lane: 'dev' });
    assert.equal((await runGate({ cwd: dir, lane: 'dev' })).stages[0].status, 'cached', 'a clean pass is');
  });
});

describe('nextStages()', () => {
  const adv = (o) => ({ name: 'browser', blocking: false, status: 'pass', ok: true, ...o });
  it('announces green → red once, not red → red, and never a blocking fail (gate-red does)', () => {
    let st = nextStages({}, [adv({})], { sha: 'a1', at: 't1' });
    assert.deepEqual(st.events, []);
    const red = adv({ status: 'fail', ok: false, failures: ['browser/gunnery › fires'], details: [{ suite: 'browser/gunnery', test: 'fires', error: 'boom' }] });
    st = nextStages(st.stages, [red], { sha: 'b2', at: 't2' });
    assert.deepEqual(st.events.map((e) => e.event), ['stage-red']);
    assert.deepEqual(st.stages.browser, { state: 'red', since: 'b2', at: 't2', lastSha: 'b2', blocking: false, failures: ['browser/gunnery › fires'], suites: ['browser/gunnery'] });
    st = nextStages(st.stages, [red], { sha: 'c3', at: 't3' });
    assert.deepEqual(st.events, []);
    assert.equal(st.stages.browser.since, 'b2');
    st = nextStages(st.stages, [adv({ status: 'timeout', ok: false })], { sha: 'd4', at: 't4' });
    assert.deepEqual(st.events, [], 'red → timeout is still not green');
    const blocking = nextStages({}, [{ name: 'web', blocking: true, status: 'fail', ok: false }], { sha: 'e5', at: 't5' });
    assert.deepEqual(blocking.events, []);
    const late = nextStages({}, [{ name: 'web', blocking: true, status: 'timeout', ok: false }], { sha: 'e5', at: 't5' });
    assert.deepEqual(late.events.map((e) => e.event), ['stage-red']);
  });

  it('announces new stale / never-green entries once', () => {
    const s = adv({ stale: [{ suite: 'browser/coop', lastRun: null }], neverGreen: ['browser/studio'] });
    let st = nextStages({}, [s], { sha: 'a', at: 't' });
    assert.deepEqual(st.events.map((e) => e.event), ['stage-stale']);
    assert.match(st.events[0].detail, /stale browser\/coop, never green browser\/studio/);
    st = nextStages(st.stages, [s], { sha: 'b', at: 't' });
    assert.deepEqual(st.events, []);
  });
});

describe('runGate() with CREW-STAGE', () => {
  it('surfaces an advisory red once, keeps lastGreen moving, and records it per stage', async () => {
    const dir = join(tmp, 'repo');
    mkdirSync(dir);
    const browser = stageScript(tmp, 'browser');
    initRepo(dir, { land: 'dev', checks: { gate: [{ name: 'lint', cmd: ['true'] }, { name: 'browser', cmd: browser.cmd, blocking: false, retries: 0, cache: false }] } });
    const gateDir = join(dir, '.git', 'gate');

    browser.set(line(report()));
    const g1 = await runGate({ cwd: dir, lane: 'dev' });
    assert.equal(g1.ok, true);
    assert.deepEqual(g1.events, []);

    browser.set(line(report({ ok: false, failures: [{ suite: 'browser/gunnery', test: 'fires', error: 'boom' }], waived: [{ suite: 'browser/smoke', test: 'a', expires: '2026-12-01' }, { suite: 'browser/smoke', test: 'b', expires: '2026-12-01' }] })), 1);
    const g2 = await runGate({ cwd: dir, lane: 'dev' });
    assert.equal(g2.ok, true, 'advisory: the gate stays green');
    assert.deepEqual(g2.advisory, ['browser']);
    assert.deepEqual(g2.events.map((e) => [e.event, e.stage, e.line]), [['stage-red', 'browser', 'browser/gunnery › fires: boom']]);
    const l = readStatus(gateDir).lanes.dev;
    assert.equal(l.lastGreen.sha, g2.sha);
    assert.equal(l.stages.browser.state, 'red');
    assert.deepEqual(l.stages.browser.failures, ['browser/gunnery › fires']);
    assert.equal(l.stages.lint.state, 'green');
    assert.equal(g2.stages[1].waived.length, 2);

    const g3 = await runGate({ cwd: dir, lane: 'dev' });
    assert.deepEqual(g3.events, [], 'still red: no second notification');
    assert.equal(stageSuffix(readStatus(gateDir).lanes.dev), `advisory red: browser/gunnery (since ${g2.sha.slice(0, 7)}) · waived 2 known-red`);
  });

  it('a blocking stage reporting ok: false is red even when it exits 0', async () => {
    const dir = join(tmp, 'repo-b');
    mkdirSync(dir);
    initRepo(dir, { land: 'dev', checks: { gate: [{ name: 'web', retries: 0, cmd: ['sh', '-c', `echo '${line(report({ ok: false, failures: [{ suite: 'web/unit', test: 'x', error: 'y' }] }))}'`] }] } });
    const r = await runGate({ cwd: dir, lane: 'dev' });
    assert.equal(r.ok, false);
    const l = readStatus(join(dir, '.git', 'gate')).lanes.dev;
    assert.equal(l.lastRed.stage, 'web');
    assert.equal(l.lastGreen, undefined);
  });
});

describe('stageSuffix()', () => {
  const now = Date.parse('2026-11-26T12:00:00Z');
  it('shows only the parts that are there', () => {
    assert.equal(stageSuffix({}), '');
    assert.equal(stageSuffix({ stages: { web: { state: 'green', blocking: true } } }), '');
    assert.equal(stageSuffix({ stages: { web: { state: 'red', blocking: true, failures: ['web/unit › x'] } } }), '', 'a blocking red already shows as RED');
    const g = {
      stages: {
        smoke: { state: 'green', blocking: true, waived: 2 },
        browser: { state: 'red', blocking: false, since: '1a2b3c4d5e', suites: ['browser/gunnery'], stale: [{ suite: 'browser/coop', lastRun: '2026-11-23T12:00:00Z' }], neverGreen: ['browser/studio'] },
      },
    };
    assert.equal(stageSuffix(g, now), 'advisory red: browser/gunnery (since 1a2b3c4) · waived 2 known-red · stale: browser/coop (3 d) · never green: browser/studio');
    assert.equal(stageSuffix({ stages: { browser: { state: 'timeout', blocking: false, since: 'abc' } } }, now), 'advisory timeout: browser (since abc)');
    assert.equal(stageSuffix({ stages: { b: { state: 'green', blocking: false, stale: [{ suite: 'x', lastRun: null }] } } }, now), 'stale: x (never run)');
  });

  it('compose() has the new kinds', () => {
    const m = compose('stage-red', { repo: 'meadow', lane: 'dev4', sha: 'abcdef1234', stage: 'browser', blocking: false, state: 'red', failures: 3, line: 'browser/gunnery › fires: boom' });
    assert.equal(m.title, 'meadow · advisory stage red');
    assert.match(m.subtitle, /browser · 3 failures/);
    assert.equal(compose('stage-stale', { stage: 'browser', detail: 'stale browser/coop' }).body, 'stale browser/coop');
  });
});
