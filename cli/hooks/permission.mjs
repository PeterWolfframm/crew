#!/usr/bin/env node
// PermissionRequest hook of crew's units: asks in the app and waits for the answer (engine/asks.mjs).
// Prints a decision only after a real click; on anything else (no answer, an error) it prints nothing,
// so it can never approve by accident.
import { readFileSync } from 'node:fs';
import { notify } from '../../plugin/lib/notify.mjs';
import { ASK_MIN, answerFile, askLine, dropAsk, putAsk } from '../engine/asks.mjs';
import { file, readJson } from '../engine/state.mjs';

const REFUSED = 'The person who runs crew looked at this and said no. Do not try the same thing another way to get around that. Take a different route that needs no approval, or leave that part out and write it under `known:` in your last commit message.';

let ask = null;
const leave = () => {
  if (ask) dropAsk(ask.id);
  process.exit(0);
};
for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, leave);

try {
  const e = JSON.parse(readFileSync(0, 'utf8'));
  const min = Number(readJson(file.settings(), {})?.askMin) || ASK_MIN;
  ask = putAsk({ sessionId: e.session_id, cwd: e.cwd, tool: e.tool_name, input: e.tool_input || {}, waitMs: Math.min(min, 55) * 60_000 });
  try {
    notify('needs-you', { repo: ask.repo || 'crew', what: 'a unit asks for permission', detail: `${askLine(ask)} · answer it in crew` }, { cwd: e.cwd });
  } catch {
    // the app shows it anyway
  }
  while (Date.now() < Date.parse(ask.until)) {
    const a = readJson(answerFile(ask.id), null);
    if (a && a.hash === ask.hash) {
      const decision = a.allow === true ? { behavior: 'allow' } : { behavior: 'deny', message: REFUSED };
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }));
      break;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
} catch (err) {
  process.stderr.write(`crew: ${err.message}\n`);
}
if (ask) dropAsk(ask.id);
