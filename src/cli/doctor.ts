// Diagnóstico sem inferência: versões, help, status e schema locais; versões publicadas consultadas anonimamente.
import { projectAgyConfigProblem } from "../state/gemini-state.js";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AGY_FLAGS, CLAUDE_FLAGS, CODEX_EXEC_FLAGS, probe, probeAgy } from "../adapters/capabilities.js";
import { geminiPlatformSupported, GEMINI_IMAGE_VERIFIED, isImageVerifiedAgy, isVerifiedAgy, agyVersionLabel, AGY_UNVERIFIED_HINT, type VerifiedAgy } from "../adapters/gemini.js";
import { geminiLoginProbe, geminiParentEnvProblem } from "../permissions/gemini-auth.js";
import { lastGeminiDrift } from "../orchestration/drift-check.js";
import { probeSandbox, unsupportedDenyGlob } from "../adapters/sandbox-profile.js";
import { runQuick } from "../adapters/process.js";
import { resolveExecutable } from "../adapters/resolve.js";
import { ConfigError, configPath, DEFAULT_CONFIG, loadConfig, type DuoConfig, type Provider } from "../config.js";
import { findGit, git, repoRoot } from "../git.js";
import { redact } from "../redact.js";
import { cachedCatalog, checkCodexCatalogContract, describeSource } from "../adapters/catalog.js";
import { cliUpdateWarnings, loadCliLatest, type FetchLike } from "../adapters/cli-latest.js";
import { Store } from "../state/store.js";
import { geminiImageQuotaOut } from "../orchestration/gemini-image.js";
import { inspectSlots, type SlotInfo } from "../state/slots.js";
import { authBlockReason, BILLING_ENV, checkAuth, childEnv, defaultAuthPaths, type AuthPaths } from "../permissions/auth.js";

export type ComputerUseDiagnostics = {
  configuredOptIn: boolean;
  platform: NodeJS.Platform;
  macosSupported: boolean;
  plugin: "computer-use@openai-bundled";
  runtime: "unified-computer-use@openai-bundled";
  pluginPresent: boolean;
  runtimePresent: boolean;
  available: boolean;
  appEnforcement: "codex-app-approvals";
  appsEnforcement: "post-execution-detection";
  reason: string;
};

export type DoctorReport = Record<string, unknown> & { ready: Record<Provider, boolean>; computerUse?: ComputerUseDiagnostics; executorSlots?: SlotInfo[] };

