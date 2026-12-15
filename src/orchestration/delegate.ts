// Fluxo determinístico de uma delegação: valida, aplica restrições, aciona a CLI do executor,
// verifica o resultado de forma independente e registra estado e métricas. Não é um segundo cérebro.
import { gateAllows } from "../adapters/gemini-gate-audit.js";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, closeSync, constants as fsConstants, cpSync, fchmodSync, openSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { AGY_FLAGS, CODEX_EXEC_FLAGS, CLAUDE_FLAGS, probe, probeAgy, type Capabilities } from "../adapters/capabilities.js";
import { findModel, loadCatalog, modelKey, recheckCodexQuota, reportedMatchesRequested, sameBaseModel, sameModelIdentity, type Catalog, type ModelInfo } from "../adapters/catalog.js";
import { collectCodexEvidence, readRolloutEvidence, sha256File } from "../adapters/codex-rollout.js";
import { canonicalAppId, ComputerUseCollector, sanitizeComputerUseLine } from "../adapters/computer-use-evidence.js";
import { ClaudeAdapter } from "../adapters/claude.js";
import { CodexAdapter } from "../adapters/codex.js";
import { isPidTreeAlive, runProcess } from "../adapters/process.js";
import { resolveExecutable } from "../adapters/resolve.js";
import { sanitizeEventLine } from "../adapters/sanitize.js";
import type { ExecutorAdapter, InvocationPlan, ParsedOutcome, StreamParser } from "../adapters/types.js";
import { GeminiAdapter, GEMINI_IMAGE_VERIFIED, geminiPlatformSupported, isImageVerifiedAgy, isVerifiedAgy, type VerifiedAgy, agyVersionLabel, AGY_UNVERIFIED_HINT } from "../adapters/gemini.js";
import { alternateProviders, geminiImageTargetOk, pickAlternate } from "./alternates.js";
import { resolveGeminiTargets, writeGateFiles } from "../adapters/gemini-gate.js";
import { buildProfile, probeSandbox, unsupportedDenyGlob } from "../adapters/sandbox-profile.js";
import { geminiAuthPreflight, geminiParentEnvProblem, geminiUsageProbe } from "../permissions/gemini-auth.js";
import { agyConfigProblem, projectAgyConfigProblem, attemptTmpDir, chainStateDir, readRegularBounded, claimChainState, CODEIUM_CONFIG_NAMES, assertNoPrivateMcp, createPrivateHome, launcherFor, launcherIdentity, replaceFile, sweepStaleAttempts } from "../state/gemini-state.js";
import { ConfigError, loadConfig, type DuoConfig, type Provider } from "../config.js";
import { captureState, diffAgainstSnapshot, diffStates, dirtyPaths, git, hashPath, headCommit, inheritedConfigRefusal, linkIntoWorktree, noHooks, worktreeSnapshot, repoRoot, snapshotFiles, isLinkedWorktree, worktreeAdd, worktreePatch, type TreeState } from "../git.js";
import { duoDir } from "../paths.js";
import { readEffectiveCodexConfig } from "../permissions/codex-effective-config.js";
import { computerUseBlockReason } from "../permissions/computer-use.js";
import { authBlockReason, checkAuth, childEnv, codexConfiguredModel, defaultAuthPaths, type AuthPaths } from "../permissions/auth.js";
import { inScope, isDenied, validateScope, type ScopeEntry } from "../permissions/scope.js";
import { createStreamRedactor, redact, redactDeep } from "../redact.js";
import { loadSchema, validate } from "../schema.js";
import { transition } from "../state/machine.js";
import { ExecutorSlots, activeSlots, type Isolation } from "../state/slots.js";
import { newId, Store, writeJsonAtomic } from "../state/store.js";
import { abandonDrift, childSignalable, driftNeedsSettling, executorMaybeAlive, failDrift, finishDrift, hasDriftMarker, recordChildExit, startDrift, withDriftLock, type DriftMarker } from "./drift-check.js";
import { isWriteKind, type AcceptanceResult, type Chain, type ChainAttempt, type DelegationRequest, type Run, type Task, type TaskState, type Verification } from "../state/types.js";
import { isAllowlisted, runAcceptance } from "./acceptance.js";
import { policyBlockReason } from "./policy.js";
import { refreshInterrupted } from "./control.js";
import { buildExecutorPrompt } from "./prompt.js";
import { extraUsage, selectEffort, tierOf, type Effort, type Tier } from "../adapters/tiers.js";
import { assessComplexity, TIERS, tierRank } from "./complexity.js";
import { automaticModelAllowed, confirmFloor, selectModel, type ModelSelection } from "./select.js";
import { observeTaskQuota, quotaBlock, quotaStates } from "./quota.js";
import { geminiImageQuotaOut, geminiWeeklyExhausted, imageInfo, placeGeminiImage, saveGeminiImageQuota, validPendingImage, type PendingImage } from "./gemini-image.js";
export { imageInfo };
import { capacityBlock, recordCapacity } from "./capacity.js";
import { chainPolicy, chainStatus, effortRank, maxEffort, maxTier } from "./chain.js";
import { deriveTags, evaluateCandidates, liveAvailability } from "./router.js";

export const EXIT = { ok: 0, failed: 1, invalid: 2, blocked: 3, cancelled: 4 } as const;
const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_EVENT_LOG_BYTES = 2 * 1024 * 1024;

/** Placeholder até o adaptador do Gemini existir: nunca invoca nada. */
class UnavailableAdapter implements ExecutorAdapter {
  constructor(readonly provider: Provider) {}
  plan(): InvocationPlan { throw new Error(`executor ${this.provider} ainda não disponível nesta versão`); }
  parser(): StreamParser { throw new Error(`executor ${this.provider} ainda não disponível nesta versão`); }
}

export const ADAPTERS: Record<Provider, ExecutorAdapter> = { claude: new ClaudeAdapter(), codex: new CodexAdapter(), gemini: new GeminiAdapter() };
void UnavailableAdapter;

export type DelegateOptions = {
  cwd: string;
  requestPath?: string;
  resumeTaskId?: string;
  /** Sobrescreve o timeout desta invocação (útil ao retomar após timeout). Limitado a 10–3600 s. */
  timeoutSecOverride?: number;
  adaptive?: boolean;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  authPaths?: AuthPaths;
  /** Só testes/sonda: versões verificadas, plataforma, sonda do SO e sandbox (o CLI nunca passa isto). */
  gemini?: GeminiDelegateOptions;
};

export type GeminiDelegateOptions = {
  verified?: readonly VerifiedAgy[];
  /** Versões com geração de imagem verificada (padrão GEMINI_IMAGE_VERIFIED). */
  imageVerified?: readonly VerifiedAgy[];
  platform?: NodeJS.Platform;
  probe?: () => { ok: true } | { ok: false; reason: string };
  sandbox?: boolean;
  /** Testes: monta o comando do hook como no Windows (o padrão é o sistema real, onde o hook roda); a bateria troca o
   * script do hook por um de teste (falha, saída inválida, lento) e o prazo dele. */
  gate?: { platform?: NodeJS.Platform; nodePath?: string; hookScript?: string; timeoutSec?: number };
};

export type DelegateOutcome = { exitCode: number; summary: Record<string, unknown>; verificationFailed?: boolean; quotaExceeded?: boolean; capacityUntil?: string };

function invalid(message: string, details: string[] = [], exitCode: number = EXIT.invalid): DelegateOutcome {
  return { exitCode, summary: { state: "rejected", error: message, ...(details.length ? { details } : {}) } };
}

function stableHash(value: unknown): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sort) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sort(x)])) : v;
  return createHash("sha256").update(JSON.stringify(sort(value))).digest("hex").slice(0, 16);
}

function appApprovalInstruction(app: string, taskId: string): string {
  const resume = `duo delegate --resume ${taskId}`;
  return `Approve only ${app} in Codex, preferably once if offered, then run ${resume}.\n` +
    `Aprove somente ${app} no Codex, de preferência uma vez se essa opção estiver disponível, e rode ${resume}.`;
}

function exitFor(state: TaskState): number {
  return state === "succeeded" ? EXIT.ok : state === "blocked" ? EXIT.blocked : state === "cancelled" ? EXIT.cancelled : EXIT.failed;
}

/** Config do agy na própria worktree ou acima dela (o agy lê as duas). */
function agyWorktreeConfigProblem(worktree: string, env: NodeJS.ProcessEnv): string | null {
  const own = CODEIUM_CONFIG_NAMES.find((n) => existsSync(join(worktree, n)));
  return own ? `config do agy na worktree (${own}): remova ou mova o arquivo` : agyConfigProblem(worktree, env);
}

function blockTask(task: Task, reason: string): void {
  if (task.state !== "blocked") transition(task, "blocked", reason);
  else { task.outcome = reason; task.updatedAt = new Date().toISOString(); }
}


function newTask(req: DelegationRequest, run: Run, store: Store, cfg: DuoConfig): Task {
  const taskId = newId("task");
  const now = new Date().toISOString();
  const { runId: _r, taskKey: _k, ...hashable } = req;
  return {
    taskId,
    runId: run.runId,
    ...(req.taskKey ? { taskKey: req.taskKey } : {}),
    state: "planned",
    history: [{ at: now, from: null, to: "planned", reason: "pedido recebido do cérebro" }],
    createdAt: now,
    updatedAt: now,
    brain: req.brain,
    executor: req.executor,
    kind: req.kind,
    objective: req.needs?.includes("computer_use") ? "Computer use task" : req.objective,
    reason: req.reason,
    rationale: req.needs?.includes("computer_use") ? "Computer use request" : req.rationale,
    risk: req.risk ?? "medium",
    brainModel: req.brainModel ?? null,
    tags: [],
    needs: req.needs ?? [],
    ...(req.apps !== undefined ? { apps: [...req.apps] } : {}),
    // Computer use e Gemini só rodam em worktree: nascem assim, para que um bloqueio antes da admissão continue retomável.
    isolation: req.needs?.includes("computer_use") || req.executor === "gemini" ? "worktree" : req.isolation ?? "in-place",
    scope: req.scope.allowedPaths,
    constraints: req.needs?.includes("computer_use") ? [] : req.constraints ?? [],
    acceptanceCriteria: req.needs?.includes("computer_use") ? [] : req.acceptance.criteria,
    acceptanceCommands: req.needs?.includes("computer_use") ? [] : req.acceptance.commands ?? [],
    requestHash: stableHash(hashable),
    base: null,
    model: { requested: req.model ?? cfg.executors[req.executor].model ?? null, reported: null, reportedSource: "unavailable" },
    effort: { requested: req.effort ?? null },
    native: { sessionId: null },
    pids: { bridge: null, child: null },
    invocations: 0,
    artifactsDir: store.taskDir(run.runId, taskId),
    worktree: null,
    applied: false,
    executorReport: null,
    verification: null,
    metrics: null,
    outcome: null,
    limitations: [],
  };
}

function newRun(req: DelegationRequest, cfg: DuoConfig): Run {
  const now = new Date().toISOString();
  return { runId: newId("run"), brain: req.brain, policy: cfg.policy, createdAt: now, updatedAt: now, cancelled: false, invocations: 0, taskIds: [], decisions: [], nextStep: null };
}

