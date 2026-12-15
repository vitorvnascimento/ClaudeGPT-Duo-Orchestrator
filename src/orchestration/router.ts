// Roteador por evidência sobre o catálogo REAL das contas conectadas.
// 1) capacidade exigida (ex.: image_generation) é filtro obrigatório;
// 2) evidência medida neste projeto (tarefas comparáveis, verificação independente, decisões do cérebro) decide;
// 3) sinais do próprio fornecedor (recomendado / legado) e preferências declaradas pelo usuário pesam pouco;
// 4) disponibilidade atual (CLI, login por assinatura, ciência de uso extra, limite observado).
// Não há ranking fixo de fornecedores: sem evidência suficiente, a recomendação diz isso.
import { dirname, extname, join } from "node:path";
import { readdirSync, existsSync } from "node:fs";
import { describeSource, isAgyPlanner, type Capability, type Catalog, type ModelInfo } from "../adapters/catalog.js";
import { compareModelVersions, selectEffort, tierOf, type Tier } from "../adapters/tiers.js";
import { assessComplexity, sensitiveScope, tierRank } from "./complexity.js";
import { quotaBlock, quotaStates } from "./quota.js";
import { capacityBlock } from "./capacity.js";
import { confirmFloor, selectModel, supportsNeed } from "./select.js";
import { resolveExecutable } from "../adapters/resolve.js";
import { EXECUTORS, type DuoConfig, type Provider } from "../config.js";
import { executorEligible, geminiImageTargetOk } from "./alternates.js";
import { isVerifiedAgy, agyVersionLabel, type VerifiedAgy } from "../adapters/gemini.js";
import { runQuick } from "../adapters/process.js";
import { geminiLoginProbe, geminiParentEnvProblem } from "../permissions/gemini-auth.js";
import { agyChildEnv, launcherFor, withMetadataProfile, projectAgyConfigProblem } from "../state/gemini-state.js";
import { probeSandbox, SANDBOX_EXEC, unsupportedDenyGlob } from "../adapters/sandbox-profile.js";
import { listFiles } from "../git.js";
import { authBlockReason, checkAuth, childEnv, defaultAuthPaths, type AuthPaths } from "../permissions/auth.js";
import type { ScopeEntry } from "../permissions/scope.js";
import type { Store } from "../state/store.js";
import { isWriteKind, type DelegationRequest, type Selection, type Task, type TaskKind } from "../state/types.js";
import { geminiImageQuotaOut } from "./gemini-image.js";

export type Risk = "low" | "medium" | "high";
export type RouteQuery = { kind: TaskKind; tags: string[]; risk: Risk; brain: Provider | null; brainModel?: string | null; needs?: Capability[]; objective?: string; paths?: Pick<ScopeEntry, "rel" | "isDir">[]; acceptance?: DelegationRequest["acceptance"]; complexity?: Tier };

export type Evidence = {
  bucket: string;
  n: number;
  successes: number;
  /** (sucessos + 1) / (n + 2): suavização de Laplace, 0,5 sem dados. */
  successRate: number;
  sufficient: boolean;
  acceptancePassRate: number | null;
  overclaims: number;
  rejectedByBrain: number;
  medianWallMs: number | null;
};

export type CandidateEval = {
  executor: Provider;
  model: string | null;
  displayName: string | null;
  available: boolean;
  availability: string[];
  evidence: Evidence;
  prior: { bonus: number; notes: string[] };
  vendor: { recommended: boolean; legacy: boolean };
  score: number;
  reasons: string[];
};

export type Decision = {
  tier?: Tier;
  effort?: string | null;
  action: "delegate" | "self" | "judgment";
  executor: Provider | null;
  model: string | null;
  confidence: "alta" | "média" | "baixa";
  why: string[];
};

export type Recommendation = { selection?: Selection; query: RouteQuery; decision: Decision; explore: string | null; candidates: CandidateEval[]; notes: string[] };

/** Extensões do escopo (até 5 mais frequentes), usadas para comparar tarefas parecidas. */
export function deriveTags(projectRoot: string, entries: Pick<ScopeEntry, "rel" | "isDir">[], includeSensitive = false): string[] {
  const counts = new Map<string, number>();
  const sensitive = new Set<string>();
  const add = (p: string) => {
    const ext = extname(p).slice(1).toLowerCase();
    if (ext) counts.set(ext, (counts.get(ext) ?? 0) + 1);
  };
  for (const e of entries) {
    if (includeSensitive) {
      if (sensitiveScope(e.rel)) sensitive.add(e.rel);
      if (e.isDir || e.rel === ".") {
        const pending = [e.rel];
        while (pending.length) {
          const dir = pending.pop()!;
          try {
            for (const child of readdirSync(join(projectRoot, dir), { withFileTypes: true })) {
              const path = `${dir}/${child.name}`;
              if (sensitiveScope(path)) sensitive.add(path);
              if (child.isDirectory()) pending.push(path);
              else if (!child.isFile()) sensitive.add("security: inspeção incompleta do escopo");
            }
          } catch { sensitive.add("security: inspeção incompleta do escopo"); }
        }
      }
    }
    if (e.isDir || e.rel === ".") for (const f of listFiles(projectRoot, [e.rel]).slice(0, 2000)) add(f);
    else add(e.rel);
  }
  return [...sensitive, ...[...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k]) => k)];
}

