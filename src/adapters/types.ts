import type { DuoConfig, Provider } from "../config.js";
import type { DelegationRequest, ExecutorReport, TaskKind } from "../state/types.js";
import type { Capabilities } from "./capabilities.js";
import type { Resolved } from "./resolve.js";

export type InvocationInput = {
  resolved: Resolved & { ok: true };
  caps: Capabilities;
  cfg: DuoConfig;
  cwd: string;
  kind: TaskKind;
  prompt: string;
  /** Caminhos absolutos autorizados para escrita (vazio em tarefas de leitura). */
  writableAbs: { abs: string; isDir: boolean }[];
  denyGlobs: string[];
  acceptanceArgv: string[][];
  /** Capacidades exigidas (ex.: image_generation habilita a ferramenta no Codex). */
  needs: string[];
  apps?: string[];
  model: string | null;
  effort?: DelegationRequest["effort"] | null;
  resumeSessionId: string | null;
  artifactsDir: string;
  env: NodeJS.ProcessEnv;
  /** Só para o executor gemini: HOME privado da cadeia, TMPDIR da tentativa e perfil sandbox-exec (null fora do macOS). */
  gemini?: { privateHome: string; tmpDir: string; profilePath: string | null };
};

export type InvocationPlan = {
  command: string;
  args: string[];
  stdin: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  firstSignal: NodeJS.Signals;
  lastMessagePath: string | null;
  /** Restrições aplicadas pelo cliente (e não apenas pedidas no prompt), para registro honesto. */
  enforced: string[];
};

export type ErrorKind =
  | "auth"
  | "quota"
  /** Fornecedor sem capacidade para o modelo agora (passageiro; não é cota da conta). */
  | "capacity"
  | "model_unavailable"
  | "error_envelope"
  | "incomplete_stream"
  | "invalid_report"
  /** O executor parou numa ação negada pela contenção (gate ou sandbox) sem entregar relatório. */
  | "permission_denied"
  | "unknown";

/** Estado de limite informado pelo próprio cliente no stream (observado após a execução, não é pré-verificação). */
export type RateLimitObservation = {
  status: string | null;
  rateLimitType: string | null;
  resetsAt: string | null;
  overageStatus: string | null;
  overageDisabledReason: string | null;
  isUsingOverage: boolean | null;
};

export type ParsedOutcome = {
  sessionId: string | null;
  reportedModel: string | null;
  /** Todos os modelos com uso registrado pelo cliente (ex.: result.modelUsage do Claude), quando informado. */
  usedModels?: string[];
  /** Modelos que serviram o fluxo principal (respostas do assistente e alvos de fallback), em ordem, sem repetição. */
  mainModels?: string[];
  /** Gemini: modelos do subagente de imagem do agy (fixos pelo agy; fora da confirmação de modelo). */
  imageDriverModels?: string[];
  report: ExecutorReport | null;
  reportErrors: string[];
  errorKind: ErrorKind | null;
  errorMessage: string | null;
  usage: Record<string, number> | null;
  cacheSemantics: string;
  costUsd: number | null;
  numTurns: number | null;
  durationMs: number | null;
  events: { total: number; unknown: number; malformed: number };
  unknownTypes: string[];
  permissionDenials: number;
  rateLimit: RateLimitObservation | null;
  /** Avisos não fatais emitidos pelo cliente (ex.: orçamento de skills excedido, hook falhando). */
  warnings: string[];
};

export interface StreamParser {
  onLine(line: string): void;
  /** Modelo nativo já observado, disponível antes do término no Claude system/init. */
  observedModel?(): string | null;
  /** Gemini: ferramenta que rodou sem liberação do gate (o agy ≥1.5.25 libera quando o hook falha). Null = nada visto. */
  gateBreach?(nowMs: number, final?: boolean, cut?: boolean): string | null;
  /** stderrTail: fim do stderr (limitado), para classificar cota/login que só aparecem ali. */
  finish(lastMessage: string | null, stderrTail?: string): ParsedOutcome;
}

export interface ExecutorAdapter {
  readonly provider: Provider;
  plan(input: InvocationInput): InvocationPlan;
  parser(): StreamParser;
}

export function classifyErrorText(text: string): ErrorKind {
  if (/usage limit|rate.?limit|limit (reached|exceeded)|quota|too many requests|\b429\b|try again (at|in)|resets? (at|in)/i.test(text)) return "quota";
  if (/\bat capacity\b|overloaded|server_is_overloaded|\b529\b|temporarily unavailable|service unavailable|\b503\b/i.test(text)) return "capacity";
  if (/not logged in|please run \/login|login expired|unauthori[sz]ed|\b401\b|authentication|invalid api key|oauth/i.test(text)) return "auth";
  if (/model[^.\n]{0,80}(not found|not available|not supported|unsupported|does not exist|invalid|no access)|model_not_found|unknown model|does not support this model|claude_code_version_too_old|or newer is required/i.test(text)) return "model_unavailable";
  return "unknown";
}

/** Extrai JSON de uma mensagem final, tolerando cerca ```json. */
export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
  return JSON.parse(fenced ? (fenced[1] as string) : trimmed);
}

/** Campos numéricos de primeiro nível; sem lista, preserva o esquema nativo inteiro (ex.: campos novos como cache_write_input_tokens). */
export function numericFields(obj: unknown, keys?: string[]): Record<string, number> | null {
  if (typeof obj !== "object" || obj === null) return null;
  const out: Record<string, number> = {};
  for (const k of keys ?? Object.keys(obj)) {
    const v = (obj as Record<string, unknown>)[k];
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}
