// Descoberta dos modelos disponíveis nas contas conectadas, pelas CLIs oficiais e sem inferência.
// Cada conta tem uma cadeia de fontes, da mais estável para a menos estável:
// - Claude Code: handshake `initialize` do protocolo stream-json (o mesmo usado por supportedModels() do Agent SDK);
// - Codex: `codex app-server` → `model/list` + `modelProvider/capabilities/read` (métodos da superfície ESTÁVEL do
//   protocolo JSON-RPC que a extensão do VS Code e o app usam; schema publicado por `generate-json-schema`);
//   se falhar, `codex debug models` + `codex features list` (ferramenta de depuração, formato não contratual).
// Se todas as fontes de uma conta falharem, vale o último catálogo bom (marcado como desatualizado) e, por fim,
// `routing.candidates` da config. A resposta de cada fonte é validada: formato inesperado cai para a próxima.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DEFAULT_CONFIG, type DuoConfig, type Provider } from "../config.js";
import { readEffectiveCodexConfig } from "../permissions/codex-effective-config.js";
import { childEnv, codexConfiguredModel, defaultAuthPaths } from "../permissions/auth.js";
import { redact } from "../redact.js";
import { readJson, type Store, updateJsonLocked, writeJsonAtomic } from "../state/store.js";
import { parseCodexQuota, quotaStates, saveQuota, type QuotaState } from "../orchestration/quota.js";
import { parseVersion } from "./capabilities.js";
import { GEMINI_IMAGE_VERIFIED, isImageVerifiedAgy, type VerifiedAgy } from "./gemini.js";
import { extraUsage, tierOf } from "./tiers.js";
import { runQuick } from "./process.js";
import { classifyErrorText } from "./types.js";
import { resolveExecutable, type Resolved } from "./resolve.js";
import { agyChildEnv, agyConfigAbove, privateDir, chainStateDir, claimChainState, createPrivateHome, launcherFor, newProbeDir, privateProfileEnv, removeProbeDir, withMetadataProfile } from "../state/gemini-state.js";

/** Capacidades que uma subtarefa pode exigir. "code" = qualquer modelo de texto/código. */
export type Capability = "code" | "image_generation" | "computer_use";

export type ModelInfo = {
  provider: Provider;
  source?: "discovered" | "user-config";
  /** Identificador a passar em --model (ID resolvido no Claude, slug no Codex). */
  id: string;
  aliases: string[];
  displayName: string;
  description: string;
  efforts: string[];
  contextWindow: number | null;
  /** Sinais do próprio fornecedor (não são ranking nosso). */
  vendorRecommended: boolean;
  legacy: boolean;
  capabilities: Capability[];
  /** Modelo sucessor indicado pelo fornecedor e data de aposentadoria, quando informados. */
  upgradeTo?: string | null;
  retirementAt?: string | null;
};

export type SourceKind = "claude-initialize" | "codex-app-server" | "codex-debug-models" | "agy-models" | "none";

export type ProviderCatalog = {
  ok: boolean;
  source: string;
  sourceKind?: SourceKind;
  /** A fonte usada é uma superfície contratual/estável da CLI (false = fallback frágil). */
  stable?: boolean;
  quota?: QuotaState;
  /** Catálogo reaproveitado de uma descoberta anterior porque as fontes atuais falharam. */
  stale?: boolean;
  staleSince?: string;
  /** Fontes que falharam antes da usada (ou todas, quando ok=false). */
  attempts?: string[];
  error?: string;
  tools: string[];
  models: ModelInfo[];
};
export type Catalog = {
  discoveredAt: string;
  cliVersions: Record<Provider, string | null>;
  /** Descoberto dentro do sandbox do Codex (fonte estável indisponível ali): refeito ao rodar fora dele. */
  discoveredInSandbox?: boolean;
  providers: Record<Provider, ProviderCatalog>;
};

/** Fornecedor sem descoberta (ainda não implementada ou desligado). */
const NOT_DISCOVERED_ERROR = "sem descoberta";
export const NOT_DISCOVERED = (p: Provider): ProviderCatalog => ({ ok: false, source: p, sourceKind: "none", error: NOT_DISCOVERED_ERROR, tools: [], models: [] });

const TTL_MS = 6 * 60 * 60 * 1000;
/** Com fonte frágil, falha ou cache desatualizado, tenta de novo mais cedo. */
const DEGRADED_TTL_MS = 60 * 60 * 1000;
/** Último catálogo bom é aceito por até 30 dias; depois disso, só routing.candidates. */
const MAX_STALE_MS = 30 * 24 * 60 * 60 * 1000;
const LEGACY = /\b(older|legacy|deprecated)\b/i;
const CLIENT_INFO = { name: "duo-orchestrator", title: "ClaudeGPT - Duo Orchestrator by Fusic", version: "0.7.1" };

/** Processo rodando dentro do sandbox do Codex (ex.: `duo recommend` chamado pelo cérebro Codex). */
export function inCodexSandbox(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.CODEX_SANDBOX) || env.CODEX_SANDBOX_NETWORK_DISABLED === "1";
}

const errMsg = (e: unknown) => redact(e instanceof Error ? e.message : String(e));

export function parseClaudeInitialize(response: Record<string, unknown>): ModelInfo[] {
  if (!Array.isArray(response.models)) throw new Error("formato inesperado do initialize: falta models[]");
  const raw = response.models as Record<string, unknown>[];
  const byId = new Map<string, ModelInfo>();
  let recommended: string | null = null;
  for (const m of raw) {
    if (!m || typeof m !== "object") continue;
    const value = String(m.value ?? "");
    const id = String(m.resolvedModel ?? value);
    if (!id) continue;
    if (value === "default") {
      recommended = id; // "Default (recommended)" é a recomendação do próprio fornecedor
      continue;
    }
    const existing = byId.get(id);
    if (existing) {
      if (value && !existing.aliases.includes(value)) existing.aliases.push(value);
      continue;
    }
    const description = String(m.description ?? "");
    byId.set(id, {
      provider: "claude",
      id,
      aliases: value && value !== id ? [value] : [],
      displayName: String(m.displayName ?? id),
      description,
      efforts: Array.isArray(m.supportedEffortLevels) ? (m.supportedEffortLevels as unknown[]).map(String) : [],
      contextWindow: null,
      vendorRecommended: false,
      legacy: LEGACY.test(description),
      capabilities: ["code"],
    });
  }
  if (recommended && byId.has(recommended)) (byId.get(recommended) as ModelInfo).vendorRecommended = true;
  return [...byId.values()];
}