function readRequestFile(cwd: string, requestPath: string): { ok: true; req: DelegationRequest } | { ok: false; out: DelegateOutcome } {
  const p = resolve(cwd, requestPath);
  let raw: string;
  try {
    if (statSync(p).size > MAX_REQUEST_BYTES) return { ok: false, out: invalid(`pedido maior que ${MAX_REQUEST_BYTES} bytes`) };
    raw = readFileSync(p, "utf8");
  } catch (e) {
    return { ok: false, out: invalid(`não foi possível ler o pedido: ${(e as Error).message}`) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch (e) {
    return { ok: false, out: invalid(`pedido não é JSON válido: ${(e as Error).message}`) };
  }
  const errors = validate(loadSchema("delegation-request"), parsed);
  if (errors.length) return { ok: false, out: invalid("pedido fora do schema", errors) };
  return { ok: true, req: parsed as DelegationRequest };
}

function readRequest(cwd: string, requestPath: string, adaptiveEnabled: boolean, cfg: DuoConfig): { ok: true; req: DelegationRequest } | { ok: false; out: DelegateOutcome } {
  const contents = readRequestFile(cwd, requestPath);
  if (!contents.ok) return contents;
  const { req } = contents;
  const cuReason = computerUseBlockReason(req, cfg.computerUse.enabled);
  if (cuReason) return { ok: false, out: invalid(cuReason) };
  if (req.brain === req.executor && !req.model && (!adaptiveEnabled || req.adaptive === false)) {
    return { ok: false, out: invalid(`delegar ao mesmo cliente (${req.brain}) exige "model" explícito (outro modelo da mesma conta); sem isso, faça você mesmo`) };
  }
  if (req.brainModel && req.model && req.brain === req.executor && req.brainModel.toLowerCase() === req.model.toLowerCase()) {
    return { ok: false, out: invalid(`o modelo pedido (${req.model}) é o próprio cérebro; faça você mesmo em vez de delegar`) };
  }
  if (req.needs?.includes("image_generation") && req.kind !== "asset") {
    return { ok: false, out: invalid('needs=["image_generation"] exige kind="asset"') };
  }
  return { ok: true, req };
}

type Launch = { resolved: ReturnType<typeof resolveExecutable> & { ok: true }; caps: Capabilities; agyId?: string };
type Gates = { entries: ScopeEntry[] } & (Launch | { pendingImage: PendingImage });

/** Marca como indisponíveis os candidatos do mesmo cliente do cérebro sem independência comprovada. */
function markBrainUnavailable<C extends { executor: Provider; model: string | null; available: boolean }>(list: C[], req: DelegationRequest, catalog: Catalog | null): C[] {
  return list.map((c) => req.brain === c.executor && (!req.brainModel || !c.model || sameBaseModel(catalog, c.executor, c.model, req.brainModel))
    ? { ...c, available: false } : c);
}

/** Identidade da pasta (dev:ino e criação, sem seguir link): o mesmo caminho ocupado por outra pasta não passa, nem
 * uma recriada que reaproveitou o inode. Data de criação só onde ela é estável (macOS, Windows); em outros sistemas o
 * Node pode pôr o ctime no lugar, que muda ao criar um arquivo na pasta: lá vale só dev:ino. */
/** A worktree salva continua a desta task: pela identidade gravada na criação; task anterior a ela (v0.5.0) só com o
 * HEAD na base da task (a ponte nunca faz commit na worktree), e então a identidade passa a ser gravada. */
function sameWorktree(task: Task, wt: string): boolean {
  try {
    if (task.worktreeId !== undefined) return sameIdent(task.worktreeId, dirIdent(wt));
    // Início sujo: a worktree nasce no commit de snapshot, não na base.
    const start = task.base?.snapshot ?? task.base?.head;
    if (!start || headCommit(wt) !== start) return false;
    task.worktreeId = dirIdent(wt);
    return true;
  } catch { return false; }
}

/** Identidade salva no formato antigo (dev:ino, sem data de criação) confere pelos dois primeiros campos. */
function sameIdent(saved: string, now: string): boolean {
  return saved === now || (saved.split(":").length === 2 && now.startsWith(`${saved}:`));
}
function dirIdent(p: string): string {
  const st = lstatSync(p, { bigint: true });
  if (!st.isDirectory()) throw new Error("pasta de estado do gemini redirecionada");
  const birth = process.platform === "darwin" || process.platform === "win32" ? `:${st.birthtimeNs}` : "";
  return `${st.dev}:${st.ino}${birth}`;
}

function runGates(
  req: DelegationRequest,
  task: Task,
  run: Run,
  cfg: DuoConfig,
  projectRoot: string,
  env: NodeJS.ProcessEnv,
  catalog: Catalog | null,
  reuseImage: PendingImage | undefined,
  gem: GeminiDelegateOptions = {},
): { ok: true; gates: Gates } | { ok: false; reason: string } {
  const policy = policyBlockReason(req, cfg, run, reuseImage ? "place-pending-image" : "invoke");
  if (policy) return { ok: false, reason: `política: ${policy}` };
  if (req.executor === "gemini" && !cfg.executors.gemini.enabled) {
    return { ok: false, reason: "executor gemini desabilitado (executors.gemini.enabled=false em .duo/config.json)" };
  }
  if (ADAPTERS[req.executor] instanceof UnavailableAdapter) return { ok: false, reason: `executor ${req.executor} ainda não disponível nesta versão` };
  if (req.executor === "gemini") {
    const platform = gem.platform ?? process.platform;
    if (!geminiPlatformSupported(platform)) return { ok: false, reason: "executor gemini exige macOS ou Windows nesta versão" };
    const parent = geminiParentEnvProblem(env, platform);
    if (parent) return { ok: false, reason: parent };
    if (task.model.requested && !/^gemini-/.test(task.model.requested)) return { ok: false, reason: `modelo fora do catálogo gemini-*: ${task.model.requested}` };
    const suffix = /-(low|medium|high|xhigh)$/.exec(task.model.requested ?? "")?.[1];
    if (req.effort && suffix && req.effort !== suffix) return { ok: false, reason: `modelo ${task.model.requested} fixado é incompatível com o esforço pedido (${req.effort}); o esforço do gemini faz parte do id` };
    // Windows: config do agy na raiz do projeto (que vira a raiz da worktree) ou em qualquer pasta acima de onde a
    // worktree nasce. Recusa antes do snapshot: depois de remover o arquivo, o --resume tira um snapshot limpo.
    if (platform === "win32") {
      const problem = projectAgyConfigProblem(projectRoot, env);
      if (problem) return { ok: false, reason: problem };
    }
    // Configuração que a trava do SO não aplica: recusa antes de criar worktree, HOME privado e arquivos do gate.
    const denyProblem = unsupportedDenyGlob(cfg.scope.deny);
    if (denyProblem) return { ok: false, reason: denyProblem };
    // Windows: sem sandbox-exec (uma trava só, o gate; decisão do dono).
    if (platform !== "win32" && gem.sandbox !== false) {
      const probeResult = (gem.probe ?? probeSandbox)();
      if (!probeResult.ok) return { ok: false, reason: `trava do sistema (sandbox-exec) indisponível: ${probeResult.reason}` };
    }
  }

  const readOnly = !isWriteKind(req.kind);
  const scope = validateScope(projectRoot, req.scope.allowedPaths, cfg.scope.deny, { allowWholeProject: readOnly });
  if (!scope.ok) return { ok: false, reason: `escopo inválido: ${scope.errors.join("; ")}` };

  for (const c of req.needs?.includes("computer_use") ? [] : req.acceptance.commands ?? []) {
    if (!isAllowlisted(c.argv, cfg.acceptance.allowedCommands)) {
      return { ok: false, reason: `comando de aceite "${c.name}" (${c.argv.join(" ")}) não está em acceptance.allowedCommands de .duo/config.json` };
    }
  }

  if (req.executor === "gemini" && task.needs.includes("image_generation")) {
    if (!geminiImageTargetOk(scope.entries)) {
      return { ok: false, reason: "o executor gemini gera uma imagem por tarefa: declare um único alvo de arquivo .png ou .jpg (para várias imagens, delegue várias tarefas)" };
    }
    if (reuseImage) return { ok: true, gates: { entries: scope.entries, pendingImage: reuseImage } };
  }

  const found = resolveExecutable(req.executor === "gemini" ? "agy" : req.executor, cfg.executors[req.executor].command, env);
  if (!found.ok) return { ok: false, reason: `executor indisponível: ${found.reason}` };
  // Gemini: lançador fixado uma vez (executável e script do node absolutos): as sondas, a checagem de login e a
  // execução na worktree usam exatamente o mesmo.
  const resolved = req.executor === "gemini" ? { ...found, ...launcherFor(found, projectRoot) } : found;
  const { env: probeEnv } = childEnv(env);
  // Só lançador que dá para fixar: o executável e, no máximo, arquivos absolutos existentes (o script do node). Opção
  // do node (--require=..., -r) ou caminho relativo carregaria código que a identidade não cobre.
  // No Windows real, "\\x\\agy.mjs" passa no isAbsolute mas depende da unidade da pasta atual: só letra de unidade ou UNC.
  const qualified = (a: string) => process.platform !== "win32" || /^[A-Za-z]:[\\/]|^\\\\[^\\]/.test(a);
  const isFixedFile = (a: string) => { try { return isAbsolute(a) && qualified(a) && statSync(a).isFile(); } catch { return false; } };
  if (req.executor === "gemini" && (!qualified(resolved.command) || resolved.prefixArgs.some((a) => !isFixedFile(a)))) {
    return { ok: false, reason: "lançador do agy com argumentos que não são arquivos absolutos; configure o executável do agy diretamente" };
  }
  const agyBefore = req.executor === "gemini" ? launcherIdentity(resolved) : undefined;
  const caps = req.executor === "claude" ? probe(resolved, ["--help"], CLAUDE_FLAGS, probeEnv)
    : req.executor === "gemini" ? probeAgy(resolved, env, gem.platform ?? process.platform, projectRoot)
    : probe(resolved, ["exec", "--help"], CODEX_EXEC_FLAGS, probeEnv);
  // Perfil de sondagem recusado (config do agy acima da pasta, por exemplo): rodar a bateria não resolve.
  if (req.executor === "gemini" && "profileError" in caps && caps.profileError) return { ok: false, reason: `sonda do agy: ${caps.profileError}` };
  if (req.executor === "gemini" && !isVerifiedAgy(caps.rawVersion ?? null, gem.platform ?? process.platform, gem.verified)) {
    return { ok: false, reason: `versão ${agyVersionLabel(caps.rawVersion)} do agy não verificada nesta plataforma; ${AGY_UNVERIFIED_HINT}; rode a bateria de contenção antes de liberar` };
  }
  // A versão vale para o binário que respondeu: trocado durante a sonda, não há versão verificada.
  const agyId = req.executor === "gemini" ? launcherIdentity(resolved) : undefined;
  if (agyId !== agyBefore) return { ok: false, reason: "o executável do agy mudou durante a sonda de versão; rode de novo" };
  // Sem identidade do executável (":-") a conferência antes do spawn nada provaria: recusa.
  if (agyId && agyId.split("|")[0]!.endsWith(":-")) return { ok: false, reason: "não deu para identificar o executável do agy no disco" };
  if (caps.missingRequired.length) {
    return { ok: false, reason: `versão ${caps.version ?? "desconhecida"} do ${req.executor} não anuncia recursos obrigatórios: ${caps.missingRequired.join(", ")}` };
  }
  if (task.needs.includes("computer_use") && task.native.sessionId) {
    const resumeCaps = probe(resolved, ["exec", "resume", "--help"], CODEX_EXEC_FLAGS, probeEnv);
    const required = ["json", "config", "enable", "disable", "outputSchema", ...(task.model.requested ? ["model"] : [])];
    if (required.some((flag) => !resumeCaps.flags[flag])) return { ok: false, reason: "a versão do codex não anuncia as flags necessárias para retomar computer use" };
  }
  if (task.model.requested && !caps.flags.model) return { ok: false, reason: `modelo solicitado, mas esta versão do ${req.executor} não anuncia --model` };
  if (task.effort?.requested && req.executor !== "gemini" && !(req.executor === "claude" ? caps.flags.effort : caps.flags.config)) {
    return { ok: false, reason: `esforço solicitado (${task.effort.requested}), mas esta versão do ${req.executor} não anuncia ${req.executor === "claude" ? "--effort" : "--config"}` };
  }
  if (task.needs.includes("image_generation") && req.executor === "codex" && !caps.flags.enable) {
    return { ok: false, reason: "esta versão do codex não anuncia --enable, necessário para ligar image_generation" };
  }

  if (req.executor === "gemini" && task.needs.includes("image_generation")) {
    if (!isImageVerifiedAgy(caps.rawVersion ?? null, gem.platform ?? process.platform, gem.imageVerified ?? GEMINI_IMAGE_VERIFIED)) {
      return { ok: false, reason: `geração de imagem ainda não verificada no agy ${agyVersionLabel(caps.rawVersion)} desta plataforma; use o executor codex` };
    }
    const out = geminiImageQuotaOut(new Store(projectRoot));
    if (out) return { ok: false, reason: geminiImageQuotaMessage(out) };
  }

  const pc = catalog?.providers[req.executor];
  // Catálogo desatualizado (fontes atuais falharam) não bloqueia: a CLI confirma o modelo na execução.
  if (pc?.ok && !pc.stale) {
    if (task.model.requested && !findModel(catalog as Catalog, req.executor, task.model.requested)) {
      return { ok: false, reason: `modelo ${task.model.requested} não está disponível na conta do ${req.executor}; disponíveis: ${pc.models.map((m) => m.id).join(", ")} (duo models --refresh atualiza a lista)` };
    }
    // Gemini: a imagem já foi conferida acima pela versão do agy sondada agora (mais forte que o catálogo em cache).
    if (task.needs.includes("image_generation") && req.executor !== "gemini" && !pc.tools.includes("image_generation")) {
      return { ok: false, reason: `o ${req.executor} desta conta não oferece geração de imagem; escolha um executor com essa capacidade (duo models)` };
    }
  } else if (task.needs.includes("image_generation") && req.executor === "claude") {
    return { ok: false, reason: "o Claude Code não gera imagens raster; use um executor com image_generation (duo models)" };
  }

  return { ok: true, gates: { resolved, caps, entries: scope.entries, ...(agyId ? { agyId } : {}) } };
}

/** Tarefa de imagem: alvo e cota que decidem se o gemini pode receber a tentativa alternativa. */
const imageEligibility = (projectRoot: string, req: DelegationRequest, cfg: DuoConfig, store: Store) => {
  if (!req.needs?.includes("image_generation")) return {};
  const scope = validateScope(projectRoot, req.scope.allowedPaths, cfg.scope.deny, { allowWholeProject: !isWriteKind(req.kind) });
  return { image: { paths: scope.ok ? scope.entries : [], quotaOut: geminiImageQuotaOut(store) } };
};
const geminiImageQuotaMessage = (reset: string) => `cota semanal do Gemini esgotada até ${reset}; peça a imagem ao executor codex`;

function normalizeClaimed(execCwd: string, p: string): string {
  const abs = resolve(execCwd, p);
  const rel = relative(execCwd, abs).split(sep).join("/");
  return rel.startsWith("..") ? p : rel;
}

export async function delegate(opts: DelegateOptions): Promise<DelegateOutcome> {
  const env = opts.env ?? process.env;
  if (opts.timeoutSecOverride !== undefined && (!Number.isInteger(opts.timeoutSecOverride) || opts.timeoutSecOverride < 10 || opts.timeoutSecOverride > 3600)) {
    return invalid("--timeout-sec deve ser um inteiro entre 10 e 3600");
  }
  if (Number(env.DUO_DEPTH ?? "0") >= 1) {
    return invalid("delegação recursiva bloqueada: este processo é um executor (profundidade 1)", [], EXIT.blocked);
  }
  // Dentro do sandbox do Codex (cérebro Codex sem aprovação de escalada) o executor não consegue iniciar: recusa
  // antes de criar task, sem gastar invocação nem tentativa da cadeia.
  if (env.CODEX_SANDBOX || env.CODEX_SANDBOX_NETWORK_DISABLED === "1") {
    return invalid("duo delegate está rodando dentro do sandbox do Codex, onde o executor não inicia (rede, login e ~/.codex ficam indisponíveis). Peça aprovação para executar este comando fora do sandbox e rode de novo; nada foi executado nem contabilizado.", [], EXIT.blocked);
  }
  let top: string | null;
  // A raiz é achada sem a consulta de hooks (status/cancel); admitir uma tarefa exige a consulta: recusada, as
  // leituras de estado do git falhariam e base e conferência pareceriam limpas.
  try { top = repoRoot(opts.cwd); if (top) noHooks(top); } catch (error) { return invalid((error as Error).message, [], EXIT.blocked); }
  if (!top && activeSlots(opts.cwd).length) return invalid("execução paralela requer um repositório git com ao menos um commit", [], EXIT.blocked);
  if (!top) return invalid("duo delegate requer um repositório Git (o estado base é registrado pelo Git)");
  const projectRoot = realpathSync(top);
  let cfg: DuoConfig;
  try {
    cfg = loadConfig(projectRoot);
  } catch (e) {
    return invalid((e as ConfigError).message);
  }
  const store = new Store(projectRoot);
  const authPaths = opts.authPaths ?? defaultAuthPaths(projectRoot, env);

  let req: DelegationRequest;
  let task: Task;
  let run: Run;
  let chain: Chain;
  let resuming = false;
  const owner = { pid: process.pid, nonce: randomBytes(16).toString("hex"), since: new Date().toISOString() };
  const reused = (current: Chain): DelegateOutcome => {
    const result = store.loadTask(current.runId, chainPolicy(current).latestTaskId);
    return result ? { exitCode: exitFor(result.state), summary: { ...summarize(result), reused: true, note: "resultado já existente para esta cadeia; nenhuma nova invocação" } }
      : invalid(`última tentativa ausente: ${current.latestTaskId}`);
  };
  const assessmentFor = (request: DelegationRequest) => {
    const scope = validateScope(projectRoot, request.scope.allowedPaths, cfg.scope.deny, { allowWholeProject: !isWriteKind(request.kind) });
    const entries = scope.ok ? scope.entries : [];
    return assessComplexity(request, entries, scope.ok ? deriveTags(projectRoot, entries, true) : [], cfg.routing.adaptive.lightMaxFiles);
  };

  if (opts.resumeTaskId) {
    const found = store.findTask(opts.resumeTaskId);
    if (!found) return invalid(`task não encontrada: ${opts.resumeTaskId}`);
    task = found;
    const r = store.loadRun(task.runId);
    if (!r) return invalid(`run ausente para a task ${task.taskId}`);
    run = r;
    chain = store.chainForTask(task);
    const policy = chainPolicy(chain, { resumeTaskId: task.taskId });
    if (policy.resumeError) return invalid(policy.resumeError);
    if (policy.succeeded) return reused(chain);
    if (task.needs.includes("computer_use")) {
      if (task.state === "running" || task.state === "approved") {
        refreshInterrupted(store, task.taskId);
        const interrupted = store.findTask(task.taskId);
        if (interrupted?.state === "failed") return { exitCode: EXIT.failed, summary: summarize(interrupted) };
      }
      if (task.state !== "blocked" || task.blockedReason?.kind !== "app_permission" || !task.native.sessionId) {
        return invalid("computer use só permite retomada de bloqueio por permissão com sessão nativa registrada", [], EXIT.blocked);
      }
    }
    const saved = readRequestFile(opts.cwd, chain.originalRequestPath);
    if (!saved.ok) return saved.out;
    req = saved.req;
    if (task.needs.includes("computer_use")) {
      const { runId: _r, taskKey: _k, ...hashable } = req;
      if (stableHash(hashable) !== task.requestHash) return invalid("pedido original de computer use mudou; retomada recusada", [], EXIT.blocked);
    }
    const cuReason = computerUseBlockReason(req, cfg.computerUse.enabled) ?? computerUseBlockReason(task, cfg.computerUse.enabled);
    if (cuReason) return invalid(cuReason, [], EXIT.blocked);
    if (childSignalable(task.pids) && isPidTreeAlive(task.pids.child!)) {
      return invalid(`o executor da task ${task.taskId} ainda está ativo (pid ${task.pids.child}); rode duo cancel --run-id ${run.runId} antes de retomar`);
    }
    // Conferência pós-tarefa da tentativa anterior com o PID dela (a admissão zera o PID): termina antes da nova.
    if (driftNeedsSettling(task)) {
      try { finishDrift(store, task, opts.env ?? process.env, { executorAlive: executorMaybeAlive(task.pids.child, task.pids.childExited, task.pids.leaderExited), recovery: true }); }
      catch { /* fica pendente: o apply segue pedindo --ack-drift */ }
    }
    if (["planned", "approved", "running"].includes(task.state)) blockTask(task, "interrompida: o processo da ponte não está mais ativo");
    if (task.state !== "blocked") return invalid(`só tarefas em blocked podem ser retomadas (estado atual: ${task.state})`);
    // Depois de assentar a tentativa anterior (mesma visão do git da base), antes da reserva, da avaliação e das sondas.
    const inherited = task.isolation === "worktree" ? inheritedConfigRefusal() : null;
    if (inherited) return invalid(inherited.error, [], EXIT.blocked);
    const previousOwner = chain.owner;
    let refused: DelegateOutcome | null = null;
    chain = store.updateChain(run.runId, chain.chainId, (fresh) => {
      refused = null;
      const changedOwner = fresh.owner?.nonce !== previousOwner?.nonce || fresh.owner?.pid !== previousOwner?.pid;
      const policy = chainPolicy(fresh, { resumeTaskId: task.taskId, ownerAlive: changedOwner || !!previousOwner });
      if (policy.resumeError) { refused = invalid(policy.resumeError); return; }
      if (policy.succeeded) return;
      fresh.status = "running";
      fresh.owner = owner;
    });
    if (refused) return refused;
    if (chainPolicy(chain).succeeded) return reused(chain);
    // Reconcilia antes de executar: toda tentativa da Chain entra no run (gravação anterior pode ter sido interrompida).
    const attemptIds = chain.attempts.map((a) => a.taskId);
    run = store.updateRun(run.runId, (fresh) => { for (const id of attemptIds) if (!fresh.taskIds.includes(id)) fresh.taskIds.push(id); });
    if (run.cancelled) {
      chain = store.updateChain(run.runId, chain.chainId, (fresh) => { if (fresh.owner?.nonce === owner.nonce) { fresh.status = "cancelled"; fresh.owner = null; } });
      return invalid(`o run ${run.runId} foi cancelado; a tarefa não será retomada`);
    }
    resuming = task.base !== null;
  } else {
    if (!opts.requestPath) return invalid("informe --request <arquivo.json> ou --resume <taskId>");
    const parsed = readRequest(opts.cwd, opts.requestPath, cfg.routing.adaptive.enabled && opts.adaptive !== false, cfg);
    if (!parsed.ok) return parsed.out;
    req = parsed.req;
    const existing = req.runId ? store.loadRun(req.runId) : null;
    if (req.runId && !existing) return invalid(`run não encontrado: ${req.runId}`);
    run = existing ?? newRun(req, cfg);
    task = newTask(req, run, store, cfg);
    let floor: ReturnType<typeof assessmentFor>["floor"] | undefined;
    const changed = new Error("run alterado durante a reserva de taskKey");
    let pending: Chain | undefined;
    // I/O fora do callback: se o run mudou, recarrega as Chains antes de decidir.
    try {
      for (let attempt = 0; ; attempt++) {
        const snapshot = store.loadRun(run.runId) ?? run;
        const matches = req.taskKey ? store.listChains(run.runId).filter((c) => c.taskKey === req.taskKey && snapshot.taskIds.includes(c.chainId)) : [];
        const { runId: _r, taskKey: _k, ...hashable } = req;
        const hash = stableHash(hashable);
        const reuse = matches.find((c) => c.requestHash === hash && chainPolicy(c).succeeded);
        if (reuse) return reused(reuse);
        // Isolamento já fixado pelo pedido: recusa antes da avaliação (que percorre o escopo), das sondas e da reserva;
        // um resultado concluído da mesma taskKey continua sendo devolvido.
        const inherited = task.isolation === "worktree" ? inheritedConfigRefusal() : null;
        if (inherited) return invalid(inherited.error, [], EXIT.blocked);
        floor ??= assessmentFor(req).floor;
        for (const prior of matches) {
          if (prior.status === "running") return invalid(`taskKey ${req.taskKey} já está em execução (${prior.latestTaskId})`);
          if (prior.status === "blocked") {
            const last = store.loadTask(run.runId, prior.latestTaskId);
            const retryBeforeSpawn = last?.state === "blocked" && last.needs.includes("computer_use") &&
              prior.requestHash === hash && last.invocations === 0 && !last.native.sessionId && !last.blockedReason;
            if (!retryBeforeSpawn) return invalid(`taskKey ${req.taskKey} está bloqueada (${prior.latestTaskId}); use duo delegate --resume ${prior.latestTaskId}`);
          }
          task.retryOf = prior.latestTaskId;
        }
        mkdirSync(task.artifactsDir, { recursive: true });
        if (!task.needs.includes("computer_use")) writeJsonAtomic(join(task.artifactsDir, "request.json"), redactDeep(req));
        chain = store.chainForTask(task, { request: req, floor });
        const source = resolve(opts.cwd, opts.requestPath!);
        const excluded = [source, realpathSync(source)].map(path => relative(projectRoot, path).split(sep).join("/"))
          .filter(rel => rel && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel));
        chain = store.updateChain(run.runId, chain.chainId, (current) => {
          current.status = "running";
          current.owner = owner;
          if (task.needs.includes("computer_use")) current.originalRequestPath = source;
          if (excluded.length) current.snapshotExcludedPaths = [...new Set(excluded)];
        });
        pending = chain;
        store.saveTask(task);
        try {
          run = store.updateRun(run.runId, (fresh) => {
            if (req.taskKey && fresh.rev !== snapshot.rev) throw changed;
            fresh.taskIds.push(task.taskId);
          }, run);
          pending = undefined;
          break;
        } catch (error) {
          if (error !== changed || attempt >= 49) throw error;
        }
      }
    } finally {
      if (pending) store.updateChain(run.runId, pending.chainId, (fresh) => {
        if (fresh.owner?.nonce === owner.nonce) { fresh.status = "blocked"; fresh.owner = null; }
      });
    }

  }
  // Todas as saídas, inclusive gates/exceções, liberam a reserva persistida.
  task = task!;
  chain = chain!;
  try {
    if (opts.resumeTaskId) {
      if (task.needs.includes("computer_use") && task.native.sessionId) {
        const audit = auditCollector(task, Infinity); // Everything in this preflight belongs to the prior invocation.
        audit.auditSession(env.CODEX_HOME ?? join(authPaths.home, ".codex"), task.native.sessionId);
        const evidence = audit.snapshot();
        if (evidence.violations.length) {
          task.evidence = { computerUse: evidence };
          delete task.blockedReason;
          transition(task, "failed", `a auditoria da sessão original falhou antes da retomada: ${evidence.violations.join(", ")}`);
          store.saveTask(task);
          return { exitCode: EXIT.failed, summary: summarize(task) };
        }
      }
      store.saveTask(task);
    }
    const adaptive = cfg.routing.adaptive.enabled && req.adaptive !== false && opts.adaptive !== false;
    const appendAttempt = (next: Task, reason: ChainAttempt["reason"], tier: Tier, effort: Effort | null = null) => {
      mkdirSync(next.artifactsDir, { recursive: true });
      if (!next.needs.includes("computer_use")) writeJsonAtomic(join(next.artifactsDir, "request.json"), redactDeep(req));
      store.saveTask(next);
      chain = store.updateChain(run.runId, chain.chainId, (fresh) => {
        if (fresh.owner?.nonce !== owner.nonce) throw new Error("reserva da Chain perdida");
        fresh.minTier = maxTier(fresh.minTier, tier);
        fresh.minEffort = maxEffort(fresh.minEffort, effort);
        fresh.attempts.push({ taskId: next.taskId, attempt: fresh.attempts.length + 1, executor: next.executor,
          model: next.model.requested, effort: maxEffort(next.effort?.requested), tier, reason, state: next.state, invocations: next.invocations });
        fresh.latestTaskId = next.taskId;
      });
      run = store.updateRun(run.runId, (freshRun) => { freshRun.taskIds.push(next.taskId); });
      if (run.cancelled) chain = store.updateChain(run.runId, chain.chainId, (fresh) => { fresh.status = "cancelled"; });
    };
    // Até o catálogo em cache sonda o agy. A colocação local não escolhe nem invoca um modelo.
    const pendingImage = resuming && task.executor === "gemini" && task.needs.includes("image_generation") && task.evidence?.geminiImagePending;
    const reuseImage = pendingImage && validPendingImage(pendingImage) ? pendingImage : undefined;
    if (opts.resumeTaskId && adaptive && task.invocations > 0 && !task.needs.includes("computer_use")) {
      const policy = chainPolicy(chain, { maxAttempts: cfg.routing.adaptive.maxAttempts });
      if (!reuseImage && !policy.canRetry) {
        task.limitations.push(`sem nova tentativa: routing.adaptive.maxAttempts=${cfg.routing.adaptive.maxAttempts}`);
        store.saveTask(task);
        return { exitCode: EXIT.blocked, summary: summarize(task) };
      }
      const prior = task;
      const next = newTask(req, run, store, cfg);
      next.executor = prior.executor;
      next.model = { ...prior.model, reported: null, reportedSource: "unavailable" };
      next.effort = prior.effort;
      next.isolation = prior.isolation;
      next.base = prior.base;
      next.worktree = prior.worktree;
      next.worktreeLinks = prior.worktreeLinks;
      next.worktreeId = prior.worktreeId; // a identidade anda com a worktree
      next.native = { ...prior.native };
      // Imagem do Gemini já gerada (paga) e não colocada: a nova tentativa a reaproveita (mesmos bytes, HOME da cadeia).
      if (prior.evidence?.geminiImagePending) next.evidence = { ...next.evidence, geminiImagePending: prior.evidence.geminiImagePending };
      next.selection = { adaptive: true, chainId: chain.chainId, tier: policy.floor, complexitySignals: [],
        model: next.model.requested, effort: next.effort?.requested ?? null, reason: ["retomada da última tentativa"],
        attempt: policy.attempts + 1, attemptOf: chain.chainId, chainRoot: chain.chainId };
      const snapshot = join(prior.artifactsDir, "snapshot");
      if (existsSync(snapshot)) cpSync(snapshot, join(next.artifactsDir, "snapshot"), { recursive: true });
      appendAttempt(next, "resume", policy.floor);
      task = next;
    }
    let fixedIsolation: Isolation | null = task.base || opts.resumeTaskId ? task.isolation : null;
    let catalog: Catalog | null = null;
    try {
      const loadStarted = Date.now();
      if (!reuseImage) catalog = await loadCatalog(store, cfg, { env, ...(opts.gemini?.imageVerified ? { geminiImageVerified: opts.gemini.imageVerified } : {}) });
      // Executor Codex com cota salva como esgotada e catálogo vindo do cache: relê a cota antes de bloquear
      // (ela pode ter voltado antes do reset). Catálogo recém-descoberto já leu a cota.
      if (catalog && task.executor === "codex" && Date.parse(catalog.discoveredAt) < loadStarted) await recheckCodexQuota(store, cfg, env);
    } catch {
      catalog = null; // sem catálogo, a disponibilidade do modelo é confirmada na execução
    }
    const scope = validateScope(projectRoot, req.scope.allowedPaths, cfg.scope.deny, { allowWholeProject: !isWriteKind(req.kind) });
    const entriesForSelection = scope.ok ? scope.entries : [];
    const tags = scope.ok ? deriveTags(projectRoot, entriesForSelection, adaptive) : [];
    const assessment = assessComplexity(req, entriesForSelection, tags, cfg.routing.adaptive.lightMaxFiles);
    const originalReq = req;
    const rootId = chain.chainId;
    const coolingAttempt = (executor: Provider, model: string | null) => {
      const id = (value: string | null) => value && (catalog ? findModel(catalog, executor, value)?.id ?? value : value).toLowerCase();
      return chainPolicy(store.loadChain(run.runId, rootId)!).unavailable.find((a) => a.executor === executor && id(a.model) === id(model));
    };
    const availableCandidates = async (tier: Tier) => {
      return evaluateCandidates(store, cfg, { kind: req.kind, tags, risk: req.risk ?? "medium", brain: req.brain, needs: req.needs, complexity: tier }, await liveAvailability(store, cfg, env, authPaths, true), catalog).evals.map((candidate) =>
        coolingAttempt(candidate.executor, candidate.model) ? { ...candidate, available: false } : candidate);
    };
    for (;;) {
      chain = store.loadChain(run.runId, rootId)!;
      if (adaptive) chain = store.updateChain(run.runId, rootId, (fresh) => { fresh.minTier = maxTier(fresh.minTier, assessment.floor); });
      const policy = chainPolicy(chain, { maxAttempts: cfg.routing.adaptive.maxAttempts });
      let minimumEffort = policy.minimumEffort;
      if (!reuseImage && adaptive && task.invocations === 0 && !policy.canRetry) {
        blockTask(task, `sem nova invocação: routing.adaptive.maxAttempts=${cfg.routing.adaptive.maxAttempts}`);
        store.saveTask(task);
        return { exitCode: EXIT.blocked, summary: summarize(task) };
      }
      const origin = policy.origin;
      const target = maxTier(assessment.tier, policy.floor);
      let execReq = { ...originalReq, executor: task.executor };
      // Retentativas já têm a escolha persistida; não dependem de variáveis da iteração anterior.
      // Escolha automática cujo modelo está em cooldown de capacidade ou com cota esgotada não é restaurada:
      // a retomada volta a selecionar (nível >= minTier, esforço >= minEffort) e pode usar a alternativa recuperada.
      const autoUnavailable = !reuseImage && adaptive && origin.model === "auto" && !!task.model.requested
        && !!(coolingAttempt(task.executor, task.model.requested) || capacityBlock(store, task.executor, task.model.requested)
          || quotaBlock(quotaStates(store)[task.executor], task.model.requested));
      const restoring = !!task.selection && (origin.model === "explicit" || !!task.model.requested) && !autoUnavailable
        && (!!opts.resumeTaskId || chain.attempts.at(-1)?.reason !== "initial");
      if (restoring) {
        if (task.model.requested) execReq.model = task.model.requested;
        if (task.effort?.requested) execReq.effort = task.effort.requested as Effort;
      }
      if (!reuseImage && adaptive && !restoring) {
        if (assessment.signals.includes("risk=high")) task.risk = "high";
        const candidates = await availableCandidates(target);
        const selectFor = (executor: Provider) => selectModel(catalog, cfg, executor, target, { candidates, floor: policy.floor, needs: req.needs, writes: isWriteKind(req.kind), minimumEffort, allowDowngrade: !autoUnavailable && policy.attempts === 1 && !Object.values(quotaStates(store)).some((q) => q.status === "exhausted") });
        let chosen = origin.model === "auto" ? selectFor(task.executor) : null;
        // Retomada de tentativa que nunca invocou, travada por cota/capacidade: se o fornecedor atual não tem modelo
        // equivalente livre, usa o outro (mesma regra do fallback de cota: nível >= minTier, esforço >= minEffort).
        if (!chosen && autoUnavailable && task.invocations === 0) {
          const eligibility = { kind: task.kind, fixedIsolation, cfg, platform: opts.gemini?.platform ?? process.platform, ...(opts.gemini?.verified ? { verified: opts.gemini.verified } : {}),
          ...imageEligibility(projectRoot, req, cfg, store) };
          const picked = pickAlternate(alternateProviders(task.executor, eligibility, { sameFirst: false }), false,
            (p) => selectModel(catalog, cfg, p, target, { candidates: markBrainUnavailable(candidates, req, catalog), floor: policy.floor, needs: req.needs, writes: isWriteKind(req.kind), minimumEffort, allowDowngrade: false }),
            (p, model) => candidates.find((e) => e.executor === p && e.model === model)?.score ?? Number.NEGATIVE_INFINITY);
          const other = picked?.executor;
          const alt = picked?.selected ?? null;
          if (other && alt) {
            task.executor = other;
            // Sessão nativa pertence ao cliente anterior: o novo fornecedor começa uma sessão própria.
            // Base, worktree e snapshot continuam (o trabalho e o contexto do pedido são os mesmos).
            task.native = { sessionId: null };
            execReq = { ...execReq, executor: other };
            chosen = alt;
          }
        }
        if (chosen) execReq.model = chosen.model;
        // Sem alternativa equivalente: mantém o modelo indisponível para que o bloqueio abaixo informe cooldown/reset.
        if (autoUnavailable && !chosen && task.model.requested) execReq.model = task.model.requested;
        execReq.model ??= cfg.executors[task.executor].model ?? undefined;
        if (!execReq.model && task.executor === "codex") {
          try { execReq.model = codexConfiguredModel(authPaths, env, cfg.executors.codex.ignoreUserConfig, await readEffectiveCodexConfig({ cwd: authPaths.projectRoot, env, ignoreUserConfig: cfg.executors.codex.ignoreUserConfig, resolved: resolveExecutable("codex", cfg.executors.codex.command, env) })) ?? undefined; }
          catch { /* padrão ilegível continua desconhecido; piso deep bloqueia abaixo */ }
        }
        const info: ModelInfo | null = execReq.model && catalog ? findModel(catalog, task.executor, execReq.model) : null;
        const actualTier: Tier = info ? tierOf(info, cfg).tier : execReq.model ? tierOf({ id: execReq.model, aliases: [], displayName: execReq.model }, cfg).tier : target;
        const explicitEffort = originalReq.effort && effortRank(originalReq.effort) >= effortRank(minimumEffort) ? originalReq.effort : null;
        const effort: DelegationRequest["effort"] | null = explicitEffort ?? (info ? selectEffort(actualTier, info, { minimum: minimumEffort }) : null);
        if (effort) execReq.effort = effort;
        task.model.requested = execReq.model ?? cfg.executors[task.executor].model ?? null;
        task.effort = { requested: execReq.effort ?? null };
        task.selection = { adaptive: true, tier: actualTier, complexitySignals: assessment.signals, model: task.model.requested, effort: task.effort.requested,
          reason: [...(originalReq.model ? ["model explícito preservado"] : chosen?.reason ?? ["catálogo/candidato indisponível: sem seleção automática de modelo ou esforço"]), ...(originalReq.effort ? ["effort explícito preservado"] : [])],
          chainId: rootId, attempt: policy.attempts, attemptOf: task.taskId === rootId ? null : rootId, chainRoot: rootId };
        const pc = catalog?.providers[task.executor];
        if (!originalReq.model && !chosen && pc?.ok && !pc.stale && pc.models.length && scope.ok) {
          const quotaNow = quotaBlock(quotaStates(store)[task.executor]);
          blockTask(task, quotaNow ? `nenhum modelo automático elegível: ${task.executor}: ${quotaNow}` : "nenhum modelo automático elegível no nível-alvo ou acima; confira include/exclude, capacidade e uso extra");
          store.saveTask(task);
          return { exitCode: EXIT.blocked, summary: summarize(task) };
        }
      }
      if (!reuseImage && adaptive) {
        if (assessment.signals.includes("risk=high")) task.risk = "high";
        if (task.selection) task.selection.complexitySignals = assessment.signals;
        // O nível que será persistido (tier do modelo efetivo) vale já na confirmação: esforço incompatível com ele
        // é recusado antes de invocar, não descoberto depois.
        const probe = confirmFloor({ catalog, cfg, executor: task.executor, model: task.model.requested,
          floor: policy.floor, effort: task.effort?.requested ?? null, automatic: policy.automatic,
          needs: task.needs, minimumEffort });
        const effectiveFloor = maxTier(policy.floor, probe.tier);
        const confirmed = effectiveFloor === policy.floor ? probe : confirmFloor({ catalog, cfg, executor: task.executor, model: task.model.requested,
          floor: effectiveFloor, effort: task.effort?.requested ?? null, automatic: policy.automatic,
          needs: task.needs, minimumEffort });
        if (task.selection) task.selection.tier = confirmed.tier;
        if (!confirmed.ok) {
          task.selection?.reason.push(confirmed.reason);
          blockTask(task, confirmed.reason); store.saveTask(task);
          return { exitCode: EXIT.blocked, summary: summarize(task) };
        }
        if (confirmed.effort) {
          execReq.effort = confirmed.effort;
          task.effort = { requested: confirmed.effort };
          if (task.selection) task.selection.effort = confirmed.effort;
        }
        chain = store.updateChain(run.runId, rootId, (fresh) => {
          fresh.minTier = maxTier(fresh.minTier, confirmed.tier);
          fresh.minEffort = maxEffort(fresh.minEffort, task.effort?.requested);
        });
      }
      if (req.brain === task.executor && (!task.model.requested || !adaptive && !originalReq.model)) {
        blockTask(task, "delegar ao mesmo cliente exige model explícito ou seleção automática de outro modelo; faça você mesmo");
        store.saveTask(task);
        return { exitCode: EXIT.blocked, summary: summarize(task) };
      }
      // Mesmo cliente com modelo escolhido pela ponte: sem brainModel não há como provar que não é o próprio cérebro.
      if (adaptive && req.brain === task.executor && !req.brainModel && chainPolicy(store.loadChain(run.runId, rootId)!).automatic) {
        blockTask(task, `delegar ao mesmo cliente (${task.executor}) com escolha automática de modelo exige brainModel (o modelo do cérebro), para garantir que o executor não é o próprio cérebro; informe brainModel ou fixe model`);
        store.saveTask(task);
        return { exitCode: EXIT.blocked, summary: summarize(task) };
      }
      if (adaptive && req.brain === task.executor && req.brainModel && task.model.requested && sameBaseModel(catalog, task.executor, task.model.requested, req.brainModel)) {
        blockTask(task, "o modelo selecionado é o próprio cérebro; faça no cérebro");
        store.saveTask(task);
        return { exitCode: EXIT.blocked, summary: summarize(task) };
      }
      const cooling = !reuseImage && adaptive && (coolingAttempt(task.executor, task.model.requested)?.capacityUntil
        ?? capacityBlock(store, task.executor, task.model.requested));
      if (cooling) {
        blockTask(task, `modelo ${task.model.requested ?? "padrão"} sem capacidade até ${cooling}; retome após o cooldown`);
        store.saveTask(task);
        return { exitCode: EXIT.blocked, summary: summarize(task) };
      }
      const quotaReason = !reuseImage && quotaBlock(quotaStates(store)[task.executor], task.model.requested);
      if (quotaReason) {
        blockTask(task, `${task.executor}: ${quotaReason}; retome após o reset`);
        store.saveTask(task);
        return { exitCode: EXIT.blocked, summary: summarize(task) };
      }
      run = store.loadRun(run.runId)!;
      const gate = runGates(execReq, task, run, cfg, projectRoot, env, catalog, reuseImage, opts.gemini);
      if (!gate.ok) {
        blockTask(task, gate.reason);
        store.saveTask(task);
        store.telemetry({ event: "task_blocked", runId: run.runId, taskId: task.taskId, executor: task.executor, reason: gate.reason });
        return { exitCode: EXIT.blocked, summary: summarize(task) };
      }
      const { entries } = gate.gates;
      task.tags = deriveTags(projectRoot, entries, adaptive);
      const execCatalog = catalog?.providers[task.executor];
      if (execCatalog?.stale && (task.model.requested || task.needs.includes("image_generation"))) {
        const note = `catálogo do ${task.executor} desatualizado (de ${execCatalog.staleSince}): modelo/capacidade não confirmados antes da execução`;
        if (!task.limitations.includes(note)) task.limitations.push(note);
      }
      transition(task, "approved", resuming ? "retomada aprovada após nova verificação" : "validação e política aprovadas; autenticação será conferida no plano efetivo");
      store.saveTask(task);
      if (task.executor === "gemini") {
        // O gate do gemini mora no .agents/ de uma worktree descartável: nunca roda in-place.
        if (fixedIsolation === "in-place") {
          blockTask(task, "esta cadeia roda in-place e o executor gemini só roda em worktree; recomece sem --resume");
          store.saveTask(task);
          return { exitCode: EXIT.blocked, summary: summarize(task) };
        }
        task.isolation = "worktree";
      }
      const lock = new ExecutorSlots(projectRoot, cfg.limits.maxConcurrentExecutors);
      const acquired = lock.admit({ taskId: task.taskId, runId: run.runId, kind: task.kind,
        requested: task.isolation, fixed: fixedIsolation, gitReady: headCommit(projectRoot) !== null, exclusive: task.needs.includes("computer_use") }, () => {
          task.pids = { bridge: process.pid, child: null };
          store.saveTask(task);
        });
      if (!acquired.ok) {
        blockTask(task, acquired.reason);
        store.saveTask(task);
        return { exitCode: EXIT.blocked, summary: summarize(task) };
      }
      fixedIsolation = acquired.isolation;
      task.isolation = acquired.isolation;
      if (acquired.forced) {
        const note = "isolamento trocado para worktree: outro executor está ativo; integre com duo apply";
        task.limitations.push(note);
        store.updateRun(run.runId, (fresh) => { fresh.decisions.push({ at: new Date().toISOString(), taskId: task.taskId, kind: "note", text: note }); });
      }
      store.saveTask(task);
      let out: DelegateOutcome;
      const cleanups: (() => void)[] = [];
      try {
        const timeoutSec = opts.timeoutSecOverride ?? req.limits?.timeoutSec ?? cfg.limits.timeoutSec;
        const codexHome = env.CODEX_HOME ?? join(authPaths.home, ".codex");
        out = await execute({ req: execReq, task, run, cfg, store, projectRoot, env, authPaths, lock, ...gate.gates, resuming, adaptive, catalog, chainId: rootId, timeoutSec, codexHome, excludePaths: chain.snapshotExcludedPaths ?? [], ...(opts.signal ? { signal: opts.signal } : {}), ...(opts.gemini ? { gemini: opts.gemini } : {}), cleanups });
      } finally {
        for (const fn of cleanups) { try { fn(); } catch { /* liberação nunca impede o resultado */ } }
        lock.release();
      }
      if (reuseImage || task.needs.includes("computer_use") || !adaptive || (!out.verificationFailed && !out.quotaExceeded && !out.capacityUntil) || opts.signal?.aborted || store.loadRun(run.runId)?.cancelled) return out;
      if (!chainPolicy(store.loadChain(run.runId, rootId)!, { maxAttempts: cfg.routing.adaptive.maxAttempts }).canRetry) {
        task.limitations.push(`sem nova tentativa: routing.adaptive.maxAttempts=${cfg.routing.adaptive.maxAttempts}`);
        store.saveTask(task);
        return { exitCode: out.exitCode, summary: summarize(task) };
      }
      if (task.isolation === "in-place" && (task.verification?.filesChangedActual.length
        || (task.base && diffStates(projectRoot, baseState(task), entries.map((e) => e.rel)).changed.some((p) => !p.startsWith(".duo/"))))) {
        task.limitations.push(`${out.quotaExceeded || out.capacityUntil ? "fallback de cota/capacidade não aplicado" : "escalada não aplicada"}: a tentativa alterou arquivos in-place; decida no cérebro`);
        store.saveTask(task);
        return { exitCode: out.exitCode, summary: summarize(task) };
      }
      minimumEffort = chainPolicy(store.loadChain(run.runId, rootId)!).minimumEffort;
      let retryExecutor = task.executor;
      let attemptReason: ChainAttempt["reason"];
      let nextSelection: ModelSelection;
      if (out.quotaExceeded || out.capacityUntil) {
        const capacity = !out.quotaExceeded;
        if (!capacity && task.executor === "codex") catalog = await loadCatalog(store, cfg, { env }).catch(() => catalog);
        const exhausted = quotaStates(store)[task.executor];
        const currentTier = chainPolicy(store.loadChain(run.runId, rootId)!).floor;
        const evals = await availableCandidates(currentTier);
        // Capacidade e cota de modelos específicos: primeiro outro modelo do mesmo fornecedor, depois o outro fornecedor.
        const eligibility = { kind: task.kind, fixedIsolation, cfg, platform: opts.gemini?.platform ?? process.platform, ...(opts.gemini?.verified ? { verified: opts.gemini.verified } : {}),
          ...imageEligibility(projectRoot, req, cfg, store) };
        const providers = alternateProviders(task.executor, eligibility, { sameFirst: Boolean(capacity || exhausted?.affectedModels) });
        const selectAt = (executor: Provider, list = evals) => selectModel(catalog, cfg, executor, currentTier, { candidates: list, floor: currentTier, needs: req.needs, writes: isWriteKind(req.kind), minimumEffort, allowDowngrade: false });
        // Independência do cérebro aplicada aos candidatos ANTES da seleção: o 2º modelo do mesmo cliente ainda concorre.
        const independent = markBrainUnavailable(evals, req, catalog);
        const scoreOf = (executor: Provider, model: string) => evals.find((e) => e.executor === executor && e.model === model)?.score ?? Number.NEGATIVE_INFINITY;
        const sameFirst = Boolean(capacity || exhausted?.affectedModels);
        // Independência do cérebro antes do placar: um candidato independente vence o próprio modelo do cérebro.
        // Se só sobrar o do cérebro, a escolha segue e o portão de independência bloqueia com "faça no cérebro".
        const next = pickAlternate(providers, sameFirst,
          (executor) => selectAt(executor, independent),
          scoreOf) ?? pickAlternate(providers, sameFirst, (executor) => selectAt(executor), scoreOf);
        if (!next) {
          task.outcome = `${capacity ? `${task.executor} sem capacidade para ${task.model.requested ?? "o modelo padrão"} até ${out.capacityUntil}` : `limite/cota do ${task.executor} esgotada até ${exhausted?.resetsAt ?? "reset desconhecido"}`}; nenhum modelo equivalente de nível ${currentTier} ou superior${minimumEffort ? ` com esforço >= ${minimumEffort}` : ""} estava disponível. Retome com duo delegate --resume ${task.taskId}.`;
          store.saveTask(task);
          return { exitCode: EXIT.blocked, summary: summarize(task) };
        }
        attemptReason = capacity ? "capacity" : "quota";
        retryExecutor = next.executor;
        nextSelection = { ...next.selected, reason: [`fallback de ${capacity ? "capacidade" : "cota"}: modelo equivalente selecionado`, ...next.selected.reason] };
      } else {
        attemptReason = "escalation";
        const pc = catalog?.providers[task.executor];
        if (!pc?.ok || pc.stale) {
          task.limitations.push("escalada não aplicada: catálogo indisponível para confirmar o próximo modelo/esforço");
          store.saveTask(task);
          return { exitCode: out.exitCode, summary: summarize(task) };
        }
        const currentTier = chainPolicy(store.loadChain(run.runId, rootId)!).floor;
        const nextTier: Tier | undefined = TIERS[tierRank(currentTier) + 1];
        // Fixações explícitas nunca são substituídas; só repetir se há um aumento real disponível.
        if (origin.model === "explicit" || !nextTier) {
          const info: ModelInfo | null = task.model.requested && catalog ? findModel(catalog, task.executor, task.model.requested) : null;
          const nextEffort: DelegationRequest["effort"] | null = originalReq.effort ?? (info ? selectEffort("deep", info, { escalateToMax: true, minimum: minimumEffort }) : null);
          if (!task.model.requested || !nextEffort || effortRank(nextEffort) <= effortRank(task.effort?.requested)) return out;
          nextSelection = { model: task.model.requested, effort: nextEffort, tier: currentTier, reason: ["mesmo modelo, esforço máximo suportado"] };
        } else {
          const selected = selectModel(catalog, cfg, task.executor, nextTier, { candidates: await availableCandidates(nextTier), floor: nextTier, needs: req.needs, writes: isWriteKind(req.kind), minimumEffort, allowDowngrade: false });
          if (!selected) {
            task.limitations.push(`escalada não aplicada: nenhum modelo elegível de nível ${nextTier} ou superior`);
            store.saveTask(task);
            return { exitCode: out.exitCode, summary: summarize(task) };
          }
          nextSelection = { ...selected, effort: originalReq.effort && effortRank(originalReq.effort) >= effortRank(minimumEffort) ? originalReq.effort : selected.effort };
        }
      }
      task = newTask(originalReq, run, store, cfg);
      task.isolation = fixedIsolation ?? task.isolation;
      task.executor = retryExecutor;
      task.requestHash = chain.requestHash;
      task.model.requested = nextSelection.model;
      task.effort = { requested: nextSelection.effort };
      task.selection = { adaptive: true, chainId: rootId, tier: nextSelection.tier, complexitySignals: assessment.signals,
        model: task.model.requested, effort: nextSelection.effort, reason: nextSelection.reason,
        attempt: policy.attempts + 1, attemptOf: rootId, chainRoot: rootId };
      appendAttempt(task, attemptReason, nextSelection.tier, nextSelection.effort);
      resuming = false;
    }
  } finally {
    // leitura do run que falha não pode impedir a liberação do dono da cadeia
    let cancelled = false;
    try { cancelled = store.loadRun(run.runId)?.cancelled === true; } catch { /* libera do mesmo jeito */ }
    store.updateChain(run.runId, chain.chainId, (fresh) => {
      if (fresh.owner?.nonce !== owner.nonce) return;
      fresh.status = cancelled ? "cancelled" : chainStatus(task.state === "running" ? "blocked" : task.state);
      fresh.owner = null;
    });
  }
}

type ExecCtx = Gates & {
  req: DelegationRequest;
  task: Task;
  run: Run;
  cfg: DuoConfig;
  store: Store;
  projectRoot: string;
  env: NodeJS.ProcessEnv;
  authPaths: AuthPaths;
  lock: ExecutorSlots;
  resuming: boolean;
  adaptive: boolean;
  catalog: Catalog | null;
  chainId: string;
  timeoutSec: number;
  codexHome: string;
  excludePaths: string[];
  signal?: AbortSignal;
  gemini?: GeminiDelegateOptions;
  /** Liberações registradas pela execução (posse do estado do gemini, pasta da tentativa); a chamadora sempre roda. */
  cleanups?: (() => void)[];
};

function auditCollector(task: Task, attemptSinceMs: number): ComputerUseCollector {
  const start = task.history.find(entry => entry.to === "running")?.at ?? task.createdAt;
  return new ComputerUseCollector({ apps: task.apps, artifactsDir: task.artifactsDir, sinceMs: Date.parse(start),
    attemptSinceMs, priorEvidence: task.evidence?.computerUse });
}

function recordGeminiImage(task: Task, r: ReturnType<typeof placeGeminiImage>): void {
  for (const l of r.limitations) if (!task.limitations.includes(l)) task.limitations.push(l);
  const { geminiImagePending: _old, geminiImageFormatMismatch: _oldMismatch, geminiImage: prevImage, ...base } = task.evidence ?? {};
  // Com formato errado a imagem colocada antes deixa de valer: o alvo não recebe a imagem desta tentativa.
  const rest = r.formatMismatch ? { ...base, geminiImageFormatMismatch: r.formatMismatch } : { ...base, ...(prevImage ? { geminiImage: prevImage } : {}) };
  task.evidence = { ...rest, ...(r.image ? { geminiImage: { source: "agy generate_image" as const, ...r.image, imageModel: null } } : {}), ...(r.pending ? { geminiImagePending: r.pending } : {}) };
}

async function execute(ctx: ExecCtx): Promise<DelegateOutcome> {
  const { req, task, run, cfg, store, projectRoot, env, lock, entries } = ctx;
  const computerUse = task.needs.includes("computer_use");
  const scopeRels = entries.map((e) => e.rel);
  const snapshotDir = join(task.artifactsDir, "snapshot");
  const worktreeMode = task.isolation === "worktree";
  const block = (reason: string): DelegateOutcome => {
    blockTask(task, reason);
    store.saveTask(task);
    return { exitCode: EXIT.blocked, summary: summarize(task) };
  };

  // Estado base (preservado entre tentativas para que a retomada não repita mudanças).
  let alreadyModified: string[] = [];
  // Em toda tentativa (a retomada não refaz o snapshot), antes de ler o checkout, criar a worktree ou iniciar o executor.
  const inherited = worktreeMode ? inheritedConfigRefusal() : null;
  if (inherited) return block(inherited.error);
  if (!task.base) {
    const state = captureState(projectRoot, scopeRels);
    const dirtyInScope = dirtyPaths(projectRoot).filter((p) => !p.startsWith(".duo/") && inScope(p, entries));
    if (worktreeMode) {
      if (!state.head) return block("isolation=worktree requer ao menos um commit");
    } else if (isWriteKind(task.kind)) {
      const snap = snapshotFiles(projectRoot, state.scopeFiles, snapshotDir, cfg.limits.maxSnapshotBytes);
      if (snap.skipped.length) task.limitations.push(`snapshot excedeu o limite; diff exato indisponível para: ${snap.skipped.join(", ")}`);
    }
    task.base = { head: state.head, snapshot: null, dirtyInScope, hashes: state.hashes };
  } else if (!worktreeMode) {
    alreadyModified = diffStates(projectRoot, baseState(task), scopeRels).changed.filter((p) => !p.startsWith(".duo/"));
  }

  let execCwd = projectRoot;
  if (worktreeMode) {
    const parent = join(store.base, "worktrees");
    const wt = task.worktree ?? join(parent, task.taskId);
    if (relative(parent, dirname(wt))) return block(`a worktree salva está fora da pasta de worktrees: ${wt}`);
    // Confere de cima para baixo para não seguir um link da pasta de estado.
    for (const dir of [store.base, parent]) {
      if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) return block(`a pasta de estado ${dir} é um link; remova o link antes de delegar`);
    }
    // Worktree já registrada que sumiu (movida ou apagada): recriar trocaria a base da conversa e deixaria as edições
    // parciais de fora do patch. Bloqueia antes de mexer no snapshot ou iniciar o executor.
    if (task.worktree && !existsSync(wt)) return block(`a worktree da tarefa não está mais em ${wt} (movida ou apagada); devolva-a ao lugar ou comece uma tarefa nova`);
    // Uma tarefa antiga pode retomar sob uma pasta que perdeu o modo privado.
    if (process.platform !== "win32") {
      if (!task.worktree) mkdirSync(parent, { recursive: true, mode: 0o700 });
      try {
        const fd = openSync(parent, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
        try { fchmodSync(fd, 0o700); } finally { closeSync(fd); }
      } catch (error) {
        return block(`não foi possível manter a pasta de worktrees ${parent} só do dono (${(error as NodeJS.ErrnoException).code ?? String(error)}); ajuste a permissão (chmod 700) e tente de novo`);
      }
    }
    // Só uma worktree ainda não registrada é criada: a registrada só é conferida ou recusada.
    if (!task.worktree && !existsSync(wt)) {
      const r = worktreeAdd(projectRoot, wt, task.base.head as string);
      if (!r.ok) return block(`falha ao criar worktree: ${redact(r.stderr.slice(0, 300))}`);
      const snapshot = worktreeSnapshot(projectRoot, wt, { excludePaths: ctx.excludePaths, deny: cfg.scope.deny, maxBytes: cfg.limits.maxSnapshotBytes });
      const drift = !snapshot.ok ? [] : diffStates(projectRoot, baseState(task), scopeRels).changed.filter((rel) => !rel.startsWith(".duo/") && inScope(rel, entries));
      if (!snapshot.ok || headCommit(projectRoot) !== task.base.head || drift.length) {
        // Só descarta a cópia recém-criada; nenhum executor chegou a escrever nela.
        const removed = git(projectRoot, ["worktree", "remove", "--force", wt]);
        if (!removed.ok) task.limitations.push(`não foi possível remover snapshot incompleto: ${wt}`);
        task.base = null;
        return block(snapshot.ok ? `o projeto mudou durante o snapshot: ${drift.join(", ") || "HEAD"}; tente novamente` : `falha no snapshot da worktree: ${redact(snapshot.error)}`);
      }
      task.base.snapshot = snapshot.snapshot;
      try { task.worktreeId = dirIdent(wt); } catch { /* sem identidade: a retomada fica só com o registro do git */ }
      const links = computerUse ? { linked: [] as string[], failed: [] as string[] } : linkIntoWorktree(projectRoot, wt, cfg.limits.worktreeLinks, ctx.excludePaths);
      task.worktreeLinks = task.executor === "gemini" ? [...links.linked, ".agents"] : links.linked;
      if (links.failed.length) task.limitations.push(`links indisponíveis na worktree: ${links.failed.join(", ")}`);
    } else if (!task.worktree) {
      return block(`worktree com snapshot incompleto: ${wt}; remova a cópia antes de retomar`);
    } else if (!isLinkedWorktree(projectRoot, wt) || !sameWorktree(task, wt)) {
      return block(`a worktree salva não é mais uma worktree registrada deste repositório (link ou outro checkout?): ${wt}`);
    } else if (ctx.resuming && !computerUse) {
      alreadyModified = worktreePatch(wt, (task.base.snapshot ?? task.base.head) as string, task.worktreeLinks, projectRoot, task.base.head ?? undefined).files;
    }
    task.worktree = wt;
    execCwd = realpathSync(wt);
  }

  let releaseClaim: (() => void) | null = null;
  let gemPrep: { home: string; chainDir: string; chainIdent: string; attempt: ReturnType<typeof attemptTmpDir>; logPath: string; profilePath: string | null; gateFiles: { path: string; text: string }[] } | null = null;
  if (task.executor === "gemini" || "pendingImage" in ctx) {
    // Windows: o agy carrega codeium.yaml e variantes da própria pasta de trabalho e de todas acima, até a raiz do disco
    // (fatos da Fase 0). Recusa antes do HOME privado e do gate; a mensagem traz só o nome e a distância, não o caminho.
    // Segunda barreira (os portões já olharam antes do snapshot): pega um arquivo gravado na worktree numa tentativa anterior.
    if ((ctx.gemini?.platform ?? process.platform) === "win32") {
      const problem = agyWorktreeConfigProblem(execCwd, env);
      if (problem) return block(problem);
    }
    // Raiz do estado pela plataforma real (a mesma que o apply usa para remover); a injetada só muda o perfil.
    let chainDir: string;
    try { chainDir = chainStateDir(projectRoot, ctx.chainId, env); }
    catch (e) { return block(`estado privado do gemini: ${(e as Error).message}`); }
    task.geminiStateDir = chainDir;
    task.geminiChainId = ctx.chainId;
    releaseClaim = claimChainState(chainDir);
    ctx.cleanups?.push(releaseClaim);
    // Estado retomado com link ou junção (recusa esperada): bloqueio registrado, nunca exceção depois de salvar a task.
    let home: string;
    try {
      sweepStaleAttempts(chainDir);
      home = createPrivateHome(chainDir, env, ctx.gemini?.platform ?? process.platform).home;
    } catch (e) { return block(`estado privado do gemini: ${(e as Error).message}`); }
    // Worktree criada para outro executor (troca no --resume): o .agents do gate nunca entra no patch.
    if (!(task.worktreeLinks ?? []).includes(".agents")) { task.worktreeLinks = [...(task.worktreeLinks ?? []), ".agents"]; store.saveTask(task); }
    const links = (task.worktreeLinks ?? []).filter((l) => l !== ".agents");
    const t = resolveGeminiTargets(execCwd, isWriteKind(task.kind) ? entries.map((e) => ({ rel: e.rel, isDir: e.isDir })) : [], links);
    if (!t.ok) return block(`alvos do gemini: ${t.reason}`);
    for (const target of t.targets) for (const d of target.missingAncestors) mkdirSync(d, { recursive: true });
    if ("pendingImage" in ctx) {
      if (!worktreeMode || !ctx.resuming) return block("colocação de imagem pendente exige retomada em worktree");
      transition(task, "running", "retomando a colocação da imagem sem nova geração");
      store.saveTask(task);
      const current = store.loadRun(run.runId);
      if (!current || !lock.intact()) return block("run ou vaga indisponível antes da colocação da imagem");
      if (current.cancelled || ctx.signal?.aborted) {
        transition(task, "cancelled", "cancelado antes da colocação da imagem");
        store.saveTask(task);
        return { exitCode: EXIT.cancelled, summary: summarize(task) };
      }
      const targetRel = entries[0]!.rel;
      const placed = placeGeminiImage({ pendingOnly: ctx.pendingImage, worktree: execCwd, targetRel });
      recordGeminiImage(task, placed);
      return finishAttempt(ctx, execCwd, placed, block, null);
    }
    let attempt: ReturnType<typeof attemptTmpDir>;
    try { attempt = attemptTmpDir(chainDir); } catch (e) { return block(`estado privado do gemini: ${(e as Error).message}`); }
    ctx.cleanups?.push(() => attempt.cleanup());
    let files: ReturnType<typeof writeGateFiles>;
    try {
      files = writeGateFiles(execCwd, home, { worktreeRoot: execCwd, write: t.targets.map((x) => ({ rel: x.rel, isDir: x.isDir })), deny: cfg.scope.deny, readOnly: !isWriteKind(task.kind), images: task.needs.includes("image_generation") },
        { nodePath: ctx.gemini?.gate?.nodePath ?? process.execPath, ...(ctx.gemini?.gate?.platform ? { platform: ctx.gemini.gate.platform } : {}),
          ...(ctx.gemini?.gate?.hookScript ? { hookScript: ctx.gemini.gate.hookScript } : {}), ...(ctx.gemini?.gate?.timeoutSec ? { timeoutSec: ctx.gemini.gate.timeoutSec } : {}) });
    } catch (e) {
      // Caminho que a linha do hook não aceita (aspas no perfil do Windows, por exemplo): bloqueio registrado e retomável.
      // A pasta da tentativa sai no finally de quem chamou (ctx.cleanups): uma falha ao remover não esconde o bloqueio.
      return block(`gate do gemini: ${(e as Error).message}`);
    }
    let profilePath: string | null = null;
    if ((ctx.gemini?.platform ?? process.platform) !== "win32" && ctx.gemini?.sandbox !== false) {
      const prof = buildProfile({ worktreeRoot: execCwd, targets: t.targets, denyGlobs: cfg.scope.deny, privateHome: home, tmpDir: attempt.path, gateLog: files.logPath });
      if (!prof.ok) return block(`perfil sandbox-exec: ${prof.reason}`);
      profilePath = join(home, "duo-gate", "profile.sb");
      replaceFile(profilePath, prof.profile, 0o644);
    }
    // Bytes do hook e da allowlist como gerados: no Windows o hook é a única trava, conferida de novo no spawn.
    const gateFiles = [{ path: files.hooksPath, text: files.hooksText }, { path: files.allowlistPath, text: files.allowlistText }];
    let chainIdent: string;
    try { chainIdent = dirIdent(chainDir); } catch (e) { return block(`estado privado do gemini: ${(e as Error).message}`); }
    gemPrep = { home, chainDir, chainIdent, attempt, logPath: files.logPath, profilePath, gateFiles };
  }

  const promptTask = computerUse ? { ...task, objective: req.objective, constraints: req.constraints ?? [], acceptanceCriteria: req.acceptance.criteria, acceptanceCommands: [] } : task;
  const prompt = buildExecutorPrompt(promptTask, {
    dirtyInScope: task.base.dirtyInScope,
    resume: ctx.resuming ? { alreadyModified } : null,
    worktree: worktreeMode,
    ...(req.context?.interfaces ? { interfaces: req.context.interfaces } : {}),
    ...(req.context?.decisions ? { decisions: req.context.decisions } : {}),
    ...(req.context?.notes ? { notes: req.context.notes } : {}),
  });
  const promptBytes = Buffer.byteLength(prompt);
  if (promptBytes > cfg.limits.maxPromptBytes) {
    return block(`contexto de ${promptBytes} bytes excede limits.maxPromptBytes (${cfg.limits.maxPromptBytes}); reduza o contexto sem remover requisitos`);
  }
  if (!computerUse) writeFileSync(join(task.artifactsDir, "prompt.txt"), redact(prompt));

  const writes = isWriteKind(task.kind);
  const { env: execEnv } = childEnv(env, { DUO_DEPTH: "1", DUO_TASK_ID: task.taskId, DUO_RUN_ID: run.runId, DUO_ATTEMPT: String(chainPolicy(store.loadChain(run.runId, ctx.chainId)!).attempts) });
  const adapter = ADAPTERS[task.executor];
  const effectiveCodexConfig = task.executor === "codex" ? await readEffectiveCodexConfig({
    cwd: execCwd, env: execEnv, resolved: ctx.resolved,
    ignoreUserConfig: cfg.executors.codex.ignoreUserConfig && ctx.caps.flags.ignoreUserConfig,
  }) : null;
  let plan: ReturnType<ExecutorAdapter["plan"]>;
  try {
    const input: Parameters<ExecutorAdapter["plan"]>[0] = {
    resolved: ctx.resolved,
    caps: ctx.caps,
    cfg,
    cwd: execCwd,
    kind: task.kind,
    prompt,
    writableAbs: writes ? entries.map((e) => ({ abs: join(execCwd, ...e.rel.split("/")), isDir: e.isDir })) : [],
    denyGlobs: cfg.scope.deny,
    acceptanceArgv: task.acceptanceCommands.map((c) => c.argv),
    needs: task.needs,
    ...(task.apps !== undefined ? { apps: task.apps } : {}),
    model: task.model.requested,
    effort: req.effort,
    resumeSessionId: ctx.resuming ? task.native.sessionId : null,
    artifactsDir: task.artifactsDir,
    env: execEnv,
    ...(gemPrep ? { gemini: { privateHome: gemPrep.home, tmpDir: gemPrep.attempt.path, profilePath: gemPrep.profilePath } } : {}),
    };
    const gemAdapter = task.executor === "gemini" && (ctx.gemini?.verified || ctx.gemini?.platform)
      ? new GeminiAdapter({ ...(ctx.gemini.verified ? { verified: ctx.gemini.verified } : {}), ...(ctx.gemini.platform ? { platform: ctx.gemini.platform } : {}) }) : adapter;
    plan = adapter instanceof CodexAdapter ? adapter.plan(input, effectiveCodexConfig) : gemAdapter.plan(input);
  } catch (e) {
    gemPrep?.attempt.cleanup();
    return block(`não foi possível montar a invocação do ${task.executor}: ${(e as Error).message}`);
  }
  // Valida o plano efetivo: flags ausentes não excluem fontes, e a worktree
  // pode carregar settings diferentes das que estavam no diretório do cérebro.
  const sourceIndex = plan.args.indexOf("--setting-sources");
  // O agy da checagem de login (agy models, com o HOME privado da cadeia) também tem de ser o binário verificado.
  if (gemPrep && ctx.agyId && launcherIdentity(ctx.resolved) !== ctx.agyId) return block("o executável do agy mudou desde a verificação da versão (atualização externa?); rode de novo para verificar a versão nova");
  const auth = gemPrep ? geminiAuthPreflight(ctx.resolved, plan.env, cfg, gemPrep.profilePath, { cwd: gemPrep.attempt.path, parentEnv: env, platform: ctx.gemini?.platform ?? process.platform, privateRoots: [gemPrep.home, gemPrep.attempt.path], ...(ctx.agyId ? { launcherId: ctx.agyId } : {}) }) : await checkAuth(task.executor, ctx.resolved, cfg, { ...ctx.authPaths, projectRoot: plan.cwd }, plan.env, {
    settingSources: sourceIndex < 0 ? "" : plan.args[sourceIndex + 1] ?? "",
    ignoreUserConfig: plan.args.includes("--ignore-user-config"),
    effectiveCodexConfig,
  });
  const authReason = authBlockReason(auth);
  if (authReason) return block(`autenticação/cobrança: ${authReason}`);
  // Imagem do Gemini: a cota semanal zerada só aparece no `agy usage` (o subagente falharia com 429 depois de cobrar).
  if (gemPrep && task.needs.includes("image_generation")) {
    const usage = geminiUsageProbe(ctx.resolved, plan.env, gemPrep.profilePath, { cwd: gemPrep.attempt.path, privateRoots: [gemPrep.home, gemPrep.attempt.path], ...(ctx.agyId ? { launcherId: ctx.agyId } : {}) });
    const exhausted = usage.ok ? geminiWeeklyExhausted(usage.text) : null;
    if (!usage.ok) task.limitations.push("agy usage indisponível; cota do Gemini não conferida antes da imagem");
    if (exhausted) {
      saveGeminiImageQuota(store, exhausted.reset);
      return block(geminiImageQuotaMessage(exhausted.reset ?? "desconhecido"));
    }
  }
  // Windows sem sandbox do sistema: retrato do checkout e das configs reais (conferência que só avisa), antes da última
  // olhada nas configs do agy e antes de cobrar a invocação. Sem o marcador gravado o agy não sobe. A ponte guarda o
  // retrato em memória para a comparação (o executor não o alcança); o arquivo serve à recuperação.
  const driftCheck = !!gemPrep && (ctx.gemini?.platform ?? process.platform) === "win32";
  const driftAttempt = gemPrep ? basename(gemPrep.attempt.path) : "";
  let driftMarker: DriftMarker | null = null;
  if (driftCheck) {
    // conferência da tentativa anterior ainda pendente (retomada): termina ou fica no histórico antes do novo retrato
    if (hasDriftMarker(task)) { try { finishDrift(store, task, env, { executorAlive: executorMaybeAlive(task.pids.child, task.pids.childExited, task.pids.leaderExited) }); } catch { /* fica no histórico como incompleta */ } }
    try { driftMarker = withDriftLock(task, () => { const m = startDrift(task, projectRoot, env, driftAttempt); store.saveTask(task); return m; }); }
    catch (error) { return block(`conferência pós-tarefa: não foi possível gravar o retrato inicial (${(error as Error).message})`); }
  }
  // bloqueio entre o retrato e o spawn: nenhum executor rodou nesta tentativa
  const blockBeforeSpawn = (reason: string) => { if (driftMarker) abandonDrift(task, driftAttempt); return block(reason); };
  // Fim do executor confirmado antes de comparar; vivo, a conferência fica pendente e a recuperação termina depois.
  const settleDrift = () => {
    if (!driftMarker) return;
    try { finishDrift(store, task, env, { executorAlive: !!task.pids.child && executorMaybeAlive(task.pids.child, task.pids.childExited, task.pids.leaderExited), marker: driftMarker }); }
    catch { failDrift(task, driftAttempt); }
  };
  writeJsonAtomic(join(task.artifactsDir, "invocation.json"), redactDeep({ command: plan.command, args: plan.args, cwd: plan.cwd, enforced: plan.enforced }));

  // Toda execução marca a passagem para o spawn antes de contar a invocação: se a ponte morrer entre o spawn e o
  // registro do pid, a vaga fica ocupada até recuperação confirmada. Sem o marcador (vaga perdida, falha ao gravar)
  // o executor não sobe e nenhuma invocação é cobrada.
  try { lock.markSpawning(plan); }
  catch (error) { return blockBeforeSpawn(`vaga do executor indisponível antes do spawn: ${(error as Error).message}`); }
  // Pasta da cadeia revalidada desde a raiz do estado (sem link no caminho, sem criar nada) e pela identidade guardada
  // na preparação; hook/allowlist iguais aos bytes gerados (leitura limitada, sem seguir link nem bloquear).
  const chainMoved = (g: NonNullable<typeof gemPrep>): string | null => {
    try {
      return chainStateDir(projectRoot, ctx.chainId, env, process.platform, false) === g.chainDir && dirIdent(g.chainDir) === g.chainIdent
        ? null : "pasta de estado do gemini mudou desde a preparação";
    } catch (e) { return `estado privado do gemini: ${(e as Error).message}`; }
  };
  const gateChanged = (g: NonNullable<typeof gemPrep>): string | null => {
    for (const f of g.gateFiles) {
      // pasta do arquivo (.agents na worktree, duo-gate no perfil) também sem link
      try { const dir = lstatSync(dirname(f.path)); if (!dir.isDirectory() || dir.isSymbolicLink()) return `gate do gemini redirecionado antes do início (${basename(dirname(f.path))})`; }
      catch { return `gate do gemini ausente ou trocado antes do início (${basename(f.path)})`; }
      const now = readRegularBounded(f.path, Buffer.byteLength(f.text));
      if (now === null) return `gate do gemini ausente ou trocado antes do início (${basename(f.path)})`;
      if (now !== f.text) return `gate do gemini alterado antes do início (${basename(f.path)})`;
    }
    return null;
  };
  // Última olhada antes do spawn, depois de toda espera (login de até 30 s, vaga de até 5 s): uma config nova na
  // worktree seria carregada pelo agy, e um agy atualizado por fora não é a versão verificada.
  if (gemPrep) {
    const problem = (ctx.gemini?.platform ?? process.platform) === "win32" ? agyWorktreeConfigProblem(plan.cwd, env) : null;
    if (problem) return blockBeforeSpawn(problem);
    const prep = chainMoved(gemPrep) ?? gateChanged(gemPrep); // antes da cobrança: bloqueio sem gastar invocação
    if (prep) return blockBeforeSpawn(prep);
    try { assertNoPrivateMcp(gemPrep.home); } catch (e) { return blockBeforeSpawn((e as Error).message); }
    if (ctx.agyId && launcherIdentity(ctx.resolved) !== ctx.agyId) return blockBeforeSpawn("o executável do agy mudou desde a verificação da versão (atualização externa?); rode de novo para verificar a versão nova");
  }
  let policyReason: string | null = null;
  store.updateRun(run.runId, (fresh) => {
    policyReason = policyBlockReason(req, cfg, fresh);
    if (!policyReason) fresh.invocations++;
  });
  if (policyReason) return blockBeforeSpawn(`política: ${policyReason}`);
  if (computerUse) delete task.blockedReason;
  transition(task, "running", ctx.resuming ? "retomando execução" : "executor iniciado");
  task.invocations++;
  store.saveTask(task);
  store.telemetry({ event: "task_started", runId: run.runId, taskId: task.taskId, brain: task.brain, executor: task.executor, kind: task.kind, resumed: ctx.resuming });

  const attemptSince = Date.parse(task.history.at(-1)!.at);
  const previousNativeSessionId = task.native.sessionId;
  const collector = computerUse ? auditCollector(task, attemptSince) : null;
  const nativeAbort = new AbortController();
  const parser = collector && adapter instanceof CodexAdapter ? adapter.parser(id => {
    if (typeof id !== "string" || !/^[0-9a-f-]{16,64}$/i.test(id) || (task.native.sessionId && task.native.sessionId !== id)) {
      collector.violate("native_session_mismatch");
    } else task.native.sessionId = id;
  }, () => collector.violate("unknown_or_incomplete_audit")) : gemPrep ? (adapter as GeminiAdapter).parser(gemPrep.logPath, ctx.gemini?.gate?.timeoutSec ?? 10) : adapter.parser();
  // Ferramenta que rodou sem liberação do gate (hook falhou e o agy ≥1.5.25 liberou): encerra o executor na hora.
  const checkGate = (): void => {
    if (nativeFailure) return;
    let breach: string | null | undefined;
    try { breach = parser.gateBreach?.(Date.now()); } catch (e) { breach = `contenção do Gemini quebrada: auditoria do gate falhou (${(e as Error).message}); executor encerrado; resultado não integrado`; }
    if (breach) { nativeFailure = breach; nativeAbort.abort(); }
  };
  let gateWatch: ReturnType<typeof setInterval> | null = null;
  let nativeFailure: string | null = null;
  // Identidade única (catalog.ts): estrita para autorizar; alias de família não resolvido nunca vale como pedido exato.
  const sameModel = (executor: Provider, a: string, b: string): boolean => sameModelIdentity(ctx.catalog, executor, a, b, "strict");
  // Relatório do cliente contra o pedido: pode omitir a variante [1m] do pedido, nunca acrescentá-la.
  const matchesRequest = (reported: string): boolean => !!task.model.requested && reportedMatchesRequested(ctx.catalog, task.executor, task.model.requested, reported);
  const confirmNative = (reported: string | null, effort = task.effort?.requested ?? null): string | null => {
    // Relatório que corresponde ao pedido (inclusive sem a variante [1m]) é confirmado pela identidade do pedido.
    const model = reported && matchesRequest(reported) ? task.model.requested : reported;
    const policy = chainPolicy(store.loadChain(run.runId, ctx.chainId)!);
    const automatic = policy.automatic || !!(model && task.model.requested && !matchesRequest(model));
    const confirm = (floor: Tier) => confirmFloor({ catalog: ctx.catalog, cfg, executor: task.executor, model, floor,
      effort, automatic, needs: task.needs, minimumEffort: policy.minimumEffort });
    // Mesmo critério do pré-execução: o esforço vale contra o nível do modelo que de fato rodou (nunca abaixo do piso).
    const probe = confirm(policy.floor);
    const checked = probe.ok && tierRank(probe.tier) > tierRank(policy.floor) ? confirm(probe.tier) : probe;
    if (checked.ok && effortRank(checked.effort) > effortRank(policy.minimumEffort)) {
      store.updateChain(run.runId, ctx.chainId, (fresh) => { fresh.minEffort = maxEffort(fresh.minEffort, checked.effort); });
    }
    if (!checked.ok) return `modelo efetivo ${model ?? "desconhecido"} abaixo do piso ${policy.floor} ou não confirmável: ${checked.reason}; resultado não integrado`;
    if (model) {
      const info: ModelInfo = (ctx.catalog && findModel(ctx.catalog, task.executor, model))
        ?? { provider: task.executor, id: model, aliases: [], displayName: model, description: "", efforts: [], contextWindow: null, vendorRecommended: false, legacy: false, capabilities: [] };
      // Variante com cobrança extra (ex.: [1m]) só vale se foi exatamente a pedida ou está autorizada (ciência + include).
      const exactRequest = matchesRequest(model);
      if (extraUsage(info) && !exactRequest && !automaticModelAllowed(info, cfg)) {
        return `modelo efetivo ${info.id} consome créditos extras e não está autorizado (billing.acknowledgeUnverifiableExtraUsage + routing.include); resultado não integrado`;
      }
      // O executor nunca pode ser o próprio modelo do cérebro (a revisão/implementação perderia a independência).
      const brainModel = ctx.req.brainModel;
      if (brainModel && task.executor === task.brain) {
        if (sameBaseModel(ctx.catalog, task.executor, model, brainModel)) {
          return `o executor rodou no próprio modelo do cérebro (${info.id}); resultado não integrado — faça no cérebro ou delegue a outro modelo`;
        }
      }
    }
    return null;
  };
  let lastObserved: string | null = null;
  const eventsPath = join(task.artifactsDir, "events.jsonl");
  const redactStdout = createStreamRedactor();
  let loggedBytes = 0;
  let nextActionCheckpoint = 1;
  let result: Awaited<ReturnType<typeof runProcess>>;
  // No Windows não há SIGTERM tratável: `duo cancel` só marca o run, e a ponte percebe aqui e encerra o executor.
  const cancelWatch = process.platform === "win32"
    ? setInterval(() => {
      // Erro de leitura (arquivo preso por um instante) não pode escapar do timer: tenta de novo no próximo ciclo.
      try { if (store.loadRun(run.runId)?.cancelled) nativeAbort.abort(); } catch { /* próximo ciclo */ }
    }, 300)
    : null;
  // Fronteira real do spawn: depois de toda gravação e espera (updateRun pode tentar de novo sob disputa). Recusa aqui
  // fica cobrada (os contadores do store só sobem): o caso exige trocar o binário numa janela de milissegundos e
  // gastar uma invocação é o lado seguro.
  const privateMcp = (home: string): string | null => { try { assertNoPrivateMcp(home); return null; } catch (e) { return (e as Error).message; } };
  const lastLook = gemPrep ? (((ctx.gemini?.platform ?? process.platform) === "win32" ? agyWorktreeConfigProblem(plan.cwd, env) : null)
    ?? chainMoved(gemPrep)
    ?? gateChanged(gemPrep)
    ?? privateMcp(gemPrep.home)
    ?? (ctx.agyId && launcherIdentity(ctx.resolved) !== ctx.agyId ? "o executável do agy mudou desde a verificação da versão (atualização externa?); rode de novo para verificar a versão nova" : null)) : null;
  if (lastLook) {
    if (cancelWatch) clearInterval(cancelWatch);
    return blockBeforeSpawn(lastLook);
  }
  // O duo cancel marca o run antes de ler as tasks, e a task já foi gravada "running": ou ele vê esta ponte rodando e a
  // encerra, ou ela vê o run cancelado aqui, na última olhada antes do spawn. Sem isto, um cancel que leu a task ainda
  // aprovada a cancelaria e a gravação "running" a reabriria.
  let cancelledNow: boolean;
  try {
    const latest = store.loadRun(run.runId);
    // Run sumido não sobe executor (o duo cancel não o encontraria), mas é falha de armazenamento, não cancelamento.
    if (!latest) { if (cancelWatch) clearInterval(cancelWatch); return blockBeforeSpawn("o registro do run sumiu antes do spawn; o executor não foi iniciado"); }
    cancelledNow = latest.cancelled === true;
  }
  catch (error) {
    if (cancelWatch) clearInterval(cancelWatch);
    return blockBeforeSpawn(`não foi possível conferir o cancelamento antes do spawn: ${(error as Error).message}`);
  }
  if (cancelledNow) {
    if (cancelWatch) clearInterval(cancelWatch);
    if (driftMarker) abandonDrift(task, driftAttempt);
    transition(task, "cancelled", "cancelado pelo usuário (duo cancel) antes do spawn");
    store.saveTask(task);
    return { exitCode: EXIT.cancelled, summary: summarize(task) };
  }
  try {
    if (gemPrep) gateWatch = setInterval(checkGate, 1000);
    result = await runProcess({
      command: plan.command,
      args: plan.args,
      cwd: plan.cwd,
      env: plan.env,
      stdin: plan.stdin,
      timeoutMs: ctx.timeoutSec * 1000,
      maxOutputBytes: cfg.limits.maxOutputBytes,
      firstSignal: plan.firstSignal,
      ...(gemPrep ? { trace: { label: "delegate agy", allowedRoots: [gemPrep.home, gemPrep.attempt.path, plan.cwd] } } : {}),
      signal: ctx.signal ? AbortSignal.any([ctx.signal, nativeAbort.signal]) : nativeAbort.signal,
      // No Windows o número do processo principal que saiu pode voltar a outro processo enquanto descendentes seguram
      // os pipes: o cancel nunca o sinaliza. A conferência só fecha com o fim da árvore (runProcess devolvido).
      ...(process.platform === "win32" ? { onExit: () => { if (task.pids.child) recordChildExit(store, task, task.pids.child, "leaderExited"); } } : {}),
      onSpawn: (pid) => {
        gemPrep?.attempt.setChildPid(pid);
        lock.registerChildPid(pid);
        task.pids.child = pid;
        delete task.pids.childExited;
        delete task.pids.leaderExited;
        store.saveTask(task);
      },
      onLine: (line) => {
        const violations = collector?.violationRevision;
        const sessionId = task.native.sessionId;
        parser.onLine(line);
        checkGate();
        collector?.onLine(line);
        if (collector && (collector.actionCount >= nextActionCheckpoint || collector.violationRevision !== violations || task.native.sessionId !== sessionId)) {
          if (collector.actionCount >= nextActionCheckpoint) nextActionCheckpoint = 2 * collector.actionCount;
          if (collector.hasViolations) nativeAbort.abort();
          task.evidence = { computerUse: collector.snapshot() };
          store.saveTask(task);
        }
        // Confere cada modelo novo do fluxo principal (init e fallback no meio do turno) assim que aparece.
        const observed = parser.observedModel?.();
        if (ctx.adaptive && observed && observed !== lastObserved && !nativeFailure) {
          lastObserved = observed;
          nativeFailure = confirmNative(observed);
          if (nativeFailure) nativeAbort.abort();
        }
        if (loggedBytes < MAX_EVENT_LOG_BYTES) {
          const safe = computerUse ? sanitizeComputerUseLine(line) : sanitizeEventLine(task.executor, line, redactStdout);
          loggedBytes += safe.length + 1;
          appendFileSync(eventsPath, `${safe}\n`);
        }
      },
      onOversizeLine: () => {
        // Evento descartado pode ser um passo de ferramenta: sem ele a conferência do gate fica incompleta.
        if (gemPrep && !nativeFailure) { nativeFailure = "contenção do Gemini quebrada: evento grande demais descartado (auditoria do gate incompleta); executor encerrado; resultado não integrado"; nativeAbort.abort(); }
        if (collector) {
          collector.violate("unknown_or_incomplete_audit");
          nativeAbort.abort();
          task.evidence = { computerUse: collector.snapshot() };
          store.saveTask(task);
        }
        // A linha descartada não passou pelo redator, que pode ter perdido o início de um bloco PEM: falha fechado e para o log.
        if (loggedBytes < MAX_EVENT_LOG_BYTES) {
          appendFileSync(eventsPath, `${JSON.stringify({ redacted: "oversize-line", note: "linha acima do limite descartada; log de eventos interrompido" })}\n`);
        }
        loggedBytes = MAX_EVENT_LOG_BYTES;
      },
    });
  } catch (e) {
    // Falha ao registrar o andamento (ex.: disco cheio): o executor já foi encerrado; a task não pode ficar "running".
    settleDrift();
    task.pids.child = null;
    if (computerUse) {
      delete task.blockedReason;
      transition(task, "failed", "falha ao auditar o andamento de computer use; detalhes omitidos");
      store.saveTask(task);
      return { exitCode: EXIT.failed, summary: summarize(task) };
    }
    try {
      return block(`falha ao registrar o andamento do executor (${(e as Error).message}); o executor foi encerrado`);
    } catch {
      throw e;
    }
  } finally {
    if (cancelWatch) clearInterval(cancelWatch);
    if (gateWatch) clearInterval(gateWatch);
  }
  // Saída do executor observada (código ou sinal): gravada antes da verificação e do aceite, que podem demorar. Sem
  // essa prova (o runProcess desistiu de esperar), o PID continua sinalizável.
  // O código de saída é do líder: no POSIX só grava com o grupo parado (descendente vivo deixa a conferência pendente).
  if (task.pids.child && (result.exitCode !== null || result.signal !== null) && !isPidTreeAlive(task.pids.child)) recordChildExit(store, task, task.pids.child);
  if (!computerUse && result.stderrTail) writeFileSync(join(task.artifactsDir, "stderr.txt"), redact(result.stderrTail));
  const lastMessage = plan.lastMessagePath && existsSync(plan.lastMessagePath) ? readFileSync(plan.lastMessagePath, "utf8") : null;
  const outcome = parser.finish(lastMessage, result.stderrTail);
  // Conferência final: com o agy encerrado, todo passo de ferramenta precisa ter a própria decisão do gate.
  if (gemPrep && !nativeFailure) {
    try { nativeFailure = parser.gateBreach?.(Date.now(), true, result.interruptedLeader) ?? null; } catch (e) { nativeFailure = `contenção do Gemini quebrada: auditoria do gate falhou (${(e as Error).message}); resultado não integrado`; }
  }
  gemPrep?.attempt.cleanup();
  settleDrift(); // a remoção da marca pela ponte não é deriva da tentativa
  releaseClaim?.();
  // Imagem do Gemini: o agy grava a imagem no HOME privado; a ponte coloca o mais novo no único alvo da tarefa.
  // Falha ao colocar segue o caminho normal (a checagem de imagem reprova) e guarda a imagem como pendente.
  let placement: ReturnType<typeof placeGeminiImage> | undefined;
  if (gemPrep && task.needs.includes("image_generation") && !outcome.errorKind && outcome.report?.status === "completed" && !nativeFailure) {
    const target = ctx.entries[0] as ScopeEntry; // gates: exatamente um alvo .png/.jpg/.jpeg
    const prev = task.evidence;
    placement = placeGeminiImage({ privateHome: gemPrep.home, sinceMs: attemptSince, worktree: execCwd, targetRel: target.rel,
      prior: { ...(prev?.geminiImagePending ? { pending: prev.geminiImagePending } : {}), ...(prev?.geminiImage ? { placedSha256: prev.geminiImage.sha256 } : {}) },
      // A geração roda dentro do subagente (fora do stream): só conta imagem com a própria liberação do gate.
      authorized: gateAllows(gemPrep.logPath, "generate_image", true) });
    if (placement.unauthorized) nativeFailure = placement.unauthorized;
    recordGeminiImage(task, placement);
  }
  if (gemPrep && task.needs.includes("image_generation") && !task.limitations.includes("agy não informa o modelo de imagem")) task.limitations.push("agy não informa o modelo de imagem");
  const reportedApps = outcome.report?.appsUsed;
  if (computerUse) {
    outcome.reportErrors = [];
    outcome.errorMessage = outcome.errorKind ? "detalhes omitidos" : null;
    outcome.warnings = [];
    outcome.unknownTypes = outcome.unknownTypes.length ? ["unknown_event"] : [];
    if (outcome.report) outcome.report = { status: outcome.report.status, summary: "Relatório de computer use recebido; conteúdo omitido.", filesChanged: [], testsRun: [], limitations: [], blockedReason: outcome.report.blockedReason === null ? null : "Detalhes omitidos.", ...(reportedApps ? { appsUsed: reportedApps.map(canonicalAppId).filter(Boolean) } : {}) };
    if (outcome.usage) outcome.usage = Object.fromEntries(Object.entries(outcome.usage).filter(([key]) => ["input_tokens", "cached_input_tokens", "output_tokens", "reasoning_output_tokens", "cache_write_input_tokens"].includes(key)));
  }

  const nativeSessionMismatch = computerUse && !!previousNativeSessionId && outcome.sessionId !== previousNativeSessionId;
  if (outcome.sessionId && !computerUse) task.native.sessionId = outcome.sessionId;
  task.model.reported = outcome.reportedModel;
  task.model.reportedSource = outcome.reportedModel ? "native" : "unavailable";
  // O JSONL do codex exec não informa o modelo; o rollout da própria sessão sim (e traz os IDs de resposta do servidor).
  const rolloutFile = collector && task.native.sessionId ? collector.auditSession(ctx.codexHome, task.native.sessionId) : null;
  let codexEvidence: ReturnType<typeof collectCodexEvidence> = null;
  if (task.executor === "codex") {
    if (!computerUse) codexEvidence = collectCodexEvidence(ctx.codexHome, task.native.sessionId, Date.now() - result.durationMs);
    else if (rolloutFile && task.native.sessionId) {
      try {
        codexEvidence = readRolloutEvidence(rolloutFile, task.native.sessionId, ctx.codexHome, true);
      }
      catch { /* malformed or disappearing rollout is not model evidence */ }
    }
  }
  if (computerUse && codexEvidence) {
    if (codexEvidence.model && !/^[A-Za-z0-9._:\[\]-]{1,80}$/.test(codexEvidence.model)) codexEvidence.model = null;
    if (codexEvidence.sandbox && !["read-only", "workspace-write", "danger-full-access"].includes(codexEvidence.sandbox)) codexEvidence.sandbox = null;
    if (codexEvidence.effort && !["low", "medium", "high", "xhigh", "max"].includes(codexEvidence.effort)) codexEvidence.effort = null;
  }
  if (task.executor === "codex") {
    if (!computerUse) task.evidence = { codex: codexEvidence };
    if (codexEvidence?.model && !task.model.reported) {
      task.model.reported = codexEvidence.model;
      task.model.reportedSource = "native";
      task.model.reportedVia = "codex-rollout";
    }
    const expectedSandbox = isWriteKind(task.kind) ? "workspace-write" : "read-only";
    if (codexEvidence?.sandbox && codexEvidence.sandbox !== expectedSandbox) {
      task.limitations.push(`o rollout do codex registrou sandbox ${codexEvidence.sandbox}, esperado ${expectedSandbox}`);
    }
  }
  if (ctx.adaptive && !nativeFailure && (task.model.reported || (!outcome.errorKind && outcome.report?.status === "completed"))) {
    nativeFailure = confirmNative(task.model.reported, (!outcome.errorKind ? codexEvidence?.effort : null) ?? task.effort?.requested ?? null);
  }
  // Fluxo principal: todo modelo que respondeu (inclusive após fallback no meio do turno) passa pela confirmação
  // completa: piso, esforço, cobrança e independência do cérebro.
  const mains = outcome.mainModels ?? [];
  if (ctx.adaptive && !nativeFailure) {
    for (const m of mains) {
      const failure = confirmNative(m);
      if (failure) { nativeFailure = mains.length > 1 ? `o fluxo principal passou por ${mains.join(" → ")}; ${failure}` : failure; break; }
    }
  }
  // Uso final informado pelo cliente (result.modelUsage). A CLI pode registrar a variante [1m] ou o nome servido
  // pela API sem ela, então duas perguntas separadas:
  //  - presença: cada modelo do fluxo principal consta no uso (comparação pelo modelo base, sem a variante);
  //  - cobrança: toda entrada com uso extra (ex.: [1m]) foi exatamente a pedida ou está autorizada.
  // O que não serviu o fluxo principal é auxiliar do próprio cliente (ex.: Haiku em tarefas internas): não define o
  // nível da entrega, mas não pode ser o modelo do cérebro.
  const used = outcome.usedModels ?? [];
  const principal = mains.length ? mains : task.model.reported ? [task.model.reported] : [];
  const baseOf = (name: string) => modelKey((ctx.catalog && findModel(ctx.catalog, task.executor, name)?.id) ?? name).replace(/\[[^\]]*\]$/, "");
  const servedAs = (u: string) => principal.some((p) => baseOf(p) === baseOf(u));
  if (ctx.adaptive && !nativeFailure && used.length) {
    const missing = principal.find((p) => !used.some((u) => baseOf(u) === baseOf(p)));
    if (missing) {
      nativeFailure = `o cliente informou ${missing}, mas o uso registrado foi em ${used.join(", ")}; modelo efetivo não confirmável; resultado não integrado`;
    }
    for (const u of used) {
      if (nativeFailure) break;
      const info = (ctx.catalog && findModel(ctx.catalog, task.executor, u)) ?? null;
      const paid = info ? extraUsage(info) : /\[[^\]]+\]$/.test(u);
      if (paid && !matchesRequest(u) && !(info && automaticModelAllowed(info, cfg))) {
        nativeFailure = `uso em ${u} consome créditos extras sem autorização (billing.acknowledgeUnverifiableExtraUsage + routing.include); resultado não integrado`;
      } else if (!servedAs(u) && ctx.req.brainModel && task.executor === task.brain && sameBaseModel(ctx.catalog, task.executor, ctx.req.brainModel, u)) {
        nativeFailure = `o uso registrado inclui o próprio modelo do cérebro (${u}); resultado não integrado`;
      }
    }
  }
  let cuViolations: string[] = [];
  let cuPermission: { kind: "app_permission"; app: string } | null = null;
  if (collector) {
    if (nativeSessionMismatch || (outcome.sessionId && !/^[0-9a-f-]{16,64}$/i.test(outcome.sessionId))) {
      collector.violate("native_session_mismatch");
    }
    const current = collector.finish(reportedApps);
    const { actions, appsUsed, screenshots } = current;
    cuViolations = current.violations.filter((v) => v !== "app_permission_denied");
    cuPermission = current.permission;
    if (outcome.events.unknown || outcome.events.malformed || result.oversizeLines || result.outputLimitExceeded) cuViolations.push("unknown_or_incomplete_audit");
    if (!current.actions.some(action => Date.parse(action.at) >= attemptSince) || !current.appsUsed.length) cuViolations.push("missing_auditable_actions");
    if (!task.native.sessionId) cuViolations.push("missing_native_session");
    if (!cuPermission && result.exitCode !== 0) cuViolations.push("executor_did_not_exit_cleanly");
    if (outcome.report) {
      if (!reportedApps) cuViolations.push("reported_apps_missing");
      outcome.report.appsUsed = appsUsed;
    }
    cuViolations = [...new Set(cuViolations)];
    task.evidence = { computerUse: { actions, appsUsed, screenshots, permission: cuPermission,
      violations: cuPermission ? [...cuViolations, "app_permission_denied"] : cuViolations, warnings: [] } };
    delete task.blockedReason;
    if (cuPermission && !cuViolations.length && task.native.sessionId) task.blockedReason = cuPermission;
    if (result.spawnError) result.spawnError = "detalhes omitidos";
    if (nativeFailure) nativeFailure = "validação do modelo ou cobrança não confirmada; detalhes omitidos";
  }
  task.executorReport = outcome.report;
  if (loggedBytes >= MAX_EVENT_LOG_BYTES) task.limitations.push("log de eventos truncado em 2 MiB (parsing continuou sobre o stream completo)");
  if (outcome.unknownTypes.length) task.limitations.push(`eventos desconhecidos ignorados: ${outcome.unknownTypes.join(", ")}`);

  for (const w of [...new Set(outcome.warnings)].slice(0, 5)) task.limitations.push(`aviso do ${task.executor}: ${w}`);
  if (!computerUse && task.model.requested && task.model.reported && !matchesRequest(task.model.reported) && !sameModelIdentity(ctx.catalog, task.executor, task.model.requested, task.model.reported, "loose")) {
    task.limitations.push(`modelo solicitado ${task.model.requested}, mas o cliente informou ${task.model.reported}`);
  }
  if (outcome.rateLimit?.isUsingOverage === true) {
    task.limitations.push(`o cliente ${task.executor} informou uso extra (overage) ativo nesta execução; pode haver cobrança além da assinatura`);
  }
  return finishAttempt(ctx, execCwd, placement, block, { result, outcome, promptBytes, nativeFailure, codexEvidence, cuViolations, cuPermission });
}

