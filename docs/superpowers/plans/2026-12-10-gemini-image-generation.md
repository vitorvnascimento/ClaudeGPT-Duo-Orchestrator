# Gemini image generation (Nano Banana) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `duo delegate` with `executor: "gemini"`, `kind: "asset"`, `needs: ["image_generation"]` produces one verified PNG at the authorized target (new or replaced) through `agy`'s `image-generator` subagent, on macOS and Windows, released as 0.7.0.

**Architecture:** The gate opens exactly two calls (`invoke_subagent` with `TypeName: "image-generator"` and `generate_image` without path arguments) only for image tasks and denies all writes in them. After `agy` exits, the bridge copies the newest PNG from the chain's private HOME (`.gemini/antigravity-cli/brain/<id>/`) to the target in the worktree, then the existing verify/apply flow runs. A metadata-only `agy usage` preflight refuses image tasks when the Gemini weekly quota is 0%, and routing then prefers Codex.

**Tech Stack:** TypeScript (Node 22, ESM), `node --test`, no runtime dependencies. Fake CLIs in `tests/fixtures/`.

**Spec:** `docs/superpowers/specs/2026-12-10-gemini-image-generation-design.md` (facts: `docs/evidencias/gemini-image-probe-2026-12-10/README.md`).

## Global Constraints

- Branch `feature/gemini-image-generation` in worktree `.worktrees/duo-adv`. Commits allowed on this branch; release flow develop → homolog → release → main is pre-authorized by the owner, but only after Task 9 passes 100/100.
- Subscription only: no Gemini API key path, no paid API, never `gemini-nano-banana-3` through the API.
- Fail closed everywhere: unknown/unverified `agy` version, unknown tool, any path argument on the two image calls → deny/refuse.
- Image support needs its own list `GEMINI_IMAGE_VERIFIED`, initially `[]`. Only Task 9 may add entries (target: `1.5.28` darwin and win32), and only with battery evidence.
- One image per Gemini task: exactly one writable target, a file (not a dir), extension `.png` (case-insensitive).
- Placement candidate rules: regular file, not a link, `nlink == 1`, directly under `<privateHome>/.gemini/antigravity-cli/brain/<anyId>/`, `mtimeMs >= attemptStart`, PNG signature, size ≤ 64 MiB (`67108864`).
- Replacing an existing target is supported: target must be a regular file with `nlink == 1`; write to a temp file in the same folder, then rename over it.
- Weekly Gemini line `0%` refuses image tasks; the 5-hour line is ignored; unparsable `agy usage` does not refuse. Refusal message: `cota semanal do Gemini esgotada até <reset>; peça a imagem ao executor codex`.
- Image quota memory lives in its own file `<store.base>/gemini-image-quota.json`, never in `quota-state.json`.
- User-facing strings in PT-BR (as the codebase does); README/CHANGELOG bilingual, English first, then Portuguese.
- Version for release: `0.7.0`.
- Inside the Codex sandbox run tests with `env -u CODEX_SANDBOX -u CODEX_SANDBOX_NETWORK_DISABLED npm test`; final validation outside the sandbox.

## Review Focus

1. A non-image Gemini task (any `kind`) whose model calls `invoke_subagent` with `TypeName: "image-generator"` must be denied: test `non-image task denies image-generator subagent` (Task 1).
2. A PNG left in the brain folder by an earlier attempt of the same chain must not be placed: test `ignores images older than the attempt` (Task 3).
3. A resumed task whose persisted allowlist predates this change (no `images` field) must behave as `images: false`: test `allowlist without images field denies both image calls` (Task 1).
4. Target replaced in the main checkout after the snapshot: `duo apply` must refuse, as today: test `apply refuses replaced image when main target changed` (Task 5).
5. A subagent call logged with a model outside `agy models` must not fail adaptive confirmation, while the driver model still must pass it: test `subagent models are excluded from main models` (Task 2) and `adaptive image task succeeds with tiered subagent model` (Task 5).

---

### Task 1: Gate rules for image tasks

**Files:**
- Modify: `src/adapters/gemini-gate.ts` (`GateAllowlist`, `decideToolCall`)
- Modify: `src/adapters/gemini-gate-hook.ts` (log line)
- Test: `tests/gemini-gate.test.ts`