/** Valida uma página de `model/list` (app-server v2). Campos extras são ignorados; faltar um obrigatório é erro. */
export function validateModelListPage(result: unknown): { data: Record<string, unknown>[]; nextCursor: string | null } {
  const o = result as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || !Array.isArray(o.data)) throw new Error("formato inesperado de model/list: falta data[]");
  (o.data as unknown[]).forEach((m, i) => {
    const x = m as Record<string, unknown> | null;
    if (!x || typeof x !== "object") throw new Error(`formato inesperado de model/list: data[${i}] não é objeto`);
    for (const k of ["id", "displayName"]) if (typeof x[k] !== "string" || !x[k]) throw new Error(`formato inesperado de model/list: data[${i}].${k}`);
    for (const k of ["hidden", "isDefault"]) if (typeof x[k] !== "boolean") throw new Error(`formato inesperado de model/list: data[${i}].${k}`);
  });
  const nc = o.nextCursor;
  if (nc !== undefined && nc !== null && typeof nc !== "string") throw new Error("formato inesperado de model/list: nextCursor");
  return { data: o.data as Record<string, unknown>[], nextCursor: typeof nc === "string" && nc ? nc : null };
}

export function parseCodexAppServerModels(data: Record<string, unknown>[], tools: string[]): ModelInfo[] {
  return data
    .filter((m) => m.hidden !== true)
    .map((m) => {
      const slug = String(typeof m.model === "string" && m.model ? m.model : m.id);
      const description = String(m.description ?? "");
      const info = (m.upgradeInfo ?? null) as { model?: unknown; retirementAt?: unknown } | null;
      const upgradeTo = typeof info?.model === "string" ? info.model : typeof m.upgrade === "string" ? m.upgrade : null;
      const retirementAt = typeof info?.retirementAt === "number" ? new Date(info.retirementAt * 1000).toISOString() : null;
      return {
        provider: "codex" as const,
        id: slug,
        aliases: m.id !== slug ? [String(m.id)] : [],
        displayName: String(m.displayName),
        description,
        efforts: Array.isArray(m.supportedReasoningEfforts)
          ? (m.supportedReasoningEfforts as { reasoningEffort?: unknown }[]).map((x) => String(x?.reasoningEffort ?? x))
          : [],
        contextWindow: null,
        vendorRecommended: m.isDefault === true,
        // Sucessor declarado pelo fornecedor é o sinal tipado; a descrição é só complemento.
        legacy: upgradeTo !== null || LEGACY.test(description),
        // A geração de imagem no Codex é uma ferramenta do provedor, disponível para os modelos do agente.
        capabilities: tools.includes("image_generation") ? ["code", "image_generation"] : ["code"],
        upgradeTo,
        retirementAt,
      };
    });
}

const AGY_EFFORT = /-(low|medium|high|xhigh)$/;

/** Planejadores do agy: só gravam via exit_plan_mode, que passa a execução a outro modelo que o duo não autoriza. */
export const isAgyPlanner = (id: string): boolean => /^gemini-pro-orchestrator/.test(id);

/** Saída de `agy models` (id<TAB>nome). Só ids gemini-*; um ModelInfo por id completo (o esforço faz parte do id). */
export function parseAgyModels(text: string): ModelInfo[] {
  const out: ModelInfo[] = [];
  for (const line of text.split("\n")) {
    const [id, name] = line.split("\t");
    if (!id || !/^gemini-[a-z0-9.-]+$/.test(id.trim())) continue;
    const effort = AGY_EFFORT.exec(id.trim())?.[1];
    out.push({
      provider: "gemini", id: id.trim(), aliases: [], displayName: (name ?? id).trim(), description: "",
      efforts: effort ? [effort] : [], contextWindow: null, vendorRecommended: false, legacy: false, capabilities: ["code"],
    });
  }
  return out;
}

/** Variantes de esforço de um modelo base (só para seleção/exibição; a confirmação usa o id completo). */
export function geminiVariants(catalog: Catalog, base: string): { id: string; effort: string }[] {
  const order = ["low", "medium", "high", "xhigh"];
  return (catalog.providers.gemini?.models ?? [])
    .filter((m) => m.id.replace(AGY_EFFORT, "") === base && m.efforts[0])
    .map((m) => ({ id: m.id, effort: m.efforts[0] as string }))
    .sort((a, b) => order.indexOf(a.effort) - order.indexOf(b.effort));
}

export function geminiModelId(catalog: Catalog, base: string, effort: string): string | null {
  return geminiVariants(catalog, base).find((v) => v.effort === effort)?.id ?? null;
}

export function parseCodexModels(json: unknown, tools: string[]): ModelInfo[] {
  const models = (json as { models?: Record<string, unknown>[] } | null)?.models;
  if (!Array.isArray(models)) throw new Error("formato inesperado de debug models: falta models[]");
  const visible = models.filter((m) => m && typeof m.slug === "string" && m.visibility !== "hide");
  const topPriority = Math.min(...visible.map((m) => (typeof m.priority === "number" ? m.priority : Number.MAX_SAFE_INTEGER)));
  return visible.map((m) => {
    const description = String(m.description ?? "");
    return {
      provider: "codex" as const,
      id: String(m.slug),
      aliases: [],
      displayName: String(m.display_name ?? m.slug),
      description,
      efforts: Array.isArray(m.supported_reasoning_levels) ? (m.supported_reasoning_levels as { effort?: unknown }[]).map((x) => String(x.effort ?? x)) : [],
      contextWindow: typeof m.context_window === "number" ? m.context_window : null,
      vendorRecommended: m.priority === topPriority,
      legacy: LEGACY.test(description),
      capabilities: tools.includes("image_generation") ? ["code", "image_generation"] : ["code"],
    };
  });
}

