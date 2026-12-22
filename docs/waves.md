# Waves: work lands in numbered batches, each on its own branch

Without waves, a project has one long-lived land lane (`dev`, then `dev2`, `dev10` …). Everything lands
there, and a red test holds up all of it. With waves, the work comes in numbered batches:

- **open**: the wave new work lands in. There is always exactly one.
- **closed**: frozen. Only fixes and reverts land in it. The runner tests it first and releases it to
  main once it is green. A red closed wave holds up only itself: new work keeps landing in the next one.
- **planned**: a number that units are assigned to. Those units wait, and the wave opens when the open
  one closes.
- **released**: its head is in main and its branch is retired.
- **folded**: it was closed, but nothing new had landed after it, so its content goes on in the next wave.

Each new wave gets its own branch, `wave-<n>`, forked from the head of the wave before it. Main only
ever fast-forwards.

## How it works

Closing a wave is the [stabilize split](stabilize-lane.md): the closed wave is S and the next wave is B.
The stabilize code carries fixes from the closed wave into the open one, tests the closed one first,
releases it when green and retires it. `plugin/lib/lanes/waves.mjs` only keeps the numbers. Every tick,
`syncWaves()` reads the lanes and records what each wave is. That means a split started by the red
trigger (`crew.stabilize.afterRedMin`), by hand, or by closing a wave all show up as waves.

There is one closed wave at a time. A second close waits until the first one is in main.

The record lives in `lanes.json`: `waves: [{ n, lane, state, title?, openedAt, closedAt?, releasedAt? }]`.
A unit carries the number of its wave as `wave`. Units with no number join the open wave when they start.

## When a wave closes

- **By you**: "Close wave N" on the project's Queue page or in its drawer, or `crew wave <repo> close`.
- **When it is done**: a planned wave has units waiting, and every unit of the open wave has ended with
  at least one landed. Turn this off with `crew.waves: { closeWhenDone: false }`.
- **When it is red**: the lane is red by code for `crew.stabilize.afterRedMin` and new work waits
  (the stabilize trigger).

## Turning it on

- In the app, open the project drawer and switch on **Land in waves**. This is machine-local, stored in
  repos.json.
- Or in the project file: `.claude/project.json` → `"crew": { "waves": true }`.

The first tick adopts the lanes as they are: the current land lane becomes wave 1, with no branch move.
An open stabilize becomes waves 1 (closed) and 2 (open).

## Commands

```
crew wave <repo>                      the waves and their states
crew wave <repo> close [--title t]    close the open wave
crew wave <repo> plan <unit…>         put queued units into the next (planned) wave
crew wave <repo> assign <n|none> <unit…>   move queued units to wave n, or back to the open wave
```

A unit cannot be moved to an earlier wave than a queued unit it waits for (`after`).

## Backlog

Separate from waves, a queued unit can be parked in the **backlog** (`backlog: true`). crew never starts
it, counts it as queued, or puts it in order. You queue it again from the Queue page (pick it, then
"Queue first" or "Queue at the end"), from the Start-a-run dialog, or by planning it into a wave. The
planner marks a unit as backlog only when the plan itself calls it optional, and never when another
unit waits for it.
