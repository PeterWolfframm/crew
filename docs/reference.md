# 📚 crew reference

> New here? Start with the [README](../README.md) or `crew tutorial`.

One orchestrator for every repo you work in. You write plans (plan mode, or a repo's `docs/plans/`),
or just tell crew what you want; crew turns that into worktree units, runs them until the cutoffs
you give it, lands them in each repo's lane, and a background runner keeps testing the lanes and
releases main on green. It runs any time of day, with no window open.

```
cd ~/Code/crew && npm install && npm link     # puts `crew` on PATH
crew skill install                             # /crew in every Claude Code session
crew add ~/Code/my-app                         # register repos (each needs .claude/project.json)
crew doctor                                    # is everything wired?
```

Then, in Claude Code:

```
/crew                     guided start: reads the plans, judges them, shows the run, asks once
/crew go                  hard launch: no questions, crew decides plans, widths and times
/crew add dark mode to my-app      new work in plain words: a plan, cut into units
/crew pause · /crew why is my-app red? · /crew morning
```

and `crew` in a terminal opens the work app in the browser (http://crew.localhost:4791). `crew screen`
is the same run as a text screen in the terminal (`o` there opens the app).

## The app

Everything in one place, by mouse: the single source of truth for plans, units and their order. `crew` starts it when it is not running, and replaces it when
crew's code changed; `crew app stop` ends it. Closing it changes nothing about a run.

- **Add plan**: paste a handoff or a plan (or drop its file). crew takes the title from its first
  heading, guesses the project (a folder it names, else its name and `planKeywords`), saves it to
  `~/.crew/plans` and cuts it into units; ticked, it then puts the project's whole queue in order. A
  pasted lineup JSON (`{"units":[…]}`) is imported as it is (`crew import`).
- **Board**: one block per project with four columns: queued (drag to reorder; *Put in order* lets crew arrange
  it and set the waits), running (one slot per unit of width), landed, needs you. Its strip stays in view and
  shows where the work is: queue → running → the lane it lands in → tested → main. Columns scroll by themselves;
  *Open all* shows the whole queue (`#/queue/<project>`) or every land (`#/landed/<project>`) on one page.
- **How far a land is**: grey ring = landed in the lane, green ring = tested, solid green = in main. Red ring = held
  by somebody else's red test, red × = it broke the tests itself.
- **Tests**: one switch per project on its strip (`crew runner pause|resume <repo>`), or all at once in the line on
  top. Off: work still lands, but the runner, units tagged `tests` and the Stop hook test nothing there, and
  nothing is released. A test already running there stops within seconds (no verdict recorded), and first debug
  holds nothing there (no test could make it green). Where new units may start *during* a browser test is under Settings (`heavyHold`).
- **Needs you** (own page too): questions, red tests by name, units that did not land, tested work to release, and
  *Safe to clear*: units done another way, finished agents, merged worktrees (`crew tidy`). Each is checked again
  before it goes. `cli/engine/tidy.mjs`
- **Antigravity only** units are red and locked: Claude never reads, plans, arranges or starts them.
- **Add a project** (under the board, `crew add <path> --setup`): crew looks at the folder, writes a starter
  `.claude/project.json` with the checks it finds, creates the lane and registers it. Nothing is committed.
  `cli/engine/onboard.mjs`
- **What's best now** (top bar): the next useful things in order, each with its button. Rules, no model
  (`cli/ui/web/next.js`): a question, low disk, a red nobody is on, tested work to release, a paused run, tidying.
- **Send a fix unit**: for a red project (or with a note of your own). It starts at once and the project's tests
  wait until it is done, then run (`cli/engine/fixfirst.mjs`). *Needs a fix, nobody on it* on the strip means just
  that: the tests failed on an older branch, and nothing is running for it.
- **Force** (switch on the strip, `crew force <repo> on|off`): for when the fix units are out and the queue
  should just go in. Open fix units start first; then every queued unit starts as its width allows and lands
  with no test holds: no first debug, later waves, land tests, reverts, stabilize or fix unit per red. Turning
  it on turns the project's tests on, and the lane is tested after every land. Once the queue is empty and all
  of it landed, one major fix unit (120 min) makes the lane green; when it ends, force turns itself off.
  `plugin/lib/force.mjs`, `forceStep` in `cli/engine/tick.mjs`
- **Progress**: three weeks as a chart, each day in a few lines. The numbers are counted live; Haiku writes the words
  when you press Update, and only for days that changed (`cli/engine/story.mjs`).
- **Free up disk** (Settings): finished folders, and build caches in folders that stay (`cli/engine/space.mjs`).
- **Widths**: *At once* is on the strip. *More* has *While others are tested* (`testWidth`: units at once while the
  runner tests another project; unset, the same). An empty slot says why it is empty.
- **Plans**: every plan from plan mode (`~/.claude/plans`), crew (`~/.crew/plans`), the projects'
  `planDirs`, and any folder added under Settings. Read, edit, write new ones, queue them. A queued
  plan shows the units of each section next to its heading, and a Coverage box from its last cut:
  each section with its units, why it has none, or that none carries it.
- **Units and projects** open on click: stop, land, retry, drop, edit (also its waits: *Starts
  after*), release, test, settings, put the queue in order with a note ("backend before the desk").
- **Sort them out** (*Needs you*): every unit that did not land, sorted by what to do with it, with
  the reason (done by another unit, a repair for a finished lane, refused a permission, asked a question
  nobody saw, left unsaved files …). crew works that out from git, the queue and the sessions, for free;
  *Let Claude check the code* has Claude look whether the work is there. Another try is told how the last
  one ended. `cli/engine/triage.mjs`
- **Did it land?** (*Plans*): what a plan's units say, and on request what Claude finds in the code; then
  a new plan of what is left, or off the list (the file stays on disk). `cli/engine/plancheck.mjs`
- **Agents**: every Claude session, which of them do nothing, and a button to close those. Your own
  windows and working sessions are never closed from there. `cli/engine/agentlist.mjs`
- **A running unit** shows what its session does right now, read from its transcript (`sessions.mjs`).
- **Permission prompts**: a unit that needs your OK asks at the top of every page, with the exact command:
  *Allow once* or *Deny*. It waits 10 minutes (`askMin`), then it goes on as without crew. Units are
  started with a `PermissionRequest` hook for this (`cli/hooks/permission.mjs`, `cli/engine/asks.mjs`;
  off: `askHere: false`, or Settings). Your own sessions are not touched.
- **Start at login** (Settings, `crew app login on|off`): a launchd agent starts the app, never a run.
- **While you were away**: after 20 minutes without a look the app offers a short word on what happened
  (Haiku, asked only when you click). `cli/engine/away.mjs`
- **Activity**: the feed as single events (landed, started, stuck, you …) by day and project, and the run's summary. `cli/ui/web/feed.js`

What Claude does for crew (cutting, arranging, checking) shows its steps while it runs and is kept in
`~/.crew/jobs`, so restarting the app loses nothing. When crew's code changes, the loop hands over to a
fresh one between two ticks and replaces the app, and an open page reloads itself.

It listens on 127.0.0.1 only: it reads `~/.crew` and runs `crew` commands.

## Pieces

| piece | where | does |
|---|---|---|
| skill `/crew` | `skill/crew/SKILL.md` (`crew skill install` links it to `~/.claude/skills/crew`) | the front end: starts runs (guided or hard launch), turns plain-words requests into plans and units, changes settings, answers questions, gives the summary. It only calls `crew` commands. Replaces `/lineup` and `/night` |
| `crew` | `cli/ui/server.mjs`, `cli/ui/work.mjs` (what it shows), `cli/engine/plans.mjs`, `cli/ui/web/` (the page, no build step) | the work app in the browser: board, tests, plans, controls |
| `crew screen` | `cli/ui/app.mjs`, `cli/ui/view.mjs` | the live status screen: repos (lane, last green, red and why), units, feed. Full-screen in the alternate buffer, always one line shorter than the terminal, synchronized writes: no blinking |
| loop | `cli/engine/bg.mjs`, `crew loop` | started detached when a run starts (`crew bg`): cuts the run's plans, ticks every 3 min (sooner on `crew poke`), runs the first-debug watches and auto plans, keeps the Mac awake, exits when the run ends. The status screen restarts it if it died |
| plugin `crew@crew` | `plugin/` | hooks every session of a registered repo uses: WorktreeCreate (branch from the land lane, links, submodules), Stop (build checks → land tests `checks.land` on the merged tree → land in the lane), SessionStart (lane + last green), main-guard (opt-in); the `lanes` CLI (land, status, release, …) |
| tick | `cli/engine/tick.mjs` | code, no LLM, one at a time (a lock): settle units (land what finished, stop what stalled or ran far over budget; with no run it still settles units left running), one retry unit for a blocked land, a fix unit for a bisected red (one per repo per run; while stabilizing one per red, pinned to the frozen lane), stabilize a lane red too long while new work waits (freeze it, fork a build lane, carry, fold it back when no new work lands, end it once released: `docs/stabilize-lane.md`), fill free slots, summarise what changed. Its queue writes merge with changes made meanwhile |
| planner | `cli/engine/planner.mjs` | `claude -p` (read-only, JSON schema): plan + current queue → units to append, update or drop; models from `cli/engine/models.mjs` + the repo's `.claude/model-routing.json` |
| runner | `cli/runner/` (launchd `com.crew.runner`) | tests each lane head with `checks.gate`, one gate at a time (crew's requests first, then the longest-waiting lane), at full speed under `caffeinate`; timeouts count awake time, a failure across a sleep is inconclusive. A red's failing tests are compared with the last green's: new ones make it a code red (bisected on those tests to the first bad land, one fix unit told which tests), only old ones make it `env` (no fix unit). Kills a stage a dead runner left behind. Releases a green head while a run is on |
| summary | `cli/engine/summary.mjs` | at the end of a run (and `crew summary`): units, the `decisions:`/`known:` lines of the landed commits, lanes and releases, what needs you next → `~/.crew/log/summary-<date>-<time>.md` |
| feedback | `cli/engine/feedback.mjs`, the `/api/feedback*` routes in `cli/ui/server.mjs`, the Feedback tab in `cli/ui/web/`, `crew feedback` | notes from the Chrome extension (element, screenshot, console) kept in `~/.crew/feedback*`, pinned to a project by page origin, sent to the queue as one plan per project. Own guard: pinned extension id + token ([docs/feedback.md](feedback.md)) |
| insights | `kind: "insight"` items in `cli/engine/feedback.mjs`, the Insights filter on the Feedback tab, `crew feedback` | findings from real usage sent by the extension on `POST /api/feedback`; same list and statuses as feedback, queued as an `# Insights: <repo>` plan. The collector lives outside crew; only the extension delivers ([docs/feedback.md](feedback.md)) |
| tours | `cli/engine/tours.mjs`, `POST /api/tour` and `/api/tour-*` in `cli/ui/server.mjs`, the tours block on the Feedback tab, `crew tours` | guided tours from the extension kept in `~/.crew/tours`; "Add to the project" queues one plan that commits the tour file and the `trackerSnippet` player line |

Advisory (`blocking: false`) stages never stop the lane going green, but they are not silent: a stage
that turns red is announced once (`stage-red`) and stays on the `crew status` line until it is green
again. A stage can report its result by name with a `CREW-STAGE {json}` last line
([docs/project-json.md](project-json.md)).

## A run

**Guided** (`/crew`): crew reads `crew status` and `crew preview` (the plans, the go-live checks),
drops duplicate, done or off-topic plans, shows the run in a few lines and asks once: go as planned,
hard launch, change something, or plan only. **Hard launch** (`/crew go` or `crew go`): no questions.
Every recent plan matched to a repo and not run yet (same title twice: the newest), widths as set,
auto units for a repo with width but no work, first debug for a lane red by code, and cutoffs of
06:30 / 08:00 in the evening or 4 h + 90 min in the day (`--until`, `--green-by` override).

**Width.** A repo runs up to its width at once (`crew.maxParallel`, or `crew set <repo> width <n>`);
the run's cap is the sum of the widths. **Auto units.** A repo with auto on (or picked for this run)
and nothing queued gets its work found by the planner, at most every 45 min, until one try finds
nothing. **First debug** (test mode). A picked repo's lane is tested right away and all its units
except fix units wait. Every 15 min a watch (`claude -p`, role `watch`, read-only) reads the gate
status, the runner log and the running stage's live output and says wait / retest / fix / give up;
code checks the advice before acting (at most 3 fix units; give up only after 3 watches). Once the
head is green, the queue, plans and auto units start. Until the first cutoff the tick launches units;
after it, running units finish and land; near the second, the runner gets a final test request per
lane, and at green-by (or once every lane is green and released) the run ends with the summary.

Status screen keys: `↑↓` unit · `enter` details · `t` test the lane now · `T` tick now · `p` pause ·
`l` landed (every land, crew or session) · `f` the whole feed · `?` help · `q` quit (the run goes on).

## Commands

```
crew                             the work app in the browser (piped: the status as text)
crew tutorial [--fast] [--no-board] | clean   a guided first run on an example project (no tokens)
crew screen [--dry-run]          the live status screen in the terminal
crew go [--until HH:MM] [--green-by HH:MM] [--dry-run]    hard launch (dry run: throwaway state, nothing launches)
crew start --until HH:MM --green-by HH:MM [--plans repo=/a.md,… | --all-new] [--first-debug r,…] [--auto r,…]
crew preview [--json] · crew plans [--json]     what a hard launch would do, the go-live checks · the recent plans
crew unit <repo> <id> drop|requeue|stop|land · crew pause | resume · crew cutoffs <HH:MM> [<HH:MM>]
crew test <repo> · crew poke · crew end · crew summary [--write] · crew bg [status|start|stop]
crew fix <repo> [--lane <lane>] [--note "…"]     one unit repairs the lane now; the project's tests wait for it and run
                                 once it landed (it starts without a run, or in a paused one)
crew progress [--update]         what happened day by day (--update: Haiku tells the days that changed)
crew space [<repo>] | space free folders|caches [<repo>]    what the worktrees hold: finished folders, build caches
crew stabilize <repo> [on|off|status] [--into <lane>]   freeze the red lane for fixes; new work lands in a fresh lane
crew force <repo> [on|off|status]   fix units first, then the whole queue lands with no test holds; a test after each land; one major fix at the end
crew wave <repo> [close|plan <unit…>|assign <n|none> <unit…>]   waves: numbered batches on their own branches (docs/waves.md)
crew probe <repo> [--lane <lane>]                     Claude judges the failing tests: real bug, flaky, stale or the machine
crew skill [install]             the /crew skill link
crew feedback [token | extension <id> | map <host:port> <repo> | send <repo> [ids…] [--note "…"]]   the extension's notes (docs/feedback.md)
crew tours [show <id> | send <repo> <id>]   the extension's guided tours; send adds one to a project (docs/feedback.md)
crew status [--json]             the run, the runner, each repo's lane, head and last green
crew landed [<repo>] [--all] [--since 12h|3d] [--json]   every land in each lane — crew units, Claude Code
                                 sessions, by hand — against main, last green and the red, and what's next
crew tidy [<repo>] [--json]      what can go without losing work: settled units, finished sessions, merged worktrees
crew add <path> [--setup] | remove <name> | repos
crew set <repo> width <n>|default · testwidth <n>|default · auto on|off|default
crew app [stop|status]           the app's server
crew plan <repo> <plan.md…>|--auto   cut plans into units now (--auto: find the work)
crew arrange <repo> [--note "…"]     put the queued units in launch order and set their waits
crew tick [--json] | loop        one tick / the loop in the foreground (crew bg runs it detached)
crew runner install|uninstall|ensure|status|once|log|pause [<repo>]|resume [<repo>]
crew gc [<repo>|--all] [--apply] [--build-only]
crew lanes <repo> <args…>        the plugin's lanes CLI in that repo
crew migrate <repo> --lane <old> | --dev-ci     one-time moves from the per-repo pipelines
crew triage <repo> [--ask] [--json]              what did not land: why, and what to do (--ask: Claude checks the code)
crew check-plans [<repo>=]<plan.md…>            did these plans land? · crew replan <repo> <plan.md>: a new plan of the rest
crew agents [--json] | close <id…>              every Claude session; close those that do nothing
crew away [--since <time>]                      what happened since then, in a few lines
crew claude                                     does crew reach Claude, and how fast
crew import <repo> <lineup.json…>               carry an old /lineup file's open units into the queue
crew doctor [--json] | notify <event> | statusline
```

State: `~/.crew/` (`CREW_HOME`): repos, run, queues, inbox, feed + `log/<date>.md`, run summaries,
the loop (`loop.json`, `loop.log`, `wake`), runner status and config, notifications. Test records stay in each repo's `<git-common-dir>/gate/`.

`crew statusline` is a Claude Code `statusLine` command (user settings): model, 5h/7d usage, the
repo's last green; it caches the weekly usage the tick reads to stop launching at 94%.

Tests: `npm test` (on a throwaway `CREW_HOME`). Repo config: `docs/project-json.md`.
