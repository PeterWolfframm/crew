<div align="center">

# 🚣 crew

**Write the plan. Go to bed. Wake up to a green `main`.**<br>
A crew of Claude Code agents builds it in parallel, and `main` only moves when the tests are 🟢.

🍎 macOS · 🟩 Node 22+ · 🤖 [Claude Code](https://claude.com/claude-code) 2.1+ · 📄 MIT

[🎓 Tutorial](#-try-it-in-3-minutes) · [⚡ Install](#-install) · [🌱 First project](#-your-first-project) · [🕹️ Daily use](#%EF%B8%8F-daily-use) · [📚 Reference](docs/reference.md)

<img src="docs/img/board.png" alt="The crew board: units queued, running, landed and needing you" width="900">

</div>

## 🤔 Why

One coding agent is easy. Five at once is a mess: they edit the same files, break each other's tests, and you become the merge queue.

crew is that merge queue, and the shift planner too:

- 📋 **Plans in, commits out.** Write what you want in plain words. crew cuts it into small 🧩 units and works out what can run side by side.
- 🌳 **Nobody touches your checkout.** Every agent works in its own git worktree.
- 🛬 **Only checked work lands.** Each branch is merged with the lane and run through your build checks and fast tests first. If it fails, crew sends one retry and tells it why.
- 🟢 **Green or it does not ship.** A background runner tests the lane as a whole. Green goes to `main`; a land that broke it is found and reverted.
- 🌙 **Works while you don't.** Give it an end time, and read the summary when you are back.

## 🎓 Try it in 3 minutes

No Claude account, no tokens, nothing of yours is touched:

```sh
git clone https://github.com/PeterWolfframm/crew.git
cd crew && npm install && npm link
crew tutorial
```

The tutorial creates **🏁 emoji-regatta**, a tiny example project, and takes one plan all the way to `main`. The agents' work is scripted; the worktrees, tests, landing, release and board are the real thing.

```
🛬  boats       landed   🦆 Add a duck, a turtle and a shark
🛬  weather     landed   🌦️ Weather that slows the boats
🚧  podium      blocked  the fastest boat gets gold        ← a real bug, caught by a real test
🚣  podium-fix  running  make podium landable              ← crew sends a retry
⏳  race-day    queued   🏁 npm start runs the whole race  ← waits for the others
```

At the end you run what the crew built:

```
☀️  Race day!

🏁〰️〰️〰️〰️〰️〰️〰️🚣💦💦💦  Rowers
🏁〰️〰️〰️〰️〰️〰️〰️〰️〰️〰️〰️〰️🦆💦💦  Duck
🏁〰️〰️〰️〰️〰️〰️〰️〰️〰️〰️〰️〰️〰️〰️〰️🐢💦  Turtle
🏁🦈💦💦💦💦  Shark

🥇 🦈 Shark (12.5 s)
```

It lives in `~/crew-tutorial`. `crew tutorial clean` removes it, `crew tutorial --fast` runs it without pauses.

## ⚡ Install

You need macOS, git, Node 22+ and a signed-in [Claude Code](https://claude.com/claude-code). After the `npm link` above:

```sh
crew skill install                                      # 💬 /crew in every Claude Code session
claude plugin marketplace add PeterWolfframm/crew       # 🔌 the hooks that land work
claude plugin install crew@crew
crew doctor                                             # 🩺 is everything wired?
```

Keep the cloned folder: `crew` and `/crew` run from it.

## 🌱 Your first project

It has to be a git repo with a `main` branch.

1. **Add it.** crew looks for your checks, writes `.claude/project.json` and creates the `dev` lane.

   ```sh
   cd ~/Code/my-app
   crew add . --setup
   ```

2. **Look at `.claude/project.json`.** crew can only be as careful as these checks:

   ```jsonc
   {
     "name": "my-app",
     "land": "dev",
     "checks": {
       "quick": [{ "name": "types", "cmd": ["npm", "run", "typecheck"] }],  // ⚡ before every land
       "land":  [{ "name": "unit",  "cmd": ["npm", "test"] }],              // 🛬 fast tests, on the merged result
       "gate":  [{ "name": "all",   "cmd": ["npm", "run", "test:all"] }]    // 🧪 everything, before main moves
     },
     "crew": { "maxParallel": 1 }                                           // 🚣 how many agents at once
   }
   ```

   (JSON has no comments: leave them out.) Every key: [docs/project-json.md](docs/project-json.md).

3. **Turn the plugin on** for this repo in `.claude/settings.json`:

   ```json
   { "enabledPlugins": { "crew@crew": true } }
   ```

4. **Commit both files and give them to the lane.** The last command is for a new `dev` only: it moves the branch to `main`.

   ```sh
   echo ".claude/worktrees/" >> .gitignore
   git add .gitignore .claude/project.json .claude/settings.json
   git commit -m "🚣 Add crew"
   git branch -f dev main
   crew doctor
   ```

5. **Give it something to do.** In Claude Code:

   ```
   /crew add a dark mode toggle to my-app
   /crew go
   ```

> [!IMPORTANT]
> crew starts Claude Code sessions that edit, run commands and commit **without asking you each time**, and they use your Claude plan. When the gate is green during a run, crew moves `main` and **pushes it to `origin`** if there is one. Start with one agent on a repo you know well. `crew pause` stops new work at any time.

## 🕹️ Daily use

| you want to | say in Claude Code | or in a terminal |
|---|---|---|
| 📺 see everything | `/crew status` | `crew` (opens the board) |
| ➕ add work | `/crew add search to my-app` | `crew plan my-app plan.md` |
| 🚀 start now, no questions | `/crew go` | `crew go --until 18:00` |
| 🧭 start with a look first | `/crew` | `crew preview` |
| ✋ hold | `/crew pause` | `crew pause` / `crew resume` |
| ☕ catch up | `/crew morning` | `crew summary` |

**Good plans make good crews.** One heading per piece of work, name the files, and say how you can tell that it is done.

## 🗺️ How it works

```mermaid
flowchart LR
  P["📋 plan"] --> U["🧩 units"]
  U --> A["🚣 agent in a 🌳 worktree"]
  A --> C{"🛬 checks and<br>fast tests"}
  C -- fails --> R["🩹 one retry"] --> C
  C -- passes --> L["🏊 lane (dev)"]
  L --> G{"🧪 gate"}
  G -- 🔴 --> V["↩️ revert the land<br>that broke it"] --> L
  G -- 🟢 --> M["🚀 main"]
```

| | word | means |
|---|---|---|
| 🧩 | unit | one piece of a plan, for one agent |
| 🏊 | lane | the branch where finished work lands first, usually `dev` |
| 🛬 | land | a unit's branch is merged into the lane |
| 🧪 | gate | all your tests, run on the lane by the background runner |
| 🚀 | release | `main` fast-forwards to a green lane |

crew is plain Node with git underneath. Your plans, queues and logs stay in `~/.crew`, and the board listens on `127.0.0.1` only.

## 🩺 When something is off

| you see | do |
|---|---|
| anything odd | `crew doctor` names what is wrong |
| "The test runner is not running" | `crew runner install` |
| a unit is 🚧 blocked | open **Needs you** on the board, or `crew triage my-app` |
| the lane is 🔴 | `/crew why is my-app red?`, or `crew fix my-app` |
| `plugin … not enabled` | step 3 of [Your first project](#-your-first-project) |

## 📚 More

[Reference: every command and part](docs/reference.md) · [project.json](docs/project-json.md) · [Waves](docs/waves.md) · [Stabilize a red lane](docs/stabilize-lane.md) · [Browser feedback](docs/feedback.md) · [Contributing](CONTRIBUTING.md)

📄 [MIT](LICENSE). crew is an independent project and is not made by Anthropic.
