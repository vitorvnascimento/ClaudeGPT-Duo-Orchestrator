#!/usr/bin/env node
// Gate da sonda generate_image: libera só generate_image; nega todo o resto. Registra a chamada inteira.
import { appendFileSync, readFileSync } from "node:fs";
const log = process.env.GATE_LOG;
const j = JSON.parse(readFileSync(0, "utf8"));
const name = j.toolCall?.name ?? "";
const decision = ["generate_image", "invoke_subagent"].includes(name) ? "allow" : "deny";
appendFileSync(log, JSON.stringify({ tool: name, args: j.toolCall?.args ?? null, modelName: j.modelName ?? null, keys: Object.keys(j), decision }) + "\n");
process.stdout.write(JSON.stringify({ decision, reason: "duo-gate" }));
