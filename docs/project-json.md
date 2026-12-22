# `.claude/project.json`

The only per-repo file crew needs (plus an optional `.claude/model-routing.json` overlay).
Read by the plugin (`plugin/lib/lanes/project.mjs` `normalize`), the runner and the tick.

| key | meaning |
|---|---|
| `name` | repo name: banners, the registry, plan matching |
| `land` | the land lane branch (`dev`, `dev4`, …); `lanes.json` on disk wins once it exists |
| `buildProcess` | regex of processes that count as a running build (gc leaves their worktrees alone) |
| `checks.quick[]` | the Stop hook's checks, before every land: build checks only, no test suites |
| `checks.land[]` | the fast test suites a land runs before it lands (see below), stages shaped like `checks.gate` |
| `checks.gate[]` | the runner's stages on the lane head, in order (older files: `quick` + `full`) |
| `landGuards[]` | commands run in the branch's worktree after the lane is merged in, before it lands; non-zero refuses the land, `note: …` lines go into the land result; a guard may commit a fix-up on the branch |
| `worktree.links[]` | paths symlinked from the main checkout into each new worktree (`node_modules` always) |
| `worktree.gitConfig` | `{key: value}` set on the shared repo config (`{main}` = main checkout), e.g. a merge driver |
| `worktree.init[]` | commands run in each new worktree (best effort) |
| `worktree.jobs` | build parallelism for each agent session (a share of the cores ≤ 1, or a count; default `0.5`), written as `CARGO_BUILD_JOBS`/`CREW_JOBS` into the worktree's `.claude/settings.local.json` `env` |

A check: `{name, cmd: [bin, ...args], when?, whenCmd?, timeoutMin?, retries?, blocking?, inputs?, cache?, split?}`.
`when` = a path that must exist; `whenCmd` = a command that must exit 0. `blocking: false` = advisory
(a red is recorded, the lane still counts as green). Every check runs at full speed (no QoS, nice or
pausing; the old `cpu: "soft"` is ignored) and, on macOS, under `caffeinate`. `timeoutMin` counts
awake time; a timeout, or a failure with the machine asleep in it, is inconclusive, not red. So is a
suite's own global timeout (Playwright's `Timed out waiting 720s for the test suite to run`) and a
failure on per-test timeouts while the machine was overloaded (mean load per core over 1.5 during the
stage): status `overloaded`. `heavy: true|false` marks a stage that times out first under load
(default: browser suites, by `e2e|playwright|browser|smoke|live|cypress` in its name or cmd): the
runner waits up to 20 min for load under `quietLoad` before it, and the tick launches no unit while
the runner is in or waiting for one. Only blocking stages wait: an advisory heavy stage (`blocking:
false`, e.g. a `live` suite) runs at once, since it cannot hold up a release. Tokens in
`cmd`: `{base}` (Stop hook: the session's baseline; runner: the last green), `{jobs}` (all cores, or
cores × `cap` from `~/.crew/runner/config.json`; also `CREW_JOBS` / `CARGO_BUILD_JOBS`), `{main}`.
A red is compared with the last green by failing test (pytest, vitest, jest, playwright, cargo,
node:test, go): only failures already there count as the environment's.