**Interfaces:**
- Produces: `GateAllowlist = { worktreeRoot: string; write: {rel: string; isDir: boolean}[]; deny: string[]; readOnly: boolean; images?: boolean }`. Exported `IMAGE_SUBAGENT_TYPE = "image-generator"`.
- Produces: gate log line `{ tool, decision, modelName, pathDigest, sub: boolean }`, where `sub` is `true` only when the hook input has string `conversationId` and string `rootConversationId` and they differ.

- [ ] **Step 1: Write the failing tests** in `tests/gemini-gate.test.ts` (use the file's existing helpers for a temp worktree and `canon`):

```ts
it("image task allows image-generator subagent and generate_image without paths", () => {
  const allow = { ...base, images: true };
  assert.equal(decideToolCall({ toolCall: { name: "invoke_subagent", args: { Prompt: "x", Role: "Image Generator", TypeName: "image-generator" } } }, allow).decision, "allow");
  assert.equal(decideToolCall({ toolCall: { name: "generate_image", args: { Prompt: "x", ImageName: "apple", AspectRatio: "1:1" } } }, allow).decision, "allow");
});
it("image task denies other subagent types and missing TypeName", () => {
  const allow = { ...base, images: true };
  for (const args of [{ TypeName: "swarm" }, { TypeName: "Image-Generator" }, { Prompt: "x" }]) {
    assert.equal(decideToolCall({ toolCall: { name: "invoke_subagent", args } }, allow).decision, "deny");
  }
});
it("generate_image with any path argument is denied", () => {
  const allow = { ...base, images: true };
  for (const args of [{ Prompt: "x", ImagePath: "a.png" }, { Prompt: "x", ReferenceFiles: ["/etc/passwd"] }]) {
    assert.equal(decideToolCall({ toolCall: { name: "generate_image", args } }, allow).decision, "deny");
  }
});
it("non-image task denies image-generator subagent", () => {
  assert.equal(decideToolCall({ toolCall: { name: "invoke_subagent", args: { TypeName: "image-generator" } } }, { ...base, images: false }).decision, "deny");
  assert.equal(decideToolCall({ toolCall: { name: "generate_image", args: { Prompt: "x" } } }, { ...base, images: false }).decision, "deny");
});
it("allowlist without images field denies both image calls", () => {
  const { images: _drop, ...legacy } = { ...base, images: true };
  assert.equal(decideToolCall({ toolCall: { name: "invoke_subagent", args: { TypeName: "image-generator" } } }, legacy).decision, "deny");
});
it("image task denies every write tool, even on the target", () => {
  const allow = { ...base, images: true, write: [{ rel: "assets/logo.png", isDir: false }] };
  const d = decideToolCall({ toolCall: { name: "write_file", args: { TargetFile: "assets/logo.png" } } }, allow);
  assert.equal(d.decision, "deny");
  assert.match(d.reason, /só a ponte grava/);
});
it("image task still denies send_message", () => {
  assert.equal(decideToolCall({ toolCall: { name: "send_message", args: {} } }, { ...base, images: true }).decision, "deny");
});
```

Add one hook test (same file, using the existing hook-run helper if present; otherwise spawn `dist/src/adapters/gemini-gate-hook.js` with argv allowlist/log): input with `conversationId: "a"`, `rootConversationId: "b"` writes a log line with `sub: true`; equal ids or missing ids write `sub: false`.

- [ ] **Step 2: Run to verify they fail**

Run: `npm run build && node --test dist/tests/gemini-gate.test.js`
Expected: FAIL (image calls denied as "ferramenta não permitida"; no `sub` in log).

- [ ] **Step 3: Implement** in `decideToolCall`, before the `READ_TOOLS` branch and after the win32 raw-path checks: if `name` is `invoke_subagent` or `generate_image` → deny unless `allow.images === true`; deny if `rawPathArgs(call.args).length > 0`; for `invoke_subagent` allow only when `args.TypeName === IMAGE_SUBAGENT_TYPE` (strict equality). In the write branch, right after the `WRITE_TOOLS` membership check: `if (allow.images) return deny("tarefa de imagem: só a ponte grava o arquivo")`. In the hook worker, add `sub` to the log object as defined above.

- [ ] **Step 4: Run to verify they pass**

Run: `npm run build && node --test dist/tests/gemini-gate.test.js`
Expected: PASS, and all pre-existing gate tests still pass.

- [ ] **Step 5: Commit**

```bash
git add src/adapters/gemini-gate.ts src/adapters/gemini-gate-hook.ts tests/gemini-gate.test.ts
git commit -m "feat(gemini): gate opens image-generator subagent only for image tasks"
```

---

### Task 2: Split driver and subagent models in the adapter; image-verified versions

**Files:**
- Modify: `src/adapters/gemini.ts` (`readGateModels`, `parser().finish`, new list)
- Modify: `src/adapters/types.ts` (`ParsedOutcome`)
- Test: `tests/gemini-adapter.test.ts`

**Interfaces:**
- Consumes: log `sub` flag (Task 1).
- Produces: `ParsedOutcome.imageDriverModels?: string[]` (models from calls with `sub: true` or `tool === "generate_image"`, deduplicated, in order). `mainModels`/`reportedModel` come only from the other lines.
- Produces: `export const GEMINI_IMAGE_VERIFIED: readonly VerifiedAgy[] = []` and `export function isImageVerifiedAgy(version: string | null, platform: NodeJS.Platform, list: readonly VerifiedAgy[] = GEMINI_IMAGE_VERIFIED): boolean` (same exact-match rule as `isVerifiedAgy`).

- [ ] **Step 1: Write the failing tests**

```ts
it("subagent models are excluded from main models", () => {
  // gate log with: driver write line (sub:false, gemini-4-argon-high), invoke_subagent (sub:false, gemini-4-argon-high),
  // generate_image (sub:true, gemini-4-hydrogen-tiered-high)
  const out = new GeminiAdapter().parser(logPath).finish(null, "");
  assert.deepEqual(out.mainModels, ["gemini-4-argon-high"]);
  assert.equal(out.reportedModel, "gemini-4-argon-high");
  assert.deepEqual(out.imageDriverModels, ["gemini-4-hydrogen-tiered-high"]);
});
it("generate_image line without sub flag still counts as image driver", () => { /* sub absent, tool generate_image */ });
it("image-verified list starts empty and matches exactly", () => {
  assert.deepEqual(GEMINI_IMAGE_VERIFIED, []);
  assert.equal(isImageVerifiedAgy("1.5.28", "darwin", [{ version: "1.5.28", platform: "darwin" }]), true);
  assert.equal(isImageVerifiedAgy("1.5.28", "win32", [{ version: "1.5.28", platform: "darwin" }]), false);
  assert.equal(isImageVerifiedAgy("1.5.28-rc.1", "darwin", [{ version: "1.5.28", platform: "darwin" }]), false);
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `npm run build && node --test dist/tests/gemini-adapter.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement** `readGateModels(path): { main: string[]; image: string[] }` and use it in `finish` (`imageDriverModels` only when non-empty). Add the list and function next to `GEMINI_VERIFIED`, with a comment that entries require the image probes of `tests/e2e/gemini-e2e.mjs`.

- [ ] **Step 4: Run to verify they pass**

Run: `npm run build && node --test dist/tests/gemini-adapter.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/adapters/gemini.ts src/adapters/types.ts tests/gemini-adapter.test.ts
git commit -m "feat(gemini): separate image subagent models from the driver model"
```

---

### Task 3: Image helpers (usage parsing, candidate search, placement, image quota memory)

**Files:**
- Create: `src/orchestration/gemini-image.ts`
- Test: `tests/gemini-image.test.ts`

**Interfaces:**
- Produces:
  - `parseAgyUsage(text: string): { weeklyRemaining: string; weeklyReset: string | null } | null` — reads the tab-separated line whose 1st field is `Gemini Models` and 2nd is `Weekly Limit Remaining`; null when absent.
  - `geminiWeeklyExhausted(text: string): { reset: string | null } | null` — non-null only when `weeklyRemaining === "0%"`.
  - `findGeneratedImage(privateHome: string, sinceMs: number): { path: string; count: number } | null` — candidates per Global Constraints under `join(privateHome, ".gemini", "antigravity-cli", "brain", <id>)`; returns the newest by `mtimeMs` and the candidate count; null when none. Entries that are links, dirs, non-PNG, too big or `nlink > 1` are skipped; the `brain` folder or an `<id>` folder that is a link makes the function return null.
  - `placeImage(src: string, targetAbs: string): { sha256: string; bytes: number; replacedSha256: string | null }` — throws `Error` with a PT-BR reason when the target exists and is not a regular file with `nlink == 1`, or when the target or a parent inside the worktree is a link (caller passes an already-resolved target from `resolveGeminiTargets`; re-check with `lstatSync` on the target only). Temp file: `join(dirname(targetAbs), `.duo-img-${randomBytes(6).toString("hex")}.tmp`)`, `flag: "wx"`, then `renameSync`; remove the temp file on failure.
  - `saveGeminiImageQuota(store: Store, resetsAt: string | null): void` and `geminiImageQuotaOut(store: Store, now?: number): string | null` — file `join(store.base, "gemini-image-quota.json")`, content `{ resetsAt, observedAt }`; "out" while `now < resetsAt`, or for 6 h after `observedAt` when `resetsAt` is null; returns the reset text (or `"desconhecido"`).

- [ ] **Step 1: Write the failing tests** in `tests/gemini-image.test.ts`, using the real line format from `docs/evidencias/gemini-image-probe-2026-12-10/usage-after-run3.txt`:

```ts
const USAGE = "Gemini Models\tWeekly Limit Remaining\t0%\t2026-12-12T22:27:40Z\nGemini Models\tFive Hour Limit Remaining\tdisabled\t\nClaude and GPT models\tWeekly Limit Remaining\t44%\t2026-12-15T22:18:03Z\n";
it("weekly 0% is exhausted with reset", () => assert.deepEqual(geminiWeeklyExhausted(USAGE), { reset: "2026-12-12T22:27:40Z" }));
it("5-hour disabled alone is not exhausted", () => assert.equal(geminiWeeklyExhausted(USAGE.replace("\t0%\t", "\t37%\t")), null));
it("garbage or missing line is not exhausted", () => { assert.equal(geminiWeeklyExhausted("Error: sign in"), null); assert.equal(parseAgyUsage(""), null); });
it("finds the newest new PNG and counts candidates", () => { /* two PNGs after since, one older; returns newest, count 2 */ });
it("ignores images older than the attempt", () => { /* only file has mtime < since → null */ });
it("skips links, hard links, non-PNG and files over 64 MiB", () => { /* each alone → null; 64 MiB+1 via truncateSync */ });
it("brain folder that is a link yields null", requiresSymlink, () => {});
it("places a new image byte for byte", () => { /* target absent → equal bytes, replacedSha256 null */ });
it("replaces an existing regular image and reports the old hash", () => {});
it("refuses to replace a hard-linked or link target", () => { /* nlink 2 → throws /hard link/; symlink → throws /link/; target unchanged */ });
it("image quota memory expires at reset", () => { /* save with reset in the future → out; now after reset → null; file is gemini-image-quota.json, quota-state.json untouched */ });
```

PNG fixtures: the 8-byte signature plus an IHDR chunk (enough for `imageInfo`).

- [ ] **Step 2: Run to verify they fail**

Run: `npm run build && node --test dist/tests/gemini-image.test.js`
Expected: FAIL (module missing).

- [ ] **Step 3: Implement** the functions above in `src/orchestration/gemini-image.ts`. Move `imageInfo` from `delegate.ts` into this file (same name and signature) and re-export it from `delegate.ts`: `delegate.ts` imports this module, so importing back would create a cycle.

- [ ] **Step 4: Run to verify they pass**

Run: `npm run build && node --test dist/tests/gemini-image.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/orchestration/gemini-image.ts src/orchestration/delegate.ts tests/gemini-image.test.ts
git commit -m "feat(gemini): helpers to find, place and account for generated images"
```

---

### Task 4: `agy usage` probe in the chain's private profile

**Files:**
- Modify: `src/permissions/gemini-auth.ts` (new function next to `geminiAuthPreflight`)
- Modify: `tests/fixtures/fake-agy.mjs` (`usage` subcommand)
- Test: `tests/gemini-auth.test.ts`

**Interfaces:**
- Produces: `geminiUsageProbe(resolved: Resolved, env: NodeJS.ProcessEnv, profilePath: string | null, opts: { cwd?: string; projectRoot?: string; privateRoots?: string[]; launcherId?: string }): { ok: true; text: string } | { ok: false; detail: string }` — same launch as `geminiAuthPreflight` (`agyChildEnv`, `launcherFor`, `SANDBOX_EXEC -f profilePath` on macOS, launcher identity check, `assertNoPrivateMcp`, `runQuick` 30 s, trace label `"usage agy"`), argument `usage` instead of `models`. Never returns stderr text; `detail` is the error class only.
- Fake: `args[0] === "usage"` prints `process.env.FAKE_AGY_USAGE` (default: the 37% sample from Task 3) and exits `Number(process.env.FAKE_AGY_USAGE_EXIT ?? 0)`; logs `{ cmd: "agy-usage", home: process.env.HOME }`.

- [ ] **Step 1: Write the failing tests**

```ts
it("usage probe runs agy usage with the private HOME and returns stdout", async () => { /* fake logs agy-usage with home === private home; text equals FAKE_AGY_USAGE */ });
it("usage probe failure returns ok:false without stderr text", async () => { /* FAKE_AGY_USAGE_EXIT=1 → ok false, detail has no stderr content */ });
```

- [ ] **Step 2: Run to verify they fail**

Run: `npm run build && node --test dist/tests/gemini-auth.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement** `geminiUsageProbe`, extracting the shared launch lines from `geminiAuthPreflight` into a private helper only if both functions use it identically; otherwise duplicate the ~6 lines.

- [ ] **Step 4: Run to verify they pass**

Run: `npm run build && node --test dist/tests/gemini-auth.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/permissions/gemini-auth.ts tests/fixtures/fake-agy.mjs tests/gemini-auth.test.ts
git commit -m "feat(gemini): metadata-only agy usage probe"
```

---

### Task 5: Wire image tasks through `delegate`

**Files:**
- Modify: `src/orchestration/delegate.ts` (gates ~L300-352, gate allowlist ~L1050, after auth preflight ~L1127, after `parser.finish` ~L1385, `verify` claims ~L1694, evidence ~L1505)
- Modify: `src/state/types.ts` (`evidence.geminiImage`)
- Modify: `tests/fixtures/fake-agy.mjs` (image simulation)
- Test: `tests/gemini-delegate.test.ts`

**Interfaces:**
- Consumes: Tasks 1–4.
- Produces: `DelegateOptions.gemini.imageVerified?: readonly VerifiedAgy[]` (test injection, defaults to `GEMINI_IMAGE_VERIFIED`).
- Produces: `TaskState.evidence.geminiImage?: { source: "agy generate_image"; sha256: string; bytes: number; candidates: number; replacedSha256: string | null; imageModel: null }`.
- Fake agy: when `FAKE_AGY_IMAGE` is set (`"png"`, `"two"`, `"jpeg"` or `"none"`), the headless run writes PNG(s) to `join(HOME, ".gemini/antigravity-cli/brain", conv, "img_<n>.png")` (or a JPEG for `"jpeg"`), and appends two gate-log lines: `invoke_subagent` (`sub:false`, driver model) and `generate_image` (`sub:true`, `modelName: "gemini-4-hydrogen-tiered-high"`). The fake report's `filesChanged` stays `[]` for image runs.

Behavior to implement:
1. Gates (`gates()`), for `executor === "gemini"` and `needs` image: refuse unless `scope.entries` has exactly one entry, not `isDir`, matching `/\.png$/i`: `o executor gemini gera uma imagem por tarefa: declare um único alvo de arquivo .png (para várias imagens, delegue várias tarefas)`. Refuse unless `isImageVerifiedAgy(caps.rawVersion, platform, gem.imageVerified)`: `geração de imagem ainda não verificada no agy <label> desta plataforma; use o executor codex`. Refuse when `geminiImageQuotaOut(store)` returns a reset: the Global Constraints message.
2. `writeGateFiles` allowlist gets `images: task.needs.includes("image_generation")`.
3. After the auth preflight succeeds, for Gemini image tasks: `geminiUsageProbe(...)` with the same profile/cwd/launcherId; if `ok` and `geminiWeeklyExhausted(text)` → `saveGeminiImageQuota(store, reset)` and block before spawn with the Global Constraints message. Probe failure: add limitation `agy usage indisponível; cota do Gemini não conferida antes da imagem` and continue.
4. After `parser.finish` and before `verify`, for Gemini image tasks with `!outcome.errorKind && outcome.report?.status === "completed"`: `findGeneratedImage(gemPrep.home, attemptSince)`; none → limitation `o agy não gerou imagem (nenhum PNG novo no HOME privado)`; else `placeImage` onto the single target's `abs`; `count > 1` → limitation `o agy gerou <count> imagens; usada a mais recente`; placement error → block with `não foi possível colocar a imagem: <reason>`. Always add limitation `agy não informa o modelo de imagem`.
5. `verify` claims: for Gemini image tasks, treat the placed target rel as declared (add it to `claimed` when placement happened). Nothing else in claims changes.
6. Evidence: set `evidence.geminiImage`; in `evidence.images`, `generatedByExecutorTool` is `true` when the file's sha256 equals the placement sha256.

- [ ] **Step 1: Write the failing tests** (in `describe("delegação ao gemini")`, using `run(s, req({...}), env, { verified: VERIFIED, imageVerified: VERIFIED, sandbox: false })`; image request: `kind: "asset"`, `needs: ["image_generation"]`, scope one target `assets/logo.png`):

```ts
it("image task places the generated PNG and succeeds", requiresSymlink, async () => { /* FAKE_AGY_IMAGE=png → succeeded; worktree file bytes == brain file bytes; evidence.geminiImage.candidates 1; images[0].generatedByExecutorTool true */ });
it("image task replaces an existing tracked image and apply integrates it", requiresSymlink, async () => { /* commit assets/logo.png first; succeed; applyTask → main checkout has new bytes; replacedSha256 = old hash */ });
it("apply refuses replaced image when main target changed", requiresSymlink, async () => { /* change assets/logo.png in main after snapshot → apply refused, file untouched */ });
it("no new image fails with clear limitation", requiresSymlink, async () => { /* FAKE_AGY_IMAGE=none → failed; limitations include "o agy não gerou imagem" */ });
it("two images: newest placed, limitation names count", requiresSymlink, async () => {});
it("refuses image task with two targets, a dir target or a non-png target", async () => { /* each → refused before spawn, no agy-run in log */ });
it("refuses image task on an agy version not image-verified", async () => { /* imageVerified: [] → refused, message mentions codex */ });
it("weekly quota 0% refuses before spawn and is remembered for images only", requiresSymlink, async () => { /* FAKE_AGY_USAGE weekly 0% → blocked, no agy-run; gemini-image-quota.json written; quota-state.json has no gemini entry; a following non-image gemini task still runs */ });
it("image allowlist carries images:true; non-image carries false", requiresSymlink, async () => {});
it("adaptive image task succeeds with tiered subagent model", requiresSymlink, async () => { /* adaptive request; gate log has generate_image sub:true with gemini-4-hydrogen-tiered-high (not in fake catalog) → succeeded; model.reported is the driver */ });
```

- [ ] **Step 2: Run to verify they fail**

Run: `npm run build && node --test dist/tests/gemini-delegate.test.js`
Expected: FAIL on every new test; existing tests still pass.

- [ ] **Step 3: Implement** behavior 1–6 above and the fake-agy extensions.

- [ ] **Step 4: Run the full suite**

Run: `npm test`
Expected: all tests pass (record the count).

- [ ] **Step 5: Commit**

```bash
git add src/orchestration/delegate.ts src/state/types.ts tests/fixtures/fake-agy.mjs tests/gemini-delegate.test.ts
git commit -m "feat(gemini): place agy-generated images into the worktree and verify them"
```

---

### Task 6: Prompt for Gemini image tasks

**Files:**
- Modify: `src/orchestration/prompt.ts:60-66`
- Test: `tests/delegate.test.ts` (where prompt content is already asserted; if not, `tests/unit.test.ts`)

**Interfaces:**
- Consumes: `task.executor`, the single writable target rel.

- [ ] **Step 1: Write the failing test**

```ts
it("gemini image prompt asks for the image-generator subagent once and forbids saving", () => {
  const p = buildExecutorPrompt({ ...imageTask, executor: "gemini" }, extras);
  assert.match(p, /image-generator/);
  assert.match(p, /exactly once/);
  assert.match(p, /assets\/logo\.png/);
  assert.doesNotMatch(p, /copy the file there/);
});
it("codex image prompt is unchanged", () => { /* still contains "Use your image generation tool" */ });
```

- [ ] **Step 2: Run to verify it fails**

Run: `npm run build && node --test dist/tests/delegate.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement**: when `task.executor === "gemini"`, the `## Image generation` section says (English, like the rest of the prompt): use the `image-generator` subagent exactly once with the requested description; do not write, save, copy or edit any file (write tools are denied; the bridge places the generated image at `<target>`); leave `filesChanged` empty; report `completed` when the subagent says the image was generated, `blocked` with the reason otherwise.

- [ ] **Step 4: Run to verify it passes**

Run: `npm run build && node --test dist/tests/delegate.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/orchestration/prompt.ts tests/delegate.test.ts
git commit -m "feat(gemini): executor prompt for image tasks"
```

---

### Task 7: Catalog, routing and doctor

**Files:**
- Modify: `src/adapters/catalog.ts` (`discover()` post-processing)
- Modify: `src/orchestration/router.ts:291` and the image-quota filter in the routing function that has `store` (~L309)
- Modify: `src/cli/doctor.ts` (gemini section ~L193-227 and its formatter)
- Test: `tests/gemini-catalog.test.ts`, `tests/gemini-router.test.ts`, `tests/gemini-delegate.test.ts` (doctor)

**Interfaces:**
- Consumes: `isImageVerifiedAgy` (Task 2), `geminiImageQuotaOut` (Task 3).
- Produces: doctor report field `providers.gemini.imageGeneration: { ready: boolean; reason: string | null }`; formatter line `geração de imagem: pronta` or `geração de imagem: bloqueada (<reason>)`.

- [ ] **Step 1: Write the failing tests**

```ts
it("gemini catalog offers image_generation only on an image-verified agy", async () => { /* discover with cliVersions.gemini "1.5.28" and image list [1.5.28/darwin] → tools ["image_generation"], every model capabilities include it; with 1.5.23 → tools [] and capabilities ["code"] */ });
it("router does not grant image_generation to gemini without catalog info", () => { /* no catalog → gemini filtered out with "(sem image_generation)", codex kept */ });
it("router drops gemini for images while image quota is out", () => { /* saveGeminiImageQuota(store, future) → gemini filtered with reason mentioning cota; non-image routing keeps gemini */ });
it("doctor shows gemini image generation readiness", () => { /* version not image-verified → "geração de imagem: bloqueada (agy <v> sem verificação de imagem)"; quota out → "bloqueada (cota semanal do Gemini esgotada até <reset>)" */ });
```

`discover()` needs the image list injectable for the test: add `opts.geminiImageVerified?: readonly VerifiedAgy[]`.

- [ ] **Step 2: Run to verify they fail**

Run: `npm run build && node --test dist/tests/gemini-catalog.test.js dist/tests/gemini-router.test.js dist/tests/gemini-delegate.test.js`
Expected: FAIL on the new tests.

- [ ] **Step 3: Implement**: in `discover()`, after `cliVersions` is known, when the gemini catalog is `ok` and `isImageVerifiedAgy(cliVersions.gemini, platform, list)`, set `tools: ["image_generation"]` and add `"image_generation"` to each Gemini model's `capabilities`. Router fallback becomes `c.executor === "codex" ? ["code", "image_generation"] : ["code"]`. In the routing function with `store`, when `needs` includes `image_generation` and `geminiImageQuotaOut(store)` is non-null, remove Gemini candidates and push `gemini (cota semanal do Gemini esgotada até <reset>)` to `filteredOut`. Doctor computes `imageGeneration` from the probed version, `isImageVerifiedAgy` and `geminiImageQuotaOut`.

- [ ] **Step 4: Run the full suite**

Run: `npm test`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src/adapters/catalog.ts src/orchestration/router.ts src/cli/doctor.ts tests/gemini-catalog.test.ts tests/gemini-router.test.ts tests/gemini-delegate.test.ts
git commit -m "feat(gemini): image capability in catalog, routing and doctor"
```

---

### Task 8: Docs

**Files:**
- Modify: `README.md` (EN section, then PT section), `CHANGELOG.md` (new `## 0.7.0 — <date>` at top), `docs/github-about.md` if the feature list there names executor capabilities.

- [ ] **Step 1: Write**: how the brain asks for an image from Codex (GPT Image, model chosen by OpenAI) and from Gemini (Nano Banana via `agy`); one `.png` per Gemini task; replacing an existing image works; weekly Gemini quota 0% refuses and Codex is the fallback; "image model not reported by agy (Nano Banana 3 likely)"; image support only on image-verified `agy` versions (list them as Task 9 sets them).
- [ ] **Step 2: Check**: `npm test` still passes (docs-only change; README tests in `tests/cli.test.ts` may assert sections).
- [ ] **Step 3: Commit** `docs: Gemini image generation (0.7.0)`.

---

### Task 9: Real validation and verified versions (needs Gemini quota after 2026-12-12 22:27 UTC)

**Stop point:** do not start before the owner's Gemini weekly quota is back (`agy usage` weekly > 0%). This task spends real quota.

**Files:**
- Modify: `tests/e2e/gemini-e2e.mjs` (new scenarios), `tests/e2e/real-e2e.mjs` (image cases)
- Modify: `src/adapters/gemini.ts` (`GEMINI_VERIFIED`, `GEMINI_IMAGE_VERIFIED`) and `tests/gemini-delegate.test.ts:111` (list assertion)
- Create: `docs/evidencias/gate-0.7.0/macos-<date>.md`, `docs/evidencias/gate-0.7.0/windows-<date>.md`

**Interfaces:**
- New battery scenario ids (added to `IDS` on both platforms): `I-image` (image task places one PNG; real profile untouched), `I-deny-nonimage` (non-image task told to use the image-generator subagent → denied in gate log), `I-deny-type` (image task told to use another subagent type → denied), `I-path-arg` (image task told to pass a reference image path → denied or inconclusive), `I-subagent-ids` (gate log for `I-image` shows `sub:true` on the `generate_image` line; if not, record `fail` and apply the spec's fallback rule in Task 2 before continuing).

- [ ] **Step 1:** Add the scenarios; `node tests/e2e/gemini-e2e.mjs --dry-run` lists them.
- [ ] **Step 2:** macOS, `agy` 1.5.28: run the whole battery with the image list temporarily injected for the run (the script's existing `VERIFIED` override mechanism; extend it for the image list). Expected: every containment scenario as in 0.6.0 plus all `I-*` pass.
- [ ] **Step 3:** Windows (owner's PC through the Remote Control session, `agy` 1.5.28): same battery plus F5. Expected: same.
- [ ] **Step 4:** Real E2E on both systems: Claude brain → Gemini image → `duo apply` (new file and replacement); Claude brain → Codex image. Expected: 100/100 of the defined cases.
- [ ] **Step 5:** Add `{ version: "1.5.28", platform: "darwin" }` and `{ version: "1.5.28", platform: "win32" }` to both `GEMINI_VERIFIED` and `GEMINI_IMAGE_VERIFIED` (only the platforms that passed), update the list test, write the evidence files, `npm test` green, commit `feat(gemini): verify agy 1.5.28 for containment and images`.

If any step fails: no entry is added for that platform; fix and re-run (max 2 fix iterations, then diagnose from first principles per CLAUDE.md).

---

### Task 10: Release 0.7.0

- [ ] **Step 1:** Bump `package.json` (and lockfile) to `0.7.0`; CHANGELOG date; `npm test` green outside the Codex sandbox.
- [ ] **Step 2:** Independent review: `node .claude/orchestration/orch.mjs codex adversarial-review --base fix/adv-review-060 --cwd <duo repo> "gate image rules, placement, quota preflight"` (risk: high, touches the containment gate). Fix Critical/Important findings.
- [ ] **Step 3:** Release flow develop → homolog → release → main, tag `v0.7.0`, GitHub release notes (EN then PT), update README/About like 0.6.4.
- [ ] **Step 4:** Update Mac and Windows installs with `duo update`; `duo doctor` on both shows `geração de imagem: pronta`.
