#!/usr/bin/env node
// Decisão do gate do Gemini, num processo filho do supervisor (gemini-gate-hook.ts): lê a chamada do agy no stdin,
// decide pela allowlist do duo, grava a linha do log e responde a decisão no stdout. Argumentos: allowlist e log.
// Toda E/S de disco fica aqui: se o disco travar, o supervisor mata este processo no prazo e responde a negação.
import { appendFileSync, readFileSync } from "node:fs";
import { decideToolCall, pathDigest, rawPathArgs, type GateDecision, type PersistedGateAllowlist } from "./gemini-gate.js";

const [allowPath = "", logPath = ""] = process.argv.slice(2);
let input: unknown = null;
let allow: PersistedGateAllowlist | null = null;
let out: GateDecision;
try {
  allow = JSON.parse(readFileSync(allowPath, "utf8")) as PersistedGateAllowlist;
  input = JSON.parse(readFileSync(0, "utf8"));
  out = decideToolCall(input, allow);
} catch (e) { out = { decision: "deny", reason: `duo-gate: erro: ${(e as Error).message}` }; }
try {
  const i = input as { toolCall?: { name?: unknown; args?: unknown }; modelName?: unknown; conversationId?: unknown; rootConversationId?: unknown; stepIdx?: unknown } | null;
  // Chamada de subagente: conversa diferente da raiz (o modelo dele não é o do executor).
  const sub = typeof i?.conversationId === "string" && typeof i?.rootConversationId === "string" && i.conversationId !== i.rootConversationId;
  const tool = typeof i?.toolCall?.name === "string" ? i.toolCall.name : null;
  const modelName = typeof i?.modelName === "string" ? i.modelName : null;
  const digests = allow?.nonce ? rawPathArgs(i?.toolCall?.args).map((raw) => pathDigest(allow?.nonce as string, raw)) : [];
  // A ponte confere cada passo do stream contra estas linhas: sem a linha, uma liberação não vale.
  if (logPath) appendFileSync(logPath, `${JSON.stringify({ tool, decision: out.decision, modelName, pathDigest: digests, sub, stepIdx: typeof i?.stepIdx === "number" ? i.stepIdx : null, conversationId: typeof i?.conversationId === "string" ? i.conversationId : null })}\n`);
} catch (e) {
  // Liberação sem registro a ponte trataria como quebra: melhor negar já.
  if (out.decision === "allow") out = { decision: "deny", reason: `duo-gate: log do gate indisponível: ${(e as Error).message}` };
}
process.stdout.write(JSON.stringify(out));
