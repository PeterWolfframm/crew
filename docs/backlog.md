# Backlog

- Probe that the plugin's Stop hook fires in `claude --bg -w` sessions (not yet confirmed; the tick
  lands a finished unit's branch itself when it didn't).
- Stabilize (docs/stabilize-lane.md) forks the build lane from the red head. Forking from the last
  green instead (leaving the red lands behind on purpose) is not offered.
- Stabilize gates only S: B's own reds are found once B becomes the next S. An option to gate B
  when the runner is idle would find them sooner.
- Planner: re-plan a plan that changed after its units were queued (today it shows as new again and
  the planner merges by id).
