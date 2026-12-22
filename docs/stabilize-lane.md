# Stabilize: green in the background while new work lands

> With `crew.waves` on, this split is how a wave closes: S is the closed wave and B the open one. See `docs/waves.md`.

A red land lane used to fight new work. Every land moved the red head, so the bisect started over and
fix units chased a moving target. Green-first went the other way and held every new unit until the
lane was green. Stabilize splits the lane in two:

- **S, the frozen lane**: the red land lane as it was. Only fix units (pinned to it) and the
  runner's reverts land here. The runner gates S first, sends crew's test requests there and
  releases it to main when it is green.
- **B, the build lane**: forked from S's head (`dev` → `dev2`, `dev4` → `dev5`), the new land lane.
  Plans, auto units and Claude Code sessions land here. Its gate waits until S is in main.

```
main ──●──────────────────────────────●  release S
        \                            /
 S  dev  ●──red──revert──fix─────────●  green
                    \      \
 B  dev2  ●──u1──u2──●──u3──●──u4──…    carried after every change in S
```

## The loop

1. **Start**: `crew stabilize <repo>`, or the tick during a run once the land lane has been red by
   code for `crew.stabilize.afterRedMin` (default 60 min, counted from the first tick that saw it red).
   Env reds never trigger it, and neither does a red with nothing waiting to land (no queued or
   running unit besides fixes): a build lane would shield nothing, so the land lane is fixed in place.
   Fix units already queued or running are pinned to S. A first bad land
   the runner already named on S's unchanged head is reverted right away.
2. **Revert first** (`crew.onRed: "revert"`): a code red in S, bisected to a merge, is reverted by
   the runner on S (no LLM). The crew unit behind it is requeued and lands in B with what broke.
3. **Fix units**: a red the runner could not revert (a conflict, a direct commit, an unsure bisect)
   gets a fix unit pinned to S. Its worktree branches from S (WorktreeCreate follows the pin) and it
   lands there. That is one fix unit per distinct red, at most 4 per run, one at a time.
4. **Carry**: what lands in S is merged into B every tick (`carryStabilize`). `land()` into B carries
   first too, so a land never fails as lane-behind. A carry conflict is a needs-you notification;
   lands into B wait until `crew lanes <repo> carry S B` succeeds.
5. **End**: S green → release (auto mode or a run's window; manual: `crew lanes <repo> release --lane S`).
   Once S's head is in main, the runner or the next tick ends the stabilize. S is retired, its pins
   are dropped and B stays the land lane. If B is red long enough, it becomes the next S.

6. **Fold**: nothing new waits to land and B holds no commit of its own (only carries of S): the
   split is pure overhead, so the tick folds it (`foldStabilize`). S is carried into B one last time
   and retired, its pins and pinned fix units move to B, and when B's tree is S's, S's gate record is
   copied to B (no new test or bisect). Fixes go to B from then on. A new split needs another
   `afterRedMin` of red and new work waiting.

`crew stabilize <repo> off` ends it by hand: S stays a live lane the runner keeps gating.

## Where

| piece | file |
|---|---|
| start, carry, fold, stop, next lane name | `plugin/lib/lanes/stabilize.mjs` (state: `lanes.json` `stabilize: {lane, into, since, by}`) |
| carry before a land into B; a branch that contains S may land | `plugin/lib/lanes/land.mjs` |
| fix worktrees branch from their pin | `plugin/hooks/worktree-create.mjs` |
| gate S first, requests to S, release S, end on release | `cli/runner/runner.mjs` (`dueLanes`, `gateLane`, `endStabilize`) |
| trigger, pins, carry, fix units for S, end | `cli/engine/tick.mjs` (`stabilizeStep`, `maybeFix`, `start`) |
| no green-first watch while stabilizing | `cli/engine/greenfirst.mjs` |
| `crew stabilize`, status line | `cli/control.mjs`, `cli/ui/data.mjs` |
| setting | `crew.stabilize` in `docs/project-json.md` |
| tests | `test/stabilize.test.mjs`, `test/engine.test.mjs` (tick: stabilize) |
