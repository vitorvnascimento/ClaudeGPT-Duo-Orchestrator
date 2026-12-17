<p align="center">
  <a href="README.md"><img src="docs/assets/lang-en.svg" alt="English" height="40"></a>
  <a href="README.pt-BR.md"><img src="docs/assets/lang-pt.svg" alt="Português" height="40"></a>
  <a href="README.es.md"><img src="docs/assets/lang-es.svg" alt="Español" height="40"></a>
</p>

<p align="center">
  <img src="docs/assets/hero.svg" alt="Duo Orchestrator: Claude Code, Codex and Gemini through one verifying bridge" width="100%">
</p>

# Duo Orchestrator by Fusic

**A local, open-source multi-agent orchestrator for Claude Code, Codex and Gemini.**

Claude Code, Codex and Gemini work on the same task, and each part goes to the model that does it best. Everything runs on your computer, through the official CLIs and the subscriptions you already have.

| Latest release | License | Runs on | Runtime dependencies |
| --- | --- | --- | --- |
| [v0.7.2](https://github.com/vitorvnascimento/duo-orchestrator/releases/tag/v0.7.2) | [MIT](LICENSE) | macOS and Windows (Linux untested) | none |

## What it does

You keep talking to Claude Code or Codex as usual. That agent is the **brain**. When a task has parts that suit different models (code, a review, an illustration), the brain sends each part to the best model in your accounts. `duo`, the bridge, runs that model's official CLI and checks the result before the brain sees it.

<p align="center"><img src="docs/assets/flow-en.svg" alt="How a task moves: you ask, duo picks the best model, the executor works in isolation, duo checks the result" width="100%"></p>

```text
You: "/duo-delegate build the home page and a robot illustration at assets/robo.png"

Claude (Opus 5.5, brain)  ── writes the HTML/CSS
          │
          └─ duo delegate ──▶ Codex (GPT-6-Astra) ── generates assets/robo.png
                               │
                               └─ duo checks: only assets/ changed, valid 1254×1254 PNG,
                                  model that really ran: gpt-6-astra (from Codex's own log)
```

## What's included

| Part | What it is |
| --- | --- |
| `duo` command | The bridge. It delegates, checks, reports and integrates. Written in TypeScript, compiled to plain Node.js. |
| `duo-delegate` skill | Instructions for Claude Code (`/duo-delegate`) and Codex (`$duo-delegate`). `duo init` adds them to each project. |
| Model router | `duo recommend` picks the executor and model from your project's verified history. No AI is involved in that choice. |
| Parallel executors | Up to 4 at once by default, each in its own Git worktree. |
| Gemini executor | Optional and off by default. Uses the Antigravity CLI (`agy`) with your Google AI Pro subscription, and can create images. |
| Reports | `duo status` and `duo report` show what ran, time and tokens. `duo report --json` also shows the model that really ran (`model.reported`), when the CLI reports it. |
| Request formats | JSON schemas in [`schemas/`](schemas/). |

## Is it safe to use?

**Short answer:** it runs only on your computer, uses only your own logins, and checks every change before you accept it. It needs no API key and has no server of its own. Your prompts go only to the providers you already use (Anthropic, OpenAI and, if you turn it on, Google), through their own CLIs.

<p align="center"><img src="docs/assets/safety-en.svg" alt="Layers every delegation passes through: your login, scope, no shell, isolation, verification, clean logs" width="100%"></p>

**What duo does**

- Calls only the official `claude` and `codex` CLIs, plus `agy` if you turn Gemini on. It does not reuse tokens or call private endpoints.
- Removes API key and gateway variables before it starts an executor. A CLI set up to bill an API is blocked (the `subscription-only` profile).
- Blocks delegation to an account until you confirm in `.duo/config.json` that extra usage or credits are off or acceptable to you. This setting starts as `false`.
- Refuses paths outside the project, `..`, symbolic links and protected files such as `.env`, keys, `.git` and `.duo`.
- Starts each executor without a shell. The prompt goes in through stdin, with fixed arguments, a timeout and an output limit.
- Checks what really changed (by file hash) and compares it with what the model claimed. It runs a test command only when the request asks for it and the command is on your `acceptance.allowedCommands` list. Each entry is a prefix: `["npm","test"]` also allows `npm test -- --watch`, so list only commands you trust with any extra arguments. A "done" with a failing test becomes `failed`.
- Runs reviews in read-only mode.
- Keeps its records in your project's `.duo/` folder, which Git ignores. Secrets are redacted and model reasoning is removed before anything is written.

**What duo never does**

- Never sends your code, prompts or records to a server of its own. There is no duo server.
- Never runs `git reset --hard`, `git clean` or `git stash`, and never reverts your work. `duo apply` integrates a patch only if your files did not change in the meantime.
- Never installs anything on its own. The update check is anonymous (no token, login or e-mail), runs at most once a day and only prints a message. Turn it off with `DUO_NO_UPDATE_CHECK=1`.
- Never switches to a paid API or buys credits when a quota runs out.

**Limits we state upfront**

- By default, Claude and Codex tasks run in place, in your own checkout, held by the Codex sandbox or by Claude's permission rules. Ask for `isolation: worktree` to get a separate Git worktree; Gemini and computer use always get one.
- The Codex executor can read any file your user account can read. Its sandbox limits writing and network access, not reading.
- Some barriers are cooperative (the lock, `DUO_DEPTH`, command denylists). The enforced ones are the Codex sandbox, Claude's permission mode and duo's own check afterwards.
- Secret redaction works by pattern. A secret in an unknown format may pass.
- The Claude executor loads your user settings, so a personal hook that blocks writes makes the delegation fail. The Codex executor turns off your hooks and plugins by default, and Gemini runs with a private profile.

**Check it yourself**

- The source is in [`src/`](src/). [`package.json`](package.json) has no runtime dependencies, only `typescript` and `@types/node` for development.
- `npm test` runs the offline test suite. It calls no model.
- `duo doctor` shows versions, login method and conflicts without calling any model.
- Security policy and private vulnerability reports: [SECURITY.md](SECURITY.md).

## Requirements

| Item | How to get it |
| --- | --- |
| Node.js 22.12 or newer, and Git | [nodejs.org](https://nodejs.org) (or `brew install node`) |
| Claude Code CLI 2.1.280 or newer, with a Pro or Max plan | `npm install -g @anthropic-ai/claude-code`, then `claude` and `/login` |
| Codex CLI with a ChatGPT Plus or Pro account | `npm install -g @openai/codex`, then `codex login` |
| Optional: Antigravity CLI (`agy` 1.5.30 to 1.5.32; 1.5.32 on macOS only for now) | Only for the Gemini executor. Details in the [full guide](docs/guide.md#gemini-executor-opt-in). |

The VS Code extensions do not put the CLIs on your PATH, so install the CLIs even if you use the extensions. Check with `claude --version` and `codex --version`. One account is enough to start, but duo is built to combine them.

## Install

**Option 1: clone and link** (recommended, easy to update)

```bash
git clone https://github.com/vitorvnascimento/duo-orchestrator.git duo-orchestrator
cd duo-orchestrator
npm ci
npm run build
npm link
duo --version
```

To update, run `git pull`, `npm ci`, `npm run build` and `npm link` again in that folder.

**Option 2: release package** (no build step)

```bash
npm install -g https://github.com/vitorvnascimento/duo-orchestrator/releases/download/v0.7.2/duo-orchestrator-0.7.2.tgz
duo --version
```

With this option, `duo update --apply` installs new versions. To remove duo: `npm uninstall -g duo-orchestrator`.

## First use

These steps run in order, inside a project that is a Git repository.

1. Turn duo on in the project. The first command only shows what it would create.

   ```bash
   cd ~/my-project
   duo init
   duo init --apply
   ```

2. Open `.duo/config.json`. List the test commands duo may run in `acceptance.allowedCommands`, for example `[["npm","test"]]`. Then check your extra-usage settings on claude.ai and ChatGPT and set `billing.acknowledgeUnverifiableExtraUsage` to `true` for each account that may receive work.

3. Check that everything is ready. Neither command uses your quota.

   ```bash
   duo doctor
   duo models
   ```

4. Ask for work. In Claude Code type `/duo-delegate` followed by the task. In Codex type `$duo-delegate`. Approve the `duo delegate` command when the brain asks.

## Commands

| Command | What it does |
| --- | --- |
| `duo doctor` | Checks versions, login method and conflicts, without calling a model. |
| `duo init --apply` | Adds the config and skills to a project, with a preview and a backup. |
| `duo models` | Lists the models in your connected accounts. |
| `duo recommend --kind review` | Suggests executor, model and effort for a kind of task, from your project's evidence. |
| `duo delegate --request <file>` | Runs one delegation and prints the checked result as JSON. |
| `duo status` / `duo report` | Shows tasks, time and tokens. Add `--json` to `duo report` to see the model that really ran (`model.reported`), when the CLI reports it. |
| `duo apply --task-id <id>` | Integrates a patch from a worktree task. |
| `duo cancel --run-id <id>` | Stops a run and its processes. |
| `duo handoff --to <client>` | Writes a handoff note to switch brains. |
| `duo update` | Checks for a new version. `--apply` installs it. |

## Tested

v0.7.2 was tested on macOS on December 17, 2026 with Claude Code 2.1.351, Codex CLI 0.178.0 and `agy` 1.5.32.

- macOS: 1537 offline tests with 0 failures, 17 of 17 real end-to-end delegations, 23 of 23 Gemini checks on December 16 (a December 17 rerun got 20 of 23: image quota exhausted, a browser probe the model did not attempt, and a profile-isolation check that saw another app running `agy` on the real profile; that last cause is likely but not confirmed) and a 100/100 quality score.
- Windows: not retested for 0.7.2. It stays on `agy` 1.5.31, last tested with v0.7.1 (offline tests with 0 failures, real delegations in all three directions, 35 of 36 Gemini checks).

Evidence is in [docs/evidencias/](docs/evidencias/) and the history in [CHANGELOG.md](CHANGELOG.md).

## Learn more

- [Full guide](docs/guide.md): adaptive model selection, quotas, parallel executors, computer use, Gemini, Windows notes and every known limitation (English and Portuguese).
- [docs/autenticacao.md](docs/autenticacao.md): official logins, the subscription-only profile and extra usage.
- [docs/compatibilidade.md](docs/compatibilidade.md): CLI versions observed.
- [SECURITY.md](SECURITY.md): security model and how to report a problem.

## License

[MIT](LICENSE). Only the maintainer publishes releases; the repository is public to read and use.