export function parseCodexFeatures(text: string): string[] {
  const tools: string[] = [];
  for (const line of text.split("\n")) {
    const m = /^(\S+)\s+.*\s(true|false)\s*$/.exec(line.trim());
    if (m && m[2] === "true" && m[1] === "image_generation") tools.push("image_generation");
  }
  return tools;
}

/** Handshake initialize: abre a CLI em stream-json, pede a lista e fecha a entrada sem enviar mensagem (sem inferência). */
function claudeInitialize(resolved: Resolved & { ok: true }, env: NodeJS.ProcessEnv, cwd: string, timeoutMs = 30_000): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, reject) => {
    const args = [...resolved.prefixArgs, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--tools", "", "--setting-sources", "user", "--strict-mcp-config"];
    const child = spawn(resolved.command, args, { cwd, env, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    let buf = "";
    let done = false;
    const finish = (err: Error | null, value?: Record<string, unknown>) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdin.end();
      setTimeout(() => child.kill("SIGINT"), 3000).unref();
      if (err) reject(err);
      else resolvePromise(value as Record<string, unknown>);
    };
    const timer = setTimeout(() => finish(new Error("timeout no handshake initialize")), timeoutMs);
    child.on("error", (e) => finish(e));
    child.on("close", () => finish(new Error("CLI encerrou sem responder ao initialize")));
    child.stdin.on("error", () => undefined);
    child.stdout.on("data", (b: Buffer) => {
      buf += b.toString("utf8");
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          const ev = JSON.parse(line) as { type?: string; response?: { subtype?: string; response?: Record<string, unknown>; error?: string } };
          if (ev.type === "control_response") {
            if (ev.response?.subtype === "success" && ev.response.response) finish(null, ev.response.response);
            else finish(new Error(`initialize falhou: ${ev.response?.error ?? "resposta inesperada"}`));
          }
        } catch {
          /* linhas não JSON são ignoradas */
        }
      }
    });
    child.stdin.write(`${JSON.stringify({ type: "control_request", request_id: "duo-models", request: { subtype: "initialize" } })}\n`);
  });
}

type AppServerResult = { models: Record<string, unknown>[]; imageGeneration: boolean | null; capabilitiesError?: string; quotaRaw?: unknown };

/**
 * Cliente JSON-RPC mínimo do `codex app-server` (stdio, uma mensagem JSON por linha).
 * Só chama métodos de leitura; notificações (ex.: account/updated) são descartadas e nunca persistidas.
 */
function codexAppServer(resolved: Resolved & { ok: true }, env: NodeJS.ProcessEnv, cwd: string, timeoutMs = 20_000): Promise<AppServerResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(resolved.command, [...resolved.prefixArgs, "app-server"], { cwd, env, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let readable: AppServerResult | undefined;
    const pending = new Map<number, (msg: { result?: unknown; error?: { message?: string; code?: number } }) => void>();
    let nextId = 0;
    let buf = "";
    let stderr = "";
    let done = false;
    const finish = (err: Error | null, value?: AppServerResult) => {
      if (done) return;
      done = true;
      // A leitura opcional de cota nunca invalida o catálogo já obtido.
      if (err && readable) { err = null; value = readable; }
      clearTimeout(timer);
      pending.clear();
      child.stdin.end();
      child.kill("SIGTERM");
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 2000).unref();
      if (err) reject(err);
      else resolvePromise(value as AppServerResult);
    };
    const timer = setTimeout(() => finish(new Error(`sem resposta em ${timeoutMs / 1000}s`)), timeoutMs);
    child.on("error", (e) => finish(e));
    child.on("close", (code) => finish(new Error(`app-server encerrou (código ${code})${stderr.trim() ? `: ${stderr.trim().split("\n").at(-1)?.slice(0, 200)}` : ""}`)));
    child.stdin.on("error", () => undefined);
    child.stderr.on("data", (b: Buffer) => {
      stderr = (stderr + b.toString("utf8")).slice(-2000);
    });
    child.stdout.on("data", (b: Buffer) => {
      buf += b.toString("utf8");
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let msg: { id?: unknown; method?: unknown; result?: unknown; error?: { message?: string; code?: number } };
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        // Resposta = tem id e não tem method. Notificações e pedidos do servidor são ignorados.
        if (typeof msg.id === "number" && msg.method === undefined) {
          const cb = pending.get(msg.id);
          pending.delete(msg.id);
          cb?.(msg);
        }
      }
    });
    const call = (method: string, params?: Record<string, unknown>, optionalTimeout?: number) =>
      new Promise<unknown>((res, rej) => {
        const id = ++nextId;
        const timeout = optionalTimeout ? setTimeout(() => { pending.delete(id); res(null); }, optionalTimeout) : null;
        pending.set(id, (m) => { if (timeout) clearTimeout(timeout); return (m.error ? rej(new Error(`${method}: ${m.error.message ?? "erro"}${m.error.code !== undefined ? ` (${m.error.code})` : ""}`)) : res(m.result)); });
        child.stdin.write(`${JSON.stringify({ id, method, ...(params ? { params } : {}) })}\n`);
      });
    (async () => {
      await call("initialize", { clientInfo: CLIENT_INFO });
      child.stdin.write(`${JSON.stringify({ method: "initialized" })}\n`);
      const models: Record<string, unknown>[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 20; page++) {
        const r = validateModelListPage(await call("model/list", cursor ? { cursor } : {}));
        models.push(...r.data);
        cursor = r.nextCursor;
        if (!cursor) break;
      }
      if (!models.some((m) => m.hidden !== true)) throw new Error("model/list não devolveu nenhum modelo visível");
      let imageGeneration: boolean | null = null;
      let capabilitiesError: string | undefined;
      try {
        const caps = (await call("modelProvider/capabilities/read", {})) as { imageGeneration?: unknown } | null;
        if (typeof caps?.imageGeneration !== "boolean") throw new Error("formato inesperado: falta imageGeneration");
        imageGeneration = caps.imageGeneration;
      } catch (e) {
        capabilitiesError = errMsg(e);
      }
      // Read-only, optional: never consume reset credits or persist the raw response.
      readable = { models, imageGeneration, ...(capabilitiesError ? { capabilitiesError } : {}) };
      const quotaRaw = await call("account/rateLimits/read", undefined, Math.min(1000, timeoutMs / 4)).catch(() => null);
      finish(null, { models, imageGeneration, quotaRaw, ...(capabilitiesError ? { capabilitiesError } : {}) });
    })().catch((e: unknown) => finish(e instanceof Error ? e : new Error(String(e))));
  });
}

