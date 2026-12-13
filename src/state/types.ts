import type { CodexRolloutEvidence } from "../adapters/codex-rollout.js";
import type { ComputerUseEvidence } from "../adapters/computer-use-evidence.js";
import type { Effort, Tier } from "../adapters/tiers.js";
import type { BrainProvider, Policy, Provider } from "../config.js";

export type TaskState = "planned" | "approved" | "running" | "blocked" | "succeeded" | "failed" | "cancelled";
export type TaskKind = "implement" | "review" | "test" | "investigate" | "asset";

/** Tipos que podem escrever no escopo. */
export const WRITE_KINDS: readonly TaskKind[] = ["implement", "test", "asset"];
export const isWriteKind = (k: TaskKind): boolean => WRITE_KINDS.includes(k);
export type DelegationReason = "user_requested" | "clear_benefit" | "blocked_or_failure" | "second_opinion" | "cross_review";

export type DelegationRequest = {
  version: 1;
  runId?: string;
  taskKey?: string;
  brain: BrainProvider;
  executor: Provider;
  kind: TaskKind;
  objective: string;
  reason: DelegationReason;
  rationale: string;
  risk?: "low" | "medium" | "high";
  model?: string;
  complexity?: Tier;
  adaptive?: boolean;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  /** Modelo do próprio cérebro, quando conhecido (evita delegar ao mesmo modelo). */
  brainModel?: string;
  /** Capacidades exigidas pela subtarefa (ex.: image_generation). */
  needs?: ("code" | "image_generation" | "computer_use")[];
  apps?: string[];
  isolation?: "in-place" | "worktree";
  scope: { allowedPaths: string[] };
  constraints?: string[];
  context?: { interfaces?: string; decisions?: string[]; notes?: string };
  acceptance: { criteria: string[]; commands?: { name: string; argv: string[] }[] };
  limits?: { timeoutSec?: number };
};

export type ExecutorReport = {
  status: "completed" | "partial" | "blocked" | "failed";
  summary: string;
  filesChanged: string[];
  testsRun: { command: string; exitCode: number | null; passed: boolean }[];
  limitations: string[];
  blockedReason: string | null;
  appsUsed?: string[];
};

export type AcceptanceResult = {
  name: string;
  argv: string[];
  ran: boolean;
  exitCode: number | null;
  passed: boolean;
  durationMs: number;
  outputTail: string;
  skippedReason?: string;
};

/** Origem de cada métrica: nunca misturar medida nativa com estimativa. */
export type MetricSource = "native" | "local-estimate" | "local-measure" | "manual" | "unavailable";

export type TaskMetrics = {
  wallMs: number;
  promptBytes: number;
  promptTokensEstimate: { value: number; source: "local-estimate"; method: string };
  native: {
    source: MetricSource;
    provider: Provider;
    capturedAt: string;
    /** Uso no esquema do próprio cliente (sem conversão entre fornecedores). */
    usage: Record<string, number> | null;
    cacheSemantics: string;
    costUsdClientEstimate: number | null;
    numTurns: number | null;
    durationMs: number | null;
    /** Limite/uso extra informado pelo cliente durante a execução (observado depois, não verificado antes). */
    rateLimit: import("../adapters/types.js").RateLimitObservation | null;
  };
  events: { total: number; unknown: number; malformed: number; oversize: number };
};

export type Verification = {
  filesChangedActual: string[];
  filesChangedCount?: number;
  outOfScope: string[];
  deniedTouched: string[];
  claimsMismatch: string[];
  acceptance: AcceptanceResult[];
  staleBase: boolean;
  lockIntact: boolean;
  partialWork: boolean;
  diffPath: string | null;
  patchPath: string | null;
  /** SHA-256 dos bytes do patch gravado: o apply só integra esses bytes. */
  patchSha256?: string;
  /** Pastas que os destinos dos links do patch atravessam: o apply confere que nenhuma virou link no checkout. */
  patchLinkComponents?: string[];
  /** Arquivos de imagem válidos (assinatura binária conferida) produzidos no escopo. */
  images?: { path: string; format: string; bytes: number; width: number | null; height: number | null }[];
};

export type Selection = {
  chainId?: string;
  adaptive: boolean;
  tier: Tier;
  complexitySignals: string[];
  model: string | null;
  effort: string | null;
  reason: string[];
  attempt: number;
  attemptOf: string | null;
  chainRoot?: string;
  /** Somente leitura de auditorias antigas; novas tentativas guardam a cadeia em Chain. */
  origin?: { model: "explicit" | "auto"; effort: "explicit" | "auto" };
  fallbacks?: { from: { executor: Provider; model: string | null }; to: { executor: Provider; model: string | null }; reason: string; resetsAt: string | null }[];
  escalatedFrom?: { model: string | null; effort: string | null; reason: string };
};
export type ChainAttempt = {
  /** Ausente em registros antigos; hidratado a partir da auditoria da task. */
  invocations?: number;
  taskId: string;
  attempt: number;
  executor: Provider;
  model: string | null;
  effort: Effort | null;
  tier: Tier;
  reason: "initial" | "escalation" | "quota" | "capacity" | "resume";
  state: TaskState;
  /** Cooldown observado nesta tentativa, preservado mesmo sem o cache global. */
  capacityUntil?: string;
};
export type Chain = {
  rev?: number;
  version: 1;
  chainId: string;
  runId: string;
  taskKey: string | null;
  requestHash: string;
  originalRequestPath: string;
  snapshotExcludedPaths?: string[];
  floorTier: Tier;
  minTier: Tier;
  minEffort: Effort | null;
  origin: { model: "explicit" | "auto"; effort: "explicit" | "auto" };
  attempts: ChainAttempt[];
  status: "running" | "succeeded" | "failed" | "blocked" | "cancelled";
  latestTaskId: string;
  updatedAt: string;
  /** Reserva de execução, comparada e substituída por CAS. */
  owner: { pid: number; nonce: string; since?: string } | null;
};