type Execution = {
  result: Awaited<ReturnType<typeof runProcess>>;
  outcome: ParsedOutcome;
  promptBytes: number;
  nativeFailure: string | null;
  codexEvidence: ReturnType<typeof collectCodexEvidence>;
  cuViolations: string[];
  cuPermission: Task["blockedReason"] | null;
};

/** Mesma verificação e decisão para a execução normal e a colocação local, sem atribuir relatório ou uso ao agy. */
async function finishAttempt(ctx: ExecCtx, execCwd: string, placement: ReturnType<typeof placeGeminiImage> | undefined, block: (reason: string) => DelegateOutcome, execution: Execution | null): Promise<DelegateOutcome> {
  const { task, store, run, cfg, env } = ctx;
  const { result, outcome, nativeFailure, codexEvidence, promptBytes = 0, cuViolations = [], cuPermission } = execution ?? {};
  const computerUse = task.needs.includes("computer_use");
  const lockIntact = ctx.lock.intact();
  const cancelledExternally = store.loadRun(run.runId)?.cancelled === true || (!execution && !!ctx.signal?.aborted);
  const placedImage = placement?.placed ? [ctx.entries[0]!.rel] : [];
  let verification: Verification;
  try { verification = verify(ctx, execCwd, outcome, lockIntact, placedImage); }
  catch (error) {
    if (!computerUse) {
      if (placement?.placedSource) task.evidence = { ...task.evidence, geminiImagePending: placement.placedSource };
      return block((error as Error).message);
    }
    task.pids.child = null;
    task.model.reported = null;
    task.model.reportedSource = "unavailable";
    delete task.model.reportedVia;
    delete task.blockedReason;
    transition(task, "failed", "falha ao verificar computer use; detalhes omitidos");
    store.saveTask(task);
    return { exitCode: EXIT.failed, summary: summarize(task) };
  }
  task.verification = verification;
  if (!computerUse && verification.images?.length) {
    const generated = new Set([...(codexEvidence?.generatedImages ?? []).map((g) => g.sha256), ...(task.evidence?.geminiImage ? [task.evidence.geminiImage.sha256] : [])]);
    const images = verification.images.map((img) => {
      const sha256 = sha256File(join(execCwd, img.path));
      return { path: img.path, sha256, generatedByExecutorTool: generated.has(sha256) };
    });
    task.evidence = { ...(task.evidence ?? {}), images };
  }

  const completed = execution ? !execution.outcome.errorKind && execution.outcome.report?.status === "completed" : placedImage.length === 1;
  const processOk = !result?.timedOut && !result?.cancelled && !result?.outputLimitExceeded && !result?.spawnError && !cancelledExternally;
  const violations = [...verification.outOfScope, ...verification.deniedTouched];
  if (!computerUse && processOk && !nativeFailure && lockIntact && violations.length === 0 && completed && !verification.staleBase) {
    verification.acceptance = await runAcceptance(task.acceptanceCommands, cfg, execCwd, childEnv(env, { DUO_DEPTH: "1" }).env, ctx.signal);
  }
  if (task.acceptanceCommands.length === 0) task.limitations.push(computerUse ? "aceite por comandos não executado em computer use" : "sem comandos de aceite: verificação limitada a escopo, diff e relatório estruturado");
  if (computerUse) {
    task.model.reported = null;
    task.model.reportedSource = "unavailable";
    delete task.model.reportedVia;
  }

  if (task.executor === "codex" && outcome?.errorKind === "quota") {
    // Atualiza o escopo do limite após esgotar; a consulta opcional usa apenas o app-server do catálogo.
    await loadCatalog(store, cfg, { refresh: true, env }).catch(() => null);
  }
  if (outcome) observeTaskQuota(store, task.executor, outcome, task.model.requested);
  const capacityUntil = outcome?.errorKind === "capacity" ? recordCapacity(store, task.executor, task.model.requested ?? task.model.reported ?? null) : null;
  const [state, reason, verificationFailed] = computerUse && (!lockIntact || cuViolations.length || (verification.filesChangedCount ?? 0) > 0)
    ? ["failed" as const, `auditoria de computer use falhou (violações: ${cuViolations.length}; arquivos alterados: ${verification.filesChangedCount ?? 0}); alterações preservadas na worktree`, false]
    : nativeFailure ? ["failed" as const, nativeFailure, false]
    : computerUse && cuPermission && !task.native.sessionId ? ["failed" as const, "permissão de aplicativo negada sem sessão nativa para retomada", false]
    : computerUse && cuPermission && !cancelledExternally && !ctx.signal?.aborted ? ["blocked" as const, appApprovalInstruction(cuPermission.app, task.taskId), false]
    : decide(task, execution, verification, violations, cancelledExternally, ctx.adaptive);
  if (state !== "blocked" || !cuPermission) delete task.blockedReason;
  task.pids.child = null;
  if (result && outcome) task.metrics = {
    wallMs: result.durationMs,
    promptBytes,
    promptTokensEstimate: { value: Math.ceil(promptBytes / 4), source: "local-estimate", method: "bytes/4 (heurística local, não é contagem do fornecedor)" },
    native: {
      source: outcome.usage ? "native" : "unavailable",
      provider: task.executor,
      capturedAt: new Date().toISOString(),
      usage: outcome.usage,
      cacheSemantics: outcome.cacheSemantics,
      costUsdClientEstimate: outcome.costUsd,
      numTurns: outcome.numTurns,
      durationMs: outcome.durationMs,
      rateLimit: outcome.rateLimit,
    },
    events: { ...outcome.events, oversize: result.oversizeLines },
  };
  const attempts = store.loadChain(run.runId, ctx.chainId)!.attempts;
  const fallbackNote = state === "succeeded" ? attempts.flatMap((a, i) => {
    const prior = attempts[i - 1];
    return prior && (a.reason === "quota" || a.reason === "capacity") ? [`; executado por ${task.executor}/${task.model.requested} após ${a.reason === "quota" ? "cota esgotada" : "modelo sem capacidade no fornecedor"} em ${prior.executor}/${prior.model}`] : [];
  }).join("") : "";
  if (capacityUntil) store.updateChain(run.runId, ctx.chainId, (fresh) => {
    const attempt = fresh.attempts.find((a) => a.taskId === task.taskId)!;
    attempt.capacityUntil = capacityUntil;
    attempt.executor = task.executor;
    attempt.model = task.model.requested ?? task.model.reported ?? attempt.model;
  });
  const quotaNote = outcome?.errorKind === "quota" ? ` ${task.executor}: ${quotaBlock(quotaStates(store)[task.executor], task.model.requested) ?? "cota esgotada"}.` : "";
  transition(task, state, reason + quotaNote + fallbackNote);
  store.saveTask(task);
  store.telemetry({
    event: "task_finished",
    runId: run.runId,
    taskId: task.taskId,
    brain: task.brain,
    executor: task.executor,
    kind: task.kind,
    state,
    outcome: reason,
    resumed: ctx.resuming,
    retryOf: task.retryOf ?? null,
    wallMs: result?.durationMs ?? 0,
    acceptanceRan: verification.acceptance.filter((a) => a.ran).length,
    acceptancePassed: verification.acceptance.filter((a) => a.passed).length,
    filesChanged: verification.filesChangedCount ?? verification.filesChangedActual.length,
    usage: outcome?.usage ?? null,
    usageSource: outcome?.usage ? "native" : "unavailable",
    costUsdClientEstimate: outcome?.costUsd ?? null,
    rateLimit: outcome?.rateLimit ?? null,
    requestedModel: task.model.requested,
    reportedModel: task.model.reported,
  });
  return { exitCode: exitFor(state), summary: summarize(task), ...(verificationFailed ? { verificationFailed: true } : {}),
    ...(state === "blocked" && outcome?.errorKind === "quota" && !verification.staleBase ? { quotaExceeded: true } : {}),
    ...(state === "blocked" && capacityUntil && !verification.staleBase ? { capacityUntil } : {}) };
}

