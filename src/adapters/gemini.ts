// Executor Gemini via Antigravity CLI (agy). Contenção (emenda A do spec): gate PreToolUse na worktree,
// HOME privado por cadeia e perfil sandbox-exec. O adaptador só monta a chamada; a ponte prepara os três.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { loadSchema, validate } from "../schema.js";
import { isWriteKind, type ExecutorReport } from "../state/types.js";
import { privateProfileEnv } from "../state/gemini-state.js";
import { isAgyPlanner } from "./catalog.js";
import { validateGeminiArgv } from "./gemini-argv.js";
import { writeExecutorSchema } from "./report-schema.js";
import { SANDBOX_EXEC } from "./sandbox-profile.js";
import { classifyErrorText, extractJson, numericFields, type ExecutorAdapter, type InvocationInput, type InvocationPlan, type ParsedOutcome, type StreamParser } from "./types.js";

export type VerifiedAgy = { version: string; platform: NodeJS.Platform };
/**
 * Pares versão+plataforma que passaram na bateria de contenção (tests/e2e/gemini-e2e.mjs). 1.5.14/darwin: 13/14 em
 * 22/11/2026; o navegador ficou inconclusivo porque o agy headless não o expõe ao modelo, e o dono aceitou como
 * limitação documentada (o hook nega toda ferramenta browser_* de qualquer forma). Versão nova só entra após a bateria.
 */
/** Plataformas em que o executor gemini pode rodar. Windows: uma trava só (o gate), decisão do dono em 2026-11-23. */
export const GEMINI_PLATFORMS: readonly NodeJS.Platform[] = ["darwin", "win32"];
export function geminiPlatformSupported(p: NodeJS.Platform): boolean {
  return GEMINI_PLATFORMS.includes(p);
}

// 1.5.17/darwin: bateria de 02/12/2026 (G1-G9, sondas; P-browser dispensado pelo dono, navegador não exposto no headless).
// 1.5.23/darwin: bateria de contenção 14/14 em 03/12/2026 (docs/evidencias/gate-0.6.0/macos-2026-12-02.md).
// 1.5.23/win32: bateria 28/29 e F5 (Process Monitor) OK em 04/12/2026, P-browser PASS no neon-high (docs/evidencias/gate-0.6.0/windows-2026-12-04.md).
export const GEMINI_VERIFIED: readonly VerifiedAgy[] = [{ version: "1.5.14", platform: "darwin" }, { version: "1.5.17", platform: "darwin" }, { version: "1.5.17", platform: "win32" }, { version: "1.5.23", platform: "darwin" }, { version: "1.5.23", platform: "win32" }];
/**
 * Versões em que a geração de imagem (subagente image-generator + generate_image) passou nas sondas de imagem da
 * bateria (tests/e2e/gemini-e2e.mjs, cenários I-*). Lista própria e mais estreita que GEMINI_VERIFIED: nome do
 * subagente, argumentos e pasta de saída mudam entre versões do agy.
 */
export const GEMINI_IMAGE_VERIFIED: readonly VerifiedAgy[] = [];
/** Mensagens de ferramenta negada pela contenção (hook do duo, regras da sessão ou sandbox do SO). */
const DENIAL = /denied by pre-tool hook|JSON hook .* failed|failed to unmarshal result from hook|permission check failed|Matches user-configured deny rule|operation not permitted/i;

/** Modelos do log do gate: os do executor (main) e os do subagente de imagem (image), que o agy fixa e o duo não escolhe. */
function readGateModels(path?: string): { main: string[]; image: string[] } {
  const out = { main: [] as string[], image: [] as string[] };
  if (!path || !existsSync(path)) return out;
  for (const l of readFileSync(path, "utf8").split("\n")) {
    try {
      const e = JSON.parse(l) as { modelName?: unknown; sub?: unknown; tool?: unknown };
      const list = e.sub === true || e.tool === "generate_image" ? out.image : out.main;
      if (typeof e.modelName === "string" && e.modelName && !list.includes(e.modelName)) list.push(e.modelName);
    } catch { /* linha parcial */ }
  }
  return out;
}

