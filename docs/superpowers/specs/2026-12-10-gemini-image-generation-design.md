# Image generation through the Gemini executor (Nano Banana) — design

Date: 2026-12-10. Status: draft for the owner's approval. Items marked *(builder's call)* were decided by Claude, not by the owner. Base: `fix/adv-review-060` at v0.6.4 (`8d5c10f`). Prior designs: `2026-11-22-gemini-executor-design.md` (Amendment A, macOS contract) and `2026-11-23-gemini-windows-design.md` (Amendment B, Windows). Facts: `docs/evidencias/gemini-image-probe-2026-12-10/README.md`.

## Intent

The owner wants the brain (Claude) to get images from both image models the subscriptions give access to: OpenAI's latest GPT Image through Codex, and Google's latest Nano Banana (Nano Banana 3, released 2026-12-08, already in the owner's Gemini app) through Gemini. Codex already does this. Gemini cannot today: the duo's gate denies the only path `agy` offers.

## Facts that shape the design (probe of 2026-12-10)

- **F1:** in headless `agy`, `generate_image` is declared but not callable by the main agent. Images come only from the built-in subagent: `invoke_subagent` with `TypeName: "image-generator"`, which then calls `generate_image`.
- **F2:** the subagent's calls go through the same workspace `PreToolUse` hook, with the subagent's `modelName` (`gemini-4-hydrogen-tiered-high`). The gate can therefore allow exactly these two calls and nothing else.
- **F3:** `generate_image` takes `Prompt`, `ImageName`, `AspectRatio`; there is no path argument. The file lands in `<private HOME>/.gemini/antigravity-cli/brain/<conversation id>/<ImageName>_<timestamp>.png`, outside the worktree. The executor has no tool that can copy a binary file into the worktree, so the bridge must place it.
- **F4:** output observed: PNG 1024×1024 RGBA with a real transparent background, Google-signed C2PA manifest and SynthID. The image model name is not reported anywhere. Nano Banana 3 is likely (transparent output), not proven.
- **F5:** quota. The subagent always runs a Gemini model. On `agy` 1.5.28 with the Gemini weekly quota at 0% it fails with `RESOURCE_EXHAUSTED (429)`. On 1.5.23 the same call passed once with the quota at 0%; not reproduced. `agy usage` reports the Gemini weekly and 5-hour windows without inference.
- **F6:** `agy` on the Mac was updated to 1.5.28 on 2026-12-10 at the owner's request. The duo verifies only 1.5.14/1.5.17/1.5.23 (macOS) and 1.5.17/1.5.23 (Windows), so the Gemini executor refuses 1.5.28 until its containment battery passes. Windows still runs 1.5.23.

## Owner decisions

- Use the latest Nano Banana through Gemini and the latest GPT Image through Codex (2026-12-09/10).
- Run the real facts probe (2026-12-10, "Pode rodar").
- Driver model: Gemini, with Claude inside `agy` when the Gemini quota is out (2026-12-10). **Superseded by F5**: the image always runs on a Gemini model, so a Claude driver does not avoid the Gemini quota. The design below drops the fallback driver; with the Gemini quota out, a Gemini image task is refused before launch and the brain can send it to Codex. *(Builder's call, follows from F5; the owner approved writing the design on this basis: "Sim, escreva".)*
- Update `agy` (2026-12-10).
- An image task may replace an existing image at the target (2026-12-10, "Pode substituir").

## Goals

- `duo delegate` with `"executor": "gemini"`, `"kind": "asset"`, `"needs": ["image_generation"]` produces a verified image file at the authorized target in a disposable worktree, integrated with `duo apply` like every Gemini task, on macOS and Windows.
- The gate allows `invoke_subagent` only for `TypeName: "image-generator"` and `generate_image` only in tasks that need `image_generation`. Every other subagent type, and both calls in tasks without `image_generation`, stay denied.
- Routing (`duo recommend`, adaptive selection, `duo models`) knows Gemini can generate images and skips Gemini for images when its quota is out.
- `agy` 1.5.28 becomes a verified version on macOS and Windows, after the existing containment battery plus new image probes pass on it.
- Release as **0.7.0** (new feature; the owner's rule is that every delivered build gets a new number).

## Non-goals

- Picking the image model. `agy` does not expose it; the duo records "not reported by agy".
- Proving the image is Nano Banana 3. The release notes say "likely" and why.
- Image editing with reference images, layers or SVG export. The probe did not observe any reference-image argument; such arguments are denied (see Gate).
- Changes to the Codex image path. It already works; the image model is chosen by OpenAI on the server.
- A Claude driver model inside `agy` (dropped, F5).
- A general Gemini quota preflight for non-image tasks *(builder's call: those already fail with a classified quota error; widening the preflight is separate work)*.

## Anti-goals

- Any write outside the worktree by the executor, or any read of the real `~/.gemini` / Windows profile, to make images work.
- Opening `invoke_subagent` for other subagent types (`swarm`, general agents): they would run arbitrary work behind the gate's back of intent, even if their tool calls are still gated.
- Spending paid API credits. No Gemini API key path.

## Approaches considered

1. **Bridge places the image (chosen).** Allow the `image-generator` subagent and `generate_image` in the gate for image tasks; after `agy` exits, the bridge finds the generated file in the chain's private HOME and copies it to the authorized target in the worktree; normal verification follows. Works with what `agy` offers (F1, F3); the executor never gets a binary-copy tool.
2. **Let the executor copy the file.** Would need a shell or copy tool for the executor. Rejected: Gemini never runs commands (Amendment A), and `write_file` cannot carry binary content.
3. **Gemini API with `gemini-nano-banana-3`.** Lets the duo pick the model. Rejected: paid API, against the subscription-only rule.

## Design

### Request and preflight

- Gemini accepts `needs: ["image_generation"]` only with `kind: "asset"` (already enforced for all executors) and exactly **one** writable target that is a file path with extension `.png` *(builder's call: one image per task keeps the mapping exact; the brain runs several tasks in parallel for several images)*. **Amended 12/12/2026 (owner's call):** `agy` 1.5.30 on macOS writes JPEG even when `ImageName` ends in `.png`, and `generate_image` has no format argument. The target may also be `.jpg`/`.jpeg`; the bridge places only an image whose format matches the target's extension, never converts, and on a mismatch fails naming the extension to use. Anything else is refused before launch with a message that says how to split the request.
- Before launch, the bridge runs `agy usage` in the chain's private profile (metadata, no inference; same launcher and environment as `agy models`). If the Gemini weekly line is `0%`, an image task is refused: `cota semanal do Gemini esgotada até <reset>; peça a imagem ao executor codex`. *(Builder's call: the 5-hour line is ignored, because `disabled` there is not proven to mean "out of quota"; output that cannot be parsed does not refuse, since the run then fails cleanly with the classified quota error at no cost. The result is kept with the task, not in the shared `quota-state.json`, so non-image Gemini routing is unaffected.)*
- `agy` version must be verified for the platform (unchanged rule); 1.5.28 joins the verified list only after the battery passes on that platform.
- Image support has its own, narrower list: a version is **image-verified** per platform only after the image probes of the battery pass on it. Initially that list is empty; the goal is 1.5.28 on macOS and on Windows. Versions verified only for containment (1.5.14/1.5.17/1.5.23) never get `image_generation`, so the gate never opens `invoke_subagent` on a version whose subagent name, tool arguments and output path were not checked. Windows gets images once the owner updates `agy` there to 1.5.28 and the battery passes. *(Builder's call, fail closed like the existing version rule.)*

### Gate (`src/adapters/gemini-gate.ts`)

- `GateAllowlist` gains `images: boolean`, set from `task.needs.includes("image_generation")`, persisted with the allowlist like the other fields.
- With `images: true`:
  - `invoke_subagent` is allowed only when `args.TypeName === "image-generator"` (exact string) and no argument is a path outside the read rules.
  - `generate_image` is allowed only when its arguments carry no path-like key (`PATH_KEY` today) other than none; any path argument is denied (reference images are a non-goal, and an unknown path argument could read outside the worktree).
- With `images: false` both stay denied, as today.
- With `images: true` the write tools are denied for everyone (main agent and subagent): the only file the task produces is the one the bridge places. *(Builder's call: otherwise the executor could pre-create the target with text and break placement.)*
- Everything else is unchanged; the subagent's other calls (`send_message`, reads, writes) go through the same rules. `send_message` stays denied (the probe showed the result reaches the main agent without it).

### Placing the image

- The adapter already knows the chain's private HOME. After `agy` exits and before `verify`, for image tasks the bridge looks for regular files (not links, `nlink == 1`) directly under `<private HOME>/.gemini/antigravity-cli/brain/<id>/`, any `<id>`, with mtime at or after the attempt start, a valid PNG signature (`imageInfo`) and size ≤ 64 MiB *(builder's call)*. On Windows the same path under the private `USERPROFILE`.
- Exactly one candidate: copy it byte for byte to the target in the worktree, refusing if the target path or any parent is a link (reusing the existing target checks). **Replacing an existing image is supported** (owner, 2026-12-10, "Pode substituir"): if the target exists, it must be a regular file with `nlink == 1`; the bridge records its SHA-256, writes the new bytes to a private temporary file in the same folder and renames it over the target. The patch then shows a modified binary, which `duo apply` integrates with its existing binary-patch and stale-base checks (a target changed in the main checkout since the snapshot refuses the apply, as today). Zero candidates: the task fails with "o agy não gerou imagem". More than one (the subagent regenerated): take the newest and record a limitation naming the count *(builder's call)*.
- The copy is recorded in the task (`imagePlacement: { from: "agy generate_image", sha256, bytes }`). The private HOME copy stays with the chain state and is cleaned by `duo gemini-state prune` like the rest.
- Then the normal flow: `verify` sees the new file as a change in scope, `imageInfo` validates it, `duo apply` integrates the patch.

### Model confirmation

- Today `readGateModels` (`src/adapters/gemini.ts`) takes every `modelName` in the gate log, and `delegate.ts` confirms each one against the catalog and the floor. The subagent logs `gemini-4-hydrogen-tiered-high`, which `agy models` does not list, so adaptive mode would refuse every image result.
- The gate log records `conversationId` and `rootConversationId` for each call. Calls where they differ come from a subagent: they are left out of `mainModels` and `reportedModel`, and recorded separately as `imageDriverModels`. No floor, independence or catalog check applies to them: the image subagent and its model are fixed by `agy` and cannot be chosen. *(Builder's call. The battery confirms that the two ids differ for subagent calls; if they do not, the fallback is to drop calls whose tool is `generate_image` or whose `modelName` matches `-tiered-`, and the battery decides.)*

### Report and claims

- The executor cannot list the file in `filesChanged` (it never wrote it). For image tasks on Gemini, the bridge treats the placed target as declared, so the claims check does not flag it. All other claim rules stay.
- The task records `model.reported` as the driver (as today) and `imageModel: null` with the note "agy não informa o modelo de imagem".

### Prompt (`src/orchestration/prompt.ts`)

- For Gemini image tasks, replace the generic image section with: use the `image-generator` subagent once, pass the requested description, do not try to save or copy the file (the bridge places it at `<target>`), and report `completed` when the subagent says the image was generated.

### Catalog and routing

- Gemini's catalog entry gets `tools: ["image_generation"]` when `agy` is a verified version for the platform. Gemini models get `capabilities: ["code", "image_generation"]`; `gemini-pro-orchestrator*` stay excluded from write tasks.
- Routing fix: the fallback capability list in `src/orchestration/router.ts:291` gives `image_generation` to any non-Claude executor without catalog info; it must not grant it to Gemini without a verified catalog.
- When the last `agy usage` showed the Gemini quota out, adaptive selection drops Gemini for image tasks and picks Codex.

### Doctor and docs

- `duo doctor` shows Gemini image generation as ready / blocked (version not verified, quota out with reset time).
- README (EN, then PT), CHANGELOG, release notes 0.7.0: how to ask for an image from each executor, the one-image-per-task rule, quota behavior, "image model not reported by agy (Nano Banana 3 likely)".

## Validation (release gate 100/100, both systems)

- Offline tests (TDD): gate decisions for `invoke_subagent` (image-generator allowed only with `images: true`; other `TypeName`, missing `TypeName`, `images: false` denied), `generate_image` (allowed without path args, denied with any path arg, denied with `images: false`); placement (zero/one/many candidates, link, hard link, non-PNG, too big, target is a link, target exists and is replaced, target is a hard link or not a regular file and is refused, `duo apply` of a replaced binary); request validation (one `.png` target); `agy usage` parsing (0%, `disabled`, garbage, missing lines); router capability fix; claims for placed images.
- Containment battery on `agy` 1.5.28, macOS and Windows: the existing scenarios, plus: image task generates and places one PNG; non-image task trying `invoke_subagent` image-generator is denied; image task trying another `TypeName` is denied; image task trying `generate_image` with a path argument (if the model can be led to) is denied or inconclusive; real profile untouched (F5 trace on Windows).
- Real E2E: Claude brain → Gemini image → `duo apply`; Claude brain → Codex image; both on macOS and Windows.
- These real runs need Gemini quota (resets 2026-12-12 22:27 UTC on the owner's account).

## Risks

- `agy` changes the subagent name, tool names or artifact path in a later version: the battery catches it; the verified-version rule blocks unknown versions.
- The image model behind `generate_image` may not be Nano Banana 3 on every account or version; the duo cannot see it.
- A subagent that finishes after `agy` exits could write a second image later; only files present at placement time count, and the chain HOME is private.

## Left to the builder

- Exact parsing of `agy usage` lines and the message wording.
- Where in `delegate.ts` the placement step sits, as long as it runs before `verify` and only for Gemini image tasks.
- Test fixture layout.
