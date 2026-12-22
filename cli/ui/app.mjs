// `crew screen`: the live status screen in the terminal (`crew` opens the app in the browser). Read-only apart from a few safe keys; everything else is the
// /crew skill's job (start a run, add work, change things), and the background loop (bg.mjs) does
// the ticking, so closing this screen changes nothing.
//
// No blinking: the screen runs in the terminal's alternate buffer, every frame is exactly one line
// shorter than the terminal (view.mjs), each write is wrapped in a synchronized update
// (DEC mode 2026: the terminal shows a frame whole or not at all), and a frame is only written
// when its text changed.

import React, { useEffect, useRef, useState } from 'react';
import { Box, Text, render, useApp, useInput, useStdout } from 'ink';
import htm from 'htm';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { snapshot, short } from './data.mjs';
import { frame, lineText } from './view.mjs';
import { activeRun, readRun, requestTest, writeRun, feed, setRepo } from '../engine/state.mjs';
import { gateRecord } from '../../plugin/lib/lanes/gate.mjs';
import { setRunnerConfig } from '../../plugin/lib/runner-status.mjs';
import { readWatch } from '../engine/greenfirst.mjs';
import { autoConfig } from '../engine/auto.mjs';
import { catchUp, loopStatus, poke } from '../engine/bg.mjs';
import { readLanded } from '../engine/landed.mjs';
import { repos as registered } from '../engine/state.mjs';

/** The lands of every registered repo (readLanded), for the main screen and the landed view. */
const readAllLanded = () =>
  registered().flatMap((r) => {
    try {
      return [readLanded(r)];
    } catch {
      return []; // lane unreadable right now
    }
  });

const html = htm.bind(React.createElement);
const CREW = join(import.meta.dirname, '..', 'bin', 'crew.mjs');

/** The snapshot without its timestamp, for "did anything change". */
const sig = (snap) => JSON.stringify({ ...snap, at: null });

function useSize() {
  const { stdout } = useStdout();
  const [size, setSize] = useState({ cols: stdout.columns || 100, rows: stdout.rows || 30 });
  useEffect(() => {
    const on = () => {
      // a resize leaves the old frame's wrapped lines behind: start from a clean screen
      rawWrite('\x1b[2J\x1b[H');
      setSize({ cols: stdout.columns || 100, rows: stdout.rows || 30 });
    };
    stdout.on('resize', on);
    return () => stdout.off('resize', on);
  }, [stdout]);
  return size;
}

let rawWrite = (s) => process.stdout.write(s);