async function discoverClaude(cfg: DuoConfig, cwd: string, baseEnv: NodeJS.ProcessEnv, env: NodeJS.ProcessEnv): Promise<ProviderCatalog> {
  const claude = resolveExecutable("claude", cfg.executors.claude.command, baseEnv);
  if (!claude.ok) return { ok: false, source: "claude", sourceKind: "none", error: claude.reason, attempts: [`claude: ${claude.reason}`], tools: [], models: [] };
  try {
    const resp = await claudeInitialize(claude, env, cwd);
    // `account` (e-mail/organização) é descartado: nunca é persistido.
    const models = parseClaudeInitialize(resp);
    if (!models.length) throw new Error("initialize não devolveu modelos");
    return { ok: true, source: "claude initialize (protocolo do Agent SDK, supportedModels)", sourceKind: "claude-initialize", stable: true, attempts: [], tools: [], models };
  } catch (e) {
    const error = `claude initialize: ${errMsg(e)}`;
    return { ok: false, source: "claude", sourceKind: "none", error, attempts: [error], tools: [], models: [] };
  }
}

async function discoverCodex(cfg: DuoConfig, cwd: string, baseEnv: NodeJS.ProcessEnv, env: NodeJS.ProcessEnv, appServerTimeoutMs?: number): Promise<ProviderCatalog> {
  const codex = resolveExecutable("codex", cfg.executors.codex.command, baseEnv);
  if (!codex.ok) return { ok: false, source: "codex", sourceKind: "none", error: codex.reason, attempts: [`codex: ${codex.reason}`], tools: [], models: [] };
  const attempts: string[] = [];
  const featureTools = () => parseCodexFeatures(runQuick(codex.command, [...codex.prefixArgs, "features", "list"], { env, cwd, timeoutMs: 20_000 }).stdout);

  // 1) Fonte estável: app-server model/list + modelProvider/capabilities/read.
  //    Dentro do sandbox do Codex ela não roda: o app-server precisa gravar em ~/.codex (installation_id,
  //    tmp/arg0), que ali é somente leitura, e não há opção para mudar isso. Vai direto ao fallback.
  if (inCodexSandbox(baseEnv)) {
    attempts.push("app-server pulado: dentro do sandbox do Codex o ~/.codex é somente leitura (refeito fora do sandbox)");
  } else {
    try {
      const r = await codexAppServer(codex, env, cwd, appServerTimeoutMs);
      let tools: string[];
      if (r.imageGeneration !== null) tools = r.imageGeneration ? ["image_generation"] : [];
      else {
        attempts.push(`modelProvider/capabilities/read indisponível (${r.capabilitiesError}); ferramentas lidas de codex features list`);
        tools = featureTools();
      }
      const models = parseCodexAppServerModels(r.models, tools);
      const quota = parseCodexQuota(r.quotaRaw, models, cfg.routing.adaptive.quotaWarnPercent);
      return {
        ...(quota ? { quota } : {}),
        ok: true,
        source: "codex app-server model/list (protocolo estável usado pela extensão e pelo app)",
        sourceKind: "codex-app-server",
        stable: true,
        attempts,
        tools,
        models,
      };
    } catch (e) {
      attempts.push(`app-server model/list: ${errMsg(e)}`);
    }
  }

  // 2) Fallback frágil: ferramenta de depuração.
  const tools = featureTools();
  const r = runQuick(codex.command, [...codex.prefixArgs, "debug", "models"], { env, cwd, timeoutMs: 30_000 });
  try {
    const models = parseCodexModels(JSON.parse(r.stdout), tools);
    if (!models.length) throw new Error("nenhum modelo visível");
    return { ok: true, source: "codex debug models (fallback; formato não contratual)", sourceKind: "codex-debug-models", stable: false, attempts, tools, models };
  } catch (e) {
    attempts.push(`debug models: ${r.ok ? errMsg(e) : redact(r.error ?? (r.stderr.trim().slice(0, 200) || `código ${r.code}`))}`);
  }
  return { ok: false, source: "codex", sourceKind: "none", error: attempts.join(" | "), attempts, tools: [], models: [] };
}

/** Se as fontes atuais falharem, reaproveita o último catálogo bom da conta (até 30 dias), marcado como desatualizado. */
function withLastKnownGood(provider: Provider, fresh: ProviderCatalog, previous: Catalog | null): ProviderCatalog {
  if (fresh.ok) return fresh;
  const prev = previous?.providers?.[provider];
  if (!prev?.ok || !prev.models?.length) return fresh;
  const since = prev.staleSince ?? previous?.discoveredAt ?? "";
  if (!since || Date.now() - Date.parse(since) > MAX_STALE_MS) return fresh;
  return { ...prev, stale: true, staleSince: since, attempts: fresh.attempts ?? (fresh.error ? [fresh.error] : []), error: fresh.error };
}