export type Task = {
  selection?: Selection;
  taskId: string;
  runId: string;
  taskKey?: string;
  state: TaskState;
  history: { at: string; from: TaskState | null; to: TaskState; reason: string }[];
  createdAt: string;
  updatedAt: string;
  brain: BrainProvider;
  executor: Provider;
  kind: TaskKind;
  objective: string;
  reason: DelegationReason;
  rationale: string;
  risk: "low" | "medium" | "high";
  /** Modelo do cérebro informado no pedido (auditoria e regra de mesmo fornecedor). */
  brainModel?: string | null;
  /** Extensões de arquivo do escopo (ex.: "ts", "py"): usadas para comparar tarefas no roteador. */
  tags: string[];
  needs: ("code" | "image_generation" | "computer_use")[];
  apps?: string[];
  isolation: "in-place" | "worktree";
  scope: string[];
  constraints: string[];
  acceptanceCriteria: string[];
  acceptanceCommands: { name: string; argv: string[] }[];
  requestHash: string;
  base: { head: string | null; snapshot: string | null; dirtyInScope: string[]; hashes: Record<string, string | null> } | null;
  model: { requested: string | null; reported: string | null; reportedSource: MetricSource; reportedVia?: string };
  /** Provas pós-execução registradas pelo próprio cliente (ex.: rollout do Codex) e origem das imagens. */
  evidence?: {
    codex?: CodexRolloutEvidence | null;
    computerUse?: ComputerUseEvidence;
    images?: { path: string; sha256: string; generatedByExecutorTool: boolean }[];
    /** Imagem do subagente image-generator do agy, colocada pela ponte no alvo da tarefa (o agy não informa o modelo). */
    geminiImage?: { source: "agy generate_image"; sha256: string; bytes: number; candidates: number; replacedSha256: string | null; imageModel: null };
    /** Imagem gerada que a ponte não conseguiu colocar: a retomada reusa (mesmos bytes) em vez de gastar cota de novo. */
    geminiImagePending?: { path: string; sha256: string };
    /** Esta tentativa gerou imagem em outro formato que o do alvo: a tarefa falha com esta mensagem (sem reusar imagem anterior). */
    geminiImageFormatMismatch?: string;
  };
  effort?: { requested: string | null };
  native: { sessionId: string | null };
  /** Executor gemini: HOME privado da cadeia (fora do .duo/); apagado quando a cadeia termina. */
  geminiStateDir?: string;
  geminiChainId?: string;
  /** childExited: o fim do executor já foi visto; o PID fica só como prova para a conferência e nunca é sinalizado.
   * leaderExited (Windows): o processo principal saiu, mas descendentes podem seguir; o PID nunca é sinalizado (pode
   * voltar a outro processo), e a conferência continua tratando o executor como talvez vivo. */
  pids: { bridge: number | null; child: number | null; childExited?: boolean; leaderExited?: boolean };
  invocations: number;
  artifactsDir: string;
  worktree: string | null;
  worktreeLinks?: string[];
  /** Identidade (dev:ino) da worktree descartável na criação: a retomada só escreve nela se ainda for a mesma pasta. */
  worktreeId?: string;
  applied: boolean;
  /** Quando o patch foi aplicado (janela da conferência pós-tarefa de outras tentativas). */
  appliedAt?: string;
  /** Executor gemini no Windows: conferência pós-tarefa do checkout e das configs reais (só avisa). */
  drift?: TaskDrift;
  /** Conferências de tentativas anteriores (retomadas) ainda não resolvidas: o apply também pede --ack-drift por elas. */
  driftHistory?: TaskDrift[];
  executorReport: ExecutorReport | null;
  verification: Verification | null;
  metrics: TaskMetrics | null;
  outcome: string | null;
  blockedReason?: { kind: "app_permission"; app: string };
  limitations: string[];
  retryOf?: string;
  accepted?: { at: string; accepted: boolean; note: string };
};

export type TaskDrift = {
  attemptId: string;
  /** pending: o executor ainda não teve o fim confirmado; nunca vira complete sem a comparação */
  status: "pending" | "complete";
  changed: string[];
  appliedNotes: { path: string; taskId: string }[];
  hiddenUnchecked: string[];
  unverified: string[];
  incomplete: boolean;
  /** motivos de uma conferência incompleta (os primeiros; o último item conta o resto) */
  errors?: string[];
};

export type Run = {
  rev?: number;
  runId: string;
  brain: BrainProvider;
  policy: Policy;
  createdAt: string;
  updatedAt: string;
  cancelled: boolean;
  invocations: number;
  taskIds: string[];
  decisions: { at: string; taskId?: string; kind: "accepted" | "rejected" | "note"; text: string }[];
  nextStep: string | null;
};
