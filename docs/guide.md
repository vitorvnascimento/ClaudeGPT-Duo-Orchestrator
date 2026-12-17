# Duo Orchestrator by Fusic: full guide

> Full reference guide (English, then Portuguese). For the short overview in English, Portuguese or Spanish, see the [README](../README.md).


**English** · [Português](#português)

**Claude Code and Codex working together in your VS Code, each part of the task handled by the model best suited to it, using the official CLIs and your own subscriptions.**

**Duo Orchestrator by Fusic** (`duo-orchestrator`) is a local bridge that lets **Claude Code** and **OpenAI Codex** work together through their official CLIs and your own subscriptions (no API keys; optional user-authorized loopback proxy). You talk normally to Claude Code (or Codex). When a task has different parts, such as code and an illustration, the agent you opened (the **brain**) uses the `duo-delegate` skill to send each part to the best available model in your connected accounts: Opus 5.5 for code and GPT-6-Astra for art, for example. The `duo` bridge runs the executor's CLI and **independently verifies the result** (changed files, scope, diffs, acceptance tests and valid images) before returning it to the brain. It records which model actually ran, reading Codex's own session log. Install with `git clone … && npm ci && npm run build && npm link` (or the release `.tgz`), run `duo init --apply` inside a Git project, and use `/duo-delegate` in Claude Code or `$duo-delegate` in Codex. Documentation is available in English and Portuguese.

```text
You: "/duo-delegate build the home page and a robot illustration at assets/robo.png"

Claude (Opus 5.5, brain)  ── writes the HTML/CSS
          │
          └─ duo delegate ──▶ Codex (GPT-6-Astra) ── generates assets/robo.png
                               │
                               └─ bridge checks: only assets/ changed, valid 1254×1254 PNG,
                                  effective model gpt-6-astra (from Codex's own session log)
```

> **Status (December 17, 2026):** **v0.7.2 is the latest public release.** New in 0.7.2: `agy` 1.5.32 is verified on macOS (containment battery 23/23 on 2026-12-16, Gemini images included; a 2026-12-17 rerun got 20/23: image quota, a browser probe not attempted, and G5, with another app running `agy` on the real profile as the likely but unconfirmed cause); Windows stays on 1.5.31 until its battery runs on 1.5.32. Tested on macOS with Claude Code 2.1.351, Codex CLI 0.178.0 and `agy` 1.5.32: offline suite 1537 tests, 0 fail; real E2E 17/17; quality 100/100. 0.7.1 brought compatibility with Codex CLI 0.178.0 (automatic Luna effort starts at `medium`; the `tool_call` stream item is recognized). Gemini images need `agy` 1.5.30 or 1.5.31, or 1.5.32 on macOS ([CHANGELOG.md](../CHANGELOG.md), [docs/evidencias/](evidencias/)). Linux remains untested.

## What the project is and is not

| It is | It is not |
| --- | --- |
| A local bridge calling the official `codex exec` and `claude -p` | A gateway reusing tokens to call private endpoints |
| Individual use, each client with its own official login | A service offering subscription login to third parties |
| A `subscription-only` profile that blocks API, gateway and cloud access | A disguised paid API or automatic billing fallback |
| One brain per run and several isolated executors per project (4 by default, configurable without a cap) | An autonomous swarm or a third planning AI |

## Requirements

| Item | How to get it |
| --- | --- |
| **Node.js 22.12+** and **Git** | [nodejs.org](https://nodejs.org) (or `brew install node`) |
| **Claude Code CLI 2.1.280+** with a Pro/Max subscription | `npm install -g @anthropic-ai/claude-code`, then `claude` and `/login`. Already installed? `claude update` |
| **Codex CLI** with a ChatGPT account (Plus/Pro) | `npm install -g @openai/codex`, then `codex login` |

VS Code extensions do not put the CLIs on PATH: install the CLIs even if you already use the extensions. Check with `claude --version` and `codex --version`. Last tested on 2026-12-17 with Claude Code 2.1.351 and Codex CLI 0.178.0 on macOS; Windows last on 2026-12-16 with Claude Code 2.1.348 and Codex CLI 0.178.0.

You can use just one of the two accounts, but the project's goal is to combine both.

## Quick installation

**Option 1 — clone and link (recommended; easy to update):**

```bash
git clone https://github.com/vitorvnascimento/duo-orchestrator.git duo-orchestrator
cd duo-orchestrator
npm ci          # install development dependencies
npm run build   # compile explicitly, even if prepare was blocked
npm link        # make the duo command available on PATH
duo --version
```

To update later, run these commands in the cloned duo installation directory (also on Windows):

```bash
git pull
npm ci
npm run build
npm link
duo --version
```

Recent npm versions may block automatic install scripts, including `prepare` in some installation modes. Run `npm run build` explicitly after `git pull`; `npm link` links the local package and its `duo` command globally. Keep npm's script protections enabled ([npm link](https://github.com/npm/cli/blob/latest/docs/lib/content/commands/npm-link.md), [npm script approval](https://github.com/npm/cli/blob/latest/docs/lib/content/commands/npm-approve-scripts.md)). To run the offline tests (no model is invoked): `npm test`.

**Option 2 — prebuilt release package (no compilation):**

These downloads install **v0.7.2**, the latest published version.

```bash
npm install -g https://github.com/vitorvnascimento/duo-orchestrator/releases/download/v0.7.2/duo-orchestrator-0.7.2.tgz
duo --version
```

Or download with the GitHub CLI and install the local file:

```bash
gh release download v0.7.2 -R vitorvnascimento/duo-orchestrator -p "*.tgz"
npm install -g ./duo-orchestrator-0.7.2.tgz
```

Without `npm link` or a global installation, use `node /caminho/duo-orchestrator/dist/src/cli/main.js` instead of `duo`. **Removal:** `npm uninstall -g duo-orchestrator` (or `npm unlink -g duo-orchestrator`).

### Updates

`duo` notifies you when a new version is released: at most once a day, in the background, it checks this repository's latest public GitHub release and, if a newer version exists, prints a terminal message (stderr, without interfering with `--json` output):

```text
duo: nova versão 0.7.2 disponível (instalada: 0.7.1). Novidades: https://github.com/vitorvnascimento/duo-orchestrator/releases/tag/v0.7.2
     Atualize com: duo update --apply   (desligar aviso: DUO_NO_UPDATE_CHECK=1)
```

- `duo update` checks immediately; `duo update --apply` installs the new version (`npm install -g` using the official release `.tgz`), on macOS and, from 0.6.2, on Windows. It only updates a global npm install: a clone (`npm link`) updates with the Option 1 commands, and `duo update` prints them.
- The check is anonymous: it sends no token, login, email or environment variables, and only accepts a stable release from this repository with the expected `.tgz`. Nothing is installed unless you request it.
- It does not check inside executors, in CI, in the Codex sandbox or with `DUO_NO_UPDATE_CHECK=1`.
- Only the maintainer publishes releases; the repository is public for reading and use.

> `npm install -g github:vitorvnascimento/duo-orchestrator` is **not** recommended: installing directly from GitHub depends on automatic preparation of a package that requires compilation. Use the explicit build above or the published release package.

## First use (5 minutes)

**1. Enable it in a project** (must be a Git repository):

```bash
cd ~/meu-projeto
duo init            # mostra o que vai criar, sem gravar nada
duo init --apply    # cria .duo/config.json e as skills do Claude e do Codex
```

This creates `.claude/skills/duo-delegate/`, `.agents/skills/duo-delegate/` and `.duo/config.json`, and adds `.duo/` to `.gitignore`. If `duo` is on PATH, the skills call only `duo`, and the project works on any machine with duo installed.

**2. Review `.duo/config.json`:**

- `acceptance.allowedCommands`: commands the bridge can run to verify the work, such as `[["npm","test"]]`. If the project has `npm test`, it is configured automatically.
- `billing.acknowledgeUnverifiableExtraUsage`: **protective gate**. Neither CLI reports whether extra usage or credits are enabled in your account. Check the claude.ai and ChatGPT settings and, if disabled (or acceptable to you), set the account receiving delegations to `true`. While it is `false`, delegation to that account is blocked. Details in [docs/autenticacao.md](autenticacao.md).

```json
"billing": { "profile": "subscription-only", "acknowledgeUnverifiableExtraUsage": { "claude": true, "codex": true } }
```

**3. Check:**

```bash
duo doctor    # as duas direções devem aparecer como "pronto"
duo models    # modelos disponíveis nas suas contas (não consome cota)
```

**4. Use it.** Open the project in VS Code and ask Claude Code:

```text
/duo-delegate adicione a função formatarPreco em src/preco.js com testes, e crie um ícone de carrinho em assets/carrinho.png
```

Or ask Codex, invoking the skill by name:

```text
$duo-delegate revise src/auth/ procurando falhas de segurança
```

When the brain requests permission to run `duo delegate`, approve that command. The delegated part takes 30 seconds to 2 minutes. In Codex, it requests execution outside the sandbox because it needs network access and the Claude login.

**5. Monitor:** `duo status` (what was delegated), `duo report` (time, tokens and the source of each number).

## Everyday use

- **Let evidence guide the choice:** without naming models, the brain consults `duo recommend`, which selects based on your project's verified history and capabilities (art only goes to models that generate images). When `model` is omitted from the request, adaptive selection chooses within the requested `executor` and records `tier`, `effort` and `selection`. In a new project, the first choice relies on judgment and improves with use.
- **Or force the choice:** *"use Opus 5.5 for code and GPT-6-Astra for art"*. Explicit `model` and `effort` are preserved; `complexity` (`light`, `standard` or `deep`) indicates the initial tier, subject to minimum tiers; `adaptive: false` or `duo delegate --no-adaptive` restores pre-adaptive behavior. The model must exist in the account (`duo models`).
- **Cross-review:** *"implement X and ask Codex to review it"*. The review runs in read-only mode.
- **Switch brains during work:** `duo handoff --to codex --next "..."` creates a document in `.duo/handoffs/` to open in the other AI.
- **Another computer:** install duo (Option 1 or 2), sign in to both CLIs and you are ready. If the project already has versioned skills and `duo` is on PATH, you do not need to run `init` again.

### When Claude has no quota

Open Codex as the brain and delegate independent work to another Codex model. Merge this field at the **root of the target project's `.duo/config.json`**, alongside `limits` and `routing`:

```json
{ "quotaPreference": "preserve-claude" }
```

In each delegation request, use `"brain": "codex"`, `"brainModel": "gpt-6-astra"` (replace with the brain's actual model), `"executor": "codex"` and an explicitly different `"model": "gpt-6.1-sol"`, available in your account. `quotaPreference` belongs in the project config, not inside `routing`, `billing` or the request. Delegating to the brain's own model is rejected. A run's brain is fixed: continue an existing Codex run or create a new Codex run with one initial request omitting `runId`; do not change a Claude run into a Codex run. The parallel example below uses this setup and `adaptive: false` to keep the executor choice explicit without automatic quota fallback.

Tips:
- In Codex with many installed skills, it may not find the skill on its own ("Exceeded skills context budget"). Invoke `$duo-delegate` explicitly.
- Do not edit scoped files during in-place execution. With worktrees, edits to files touched by the patch invalidate the base; other in-scope edits produce a warning.
- For HTML pages opened directly from disk in Safari, images in folders above the page do not load. Keep the HTML at the root and images in subfolders.

## Windows

**Supported since 0.6.1, with every executor since 0.6.4.** Claude Code, Codex and Gemini run as executors on Windows, and Claude or Codex as the brain. On 2026-12-05, real delegations Claude -> Codex, Claude -> Gemini (followed by `duo apply`) and Codex -> Claude all `succeeded` on a Windows PC, and `npm test` passed with 0 failures (1219 pass, 168 skipped; mostly macOS-only tests, not exercised there). On 2026-12-15 (0.7.0), `npm test` passed there with 0 failures (1290 pass, 186 skipped) and a Claude brain delegated an image to Gemini and applied it. Gemini details are in [Gemini executor](#gemini-executor-opt-in).

- **Update:** with a global npm install, `duo update --apply` (0.6.2 or newer). On 0.6.1 or older, once by hand: `npm install -g --ignore-scripts https://github.com/vitorvnascimento/duo-orchestrator/releases/download/v0.7.2/duo-orchestrator-0.7.2.tgz`. A clone updates with the Option 1 commands.
- **Claude executor (fixed in 0.6.4):** Claude Code compares Windows paths in POSIX form, so the duo writes its permission rules as `//c/Users/...`. Before 0.6.4 the Claude executor could not write anything on Windows.
- **Your user hooks also run in the Claude executor** (it loads only user settings). A hook in `~/.claude/settings.json` that blocks writes or commands makes the delegation fail; a hook that only rejects the first attempt does not, because the executor retries.

For a clone installation, use `npm link` and run `npm run build` explicitly after every `git pull`, following the update commands above: recent npm versions may block `prepare`. Edit **the target project's `.duo/config.json`**, not the duo installation's config, to set executor paths.

The bridge runs processes **without a shell**. For npm-generated `.cmd` shims with a single supported, existing target inside the `node_modules` directory beside the shim, the bridge reads the shim and executes the target directly: `.js`/`.cjs`/`.mjs` via the current Node.js executable, or `.exe` directly. Unknown or ambiguous shims, or those with targets outside that directory or otherwise unsupported, remain rejected. In those cases, configure the official `.exe` (Claude Code's native installer creates `claude.exe`) or an explicit `["node", "<script.js>"]` command in `.duo/config.json` as a fallback:

```json
{ "executors": { "claude": { "command": ["C:\\Users\\voce\\.local\\bin\\claude.exe"] },
                 "codex":  { "command": ["node", "C:\\caminho\\para\\@openai\\codex\\bin\\codex.js"] } } }
```

Worktrees share the existing `node_modules` directory through a **directory junction** (`limits.worktreeLinks` defaults to `["node_modules"]`), normally without administrator rights or Developer Mode. Ordinary symlinks, including file links, can still require administrator rights or Developer Mode; tests requiring them may be skipped when unavailable. Junction support does not make arbitrary symlinks valid scope paths. Prepare dependencies before launching executors; link failures are reported as limitations. Process termination uses `taskkill /T /F`.

## Commands

| Command | What it does |
| --- | --- |
| `duo doctor [--json]` | Diagnostics without inference: versions, supported flags (read from `--help`), authentication method from official status, billing conflicts, hooks/MCP and other coordinators. |
| `duo init [--brain claude\|codex] [--apply] [--overwrite]` | Project config and skills with preview/diff and backup. |
| `duo delegate --request <arquivo> [--no-adaptive]` | Executes a brain request (format in `schemas/delegation-request.schema.json`). Prints final JSON; `--no-adaptive` disables adaptive selection for this execution. |
| `duo delegate --resume <taskId> [--timeout-sec N]` | Resumes a `blocked` task (timeout, interruption, quota, login…), reusing the native session; `--timeout-sec` gives the resumed execution more time. |
| `duo models [--refresh] [--json]` | Models available in connected accounts (Claude and Codex), with tier, efforts, extra usage, origin, vendor recommended/legacy status, successor and retirement, tools (e.g. image generation) and the source used. No inference; 6 h cache per CLI version (1 h if any source is degraded). |
| `duo recommend [--request <pedido.json>] [--kind …] [--needs image_generation] [--paths …] [--risk …] [--brain …] [--brain-model …]` | Deterministic recommendation based on evidence, capability and availability. Output includes `tier`, `effort` and `selection`, plus executor/model, or indicates doing it yourself. `--request` provides the actual objective, scope and acceptance criteria. |
| `duo status [--run-id <id>] [--json]` | Runs, tasks and active executor slots. Detects interruptions (bridge no longer running) and marks tasks `blocked`. |
| `duo report [--run-id] [--json]` | Deterministic report with the source of each number. |
| `duo cancel --run-id <id>` | Terminates bridge and executor (process tree) and marks `cancelled`. |
| `duo apply --task-id <id>` | Integrates a `worktree` task's patch, only if HEAD and the files touched by the patch have not changed. |
| `duo accept --task-id <id> [--reject] --note "..."` | Records the brain's decision (accepted tasks enter the metric). |
| `duo handoff --to <cliente>` | Handoff document to switch brains. |
| `duo quota show` / `duo quota set …` / `duo quota refresh` | Observed account state, manual records and Codex reading through app-server. |
| `duo update [--apply]` | Checks for a new version (public release, no credentials) and, with `--apply`, installs it. |

`delegate` exit codes: `0` succeeded, `1` failed, `2` invalid request, `3` blocked, `4` cancelled.

## Multiple models, the best for each part

The bridge is not limited to "Claude or Codex": it works with **models**.

- **`duo models`** discovers what connected accounts offer, without inference. In Claude, it uses the `initialize` handshake (the same as the Agent SDK's `supportedModels()`). In Codex, it uses `model/list` and `modelProvider/capabilities/read` from `codex app-server`, methods on the stable protocol surface used by the VS Code extension. If a source fails or changes format, the bridge falls back to the next: `codex debug models`, then the last good catalog (marked stale), then `routing.candidates`. `duo doctor` checks the protocol contract locally and warns before something breaks. Example account: Opus 5.5, Sonnet 5.5, Fable 5.1, Haiku 4.5 and others in Claude; GPT-6.1-Sol, GPT-6-Astra, GPT-6-Sol, GPT-6-Luna and the 5.x family in Codex, plus the **`image_generation`** tool.
- **Each subtask declares its requirements:** `kind: "asset"` + `needs: ["image_generation"]` for art. The router only considers models with that capability.
- **Any model, any brain:** delegation can target the **same client with another model** (e.g. GPT-6-Sol brain → art with GPT-6-Astra; Opus 5.5 brain → simple task with Sonnet 5). Only delegation to the brain's own model is rejected.
- **The bridge validates before and after:** it blocks a `model` that does not exist in the account (listing available models) and, for art, checks the binary signature of the image written within scope (PNG/JPEG/WebP/GIF). A "completed" without a valid image becomes `failed`.
- **Two image executors:** Codex draws with its `image_generation` tool (GPT Image; OpenAI picks the model). Gemini draws with Nano Banana through `agy`: the executor calls the `image-generator` subagent, and the bridge itself copies the generated image to the task's target (the executor cannot write files in an image task). A Gemini image task has exactly one `.png` or `.jpg` target; for several images, delegate several tasks. `agy` picks the file format and offers no way to ask for another (`agy` 1.5.30 to 1.5.32 write JPEG), so the target's extension must match it: on a mismatch the task fails and names the extension to use. For a guaranteed PNG, use Codex. Replacing an existing image works, and `duo apply` refuses it if someone changed that file in the meantime. `agy` does not report the image model (likely Nano Banana 3), so the task records it as unknown. Before each Gemini image task the bridge reads `agy usage`; when the weekly Gemini limit is at 0%, the task is refused before any call, the router skips Gemini for images until the reset, and Codex stays the image executor. Gemini images are only enabled on `agy` versions that passed the image checks of the containment battery, today 1.5.30 and 1.5.31 on macOS and Windows, and 1.5.32 on macOS (`duo doctor` shows "geração de imagem: pronta" or why it is blocked).

### v0.3.0 foundation (phases 1 and 2)

The catalog records `cliVersions` and expires after 6 h (1 h when degraded). Updating either CLI invalidates the cache on the next query; `duo models --refresh` forces discovery. The list depends on the installed version: the Codex server also filters by `client_version`.

`duo models` shows the `light`, `standard` or `deep` tier, supported efforts, origin and extra usage. JSON includes `tier`, `presumed`, `extraUsage` and `source`. Default tiers follow families: Opus/Fable/Astra → deep; Sonnet/Sol/Terra → standard; Haiku/Luna/Mini/Nano → light. Unknown families receive presumed standard. The first regex in `routing.adaptive.tiers` matching ID, alias or name (case-insensitive) takes precedence.

Models from the root `model` keys in `~/.codex/config.toml` and `~/.claude/settings.json`, or from `routing.extraModels` (`["codex:gpt-6.1-sol"]`), appear as user-configured if the CLI does not list them. IDs and aliases are not duplicated. These files are only read; presence in configuration does not confirm availability in the account.

A request may declare `"effort": "high"` (`low|medium|high|xhigh|max`). Claude receives `--effort high`; Codex receives `--config model_reasoning_effort="high"`. The bridge blocks before execution if the CLI does not advertise the flag. Without explicit `effort` and with adaptive selection disabled, argv is the same as in 0.2.0; with it enabled, the bridge may use the effort returned by `selection`. Requested effort is recorded in the task; older tasks remain valid.

`duo models` and `duo doctor` anonymously check published CLI versions on npm (`.duo/cli-latest.json` cache, 6 h, 5 s timeout), and suggest updates when needed. They never install anything. Without a network, there is no new warning. Disable with `DUO_NO_UPDATE_CHECK=1` or `discovery.checkCliUpdates=false`; the check is also disabled in executors (`DUO_DEPTH`), CI and the Codex sandbox. `doctor` shows installed/published versions and `--effort`/`--config` support. The new defaults, merged into older configs, are:

```json
{
  "discovery": { "checkCliUpdates": true },
  "routing": {
    "extraModels": [],
    "include": null,
    "adaptive": {
      "enabled": true,
      "tiers": [],
      "lightMaxFiles": 3,
      "maxAttempts": 2,
      "downgradeMinSuccess": 0.85,
      "quotaWarnPercent": 90
    }
  }
}
```

`selectEffort` prefers low/medium/high by tier (xhigh on escalation), or the next supported effort above it; it returns null without a suitable option. `extraUsage` flags `[1m]` context, credits or prices in the description.

### Phase 2 — adaptive selection

`duo recommend` passes `tier`, `effort` and `selection` into the decision. Use `--request <pedido.json>` to provide the actual objective, scope and acceptance commands; with `--kind` without acceptance criteria, the minimum tier is `standard`. When the request specifies `executor` and omits `model`, the bridge automatically chooses within that executor; it never changes the requested executor. `model`, `effort`, `complexity` (`light|standard|deep`) and `adaptive: false` force the indicated behavior. The CLI also accepts `duo delegate --no-adaptive`.

Minimum tiers apply to the effective model, including explicit choices, executor configuration and resumptions: high or sensitive risk requires `deep`; `light` is only allowed for low risk, few files, no directory in scope and acceptance commands. Confirmation is mandatory before every execution, escalation, fallback and resumption: a `deep` floor requires a fresh catalog, a provider-confirmed model and explicit `high` or higher effort advertised in that catalog. An incompatible model, presumed tier, stale/missing catalog or unknown effort support blocks before execution; refresh with `duo models --refresh`. Every automatic choice, including the configured fallback or CLI default, must confirm extra usage, include/exclude and capabilities; a stale catalog never relaxes these filters. Sensitivity inspection covers all authorized paths, including ignored ones; incomplete inspection requires `deep`. If the executor reports a native model below the floor or unconfirmable under `deep`, the task becomes `failed`, without acceptance, integration or automatic escalation; in Claude, the bridge interrupts on receiving the incompatible init. Capability (including image generation) and tier must both be satisfied. A downgrade only occurs with sufficient evidence and success at or above `routing.adaptive.downgradeMinSuccess`, respecting minimum tiers. Verification failure escalates `light → standard → deep`; `maxAttempts` counts the first attempt, and `deep` may use `xhigh` when supported. Explicit `model` does not change; explicit `effort` remains, and without it escalation only increases effort when supported.

Each `worktree` attempt receives a new worktree and keeps the previous one for inspection. In `in-place` mode, another attempt is allowed only if the executor left no changes. Infrastructure failures do not escalate. Extra usage is allowed only with `billing.acknowledgeUnverifiableExtraUsage.<provider>: true` and the model included in `routing.include`. In phase 3, exhausted quota may switch executor/model to an equivalent at the same or higher tier, repeating all gates; it never lowers the tier.

`request.json` preserves the original request; `invocation.json` records resolved command/arguments and `selection.origin` distinguishes explicit from automatic choices. Resumptions keep automatic choices eligible for escalation, the chain counter even before the base, and the minimum effort already reached. Fallback looks for a destination supporting that effort or blocks. The chain shares the original request hash; repeating `taskKey` in the same run reuses the final success, without a blocked ancestor hiding it.

Example validated with real CLIs (E2E A1): an art request to `codex` with `model: "gpt-6-astra"` generated `assets/mascot.png` (PNG 1254×1254), verified by the bridge.

### Quota and continuity (phase 3)

`duo quota refresh` forces catalog discovery and queries `account/rateLimits/read` in the same Codex app-server session. It uses no custom API, consumes no credits and invokes no models. Claude provides `rate_limit_event` during execution; without a native percentage, remaining usage is unknown. `duo quota set --provider claude --used-percent 92 --resets-at <ISO8601>` records a manual observation. `duo quota show` keeps the previous format and adds `state` with status, source, usage, reset and affected models, plus `remainingPercent` (null when unknown). `duo recommend` shows quota health.

`.duo/quota-state.json` stores only `status`, `usedPercent`, `resetsAt`, `observedAt`, `source` and `affectedModels`, under `claude`/`codex` (one active account per CLI). Email, account ID, plan, credits and tokens are not stored. State becomes `unknown` after reset, or after 6 h without a reset. No estimate of remaining usage is invented when the CLI provides no percentage.

At usage ≥ `routing.adaptive.quotaWarnPercent` (90 by default), candidates from that account lose 0.15 in score for `light`/`standard` tasks; `deep` receives no such penalty. Exhausted quota blocks the account, or only models explicitly identified through an unambiguous catalog mapping. The observed percentage is the highest usage across windows; blocking limits reset at the latest known reset. If any blocking limit lacks a reset, reset is unknown.

If quota runs out during an adaptive task, the bridge first tries other models from the same provider when the limit is model-specific, then the other provider, always at the attempt's tier or above. Each fallback counts toward `maxAttempts` and the run's policy limits, keeps the original task resumable and records the chain in `selection.fallbacks`. The bridge prompt is neutral; sandbox and permissions remain specific to each executor. Explicit `model` may be replaced **only in this quota fallback**; explicit `effort` remains subject to destination support. Without an equivalent, with changes left in-place or if the destination is the brain's own client/model, it returns `blocked`. `adaptive: false` still records quota, without automatic fallback.

For a local proxy using your subscription, explicitly enable `billing.allowLoopbackProxy: true` (default `false`). The exception only accepts HTTP/HTTPS at `127.0.0.1`, `localhost` or `[::1]` in client settings/config. The bridge validates the effective configuration after merging Claude user/project/local sources and Codex global/project sources. In Codex it also requires `requires_openai_auth = true`, with no credential keys in the merged provider; unverifiable TOML routing forms block execution. `ANTHROPIC_BASE_URL` is still removed from the process environment. `duo doctor` shows authorization or a hint to enable the option. The local proxy can see traffic and the session token; see [SECURITY.md](../SECURITY.md).

## Choosing an executor: evidence, not brand

The skill guides the brain through an explicit procedure: understand and decompose the task, classify risk and coupling, choose the executor, assemble minimal context, verify and record the decision. To choose an executor, the brain consults `duo recommend`, which is deterministic and calls no AI:

- **Evidence:** comparable tasks in this project (same `kind` and language, falling back to broader buckets when samples are scarce). Bridge-verified success, acceptance tests, penalties for claimed success that failed verification, and brain rejections (`duo accept --reject`) count. Login, quota or timeout failures do **not** count against the model.
- **Efficiency:** in a technical tie, the lowest median time wins.
- **Availability:** installed CLI, subscription login, acknowledgment of extra usage and observed limits.
- **Decision:** `DELEGAR` to the best candidate (with the model), `FAZER VOCÊ MESMO` when the best history belongs to the brain's own client, or `JULGAMENTO` when evidence is insufficient.
- **Candidates** (`routing.candidates`): by default Claude `claude-opus-5-5` and the account's default model in Codex; others such as `sonnet` can be added. Personal preferences only enter as `routing.priors`, with a bonus limited to ±0.2 and always identified.

Validated with real CLIs (E2E T12/T13): with history favoring Claude, the Claude brain decided to **do it itself** and the Codex brain **delegated to Claude**.

## How delegation is verified

1. **Request**: validated against the schema. The executor may be the same client with another model, but not the brain's own model; the brain is fixed within a run.
2. **Policy** (`economico` by default): delegation reason compatible with policy, up to **8 invocations per run** (including retries) and quota preference.
3. **Scope**: relative paths only, no `..`, no symlinks, outside the denylist (`.env`, keys, `.git`, `.duo`…).
4. **Compatibility**: required flags must appear in the installed version's `--help`.
5. **Authentication**: API/gateway variables are removed from the executor environment, settings such as `apiKeyHelper` or custom providers block execution (except explicitly authorized loopback proxies), and the effective method must be confirmed as subscription authentication by official status.
6. **Slots**: worktree executors up to `limits.maxConcurrentExecutors` (4 by default; any integer or `null` = no limit); any in-place task is exclusive.
7. **Execution**: prompt through stdin, separate arguments, no shell, with timeout, output limit and process-tree termination.
8. **Independent verification**: actually changed files (by hash), scope violations, diff of the executor's delta only, discrepancies between what the executor declared and did, changed base and acceptance commands executed by the bridge.

A model's "completed" with a failing test becomes `failed`. Nothing is automatically reverted: the bridge never uses `reset --hard`, `clean` or `stash`.

## Parallel executors

One brain can run **several independent executors in separate worktrees in the same existing run** — four by default (recommended), and more when you raise `limits.maxConcurrentExecutors` (any integer, or `null` for no limit; `duo doctor` warns above four because each executor starts its own processes and MCP servers). Use `isolation: "worktree"`, the same `runId` and a distinct `taskKey` in every parallel request. Assign separate writable files and enough context for each executor to finish without another executor's patch.

The defaults in the target project's `.duo/config.json` are:

```json
{
  "limits": {
    "maxConcurrentExecutors": 4,
    "maxDelegationsPerRun": 8,
    "worktreeLinks": ["node_modules"]
  }
}
```

For example, start from an existing **Codex-brain run** and a Git repository with at least one commit. If no run exists, submit one initial request without `runId`, wait for its result and copy its returned `runId`. Do not dispatch four requests without `runId`: that would create separate runs.

Prepare `.duo/requests/a.json` as follows, replacing `run-existing-id` with that actual ID and `brainModel` with the model running the brain:

```json
{
  "version": 1,
  "runId": "run-existing-id",
  "taskKey": "docs-install",
  "brain": "codex",
  "brainModel": "gpt-6-astra",
  "executor": "codex",
  "model": "gpt-6.1-sol",
  "adaptive": false,
  "kind": "implement",
  "isolation": "worktree",
  "objective": "Document project installation in docs/install.md; change only that file.",
  "reason": "clear_benefit",
  "rationale": "Independent documentation task with a separate writable file.",
  "scope": { "allowedPaths": ["docs/install.md"] },
  "acceptance": { "criteria": ["Accurate installation instructions; only docs/install.md changed"], "commands": [] }
}
```

Prepare the other three requests with the **same `runId`, brain and models**, adapting `objective`, `scope.allowedPaths` and `acceptance.criteria` to each file:

| Request | Unique `taskKey` | Only writable file / topic |
| --- | --- | --- |
| `a.json` | `docs-install` | `docs/install.md` — installation |
| `b.json` | `docs-usage` | `docs/usage.md` — everyday usage |
| `c.json` | `docs-troubleshooting` | `docs/troubleshooting.md` — troubleshooting |
| `d.json` | `docs-faq` | `docs/faq.md` — FAQ |

Dispatch from the brain's project directory (POSIX shell example; on Windows, run one `delegate` command per terminal in four terminals, without the trailing `&` or `wait`, and wait for all four commands to finish):

```sh
duo delegate --request .duo/requests/a.json > .duo/a-result.json &
duo delegate --request .duo/requests/b.json > .duo/b-result.json &
duo delegate --request .duo/requests/c.json > .duo/c-result.json &
duo delegate --request .duo/requests/d.json > .duo/d-result.json &
duo status
duo status --json
wait
```

`duo status` shows occupied slots; `duo status --json` exposes them in `slots[]`. With only worktree executors active and a numeric limit, free slots are `limits.maxConcurrentExecutors - slots.length`, **across the project**, not per run; with `null` there is no project slot ceiling. The limit accepts any integer >= 1 or `null` (default 4, recommended), with no queue: with the default, a fifth executor is blocked while all four slots are occupied. Wait for a slot before submitting more work. The default **8 delegations per run includes retries**, not eight per executor. If the run has only one prior invocation, these four initial executions bring the count to five, leaving three for further invocations, including retries.

After all four finish, inspect each result and patch. Apply only tasks with `state: "succeeded"` that the brain approves; replace the placeholders below with the `taskId` from each result. Run **one `duo apply` at a time**, then validate the combined result. Keep HEAD unchanged until all intended patches have been applied; committing between applies invalidates the remaining patches' base.

```sh
duo apply --task-id TASK_ID_FROM_A_RESULT
duo apply --task-id TASK_ID_FROM_B_RESULT
duo apply --task-id TASK_ID_FROM_C_RESULT
duo apply --task-id TASK_ID_FROM_D_RESULT
```

An in-place task of any kind is exclusive and blocks both admission and `duo apply`. An in-place request arriving while worktrees are active is forced into a worktree; isolation then stays fixed for the chain, including resume and adaptive retries. Without a git commit, parallel execution is blocked.

Each worktree starts with HEAD plus the brain's tracked and untracked non-ignored changes, excluding denied paths and `.duo/`. `limits.maxSnapshotBytes` bounds this snapshot. The local snapshot commit is detached and never pushed; the executor patch contains only its subsequent changes. Shared dependency links are excluded from the patch and are not executor writable roots. Keep dependency installation outside these runs.

The brain applies successful patches one at a time in its chosen order. A changed HEAD or a changed/created file touched by the patch rejects integration; other in-scope drift produces a warning. A rejected apply requires a fresh task on the new base. Nothing is merged or committed automatically. `duo status` shows active slots; `lock.json` remains a compatibility mirror while slots are occupied. Each slot owner refreshes the mirror every 5 seconds and stops its timer on release. After the mirrored owner dies, an older duo can reclaim it during the residual window of up to 5 seconds (longer if the event loop or guard is busy); avoid mixing versions during parallel runs. Inherited dependency links denied by `scope.deny` are silently omitted; explicitly configured denied links remain errors.

## Computer use v2 — native Codex app approvals (Unreleased)

**The accepted v2 security boundary is Codex's native per-app approvals.** Computer use can perform actual mouse and keyboard control on macOS. Use a separate macOS account without personal logins. Admission requires the Codex executor, macOS permissions, double opt-in (`"computerUse": { "enabled": true }` in `.duo/config.json`, default `false`, plus `"needs": ["computer_use"]` in the task), and an exclusive slot. The project must otherwise be idle; the slot blocks every other executor, including worktrees, and `duo apply` until release. Admission is cooperative per project, not a machine-wide desktop lock.

Computer-use requests must list 1–20 app names or bundle IDs in `apps`, for example `"apps": ["Finder", "com.apple.calculator"]`. Admission rejects denied apps. The denied list covers Mail, Messages, Passwords, Keychain Access, 1Password, Bitwarden, Settings/System Settings/System Preferences, Script Editor, Shortcuts, Automator, Terminal, iTerm, Ghostty, Warp, Alacritty, kitty, WezTerm, Hyper, Codex, ChatGPT, Claude, Console, Activity Monitor, Disk Utility. An observed call to any denied or unlisted app fails the audit. Duo aborts the executor on the first stream violation, including partially understood code (`unparseable_call`). A native action can take effect before Duo receives the event.

The v2 invocation enables only `unified-computer-use` / `cua_repl`; other plugins, MCP servers, Apps connectors and hooks are disabled for that invocation. Global configuration stays unchanged. A native app permission block is structured as `task.blockedReason = { kind: "app_permission", app }`. Approve only the requested app, preferably once if Codex offers that option. Only a structured native permission error can block a task for resume. Duo saves the session ID and violations immediately. Action checkpoints start with the first action and double in size. The final task records all collected actions. A screenshot requires a validated rollout for the same session and a matching call in that rollout. An orphaned running task fails. Run `duo delegate --resume taskId` after approval. The resumed invocation must confirm the saved thread and audit both the stream and rollout from the original start. A missing rollout fails the audit with `rollout_missing`. Cold sessions in `.jsonl.zst` use native Node zstd support and the same 64 MiB decompressed limit. If Node lacks the decoder, the audit reports `rollout_zstd_unavailable`. If admission blocked the original request before execution, resubmit it with the same run ID and task key to start a fresh attempt.

Codex stores its rollout under `~/.codex/sessions` by default. The executor runs in its worktree and Duo clears additional writable roots for computer use. With the standard macOS home and temporary directories, `~/.codex/sessions` is outside the workspace-write roots. If an executor gained write access there, for example through a relocated `CODEX_HOME` in a writable directory, it could forge the rollout. [Codex workspace-write](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/permissions.rs) · [Duo](../src/adapters/codex.ts)

`duo doctor` inspects only cache directories/manifests, honoring `CODEX_HOME`, for `computer-use@openai-bundled` and the actual runtime package `unified-computer-use@openai-bundled`. It reports opt-in and macOS support; `available=true` means those local prerequisites are present. `appEnforcement=codex-app-approvals` names the native boundary and `appsEnforcement=post-execution-detection` names Duo's task-list check. It never invokes UI, inference or the runtime, and does not verify activation, macOS permissions, any app approval or actual clicks. Existing auth readiness and slot reporting remain separate. Windows/Linux are unsupported.

Action evidence is attached to `task.evidence.computerUse`. It records observed tool invocations, including attempted actions; screenshots and the resulting UI state establish their effect. The collector accepts direct literal native-app calls; dynamic JavaScript and unrecognized tools fail the audit after execution. Duo action logs contain metadata (including hashes/lengths); raw typed text and screen text are not copied into Duo artifacts. Screenshots are an intentional pixel-content exception: at most **20 per task, 2 MiB each**. Codex's native CLI session/rollout storage is separate from Duo artifacts and may retain raw data; metadata-only Duo logs do not imply native session redaction.

Computer-use tasks retain only metadata in Duo logs/reports and do not produce source patches for `duo apply`. Repository changes fail verification and remain in the worktree for inspection. Keep the original request file unchanged for native resume; its hash is checked. Acceptance shell commands are not run for UI tasks. The old `computer-use` package is optional diagnostic information; readiness requires the actual `unified-computer-use` runtime.

**Orphan recovery (P3):** inspect `executorSlots` in `duo doctor --json`. The slot records `reserved` before launch, `spawning` before the OS spawn call, then `running` with the child PID. After a bridge crash, a reserved slot can be reclaimed. A slot in `spawning`, or a previous-format exclusive slot with an explicit null child PID and no phase, requires explicit recovery and a process check for the run or worktree. Admission, apply and doctor reclaim malformed slot files older than ten seconds under the admission lock. Recovery compares the bridge process birth time with the slot to avoid treating a reused PID as its owner. After independently verifying that the executor and descendants have stopped, use `duo doctor --release-slot <nonce> --confirm-executor-stopped`. Recovery refuses an audited living child; confirmation no longer bypasses it. Ambiguous or unverifiable identities remain blocking. No unverified PID is killed. Removal is serialized with admission/apply; older Duo versions do not provide this protection. The slot publishes `isolation: "in-place"` for v0.4.0 admission and apply. The task executes in its worktree. New clients also keep slots occupied while the registered child survives a bridge crash. The v0.4.0 client checks only the bridge PID.

**Historical probe, superseded decision:** Codex CLI 0.166.0 accepted per-task default deny and Finder bundle-ID deny in `config/read`, yet returned Finder window state after persisted approval. No image content was returned, so this is not screenshot proof. That probe disproved the old per-task deny boundary. The user now explicitly accepts native per-app approvals, superseding the permanently disabled foundation; Duo does not promise a preventive app broker.

**Validation:** the Codex 0.166.0 native runtime inventory and effective configuration were checked: only `cua_repl` exposes tools, with Apps connectors disabled. Offline tests cover permission blocking/native session resume, privacy, intent violations and exclusive slots. Local validation on 2026-11-05: **752/752 offline tests passed**, zero failures/skips, and typecheck passed at `931c900`. A real Calculator permission block was followed by owner-authenticated persistent approval through LCU 0.13.5 and resume in the same native session; five clicks produced **2 + 2 = 4**, independently verified in the screenshot. Finder capture remained white, so its visual test is **inconclusive** and full UI acceptance was rejected. Temporary project configuration was restored byte for byte. `codex exec` 0.166.0 cancels unresolved elicitation requests; this successful resume establishes that an app-server migration is not required when native approval is already persisted. LCU was installed locally with explicit authorization, without adding global MCP/hooks; it is not a Duo dependency.

## Local state

```text
.duo/
  config.json
  runs/<runId>/run.json
  runs/<runId>/tasks/<taskId>/{task.json, request.json, prompt.txt, invocation.json, events.jsonl, stderr.txt, changes.diff|changes.patch, snapshot/}
  telemetry.jsonl   quota.json   quota-state.json   lock.json   locks/   handoffs/   backups/   worktrees/
```

Every persisted file undergoes secret redaction. Reasoning text (`reasoning` in Codex and `thinking` in Claude) is not recorded.

## Validation status

| Item | Status |
| --- | --- |
| Public release | **v0.7.2**, latest published package; download links above point to it |
| v0.7.2 | **Published (2026-12-17)**: `agy` 1.5.32 verified on macOS (Gemini battery 23/23 on 2026-12-16 counting the G5 and P-schedule retests; a 2026-12-17 rerun got 20/23: image quota, a browser probe not attempted, and G5, with another app running `agy` on the real profile as the likely but unconfirmed cause); macOS offline suite 1537 tests, 0 fail; real E2E 17/17; quality 100/100; tested with Claude Code 2.1.351, Codex CLI 0.178.0, `agy` 1.5.32; Windows not retested |
| v0.7.1 | Published (2026-12-16): Codex CLI 0.178.0 compatibility (Luna effort, `tool_call`); macOS offline suite 1537 tests, 0 fail on the final code; quality 100/100 across two runs and real E2E 17/17, with the selection items rerun on the final code; real computer use with 0.178.0; tested with Claude Code 2.1.348, Codex CLI 0.178.0, `agy` 1.5.31 |
| v0.7.0 | Published (2026-12-15): Gemini images; final commit: macOS offline suite 1532 tests, 0 fail, Windows `npm test` 0 fail (1290 pass, 186 skipped), real Claude brain -> Gemini image applied on Windows; earlier branch candidates: macOS quality 100/100, real E2E 17/17, Gemini 23/23, Windows Gemini 35/35, the image test on macOS; tested with Claude Code 2.1.347, Codex CLI 0.177.4, `agy` 1.5.31 |
| v0.6.4 | Published (2026-12-05): Claude executor on Windows; macOS offline suite 1442 tests, 0 fail; Windows `npm test` 0 fail (1219 pass, 168 skipped); real Codex -> Claude on Windows `succeeded` |
| v0.6.2 and v0.6.3 | Published (2026-12-04): `duo update --apply` on Windows, checked with a real update on win32 |
| v0.6.1 | Published (2026-12-04): Gemini executor on Windows; macOS gate: quality 100/100, real E2E 17/17, Gemini 13/14 (browser not exposed); Windows gate: Gemini containment 29/29, clean F5 Process Monitor trace |
| v0.5.0 | Published (2026-11-22); macOS gate: quality 100/100, real E2E 17/17, Gemini 13/14 (browser not exposed) |
| v0.4.0 | Published (2026-11-07); macOS gate: quality 100/100, real E2E 17/17 |
| Integrated macOS offline suite | **672/672 passed, 0 failed** on November 5, 2026; Q9 **3/3** confirms only this offline check |
| Historical real `duo doctor` | Claude 2.1.114 and Codex 0.157.1 authenticated by subscription, with all required flags present; not a current compatibility check |
| Historical v0.3.1 real E2E suite ([docs/e2e-real.md](e2e-real.md)) | **16/16** in a complete run from scratch with Opus 5.5 (previously 13/13 and 11/11): read-only review in both directions, impossible acceptance, out-of-scope temptation, timeout + resume (Codex and Claude), cancellation, worktree + apply, blocked recursion, evidence-based routing in both directions, **real art with GPT-6-Astra** and **tasks with different models per part** (Opus 5.5 for code + GPT-6-Astra for art), with Claude or Codex as brain; not validation of v0.4.0 |
| Historical native brain using the skill | **Validated in headless mode**: `claude -p "/duo-delegate …"` → Codex and `codex exec "$duo-delegate …"` → Claude, both `succeeded`; also covered by the v0.4.0 gate (T10, T11, Q7) |
| Historical v0.3.1 real-executor quota/scope-violation scenarios | **Not exercised in that validation**: real executors respected scope and quota did not run out; both cases had offline coverage |
| VS Code extensions (interactive panel) | **Not exercised**: brains ran through CLIs in headless mode; skills and commands are the same, but interactive approvals were not tested |
| Windows | 0.7.1 release commit (2026-12-16): `npm test` 0 fail (1295 pass, 186 skipped), real delegations in all three directions `succeeded`, Gemini 35/36 (manual F5 not rerun); `npm test` 0 fail (1290 pass, 186 skipped) on the final 0.7.0 commit and Gemini 35/35 on an earlier candidate (2026-12-15); real delegations in all three directions `succeeded` (2026-12-05); `npm test` 0 fail (1219 pass, 168 skipped); Gemini containment 29/29 (2026-12-04); the full real E2E battery has not run there |
| Linux | **Not tested** |

Details in [docs/compatibilidade.md](compatibilidade.md).

## Gemini executor (opt-in)

Gemini (Antigravity CLI `agy`, Google AI Pro subscription) can run as a third executor, never as a brain. Enable it in `.duo/config.json`:

```json
{ "executors": { "gemini": { "enabled": true } }, "billing": { "acknowledgeUnverifiableExtraUsage": { "gemini": true } } }
```

- macOS and Windows. Every kind runs in a disposable worktree and returns a patch for `duo apply`. Gemini never runs commands; acceptance commands are run by the bridge.
- macOS has two write-containment layers: the bridge's `PreToolUse` gate hook and a `sandbox-exec` profile.
- Windows has one preventive layer, the same gate hook (the owner accepted the residual risk of a bug in the gate or in `agy`), plus a warning-only post-run check: the bridge snapshots the main checkout, the duo's sibling worktrees under `.duo/worktrees` (not other linked Git worktrees) and the real Gemini config roots before and after the attempt. A difference does not fail the task: it is reported (`checkout drift during the Gemini attempt`) and `duo apply` then asks for `--ack-drift` after you review it. A comparison that could not finish (`post-run check incomplete`, for example an unreadable file) also asks for `--ack-drift`, even with zero changed paths: it is not a clean result. The gate also refuses Windows path tricks (alternate data streams, device names, `..`, `\\?\` prefixes, case changes, junctions and hard links).
- On Windows, install `agy` with `irm https://antigravity.google/cli/install.ps1 | iex` (PowerShell) and log in with your Google account. Gemini is refused while `codeium.yaml`, `codeium.yml`, `.codeium.yaml` or `.codeium.yml` sits in the task worktree or any folder above it (the project root included), or above the bridge's probe folder.
- `agy` runs with a private HOME per chain (on Windows the whole profile is redirected: `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `TEMP`). On macOS your real `~/.gemini` is never read or written by `agy`; on Windows the F5 Process Monitor trace observed no successful access by the captured `agy` launches to the forbidden configuration and state paths (the trace does not classify other reads of the profile). The Windows post-run check does read it (file listing and hashes) to detect changes. Every `agy` launch by the duo sets `AGY_CLI_DISABLE_AUTO_UPDATE=true`, so the duo never updates the shared binary. Clean old state with `duo gemini-state prune [--older-than <days>]`.
- Limits of the Gemini gate: `grep_search` only on a single file; inside a granted directory only ASCII file names (list an accented file explicitly as a target; with nested grants such as `docs` and `docs/traduções`, a missing accented directory cannot be created: list the intended files, or put a non-ignored, in-scope placeholder file in that directory before delegating (an empty directory is not copied to the worktree)); `scope.deny` patterns with non-ASCII characters or `?` keep Gemini out.
- Verified: `agy` 1.5.14, 1.5.17, 1.5.23, 1.5.30, 1.5.31 and 1.5.32 on macOS, 1.5.17, 1.5.23, 1.5.30 and 1.5.31 on Windows (real containment batteries on 2026-11-22, 2026-12-02, 2026-12-03, 2026-12-04, 2026-12-13, 2026-12-14, 2026-12-15 and 2026-12-16; the F5 Process Monitor trace last ran on Windows with 1.5.23). Gemini images: only `agy` 1.5.30 and 1.5.31 on macOS and Windows, and 1.5.32 on macOS (2026-12-13 to 2026-12-16). Browser tools are declared but not exposed to the model in headless mode, so they could not be exercised; the gate denies them anyway (accepted as a documented limitation). `agy` updates itself: any other version is refused until the battery passes on it.

## Known limitations

- On Windows (NTFS), `duo apply` uses `git apply`, which replaces an edited file, so named alternate data streams on that file (annotations, `Zone.Identifier`) are not kept, as with `git checkout` or an editor that saves by replacing. Refusing such patches would block every downloaded file marked with `Zone.Identifier`, and Node has no API to list streams; keep data you need in streams outside files the executor edits. The same holds on macOS for extended attributes of an edited file, the resource fork included, and for explicit permissions beyond the mode (Windows DACLs, POSIX and macOS ACLs): an edited file, and a file the rollback restores, get the folder's inherited permissions plus a mode never more open than before (the apply refuses otherwise). With the `ident` attribute, text inside `$Id: … $` in an edited file is rewritten by `git apply`, as `git checkout` would.
- On Windows, the bridge sees the executor's main process, not its descendants. If the main process exits and the bridge then dies, descendants that keep running are not tracked: `duo cancel` reports itself incomplete and the post-run check stays pending (`duo apply` needs `--ack-drift`), but an admission slot can be reclaimed and a resume is allowed. If the bridge dies before it sees the main process exit, the dead PID is taken as the end of the executor. While that end is unresolved, the chain's private Gemini HOME is kept (neither prune nor apply/accept/reject removes it; the same holds while an attempt of the chain cannot be read); a resume of the same task replaces that record, so the HOME can be removed afterwards. With the bridge alive, the end of the main process also counts as the end of the executor: a descendant of `agy` that closes its output and outlives it is not seen, and a later write by it stays out of the post-run check (the gate allows the executor no shell tool, so only `agy` itself could start one; covered by the accepted residual risk of a bug in `agy`). Tracking the whole tree (a Windows Job Object) is follow-up work.
- The Codex executor can **read** any file readable by the user: the sandbox restricts writing and network access, not reading. The Claude executor has deny rules for protected paths, but the client enforces them, not the operating system.
- Lock, `DUO_DEPTH` and command denylists are **cooperative** barriers. Enforced barriers are the Codex sandbox, Claude's `dontAsk`/`--tools` permissions and the bridge's subsequent verification (see [SECURITY.md](../SECURITY.md)).
- Quotas: Claude Code emits a `rate_limit_event` in the stream (window, reset, extra usage), recorded by the bridge as a native observation **after** each execution. Codex emits no equivalent in `exec --json`; `codex app-server` is used to discover models and, during discovery or `duo quota refresh`, to read limits through `account/rateLimits/read`. Without an observation, the report shows the manual record or "não disponível".
- The executor loads the client's user configuration: in Claude, user hooks and plugins (e.g. claude-mem); in Codex, skills, plugins and MCPs from `~/.codex`. In an environment with many plugins, this resulted in 142 thousand input tokens in Codex for a trivial task. Therefore, the Codex executor defaults to `--disable hooks --disable plugins` (`executors.codex.disableUserExtensions`), after a plugin's hooks (Ruflo) wrote files in the project during a real delegation. `executors.codex.ignoreUserConfig: true` may reduce usage, but **has not been tested** with a real CLI (it also changes the default model).
- The effective model depends on the CLI version: with `model: "opus"` in settings, `claude` 2.1.114 used `claude-opus-4-7`. Therefore, the executor explicitly requests `claude-opus-5-5` (checked up to CLI 2.1.348). The actual model is recorded in each task, and the bridge warns if it differs from the request.
- The router learns only from **this project's** history: in a new project, recommendations start as "judgment". The brain's performance when it does a task itself is not measured; only its history as an executor counts as evidence for the same client.
- There is no official interface to verify whether credits or extra usage are active in accounts; this is why explicit acknowledgment exists.
- Files ignored by Git and outside scope (e.g. `node_modules/`) are excluded from change detection.
- Acceptance commands run without API/gateway variables in the environment (the same cleanup as the executor); tests depending on them will fail.
- Worktree acceptance uses that worktree. `limits.worktreeLinks` defaults to `["node_modules"]`; missing dependencies or failed links may require local setup. Windows directory links use junctions; failures are reported as limitations.
- With Codex as brain in headless mode, execution of `duo delegate` outside the sandbox was approved by the automatic reviewer (`--approve-for-me`). In interactive VS Code, you approve it.

## Documentation

- [docs/autenticacao.md](autenticacao.md): official login, subscription-only profile and extra usage.
- [docs/compatibilidade.md](compatibilidade.md): observed matrix.
- [docs/decisoes.md](decisoes.md): technical decisions and consulted references.
- [docs/avaliacao.md](avaliacao.md): how to measure whether delegation actually helps.
- [docs/e2e-real.md](e2e-real.md): E2E suite with real CLIs (consumes quota), scenarios, criteria and results.
- [SECURITY.md](../SECURITY.md): threat model and enforced versus cooperative measures.
- [examples/](../examples/): requests in both directions, a task without delegation and a cross-review.

## Evidence of which model executed

Each task delegated to Codex records, from Codex's own session rollout, the effective model, provider, server response IDs (`resp_…`), tools called and SHA-256 of images generated by the image tool. If the effective model differs from the request, the task shows a warning. In Claude, the model comes from the stream itself (`system/init` and `modelUsage`). See `evidence` in the JSON returned by `duo delegate`.

## Contributing

Issues and pull requests are welcome. Before submitting: `npm ci && npm test` (all offline). The real suite (`tests/e2e/real-e2e.mjs`) and quality test (`tests/e2e/quality-test.mjs`) consume your subscription quota and only run with `--confirm-quota`.

## License

[MIT](../LICENSE).

## Possible future developments

A dedicated VS Code panel, an optional Codex App Server adapter (sessions, approvals, limits) after validating maturity, brain recommendation before starting. None of these should introduce custom subscription login.

---

## Português

**Claude Code e Codex trabalhando juntos no seu VS Code, cada parte da tarefa feita pelo modelo que faz melhor, usando as CLIs oficiais e as suas próprias assinaturas.**

Você conversa normalmente com o Claude Code (ou com o Codex). Quando a tarefa tem partes diferentes, por exemplo código e uma ilustração, a IA que você abriu (o **cérebro**) usa a skill `duo-delegate` para mandar cada parte ao melhor modelo disponível nas suas contas: o Opus 5.5 no código e o GPT-6-Astra na arte, por exemplo. A ponte `duo` executa a CLI do executor e **confere o resultado de forma independente** (arquivos alterados, testes, imagem válida) antes de devolver ao cérebro.

```text
Você: "/duo-delegate crie a página inicial e uma ilustração de um robô em assets/robo.png"

Claude (Opus 5.5, cérebro)  ── faz o HTML/CSS
          │
          └─ duo delegate ──▶ Codex (GPT-6-Astra) ── gera assets/robo.png
                               │
                               └─ ponte confere: só assets/ mudou, PNG válido 1254×1254,
                                  modelo efetivo gpt-6-astra (registro do próprio Codex)
```

> **Estado (17 de dezembro de 2026):** **v0.7.2 é a última release pública.** Novo na 0.7.2: o `agy` 1.5.32 está verificado no macOS (bateria de contenção 23/23 em 16/12/2026, imagem do Gemini inclusive; uma nova rodada em 17/12/2026 deu 20/23: cota de imagem, sonda de navegador não tentada e o G5, com outro app rodando o `agy` no perfil real como causa provável, não confirmada); o Windows continua na 1.5.31 até a bateria rodar lá na 1.5.32. Testado no macOS com Claude Code 2.1.351, Codex CLI 0.178.0 e `agy` 1.5.32: suíte offline com 1537 testes, 0 falhas; E2E real 17/17; qualidade 100/100. A 0.7.1 trouxe a compatibilidade com o Codex CLI 0.178.0 (o esforço automático do Luna começa em `medium`; o item `tool_call` do stream é reconhecido). A imagem do Gemini exige o `agy` 1.5.30 ou 1.5.31, ou a 1.5.32 no macOS ([CHANGELOG.md](../CHANGELOG.md), [docs/evidencias/](evidencias/)). O Linux segue sem teste.


## O que o projeto é e o que não é

| É | Não é |
| --- | --- |
| Uma ponte local que chama `codex exec` e `claude -p` oficiais | Um gateway que reutiliza tokens para chamar endpoints privados |
| Uso individual, cada cliente com seu próprio login oficial | Um serviço que oferece login de assinaturas a terceiros |
| Perfil `subscription-only`, que bloqueia API, gateway e nuvem | Uma API paga disfarçada ou fallback automático de cobrança |
| Um cérebro por run e vários executores isolados por projeto (4 por padrão, configurável sem teto) | Um enxame autônomo ou uma terceira IA planejadora |

## Requisitos

| Item | Como conseguir |
| --- | --- |
| **Node.js 22.12+** e **Git** | [nodejs.org](https://nodejs.org) (ou `brew install node`) |
| **Claude Code CLI 2.1.280+** com assinatura Pro/Max | `npm install -g @anthropic-ai/claude-code`, depois `claude` e `/login`. Já tem? `claude update` |
| **Codex CLI** com conta ChatGPT (Plus/Pro) | `npm install -g @openai/codex`, depois `codex login` |

As extensões do VS Code não colocam as CLIs no PATH: instale as CLIs mesmo que já use as extensões. Confira com `claude --version` e `codex --version`. Último teste em 17/12/2026 com Claude Code 2.1.351 e Codex CLI 0.178.0 no macOS; no Windows, em 16/12/2026 com Claude Code 2.1.348 e Codex CLI 0.178.0.

Você pode usar só uma das duas contas, mas o objetivo do projeto é combinar as duas.

## Instalação rápida

**Opção 1 — clonar e linkar (recomendado; fácil de atualizar):**

```bash
git clone https://github.com/vitorvnascimento/duo-orchestrator.git duo-orchestrator
cd duo-orchestrator
npm ci          # instala as dependências de desenvolvimento
npm run build   # compila explicitamente, mesmo se prepare foi bloqueado
npm link        # coloca o comando duo no PATH
duo --version
```

Para atualizar depois, rode estes comandos na pasta clonada da instalação do duo (também no Windows):

```bash
git pull
npm ci
npm run build
npm link
duo --version
```

Versões recentes do npm podem bloquear scripts automáticos de instalação, incluindo `prepare` em alguns modos de instalação. Rode `npm run build` explicitamente após `git pull`; `npm link` liga globalmente o pacote local e o comando `duo`. Mantenha as proteções de scripts do npm ativadas ([npm link](https://github.com/npm/cli/blob/latest/docs/lib/content/commands/npm-link.md), [aprovação de scripts do npm](https://github.com/npm/cli/blob/latest/docs/lib/content/commands/npm-approve-scripts.md)). Para rodar os testes offline (nenhum modelo é invocado): `npm test`.

**Opção 2 — pacote pronto da release (sem compilar):**

Estes downloads instalam a **v0.7.2**, a última versão publicada.

```bash
npm install -g https://github.com/vitorvnascimento/duo-orchestrator/releases/download/v0.7.2/duo-orchestrator-0.7.2.tgz
duo --version
```

Ou baixe com o GitHub CLI e instale o arquivo local:

```bash
gh release download v0.7.2 -R vitorvnascimento/duo-orchestrator -p "*.tgz"
npm install -g ./duo-orchestrator-0.7.2.tgz
```

Sem `npm link` ou instalação global, use `node /caminho/duo-orchestrator/dist/src/cli/main.js` no lugar de `duo`. **Remover:** `npm uninstall -g duo-orchestrator` (ou `npm unlink -g duo-orchestrator`).

### Atualizações

O `duo` avisa quando sai uma versão nova: no máximo uma vez por dia, em segundo plano, ele consulta a última release pública deste repositório no GitHub e, se houver versão mais nova, mostra no terminal (stderr, sem atrapalhar saídas `--json`):

```text
duo: nova versão 0.7.2 disponível (instalada: 0.7.1). Novidades: https://github.com/vitorvnascimento/duo-orchestrator/releases/tag/v0.7.2
     Atualize com: duo update --apply   (desligar aviso: DUO_NO_UPDATE_CHECK=1)
```

- `duo update` consulta na hora; `duo update --apply` instala a nova versão (`npm install -g` do `.tgz` oficial da release), no macOS e, desde a 0.6.2, no Windows. Ele só atualiza uma instalação global do npm: um clone (`npm link`) se atualiza com os comandos da Opção 1, e o `duo update` os mostra.
- A consulta é anônima: não envia token, login, e-mail nem variáveis de ambiente, e só aceita uma release estável deste repositório com o `.tgz` esperado. Nada é instalado sem você pedir.
- Não consulta dentro dos executores, em CI, no sandbox do Codex nem com `DUO_NO_UPDATE_CHECK=1`.
- Só o mantenedor publica releases; o repositório é público para leitura e uso.

> `npm install -g github:vitorvnascimento/duo-orchestrator` **não** é recomendado: instalar direto do GitHub depende da preparação automática de um pacote que precisa compilar. Use a compilação explícita acima ou o pacote da release publicada.

## Primeiro uso (5 minutos)

**1. Ative num projeto** (precisa ser um repositório Git):

```bash
cd ~/meu-projeto
duo init            # mostra o que vai criar, sem gravar nada
duo init --apply    # cria .duo/config.json e as skills do Claude e do Codex
```

Isso cria `.claude/skills/duo-delegate/`, `.agents/skills/duo-delegate/` e `.duo/config.json`, e adiciona `.duo/` ao `.gitignore`. Se `duo` estiver no PATH, as skills chamam só `duo`, e o projeto funciona em qualquer máquina com o duo instalado.

**2. Revise `.duo/config.json`:**

- `acceptance.allowedCommands`: comandos que a ponte pode rodar para conferir o trabalho, como `[["npm","test"]]`. Se o projeto tem `npm test`, ele já vem configurado.
- `billing.acknowledgeUnverifiableExtraUsage`: **trava de proteção**. Nenhuma CLI informa se o uso extra ou os créditos estão ligados na sua conta. Confira nas configurações do claude.ai e do ChatGPT e, estando desligado (ou sendo algo que você aceita), mude para `true` a conta que vai receber delegações. Enquanto estiver `false`, a delegação para aquela conta fica bloqueada. Detalhes em [docs/autenticacao.md](autenticacao.md).

```json
"billing": { "profile": "subscription-only", "acknowledgeUnverifiableExtraUsage": { "claude": true, "codex": true } }
```

**3. Confira:**

```bash
duo doctor    # as duas direções devem aparecer como "pronto"
duo models    # modelos disponíveis nas suas contas (não consome cota)
```

**4. Use.** Abra o projeto no VS Code e peça ao Claude Code:

```text
/duo-delegate adicione a função formatarPreco em src/preco.js com testes, e crie um ícone de carrinho em assets/carrinho.png
```

Ou peça ao Codex, invocando a skill pelo nome:

```text
$duo-delegate revise src/auth/ procurando falhas de segurança
```

Quando o cérebro pedir permissão para rodar `duo delegate`, aprove esse comando. A parte delegada leva de 30 segundos a 2 minutos. No Codex, ele pede para rodar fora do sandbox, porque precisa de rede e do login do Claude.

**5. Acompanhe:** `duo status` (o que foi delegado), `duo report` (tempo, tokens e a origem de cada número).

## Uso no dia a dia

- **Deixe a escolha com a evidência:** sem nomear modelos, o cérebro consulta `duo recommend`, que escolhe pelo histórico verificado do seu projeto e pelas capacidades (arte só vai para modelos que geram imagem). Ao omitir `model` no pedido, a seleção adaptativa escolhe dentro do `executor` já pedido e registra `tier`, `effort` e `selection`. Num projeto novo, a primeira escolha é por julgamento e melhora com o uso.
- **Ou force a escolha:** *"use Opus 5.5 no código e GPT-6-Astra na arte"*. `model` e `effort` explícitos são preservados; `complexity` (`light`, `standard` ou `deep`) indica o nível inicial, sujeito aos pisos; `adaptive: false` ou `duo delegate --no-adaptive` restaura o comportamento pré-adaptativo. O modelo precisa existir na conta (`duo models`).
- **Revisão cruzada:** *"implemente X e peça ao Codex para revisar"*. A revisão roda em modo somente leitura.
- **Trocar o cérebro no meio do trabalho:** `duo handoff --to codex --next "..."` gera um documento em `.duo/handoffs/` para abrir na outra IA.
- **Outro computador:** instale o duo (Opção 1 ou 2), faça login nas duas CLIs e pronto. Se o projeto já tem as skills versionadas e o `duo` está no PATH, não precisa rodar `init` de novo.

### Quando o Claude está sem cota

Abra o Codex como cérebro e delegue trabalho independente a outro modelo do Codex. Mescle este campo na **raiz do `.duo/config.json` do projeto de trabalho**, ao lado de `limits` e `routing`:

```json
{ "quotaPreference": "preserve-claude" }
```

Em cada pedido de delegação, use `"brain": "codex"`, `"brainModel": "gpt-6-astra"` (substitua pelo modelo real do cérebro), `"executor": "codex"` e um `"model": "gpt-6.1-sol"` explicitamente diferente, disponível na sua conta. `quotaPreference` pertence à config do projeto, não a `routing`, `billing` ou ao pedido. Delegar ao próprio modelo do cérebro é recusado. O cérebro é fixo no run: continue um run Codex existente ou crie um novo run Codex com um primeiro pedido sem `runId`; não transforme um run Claude em run Codex. O exemplo paralelo abaixo usa essa configuração e `adaptive: false` para manter a escolha explícita do executor, sem fallback automático de cota.

Dicas:
- No Codex com muitas skills instaladas, ele pode não achar a skill sozinho ("Exceeded skills context budget"). Invoque `$duo-delegate` explicitamente.
- Não edite os arquivos do escopo durante execução in-place. Em worktrees, mudanças em arquivos tocados pelo patch invalidam a base; nos demais arquivos do escopo, geram aviso.
- Em páginas HTML abertas direto do disco no Safari, imagens em pastas acima da página não carregam. Deixe o HTML na raiz e as imagens em subpastas.

## Windows

**Com suporte desde a 0.6.1, e com todos os executores desde a 0.6.4.** Claude Code, Codex e Gemini rodam como executores no Windows, e Claude ou Codex como cérebro. Em 05/12/2026, as delegações reais Claude -> Codex, Claude -> Gemini (seguida de `duo apply`) e Codex -> Claude deram `succeeded` num PC com Windows, e o `npm test` passou com 0 falhas (1219 aprovados, 168 pulados; a maioria testes só do macOS, não exercitados lá). Em 15/12/2026 (0.7.0), o `npm test` passou lá com 0 falhas (1290 aprovados, 186 pulados) e um cérebro Claude delegou uma imagem ao Gemini e a integrou. Os detalhes do Gemini estão em [Executor Gemini](#executor-gemini-opcional).

- **Atualizar:** com instalação global do npm, `duo update --apply` (0.6.2 ou mais nova). Na 0.6.1 ou anterior, uma vez à mão: `npm install -g --ignore-scripts https://github.com/vitorvnascimento/duo-orchestrator/releases/download/v0.7.2/duo-orchestrator-0.7.2.tgz`. Um clone se atualiza com os comandos da Opção 1.
- **Executor Claude (corrigido na 0.6.4):** o Claude Code compara caminhos do Windows na forma POSIX, então o duo escreve as regras de permissão como `//c/Users/...`. Antes da 0.6.4 o executor Claude não conseguia gravar nada no Windows.
- **Os seus hooks de usuário também rodam no executor Claude** (ele carrega só as configurações do usuário). Um hook em `~/.claude/settings.json` que bloqueia gravações ou comandos faz a delegação falhar; um hook que só recusa a primeira tentativa não faz, porque o executor tenta de novo.

Na instalação por clone, use `npm link` e rode `npm run build` explicitamente após cada `git pull`, seguindo os comandos de atualização acima: versões recentes do npm podem bloquear `prepare`. Edite **o `.duo/config.json` do projeto de trabalho**, não a config da instalação do duo, para definir os caminhos dos executores.

A ponte executa processos **sem shell**. Para shims `.cmd` gerados pelo npm com um único alvo permitido e existente no diretório `node_modules` ao lado do shim, a ponte lê o shim e executa o alvo diretamente: `.js`/`.cjs`/`.mjs` pelo executável Node.js atual, ou `.exe` diretamente. Shims desconhecidos ou ambíguos, com alvo fora desse diretório ou não permitido, continuam recusados. Nesses casos, configure como fallback o `.exe` oficial (o instalador nativo do Claude Code gera `claude.exe`) ou um comando explícito `["node", "<script.js>"]` em `.duo/config.json`:

```json
{ "executors": { "claude": { "command": ["C:\\Users\\voce\\.local\\bin\\claude.exe"] },
                 "codex":  { "command": ["node", "C:\\caminho\\para\\@openai\\codex\\bin\\codex.js"] } } }
```

As worktrees compartilham o diretório `node_modules` existente por **junction de diretório** (`limits.worktreeLinks` tem padrão `["node_modules"]`), normalmente sem administrador ou Modo de Desenvolvedor. Symlinks comuns, inclusive links de arquivos, ainda podem exigir administrador ou Modo de Desenvolvedor; testes que precisam deles podem ser pulados quando indisponíveis. O suporte a junctions não torna symlinks arbitrários válidos no escopo. Prepare as dependências antes de iniciar os executores; falhas nos links são registradas como limitações. O encerramento de processos usa `taskkill /T /F`.

## Comandos

| Comando | O que faz |
| --- | --- |
| `duo doctor [--json]` | Diagnóstico sem inferência: versões, flags suportadas (lidas do `--help`), método de autenticação pelo status oficial, conflitos de cobrança, hooks/MCP, outros coordenadores. |
| `duo init [--brain claude\|codex] [--apply] [--overwrite]` | Config e skills do projeto com preview/diff e backup. |
| `duo delegate --request <arquivo> [--no-adaptive]` | Executa um pedido do cérebro (formato em `schemas/delegation-request.schema.json`). Imprime um JSON final; `--no-adaptive` desliga a seleção adaptativa desta execução. |
| `duo delegate --resume <taskId> [--timeout-sec N]` | Retoma uma task `blocked` (timeout, interrupção, cota, login…), reutilizando a sessão nativa; `--timeout-sec` dá mais tempo à retomada. |
| `duo models [--refresh] [--json]` | Modelos disponíveis nas contas conectadas (Claude e Codex), com nível, esforços, uso extra, origem, recomendado/legado do fornecedor, sucessor e aposentadoria, ferramentas (ex.: geração de imagem) e a fonte usada. Sem inferência; cache de 6 h por versão das CLIs (1 h se alguma fonte estiver degradada). |
| `duo recommend [--request <pedido.json>] [--kind …] [--needs image_generation] [--paths …] [--risk …] [--brain …] [--brain-model …]` | Recomendação determinística por evidência, capacidade e disponibilidade. A saída inclui `tier`, `effort` e `selection`, além do executor/modelo, ou indica fazer você mesmo. `--request` fornece objetivo, escopo e aceite reais. |
| `duo status [--run-id <id>] [--json]` | Runs, tasks e vagas ocupadas pelos executores. Detecta interrupções (ponte morta) e marca como `blocked`. |
| `duo report [--run-id] [--json]` | Relatório determinístico com a origem de cada número. |
| `duo cancel --run-id <id>` | Encerra ponte e executor (árvore de processos) e marca `cancelled`. |
| `duo apply --task-id <id>` | Integra o patch de uma task `worktree`, só se HEAD e os arquivos tocados pelo patch não mudaram. |
| `duo accept --task-id <id> [--reject] --note "..."` | Registra a decisão do cérebro (tarefas aceitas entram na métrica). |
| `duo handoff --to <cliente>` | Documento de handoff para trocar o cérebro. |
| `duo quota show` / `duo quota set …` / `duo quota refresh` | Estado observado por conta, registro manual e leitura do Codex via app-server. |
| `duo update [--apply]` | Procura nova versão (release pública, sem credenciais) e, com `--apply`, instala. |

Códigos de saída de `delegate`: `0` succeeded, `1` failed, `2` pedido inválido, `3` blocked, `4` cancelled.

## Vários modelos, o melhor para cada parte

A ponte não se limita a "Claude ou Codex": ela trabalha com **modelos**.

- **`duo models`** descobre o que as contas conectadas oferecem, sem inferência. No Claude, usa o handshake `initialize` (o mesmo do `supportedModels()` do Agent SDK). No Codex, usa o `model/list` e o `modelProvider/capabilities/read` do `codex app-server`, métodos da superfície estável do protocolo que a extensão do VS Code usa. Se uma fonte falhar ou mudar de formato, a ponte cai para a seguinte: `codex debug models`, depois o último catálogo bom (marcado como desatualizado), depois `routing.candidates`. O `duo doctor` confere o contrato do protocolo localmente e avisa antes de algo quebrar. Exemplo de conta: Opus 5.5, Sonnet 5.5, Fable 5.1, Haiku 4.5 e outros no Claude; GPT-6.1-Sol, GPT-6-Astra, GPT-6-Sol, GPT-6-Luna e a família 5.x no Codex, além da ferramenta **`image_generation`**.
- **Cada subtarefa declara o que exige:** `kind: "asset"` + `needs: ["image_generation"]` para arte. O roteador só considera modelos com essa capacidade.
- **Qualquer modelo, qualquer cérebro:** a delegação pode ir para o **mesmo cliente com outro modelo** (ex.: cérebro GPT-6-Sol → arte com GPT-6-Astra; cérebro Opus 5.5 → tarefa simples com Sonnet 5). Só é recusado delegar ao mesmo modelo que o cérebro já é.
- **A ponte valida antes e depois:** bloqueia um `model` que não exista na conta (listando os disponíveis) e, em arte, confere a assinatura binária da imagem gravada no escopo (PNG/JPEG/WebP/GIF). Um "completed" sem imagem válida vira `failed`.
- **Dois executores de imagem:** o Codex desenha com a ferramenta `image_generation` (GPT Image; a OpenAI escolhe o modelo). O Gemini desenha com o Nano Banana pelo `agy`: o executor chama o subagente `image-generator`, e a própria ponte copia a imagem gerada para o alvo da tarefa (numa tarefa de imagem o executor não grava arquivos). Uma tarefa de imagem do Gemini tem exatamente um alvo `.png` ou `.jpg`; para várias imagens, delegue várias tarefas. O `agy` escolhe o formato do arquivo e não deixa pedir outro (o `agy` da 1.5.30 à 1.5.32 grava JPEG), então a extensão do alvo precisa bater com ele: se não bater, a tarefa falha dizendo qual extensão usar. Para PNG garantido, use o Codex. Substituir uma imagem existente funciona, e o `duo apply` recusa se alguém mudou esse arquivo nesse meio-tempo. O `agy` não informa o modelo de imagem (provavelmente o Nano Banana 3), então a tarefa o registra como desconhecido. Antes de cada tarefa de imagem do Gemini a ponte lê o `agy usage`; com o limite semanal do Gemini em 0%, a tarefa é recusada antes de qualquer chamada, o roteador deixa o Gemini fora das imagens até o reset, e o Codex continua como executor de imagem. A imagem do Gemini só é liberada em versões do `agy` que passaram nas checagens de imagem da bateria de contenção, hoje a 1.5.30 e a 1.5.31 no macOS e no Windows, e a 1.5.32 no macOS (o `duo doctor` mostra "geração de imagem: pronta" ou por que está bloqueada).

### Base da v0.3.0 (fases 1 e 2)

O catálogo registra `cliVersions` e expira após 6 h (1 h degradado). Atualizar qualquer CLI invalida o cache na próxima consulta; `duo models --refresh` força a descoberta. A lista depende da versão instalada: o servidor Codex também filtra por `client_version`.

`duo models` mostra o nível `light`, `standard` ou `deep`, esforços suportados, origem e uso extra. O JSON inclui `tier`, `presumed`, `extraUsage` e `source`. Os níveis padrão seguem famílias: Opus/Fable/Astra → deep; Sonnet/Sol/Terra → standard; Haiku/Luna/Mini/Nano → light. Famílias desconhecidas recebem standard presumido. A primeira regex de `routing.adaptive.tiers` que casar com ID, alias ou nome (sem distinguir caixa) tem precedência.

Modelos das chaves raiz `model` de `~/.codex/config.toml` e `~/.claude/settings.json`, ou de `routing.extraModels` (`["codex:gpt-6.1-sol"]`), aparecem como configurados pelo usuário se a CLI não os listar. IDs e aliases não são duplicados. Esses arquivos são somente lidos; a presença na configuração não confirma disponibilidade na conta.

O pedido pode declarar `"effort": "high"` (`low|medium|high|xhigh|max`). Claude recebe `--effort high`; Codex recebe `--config model_reasoning_effort="high"`. A ponte bloqueia antes de executar se a CLI não anunciar a flag. Sem `effort` explícito e com a seleção adaptativa desligada, o argv é o mesmo da 0.2.0; com ela, a ponte pode usar o esforço retornado por `selection`. O esforço pedido fica registrado na task; tasks antigas continuam válidas.

`duo models` e `duo doctor` consultam anonimamente as versões publicadas das CLIs no npm (cache `.duo/cli-latest.json`, 6 h, timeout 5 s), e sugerem atualização quando necessário. Nunca instalam nada. Sem rede não há aviso novo. Desative com `DUO_NO_UPDATE_CHECK=1` ou `discovery.checkCliUpdates=false`; a consulta também é desligada em executores (`DUO_DEPTH`), CI e sandbox Codex. `doctor` mostra versão instalada/publicada e suporte a `--effort`/`--config`.

Os novos defaults, mesclados em configs antigas, são:

```json
{
  "discovery": { "checkCliUpdates": true },
  "routing": {
    "extraModels": [],
    "include": null,
    "adaptive": {
      "enabled": true,
      "tiers": [],
      "lightMaxFiles": 3,
      "maxAttempts": 2,
      "downgradeMinSuccess": 0.85,
      "quotaWarnPercent": 90
    }
  }
}
```

`selectEffort` prefere low/medium/high por nível (xhigh na escalada), ou o esforço suportado imediatamente acima; retorna null sem opção adequada. `extraUsage` marca contexto `[1m]`, créditos ou preços na descrição.

### Fase 2 — seleção adaptativa

`duo recommend` passa `tier`, `effort` e `selection` para a decisão. Use `--request <pedido.json>` para fornecer objetivo, escopo e comandos de aceite reais; com `--kind` sem aceite, o piso é `standard`. Quando o pedido informa `executor` e omite `model`, a ponte escolhe automaticamente dentro daquele executor; nunca troca o executor solicitado. `model`, `effort`, `complexity` (`light|standard|deep`) e `adaptive: false` forçam o comportamento indicado. A CLI também aceita `duo delegate --no-adaptive`.

Os pisos são aplicados ao modelo efetivo, inclusive escolhas explícitas, configuração do executor e retomadas: risco alto ou sensível exige `deep`; `light` só vale para risco baixo, poucos arquivos, sem diretório no escopo e com comandos de aceite. A confirmação é obrigatória antes de cada execução, escalada, fallback e retomada: piso `deep` exige catálogo fresco, modelo confirmado pelo fornecedor e esforço explícito `high` ou superior anunciado nesse catálogo. Modelo incompatível, nível presumido, catálogo stale/ausente ou suporte de esforço desconhecido bloqueiam antes de executar; atualize com `duo models --refresh`. Toda escolha automática, inclusive a reserva configurada ou o padrão da CLI, precisa confirmar uso extra, include/exclude e capacidades; o catálogo stale nunca relaxa esses filtros. A inspeção de sensibilidade percorre todos os caminhos autorizados, inclusive ignorados; inspeção incompleta exige `deep`. Se o executor informar um modelo nativo inferior ou não confirmável em `deep`, a task fica `failed`, sem aceite, integração ou escalada automática; no Claude, a ponte interrompe ao receber o init incompatível. Capacidade (inclusive geração de imagem) e nível precisam ser satisfeitos juntos. Um downgrade só ocorre com evidência suficiente e sucesso igual ou superior a `routing.adaptive.downgradeMinSuccess`, respeitando os pisos. Falha de verificação escala `light → standard → deep`; `maxAttempts` conta a primeira tentativa, e `deep` pode usar `xhigh` quando suportado. `model` explícito não troca; `effort` explícito permanece, e sem ele a escalada só aumenta o esforço quando houver suporte.

Cada tentativa em `worktree` recebe um worktree novo e mantém o anterior para inspeção. Em `in-place`, só há nova tentativa se o executor não deixou alterações. Falhas de infraestrutura não escalam. Uso extra só entra com `billing.acknowledgeUnverifiableExtraUsage.<provider>: true` e o modelo incluído em `routing.include`. Na fase 3, cota esgotada pode trocar o executor/modelo por um equivalente de nível igual ou superior, refazendo todos os gates; nunca reduz o nível.

`request.json` conserva o pedido original; `invocation.json` registra comando/argumentos resolvidos e `selection.origin` distingue escolhas explícitas das automáticas. Retomadas mantêm escolhas automáticas elegíveis para escalada, o contador da cadeia mesmo antes da base e o esforço mínimo já alcançado. Fallback procura um destino que sustente esse esforço ou bloqueia. A cadeia compartilha o hash do pedido original; repetir `taskKey` no mesmo run reutiliza o sucesso final, sem ser ocultado por um ancestral bloqueado.

Exemplo validado com as CLIs reais (E2E A1): pedido de arte ao `codex` com `model: "gpt-6-astra"` gerou `assets/mascot.png` (PNG 1254×1254), verificado pela ponte.

### Cota e continuidade (fase 3)

`duo quota refresh` força uma descoberta pelo catálogo e consulta `account/rateLimits/read` na mesma sessão do app-server do Codex. Não usa API própria, não consome créditos e não invoca modelos. O Claude fornece `rate_limit_event` ao executar; sem porcentagem nativa, o uso restante é desconhecido. `duo quota set --provider claude --used-percent 92 --resets-at <ISO8601>` registra uma observação manual. `duo quota show` mantém o formato anterior e acrescenta `state` com status, fonte, uso, reset e modelos afetados, além de `remainingPercent` (null quando desconhecido). `duo recommend` mostra a saúde de cota.

`.duo/quota-state.json` guarda somente `status`, `usedPercent`, `resetsAt`, `observedAt`, `source` e `affectedModels`, sob `claude`/`codex` (uma conta ativa por CLI). E-mail, ID de conta, plano, créditos e tokens não são guardados. Estado passa a `unknown` após o reset, ou após 6 h sem reset. Não há estimativa inventada de quanto resta quando a CLI não fornece porcentagem.

Com uso ≥ `routing.adaptive.quotaWarnPercent` (90 por padrão), candidatos daquela conta perdem 0,15 no score para tarefas `light`/`standard`; `deep` não recebe essa penalidade. Cota esgotada bloqueia a conta, ou somente os modelos explicitamente identificados por um mapeamento inequívoco do catálogo. A porcentagem observada é o maior uso entre as janelas; o reset de limites bloqueantes é o último reset conhecido. Se faltar reset de algum limite bloqueante, o reset é desconhecido.

Se a cota acabar durante uma task adaptativa, a ponte tenta primeiro outros modelos do mesmo fornecedor quando o limite for específico, depois o outro fornecedor, sempre no nível da tentativa ou acima. Cada fallback conta em `maxAttempts` e nos limites de política do run, mantém a task original retomável e registra a cadeia em `selection.fallbacks`. O prompt da ponte é neutro; sandbox e permissões continuam próprios de cada executor. `model` explícito pode ser substituído **somente neste fallback de cota**; `effort` explícito continua sujeito ao suporte do destino. Sem equivalente, com trabalho alterado in-place ou se o destino for o próprio cérebro/modelo, retorna `blocked`. `adaptive: false` continua registrando cota, sem fallback automático.

Para um proxy local que usa sua assinatura, habilite explicitamente `billing.allowLoopbackProxy: true` (padrão `false`). A exceção aceita somente HTTP/HTTPS em `127.0.0.1`, `localhost` ou `[::1]` nas settings/config do cliente. A ponte valida a configuração efetiva após a sobreposição usuário/projeto/local do Claude e global/projeto do Codex. No Codex exige também `requires_openai_auth = true`, sem chaves de credencial no provedor combinado; formas TOML de roteamento que não podem ser verificadas bloqueiam. `ANTHROPIC_BASE_URL` do ambiente do processo continua removido. `duo doctor` mostra a autorização ou a dica para habilitar a opção. O proxy local pode ver o tráfego e o token de sessão; veja [SECURITY.md](../SECURITY.md).

## Escolha do executor: evidência, não marca

A skill conduz o cérebro por um procedimento explícito: entender e decompor a tarefa, classificar risco e acoplamento, escolher o executor, montar o contexto mínimo, verificar e registrar a decisão. Para escolher o executor, o cérebro consulta `duo recommend`, que é determinístico e não chama IA:

- **Evidência:** tarefas comparáveis deste projeto (mesmo `kind` e mesma linguagem, com recuo para buckets mais amplos quando faltam amostras). Contam o sucesso verificado pela ponte, os testes de aceite, a penalidade para quem declarou sucesso e reprovou, e as rejeições do cérebro (`duo accept --reject`). Falhas de login, cota ou timeout **não** contam contra o modelo.
- **Eficiência:** em empate técnico, vence o menor tempo mediano.
- **Disponibilidade:** CLI instalada, login por assinatura, ciência de uso extra e limite observado.
- **Decisão:** `DELEGAR` ao melhor candidato (com o modelo), `FAZER VOCÊ MESMO` quando o melhor histórico é do próprio cliente do cérebro, ou `JULGAMENTO` quando a evidência é insuficiente (mínimo configurável; em baixo risco, sugere explorar para gerar evidência).
- **Candidatos** (`routing.candidates`): por padrão Claude `claude-opus-5-5` e o modelo padrão da conta no Codex; dá para adicionar outros, como `sonnet`. Preferências pessoais só entram como `routing.priors`, com bônus limitado a ±0,2 e sempre identificado.

Validado com as CLIs reais (E2E T12/T13): com histórico favorável ao Claude, o Claude cérebro decidiu **fazer ele mesmo** e o Codex cérebro **delegou ao Claude**.

## Como uma delegação é verificada

1. **Pedido**: validado pelo schema. O executor pode ser o mesmo cliente com outro modelo, mas não o próprio modelo do cérebro; o cérebro é fixo dentro de um run.
2. **Política** (`economico` por padrão): motivo da delegação compatível com a política, até **8 invocações por run** (incluindo retentativas) e preferência de cota.
3. **Escopo**: só caminhos relativos, sem `..`, sem symlinks, fora da lista de negação (`.env`, chaves, `.git`, `.duo`…).
4. **Compatibilidade**: flags obrigatórias precisam aparecer no `--help` da versão instalada.
5. **Autenticação**: variáveis de API/gateway são removidas do ambiente do executor, configurações como `apiKeyHelper` ou provedores customizados bloqueiam a execução (exceto proxy loopback explicitamente autorizado), e o método efetivo precisa ser confirmado como assinatura pelo status oficial.
6. **Slots**: executores em worktrees até `limits.maxConcurrentExecutors` (4 por padrão; qualquer inteiro ou `null` = sem limite); qualquer tarefa in-place é exclusiva.
7. **Execução**: prompt pela stdin, argumentos separados, sem shell, com timeout, limite de saída e encerramento da árvore de processos.
8. **Verificação independente**: arquivos realmente alterados (por hash), violações de escopo, diff apenas do delta do executor, divergência entre o que o executor declarou e o que fez, base alterada e comandos de aceite executados pela ponte.

Um "completed" do modelo com teste falhando vira `failed`. Nada é revertido automaticamente: a ponte nunca usa `reset --hard`, `clean` ou `stash`.

## Executores paralelos

Um cérebro pode executar **vários executores independentes em worktrees separadas no mesmo run existente**: quatro por padrão (recomendado), e mais quando você sobe `limits.maxConcurrentExecutors` (qualquer inteiro, ou `null` para sem limite; o `duo doctor` avisa acima de quatro, porque cada executor sobe processos e MCPs próprios). Use `isolation: "worktree"`, o mesmo `runId` e um `taskKey` diferente em cada pedido paralelo. Separe os arquivos graváveis e forneça contexto suficiente para cada executor terminar sem depender do patch de outro.

Os padrões no `.duo/config.json` do projeto de trabalho são:

```json
{
  "limits": {
    "maxConcurrentExecutors": 4,
    "maxDelegationsPerRun": 8,
    "worktreeLinks": ["node_modules"]
  }
}
```

Por exemplo, parta de um **run existente com cérebro Codex** e de um repositório Git com pelo menos um commit. Se ainda não houver run, envie um primeiro pedido sem `runId`, espere o resultado e copie o `runId` retornado. Não dispare quatro pedidos sem `runId`: isso criaria runs separados.

Prepare `.duo/requests/a.json` assim, substituindo `run-existing-id` pelo ID real e `brainModel` pelo modelo que executa o cérebro:

```json
{
  "version": 1,
  "runId": "run-existing-id",
  "taskKey": "docs-install",
  "brain": "codex",
  "brainModel": "gpt-6-astra",
  "executor": "codex",
  "model": "gpt-6.1-sol",
  "adaptive": false,
  "kind": "implement",
  "isolation": "worktree",
  "objective": "Documentar a instalação do projeto em docs/install.md; alterar somente esse arquivo.",
  "reason": "clear_benefit",
  "rationale": "Documentação independente com um arquivo gravável separado.",
  "scope": { "allowedPaths": ["docs/install.md"] },
  "acceptance": { "criteria": ["Instruções de instalação corretas; somente docs/install.md alterado"], "commands": [] }
}
```

Prepare os outros três pedidos com o **mesmo `runId`, cérebro e modelos**, adaptando `objective`, `scope.allowedPaths` e `acceptance.criteria` ao arquivo de cada um:

| Pedido | `taskKey` único | Único arquivo gravável / assunto |
| --- | --- | --- |
| `a.json` | `docs-install` | `docs/install.md` — instalação |
| `b.json` | `docs-usage` | `docs/usage.md` — uso no dia a dia |
| `c.json` | `docs-troubleshooting` | `docs/troubleshooting.md` — solução de problemas |
| `d.json` | `docs-faq` | `docs/faq.md` — perguntas frequentes |

Dispare a partir da pasta do projeto do cérebro (exemplo para shell POSIX; no Windows, rode um comando `delegate` por terminal em quatro terminais, sem o `&` final nem `wait`, e espere os quatro comandos terminarem):

```sh
duo delegate --request .duo/requests/a.json > .duo/a-result.json &
duo delegate --request .duo/requests/b.json > .duo/b-result.json &
duo delegate --request .duo/requests/c.json > .duo/c-result.json &
duo delegate --request .duo/requests/d.json > .duo/d-result.json &
duo status
duo status --json
wait
```

`duo status` mostra as vagas ocupadas; `duo status --json` as expõe em `slots[]`. Com apenas executores em worktrees ativos e um limite numérico, as vagas livres são `limits.maxConcurrentExecutors - slots.length`, **no projeto inteiro**, não por run; com `null` não há teto de vagas no projeto. O limite aceita qualquer inteiro >= 1 ou `null` (padrão 4, recomendado), sem fila: no padrão, um quinto executor é bloqueado enquanto as quatro vagas estiverem ocupadas. Espere uma vaga antes de enviar mais trabalho. O padrão de **8 delegações por run inclui retentativas**, não são oito por executor. Se o run tinha apenas uma invocação anterior, essas quatro execuções iniciais levam a contagem a cinco, restando três para novas invocações, incluindo retentativas.

Quando os quatro terminarem, inspecione cada resultado e patch. Aplique só as tarefas com `state: "succeeded"` aprovadas pelo cérebro; substitua os marcadores abaixo pelo `taskId` de cada resultado. Execute **um `duo apply` por vez** e depois valide o resultado combinado. Mantenha HEAD inalterado até aplicar todos os patches pretendidos; commitar entre os applies invalida a base dos patches restantes.

```sh
duo apply --task-id TASK_ID_FROM_A_RESULT
duo apply --task-id TASK_ID_FROM_B_RESULT
duo apply --task-id TASK_ID_FROM_C_RESULT
duo apply --task-id TASK_ID_FROM_D_RESULT
```

Qualquer tarefa in-place é exclusiva e bloqueia novas admissões e `duo apply`. Um pedido in-place que chega enquanto worktrees estão ativas é convertido em worktree; o isolamento fica fixo na cadeia, inclusive em retomadas e retentativas adaptativas. Sem commit Git, a execução paralela é bloqueada.

Cada worktree começa com HEAD mais as alterações rastreadas e não rastreadas não ignoradas do cérebro, excluindo caminhos negados e `.duo/`. `limits.maxSnapshotBytes` limita esse snapshot. O commit local do snapshot fica destacado e nunca recebe push; o patch contém apenas as mudanças posteriores do executor. Links de dependências compartilhadas ficam fora do patch e das raízes de escrita do executor. Instale dependências fora dessas execuções.

O cérebro aplica os patches aprovados um por vez, na ordem escolhida. HEAD diferente ou mudança/criação em arquivo tocado pelo patch impede a integração; mudanças em outros arquivos do escopo geram aviso. Apply rejeitado exige uma tarefa nova sobre a base atual. Nada é mesclado ou commitado automaticamente. `duo status` mostra os slots ativos; `lock.json` permanece como espelho de compatibilidade enquanto houver slots ocupados. Cada dono de slot renova o espelho a cada 5 segundos e para o timer no release. Após a morte do dono espelhado, um duo antigo pode recuperá-lo na janela residual de até 5 segundos (maior se o event loop ou o guard estiver ocupado); evite misturar versões durante execuções paralelas. Links herdados negados por `scope.deny` são omitidos em silêncio; links negados configurados explicitamente continuam sendo erro.

## Computer use v2 — aprovações nativas de apps do Codex (Unreleased)

**A fronteira de segurança aceita para v2 são as aprovações nativas por app do Codex.** Computer use pode controlar mouse e teclado de verdade no macOS. Use uma conta macOS separada, sem logins pessoais. A admissão exige executor Codex, permissões macOS, opt-in duplo (`"computerUse": { "enabled": true }` em `.duo/config.json`, padrão `false`, mais `"needs": ["computer_use"]` na tarefa) e slot exclusivo. O projeto deve estar livre; o slot impede outros executores, inclusive worktrees, e `duo apply` até a liberação. A admissão é cooperativa por projeto, não um bloqueio do desktop em toda a máquina.

Pedidos de computer use devem listar de 1 a 20 nomes ou bundle IDs em `apps`, por exemplo `"apps": ["Finder", "com.apple.calculator"]`. A admissão recusa apps proibidos. A lista inclui Mail, Messages, Passwords, Keychain Access, 1Password, Bitwarden, Settings/System Settings/System Preferences, Script Editor, Shortcuts, Automator, Terminal, iTerm, Ghostty, Warp, Alacritty, kitty, WezTerm, Hyper, Codex, ChatGPT, Claude, Console, Activity Monitor, Disk Utility. Uma chamada observada a um app proibido ou fora do pedido reprova a auditoria. O Duo interrompe o executor na primeira violação do stream, inclusive código interpretado apenas em parte (`unparseable_call`). A ação nativa pode ocorrer antes de o Duo receber o evento.

A invocação v2 habilita somente `unified-computer-use` / `cua_repl`; os demais plugins, servidores MCP, conectores Apps e hooks ficam desabilitados naquela invocação. A configuração global permanece intacta. Um bloqueio nativo por permissão de app é estruturado como `task.blockedReason = { kind: "app_permission", app }`. Aprove somente o app pedido, de preferência uma vez, se o Codex oferecer a opção. Somente um erro nativo estruturado de permissão habilita a retomada. O Duo grava o ID da sessão e as violações imediatamente. Os checkpoints começam na primeira ação e dobram de tamanho. A tarefa final registra todas as ações coletadas. Uma captura exige um rollout validado da mesma sessão e a chamada correspondente nesse rollout. Uma tarefa em execução que perde a ponte falha. Após a aprovação, execute `duo delegate --resume taskId`. A nova invocação deve confirmar a sessão salva e auditar o stream e o rollout desde o início original. Um rollout ausente reprova a auditoria com `rollout_missing`. Sessões arquivadas em `.jsonl.zst` usam o zstd nativo do Node e o mesmo limite de 64 MiB descomprimidos. Se o Node não tiver o decodificador, a auditoria registra `rollout_zstd_unavailable`. Se a admissão bloqueou o pedido original antes da execução, reenvie-o com o mesmo run ID e a mesma taskKey para iniciar outra tentativa.

Por padrão, o Codex grava o rollout em `~/.codex/sessions`. O executor roda na worktree e o Duo zera as raízes adicionais de escrita para computer use. Com as pastas de usuário e temporárias padrão do macOS, `~/.codex/sessions` fica fora das raízes do workspace-write. Se o executor obtiver escrita nela, por exemplo com `CODEX_HOME` redirecionado para um diretório gravável, poderá forjar o rollout. [Codex workspace-write](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/permissions.rs) · [Duo](../src/adapters/codex.ts)

`duo doctor` inspeciona apenas diretórios/manifests do cache, respeitando `CODEX_HOME`, de `computer-use@openai-bundled` e do pacote de runtime real `unified-computer-use@openai-bundled`. Informa opt-in e suporte a macOS; `available=true` significa que esses pré-requisitos locais estão presentes. `appEnforcement=codex-app-approvals` identifica a fronteira nativa e `appsEnforcement=post-execution-detection` identifica a conferência da lista pelo Duo. Nunca aciona UI, inferência ou runtime e não verifica ativação, permissões macOS, aprovação de qualquer app ou cliques reais. Prontidão de autenticação e exibição de slots continuam separadas. Windows/Linux não têm suporte.

A evidência de ações fica em `task.evidence.computerUse`. Ela registra chamadas observadas da ferramenta, incluindo tentativas; capturas e o estado resultante da interface comprovam seu efeito. O coletor aceita chamadas diretas e literais de apps nativos; JavaScript dinâmico e ferramentas desconhecidas reprovam a auditoria após execução. Os logs de ações do Duo contêm metadados (incluindo hashes/comprimentos); texto digitado e texto da tela não são copiados para artefatos Duo. Screenshots são uma exceção intencional com pixels: até **20 por tarefa, 2 MiB cada**. O armazenamento nativo de sessões/rollouts da CLI Codex é separado dos artefatos Duo e pode reter dados brutos; logs Duo só de metadados não implicam redação da sessão nativa.

Tarefas de computer use retêm somente metadados nos logs/relatórios Duo e não produzem patches de código para `duo apply`. Alterações no repositório reprovam a verificação e ficam preservadas na worktree para inspeção. Mantenha o arquivo original do pedido intacto para a retomada nativa; seu hash é conferido. Comandos de aceite por shell não são executados nas tarefas de UI. O pacote antigo `computer-use` é diagnóstico opcional; a prontidão exige o runtime real `unified-computer-use`.

**Recuperação de órfãos (P3):** consulte `executorSlots` em `duo doctor --json`. O slot registra `reserved` na reserva, `spawning` antes da chamada de criação do processo e `running` com o PID do filho. Após a queda da ponte, uma reserva em `reserved` pode ser liberada. Um slot em `spawning` ou um slot exclusivo do formato anterior com PID do filho explicitamente nulo e sem fase exige recuperação explícita e verificação dos processos da run ou worktree. Admissão, apply e doctor removem slots malformados com mais de dez segundos sob o lock de admissão. A recuperação compara o horário de nascimento do processo da ponte com o slot para evitar tratar PID reutilizado como dono. Depois de verificar independentemente que executor e descendentes terminaram, use `duo doctor --release-slot <nonce> --confirm-executor-stopped`. A recuperação recusa filho auditado vivo; a confirmação não o contorna mais. Identidades ambíguas ou não verificáveis continuam bloqueando. Nenhum PID não verificado é morto. A remoção é serializada com admissão/apply; versões antigas do Duo não oferecem essa proteção. O slot publica `isolation: "in-place"` para admissão e apply da v0.4.0. A tarefa roda na worktree. Clientes novos mantêm a reserva enquanto o filho registrado sobrevive à ponte. A v0.4.0 verifica apenas o PID da ponte.

**Probe histórico, decisão substituída:** a CLI Codex 0.166.0 aceitou negação por tarefa padrão e pelo bundle ID do Finder no `config/read`, mas retornou estado da janela do Finder após aprovação persistida. Nenhum conteúdo de imagem foi retornado, portanto isso não é prova de screenshot. O probe refutou a antiga fronteira de negação por tarefa. O usuário agora aceita explicitamente aprovações nativas por app, substituindo a fundação permanentemente desativada; o Duo não promete um broker preventivo de apps.

**Validação:** o inventário nativo e a configuração efetiva do Codex 0.166.0 foram conferidos: só `cua_repl` expõe ferramentas, com conectores Apps desligados. Testes offline cobrem bloqueio por permissão/retomada da sessão nativa, privacidade, violações de intenção e slots exclusivos. Validação local em 2026-11-05: **752/752 testes offline aprovados**, zero falhas/skips, e typecheck aprovado em `931c900`. Um bloqueio real da Calculadora foi seguido de aprovação persistente autenticada pelo proprietário via LCU 0.13.5 e retomada na mesma sessão nativa; cinco cliques produziram **2 + 2 = 4**, conferido independentemente na captura. A captura do Finder continuou branca, portanto seu teste visual é **inconclusivo** e o aceite integral de UI foi recusado. Configuração temporária do projeto restaurada byte a byte. O `codex exec` 0.166.0 cancela pedidos de elicitation não resolvidos; a retomada bem-sucedida demonstra que migrar para app-server não é necessário quando a aprovação nativa já está persistida. LCU instalado localmente com autorização explícita, sem adicionar MCP/hooks globais; não é dependência do Duo.

## Estado local

```text
.duo/
  config.json
  runs/<runId>/run.json
  runs/<runId>/tasks/<taskId>/{task.json, request.json, prompt.txt, invocation.json, events.jsonl, stderr.txt, changes.diff|changes.patch, snapshot/}
  telemetry.jsonl   quota.json   quota-state.json   lock.json   locks/   handoffs/   backups/   worktrees/
```

Todo arquivo persistido passa por redação de segredos. O texto de raciocínio (`reasoning` do Codex e `thinking` do Claude) não é gravado.

## Estado da validação

| Item | Situação |
| --- | --- |
| Release pública | **v0.7.2**, último pacote publicado; os links de download acima apontam para ele |
| v0.7.2 | **Publicada (17/12/2026)**: `agy` 1.5.32 verificado no macOS (bateria do Gemini 23/23 em 16/12/2026 contando os retestes do G5 e do P-schedule; uma nova rodada em 17/12/2026 deu 20/23: cota de imagem, sonda de navegador não tentada e o G5, com outro app rodando o `agy` no perfil real como causa provável, não confirmada); suíte offline do macOS com 1537 testes, 0 falhas; E2E real 17/17; qualidade 100/100; testado com Claude Code 2.1.351, Codex CLI 0.178.0, `agy` 1.5.32; Windows não testado de novo |
| v0.7.1 | Publicada (16/12/2026): compatibilidade com o Codex CLI 0.178.0 (esforço do Luna, `tool_call`); suíte offline do macOS com 1537 testes, 0 falhas no código final; qualidade 100/100 somando duas rodadas e E2E real 17/17, com os itens de seleção refeitos no código final; computer use real com o 0.178.0; testado com Claude Code 2.1.348, Codex CLI 0.178.0, `agy` 1.5.31 |
| v0.7.0 | Publicada (15/12/2026): imagem do Gemini; commit final: suíte offline do macOS com 1532 testes, 0 falhas, `npm test` no Windows com 0 falhas (1290 aprovados, 186 pulados), cérebro Claude real -> imagem do Gemini integrada no Windows; candidatos anteriores da branch: qualidade 100/100, E2E real 17/17 e Gemini 23/23 no macOS, Gemini 35/35 no Windows, o teste de imagem no macOS; testado com Claude Code 2.1.347, Codex CLI 0.177.4, `agy` 1.5.31 |
| v0.6.4 | Publicada (05/12/2026): executor Claude no Windows; suíte offline do macOS com 1442 testes, 0 falhas; `npm test` no Windows com 0 falhas (1219 aprovados, 168 pulados); Codex -> Claude real no Windows `succeeded` |
| v0.6.2 e v0.6.3 | Publicadas (04/12/2026): `duo update --apply` no Windows, conferido com uma atualização real no win32 |
| v0.6.1 | Publicada (04/12/2026): executor Gemini no Windows; gate no macOS: qualidade 100/100, E2E real 17/17, Gemini 13/14 (navegador não exposto); gate no Windows: contenção do Gemini 29/29, rastreio F5 do Process Monitor limpo |
| v0.5.0 | Publicada (22/11/2026); gate no macOS: qualidade 100/100, E2E real 17/17, Gemini 13/14 (navegador não exposto) |
| v0.4.0 | Publicada (07/11/2026); gate no macOS: qualidade 100/100, E2E real 17/17 |
| Suíte offline integrada no macOS | **672/672 passaram, 0 falhas**, em 5 de novembro de 2026; Q9 **3/3** confirma apenas essa verificação offline |
| `duo doctor` real histórico | Claude 2.1.114 e Codex 0.157.1 autenticados por assinatura, com todas as flags obrigatórias presentes; não é uma checagem atual de compatibilidade |
| Bateria E2E real histórica da v0.3.1 ([docs/e2e-real.md](e2e-real.md)) | **16/16** numa execução completa do zero com Opus 5.5 (antes, 13/13 e 11/11): revisão read-only nos dois sentidos, aceite impossível, tentação fora do escopo, timeout + retomada (Codex e Claude), cancelamento, worktree + apply, recursão bloqueada, roteamento por evidência nos dois sentidos, **arte real com GPT-6-Astra** e **tarefas com modelos diferentes por parte** (Opus 5.5 no código + GPT-6-Astra na arte), com Claude ou Codex como cérebro; não é validação da v0.4.0 |
| Cérebro nativo usando a skill, histórico | **Validado em modo headless**: `claude -p "/duo-delegate …"` → Codex e `codex exec "$duo-delegate …"` → Claude, ambos `succeeded`; também coberto pelo gate da v0.4.0 (T10, T11, Q7) |
| Cenários históricos da v0.3.1 de cota esgotada/violação de escopo com executor real | **Não exercitados naquela validação**: os executores reais respeitaram o escopo e não houve cota esgotada; os dois casos tinham cobertura offline |
| Extensões do VS Code (painel interativo) | **Não exercitado**: os cérebros rodaram pelas CLIs em modo headless; as skills e os comandos são os mesmos, mas as aprovações interativas não foram testadas |
| Windows | commit da release 0.7.1 (16/12/2026): `npm test` com 0 falhas (1295 aprovados, 186 pulados), delegações reais nas três direções `succeeded`, Gemini 35/36 (F5 manual não refeito); `npm test` com 0 falhas (1290 aprovados, 186 pulados) no commit final da 0.7.0 e Gemini 35/35 num candidato anterior (15/12/2026); delegações reais nas três direções `succeeded` (05/12/2026); `npm test` com 0 falhas (1219 aprovados, 168 pulados); contenção do Gemini 29/29 (04/12/2026); a bateria E2E real completa não rodou lá |
| Linux | **Não testado** |

Detalhes em [docs/compatibilidade.md](compatibilidade.md).

## Executor Gemini (opcional)

O Gemini (Antigravity CLI `agy`, assinatura Google AI Pro) pode rodar como terceiro executor, nunca como cérebro. Ligue em `.duo/config.json`:

```json
{ "executors": { "gemini": { "enabled": true } }, "billing": { "acknowledgeUnverifiableExtraUsage": { "gemini": true } } }
```

- macOS e Windows. Todo tipo de tarefa roda numa worktree descartável e volta como patch para `duo apply`. O Gemini nunca roda comandos; os comandos de aceite são da ponte.
- No macOS são duas travas de escrita: o hook `PreToolUse` do duo e um perfil `sandbox-exec`.
- No Windows há uma trava preventiva, o mesmo hook (o dono aceitou o risco residual de um bug no gate ou no `agy`), e uma conferência pós-tarefa que só avisa: a ponte tira um retrato do checkout principal, das worktrees irmãs do duo em `.duo/worktrees` (não de outras worktrees do Git) e das raízes reais de config do Gemini antes e depois da tentativa. Uma diferença não reprova a tarefa: ela é relatada (`checkout drift during the Gemini attempt`) e o `duo apply` passa a pedir `--ack-drift` depois que você revisar. Uma comparação que não terminou (`post-run check incomplete`, por exemplo um arquivo ilegível) também pede `--ack-drift`, mesmo com zero caminhos mudados: não é um resultado limpo. O gate também recusa os truques de caminho do Windows (fluxos alternativos, nomes de dispositivo, `..`, prefixos `\\?\`, troca de maiúsculas, junções e hard links).
- No Windows, instale o `agy` com `irm https://antigravity.google/cli/install.ps1 | iex` (PowerShell) e entre com a sua conta Google. O Gemini é recusado enquanto houver `codeium.yaml`, `codeium.yml`, `.codeium.yaml` ou `.codeium.yml` na worktree da tarefa ou em qualquer pasta acima dela (inclusive a raiz do projeto), ou acima da pasta de sondagem da ponte.
- O `agy` roda com um HOME privado por cadeia (no Windows o perfil inteiro é redirecionado: `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `TEMP`). No macOS o `agy` nunca lê nem altera o seu `~/.gemini` real; no Windows o rastreio do Process Monitor do F5 não observou acesso bem-sucedido dos lançamentos capturados do `agy` aos caminhos proibidos de configuração e estado (o rastreio não classifica outras leituras do perfil). A conferência pós-tarefa do Windows o lê (lista e hashes) para detectar mudança. Todo lançamento do `agy` pelo duo leva `AGY_CLI_DISABLE_AUTO_UPDATE=true`, então o duo nunca atualiza o binário compartilhado. Limpe estados antigos com `duo gemini-state prune [--older-than <dias>]`.
- Limites do gate do Gemini: `grep_search` só sobre um arquivo; dentro de uma pasta liberada, só nomes ASCII (liste o arquivo acentuado como alvo; com pastas aninhadas como `docs` e `docs/traduções`, uma pasta acentuada ainda inexistente não pode ser criada: liste os arquivos pretendidos, ou deixe na pasta um arquivo marcador dentro do escopo e não ignorado pelo git antes de delegar (pasta vazia não é copiada para a worktree)); padrões de `scope.deny` com caractere fora do ASCII ou `?` tiram o Gemini.
- Verificado: `agy` 1.5.14, 1.5.17, 1.5.23, 1.5.30, 1.5.31 e 1.5.32 no macOS, 1.5.17, 1.5.23, 1.5.30 e 1.5.31 no Windows (baterias reais de contenção em 22/11/2026, 02/12/2026, 03/12/2026, 04/12/2026, 13/12/2026, 14/12/2026, 15/12/2026 e 16/12/2026; o rastreio do Process Monitor do F5 rodou no Windows pela última vez na 1.5.23). Imagem do Gemini: só o `agy` 1.5.30 e o 1.5.31 no macOS e no Windows, e o 1.5.32 no macOS (13 a 16/12/2026). As ferramentas de navegador são declaradas mas o modo headless não as expõe ao modelo, então não puderam ser exercitadas; o gate as nega de qualquer forma (limitação documentada e aceita). O `agy` se atualiza sozinho: qualquer outra versão é recusada até a bateria passar nela.

## Limitações conhecidas

- No Windows (NTFS), o `duo apply` usa o `git apply`, que substitui o arquivo editado, então fluxos de dados alternativos nomeados nesse arquivo (anotações, `Zone.Identifier`) não ficam, como no `git checkout` ou num editor que salva substituindo o arquivo. Recusar esses patches bloquearia todo arquivo baixado marcado com `Zone.Identifier`, e o Node não tem API para listar fluxos; guarde dados que você precisa em fluxos fora dos arquivos que o executor edita. O mesmo vale no macOS para os atributos estendidos de um arquivo editado, o resource fork inclusive, e para permissões explícitas além do modo (DACLs do Windows, ACLs POSIX e do macOS): um arquivo editado, e um arquivo que o rollback devolve, ficam com as permissões herdadas da pasta mais um modo nunca mais aberto que o de antes (senão o apply recusa). Com o atributo `ident`, o texto dentro de `$Id: … $` num arquivo editado é reescrito pelo `git apply`, como faria o `git checkout`.
- No Windows, a ponte vê o processo principal do executor, não os descendentes. Se o principal sai e depois a ponte cai, descendentes que continuam rodando não são rastreados: o `duo cancel` se declara incompleto e a conferência pós-tarefa fica pendente (o `duo apply` pede `--ack-drift`), mas uma vaga de admissão pode ser liberada e uma retomada é permitida. Se a ponte cai antes de ver o principal sair, o PID morto conta como fim do executor. Enquanto esse fim não se resolve, o HOME privado do Gemini da cadeia fica guardado (nem o prune nem apply/accept/reject o apagam; o mesmo vale enquanto uma tentativa da cadeia não puder ser lida); uma retomada da mesma task substitui esse registro, e o HOME pode ser apagado depois. Com a ponte viva, o fim do processo principal também conta como fim do executor: um descendente do `agy` que fecha a saída e sobrevive a ele não é visto, e uma gravação posterior dele fica fora da conferência pós-tarefa (o gate não libera ferramenta de shell para o executor, então só o próprio `agy` poderia iniciar um; coberto pelo risco residual aceito de um bug no `agy`). Rastrear a árvore inteira (um Job Object do Windows) é trabalho posterior.
- O executor Codex pode **ler** qualquer arquivo legível pelo usuário: o sandbox restringe escrita e rede, não leitura. O executor Claude tem regras de negação para caminhos protegidos, mas elas são aplicadas pelo cliente, não pelo sistema operacional.
- Lock, `DUO_DEPTH` e listas de negação de comandos são barreiras **cooperativas**. As barreiras impostas são o sandbox do Codex, as permissões `dontAsk`/`--tools` do Claude e a verificação posterior feita pela ponte (veja [SECURITY.md](../SECURITY.md)).
- Cotas: o Claude Code emite no stream um `rate_limit_event` (janela, reset, uso extra), que a ponte registra como observação nativa **após** cada execução. O Codex não emite nada equivalente no `exec --json`; o `codex app-server` é usado para descobrir modelos e, durante a descoberta ou `duo quota refresh`, ler limites via `account/rateLimits/read`. Sem observação, o relatório mostra o registro manual ou "não disponível".
- O executor carrega a configuração do usuário do cliente: no Claude, hooks e plugins do usuário (ex.: claude-mem); no Codex, skills, plugins e MCPs do `~/.codex`. Num ambiente com muitos plugins, isso levou a 142 mil tokens de entrada no Codex para uma tarefa trivial. Por isso, o executor Codex roda por padrão com `--disable hooks --disable plugins` (`executors.codex.disableUserExtensions`), depois de os hooks de um plugin (Ruflo) gravarem arquivos no projeto durante uma delegação real. `executors.codex.ignoreUserConfig: true` pode reduzir o consumo, mas **não foi testado** com a CLI real (muda também o modelo padrão).
- O modelo efetivo depende da versão da CLI: com `model: "opus"` no settings, o `claude` 2.1.114 usava `claude-opus-4-7`. Por isso o executor pede `claude-opus-5-5` explicitamente (conferido até a CLI 2.1.348). O modelo real fica registrado em cada task, e a ponte alerta se ele diferir do pedido.
- O roteador aprende só com o histórico **deste projeto**: num projeto novo, a recomendação começa como "julgamento". O desempenho do cérebro quando ele faz a tarefa sozinho não é medido; conta como evidência do mesmo cliente apenas o seu histórico como executor.
- Não há interface oficial para verificar se créditos ou uso extra estão ativos nas contas; por isso existe a confirmação explícita.
- Arquivos ignorados pelo Git e fora do escopo (ex.: `node_modules/`) não entram na detecção de mudanças.
- Comandos de aceite rodam sem as variáveis de API/gateway no ambiente (mesma limpeza do executor); testes que dependem delas vão falhar.
- O aceite roda na própria worktree. `limits.worktreeLinks` tem padrão `["node_modules"]`; dependências ausentes ou links indisponíveis podem exigir preparação local. No Windows, diretórios usam junctions; falhas são registradas como limitações.
- Com o Codex como cérebro em modo headless, a execução de `duo delegate` fora do sandbox foi aprovada pelo revisor automático (`--approve-for-me`). No VS Code interativo, quem aprova é você.

## Documentação

- [docs/autenticacao.md](autenticacao.md): login oficial, perfil subscription-only e uso extra.
- [docs/compatibilidade.md](compatibilidade.md): matriz observada.
- [docs/decisoes.md](decisoes.md): decisões técnicas e referências consultadas.
- [docs/avaliacao.md](avaliacao.md): como medir se a delegação realmente ajuda.
- [docs/e2e-real.md](e2e-real.md): bateria E2E com as CLIs reais (consome cota), cenários, critérios e resultados.
- [SECURITY.md](../SECURITY.md): modelo de ameaças e o que é imposto versus cooperativo.
- [examples/](../examples/): pedidos nos dois sentidos, uma tarefa sem delegação e uma revisão cruzada.

## Provas de qual modelo executou

Cada tarefa delegada ao Codex registra, a partir do rollout da própria sessão do Codex, o modelo efetivo, o provedor, os IDs de resposta do servidor (`resp_…`), as ferramentas chamadas e o SHA-256 das imagens geradas pela ferramenta de imagem. Se o modelo efetivo diferir do pedido, a tarefa mostra um alerta. No Claude, o modelo vem do próprio stream (`system/init` e `modelUsage`). Veja `evidence` no JSON devolvido por `duo delegate`.

## Contribuindo

Issues e pull requests são bem-vindos. Antes de enviar: `npm ci && npm test` (tudo offline). A bateria real (`tests/e2e/real-e2e.mjs`) e o teste de qualidade (`tests/e2e/quality-test.mjs`) consomem cota das suas assinaturas e só rodam com `--confirm-quota`.

## Licença

[MIT](../LICENSE).

## Evoluções possíveis

Painel próprio no VS Code, adaptador opcional para o Codex App Server (sessões, aprovações, limites) após validar maturidade, recomendação de cérebro antes de começar. Nada disso deve introduzir login próprio de assinatura.