type Outcome = "success" | "failure" | "excluded";

/** Só conta o que mede qualidade do executor; falhas de infraestrutura não têm relatório e ficam de fora. */
export function outcomeOf(t: Task): Outcome {
  if (t.accepted?.accepted === false) return "failure";
  if (t.state === "succeeded") return "success";
  if (t.state === "cancelled" || /^(timeout|limite\/cota|falha de autenticação|modelo indisponível|modelo efetivo|falha ao iniciar|violação de escopo|o lock|o estado base|saída do executor excedeu)/i.test(t.outcome ?? "")
    || t.verification?.lockIntact === false || t.verification?.staleBase === true || (t.verification?.outOfScope?.length ?? 0) > 0 || (t.verification?.deniedTouched?.length ?? 0) > 0) return "excluded";
  if (t.verification?.acceptance?.some((a) => !a.passed && (!a.ran || a.exitCode === null || a.outputTail?.endsWith("\n[timeout]")))) return "excluded";
  if (!t.executorReport) return "excluded";
  if (t.state === "failed") return "failure";
  if (t.state === "blocked" && (t.executorReport.status === "partial" || t.executorReport.status === "blocked")) return "failure";
  return "excluded";
}

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
}

type Cand = { executor: Provider; model: string | null; names: string[]; info: ModelInfo | null; isDefault: boolean };

/** Tarefas sem `model` explícito rodaram no modelo padrão do cliente; contam para esse candidato. */
function sameModel(c: Cand, task: Task): boolean {
  const req = task.model?.requested ?? null;
  if (req === null) return c.model === null || c.isDefault;
  return c.names.includes(req.toLowerCase());
}

function evidenceFor(tasks: Task[], cand: Cand, q: RouteQuery, minSamples: number): Evidence {
  const mine = tasks.filter((t) => t.executor === cand.executor && sameModel(cand, t) && outcomeOf(t) !== "excluded");
  const buckets: { name: string; items: Task[] }[] = [
    { name: `kind=${q.kind} + tags=${q.tags.join("|") || "-"}`, items: q.tags.length ? mine.filter((t) => t.kind === q.kind && (t.tags ?? []).some((x) => q.tags.includes(x))) : [] },
    { name: `kind=${q.kind}`, items: mine.filter((t) => t.kind === q.kind) },
    // Arte e código não se comparam: tarefas "asset" nunca emprestam evidência para outros tipos, e vice-versa.
    { name: "todas as tarefas do mesmo grupo", items: mine.filter((t) => (t.kind === "asset") === (q.kind === "asset")) },
  ];
  const chosen = buckets.find((b) => b.items.length >= minSamples) ?? buckets.reduce((a, b) => (b.items.length > a.items.length ? b : a));
  const items = chosen.items;
  const successes = items.filter((t) => outcomeOf(t) === "success").length;
  const acc = items.flatMap((t) => (t.verification?.acceptance ?? []).filter((a) => a.ran));
  return {
    bucket: chosen.name,
    n: items.length,
    successes,
    successRate: (successes + 1) / (items.length + 2),
    sufficient: items.length >= minSamples,
    acceptancePassRate: acc.length ? acc.filter((a) => a.passed).length / acc.length : null,
    overclaims: items.filter((t) => t.executorReport?.status === "completed" && t.state === "failed").length,
    rejectedByBrain: items.filter((t) => t.accepted?.accepted === false).length,
    medianWallMs: median(items.map((t) => t.metrics?.wallMs).filter((x): x is number => typeof x === "number")),
  };
}

/** Fornecedores que o roteador pode propor: o mesmo filtro das alternativas (gemini desligado/não verificado fica fora). */
function routable(cfg: DuoConfig, kind: TaskKind): Provider[] {
  return EXECUTORS.filter((p) => executorEligible(p, { kind, fixedIsolation: null, cfg, platform: process.platform }));
}

export type AvailabilityFn = (executor: Provider) => { available: boolean; reasons: string[] };

/** Disponibilidade real, sem inferência: CLI instalada, login por assinatura, ciência de uso extra, limite observado. */
/** Injeção de plataforma, versões verificadas e sonda do sandbox (testes); o padrão é o sistema real. */
export type GeminiAvailabilityOptions = { platform?: NodeJS.Platform; verified?: readonly VerifiedAgy[]; probeSandbox?: typeof probeSandbox };

