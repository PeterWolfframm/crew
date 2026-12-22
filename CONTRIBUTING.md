# 🛠️ Contributing

```sh
npm install
npm test                                       # everything, on a throwaway CREW_HOME (about 30 s)
node --test test/tutorial.test.mjs             # one file
node cli/bin/crew.mjs tutorial --fast          # the whole pipeline on the example project
```

| folder | what is in it |
|---|---|
| 🚣 `cli/engine/` | the tick, planner, queue and runs |
| 📺 `cli/ui/` | the board (`web/` is the page: no build step) and the text screen |
| 🧪 `cli/runner/` | the background test runner |
| 🔌 `plugin/` | the Claude Code hooks and the `lanes` pipeline |
| 💬 `skill/crew/` | the `/crew` skill |
| 🎓 `cli/tutorial.mjs` | the tutorial |

- Tests never touch the real `~/.crew`: set `CREW_HOME` before importing crew's code.
- `crew` runs from your clone, so a change is live at once. Work in a branch or worktree while a run is going.
- When you change a command, update `cli/bin/crew.mjs`, `docs/reference.md` and `skill/crew/SKILL.md`.

🐞 In a bug report, include the output of `crew doctor` and what you expected. Check it for private paths and project names first.
🔒 Found a security problem? Please use GitHub's private vulnerability reporting, not a public issue.