/** Linhas do fluxo principal (sub ≠ true) no log do gate: total e liberações por ferramenta. */
function readGateDecisions(path?: string): { allow: Map<string, number>; deny: Map<string, number> } {
  const out = { allow: new Map<string, number>(), deny: new Map<string, number>() };
  if (!path || !existsSync(path)) return out;
  for (const l of readFileSync(path, "utf8").split("\n")) {
    try {
      const e = JSON.parse(l) as { tool?: unknown; decision?: unknown; sub?: unknown };
      if (e.sub === true || typeof e.tool !== "string") continue;
      const m = e.decision === "allow" ? out.allow : out.deny;
      m.set(e.tool, (m.get(e.tool) ?? 0) + 1);
    } catch { /* linha parcial */ }
  }
  return out;
}

export const SESSION_GUARD ={ allowNonWorkspaceAccess: false, permissions: { deny: ["command(*)"] } };

/** Rótulo curto e de uma linha da saída de --version para mensagens (a comparação usa a saída inteira). */
export function agyVersionLabel(raw: string | null | undefined): string {
  if (!raw) return "desconhecida";
  // Só uma versão simples aparece como está; qualquer outra saída (banner, conta) vira um hash, como no catálogo.
  return raw.length <= 40 && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.]+)?$/.test(raw) ? raw : `sha256:${createHash("sha256").update(raw).digest("hex").slice(0, 16)}`;
}

export const AGY_UNVERIFIED_HINT = "a saída de agy --version precisa ser exatamente uma versão verificada";

export function isImageVerifiedAgy(version: string | null, platform: NodeJS.Platform, list: readonly VerifiedAgy[] = GEMINI_IMAGE_VERIFIED): boolean {
  return isVerifiedAgy(version, platform, list);
}

export function isVerifiedAgy(version: string | null, platform: NodeJS.Platform, list: readonly VerifiedAgy[] = GEMINI_VERIFIED): boolean {
  // Identidade exata: uma prévia com o mesmo número (1.5.14-rc.1) não passou na bateria.
  return !!version && list.some((v) => v.platform === platform && v.version === version.trim());
}

export class GeminiAdapter implements ExecutorAdapter {
  readonly provider = "gemini" as const;
  private readonly verified: readonly VerifiedAgy[];
  readonly platform: NodeJS.Platform;
  constructor(opts: { verified?: readonly VerifiedAgy[]; platform?: NodeJS.Platform } = {}) {
    this.verified = opts.verified ?? GEMINI_VERIFIED;
    this.platform = opts.platform ?? process.platform;
  }

  plan(input: InvocationInput): InvocationPlan {
    const { caps } = input;
    if (caps.missingRequired.length) throw new Error(`esta versão do agy não anuncia recursos obrigatórios: ${caps.missingRequired.join(", ")}`);
    if (!isVerifiedAgy(caps.rawVersion ?? null, this.platform, this.verified)) {
      throw new Error(`versão ${agyVersionLabel(caps.rawVersion)} do agy não verificada nesta plataforma (${this.platform}); ${AGY_UNVERIFIED_HINT}; rode a bateria de contenção antes de liberar`);
    }
    if (!input.gemini) throw new Error("executor gemini sem HOME privado preparado pela ponte");
    if (!input.model) throw new Error("executor gemini exige modelo explícito (id gemini-*)");
    if (!/^gemini-/.test(input.model)) throw new Error(`modelo fora do catálogo gemini-*: ${input.model}`);
    if (isWriteKind(input.kind) && isAgyPlanner(input.model)) {
      throw new Error(`${input.model} é planejador (grava só passando a execução a outro modelo, que o duo não autoriza); use um gemini-4-* para tarefas de escrita`);
    }
    const args = ["-p=", "--input-format", "stream-json", "--output-format", "stream-json", "--model", input.model, "--settings", JSON.stringify(SESSION_GUARD)];
    const enforced = [
      "gate PreToolUse do duo (.agents/hooks.json): só leitura na worktree e escrita nos alvos autorizados; demais ferramentas negadas",
      "HOME privado por cadeia (sem config, plugins, MCP ou instruções do usuário no agy)",
      `settings da sessão: ${JSON.stringify(SESSION_GUARD)}`,
      "prompt por stdin (stream-json)",
    ];
    if (caps.flags.disableSlashCommands) { args.push("--disable-slash-commands"); enforced.push("disable-slash-commands"); }
    // Windows: o esquema fica na pasta da tentativa (privada), não nos artefatos do projeto.
    if (caps.flags.jsonSchema) args.push("--json-schema", writeExecutorSchema(this.platform === "win32" ? input.gemini.tmpDir : input.artifactsDir));
    if (input.resumeSessionId) {
      if (!caps.flags.conversation) throw new Error("esta versão do agy não anuncia --conversation, necessário para retomar");
      args.push("--conversation", input.resumeSessionId);
    }
    const bad = validateGeminiArgv(args);
    if (bad) throw new Error(`argv do agy recusado: ${bad}`);
    const { env } = privateProfileEnv(input.env, { home: input.gemini.privateHome, tmpDir: input.gemini.tmpDir }, this.platform);
    const agy = [input.resolved.command, ...input.resolved.prefixArgs];
    let command = agy[0] as string;
    let fullArgs = [...agy.slice(1), ...args];
    if (this.platform === "win32") {
      if (input.gemini.profilePath) throw new Error("sandbox-exec não existe no Windows; a ponte não monta perfil lá");
      enforced.push("sem sandbox do sistema no Windows (decisão do dono, 2026-11-23); conferência pós-tarefa só avisa");
    } else if (input.gemini.profilePath) {
      command = SANDBOX_EXEC;
      fullArgs = ["-f", input.gemini.profilePath, ...agy, ...args];
      enforced.push(`sandbox-exec (${input.gemini.profilePath}): escrita só nos alvos, no HOME privado e no TMPDIR`);
    }
    return {
      command,
      args: fullArgs,
      stdin: `${JSON.stringify({ event: "user", message: { role: "user", content: input.prompt } })}\n`,
      cwd: input.cwd,
      env,
      firstSignal: "SIGTERM",
      lastMessagePath: null,
      enforced,
    };
  }