export async function liveAvailability(store: Store, cfg: DuoConfig, env: NodeJS.ProcessEnv = process.env, authPaths?: AuthPaths, deferSettingsToPlan = false, gem: GeminiAvailabilityOptions = {}): Promise<AvailabilityFn> {
  const paths = authPaths ?? defaultAuthPaths(store.projectRoot, env);
  const cache = new Map<Provider, { available: boolean; reasons: string[] }>();
  for (const executor of ["claude", "codex"] as const) {
    const reasons: string[] = [];
    const resolved = resolveExecutable(executor, cfg.executors[executor].command, env);
    let available = true;
    if (!resolved.ok) {
      available = false;
      reasons.push(resolved.reason);
    } else {
      const auth = await checkAuth(executor, resolved, cfg, paths, env);
      // Na delegação, cwd/flags só são definitivos no plano (pode ser outra worktree).
      // A seleção não autoriza execução: o gate final sempre inspeciona essas settings.
      const inCodexSandbox = Boolean(env.CODEX_SANDBOX) || env.CODEX_SANDBOX_NETWORK_DISABLED === "1";
      // Dentro do sandbox do Codex o app-server não abre (config/read indisponível): conflitos que só dizem
      // "não verificável" são adiados; duo delegate recusa rodar no sandbox e confere tudo de novo fora dele.
      // Conflitos detectados de fato continuam bloqueando.
      const deferred = inCodexSandbox ? new Set(auth.unverifiableConflicts ?? []) : new Set<string>();
      const conflicts = deferSettingsToPlan ? [] : auth.conflicts.filter((c) => !deferred.has(c));
      const block = authBlockReason({ ...auth, conflicts });
      if (deferred.size && !deferSettingsToPlan) reasons.push("configuração do Codex não verificável dentro do sandbox do Codex; a ponte confere de novo ao delegar (fora do sandbox)");
      if (block && inCodexSandbox && (auth.method === "none" || auth.method === "unknown") && conflicts.length === 0) {
        // Dentro do sandbox do Codex o status de outro cliente pode não ser legível (Keychain, rede); não é indisponibilidade.
        reasons.push("login não verificável dentro do sandbox do Codex; a ponte confere de novo ao delegar (fora do sandbox)");
      } else if (block) {
        available = false;
        reasons.push(block);
      }
    }
    const blocked = quotaBlock(quotaStates(store)[executor]);
    if (blocked) { available = false; reasons.push(blocked); }
    const res = { available, reasons };
    cache.set(executor, res);
  }
  // Gemini: elegível (ligado, macOS ou Windows, versão verificada) e binário com versão verificada; login pela assinatura.
  const platform = gem.platform ?? process.platform;
  const gReasons: string[] = [];
  const gNotes: string[] = [];
  const denyProblem = unsupportedDenyGlob(cfg.scope.deny);
  if (cfg.executors.gemini.enabled && denyProblem) gReasons.push(denyProblem);
  else if (!executorEligible("gemini", { kind: "implement", fixedIsolation: null, cfg, platform, ...(gem.verified ? { verified: gem.verified } : {}) })) gReasons.push("gemini desligado, fora do macOS/Windows ou sem versão verificada do agy");
  else {
    const resolved = resolveExecutable("agy", cfg.executors.gemini.command, env);
    if (!resolved.ok) gReasons.push(resolved.reason);
    else {
      // Identidade exata: a saída completa de --version (1.5.14+build.7 não é a 1.5.14 verificada).
      let r: ReturnType<typeof runQuick>;
      // Recusa local do perfil de sondagem (mensagem do próprio duo): é o problema, não a versão.
      let profileError: string | null = null;
      try {
        r = platform === "win32"
          ? withMetadataProfile(env, (e, cwd) => { const l = launcherFor(resolved, store.projectRoot); return runQuick(l.command, [...l.prefixArgs, "--version"], { env: e, cwd, trace: { label: "router agy --version", allowedRoots: [dirname(cwd)] } }); }, "win32")
          : (() => { const l = launcherFor(resolved, store.projectRoot); return runQuick(l.command, [...l.prefixArgs, "--version"], { env: agyChildEnv(env).env }); })();
      } catch (e) { profileError = (e as Error).message.replace(/\s+/g, " ").slice(0, 300); r = { ok: false, code: null, stdout: "", stderr: "" }; }
      const v = r.ok ? r.stdout.trim() || null : null;
      if (profileError) gReasons.push(`sonda do agy: ${profileError}`);
      else if (!isVerifiedAgy(v, platform, gem.verified)) gReasons.push(`agy ${agyVersionLabel(v)} não verificado`);
      else if (Boolean(env.CODEX_SANDBOX) || env.CODEX_SANDBOX_NETWORK_DISABLED === "1") {
        // Dentro do sandbox do Codex o sandbox-exec aninhado não é verificável e o Keychain pode não ser legível:
        // inconclusivo é adiado (o delegate repete fora do sandbox); login identificado como não aceito bloqueia.
        // O binário precisa existir; só o teste aninhado é adiado.
        if (platform !== "win32") {
          if (!existsSync(SANDBOX_EXEC)) gReasons.push(`sandbox-exec: ${SANDBOX_EXEC} não encontrado`);
          else gNotes.push("sandbox-exec não verificável dentro do sandbox do Codex; a ponte confere de novo ao delegar (fora do sandbox)");
        }
        const login = geminiLoginProbe(resolved, env, cfg, platform, store.projectRoot);
        if (login.method === "api_key" || login.method === "cloud" || login.conflict) gReasons.push(`login do agy: ${login.method} (${login.detail})`);
        else if (!login.ok) gNotes.push("login do agy não verificável dentro do sandbox do Codex; a ponte confere de novo ao delegar (fora do sandbox)");
      } else {
        // Mesmos portões da delegação, antes de oferecer o gemini: trava do SO e login pela assinatura (sem inferência).
        // Windows: sem sandbox-exec (uma trava só, o gate; decisão do dono).
        if (platform !== "win32") {
          const sbx = (gem.probeSandbox ?? probeSandbox)();
          if (!sbx.ok) gReasons.push(`sandbox-exec: ${sbx.reason}`);
        }
        const login = geminiLoginProbe(resolved, env, cfg, platform, store.projectRoot);
        if (!login.ok) gReasons.push(`login do agy: ${login.method} (${login.detail})`);
      }
    }
    const parent = geminiParentEnvProblem(env, platform);
    if (parent) gReasons.push(parent);
    if (platform === "win32") { const conf = projectAgyConfigProblem(store.projectRoot, env); if (conf) gReasons.push(conf); }
    if (cfg.billing.acknowledgeUnverifiableExtraUsage.gemini !== true) gReasons.push("billing.acknowledgeUnverifiableExtraUsage.gemini=false");
    const blocked = quotaBlock(quotaStates(store).gemini);
    if (blocked) gReasons.push(blocked);
  }
  cache.set("gemini", { available: gReasons.length === 0, reasons: [...gReasons, ...gNotes] });
  return (executor) => cache.get(executor) ?? { available: false, reasons: [`${executor}: sem verificação de disponibilidade`] };
}

