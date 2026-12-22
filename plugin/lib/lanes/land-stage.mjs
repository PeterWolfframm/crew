#!/usr/bin/env node
// One land-test stage, run as a child process of a land (land.mjs `runLandTests`): a land is
// synchronous, the gate's stage runner is not. This runs the stage exactly as the gate would
// (gate.mjs `runCheck`: its own process group, caffeinate, awake-time timeout, sleep detection,
// `retries`, failing tests by name) and prints the stage result as JSON on stdout.
//
//   node land-stage.mjs '{"cwd": "...", "check": {...}, "cap": 1, "tokens": {"base": "..."}}'

import { runCheck } from './gate.mjs';

const { cwd, check, cap = 1, tokens = {} } = JSON.parse(process.argv[2] || '{}');
const stage = await runCheck(cwd, check, { cap, tokens });
process.stdout.write(JSON.stringify(stage));
process.exit(0);