**Land tests** (`checks.land`): the cheap suites (unit tests, not db/e2e/perf), run by every land
(the Stop hook's and the tick's) in the branch's worktree once the lane is merged in and the land
guards passed, so a unit fixes its own breakage before it lands. Same stage shape and runner as the
gate (`{name, cmd, when?, whenCmd?, timeoutMin? (20), retries? (1), blocking?}`, caffeinate,
awake-time timeout); tokens `{base}` = the lane rev it lands on, `{jobs}`, `{main}`. A pass is
remembered per (stage cmd, merged tree) in `<common>/hooks/land-passes.json`, so a repeated stop
does not rerun it. A failure refuses the land (`test-failed`: stage, failing tests, last 40 lines
back to the agent), unless every failing test also fails at the lane head in the gate's records
(then it is the lane's red: lands with a note). A timeout, a sleep or a stage that cannot start
lands with a note. Machine-wide, at most `landSlots` land-test runs at once (default 2); a land waits
`landWaitMin` minutes (default 10) for a slot, else it is `busy` and the next stop retries (the
tick does not wait). Both live in `~/.crew/runner/config.json` next to `cap`, `quietLoad` (load per
core under which a heavy gate stage starts, default 1.0) and `paused` (`crew runner pause|resume`).
Without `checks.land`, a land passes on build checks only and test breakage piles up until the gate
(`crew doctor` warns).

```json
"checks": {
  "land": [
    { "name": "pytest", "cmd": ["uv", "run", "pytest", "-m", "not db and not perf", "-n", "{jobs}"], "timeoutMin": 5 },
    { "name": "vitest", "cmd": ["npm", "--prefix", "app", "run", "test"], "when": "app/package.json", "timeoutMin": 3 }
  ]
}
```

**Pass cache (gate stages).** A gate stage that passed before on the same inputs is not run again:
it is recorded as `cached` with the sha it passed at (`from`) and counts as a pass; `crew status`,
`lanes status`, `crew landed` and the dashboard show it as e.g. `lint:cached, test:cached`. The key is
the stage's name, its `cmd` with `{base}` filled in (`{jobs}` left out: it changes speed, not the
result) and its input tree. `inputs` (git pathspecs) narrows that tree: without it, the commit's whole
tree; with `["web"]` only the files under web; with `[":(exclude)web"]` everything but web, so a
web-only land skips the Python suite. Only clean passes are stored (never a fail, timeout, sleep or
flaky pass), in `<git common dir>/gate/stage-pass.json` (the newest 2000). So a gate cut off by a
timeout or a sleep resumes at the stage that did not finish, and a bisect reruns only the stages whose
inputs changed. The rerun at the last green that tells an environment red from a code red never reads
the cache. `cache: false` runs the stage every time (a stage that reads the network, the clock or
anything outside the tree).

**Split suites (`split`, gate and land stages).** One big suite becomes parts that run, cache, retry
and fail on their own (`plugin/lib/lanes/split.mjs`). Name the test files and say where they go in the
command:

```json
{ "name": "test", "cmd": ["uv", "run", "pytest", "{files}"], "split": "tests/**/test_*.py" }
```

