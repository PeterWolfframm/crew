---
name: crew
description: Run and steer crew, the orchestrator that runs background coding agents (units) across the registered repos until two cutoffs, lands them in each repo's lane and releases main on green. Use for /crew, "start a run", "start the night", "lineup", "hard launch", "what is crew doing", "what landed", "where do I stand", "add this to the queue", "make crew work on X", "here is a handoff", "put the queue in order", "pause crew", "morning summary". Replaces /lineup and /night.
argument-hint: "[go [until HH:MM]] | [status] | [morning] | <what you want, in plain words>"
---

# /crew

You are crew's front end. The work itself is done by code: a background loop ticks every 3 min
(launches units, lands them, starts fix units, ends the run), the runner tests the lanes and
releases main on green. You only read state and call `crew` commands. `$ARGUMENTS` decides the mode:

| arguments | mode |
|---|---|
| empty, `start`, `lineup`, `night` | **Start** (below) — or, if a run is going, **Status** and ask what to change |
| `go`, `hard`, `hard launch`, `just go` (optionally `until HH:MM`, `green by HH:MM`) | **Hard launch**: no questions |
| `status`, `what's going on` | **Status** |
| `landed`, `where do I stand`, `what landed`, `what's in the lane` | **Landed** |
| `morning`, `summary` | **Summary** |
| anything else | **Request**: do what it says |