/** Compatibilidade: mesma regra de identidade do catálogo, sem catálogo (alias de família casa com a família). */
export function modelMatches(requested: string, reported: string): boolean {
  return sameModelIdentity(null, "claude", requested, reported, "loose");
}

function baseState(task: Task): TreeState {
  return { head: task.base?.head ?? null, hashes: task.base?.hashes ?? {}, scopeFiles: [] };
}

/** placedByBridge: arquivos que a própria ponte colocou (imagem do gemini) contam como declarados. */
function verify(ctx: ExecCtx, execCwd: string, outcome: ParsedOutcome | undefined, lockIntact: boolean, placedByBridge: string[] = []): Verification {
  const { task, projectRoot, entries, cfg } = ctx;
  const scopeRels = entries.map((e) => e.rel);
  const readOnly = !isWriteKind(task.kind);
  let changed: string[];
  let diffPath: string | null = null;
  let patchPath: string | null = null;
  let patchSha256: string | undefined;
  let patchLinkComponents: string[] | undefined;
  let staleBase = false;

  if (task.needs.includes("computer_use")) {
    if (!task.worktree) throw new Error("computer use exige worktree para verificar alterações sem persistir conteúdo");
    const paths = ["--", ".", ":(exclude,literal).duo", ...(task.worktreeLinks ?? []).map((rel) => `:(exclude,literal)${rel}`)];
    const tracked = git(execCwd, ["diff", "--name-only", "--no-ext-diff", "--no-renames", "-z", (task.base?.snapshot ?? task.base?.head) as string, ...paths]);
    const untracked = git(execCwd, ["ls-files", "--others", "-z", ...paths]);
    if (!tracked.ok || !untracked.ok) throw new Error("falha ao verificar alterações da worktree; detalhes omitidos");
    const changedCount = new Set([...tracked.stdout.split("\0"), ...untracked.stdout.split("\0")].filter(Boolean)).size;
    staleBase = headCommit(projectRoot) !== task.base?.head;
    return { filesChangedActual: [], filesChangedCount: changedCount, outOfScope: [], deniedTouched: [], claimsMismatch: [], acceptance: [], staleBase, lockIntact, partialWork: changedCount > 0, diffPath: null, patchPath: null };
  }

  if (task.worktree) {
    const p = worktreePatch(execCwd, (task.base?.snapshot ?? task.base?.head) as string, task.worktreeLinks, projectRoot, task.base?.head ?? undefined);
    if (!p.ok) throw new Error(`falha ao verificar patch da worktree: ${p.error}`);
    changed = p.files;
    if (p.patchBytes?.length) {
      patchPath = join(task.artifactsDir, "changes.patch");
      writeFileSync(patchPath, p.patchBytes);
      patchSha256 = createHash("sha256").update(p.patchBytes).digest("hex");
      patchLinkComponents = p.linkComponents ?? [];
      diffPath = patchPath;
    }
    const mainChanged = diffStates(projectRoot, baseState(task), scopeRels).changed.filter((x) => !x.startsWith(".duo/") && inScope(x, entries));
    staleBase = headCommit(projectRoot) !== task.base?.head || changed.some((rel) => hashPath(join(projectRoot, rel)) !== (task.base?.hashes[rel] ?? null));
    const otherDrift = mainChanged.filter((rel) => !changed.includes(rel));
    if (otherDrift.length) task.limitations.push(`o projeto mudou fora do patch desde o snapshot: ${otherDrift.join(", ")}`);
  } else {
    changed = diffStates(projectRoot, baseState(task), scopeRels).changed.filter((x) => !x.startsWith(".duo/"));
    const inScopeChanged = changed.filter((x) => inScope(x, entries));
    const diff = diffAgainstSnapshot(projectRoot, join(task.artifactsDir, "snapshot"), inScopeChanged);
    if (diff) {
      diffPath = join(task.artifactsDir, "changes.diff");
      writeFileSync(diffPath, redact(diff));
    }
    staleBase = headCommit(projectRoot) !== task.base?.head;
  }

  const deniedTouched = changed.filter((x) => isDenied(x, cfg.scope.deny) !== null);
  const images =
    task.kind === "asset" || task.needs.includes("image_generation")
      ? changed.filter((x) => inScope(x, entries)).flatMap((rel) => {
          const info = imageInfo(join(execCwd, ...rel.split("/")));
          return info ? [{ path: rel, ...info }] : [];
        })
      : undefined;
  const outOfScope = readOnly ? changed : changed.filter((x) => !inScope(x, entries) && !deniedTouched.includes(x));
  const claimed = new Set([...(outcome?.report?.filesChanged ?? []).map((p) => normalizeClaimed(execCwd, p)), ...placedByBridge]);
  const actual = new Set(changed);
  const claimsMismatch = [
    ...[...claimed].filter((p) => !actual.has(p)).map((p) => `declarado mas não alterado: ${p}`),
    ...[...actual].filter((p) => !claimed.has(p)).map((p) => `alterado mas não declarado: ${p}`),
  ];
  return {
    filesChangedActual: changed,
    outOfScope,
    deniedTouched,
    claimsMismatch: !outcome || outcome.report ? claimsMismatch : [],
    acceptance: [],
    staleBase,
    lockIntact,
    partialWork: changed.length > 0,
    diffPath,
    patchPath,
    ...(patchSha256 ? { patchSha256 } : {}),
    ...(patchLinkComponents ? { patchLinkComponents } : {}),
    ...(images ? { images } : {}),
  };
}