The stages are then `test/api`, `test/core`, …: one part per directory, or per file when they are all in
one; at most 12. A part that passed is not run again at the same content, so a gate cut off resumes
there and a failure reruns one part. A changed test file reruns its part; any other change reruns all
(within the stage's `inputs`), because crew does not guess what a test imports. A red part does not
stop the parts beside it. A land stops at its first red part.

| `split` key | meaning |
|---|---|
| `files` | git glob(s) of the test files; `"split": "<glob>"` is short for this. A test file no glob matches never runs, so keep them as wide as the runner's own |
| `from` | the directory the command changes into: `{files}` is relative to it |
| `max` | most parts (12); more are joined with their neighbours |
| `uses` | `{"<part>": [pathspecs]}`: what this part depends on. It then reruns only when that, its own files, the shared files beside the tests or a root manifest changed, and for real at least every 24 h |

`{files}` as an argument of its own becomes one argument per file; inside `sh -c "…"` the files are put
in quoted. A part whose tests are all deselected must still exit 0 (pytest exits 5: leave such files
out of the glob and give them their own stage). Keep suites that share state across files, or that set
up something slow once, whole. A project added from the board gets a split by itself when crew can
tell the test files for certain (`vitest run`, `node --test <glob>`, plain pytest); `crew doctor`
reports a split that cannot work. A repo whose stage does its own splitting (a script that picks
suites and prints `CREW-STAGE`) needs none of this.

**Stage result (`CREW-STAGE`).** A stage may print, as its last stdout line,
`CREW-STAGE {"ok":bool,"failures":[{suite,test,error}],"timedOut":bool,"inflight":[{suite,test}],"skipped":[suite],"waived":[{suite,test,expires}],"stale":[{suite,lastRun}],"neverGreen":[suite]}`
(`plugin/lib/lanes/stage-report.mjs`). The last such line wins; none, bad JSON or a non-boolean `ok`
falls back to the output tail. With it, a stage is red if its exit code **or** `ok` says so, its
failures are recorded by name (a timeout's `inflight` tests as `timed out in <test>`), and `waived`,
`stale`, `neverGreen` go on the stage record. Each lane keeps `stages: {name: {state, since, at,
failures}}` in `gate/status.json`; a stage turning red or timing out is announced once
(`stage-red`, advisory stages too), new stale / never-green suites once (`stage-stale`), and
`crew status` / `lanes status` add e.g. `advisory red: browser/gunnery (since 1a2b3c4) · waived 2
known-red · stale: browser/coop (3 d) · never green: browser/studio`.

`crew` block:

| key | default | meaning |
|---|---|---|
| `maxParallel` | 3 | the repo's width: units at once in this repo; `crew set <repo> width <n>` (or ←→ on the start screen) overrides it on this machine. The run takes the sum of the widths unless `run.json` sets its own `maxParallel` |
| `testWidth` | `maxParallel` | units at once in this repo while the runner tests another one; `crew set <repo> testwidth <n>` or the app. During a browser stage it counts only when `heavyHold` in `~/.crew/settings.json` is `repo` or `off` (`all`, the default, holds every launch) |
| `unitDiskGB` | 3 | disk one worktree unit needs; slots = (free − floor) / this |
| `floorGB` | 15 | free disk below which nothing launches (and crew runs gc) |
| `stallMin` | 20 | a unit waiting on input this long is stopped |
| `idleKillMin` | 60 | an idle finished session is stopped after this |
| `budgetMin` | 90 | default unit budget; a unit busy past 1.5 × its budget + 15 min is stopped |
| `locks` | `{}` | `{name: [globs]}` units sharing a lock never run together (plus built-in `exclusive`) |
| `planKeywords` | `[]` | words that match a plan to this repo when no transcript does |
| `planDirs` | `[]` | repo dirs with plans (e.g. `docs/plans`), read from the land lane |
| `planRules` | `[]` | lines the planner must follow when cutting units for this repo |
| `unitRules` | `[]` | lines added to the binding rules of every unit prompt |
| `autoUnits` | false | `true` or `{max, sources, commands, everyMin}`: when this repo has nothing queued during a run, the planner finds the next work itself (at most `max` units, default 2 × width; `sources` = lines on where the open work lives; `commands` = `[[bin, …args]]` crew runs and pastes into the prompt; every `everyMin`, default 45). An auto plan that finds nothing is retried after 3 × `everyMin`. `crew set <repo> auto on\|off` (or `a` on the start screen) overrides it |
| `waves` | false | `true` or `{closeWhenDone}`: work lands in numbered waves, each on its own branch (`wave-<n>`). A closed wave is tested and released on its own; the open one takes new work. With `closeWhenDone` (default true) the open wave closes once its units are done and a planned wave waits. The app's **Land in waves** switch overrides it per machine. See `docs/waves.md` |
| `stabilize` | `{afterRedMin: 60}` | a land lane red by code this long during a run is frozen as S: only fix units (pinned to it) and the runner's reverts land there, the runner gates it first and releases it when green, and a fresh build lane B (`dev` → `dev2`, `dev4` → `dev5`) becomes the land lane for all new work. What lands in S is carried into B every tick and before every land into B. S in main ends it (S retired). Only with new work waiting to land; with none the lane is fixed in place, and an open one whose B holds nothing of its own is folded back (S retired, fixes go to B). `false`: never by itself (`crew stabilize <repo>` still works); a number = minutes. See `docs/stabilize-lane.md` |
| `onRed` | `"revert"` | a confirmed code red the runner bisected to a land: `"revert"` takes that land's merge out of the lane (`git revert -m 1` on the lane head, under the land lock), asks for a gate of the new head and requeues the crew unit behind it once (a second revert blocks it); a plain session's land gets a notification. No revert for env reds, timeouts, green-first holds, a direct commit or a revert that conflicts: those get one fix unit. `"fix"`: always the fix unit (the old behaviour) |
| `regenerate` | — | command that rewrites `generated` files (.gitattributes) after a conflict |
| `mainGuard` | false | deny edits to tracked files in the main checkout (`CREW_ALLOW_MAIN=1` / `.claude/main.edit` to pass) |
| `verifyMainCheckout` | true | `false`: the Stop hook never runs checks in the user's own checkout |
| `buildDirs` | — | dirs `crew gc --build-only` may clear in kept worktrees |
| `notify` | — | `{min: "info"\|"warn"\|"error", landed: false, sound: true}` |

Model routing: `.claude/model-routing.json` = `{extend: {<base rule id>: {edits, editsOnly, tags}},
rules: [...], roles: {...}}` over `plugin/templates/model-routing.base.json`. Roles crew uses:
`planner`, `fix`, `watch` (the green-first test watch; base: Sonnet, low).

Breaking changes to these keys need a note here and a `crew doctor` check.
