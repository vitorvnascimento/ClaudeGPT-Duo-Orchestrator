// Seção de geração de imagem do prompt do executor: Gemini (subagente image-generator, a ponte coloca o arquivo) e Codex.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { buildExecutorPrompt } from "../src/orchestration/prompt.js";
import type { Task } from "../src/state/types.js";

const imageTask = (executor: string) => ({
  taskId: "task-1", kind: "asset", brain: "claude", executor, objective: "Logo vermelho", scope: ["assets/logo.png"],
  constraints: [], needs: ["image_generation"], acceptanceCommands: [], acceptanceCriteria: [], base: null,
}) as unknown as Task;
const extras = { dirtyInScope: [], resume: null, worktree: true };

describe("prompt de imagem", () => {
  it("gemini image prompt asks for the image-generator subagent once and forbids saving", () => {
    const p = buildExecutorPrompt(imageTask("gemini"), extras);
    assert.match(p, /image-generator/);
    assert.match(p, /exactly once/);
    assert.match(p, /assets\/logo\.png/);
    assert.doesNotMatch(p, /copy the file there/);
  });
  it("codex image prompt is unchanged", () => {
    const p = buildExecutorPrompt(imageTask("codex"), extras);
    assert.match(p, /Use your image generation tool/);
    assert.doesNotMatch(p, /image-generator/);
  });
});