/** agy models num HOME privado do projeto (nunca toca o ~/.gemini do usuário). Só roda com o gemini ligado. */
async function discoverGemini(cfg: DuoConfig, cwd: string, baseEnv: NodeJS.ProcessEnv, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Promise<ProviderCatalog> {
  if (!cfg.executors.gemini.enabled) return NOT_DISCOVERED("gemini");
  const resolved = resolveExecutable("agy", cfg.executors.gemini.command, baseEnv);
  if (!resolved.ok) return { ok: false, source: "agy models", sourceKind: "none", error: resolved.reason, tools: [], models: [] };
  let release: (() => void) | null = null;
  let r: ReturnType<typeof runQuick>;
  try {
    // Setup do HOME dentro do try: uma falha aqui derruba só o catálogo do gemini, nunca o Promise.all.
    const dir = chainStateDir(cwd, "catalog", baseEnv, platform);
    const { home } = createPrivateHome(dir, baseEnv, platform);
    release = claimChainState(dir);
    if (platform === "win32") {
      // Windows: perfil inteiro privado e uma pasta de trabalho nova e vazia a cada consulta, conferida contra config do
      // agy acima dela (o agy procura nas pastas acima). O script de um lançador relativo vira absoluto antes.
      const tmp = privateDir(home, "tmp"); // perfil do catálogo reutilizado: uma junção aqui viraria TEMP/TMP do agy
      // Pasta de trabalho na raiz de sondas (com dono): se a limpeza falhar, sweepProbeDirs a recolhe depois.
      const work = newProbeDir(baseEnv, "duo-agy-work-", platform);
      try {
        const found = agyConfigAbove(work, { env: baseEnv, platform });
        if (found && typeof found !== "string") throw Object.assign(new Error(found.reason), { code: found.reason });
        if (found) throw Object.assign(new Error("config do agy acima"), { code: `config do agy acima: ${basename(found)}` });
        // Mesma base do resolveExecutable (a pasta atual do duo) e do cliVersions: os dois usam o mesmo executável.
        const launch = launcherFor(resolved, cwd);
        r = runQuick(launch.command, [...launch.prefixArgs, "models"], { env: privateProfileEnv(baseEnv, { home, tmpDir: tmp }, platform).env, cwd: work, timeoutMs: 30_000, trace: { label: "catalog agy models", allowedRoots: [dir, work] } });
      } finally { removeProbeDir(work); }
    } else r = runQuick(resolved.command, [...resolved.prefixArgs, "models"], { env: agyChildEnv(baseEnv, { HOME: home }).env, cwd, timeoutMs: 30_000 });
  } catch (e) {
    const error = `HOME privado do catálogo indisponível (${(e as NodeJS.ErrnoException).code ?? "erro"})`;
    return { ok: false, source: "agy models", sourceKind: "none", error, attempts: [error], tools: [], models: [] };
  } finally { release?.(); }
  const models = r.ok ? parseAgyModels(r.stdout) : [];
  if (!models.length) {
    // Nunca grava o stderr cru (pode trazer conta ou URL): só a classe da falha.
    const kind = classifyErrorText(`${r.stderr}\n${r.error ?? ""}`);
    const error = r.ok ? "agy models sem modelos gemini-*" : `agy models falhou (${kind === "unknown" ? `código ${r.code ?? "?"}` : kind})`;
    return { ok: false, source: "agy models", sourceKind: "none", error, attempts: [error], tools: [], models: [] };
  }
  return { ok: true, source: "agy models", sourceKind: "agy-models", stable: true, tools: [], models };
}

/** Resposta inconclusiva ("unknown") nunca apaga uma cota esgotada confirmada antes do reset. */
function saveCodexQuota(store: Store, quota: QuotaState): void {
  if (quota.status === "unknown" && quotaStates(store).codex?.status === "exhausted") return;
  saveQuota(store, "codex", quota);
}

const QUOTA_RECHECK_MS = 10 * 60_000;
// Cobre a descoberta inteira do codex (config/read e app-server, features, debug models: até ~70 s).
const RECHECK_WAIT_MS = 120_000;
const recheckPath = (store: Store) => join(store.base, "codex-quota-recheck.json");
type Recheck = { at: string; pending?: boolean; owner?: string };

/**
 * Cota do Codex salva como esgotada: relê, no máximo a cada 10 min (contando as tentativas que falharam), sem gravar
 * o catálogo. Uma releitura por projeto: quem chega durante outra espera o resultado dela. Devolve true quando releu.
 */
export async function recheckCodexQuota(store: Store, cfg: DuoConfig, baseEnv: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const saved = quotaStates(store).codex;
  if (saved?.status !== "exhausted") return false;
  let mine = false, other = false;
  const now = Date.now();
  const owner = randomUUID();
  updateJsonLocked<Recheck>(recheckPath(store), (prev) => {
    if (prev?.pending && now - (Date.parse(prev.at) || 0) < RECHECK_WAIT_MS) { other = true; return prev; }
    const last = Math.max(Date.parse(saved.observedAt) || 0, prev && !prev.pending ? Date.parse(prev.at) || 0 : 0);
    if (now - last <= QUOTA_RECHECK_MS) return prev ?? { at: saved.observedAt };
    mine = true;
    return { at: new Date(now).toISOString(), pending: true, owner };
  });
  if (other) {
    while (readJson<Recheck>(recheckPath(store))?.pending && Date.now() - now < RECHECK_WAIT_MS) await new Promise((r) => setTimeout(r, 200));
    return false;
  }
  if (!mine) return false;
  try {
    const { env } = childEnv(baseEnv);
    const codex = await discoverCodex(cfg, store.projectRoot, baseEnv, env).catch(() => null);
    if (codex?.ok && codex.quota) saveCodexQuota(store, codex.quota);
  } finally {
    // Só a própria reserva: uma que outro processo tomou depois do prazo continua dele.
    updateJsonLocked<Recheck>(recheckPath(store), (prev) => (prev?.owner && prev.owner !== owner ? prev : { at: new Date(now).toISOString() }));
  }
  return true;
}

export async function discover(
  cfg: DuoConfig,
  cwd: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  previous: Catalog | null = null,
  opts: { appServerTimeoutMs?: number; cliVersions?: Catalog["cliVersions"]; platform?: NodeJS.Platform } = {},
): Promise<Catalog> {
  const { env } = childEnv(baseEnv);
  const platform = opts.platform ?? process.platform;
  const [claude, codex, gemini] = await Promise.all([discoverClaude(cfg, cwd, baseEnv, env), discoverCodex(cfg, cwd, baseEnv, env, opts.appServerTimeoutMs), discoverGemini(cfg, cwd, baseEnv, env, platform)]);
  return {
    discoveredAt: new Date().toISOString(),
    cliVersions: opts.cliVersions ?? cliVersions(cfg, baseEnv, platform, cwd),
    ...(inCodexSandbox(baseEnv) ? { discoveredInSandbox: true } : {}),
    providers: { claude: withLastKnownGood("claude", claude, previous), codex: withLastKnownGood("codex", codex, previous), gemini: withLastKnownGood("gemini", gemini, previous) },
  };
}

/** Versão instalada: usa a mesma execução curta e ambiente filtrado da detecção de caps. */
export function cliVersions(cfg: DuoConfig, baseEnv: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform, projectRoot: string = process.cwd()): Catalog["cliVersions"] {
  const { env } = childEnv(baseEnv);
  const versions: Catalog["cliVersions"] = { claude: null, codex: null, gemini: null };
  for (const p of ["claude", "codex"] as const) {
    const resolved = resolveExecutable(p, cfg.executors[p].command, baseEnv);
    if (!resolved.ok) continue;
    const r = runQuick(resolved.command, [...resolved.prefixArgs, "--version"], { env });
    versions[p] = r.ok ? parseVersion(r.stdout + r.stderr) : null;
  }
  // Gemini só quando ligado: ligar o executor ou trocar o agy (saída exata de --version) invalida o cache.
  if (cfg.executors.gemini.enabled) {
    const resolved = resolveExecutable("agy", cfg.executors.gemini.command, baseEnv);
    if (resolved.ok) {
      let r: ReturnType<typeof runQuick>;
      try {
        r = platform === "win32"
          ? withMetadataProfile(baseEnv, (e, cwd) => { const l = launcherFor(resolved, projectRoot); return runQuick(l.command, [...l.prefixArgs, "--version"], { env: e, cwd, trace: { label: "cliVersions agy --version", allowedRoots: [dirname(cwd)] } }); }, "win32")
          : (() => { const l = launcherFor(resolved, projectRoot); return runQuick(l.command, [...l.prefixArgs, "--version"], { env: agyChildEnv(baseEnv).env }); })();
      } catch { r = { ok: false, code: null, stdout: "", stderr: "" }; } // perfil de sondagem indisponível: versão desconhecida
      // Versão simples fica legível; qualquer outra saída (banner, conta) vira só um digest no models.json.
      const out = r.ok ? r.stdout.trim() : "";
      versions.gemini = !out ? null : /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.]+)?$/.test(out) ? out : `sha256:${createHash("sha256").update(out).digest("hex").slice(0, 16)}`;
    }
  }
  return versions;
}