const key = (p: Provider, m: string | null) => `${p}:${m ?? "(padrão)"}`;

/** Candidatos: catálogo real quando descoberto; senão, a lista de reserva da config. */
function candidatesFrom(cfg: DuoConfig, catalog: Catalog | null, needs: Capability[], defaults: Record<Provider, string | null>, kind: TaskKind = "implement"): { cands: Cand[]; filteredOut: string[] } {
  const cands: Cand[] = [];
  const filteredOut: string[] = [];
  for (const provider of routable(cfg, kind)) {
    const pc = catalog?.providers[provider];
    if (pc?.ok && pc.models.length) {
      const configured = cfg.executors[provider].model ?? defaults[provider];
      const def =
        (configured && pc.models.find((m) => m.id.toLowerCase() === configured.toLowerCase() || m.aliases.some((a) => a.toLowerCase() === configured.toLowerCase()))) ||
        pc.models.find((m) => m.vendorRecommended) ||
        null;
      for (const m of pc.models) cands.push({ executor: provider, model: m.id, names: [m.id, ...m.aliases].map((x) => x.toLowerCase()), info: m, isDefault: def?.id === m.id });
    } else {
      for (const c of cfg.routing.candidates.filter((x) => x.executor === provider)) {
        cands.push({ executor: provider, model: c.model, names: c.model ? [c.model.toLowerCase()] : [], info: null, isDefault: c.model === null });
      }
    }
  }
  const included = cands.filter((c) => {
    const k = key(c.executor, c.model);
    const names = c.names.map((n) => `${c.executor}:${n}`);
    if (cfg.routing.exclude.some((x) => names.includes(x.toLowerCase()) || x === k)) return false;
    if (cfg.routing.include && !cfg.routing.include.some((x) => names.includes(x.toLowerCase()) || x === k)) return false;
    if (c.executor === "gemini" && c.model && isWriteKind(kind) && isAgyPlanner(c.model)) { filteredOut.push(`${k} (planejador: só leitura)`); return false; }
    return true;
  });
  const capable = included.filter((c) => {
    // Sem catálogo, só o Codex tem geração de imagem sem verificação por versão (a do Gemini depende do agy).
    const caps: Capability[] = c.info ? c.info.capabilities : c.executor === "codex" ? ["code", "image_generation"] : ["code"];
    const ok = needs.every((n) => supportsNeed(c.executor, caps, n));
    if (!ok) filteredOut.push(`${key(c.executor, c.model)} (sem ${needs.filter((n) => !supportsNeed(c.executor, caps, n)).join(", ")})`);
    return ok;
  });
  return { cands: capable, filteredOut };
}