function Status({ dryRun, initialView = 'main' }) {
  const { exit } = useApp();
  const { cols, rows } = useSize();
  const [snap, setSnap] = useState(() => snapshot());
  const [now, setNow] = useState(Date.now());
  const [sel, setSel] = useState(0);
  const [detail, setDetail] = useState(false);
  const [view, setView] = useState(initialView);
  const [rsel, setRsel] = useState(0); // the picked lane in the runner view
  const [step, setStep] = useState(0); // the tour's card
  const [after, setAfter] = useState(initialView === 'tour' ? 'runner' : 'main'); // where the tour ends
  const [msg, setMsg] = useState(null);
  const [landed, setLanded] = useState(null);
  const [loop, setLoop] = useState(() => loopStatus());
  const last = useRef(sig(snap));

  const say = (text, level = 'info') => setMsg({ text, level, until: Date.now() + 6000 });

  // the clock (timers, spinner) once a second; the data every two seconds, applied only when it changed
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    const d = setInterval(() => {
      const s = snapshot();
      const k = sig(s);
      if (k !== last.current) {
        last.current = k;
        setSnap(s);
      }
      setLoop((l) => {
        const n = loopStatus();
        return n.running === l.running && n.pid === l.pid ? l : n;
      });
    }, 2000);
    return () => {
      clearInterval(t);
      clearInterval(d);
    };
  }, []);

  // on open: a run without its loop gets the loop back; no run but units marked running get settled
  useEffect(() => {
    catchUp().then((said) => said && say(said), () => {});
  }, []);

  // the lands (main screen's "Last lands" and the l view): git calls per land, so every 15 s, not every 2
  useEffect(() => {
    setLanded(readAllLanded());
    const t = setInterval(() => setLanded(readAllLanded()), 15_000);
    return () => clearInterval(t);
  }, []);

  if (msg && Date.now() > msg.until) setMsg(null);
  const picked = snap.repos[Math.min(rsel, Math.max(0, snap.repos.length - 1))];
  let record = null;
  if (view === 'runner' && detail && picked?.head) {
    try {
      record = gateRecord(picked.path, picked.gate?.lastRun?.sha || picked.head);
    } catch {
      // the repo is not readable right now
    }
  }
  const { lines, rows: list } = frame(snap, { cols, rows, sel: view === 'runner' ? rsel : view === 'tour' ? step : sel, detail, view, loop, watch: snap.run ? readWatch(snap.run.id) : null, now, msg, landed, record });
  const cur = list[Math.min(sel, list.length - 1)];

  const openTour = (back) => {
    setAfter(back);
    setStep(0);
    setDetail(false);
    setView('tour');
  };

  useInput((input, key) => {
    if (view === 'tour') {
      if (input === 'q' || (key.ctrl && input === 'c')) return exit();
      const last = snap.repos.length + 1;
      if (key.escape) return setView(after);
      if (key.return || input === 'n') return step >= last ? setView(after) : setStep((x) => x + 1);
      if (input === 'b' || key.backspace || key.delete) return setStep((x) => Math.max(0, x - 1));
      const r = step >= 1 && step <= snap.repos.length ? snap.repos[step - 1] : null;
      if (!r) return;
      const change = (patch, text) => {
        try {
          setRepo(r.name, patch);
        } catch (err) {
          return say(String(err.message || err), 'warn');
        }
        feed(`${r.name}: ${text} (tour)`, { repo: r.name });
        setSnap(snapshot());
        return say(`${r.name}: ${text}`);
      };
      const w = r.project?.crew?.maxParallel ?? 0;
      if (key.rightArrow || input === '+' || input === 'l') return w < 50 ? change({ width: w + 1 }, `width ${w + 1}`) : undefined;
      if (key.leftArrow || input === '-' || input === 'h') return w > 0 ? change({ width: w - 1 }, `width ${w - 1}`) : undefined;
      if (input === 'a') return change({ autoUnits: !autoConfig(r.project?.crew) }, `auto ${autoConfig(r.project?.crew) ? 'off' : 'on'}`);
      if (input === 'g') return change({ gateOff: r.gateOff ? null : true }, r.gateOff ? 'tested by the runner again' : 'no longer tested by the runner');
      if (input === 'd') return change({ width: null, autoUnits: null }, 'width and auto back to project.json');
      return;
    }
    if (view === 'runner') {
      if (input === 'w') return openTour('runner');
      if (input === 'q' || (key.ctrl && input === 'c')) return exit();
      if (key.escape || input === 'r') {
        setDetail(false);
        return setView('main');
      }
      if (key.upArrow || input === 'k') return setRsel((x) => Math.max(0, x - 1));
      if (key.downArrow || input === 'j') return setRsel((x) => Math.min(Math.max(0, snap.repos.length - 1), x + 1));
      if (key.return) return setDetail((d) => !d);
      if (input === '?') return setView('help');
      if (input === 't') {
        if (!picked) return;
        requestTest(picked.name);
        return say(`${picked.name}: the runner tests ${picked.lane} @ ${short(picked.head)} next`);
      }
      if (input === 'p') {
        const paused = !snap.runnerPaused;
        setRunnerConfig({ paused });
        feed(paused ? 'runner paused: no new gate starts (crew runner resume)' : 'runner resumed');
        setSnap(snapshot());
        return say(paused ? 'runner paused: the gate in flight finishes, no new one starts' : 'runner resumed');
      }
      return;
    }
    if (view !== 'main') {
      if (key.escape || ['q', 'f', '?', 'l'].includes(input)) setView('main');
      return;
    }
    if (input === 'q' || key.escape || (key.ctrl && input === 'c')) return exit();
    if (key.upArrow || input === 'k') return setSel((s) => Math.max(0, s - 1));
    if (key.downArrow || input === 'j') return setSel((s) => Math.min(Math.max(0, list.length - 1), s + 1));
    if (key.return) return setDetail((d) => !d);
    if (input === '?') return setView('help');
    if (input === 'f') return setView('feed');
    if (input === 'l') return setView('landed');
    if (input === 'r') {
      setDetail(false);
      return setView('runner');
    }
    if (input === 'w') return openTour('main');
    if (input === 'o') {
      spawn(process.execPath, [CREW, 'app'], { stdio: 'ignore', detached: true }).unref();
      return say('opening the app in the browser');
    }
    if (input === 't') {
      const r = cur?.repo || snap.repos[0];
      if (!r) return;
      requestTest(r.name);
      return say(`${r.name}: the runner tests ${r.lane} @ ${short(r.head)} next`);
    }
    if (input === 'T') {
      if (loopStatus().running) {
        poke();
        return say('the loop ticks now');
      }
      spawn(process.execPath, [CREW, 'tick', ...(dryRun ? ['--dry-run'] : [])], { stdio: 'ignore', detached: true }).unref();
      return say('ticking once');
    }
    if (input === 'p') {
      const run = readRun();
      if (!run || run.endedAt) return say('no run to pause', 'warn');
      writeRun({ ...run, paused: !run.paused });
      feed(run.paused ? 'launching resumed' : 'launching paused (running units go on)');
      poke();
      return say(run.paused ? 'launching resumed' : 'paused: nothing new launches, running units go on');
    }
  });

  return html`<${Box} flexDirection="column">
    ${lines.map(
      (segs, i) => html`<${Text} key=${i} wrap="truncate-end">${segs.length ? segs.map((g, j) => html`<${Text} key=${j} color=${g.c} bold=${Boolean(g.b)}>${g.t}<//>`) : ' '}<//>`,
    )}
  <//>`;
}

/** Alternate screen + synchronized output for the lifetime of the screen. Returns the restore function. */
function fullscreen() {
  const out = process.stdout;
  const orig = out.write.bind(out);
  rawWrite = orig;
  out.write = (chunk, enc, cb) => (typeof chunk === 'string' ? orig(`\x1b[?2026h${chunk}\x1b[?2026l`, enc, cb) : orig(chunk, enc, cb));
  orig('\x1b[?1049h\x1b[2J\x1b[H\x1b[?25l');
  let done = false;
  const restore = () => {
    if (done) return;
    done = true;
    out.write = orig;
    orig('\x1b[?25h\x1b[?1049l');
  };
  process.on('exit', restore);
  return restore;
}

export async function runApp({ dryRun = false, view = 'main' } = {}) {
  if (!process.stdout.isTTY) {
    const { statusText } = await import('./data.mjs');
    console.log(statusText());
    return;
  }
  const restore = fullscreen();
  try {
    const app = render(html`<${Status} dryRun=${dryRun} initialView=${view} />`, { exitOnCtrlC: true, patchConsole: true });
    await app.waitUntilExit();
  } finally {
    restore();
  }
  const run = activeRun();
  console.log(run ? `crew: the run goes on in the background (${loopStatus().running ? 'loop on' : 'loop OFF: crew bg start'}) · crew opens it in the browser · /crew to change it` : 'crew: no run · /crew in Claude Code, or crew go');
}

export { lineText };