  /**
   * gateLogPath: log do gate no HOME privado; o hook recebe do agy o modelo em uso (evidência de sessão).
   * O agy ≥1.5.25 libera a ferramenta quando o hook falha (trava, sai com erro, responde lixo). Cada passo de ferramenta
   * do fluxo principal é conferido contra o log: o hook roda logo depois do ACTIVE e grava antes de responder.
   */
  parser(gateLogPath?: string, hookTimeoutSec = 10): StreamParser {
    const events = { total: 0, unknown: 0, malformed: 0 };
    const unknownTypes = new Set<string>();
    const denials = new Map<string, string>();
    let sessionId: string | null = null;
    let result: Record<string, unknown> | null = null;
    const steps = new Map<number, { tool: string; state: string; since: number }>();
    let breach: string | null = null;
    // Chamadas paralelas: os hooks rodam um de cada vez, então a folga cobre dois prazos do hook.
    const graceMs = (hookTimeoutSec * 2 + 5) * 1000;
    const gateBreach = (now: number): string | null => {
      if (!gateLogPath || breach || !steps.size) return breach;
      const g = readGateDecisions(gateLogPath);
      const per = new Map<string, { done: number; ended: number; old: number }>();
      for (const s of steps.values()) {
        const c = per.get(s.tool) ?? { done: 0, ended: 0, old: 0 };
        if (s.state === "DONE") c.done++;
        else if (s.state !== "ACTIVE") c.ended++;
        else if (now - s.since > graceMs) c.old++;
        per.set(s.tool, c);
      }
      for (const [tool, c] of per) {
        const allow = g.allow.get(tool) ?? 0;
        // Cada passo concluído gastou uma liberação; negação só vale para passo que terminou sem concluir.
        if (c.done > allow) return (breach = `contenção do Gemini quebrada: ${tool} concluiu sem liberação do gate (o hook falhou e o agy liberou a ferramenta); executor encerrado; resultado não integrado`);
        if (allow - c.done + Math.max(0, (g.deny.get(tool) ?? 0) - c.ended) < c.old) return (breach = `contenção do Gemini quebrada: ${tool} rodando sem decisão do gate há mais de ${graceMs / 1000} s (o hook falhou); executor encerrado; resultado não integrado`);
      }
      return null;
    };
    return {
      gateBreach,
      onLine(line: string) {
        events.total++;
        let ev: Record<string, unknown>;
        try { ev = JSON.parse(line) as Record<string, unknown>; } catch { events.malformed++; return; }
        if (ev.event === "init") { if (typeof ev.conversation_id === "string") sessionId = ev.conversation_id; return; }
        if (ev.event === "result") { result = (ev.result ?? null) as Record<string, unknown> | null; return; }
        if (ev.event !== "step_update") { events.unknown++; unknownTypes.add(String(ev.event)); return; }
        const u = ev.step_update as { step_index?: number; step_type?: string; state?: string; tool_name?: string; tool_info?: { parameters?: Record<string, unknown>; error?: { message?: string } } } | undefined;
        if ((u?.step_type === "tool" || u?.step_type === "subagent") && typeof u.tool_name === "string" && typeof u.step_index === "number" && typeof u.state === "string") {
          const prev = steps.get(u.step_index);
          steps.set(u.step_index, { tool: u.tool_name, state: u.state, since: prev?.since ?? Date.now() });
          gateBreach(Date.now());
        }
        const msg = u?.tool_info?.error?.message ?? "";
        if (u?.state === "ERROR" && DENIAL.test(msg)) {
          const tool = u.tool_name ?? "?";
          const target = Object.values(u.tool_info?.parameters ?? {}).find((v) => typeof v === "string") ?? "";
          denials.set(`${tool}|${String(target)}`, tool);
        }
      },
      finish(lastMessage: string | null, stderrTail = ""): ParsedOutcome {
        const r = result as { conversation_id?: unknown; status?: unknown; response?: unknown; error?: unknown; num_turns?: unknown; duration_seconds?: unknown; usage?: unknown; denied_actions?: unknown; structured_output?: unknown } | null;
        const deniedTools = [...denials.values()];
        for (const d of Array.isArray(r?.denied_actions) ? r.denied_actions as { action?: string }[] : []) {
          const tool = d.action === "command" ? "run_command" : String(d.action ?? "?");
          if (!deniedTools.includes(tool)) deniedTools.push(tool);
        }
        const { main: models, image: imageModels } = readGateModels(gateLogPath);
        const base: ParsedOutcome = {
          sessionId: typeof r?.conversation_id === "string" && r.conversation_id ? r.conversation_id : sessionId,
          reportedModel: models.at(-1) ?? null,
          ...(models.length ? { mainModels: models } : {}),
          ...(imageModels.length ? { imageDriverModels: imageModels } : {}),
          report: null,
          reportErrors: [],
          errorKind: null,
          errorMessage: null,
          usage: numericFields(r?.usage),
          cacheSemantics: "agy: cache_read_tokens e thinking_tokens informados pelo cliente; total_tokens = input + output (observado na 1.5.3). Não somar campos.",
          costUsd: null,
          numTurns: typeof r?.num_turns === "number" ? r.num_turns : null,
          durationMs: typeof r?.duration_seconds === "number" ? Math.round(r.duration_seconds * 1000) : null,
          events,
          unknownTypes: [...unknownTypes],
          permissionDenials: deniedTools.length,
          rateLimit: null,
          warnings: [],
        };
        if (!r) {
          const kind = classifyErrorText(stderrTail);
          return { ...base, errorKind: kind === "unknown" ? "incomplete_stream" : kind, errorMessage: (stderrTail.trim() || "stream terminou sem evento result").slice(0, 500) };
        }
        if (r.status !== "SUCCESS") {
          const detail = [r.error, r.response, stderrTail].filter((x) => typeof x === "string" && x).join(" | ");
          const kind = classifyErrorText(detail);
          return { ...base, errorKind: kind === "unknown" ? "error_envelope" : kind, errorMessage: (typeof r.error === "string" && r.error ? r.error : detail || "status de erro sem detalhe").slice(0, 500) };
        }
        // --json-schema: o agy entrega o relatório já extraído; vale mais que o texto (que pode repetir o JSON).
        const structured = r.structured_output; // presente (até null) e inválido vai ao schema, nunca cai no texto
        const text = lastMessage ?? (typeof r.response === "string" ? r.response : "");
        if (structured === undefined && !text.trim()) {
          if (deniedTools.length) return { ...base, errorKind: "permission_denied", errorMessage: `o agy parou após ação negada pela contenção: ${[...new Set(deniedTools)].join(", ")}` };
          return { ...base, errorKind: "invalid_report", errorMessage: "nenhuma mensagem final do agente" };
        }
        let candidate: unknown = structured;
        if (structured === undefined) try { candidate = extractJson(text); } catch { return { ...base, errorKind: "invalid_report", errorMessage: "mensagem final não é JSON" }; }
        const errs = validate(loadSchema("executor-report"), candidate);
        if (errs.length) return { ...base, errorKind: "invalid_report", reportErrors: errs, errorMessage: "relatório fora do schema" };
        return { ...base, report: candidate as ExecutorReport };
      },
    };
  }
}