export function evaluateCandidates(
  store: Store,
  cfg: DuoConfig,
  q: RouteQuery,
  availability: AvailabilityFn,
  catalog: Catalog | null = null,
  defaults: Record<Provider, string | null> = { claude: null, codex: null, gemini: null },
): { evals: CandidateEval[]; filteredOut: string[] } {
  const tasks = store.listRuns().flatMap((r) => store.listTasks(r));
  const min = cfg.routing.minSamples;
  const needs = q.needs ?? [];
  const found = candidatesFrom(cfg, catalog, needs, defaults, q.kind);
  const { filteredOut } = found;
  // Cota semanal de imagem do Gemini esgotada: sai só das tarefas de imagem (as demais seguem com o gemini).
  const imageQuota = needs.includes("image_generation") ? geminiImageQuotaOut(store) : null;
  if (imageQuota && found.cands.some((c) => c.executor === "gemini")) filteredOut.push(`gemini (cota semanal do Gemini esgotada até ${imageQuota})`);
  // Alvo conhecido que o gemini recusaria numa tarefa de imagem (vários, pasta, extensão fora de .png/.jpg): fora também.
  const badTarget = needs.includes("image_generation") && !!q.paths?.length && !geminiImageTargetOk(q.paths);
  if (!imageQuota && badTarget && found.cands.some((c) => c.executor === "gemini")) filteredOut.push("gemini (imagem pede um único alvo .png ou .jpg)");
  const cands = imageQuota || badTarget ? found.cands.filter((c) => c.executor !== "gemini") : found.cands;
  const quotas = quotaStates(store);
  const tier = assessComplexity(q, q.paths ?? [], q.tags, cfg.routing.adaptive.lightMaxFiles).tier;
  const evals: CandidateEval[] = cands.map((cand) => {
    const ev = evidenceFor(tasks, cand, q, min);
    const initial = availability(cand.executor);
    const block = quotaBlock(quotas[cand.executor], cand.model) ?? capacityBlock(store, cand.executor, cand.model);
    const av = { available: initial.available && !block, reasons: [...initial.reasons, ...(block ? [block] : [])] };
    const priors = cfg.routing.priors.filter(
      (p) =>
        p.executor === cand.executor &&
        (p.model === undefined || (p.model === null ? cand.model === null : cand.names.includes(p.model.toLowerCase()))) &&
        (!p.kind || p.kind === q.kind) &&
        (!p.tag || q.tags.includes(p.tag)) &&
        (!p.needs || needs.includes(p.needs as Capability)),
    );
    const bonus = Math.max(-0.2, Math.min(0.2, priors.reduce((s, p) => s + p.bonus, 0)));
    const vendor = { recommended: cand.info?.vendorRecommended ?? false, legacy: cand.info?.legacy ?? false };
    const reasons: string[] = [];
    let score = ev.successRate + bonus;
    const quota = quotas[cand.executor];
    if (quota?.status === "warning" && tier !== "deep") {
      score -= 0.15;
      reasons.push(`${quota.usedPercent === null ? "aviso nativo de cota" : `cota acima de ${cfg.routing.adaptive.quotaWarnPercent}%`}: poupando para tarefas deep (−0,15)`);
    }
    if (ev.n) {
      score -= 0.15 * (ev.overclaims / ev.n);
      if (ev.overclaims) reasons.push(`${ev.overclaims} vez(es) declarou sucesso e a verificação reprovou`);
      if (ev.rejectedByBrain) reasons.push(`${ev.rejectedByBrain} entrega(s) rejeitada(s) pelo cérebro`);
    }
    // Sinais do próprio fornecedor: pesam pouco e nunca superam evidência medida.
    if (vendor.recommended) {
      score += 0.05;
      reasons.push("recomendado pelo próprio fornecedor (+0,05)");
    }
    if (vendor.legacy) {
      score -= 0.1;
      reasons.push("marcado como legado pelo fornecedor (−0,1)");
    }
    const preserved = cfg.quotaPreference === "preserve-codex" ? "codex" : cfg.quotaPreference === "preserve-claude" ? "claude" : null;
    if (preserved === cand.executor) {
      score -= 0.1;
      reasons.push(`quotaPreference=${cfg.quotaPreference} (−0,1)`);
    }
    reasons.unshift(ev.n ? `${ev.successes}/${ev.n} sucessos verificados em ${ev.bucket}${ev.sufficient ? "" : " (evidência insuficiente)"}` : "sem histórico comparável neste projeto");
    if (bonus) reasons.push(`preferência declarada: ${priors.map((p) => p.note).join("; ")} (${bonus > 0 ? "+" : ""}${bonus})`);
    return {
      executor: cand.executor,
      model: cand.model,
      displayName: cand.info?.displayName ?? null,
      available: av.available,
      availability: av.reasons,
      evidence: ev,
      prior: { bonus, notes: priors.map((p) => p.note) },
      vendor,
      score: Math.round(score * 1000) / 1000,
      reasons,
    };
  });

  return { evals, filteredOut };
}

/**
 * Evidência agregada por fornecedor no mesmo tipo de tarefa (qualquer modelo): usada só quando nenhum modelo tem
 * evidência própria suficiente. Exige amostra mínima dos dois lados e diferença nítida (vencedor ≥ 0,7 de sucesso,
 * perdedor ≤ 0,3); tarefas excluídas (login, cota, timeout) não contam.
 */