// Cache evidence only: never load a plugin, MCP, CLI, config contents or UI.
function cachedPluginPresent(codexHome: string, name: string): boolean {
  const dir = join(codexHome, "plugins", "cache", "openai-bundled", name);
  try {
    return readdirSync(dir, { withFileTypes: true }).some((entry) => {
      if (!entry.isDirectory()) return false;
      try {
        return statSync(join(dir, entry.name, ".codex-plugin", "plugin.json")).isFile();
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

export function computerUseDiagnostics(
  config: DuoConfig["computerUse"],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ComputerUseDiagnostics {
  const codexHome = env.CODEX_HOME ?? join(env.HOME ?? env.USERPROFILE ?? homedir(), ".codex");
  const macosSupported = platform === "darwin";
  const pluginPresent = cachedPluginPresent(codexHome, "computer-use");
  const runtimePresent = cachedPluginPresent(codexHome, "unified-computer-use");
  const missing: string[] = [];
  if (!macosSupported) missing.push("macOS required");
  if (!config.enabled) missing.push("project opt-in required (computerUse.enabled=true)");
  if (!runtimePresent) missing.push("unified-computer-use runtime missing from local cache");
  return {
    configuredOptIn: config.enabled,
    platform,
    macosSupported,
    plugin: "computer-use@openai-bundled",
    runtime: "unified-computer-use@openai-bundled",
    pluginPresent,
    runtimePresent,
    available: missing.length === 0,
    appEnforcement: "codex-app-approvals",
    appsEnforcement: "post-execution-detection",
    reason: `${missing.length ? `Prerequisites missing: ${missing.join("; ")}.` : "Local prerequisites present."} Native boundary: Codex per-app approvals; approval may still block execution. Task apps are AFTER-THE-FACT detection, not prevention. Cache evidence does not verify activation, macOS permissions, any app approval or actual clicks; no UI or inference was invoked.`,
  };
}

function hookEvents(file: string): string[] {
  try {
    const s = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as { hooks?: Record<string, unknown> };
    return Object.keys(s.hooks ?? {});
  } catch {
    return [];
  }
}

function mcpServers(file: string): string[] {
  try {
    const s = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as { mcpServers?: Record<string, unknown> };
    return Object.keys(s.mcpServers ?? {});
  } catch {
    return [];
  }
}

function orchestratorEvidence(projectRoot: string | null, env: NodeJS.ProcessEnv, home: string): string[] {
  const found: string[] = [];
  for (const bin of ["ruflo", "claude-flow", "omx", "oh-my-codex", "omniroute", "capability-router"]) {
    const r = resolveExecutable(bin, null, env);
    if (r.ok) found.push(`executável no PATH: ${r.command}`);
  }
  if (projectRoot) {
    for (const d of [".claude-flow", ".swarm", ".ruflo", ".omx", ".hive-mind"]) {
      if (existsSync(join(projectRoot, d))) found.push(`diretório de coordenador no projeto: ${d}/`);
    }
  }
  for (const d of ["ruflo", "capability-router", "oh-my-codex", "omniroute"]) {
    if (existsSync(join(home, ".claude", "skills", d))) found.push(`skill do Claude instalada: ~/.claude/skills/${d} (instalada não significa ativa)`);
    if (existsSync(join(home, ".codex", "skills", d))) found.push(`skill do Codex instalada: ~/.codex/skills/${d}`);
  }
  return found;
}

function extensionBinaries(home: string): string[] {
  const dir = join(home, ".vscode", "extensions");
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const ext of readdirSync(dir)) {
    if (/^openai\.chatgpt-/.test(ext) || /^anthropic\.claude-code-/.test(ext)) out.push(ext);
  }
  return out;
}

/** Injeção para testes: plataforma, versões verificadas do agy e sonda do sandbox-exec. */
export type DoctorGeminiOptions = { platform?: NodeJS.Platform; verified?: readonly VerifiedAgy[]; imageVerified?: readonly VerifiedAgy[]; probeSandbox?: typeof probeSandbox };

export async function doctor(cwd: string, env: NodeJS.ProcessEnv = process.env, authPathsOverride?: AuthPaths, fetchImpl?: FetchLike, gem: DoctorGeminiOptions = {}): Promise<DoctorReport> {
  const home = env.HOME ?? env.USERPROFILE ?? homedir();
  let root: string | null = null;
  // git ausente: o diagnóstico do git abaixo relata; outra falha (config malformada, link de worktree quebrado)
  // entra no relatório em vez de abortar o diagnóstico inteiro
  let rootError: string | null = null;
  try { root = repoRoot(cwd); } catch (error) { if (findGit()) rootError = redact((error as Error).message); }
  const projectRoot = root ?? cwd;
  let cfg: DuoConfig | null = null;
  let configError: string | null = null;
  try {
    cfg = loadConfig(projectRoot);
  } catch (e) {
    configError = (e as ConfigError).message;
  }
  const effectiveCfg = cfg ?? structuredClone(DEFAULT_CONFIG);
  const authPaths = authPathsOverride ?? defaultAuthPaths(projectRoot, env);
  const gitFound = findGit();
  const gitVersion = gitFound ? runQuick(gitFound, ["--version"]) : { ok: false, code: null, stdout: "", stderr: "git não encontrado numa pasta absoluta do PATH" };
  const ignored = root ? git(root, ["check-ignore", "-q", ".duo/x"]).ok : false;

  const providers: Record<string, unknown> = {};
  const ready: Record<Provider, boolean> = { claude: false, codex: false, gemini: false };
  const { env: probeEnv } = childEnv(env);
  for (const p of ["claude", "codex"] as Provider[]) {
    const resolved = resolveExecutable(p, effectiveCfg.executors[p].command, env);
    if (!resolved.ok) {
      providers[p] = { installed: false, reason: resolved.reason, blockers: [resolved.reason] };
      continue;
    }
    const caps = p === "claude" ? probe(resolved, ["--help"], CLAUDE_FLAGS, probeEnv) : probe(resolved, ["exec", "--help"], CODEX_EXEC_FLAGS, probeEnv);
    const auth = await checkAuth(p, resolved, effectiveCfg, authPaths, env, { ignoreUserConfig: effectiveCfg.executors.codex.ignoreUserConfig && caps.flags.ignoreUserConfig });
    const blockers: string[] = [];
    if (caps.missingRequired.length) blockers.push(`recursos obrigatórios ausentes: ${caps.missingRequired.join(", ")}`);
    const authReason = authBlockReason(auth);
    if (authReason) blockers.push(authReason);
    ready[p] = blockers.length === 0;
    providers[p] = {
      installed: true,
      path: resolved.command,
      source: resolved.source,
      version: caps.version,
      capabilities: caps.flags,
      missingRequired: caps.missingRequired,
      versionDivergences: caps.divergences,
      auth: {
        method: auth.method,
        detail: auth.detail,
        ...(auth.subscriptionType ? { subscriptionType: auth.subscriptionType } : {}),
        conflicts: auth.conflicts,
        warnings: auth.warnings,
        removedFromChildEnv: auth.removedEnv,
        extraUsage: auth.extraUsage,
      },
      // Contrato da fonte estável do catálogo (schema gerado localmente; sem rede nem inferência).
      ...(p === "codex" ? { catalogContract: checkCodexCatalogContract(resolved.command, resolved.prefixArgs, probeEnv) } : {}),
      blockers,
    };
  }

  // Gemini (agy): só diagnóstico local, sem inferência. O teste real de contenção fica na bateria (tests/fixtures/agy/probe).
  if (effectiveCfg.executors.gemini.enabled) {
    const resolved = resolveExecutable("agy", effectiveCfg.executors.gemini.command, env);
    if (!resolved.ok) providers.gemini = { installed: false, reason: resolved.reason, blockers: [resolved.reason] };
    else {
      const platform = gem.platform ?? process.platform;
      const caps = probeAgy(resolved, env, platform, projectRoot);
      // Windows: sem sandbox-exec (uma trava só, o gate; decisão do dono). null = não se aplica.
      const sandbox = platform === "win32" ? null : (gem.probeSandbox ?? probeSandbox)();
      const verified = isVerifiedAgy(caps.rawVersion ?? null, platform, gem.verified);
      const blockers: string[] = [];
      if (!geminiPlatformSupported(platform)) blockers.push("executor gemini exige macOS ou Windows nesta versão");
      const denyProblem = unsupportedDenyGlob(effectiveCfg.scope.deny);
      if (denyProblem) blockers.push(denyProblem);
      // Sonda que nem rodou (perfil privado recusado, por exemplo config do agy acima da pasta): esse é o problema.
      const probeFailed = Boolean(caps.profileError);
      if (caps.profileError) blockers.push(`sonda do agy: ${caps.profileError}`);
      if (!probeFailed && caps.missingRequired.length) blockers.push(`recursos obrigatórios ausentes: ${caps.missingRequired.join(", ")}`);
      if (sandbox && !sandbox.ok) blockers.push(`sandbox-exec: ${sandbox.reason}`);
      if (!probeFailed && !verified) blockers.push(`versão ${agyVersionLabel(caps.rawVersion)} do agy não verificada nesta plataforma; ${AGY_UNVERIFIED_HINT}`);
      if (!effectiveCfg.billing.acknowledgeUnverifiableExtraUsage.gemini) blockers.push("billing.acknowledgeUnverifiableExtraUsage.gemini=false");
      const parent = geminiParentEnvProblem(env, platform);
      if (parent) blockers.push(parent);
      if (platform === "win32") { const conf = projectAgyConfigProblem(projectRoot, env); if (conf) blockers.push(conf); }
      // Login sem inferência (agy models) num HOME temporário só deste diagnóstico (não disputa logs nem a limpeza).
      let auth: { method: string; detail: string } | null = null;
      if (geminiPlatformSupported(platform)) {
        const a = geminiLoginProbe(resolved, { ...probeEnv, HOME: env.HOME ?? probeEnv.HOME }, effectiveCfg, platform, projectRoot);
        auth = { method: a.method, detail: a.detail };
        if (!a.ok) blockers.push(`login do agy: ${a.method} (${a.detail})`);
      }
      ready.gemini = blockers.length === 0;
      // Imagem (Nano Banana): lista de versões própria e cota semanal lembrada pela última tarefa de imagem.
      const imageQuota = root ? (() => { try { return geminiImageQuotaOut(new Store(projectRoot)); } catch { return null; } })() : null;
      const imageReason = !isImageVerifiedAgy(caps.rawVersion ?? null, platform, gem.imageVerified ?? GEMINI_IMAGE_VERIFIED) ? `agy ${agyVersionLabel(caps.rawVersion)} sem verificação de imagem`
        : imageQuota ? `cota semanal do Gemini esgotada até ${imageQuota}` : null;
      const imageGeneration = { ready: ready.gemini && !imageReason, reason: imageReason ?? (ready.gemini ? null : "executor gemini bloqueado") };
      providers.gemini = { installed: true, path: resolved.command, source: resolved.source, version: caps.version, capabilities: caps.flags,
        missingRequired: caps.missingRequired, sandbox, verified, ...(auth ? { auth } : {}), blockers, imageGeneration };
    }
  } else providers.gemini = { enabled: false, note: "executors.gemini.enabled=false" };
  // Conferência pós-tarefa (Gemini no Windows): a última tarefa com aviso fica visível até alguém revisar, mesmo com o
  // executor desligado ou ausente hoje (o patch continua pedindo --ack-drift).
  // Histórico ilegível (checkout só leitura, task antiga) não derruba o doctor: o resto do diagnóstico sai.
  let geminiDrift: ReturnType<typeof lastGeminiDrift> | "indisponível" = null;
  if (root) { try { geminiDrift = lastGeminiDrift(new Store(projectRoot)); } catch { geminiDrift = "indisponível"; } }

  const claudeUserSettings = join(env.CLAUDE_CONFIG_DIR ?? join(home, ".claude"), "settings.json");
  const audit = {
    claudeUserHooks: hookEvents(claudeUserSettings),
    claudeProjectHooks: root ? hookEvents(join(root, ".claude", "settings.json")) : [],
    projectMcpServers: root ? mcpServers(join(root, ".mcp.json")) : [],
    codexProjectConfig: root ? existsSync(join(root, ".codex", "config.toml")) : false,
    agentsMd: root ? existsSync(join(root, "AGENTS.md")) : false,
    claudeMd: root ? existsSync(join(root, "CLAUDE.md")) : false,
    note:
      "Com a configuração padrão, o executor Claude roda com --setting-sources user e --strict-mcp-config: hooks/settings do projeto e .mcp.json não são carregados. Hooks do usuário (~/.claude/settings.json) continuam rodando. CLAUDE.md/AGENTS.md do projeto são lidos pelas CLIs.",
  };

  const warnings: string[] = [];
  const mce = effectiveCfg.limits.maxConcurrentExecutors;
  if (mce === null || mce > 4) {
    warnings.push(`limits.maxConcurrentExecutors=${mce === null ? "null (sem limite)" : mce} acima do recomendado (4): cada executor (Codex ou agy) sobe processos e MCPs próprios; acompanhe a memória. O orçamento por run (limits.maxDelegationsPerRun=${effectiveCfg.limits.maxDelegationsPerRun}) também limita o paralelismo de uma orquestração.`);
  }
  if (env.CODEX_SANDBOX_NETWORK_DISABLED === "1" || env.CODEX_SANDBOX) {
    warnings.push("processo rodando dentro do sandbox do Codex: `duo delegate` precisará de aprovação para executar fora do sandbox (rede e login do executor).");
  }
  if (root && !ignored) warnings.push(".duo/ não está no .gitignore do projeto (duo init propõe a linha)");
  const billingEnvPresent = BILLING_ENV.filter((k) => env[k] !== undefined);
  if (billingEnvPresent.length) warnings.push(`variáveis de API/gateway presentes no ambiente (removidas dos executores): ${billingEnvPresent.join(", ")}`);

  const latest = await loadCliLatest(new Store(projectRoot), effectiveCfg, { env, fetchImpl });
  const versions: Record<"claude" | "codex", string | null> = { claude: null, codex: null };
  for (const p of ["claude", "codex"] as const) {
    const info = providers[p] as { version?: string; publishedVersion?: string | null };
    versions[p] = info.version ?? null;
    info.publishedVersion = latest?.versions[p] ?? null;
  }
  warnings.push(...cliUpdateWarnings(versions, latest));
  const cat = cachedCatalog(new Store(projectRoot));
  const catalogSummary = cat ? Object.fromEntries(Object.entries(cat.providers).map(([p, pc]) => [p, describeSource(pc)])) : null;
  return {
    generatedAt: new Date().toISOString(),
    catalog: catalogSummary ? { discoveredAt: cat?.discoveredAt, ...catalogSummary } : "sem cache: rode duo models",
    system: { platform: process.platform, arch: process.arch, node: process.version, git: gitVersion.stdout.trim() || "não encontrado" },
    project: { root: root ?? null, isGitRepo: root !== null, ...(rootError ? { rootError } : {}), config: configError ?? (existsSync(configPath(projectRoot)) ? "ok" : "padrão (sem .duo/config.json)"), duoIgnored: ignored },
    providers,
    computerUse: computerUseDiagnostics(effectiveCfg.computerUse, env),
    executorSlots: inspectSlots(projectRoot),
    directions: {
      "claude→codex (Claude cérebro, Codex executor)": ready.codex ? "pronto" : "bloqueado (ver providers.codex.blockers)",
      "codex→claude (Codex cérebro, Claude executor)": ready.claude ? "pronto" : "bloqueado (ver providers.claude.blockers)",
    },
    audit,
    otherOrchestrators: orchestratorEvidence(root, env, home),
    vscodeExtensions: {
      found: extensionBinaries(home),
      note: "Binários embutidos em extensões não são usados como contrato de integração; a ponte exige as CLIs oficiais no PATH ou em executors.*.command.",
    },
    warnings,
    ready,
    ...(geminiDrift ? { geminiDrift } : {}),
  };
}

export function formatDoctor(r: DoctorReport): string {
  const lines: string[] = [];
  const sys = r.system as Record<string, string>;
  lines.push(`duo doctor — ${sys.platform}/${sys.arch} node ${sys.node} | ${sys.git}`);
  const proj = r.project as Record<string, unknown>;
  lines.push(`projeto: ${String(proj.root ?? (proj.rootError ? `(raiz do repositório ilegível: ${String(proj.rootError)})` : "(fora de repositório Git)"))} | config: ${String(proj.config)}`);
  for (const slot of r.executorSlots ?? []) {
    lines.push(`slot ${slot.slot}: ${slot.taskId}, ponte pid ${slot.pid}, exclusive=${slot.exclusive === true}, nonce=${slot.nonce}`);
    if (slot.exclusive || (slot as { phase?: string }).phase === "spawning") lines.push("  Reserva órfã: verifique que ponte, executor e descendentes terminaram; então duo doctor --release-slot <nonce> --confirm-executor-stopped. Recuperação compara nascimento da ponte com o slot e recusa filho auditado vivo; nunca mata PID não verificado.");
  }
  if (r.computerUse) {
    const cu = r.computerUse;
    lines.push(`\n[computer use — prerequisites]\n  configuredOptIn=${cu.configuredOptIn} | platform=${cu.platform} | macosSupported=${cu.macosSupported}`);
    lines.push(`  ${cu.plugin}: pluginPresent=${cu.pluginPresent} (optional legacy package; local cache only)`);
    lines.push(`  ${cu.runtime}: runtimePresent=${cu.runtimePresent} (local cache only)`);
    lines.push(`  available=${cu.available} (prerequisites only) | appEnforcement=${cu.appEnforcement} | appsEnforcement=${cu.appsEnforcement}`);
    lines.push(`  ${cu.reason}`);
  }
  const drift = r.geminiDrift as { taskId: string; changed: number; incomplete: boolean } | "indisponível" | undefined;
  if (drift === "indisponível") lines.push("conferência pós-tarefa do gemini: histórico indisponível (leitura falhou); o resto do diagnóstico segue");
  else if (drift) lines.push(`conferência pós-tarefa do gemini: ${drift.taskId} — ${drift.changed} caminho(s) mudaram fora da worktree${drift.incomplete ? "; conferência incompleta" : ""}; apply pede --ack-drift`);
  for (const [p, info] of Object.entries(r.providers as Record<string, Record<string, unknown>>)) {
    lines.push(`\n[${p}]`);
    if (p === "gemini") {
      if (info.enabled === false) { lines.push("  desligado (executors.gemini.enabled=false)"); continue; }
      if (!info.installed) { lines.push(`  não disponível: ${String(info.reason)}`); continue; }
      const sb = info.sandbox as { ok: boolean; reason?: string } | null;
      const auth = info.auth as { method?: string; detail?: string } | undefined;
      lines.push(`  ${String(info.path)} versão ${String(info.version ?? "?")} | verificada: ${info.verified ? "sim" : "não"} | sandbox-exec: ${!sb ? "não se aplica (Windows: uma trava, decisão do dono)" : sb.ok ? "ok" : `falhou (${sb.reason ?? "?"})`}`);
      if (auth) lines.push(`  login: ${String(auth.method)} — ${String(auth.detail)}`);
      const img = info.imageGeneration as { ready: boolean; reason: string | null } | undefined;
      if (img) lines.push(`  geração de imagem: ${img.ready ? "pronta" : `bloqueada (${String(img.reason)})`}`);
      for (const b of info.blockers as string[]) lines.push(`  bloqueio: ${b}`);
      continue;
    }
    if (!info.installed) {
      lines.push(`  não disponível: ${String(info.reason)}`);
      continue;
    }
    const caps = info.capabilities as Record<string, boolean>;
    lines.push(`  ${p === "claude" ? "--effort" : "--config"}: ${caps[p === "claude" ? "effort" : "config"] ? "disponível" : "não anunciado no --help"}`);
    const auth = info.auth as Record<string, unknown>;
    lines.push(`  ${String(info.path)} (${String(info.source)}) versão instalada ${String(info.version ?? "?")} | publicada ${String(info.publishedVersion ?? "não disponível")}`);
    lines.push(`  auth: ${String(auth.method)} — ${String(auth.detail)}${auth.subscriptionType ? ` — plano ${String(auth.subscriptionType)}` : ""}`);
    lines.push(`  uso extra/créditos: ${auth.extraUsage === "unverifiable-acknowledged" ? "não verificável (ciência registrada)" : "não verificável (ciência pendente)"}`);
    for (const c of auth.conflicts as string[]) lines.push(`  conflito: ${c}`);
    for (const w of auth.warnings as string[]) lines.push(`  aviso: ${w}`);
    for (const d of info.versionDivergences as string[]) lines.push(`  divergência versão/recursos: ${d}`);
    const contract = info.catalogContract as { ok: boolean; problems: string[] } | undefined;
    if (contract) {
      lines.push(
        contract.ok
          ? "  contrato do catálogo (app-server model/list, superfície estável): ok"
          : `  aviso: contrato do catálogo mudou (${contract.problems.join("; ")}); a descoberta usará o fallback (debug models / cache)`,
      );
    }
    const blockers = info.blockers as string[];
    lines.push(blockers.length ? `  BLOQUEADO: ${blockers.join(" | ")}` : "  pronto como executor");
  }
  lines.push("");
  const cat = r.catalog as Record<string, string> | string;
  if (typeof cat === "string") lines.push(`catálogo de modelos: ${cat}`);
  else {
    lines.push(`catálogo de modelos (${cat.discoveredAt}):`);
    lines.push(`  claude: ${cat.claude}`);
    lines.push(`  codex: ${cat.codex}`);
    if (cat.gemini) lines.push(`  gemini: ${cat.gemini}`);
  }
  for (const [d, s] of Object.entries(r.directions as Record<string, string>)) lines.push(`${d}: ${s}`);
  const others = r.otherOrchestrators as string[];
  if (others.length) {
    lines.push("\nOutros coordenadores/roteadores (evidência local):");
    for (const o of others) lines.push(`  - ${o}`);
    lines.push("  Mantenha uma única autoridade de orquestração: não use o duo em conjunto com outro coordenador autônomo na mesma sessão.");
  }
  for (const w of r.warnings as string[]) lines.push(`aviso: ${w}`);
  return lines.join("\n");
}