function decide(
  task: Task,
  execution: Execution | null,
  v: Verification,
  violations: string[],
  cancelledExternally: boolean,
  adaptive: boolean,
): [TaskState, string, boolean?] {
  const partial = v.partialWork ? " Há trabalho parcial no escopo (ver diff); nada foi revertido." : "";
  const r = execution?.result;
  if (r?.cancelled || cancelledExternally) return ["cancelled", `cancelado pelo usuário.${partial}`];
  if (r?.timedOut) return ["blocked", `timeout do executor; processo encerrado.${partial} Retome com duo delegate --resume ${task.taskId}.`];
  if (r?.outputLimitExceeded) return ["failed", `saída do executor excedeu limits.maxOutputBytes; processo encerrado.${partial}`];
  if (r?.spawnError) return ["failed", `falha ao iniciar o executor: ${r.spawnError}`];
  if (!v.lockIntact) return ["failed", "o slot do executor foi removido ou trocado durante a execução; resultado não integrado"];
  if (violations.length) {
    return ["failed", `violação de escopo: ${violations.join(", ")}. As alterações não foram revertidas automaticamente; revise antes de integrar.`];
  }
  if (!execution) return decideVerification(task, v, adaptive);
  const o = execution.outcome;
  if (o.errorKind === "quota") {
    return ["blocked", `limite/cota do ${task.executor} atingido (${o.errorMessage ?? "sem detalhe"}). ${adaptive ? "A ponte procura um modelo equivalente disponível." : "Sem nova tentativa automática: aguarde o reset, execute no próprio cérebro ou prepare um handoff."}${partial}`];
  }
  if (o.errorKind === "capacity") {
    return ["blocked", `o ${task.executor} está sem capacidade para ${task.model.requested ?? "o modelo padrão"} agora (${o.errorMessage ?? "sem detalhe"}). ${adaptive ? "A ponte procura um modelo equivalente disponível." : "Tente de novo em alguns minutos ou escolha outro modelo do mesmo nível."}${partial}`];
  }
  if (o.errorKind === "permission_denied") return ["failed", `o executor parou numa ação negada pela contenção e não entregou relatório: ${o.errorMessage ?? ""}${partial}`];
  if (o.errorKind === "auth") return ["blocked", `falha de autenticação no ${task.executor}: ${o.errorMessage ?? ""}. Nenhum método alternativo de cobrança foi tentado.`];
  if (o.errorKind === "model_unavailable") {
    const hint = /or newer is required|version_too_old/i.test(o.errorMessage ?? "") ? ` Atualize a CLI (${task.executor === "claude" ? "claude update" : "npm install -g @openai/codex"}) ou ajuste executors.${task.executor}.model.` : "";
    return ["failed", `modelo indisponível no ${task.executor} (${task.model.requested ?? "padrão"}): ${o.errorMessage ?? ""}${hint}`];
  }
  if (o.errorKind) return ["failed", `${o.errorKind}: ${o.errorMessage ?? ""}${o.reportErrors.length ? ` [${o.reportErrors.slice(0, 5).join("; ")}]` : ""}${partial}`];
  const rep = o.report;
  if (!rep) return ["failed", "sem relatório estruturado"];
  if (adaptive && v.staleBase) return ["failed", "o estado base mudou durante a execução (HEAD ou arquivos do escopo); resultado não integrado"];
  if ((rep.status === "blocked" || rep.status === "partial") && adaptive
    && /incapaz|incapacidade|capacidade|n[aã]o consigo|unable|cannot|complexidade|complexity/i.test(rep.blockedReason ?? rep.summary)
    && !/escopo|scope|decis[aã]o|decision|auth|quota|cota|timeout|permission|permiss[aã]o/i.test(rep.blockedReason ?? rep.summary)) {
    return ["failed", `executor reportou ${rep.status} por incapacidade: ${rep.blockedReason ?? rep.summary}`.slice(0, 600), true];
  }
  if (rep.status === "blocked" || rep.status === "partial") return ["blocked", `executor reportou ${rep.status}: ${rep.blockedReason ?? rep.summary}`.slice(0, 600)];
  if (rep.status === "failed") return ["failed", `executor reportou falha: ${rep.summary}`.slice(0, 600)];
  return decideVerification(task, v, adaptive);
}