/** Só lê model; configurações inválidas ou inacessíveis não impedem a descoberta. */
async function withUserModels(catalog: Catalog, cfg: DuoConfig, cwd: string, env: NodeJS.ProcessEnv): Promise<Catalog> {
  const out = structuredClone(catalog);
  const paths = defaultAuthPaths(cwd, env);
  const configured: { provider: Provider; id: string }[] = cfg.routing.extraModels.map((m) => {
    const colon = m.indexOf(":");
    return { provider: m.slice(0, colon) as Provider, id: m.slice(colon + 1) };
  });
  try {
    const effective = await readEffectiveCodexConfig({ cwd, env, ignoreUserConfig: cfg.executors.codex.ignoreUserConfig, resolved: resolveExecutable("codex", cfg.executors.codex.command, env) });
    const model = codexConfiguredModel(paths, env, cfg.executors.codex.ignoreUserConfig, effective);
    if (model) configured.push({ provider: "codex", id: model });
  } catch { /* config inacessível */ }
  try {
    const settings = JSON.parse(readFileSync(join(env.CLAUDE_CONFIG_DIR ?? join(paths.home, ".claude"), "settings.json"), "utf8").replace(/^\uFEFF/, "")) as { model?: unknown } | null;
    if (typeof settings?.model === "string") configured.push({ provider: "claude", id: settings.model });
  } catch { /* JSON inválido ou ausente */ }
  for (const pc of Object.values(out.providers)) {
    pc.models = pc.models.filter((m) => m.source !== "user-config").map((m) => ({ ...m, source: "discovered" }));
  }
  for (const { provider, id } of configured) {
    if (!/^[A-Za-z0-9._:\[\]-]{1,80}(?![\s\S])/.test(id) || findModel(out, provider, id)) continue;
    out.providers[provider].models.push({ provider, id, aliases: [], displayName: id, description: "", efforts: [], contextWindow: null, vendorRecommended: false, legacy: false, capabilities: ["code"], source: "user-config" });
  }
  return out;
}

/** A fase 2 pode forçar redescoberta após uma recusa de modelo. */
export function invalidateCatalog(store: Store): void {
  rmSync(catalogPath(store), { force: true });
}

export function catalogPath(store: Store): string {
  return join(store.base, "models.json");
}

/** 6 h com fontes estáveis; 1 h quando alguma conta usou fallback, falhou ou está com cache desatualizado. */
export function catalogTtlMs(c: Catalog): number {
  // Fornecedor nunca descoberto (gemini desligado) não degrada o cache dos demais.
  const degraded = Object.values(c.providers ?? {}).some((pc) => pc.error !== NOT_DISCOVERED_ERROR && (!pc.ok || pc.stale || pc.stable === false));
  return degraded ? DEGRADED_TTL_MS : TTL_MS;
}