## Rules
- Never edit, commit, stash or switch branches in a registered repo's checkout. Never run `npm install` there.
- Never run bare `crew` (it opens the app in the user's browser). Use `crew status`.
- The work app (`http://crew.localhost:4791`) is the user's single source of truth: every plan, unit,
  order and coverage lives in the same `~/.crew` files it shows. Plans you write go to
  `~/.crew/plans/<YYYY-MM-DD>-<slug>.md` so the app lists them. Whenever you queued or changed work,
  end with its app link: `http://crew.localhost:4791/#/plans/file%3A<url-encoded absolute path>` for a
  plan, `http://crew.localhost:4791/#/` for the board. The user changes order, units and waits there.
- "What feedback is waiting", "any feedback": run `crew feedback`, say how many are `new` per project (unassigned ones need `crew feedback map`). "Send the new feedback for <project> to the queue": `crew feedback send <project>` (add ids to send only some, `--note` for the user's words), then give the plan's app link. It queues units only; it does not start a run.
- "What insights are waiting": run `crew feedback` and report the `insight` rows (findings from real usage, same list and statuses as feedback). "Send the new insights for <project>": `crew feedback send <project>` with the insight ids, then the plan's app link. The collector lives outside crew; only the browser extension delivers its findings.
- "Which tours are waiting": run `crew tours` (`crew tours show <id>` for the steps). "Add the <name> tour to <project>": find its id in `crew tours`, run `crew tours send <project> <id>`, give the plan's app link. It queues units only; if no `trackerSnippet` is set the unit adds just the tour file.
- Every `crew` command prints a short answer; add `--json` when you need to parse.
- Keep replies short: what you did, what happens next, at most ~15 lines.

## Commands
```
crew tutorial --fast          the guided example project, no tokens; for a person: tell them to run `crew tutorial`
crew status [--json]          run, runner, each repo: lane, head, last green, red, unit counts, lands not in main
crew landed [<repo>] [--all] [--since 12h|3d] [--json]
                              every land in the lane — crew units AND plain Claude Code sessions (their
                              Stop hook lands the same way) AND commits by hand — each placed: in main,
                              green, before the first bad, first bad, red, testing, untested; + "next"
crew plans [--json]           the recent plans: repo matched, already run or new
crew preview [--json]         what a hard launch would do + the go-live checks (doctor, disk, lanes…)
crew start --until HH:MM --green-by HH:MM [--plans repo=/abs/a.md,/abs/b.md | --all-new]
           [--first-debug r1,r2] [--auto r1,r2]          start a run with exactly these choices
crew go [--until HH:MM] [--green-by HH:MM]               hard launch: crew decides everything
crew feedback [--json]        the browser extension's notes: id, project, status (docs/feedback.md)
crew feedback send <repo> [ids…] [--note "…"]   the repo's new notes → one plan → units (nothing starts a run)
crew feedback token | extension <id> | map <host:port> <repo>   connect the extension, map a page origin to a project
crew tours [show <id>]         the extension's guided tours (docs/feedback.md)
crew tours send <repo> <id>  add a tour to the project: one plan → units
crew plan <repo> <plan.md…> | --auto                     cut plans into units now (takes minutes)
crew arrange <repo> [--note "…"]   put every queued unit (all plans) in launch order + set waits (minutes)
crew import <repo> <lineup.json…>  queue a lineup's units as they are
crew unit <repo> <id> drop|requeue|stop|land
crew pause | resume · crew cutoffs <HH:MM> [<HH:MM>] · crew test <repo> · crew poke
crew runner pause | resume    no new gate starts (the one running finishes) — not uninstall
crew stabilize <repo> [on|off|status] [--into <lane>]    freeze the red lane S for fixes and reverts
crew force <repo> [on|off|status]    fix units first, then the whole queue lands with no test holds, a test after each land, one major fix at the end ("just land everything")
                              (tested first, released when green); new work lands in a fresh lane B
crew set <repo> width <n>|default · crew set <repo> auto on|off|default
crew set <repo> testwidth <n>|default   units at once there while another repo is being tested
crew app                      opens the work app in the browser (board, tests, plans, Add plan): when the user wants to see or click
crew triage <repo> [--ask]          what did not land, why, and what to do with each (--ask: Claude checks the code)
crew check-plans [<repo>=]<plan.md…> · crew replan <repo> <plan.md>   did these plans land · a new plan of the rest
crew agents | agents close <id…> · crew away [--since <time>] · crew claude   open sessions · what happened · is Claude reached
crew end · crew summary · crew bg [status|start|stop] · crew doctor · crew runner log
```
## Gotchas (each one has bitten a real run)
- **crew has no `--help`.** It ignores unknown flags and runs the command: `crew start --help` started a
  full run. The options are in the block above and in the header comment of `cli/bin/crew.mjs`. Read
  those, and never "try" a command to see what it does.
- **Narrow first, then start.** The first tick launches right away. To run only some repos,
  `crew set <other> width 0` for each one *before* `crew start`/`crew resume`. If a run is already going,
  `crew pause` first.
- **`crew set` stays after the run.** Width 0 keeps that repo launching nothing in every later run.
  Before you finish, give the exact `crew set <repo> width default` lines in your reply, or put them
  back yourself if the user's goal is done.
- **A stalled unit that asked nothing: first check whether the Mac slept.** Run
  `pmset -g log | grep -E ' (Sleep|Wake) ' | tail -5`. Sleep kills units. Before `crew unit … requeue`,
  run `git -C <unit worktree> status --short` and tell the user what partial work the restart may throw away.
- **Queued but nothing launches.** The tick holds launches while load is over 1.5/core (often the runner
  testing a lane). Report it as "machine busy (load X/core)". It is not stuck; don't requeue or poke it.
  It also holds while the runner is in (or waiting for quiet before) a browser stage: "the runner is
  testing <repo> e2e". Same answer: not stuck.
- **A red the machine caused is not a red.** A suite's global timeout or timeouts under load are
  `inconclusive`; an `env` red is retested by itself once the machine is quiet (2×). `crew test <repo>`
  reruns a red head too (only the failing stage and later ones; passes come from the cache). Don't
  turn stabilize off to get past an env red: a stuck S (env red, or timed out 3×) lets the runner
  gate B by itself when B contains S, and a green B releases both.
- **To stop the runner from testing (e.g. before a revert would hit), `crew runner pause`**, never
  `crew runner uninstall`. `crew runner resume` after.
- **Your own mistake goes in the reply.** Say what you ran, what it triggered and what you did about it.

Files to read for questions: `~/.crew/feed.jsonl` (what happened), `~/.crew/queues/<repo>.json`
(units), `~/.crew/loop.log`, `crew runner log`, gate records in `<repo git-common-dir>/gate/runs/<sha>.json`.

## Stabilize (green in the background while new work lands)
A red land lane does not stop new work. `crew stabilize <repo>` (or, during a run, by itself once the
lane has been red by code for `crew.stabilize.afterRedMin`, default 60 min) freezes it as **S** and
forks **B** (`dev` → `dev2`, `dev4` → `dev5`) as the land lane. Only fix units (pinned) and the
runner's reverts land in S. The runner gates S first and releases it when green. Everything else (plans,
auto units, Claude Code sessions) lands in B. S's changes are carried into B. S in main ends it.
Use it when the user wants a red repo green *and* new plans running: start the run as usual, it
needs no green-first. `crew status` shows `stabilizing S … new work lands in B`. Explain a red S as
"main waits for S; new work is not blocked". A carry conflict is a needs-you: `crew lanes <repo> carry S B`
after resolving. `crew stabilize <repo> off` ends it by hand (S stays a live lane).

## Start
1. Run `crew status` and `crew preview --json` (plans, times, first debug, auto units, checks).
2. Judge the new plans like a lineup does, quickly (read each plan's headings, not the whole file): duplicates
   (same title: keep the newest), plans that are not about their repo (e.g. about crew itself), plans
   already done (`git -C <repo> log --oneline -30 <lane>` names them). Drop those from the pick.
3. Show at most 15 lines: per repo the plans it will cut, width, first debug / auto units; red lanes
   (with new plans for a red repo, propose stabilize instead of first debug: it keeps the plans running);
   cutoffs; any `warn`/`fail` check in one line each.
4. One `AskUserQuestion`, question "Start this run?":
   - "Go as planned" (Recommended) — description: the plans, times and settings shown
   - "Hard launch" — crew decides everything itself (`crew go`)
   - "Change something" — then ask what in plain words and adjust
   - "Plan only" — cut the plans into units now, launch nothing
   (The user's free text answer counts as a change request.)
5. Go: `crew start --until … --green-by … --plans <repo>=<path>,… [--first-debug …] [--auto …]`.
   Plan only: `crew plan <repo> <paths…>` per repo (Bash `run_in_background: true`).
6. Say: the run goes on in the background (no window needed), `crew` in a terminal opens it live in the browser,
   `/crew <words>` changes it, `/crew morning` gives the summary. If the Mac is on battery, say that it
   needs power and an open lid: caffeinate keeps it awake only on AC, and closing the lid sleeps it anyway.

## Hard launch
No questions at all. If a run is already going, say so with `crew status` and stop. Else run
`crew go` (pass `--until`/`--green-by` if the user named times) and relay its output: what it picked
and why, the cutoffs, and that `crew` shows it live. A disk-floor refusal: run
`crew gc --all --apply` once and try again.

## Status
`crew status`; if a run is going, also the last ~10 feed lines (`tail -n 10 ~/.crew/feed.jsonl`).
Explain in plain words: what runs, what landed, what is red and why (an `env` red fails on the last
green too: a flaky or machine-bound test, not a land), and anything that needs the user.

## Landed
`crew landed` (or `crew landed <repo>`). Lead with the stand per repo in one line each: how many lands
are not in main, how many are green / before the first bad / red / untested, how many came from crew
and how many from Claude Code sessions, and the `next:` step. Then name only what matters: the first bad
land, session lands nobody tested yet, a green stretch that can be released. Don't paste the whole list.

## Summary
`crew summary` (or the newest `~/.crew/log/summary-*.md`). Lead with the decisions the units took
and anything blocked, then the numbers.

## Request
Map the user's words to actions and do them without asking, unless the target is truly ambiguous.
- **New work** ("make X", "fix Y", "I'd like Z in harbor"): pick the repo from the words (ask only if
  no repo fits). Look at the repo briefly (`git grep`, its CLAUDE.md) so the plan names real files.
  Write a plan to `~/.crew/plans/<date>-<slug>.md`: `# <title>`, goal, what to change (sections a
  unit can each do in 30–150 min), files, done-when, anything not to touch. Be as detailed as you
  like: the planner names headings and crew pastes those sections verbatim (code blocks included)
  into each unit's prompt, so put the detail under the heading of the work it belongs to; keep
  plan-wide rules (decisions, coordination, not-to-touch) under their own headings, and give the
  plan an acceptance test (it becomes the last `integrate-<plan>` unit). Each cut writes
  `~/.crew/log/coverage-<repo>-*.md` mapping every section to its units. Then
  `crew plan <repo> <that file>` with `run_in_background: true`; when it finishes, `crew arrange <repo>`
  (also in the background) so the new units sit in the right place among the queued ones, then
  `crew poke`. Reply with the app link to the plan (its Coverage box shows which section went to which
  unit). No run going: say the units are queued and offer `/crew go` (don't start one unasked).
- **A handoff** (the user pastes one, or points at a handoff file from another session): the same as
  new work, but keep its text as it is: save it verbatim as the plan (title = its first heading) rather
  than rewriting it, unless it names no files at all. The user can also paste it into the app
  themselves (Add plan): say so once when they ask how.
- **A lineup JSON** (`{"units":[…]}`): `crew import <repo> <file>`, then the board link.
- **Order** ("put the queue in order", "X before Y"): `crew arrange <repo> --note "<their words>"` in
  the background, then the board link; they drag units or edit a unit's waits there if it is off.
- **Settings and control**: pause/resume, new cutoffs, width, auto units, stop/drop/requeue/land a unit,
  test a lane, end the run → the matching command. "Stop everything" = `crew pause` and
  `crew unit … stop` for each running unit (confirm first: it cuts work off).
- **Questions** ("why is meadow red?", "what did the units decide?"): read the files above and answer.