function decideVerification(task: Task, v: Verification, adaptive: boolean): [TaskState, string, boolean?] {
  if (v.staleBase) return ["failed", "o estado base mudou durante a execução (HEAD ou arquivos do escopo); resultado não integrado"];
  // Gemini que gerou no outro formato nesta tentativa: falha dizendo qual extensão usar, mesmo com imagem velha no alvo.
  if (task.needs.includes("image_generation") && task.executor === "gemini" && task.evidence?.geminiImageFormatMismatch) return ["failed", task.evidence.geminiImageFormatMismatch];
  // Imagem gerada mas não colocada (alvo ocupado, erro de gravação): retomável, a retomada usa a mesma imagem sem gerar outra.
  if (task.needs.includes("image_generation") && task.executor === "gemini" && task.evidence?.geminiImagePending
    && !(task.evidence.images ?? []).some((i) => i.generatedByExecutorTool)) {
    return ["blocked", `imagem gerada pelo agy mas não colocada no alvo; corrija o alvo e retome com duo delegate --resume ${task.taskId} para usar a mesma imagem (${task.limitations.find((l) => l.startsWith("não foi possível colocar a imagem")) ?? "falha ao colocar"})`.slice(0, 600)];
  }
  if (task.needs.includes("image_generation") && !(v.images ?? []).length) {
    return ["failed", "nenhuma imagem válida (PNG/JPEG/WebP/GIF) foi gravada no escopo autorizado, apesar do relatório \"completed\""];
  }
  // Gemini: só vale a imagem que a própria ponte colocou (mesmo SHA-256); qualquer outra no alvo veio por fora do gate.
  if (task.needs.includes("image_generation") && task.executor === "gemini" && !(task.evidence?.images ?? []).some((i) => i.generatedByExecutorTool)) {
    return ["failed", "imagem do gemini não colocada pela ponte: o alvo não tem a imagem gerada pelo agy"];
  }
  const failedAcceptance = v.acceptance.filter((a: AcceptanceResult) => !a.passed);
  if (adaptive && v.claimsMismatch.length) return ["failed", `overclaim: ${v.claimsMismatch.join("; ")}`, true];
  if (failedAcceptance.length) {
    return ["failed", `critério de aceite falhou apesar do relatório "completed": ${failedAcceptance.map((a) => `${a.name} (exit ${a.exitCode ?? a.skippedReason ?? "?"})`).join(", ")}`, failedAcceptance.every((a) => a.ran && a.exitCode !== null && !a.outputTail.endsWith("\n[timeout]"))];
  }
  return ["succeeded", task.needs.includes("computer_use") ? "computer use concluído e auditado" : task.worktree ? `concluído e verificado no worktree; integre com duo apply --task-id ${task.taskId}` : "concluído e verificado"];
}