/** Catálogo em cache (6 h, ou 1 h se degradado). `refresh` força nova descoberta. */
export async function loadCatalog(store: Store, cfg: DuoConfig, opts: { refresh?: boolean; env?: NodeJS.ProcessEnv; geminiImageVerified?: readonly VerifiedAgy[] } = {}): Promise<Catalog> {
  const cached = readJson<Catalog>(catalogPath(store));
  const isObj = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v);
  const valid = cached && typeof cached.discoveredAt === "string" && isObj(cached.providers) ? cached : null;
  // Cache da v0.4.0 não tem o gemini: mesma migração do cachedCatalog antes de qualquer uso. Cache sem versões
  // continua sem (e por isso nunca é reaproveitado).
  if (valid) {
    valid.providers.gemini ??= NOT_DISCOVERED("gemini");
    if (isObj(valid.cliVersions)) valid.cliVersions = Object.assign({ claude: null, codex: null, gemini: null }, valid.cliVersions);
  }
  const env = opts.env ?? process.env;
  const versions = cliVersions(cfg, env, process.platform, store.projectRoot);
  // Sem mapa de versões válido (ausente, lista, texto) o cache nunca é reaproveitado.
  const versionsMatch = !!valid && isObj(valid.cliVersions) && (["claude", "codex", "gemini"] as const).every((p) => (valid.cliVersions[p] ?? null) === versions[p]);
  const upgradeFromSandbox = Boolean(valid?.discoveredInSandbox) && !inCodexSandbox(env);
  if (!opts.refresh && valid && versionsMatch && !upgradeFromSandbox && Date.now() - Date.parse(valid.discoveredAt) < catalogTtlMs(valid)) return withGeminiImage(await withUserModels(valid, cfg, store.projectRoot, env), opts.geminiImageVerified);
  const fresh = await discover(cfg, store.projectRoot, env, valid, { cliVersions: versions });
  if (fresh.providers.codex.quota && !fresh.providers.codex.stale) saveCodexQuota(store, fresh.providers.codex.quota);
  writeJsonAtomic(catalogPath(store), fresh);
  return withGeminiImage(await withUserModels(fresh, cfg, store.projectRoot, env), opts.geminiImageVerified);
}

/**
 * Geração de imagem do Gemini: aplicada na leitura (não gravada no cache), pela versão do agy do catálogo e pela lista
 * de versões verificadas desta versão do duo; assim uma lista nova vale sem esperar o cache expirar.
 */
export function withGeminiImage(c: Catalog, list: readonly VerifiedAgy[] = GEMINI_IMAGE_VERIFIED, platform: NodeJS.Platform = process.platform): Catalog {
  const g = c.providers.gemini;
  if (!g?.ok || !isImageVerifiedAgy(c.cliVersions?.gemini ?? null, platform, list)) return c;
  return { ...c, providers: { ...c.providers, gemini: { ...g, tools: [...new Set([...g.tools, "image_generation"])], models: g.models.map((m) => ({ ...m, capabilities: [...new Set<Capability>([...m.capabilities, "image_generation"])] })) } } };
}

/** Último catálogo gravado, mesmo expirado (só para exibição, sem disparar descoberta). */
export function cachedCatalog(store: Store): Catalog | null {
  const c = readJson<Catalog>(catalogPath(store));
  if (!c || typeof c.discoveredAt !== "string" || !c.providers) return null;
  // Catálogos gravados antes da v0.5 não têm o gemini.
  c.providers.gemini ??= NOT_DISCOVERED("gemini");
  c.cliVersions = Object.assign({ claude: null, codex: null, gemini: null }, c.cliVersions);
  return withGeminiImage(c);
}

/**
 * Identidade de modelo, única para todo o duo. Sufixo de data (-20251001) não muda o modelo; variante entre
 * colchetes ([1m]) muda (tem cobrança própria) e é preservada. Alias de família sem versão ("opus", "sonnet")
 * não é uma identidade: só vale depois de resolvido pelo catálogo.
 */
export function modelKey(name: string): string {
  const n = name.trim().toLowerCase();
  const variant = /(\[[^\]]*\])$/.exec(n)?.[1] ?? "";
  const base = n.slice(0, n.length - variant.length).replace(/-\d{8}$/, "");
  return base + variant;
}

export const FAMILY_ALIAS = /^(opus|sonnet|haiku|fable)$/i;

export function findModel(catalog: Catalog, provider: Provider, name: string): ModelInfo | null {
  const n = name.trim().toLowerCase();
  const models = catalog.providers[provider]?.models ?? [];
  const exact = models.find((m) => m.id.toLowerCase() === n || m.aliases.some((a) => a.toLowerCase() === n));
  if (exact || FAMILY_ALIAS.test(n)) return exact ?? null;
  // ID com ou sem sufixo de data: mesma identidade (a variante [..] precisa coincidir).
  const key = modelKey(n);
  return models.find((m) => modelKey(m.id) === key) ?? null;
}

/**
 * Mesma identidade? Com catálogo, compara os IDs resolvidos. Sem catálogo (ou nome não resolvido), compara modelKey;
 * um alias de família não resolvido só casa quando `family: "loose"` (usado apenas para bloquear, nunca para autorizar).
 */
/**
 * O modelo informado pela execução corresponde ao pedido? Igual a sameModelIdentity estrita, com uma assimetria:
 * o cliente pode OMITIR a variante (o Claude Code remove "[1m]" antes da API e registra o nome servido), então um
 * relatório sem colchetes casa com o pedido "[1m]" do mesmo modelo; o relatório ACRESCENTAR uma variante não
 * pedida (ex.: pedido base, execução "[1m]") nunca casa: é outro modelo, com cobrança própria.
 */
export function reportedMatchesRequested(catalog: Catalog | null, provider: Provider, requested: string, reported: string): boolean {
  if (sameModelIdentity(catalog, provider, requested, reported, "strict")) return true;
  const resolve = (name: string) => (catalog && findModel(catalog, provider, name)?.id) ?? name;
  const req = modelKey(resolve(requested)), rep = modelKey(resolve(reported));
  return !rep.includes("[") && req.includes("[") && req.replace(/\[[^\]]*\]$/, "") === rep;
}

/**
 * Independência do cérebro: mesmo modelo base, ignorando variante de contexto ([1m]) e sufixo de data. Diferente
 * de sameModelIdentity (que separa variantes por causa da cobrança): aqui "Fable" e "Fable [1m]" são o mesmo modelo.
 * Alias de família não resolvido casa com qualquer modelo da família (na dúvida, bloqueia).
 */
export function sameBaseModel(catalog: Catalog | null, provider: Provider, a: string, b: string): boolean {
  const base = (name: string) => modelKey((catalog && findModel(catalog, provider, name)?.id) ?? name).replace(/\[[^\]]*\]$/, "");
  const ba = base(a), bb = base(b);
  if (ba === bb) return true;
  const inFamily = (alias: string, id: string) => FAMILY_ALIAS.test(alias) && new RegExp(`(^|-)${alias.toLowerCase()}(-|$)`).test(id);
  return inFamily(ba, bb) || inFamily(bb, ba);
}