function providerLead(store: Store, q: RouteQuery, min: number, available: CandidateEval[]): { winner: Provider; loser: Provider; winnerStats: string; loserStats: string } | null {
  const providers = [...new Set(available.map((e) => e.executor))];
  if (providers.length < 2 || (q.needs ?? []).some((n) => n !== "code")) return null;
  const tasks = store.listRuns().flatMap((r) => store.listTasks(r)).filter((t) => t.kind === q.kind && outcomeOf(t) !== "excluded");
  const stats = (p: Provider) => {
    const mine = tasks.filter((t) => t.executor === p);
    const ok = mine.filter((t) => outcomeOf(t) === "success").length;
    return { n: mine.length, rate: mine.length ? ok / mine.length : 0, text: `${ok}/${mine.length}` };
  };
  const [a, b] = providers as [Provider, Provider];
  const sa = stats(a), sb = stats(b);
  if (sa.n < min || sb.n < min) return null;
  if (sa.rate >= 0.7 && sb.rate <= 0.3) return { winner: a, loser: b, winnerStats: sa.text, loserStats: sb.text };
  if (sb.rate >= 0.7 && sa.rate <= 0.3) return { winner: b, loser: a, winnerStats: sb.text, loserStats: sa.text };
  return null;
}

function recommendResult(
  store: Store, cfg: DuoConfig, q: RouteQuery, availability: AvailabilityFn,
  catalog: Catalog | null = null, defaults: Record<Provider, string | null> = { claude: null, codex: null, gemini: null },
): Recommendation {
  const min = cfg.routing.minSamples;
  const needs = q.needs ?? [];
  const { evals, filteredOut } = evaluateCandidates(store, cfg, q, availability, catalog, defaults);
  const assessment = assessComplexity(q, q.paths ?? [], q.tags, cfg.routing.adaptive.lightMaxFiles);
  const adaptive = cfg.routing.adaptive.enabled;
  const selections = routable(cfg, q.kind).flatMap((provider) => {
    const selected = selectModel(catalog, cfg, provider, assessment.tier, { candidates: evals, floor: assessment.floor, needs, writes: isWriteKind(q.kind), allowDowngrade: !Object.values(quotaStates(store)).some((q) => q.status === "exhausted") });
    return selected ? [{ executor: provider, ...selected }] : [];
  });
  const hasTarget = selections.some((m) => tierRank(m.tier) <= tierRank(assessment.tier) && evals.some((e) => e.available && e.executor === m.executor && e.model === m.model));
  let eligible = evals;
  const confirmationReasons: string[] = [];
  if (adaptive) {
    eligible = evals.filter((c) => {
      const selected = selections.find((m) => m.executor === c.executor && m.model === c.model);
      const confirmed = confirmFloor({ catalog, cfg, executor: c.executor, model: c.model, floor: assessment.floor, effort: selected?.effort ?? null, automatic: true, needs });
      if (!confirmed.ok) confirmationReasons.push(confirmed.reason);
      return confirmed.ok && selected !== undefined && tierRank(selected.tier) >= tierRank(assessment.floor)
        && (!hasTarget || tierRank(selected.tier) <= tierRank(assessment.tier) || c.evidence.sufficient);
    });
  }
  // Disponível primeiro; depois score; empate técnico (< 0,05) desempata pelo menor tempo mediano medido.
  evals.sort((a, b) => {
    if (a.available !== b.available) return a.available ? -1 : 1;
    if (adaptive && a.executor === b.executor && Math.abs(a.score - b.score) < 0.0001) {
      const models = catalog?.providers[a.executor].models ?? [];
      const ma = models.find((m) => m.id === a.model), mb = models.find((m) => m.id === b.model);
      if (ma && mb) { const version = compareModelVersions(mb, ma); if (version) return version; }
    }
    if (Math.abs(a.score - b.score) >= 0.05) return b.score - a.score;
    return (a.evidence.medianWallMs ?? Number.MAX_SAFE_INTEGER) - (b.evidence.medianWallMs ?? Number.MAX_SAFE_INTEGER) || b.score - a.score;
  });

  const notes = [
    "Evidência = tarefas deste projeto com verificação independente da ponte (aceite, escopo, decisão do cérebro). Falhas de login, cota ou timeout não contam contra o modelo.",
    "Nenhum fornecedor é preferido por padrão; sinais do fornecedor (recomendado/legado) e preferências declaradas (routing.priors) têm peso pequeno e identificado.",
    catalog
      ? `Catálogo das contas descoberto em ${catalog.discoveredAt} (duo models --refresh atualiza): ${(["claude", "codex"] as Provider[]).map((p) => `${p} ${catalog.providers[p] ? describeSource(catalog.providers[p]) : "ausente"}`).join(" · ")}.`
      : "Catálogo das contas indisponível: usando routing.candidates da config.",
    `Saúde de cota: ${(["claude", "codex"] as const).map((p) => `${p}=${quotaStates(store)[p]?.status ?? "unknown"}`).join(" · ")}`,
  ];
  if (filteredOut.length) notes.push(`Excluídos por não terem a capacidade exigida: ${filteredOut.join(", ")}`);
  // Gemini ligado mas fora do roteamento por scope.deny que a trava do SO não aplica: diz qual padrão.
  const geminiDeny = cfg.executors.gemini.enabled ? unsupportedDenyGlob(cfg.scope.deny) : null;
  if (geminiDeny) notes.push(`Gemini fora do roteamento: ${geminiDeny}`);
  const available = evals.filter((e) => e.available && eligible.includes(e));
  const best = available[0];
  // A seleção sempre descreve o candidato efetivamente escolhido (finishDecision recalcula se ele mudar).
  const selectionFor = (chosen: CandidateEval | undefined): Selection | undefined => {
    if (!adaptive) return undefined;
    const pcc = chosen ? catalog?.providers[chosen.executor] : null;
    const inf = pcc?.ok && !pcc.stale ? pcc.models.find((m) => m.id === chosen?.model) : null;
    const sel = selections.find((m) => m.executor === chosen?.executor && m.model === chosen?.model);
    return {
      adaptive: true, tier: inf ? tierOf(inf, cfg).tier : assessment.tier, complexitySignals: assessment.signals,
      model: inf?.id ?? null, effort: sel?.effort ?? (inf ? selectEffort(tierOf(inf, cfg).tier, inf) : null),
      reason: sel?.reason ?? ["nenhum modelo satisfaz a capacidade e o piso exigidos"],
      attempt: 1, attemptOf: null,
    };
  };
  const selection = selectionFor(best);
  let base = { query: q, candidates: evals, notes, ...(selection ? { selection } : {}) };
  if (!best) {
    const why = needs.length ? [`nenhum modelo disponível com ${needs.join(", ")}`] : ["nenhum candidato disponível para delegar"];
    const hasKnownCatalog = adaptive && catalog !== null && Object.values(catalog.providers).some((provider) => provider.ok && !provider.stale);
    const canSelf = !adaptive && !hasKnownCatalog && q.brain !== null && needs.every((n) => n === "code");
    return {
      ...base,
      decision: {
        action: canSelf ? "self" : "judgment",
        executor: canSelf ? q.brain : null,
        model: null,
        confidence: "baixa",
        why: [...why, ...new Set(confirmationReasons), ...[...new Set(evals.flatMap((e) => e.availability.map((r) => `${e.executor}: ${r}`)))]],
      },
      explore: null,
    };
  }
  const second = available.find((e) => e.executor !== best.executor || e.model !== best.model);
  const why = [`melhor candidato: ${label(best)} (score ${best.score}; ${best.reasons[0]})`];
  if (second) why.push(`alternativa: ${label(second)} (score ${second.score}; ${second.reasons[0]})`);
  const providersLeft = new Set(available.map((e) => e.executor));

  let confidence: Decision["confidence"];
  if (best.evidence.sufficient) {
    const gap = second ? best.score - second.score : 1;
    confidence = best.evidence.n >= 2 * min && (gap >= 0.1 || !second?.evidence.sufficient) ? "alta" : "média";
  } else if (needs.some((n) => n !== "code") && providersLeft.size === 1) {
    // A capacidade exigida deixou um único fornecedor: vale a recomendação do próprio fornecedor.
    confidence = "média";
    why.unshift(`só ${best.executor} oferece ${needs.filter((n) => n !== "code").join(", ")} entre as contas conectadas; modelo escolhido pelos sinais do fornecedor`);
  } else if (providerLead(store, q, min, available)) {
    // Evidência por modelo insuficiente, mas o histórico do FORNECEDOR no mesmo tipo de tarefa é claro: um tem
    // sucesso verificado e o outro reprova (ex.: overclaim). Delega ao melhor modelo elegível desse fornecedor.
    const lead = providerLead(store, q, min, available)!;
    const pick = available.find((e) => e.executor === lead.winner) as CandidateEval;
    const index = available.indexOf(pick);
    if (index > 0) { available.splice(index, 1); available.unshift(pick); }
    confidence = "média";
    why.unshift(`histórico do fornecedor em kind=${q.kind}: ${lead.winner} ${lead.winnerStats} vs ${lead.loser} ${lead.loserStats}; modelo escolhido pela complexidade da tarefa`);
    return finishDecision(pick);
  } else {
    const leastSampled = [...available].sort((a, b) => a.evidence.n - b.evidence.n)[0] as CandidateEval;
    const tops = [...providersLeft].map((p) => available.find((e) => e.executor === p) as CandidateEval);
    return {
      ...base,
      decision: {
        action: "judgment",
        executor: null,
        model: null,
        confidence: "baixa",
        why: [`evidência insuficiente (mínimo ${min} tarefas comparáveis)`, `melhores de cada conta: ${tops.map((t) => label(t)).join(" · ")}`, ...why],
      },
      explore:
        q.risk === "low"
          ? `baixo risco: delegar a ${label(leastSampled)} gera evidência para decisões futuras`
          : "risco médio/alto sem evidência: decida pelo guia de decisão; em alto risco, implemente com quem você confia mais e peça revisão cruzada ao outro",
    };
  }

  return finishDecision(best);

  function finishDecision(chosen: CandidateEval): Recommendation {
    if (chosen !== best) {
      const sel = selectionFor(chosen);
      base = { ...base, ...(sel ? { selection: sel } : {}) };
    }
    // Mesmo fornecedor do cérebro: fazer você mesmo se for o seu modelo; senão delegar ao outro modelo do mesmo fornecedor.
    if (q.brain && chosen.executor === q.brain) {
      const sameAsBrain = q.brainModel ? namesOf(chosen, catalog).includes(q.brainModel.toLowerCase()) : null;
      if (sameAsBrain !== false) {
        return {
          ...base,
          decision: {
            action: "self",
            executor: q.brain,
            model: chosen.model,
            confidence,
            why: [
              sameAsBrain === true
                ? `o melhor candidato é você mesmo (${chosen.model}): faça sem delegar`
                : `o melhor candidato é do seu cliente (${label(chosen)}); se você já é esse modelo, faça sem delegar; se não, delegue ao ${q.brain} com model=${chosen.model}`,
              ...why,
            ],
          },
          explore: null,
        };
      }
    }
    return {
      ...base,
      decision: { action: "delegate", executor: chosen.executor, model: chosen.model, confidence, why: [`delegue a ${label(chosen)}: melhor opção disponível para esta tarefa`, ...why] },
      explore: null,
    };
  }
}