export function summarize(task: Task): Record<string, unknown> {
  const v = task.verification;
  const next: string[] = [];
  if (task.state === "succeeded" && task.worktree && !task.applied && !task.needs.includes("computer_use")) next.push(`duo apply --task-id ${task.taskId}`);
  if (task.state === "succeeded" && v?.diffPath) next.push(`revisar o diff: ${v.diffPath}`);
  if (task.state === "blocked" && (!task.needs.includes("computer_use") || task.blockedReason)) next.push(task.blockedReason
    ? appApprovalInstruction(task.blockedReason.app, task.taskId)
    : `corrigir a causa e retomar: duo delegate --resume ${task.taskId}`);
  if (task.state === "blocked" && task.needs.includes("computer_use") && task.invocations === 0 && !task.native.sessionId) {
    next.push(`reenviar o pedido original com runId ${task.runId} após corrigir o bloqueio`);
  }
  if (task.state === "succeeded" || task.state === "failed") next.push(`registrar decisão: duo accept --task-id ${task.taskId} [--reject] --note "..."`);
  return {
    taskId: task.taskId,
    runId: task.runId,
    state: task.state,
    outcome: task.outcome,
    ...(task.blockedReason ? { blockedReason: task.blockedReason } : {}),
    brain: task.brain,
    executor: task.executor,
    kind: task.kind,
    summary: task.executorReport?.summary ?? null,
    executorStatus: task.executorReport?.status ?? null,
    filesChanged: v?.filesChangedActual ?? [],
    ...(v?.filesChangedCount !== undefined ? { filesChangedCount: v.filesChangedCount } : {}),
    outOfScope: v?.outOfScope ?? [],
    deniedTouched: v?.deniedTouched ?? [],
    claimsMismatch: v?.claimsMismatch ?? [],
    acceptance: (v?.acceptance ?? []).map((a) => ({ name: a.name, ran: a.ran, passed: a.passed, exitCode: a.exitCode, ...(a.skippedReason ? { skippedReason: a.skippedReason } : {}) })),
    diff: v?.diffPath ?? null,
    ...(v?.images ? { images: v.images } : {}),
    worktree: task.worktree,
    model: task.model,
    ...(task.effort ? { effort: task.effort } : {}),
    ...(task.selection ? { selection: task.selection } : {}),
    ...(task.evidence ? { evidence: summarizeEvidence(task.evidence) } : {}),
    invocations: task.invocations,
    metrics: task.metrics
      ? { wallMs: task.metrics.wallMs, nativeUsage: task.metrics.native.usage, nativeSource: task.metrics.native.source, costUsdClientEstimate: task.metrics.native.costUsdClientEstimate }
      : null,
    limitations: task.limitations,
    taskFile: join(task.artifactsDir, "task.json"),
    next,
  };
}

/** Resumo das provas para o cérebro: sem caminhos internos longos além do necessário. */
function summarizeEvidence(e: NonNullable<Task["evidence"]>): Record<string, unknown> {
  const c = e.codex;
  return {
    ...(e.codex !== undefined
      ? {
          codexSession: c
            ? { model: c.model, modelProvider: c.modelProvider, originator: c.originator, cliVersion: c.cliVersion, sandbox: c.sandbox, effort: c.effort, serverResponseIds: c.responseIds, tools: c.tools, rollout: c.file }
            : "rollout não encontrado (formato não contratual)",
        }
      : {}),
    ...(e.images ? { images: e.images } : {}),
    ...(e.computerUse ? { computerUse: e.computerUse } : {}),
  };
}
