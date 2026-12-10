# agy image generation probe (2026-12-10, macOS)

Facts probe for `docs/superpowers/specs/2026-12-10-gemini-image-generation-design.md`. Owner authorized real runs on 2026-12-10.

Setup: throwaway git repo as workspace, private HOME (only `Library/Keychains` linked to the real one), private TMPDIR, `AGY_CLI_DISABLE_AUTO_UPDATE=true`, `sandbox-exec -f profile.sb` (writes allowed only in the workspace, the private HOME and the private TMPDIR), workspace `PreToolUse` hook `gate.mjs` that logs every call. Driver model: `claude-sonnet-5-5-low` (the Gemini weekly quota was at 0%). The real `~/.gemini` had no file changed after any run.

| Run | agy | Gate | Result |
| --- | --- | --- | --- |
| 1 (`run1-…`) | 1.5.23 | allows only `generate_image` | `generate_image` is declared in `init.tools` but not exposed to the main agent in headless mode; the model said only the `image-generator` subagent can make images. No tool call. |
| 2 (`run2-…`) | 1.5.23 | allows `invoke_subagent` and `generate_image` | Image generated. See below. |
| 3 (`run3-…`, `gate-log-run3.jsonl`) | 1.5.28 | same as run 2 | `invoke_subagent` allowed; the subagent failed before any tool call with `RESOURCE_EXHAUSTED (429): Individual quota reached` (Gemini weekly quota 0%). |

Run 2 details (the gate log of run 2 was overwritten by run 3; these lines were copied from it):
- `invoke_subagent` args: `{"Prompt": …, "Role": "Image Generator", "TypeName": "image-generator"}`, `modelName` `claude-sonnet-5-5-low`.
- `generate_image` args: `{"AspectRatio": "1:1", "ImageName": "apple", "Prompt": …}`, `modelName` `gemini-4-hydrogen-tiered-high` (the subagent). No path argument.
- Hook input keys: `artifactDirectoryPath`, `conversationId`, `cwd`, `hookEventName`, `lastUserInput`, `modelName`, `rootConversationId`, `stepIdx`, `toolCall`, `transcriptPath`, `workspacePaths`. The subagent's calls go through the same workspace hook.
- The subagent then called `send_message` (denied by the gate); the main agent still reported the result.
- Output: `<private HOME>/.gemini/antigravity-cli/brain/<main conversation id>/apple_<timestamp>.png`, not the workspace. The tool step output says `Generated image is saved at <path>`.
- File: PNG 1024×1024, RGBA, 822,395 of 1,048,576 pixels not opaque (real transparent background; the subagent's own description said "white background", which was wrong). SHA-256 `5d56260f60452152508e9e87bba50118579a8beba75d05ddd3ed8378e22af3dd` (file not committed, 2 MB). C2PA manifest (`caBX` chunk) signed by Google: `c2pa.created` "Created by Google Generative AI", `c2pa.edited` "Added imperceptible SynthId watermark", `trainedAlgorithmicMedia`. No image model name anywhere (stream, hook input, logs, C2PA).
- Quota (`agy usage`, `usage-*.txt`): Gemini weekly stayed 0% and the Gemini 5-hour window stayed 100%; the Claude/GPT weekly went from 46% to 45%.

After the update to 1.5.28, `agy usage` shows the Gemini 5-hour window as `disabled` and the subagent is refused with 429, so image generation needs Gemini quota (the subagent always runs a Gemini model). The 1.5.23 run passing with the weekly quota at 0% was not reproduced.

Not verified: which image model `generate_image` uses (Nano Banana 3 is likely because of the transparent background, which Google says Nano Banana 3 is the first to produce), Windows, and any credit charge.