export function recommend(
  store: Store, cfg: DuoConfig, q: RouteQuery, availability: AvailabilityFn,
  catalog: Catalog | null = null, defaults: Record<Provider, string | null> = { claude: null, codex: null, gemini: null },
): Recommendation {
  const r = recommendResult(store, cfg, q, availability, catalog, defaults);
  if (!cfg.routing.adaptive.enabled) return r;
  const selection = r.selection!;
  const best = r.candidates.find((c) => c.available && c.model === selection.model && c.model !== null);
  const tier = selection.tier;
  r.decision.tier = selection.tier;
  r.decision.effort = selection.effort;
  r.decision.why.push(...selection.reason);
  const brainInfo = q.brain && q.brainModel ? catalog?.providers[q.brain].models.find((m) => [m.id, ...m.aliases].includes(q.brainModel as string)) : null;
  if (best && brainInfo && tierRank(tierOf(brainInfo, cfg).tier) > tierRank(tier)) {
    r.decision = { ...r.decision, action: "delegate", executor: best.executor, model: best.model };
    r.decision.why.unshift("economiza a cota do seu modelo; se for trivial (uma linha), faça direto");
  }
  return r;
}

function namesOf(e: CandidateEval, catalog: Catalog | null): string[] {
  const info = e.model ? catalog?.providers[e.executor]?.models.find((m) => m.id === e.model) : null;
  return [e.model ?? "", ...(info?.aliases ?? [])].filter(Boolean).map((x) => x.toLowerCase());
}