export function sameModelIdentity(catalog: Catalog | null, provider: Provider, a: string, b: string, family: "strict" | "loose" = "strict"): boolean {
  const resolve = (name: string) => (catalog && findModel(catalog, provider, name)?.id) ?? name;
  const ra = resolve(a), rb = resolve(b);
  if (modelKey(ra) === modelKey(rb)) return true;
  if (family === "loose") {
    // Alias de família não resolvido casa com qualquer modelo base dessa família (nunca com variante paga).
    const inFamily = (alias: string, id: string) => FAMILY_ALIAS.test(alias) && !id.includes("[") && new RegExp(`(^|-)${alias.toLowerCase()}(-|$)`).test(modelKey(id));
    if (inFamily(ra, rb) || inFamily(rb, ra)) return true;
  }
  return false;
}

/** Resumo de uma linha da origem do catálogo de uma conta. */
export function describeSource(pc: ProviderCatalog): string {
  if (!pc.ok) return `indisponível: ${pc.error ?? "sem detalhes"}`;
  const kind =
    pc.sourceKind === "codex-app-server" ? "app-server model/list" : pc.sourceKind === "codex-debug-models" ? "debug models" : pc.sourceKind === "claude-initialize" ? "initialize" : pc.source;
  const quality = pc.stale ? `cache de ${pc.staleSince} — fontes atuais falharam` : pc.stable === false ? "fallback frágil" : "estável";
  return `${pc.models.length} modelos${pc.tools.length ? ` + ${pc.tools.join(", ")}` : ""} via ${kind} (${quality})`;
}

export function formatCatalog(c: Catalog, cfg: DuoConfig = DEFAULT_CONFIG): string {
  const lines = [`Modelos disponíveis nas contas conectadas (descoberto em ${c.discoveredAt}):`];
  for (const [p, pc] of Object.entries(c.providers)) {
    lines.push(`\n[${p}] ${pc.ok ? pc.source : `indisponível: ${pc.error}`}${pc.tools.length ? ` | ferramentas: ${pc.tools.join(", ")}` : ""}`);
    if (pc.stale) lines.push(`  aviso: catálogo desatualizado (de ${pc.staleSince}); as fontes atuais falharam. A ponte não bloqueia modelos fora desta lista.`);
    else if (pc.ok && pc.stable === false) lines.push("  aviso: fonte frágil (fallback); a fonte estável falhou ou não roda neste ambiente.");
    for (const a of pc.ok ? (pc.attempts ?? []) : []) lines.push(`  fonte que falhou: ${a}`);
    for (const m of pc.models) {
      const level = tierOf(m, cfg);
      const flags = [
        `nível ${level.tier}${level.presumed ? " (presumido)" : ""}`,
        `esforços: ${m.efforts.join(", ") || "não informados"}`,
        extraUsage(m) ? "uso extra" : "",
        m.source === "user-config" ? "(configurado pelo usuário; não listado pela CLI)" : "",
        m.vendorRecommended ? "recomendado pelo fornecedor" : "",
        m.legacy ? `legado${m.upgradeTo ? ` → ${m.upgradeTo}` : ""}${m.retirementAt ? `, aposentadoria ${m.retirementAt.slice(0, 10)}` : ""}` : "",
        m.capabilities.includes("image_generation") ? "gera imagem (ferramenta)" : "",
      ]
        .filter(Boolean)
        .join(", ");
      lines.push(`  ${m.id.padEnd(28)} ${m.displayName} — ${m.description}${flags ? ` [${flags}]` : ""}`);
    }
  }
  return lines.join("\n");
}

/**
 * Verificação de contrato sem inferência nem rede: gera o JSON Schema do protocolo do app-server
 * (`codex app-server generate-json-schema`, que exclui métodos experimentais) e confere que os métodos
 * e campos usados pela descoberta continuam na superfície estável. Detecta mudança antes de quebrar.
 */
export function checkCodexCatalogContract(command: string, prefixArgs: string[], env: NodeJS.ProcessEnv): { ok: boolean; problems: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "duo-codex-schema-"));
  try {
    const r = runQuick(command, [...prefixArgs, "app-server", "generate-json-schema", "--out", dir], { env, timeoutMs: 20_000 });
    if (!r.ok) return { ok: false, problems: [`generate-json-schema falhou: ${redact(r.error ?? (r.stderr.trim().split("\n").at(-1)?.slice(0, 200) || `código ${r.code}`))}`] };
    const problems: string[] = [];
    type Schema = { oneOf?: { properties?: { method?: { enum?: string[] } } }[]; required?: string[]; properties?: Record<string, unknown>; definitions?: Record<string, Schema> };
    const req = readJson<Schema>(join(dir, "ClientRequest.json"));
    const methods = new Set((req?.oneOf ?? []).flatMap((v) => v.properties?.method?.enum ?? []));
    for (const m of ["initialize", "model/list", "modelProvider/capabilities/read"]) if (!methods.has(m)) problems.push(`método ${m} fora da superfície estável`);
    const model = readJson<Schema>(join(dir, "v2", "ModelListResponse.json"))?.definitions?.Model;
    if (!model) problems.push("schema de model/list não encontrado (v2/ModelListResponse.json)");
    else {
      for (const k of ["id", "displayName", "hidden", "isDefault"]) if (!model.required?.includes(k)) problems.push(`Model.${k} deixou de ser obrigatório`);
      for (const k of ["model", "description", "supportedReasoningEfforts", "upgrade", "upgradeInfo"]) if (!(k in (model.properties ?? {}))) problems.push(`Model.${k} saiu do schema (informação opcional perdida)`);
    }
    const caps = readJson<Schema>(join(dir, "v2", "ModelProviderCapabilitiesReadResponse.json"));
    if (!caps?.required?.includes("imageGeneration")) problems.push("imageGeneration saiu de modelProvider/capabilities/read");
    return { ok: problems.length === 0, problems };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