function label(c: { executor: Provider; model: string | null; displayName?: string | null }): string {
  return `${c.executor}/${c.model ?? "(modelo padrão)"}${c.displayName && c.displayName !== c.model ? ` (${c.displayName})` : ""}`;
}

export function formatRecommendation(r: Recommendation, maxCandidates = 8): string {
  const lines: string[] = [];
  const d = r.decision;
  const head =
    d.action === "delegate"
      ? `DELEGAR a ${d.executor}${d.model ? ` com model=${d.model}` : ""}`
      : d.action === "self"
        ? `FAZER VOCÊ MESMO (${d.executor}${d.model ? `, ${d.model}` : ""})`
        : "DECIDIR POR JULGAMENTO (evidência insuficiente)";
  lines.push(`Recomendação: ${head} — confiança ${d.confidence}`);
  lines.push(
    `Tarefa: kind=${r.query.kind} needs=${(r.query.needs ?? []).join(",") || "-"} tags=${r.query.tags.join(",") || "-"} risco=${r.query.risk} cérebro=${r.query.brain ?? "?"}${r.query.brainModel ? `/${r.query.brainModel}` : ""}`,
  );
  if (r.selection) lines.push(`Nível-alvo: ${d.tier}; modelo sugerido=${r.selection.model ?? "padrão"}; esforço=${d.effort ?? "padrão"}`, `Sinais: ${r.selection.complexitySignals.join(" · ")}`);
  for (const w of d.why) lines.push(`  • ${w}`);
  if (r.explore) lines.push(`  → exploração: ${r.explore}`);
  lines.push(`Candidatos (${r.candidates.length}):`);
  const shownAvailability = new Set<string>();
  for (const c of r.candidates.slice(0, maxCandidates)) {
    lines.push(`  ${c.available ? " " : "✗"} ${label(c)} score=${c.score} n=${c.evidence.n} tempo mediano=${c.evidence.medianWallMs === null ? "?" : `${Math.round(c.evidence.medianWallMs / 1000)}s`}`);
    for (const x of c.reasons.slice(1)) lines.push(`      - ${x}`);
    for (const x of c.availability) {
      if (shownAvailability.has(`${c.executor}:${x}`)) continue;
      shownAvailability.add(`${c.executor}:${x}`);
      lines.push(`      - [${c.executor}] ${x}`);
    }
  }
  if (r.candidates.length > maxCandidates) lines.push(`  … mais ${r.candidates.length - maxCandidates} (use --json para ver todos)`);
  for (const n of r.notes.slice(2)) lines.push(`nota: ${n}`);
  return lines.join("\n");
}
