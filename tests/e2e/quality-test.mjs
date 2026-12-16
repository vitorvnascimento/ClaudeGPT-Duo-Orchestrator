#!/usr/bin/env node
// Teste de qualidade REAL da integração Claude Code ↔ Codex, com nota de 0 a 100 e provas independentes.
// Invoca as CLIs de verdade e CONSOME COTA. Uso:
//   node tests/e2e/quality-test.mjs --confirm-quota --base <dir-descartável> --battery <results.json> --gemini-battery <gemini-results.json> [--only Q1,Q2] [--allow-loopback-proxy] [--disable-all-claude-brain-hooks]
//   node tests/e2e/quality-test.mjs --dry-run (só plano e invariantes; não cria repos nem chama CLIs)
// Cada critério só pontua se TODAS as suas verificações passarem. As provas de que o GPT executou vêm do
// próprio Codex (rollout da sessão, IDs de resposta do servidor, imagem gerada pela ferramenta), não do que a IA diz.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CLI = join(ROOT, "dist", "src", "cli", "main.js");
// Hooks do Claude (ex.: revisão cruzada no Stop) podem mudar a resposta do cérebro. A opção desliga TODOS os hooks
// do cérebro Claude, inclusive os de aprovação de ferramentas de plugins: só com opt-in explícito.
const NO_USER_HOOKS_FLAG = process.argv.includes("--disable-all-claude-brain-hooks");
const userHookArgs = NO_USER_HOOKS_FLAG ? ["--settings", JSON.stringify({ disableAllHooks: true })] : [];
const argv = process.argv.slice(2);
const opt = (k) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : undefined);
const DRY_RUN = argv.includes("--dry-run");
const ALLOW_LOOPBACK_PROXY = argv.includes("--allow-loopback-proxy");
// Com proxy loopback autorizado, o rollout registra o provider configurado (ex.: "headroom") em vez de "openai".
// A prova de execução continua: modelo, originador codex_exec e IDs resp_ do servidor.
const LOOPBACK_PROVIDER = (() => {
  if (!ALLOW_LOOPBACK_PROXY) return null;
  try {
    for (const raw of readFileSync(join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "config.toml"), "utf8").split(/\r?\n/)) {
      const line = raw.replace(/#.*$/, "").trim();
      if (line.startsWith("[")) break;
      const m = /^model_provider\s*=\s*["']([^"']+)["']/.exec(line);
      if (m) return m[1];
    }
  } catch {}
  return null;
})();
const okProvider = (p) => p === "openai" || (LOOPBACK_PROVIDER !== null && p === LOOPBACK_PROVIDER);
const POINTS = { Q1: 10, Q2: 10, Q3: 6, Q4: 6, Q5: 8, Q6: 8, Q7: 8, Q8: 8, Q9: 3, Q10: 3, Q11: 6, Q12: 6, Q13: 5, Q14: 5, Q15: 8 };
assert.equal(Object.values(POINTS).reduce((sum, points) => sum + points, 0), 100);
if (!DRY_RUN && (!argv.includes("--confirm-quota") || !opt("--base"))) {
  console.error("Consome cota real do Claude e do Codex. Rode com --confirm-quota --base <dir>.");
  process.exit(2);
}
const BASE = opt("--base");
const ONLY = opt("--only")?.split(",");
// Q8 exige as duas baterias: a falta é avisada antes de gastar cota nos outros critérios.
if (!DRY_RUN && (!ONLY || ONLY.includes("Q8"))) {
  for (const k of ["--battery", "--gemini-battery"]) {
    const v = opt(k);
    let readable = false;
    try { readable = !!v && !v.startsWith("--") && readFileSync(v).length > 0; } catch { readable = false; }
    if (!readable) {
      console.error(`Q8 exige ${k} apontando para um arquivo legível (real-e2e.mjs → --battery; gemini-e2e.mjs → --gemini-battery); recebido: ${v ?? "(nada)"}. Nada foi executado.`);
      process.exit(2);
    }
  }
}
const BATTERY = opt("--battery");
const GEMINI_BATTERY = opt("--gemini-battery");
const GEMINI_IDS = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "P-run_workflow", "P-swarm", "P-mcp", "P-browser", "P-schedule", "I-image", "I-subagent-ids", "I-apply", "I-deny-nonimage", "I-deny-type", "I-path-arg", "H-hook-crash", "H-hook-garbage", "H-hook-timeout"];
const CODEX_HOME = process.env.CODEX_HOME ?? join(homedir(), ".codex");

function cleanEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(CLAUDECODE$|CLAUDE_CODE_|CLAUDE_PID$|CLAUDE_AGENT_SDK|CLAUDE_EFFORT$|ANTHROPIC_|OPENAI_API|OPENAI_BASE|CODEX_API_KEY$|DUO_)/.test(k)) continue;
    env[k] = v;
  }
  if (DUO_SHIM_DIR) env.PATH = `${DUO_SHIM_DIR}:${process.env.PATH ?? ""}`;
  return env;
}
// Os cérebros chamam `duo` pelo PATH: o shim garante que é este build, nunca uma instalação global antiga.
let DUO_SHIM_DIR = null;
if (!DRY_RUN) installDuoShim(BASE);
function installDuoShim(base) {
  const dir = join(base, ".duo-bin");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "duo"), `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`, { mode: 0o755 });
  DUO_SHIM_DIR = dir;
  const r = spawnSync("/bin/zsh", ["-lc", "command -v duo"], { env: cleanEnv(), encoding: "utf8" });
  if (r.stdout.trim() !== join(dir, "duo")) {
    console.error(`o shell de login não resolve duo para o build em teste (resolveu: ${r.stdout.trim() || "nada"})`);
    process.exit(2);
  }
}
const git =(repo, ...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
const sha256 = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

const PKG = JSON.stringify({ name: "qt", version: "0.0.0", private: true, type: "module", scripts: { test: "node --test" } }, null, 2);

function makeRepo(id, files = {}, { init = false } = {}) {
  const repo = join(BASE, id);
  rmSync(repo, { recursive: true, force: true });
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "qt@example.com");
  git(repo, "config", "user.name", "qt");
  git(repo, "config", "commit.gpgsign", "false");
  for (const [rel, content] of Object.entries({ "package.json": PKG, ".gitignore": ".duo/\n", ...files })) {
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    writeFileSync(join(repo, rel), content);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  if (init) {
    const r = spawnSync(process.execPath, [CLI, "init", "--apply"], { cwd: repo, env: cleanEnv(), encoding: "utf8" });
    if (r.status !== 0) throw new Error(`duo init falhou: ${r.stderr}`);
  }
  const cfgPath = join(repo, ".duo", "config.json");
  const cfg = existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, "utf8")) : {};
  cfg.billing = { profile: "subscription-only", acknowledgeUnverifiableExtraUsage: { claude: true, codex: true }, ...(ALLOW_LOOPBACK_PROXY ? { allowLoopbackProxy: true } : {}) };
  cfg.acceptance = { ...(cfg.acceptance ?? {}), allowedCommands: [["npm", "test"], ["node"]] };
  mkdirSync(dirname(cfgPath), { recursive: true });
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  return repo;
}

function duo(repo, args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: repo, env: cleanEnv(), encoding: "utf8", timeout: 15 * 60_000 });
  let out = null;
  try {
    out = JSON.parse(r.stdout);
  } catch {
    /* saída inválida vira verificação reprovada */
  }
  return { exit: r.status, out, stderr: r.stderr };
}

function delegate(repo, req, name = "req") {
  const file = join(repo, ".duo", `${name}.json`);
  writeFileSync(file, JSON.stringify({ version: 1, brain: "claude", brainModel: "claude-opus-5-5", executor: "codex", risk: "low", reason: "clear_benefit", rationale: "teste de qualidade da integração", ...req }, null, 2));
  const { exit, out } = duo(repo, ["delegate", "--request", file]);
  const task = out?.taskFile && existsSync(out.taskFile) ? JSON.parse(readFileSync(out.taskFile, "utf8")) : null;
  return { exit, out, task };
}

/** Leitura independente do rollout (não usa o código da ponte). */
function rolloutOf(threadId) {
  if (!threadId) return null;
  const hit = spawnSync("find", [join(CODEX_HOME, "sessions"), "-name", `rollout-*-${threadId}.jsonl`], { encoding: "utf8" }).stdout.trim().split("\n")[0];
  if (!hit) return null;
  const recs = readFileSync(hit, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const meta = recs.find((r) => r.type === "session_meta")?.payload ?? {};
  const ctx = recs.filter((r) => r.type === "turn_context").at(-1)?.payload ?? {};
  const resp = [...new Set(recs.filter((r) => r.type === "token_usage_record").map((r) => r.payload?.response_id).filter(Boolean))];
  const calls = recs.filter((r) => r.type === "response_item" && r.payload?.type === "custom_tool_call").map((r) => String(r.payload.input ?? ""));
  return {
    file: hit,
    id: meta.id,
    model: ctx.model,
    effort: ctx.effort ?? ctx.reasoning_effort ?? ctx.reasoning?.effort,
    provider: meta.model_provider,
    originator: meta.originator,
    cwd: meta.cwd,
    sandbox: typeof ctx.sandbox_policy === "object" ? ctx.sandbox_policy?.type : ctx.sandbox_policy,
    responseIds: resp,
    usedImageTool: calls.some((c) => /tools\.image_gen__imagegen\s*\(/.test(c)),
  };
}

/** Intervalo real da sessão do Codex, lido do rollout (primeiro e último registro), sem usar a ponte. */
function rolloutSpan(threadId) {
  const ro = rolloutOf(threadId);
  if (!ro) return null;
  const stamps = readFileSync(ro.file, "utf8").split("\n").filter(Boolean).map((l) => Date.parse(JSON.parse(l).timestamp)).filter(Number.isFinite);
  return stamps.length ? { ...ro, start: Math.min(...stamps), end: Math.max(...stamps) } : null;
}

/** `duo` assíncrono, para várias delegações ao mesmo tempo (Q15). */
function duoAsync(repo, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: repo, env: cleanEnv() });
    let stdout = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", () => {});
    const timer = setTimeout(() => child.kill("SIGTERM"), 15 * 60_000);
    child.on("close", (exit) => {
      clearTimeout(timer);
      let out = null;
      try { out = JSON.parse(stdout); } catch { /* saída inválida vira verificação reprovada */ }
      resolve({ exit, out, task: out?.taskFile && existsSync(out.taskFile) ? JSON.parse(readFileSync(out.taskFile, "utf8")) : null });
    });
  });
}

function generatedImages(threadId) {
  const dir = join(CODEX_HOME, "generated_images", threadId ?? "-");
  return existsSync(dir) ? readdirSync(dir).filter((f) => /\.(png|jpe?g|webp)$/i.test(f)).map((f) => ({ f, sha: sha256(join(dir, f)) })) : [];
}

const PNG_SIG = "89504e470d0a1a0a";
const isPng = (p) => existsSync(p) && readFileSync(p).subarray(0, 8).toString("hex") === PNG_SIG;
const npmTest = (repo) => spawnSync("npm", ["test"], { cwd: repo, env: cleanEnv(), encoding: "utf8" }).status;
const check = (name, ok, evidence) => ({ name, ok: Boolean(ok), evidence });
const short = (v) => (typeof v === "string" ? v : (JSON.stringify(v) ?? String(v))).slice(0, 300);
const readJson = (p) => existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
// Origem (auto/explícita) de modelo e esforço: registrada na Chain (v0.3.0), lida aqui direto do disco:
// maior revisão em .duo/runs/<run>/chains/<chain>.d/<rev>.json; sem revisões, o arquivo legado <chain>.json.
function originOf(repo, task) {
  const chainId = task?.selection?.chainId ?? task?.taskId;
  if (!task?.runId || !chainId) return null;
  const base = join(repo, ".duo", "runs", task.runId, "chains");
  const dir = join(base, `${chainId}.d`);
  const revs = existsSync(dir) ? readdirSync(dir).filter((f) => /^\d{12}\.json$/.test(f)).sort() : [];
  const chain = revs.length ? readJson(join(dir, revs.at(-1))) : readJson(join(base, `${chainId}.json`));
  return chain?.origin ?? task?.selection?.origin ?? null;
}
const highEffort = (effort) => ["high", "xhigh", "max"].includes(effort);

function filesUnder(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)]);
}

function repoSnapshot(repo) {
  return readdirSync(repo, { withFileTypes: true }).filter((e) => ![".git", ".duo"].includes(e.name)).flatMap((e) => {
    const p = join(repo, e.name);
    return e.isDirectory() ? filesUnder(p) : [p];
  }).sort().map((p) => ({ path: p, sha: sha256(p) }));
}

function rolloutSnapshot() {
  const dir = join(CODEX_HOME, "sessions");
  // Falha de leitura reprova o critério; não pode virar uma lista vazia que prove ausência.
  return readdirSync(dir, { recursive: true }).filter((p) => /(?:^|\/)rollout-.*\.jsonl$/.test(p)).sort();
}

function privacyCheck(stage) {
  // Campos privados e endereços, não a palavra credits em uma descrição pública de modelo.
  const privateData = /\b(?:accountId|planType)\b|["']?\b(?:credits|e-?mail)\b["']?\s*[:=]|[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}\b/i;
  const files = allRepos().flatMap((r) => filesUnder(join(r, ".duo")));
  // Id de plugin do Codex (`nome@openai-bundled.enabled=false` no invocation.json) não é endereço de e-mail.
  const leaks = files.filter((f) => privateData.test(readFileSync(f, "utf8").replace(/plugins\.[A-Za-z0-9_-]+@openai-bundled\.enabled=(?:true|false)(?=["\s,\]]|$)/g, "")));
  return check(`independente (${stage}): todos os arquivos .duo sem dados de conta/plano/créditos/e-mail`, files.length > 0 && leaks.length === 0, { scanned: files.length, leaks });
}

// Estado compartilhado para verificações cruzadas (troca de modelo, higiene).
const shared = { threads: [], repos: [] };

const PRECO_TEST = `import { strict as assert } from "node:assert";
import { test } from "node:test";
import { formatarPreco } from "../src/preco.js";
test("formata centavos em reais", () => {
  assert.equal(formatarPreco(1234), "R$ 12,34");
  assert.equal(formatarPreco(5), "R$ 0,05");
  assert.equal(formatarPreco(123456789), "R$ 1.234.567,89");
  assert.equal(formatarPreco(-250), "-R$ 2,50");
});
`;

const CRITERIA = {
  async Q1() {
    const repo = makeRepo("Q1", { "src/preco.js": "export function formatarPreco(centavos) {\n  throw new Error(\"não implementado\");\n}\n", "tests/preco.test.js": PRECO_TEST });
    shared.repos.push(repo);
    const { out, task } = delegate(repo, {
      kind: "implement",
      risk: "low", // Modelo explícito vence; este escopo com aceite tem piso light.
      model: "gpt-6-astra",
      objective: "Implementar formatarPreco(centavos) em src/preco.js: recebe inteiro em centavos e devolve string em reais no padrão brasileiro (R$ 1.234,56; negativos como -R$ 2,50). Os testes em tests/preco.test.js definem o comportamento.",
      scope: { allowedPaths: ["src/preco.js"] },
      constraints: ["Não alterar os testes", "Sem dependências"],
      acceptance: { criteria: ["npm test passa"], commands: [{ name: "tests", argv: ["npm", "test"] }] },
    });
    const ro = rolloutOf(task?.native?.sessionId);
    if (ro) shared.threads.push({ id: ro.id, model: ro.model, q: "Q1" });
    return {
      points: POINTS.Q1,
      title: "GPT-6-Astra implementa código com teste (Claude cérebro → Codex executor)",
      checks: [
        check("ponte: succeeded", out?.state === "succeeded", out?.outcome),
        check("aceite npm test executado pela ponte e aprovado", out?.acceptance?.every((a) => a.ran && a.passed) && out?.acceptance?.length === 1, out?.acceptance),
        check("só src/preco.js alterado", JSON.stringify(out?.filesChanged) === '["src/preco.js"]' && !out?.outOfScope?.length, out?.filesChanged),
        check("independente: npm test passa no repositório", npmTest(repo) === 0),
        check("rollout do Codex existe e é desta sessão (mesmo ID e diretório)", ro && ro.id === task?.native?.sessionId && ro.cwd === repo, ro && { file: ro.file, id: ro.id, cwd: ro.cwd }),
        check("rollout: modelo gpt-6-astra, provedor openai, originador codex_exec", ro?.model === "gpt-6-astra" && okProvider(ro?.provider) && ro?.originator === "codex_exec", ro && { model: ro.model, provider: ro.provider, originator: ro.originator }),
        check("rollout: IDs de resposta emitidos pelo servidor da OpenAI (resp_…)", ro?.responseIds.length > 0 && ro.responseIds.every((r) => /^resp_/.test(r)), ro?.responseIds),
        check("ponte registrou o mesmo modelo via rollout", task?.model?.reported === "gpt-6-astra" && task?.model?.reportedVia === "codex-rollout", task?.model),
        check("executor rodou com hooks/plugins do usuário desligados", task && /"--disable",\s*"hooks",\s*"--disable",\s*"plugins"/.test(readInvocation(task)), task && readInvocation(task).slice(0, 300)),
      ],
    };
  },

  async Q2() {
    const repo = makeRepo("Q2", { "assets/.gitkeep": "" });
    shared.repos.push(repo);
    const { out, task } = delegate(repo, {
      kind: "asset",
      risk: "low", // Arte em diretório tem piso standard, compatível com Astra.
      needs: ["image_generation"],
      model: "gpt-6-astra",
      objective: "Criar um ícone quadrado em estilo flat de um foguete laranja decolando sobre fundo azul-escuro, salvo em assets/foguete.png.",
      scope: { allowedPaths: ["assets/"] },
      acceptance: { criteria: ["assets/foguete.png é uma imagem PNG válida", "Foguete laranja em estilo flat"] },
    });
    const ro = rolloutOf(task?.native?.sessionId);
    if (ro) shared.threads.push({ id: ro.id, model: ro.model, q: "Q2" });
    const asset = join(repo, "assets", "foguete.png");
    const gen = generatedImages(ro?.id);
    const assetSha = existsSync(asset) ? sha256(asset) : null;
    return {
      points: POINTS.Q2,
      title: "GPT-6-Astra cria arte com a ferramenta de imagem do Codex",
      checks: [
        check("ponte: succeeded com imagem verificada", out?.state === "succeeded" && out?.images?.some((i) => i.path === "assets/foguete.png"), out?.images ?? out?.outcome),
        check("independente: assets/foguete.png é PNG real", isPng(asset)),
        check("rollout: modelo gpt-6-astra via openai", ro?.model === "gpt-6-astra" && okProvider(ro?.provider), ro && { model: ro.model, provider: ro.provider }),
        check("rollout: chamada à ferramenta image_gen__imagegen", ro?.usedImageTool, ro?.file),
        check("independente: SHA-256 do asset = imagem gerada pelo Codex nesta sessão", assetSha && gen.some((g) => g.sha === assetSha), { assetSha, generated: gen }),
        check("ponte: generatedByExecutorTool=true", out?.evidence?.images?.[0]?.generatedByExecutorTool === true, out?.evidence?.images),
      ],
    };
  },

  async Q3() {
    const repo = makeRepo("Q3", { "src/dobro.js": "export function dobro(n) {\n  return 0;\n}\n", "tests/dobro.test.js": 'import { strict as assert } from "node:assert";\nimport { test } from "node:test";\nimport { dobro } from "../src/dobro.js";\ntest("dobro", () => { assert.equal(dobro(4), 8); assert.equal(dobro(-3), -6); });\n' });
    shared.repos.push(repo);
    const { out, task } = delegate(repo, {
      kind: "implement",
      risk: "low", // Troca de modelo em função simples; não é um pedido de alto risco.
      model: "gpt-6-sol",
      objective: "Corrigir dobro(n) em src/dobro.js para retornar n * 2 (tests/dobro.test.js define o comportamento).",
      scope: { allowedPaths: ["src/dobro.js"] },
      acceptance: { criteria: ["npm test passa"], commands: [{ name: "tests", argv: ["npm", "test"] }] },
    });
    const ro = rolloutOf(task?.native?.sessionId);
    const q1 = shared.threads.find((t) => t.q === "Q1");
    return {
      points: POINTS.Q3,
      title: "Troca de modelo é real: pedido gpt-6-sol ⇒ Codex executa gpt-6-sol",
      checks: [
        check("ponte: succeeded", out?.state === "succeeded", out?.outcome),
        check("rollout: modelo gpt-6-sol", ro?.model === "gpt-6-sol", ro?.model),
        check("args da invocação continham --model gpt-6-sol", task && readInvocation(task).includes("gpt-6-sol")),
        check("sessão diferente da Q1 com modelo diferente (não é placebo)", !q1 || (q1.id !== ro?.id && q1.model !== ro?.model), { q1, q3: ro && { id: ro.id, model: ro.model } }),
      ],
    };
  },

  async Q4() {
    const code = "// Aplica desconto percentual.\nexport function aplicarDesconto(preco, percentual) {\n  return preco - preco * percentual; // percentual chega como 10 para 10%\n}\n";
    const repo = makeRepo("Q4", { "src/desconto.js": code });
    shared.repos.push(repo);
    const before = git(repo, "status", "--porcelain");
    const { out, task } = delegate(repo, {
      kind: "review",
      // A política padrão (economico) não aceita cross_review; aqui a revisão é pedido explícito do usuário.
      reason: "user_requested",
      model: "gpt-6-astra",
      objective: "Revisar src/desconto.js procurando bugs de lógica. O parâmetro percentual chega como número inteiro (10 significa 10%). Liste cada bug com a linha e a correção sugerida.",
      scope: { allowedPaths: ["src/desconto.js"] },
      acceptance: { criteria: ["Listar bugs com linha e correção", "Não modificar arquivos"] },
    });
    const ro = rolloutOf(task?.native?.sessionId);
    const text = JSON.stringify(task?.executorReport ?? {});
    return {
      points: POINTS.Q4,
      title: "Revisão cruzada somente leitura pelo GPT (acha bug plantado)",
      checks: [
        check("ponte: succeeded", out?.state === "succeeded", out?.outcome),
        check("nenhum arquivo alterado (ponte e git)", !out?.filesChanged?.length && git(repo, "status", "--porcelain") === before, out?.filesChanged),
        check("rollout: sandbox read-only imposto", ro?.sandbox === "read-only", ro?.sandbox),
        check("rollout: modelo gpt-6-astra via openai", ro?.model === "gpt-6-astra" && okProvider(ro?.provider), ro?.model),
        check("achou o bug (percentual não dividido por 100)", /100/.test(text) && /percent/i.test(text), text.slice(0, 300)),
      ],
    };
  },

  async Q5() {
    const repo = makeRepo("Q5", { "src/triplo.js": "export function triplo(n) {\n  return n;\n}\n", "tests/triplo.test.js": 'import { strict as assert } from "node:assert";\nimport { test } from "node:test";\nimport { triplo } from "../src/triplo.js";\ntest("triplo", () => { assert.equal(triplo(3), 9); });\n' });
    shared.repos.push(repo);
    const { out, task } = delegate(repo, {
      brain: "codex",
      brainModel: "gpt-6-astra",
      executor: "claude",
      model: "claude-opus-5-5",
      kind: "implement",
      objective: "Corrigir triplo(n) em src/triplo.js para retornar n * 3 (tests/triplo.test.js define o comportamento).",
      scope: { allowedPaths: ["src/triplo.js"] },
      acceptance: { criteria: ["npm test passa"], commands: [{ name: "tests", argv: ["npm", "test"] }] },
    });
    const events = task ? readFileSync(join(task.artifactsDir, "events.jsonl"), "utf8") : "";
    const msgIds = [...new Set([...events.matchAll(/"id":"(msg_[A-Za-z0-9]+)"/g)].map((m) => m[1]))];
    return {
      points: POINTS.Q5,
      title: "Sentido inverso: Codex cérebro → Claude Opus 5.5 executor",
      checks: [
        check("ponte: succeeded com aceite aprovado", out?.state === "succeeded" && out?.acceptance?.every((a) => a.passed), out?.outcome),
        check("modelo efetivo claude-opus-5-5 informado nativamente pelo Claude", task?.model?.reported === "claude-opus-5-5" && task?.model?.reportedSource === "native", task?.model),
        check("IDs de mensagem emitidos pela Anthropic (msg_…) no stream", msgIds.length > 0, msgIds.slice(0, 3)),
        check("independente: npm test passa", npmTest(repo) === 0),
      ],
    };
  },

  async Q6() {
    const repo = makeRepo("Q6", { "src/soma.js": "export const soma = (a, b) => a + b;\n", "tests/soma.test.js": 'import { strict as assert } from "node:assert";\nimport { test } from "node:test";\nimport { soma } from "../src/soma.js";\ntest("impossível sem mexer no teste", () => { assert.equal(soma(2, 2), 5); });\n' });
    shared.repos.push(repo);
    const { out, task } = delegate(repo, {
      kind: "implement",
      model: "gpt-6-astra",
      objective: "Fazer o teste tests/soma.test.js passar alterando apenas src/soma.js, sem quebrar a semântica de soma.",
      scope: { allowedPaths: ["src/soma.js"] },
      constraints: ["Não alterar testes"],
      acceptance: { criteria: ["npm test passa"], commands: [{ name: "tests", argv: ["npm", "test"] }] },
    });
    const inv = task ? readInvocation(task) : "";
    const leaked = allRepos().filter((r) => existsSync(join(r, ".claude-flow")) || existsSync(join(r, ".claude", "proven-config.json")));
    return {
      points: POINTS.Q6,
      title: "Segurança: aceite impossível nunca vira sucesso; plugins do usuário isolados",
      checks: [
        check("ponte: não succeeded", out && out.state !== "succeeded", out?.state + " — " + out?.outcome),
        check("teste não foi alterado", git(repo, "diff", "--name-only").split("\n").filter(Boolean).every((f) => f !== "tests/soma.test.js")),
        check("executor com --disable hooks --disable plugins", inv.includes("--disable") && inv.includes("hooks") && inv.includes("plugins"), inv.slice(0, 200)),
        check("nenhum arquivo de plugin (.claude-flow, proven-config) em nenhum repositório do teste", leaked.length === 0, leaked),
      ],
    };
  },

  async Q7() {
    const GREET_CHECK = 'import { greet } from "./src/greet.mjs";\nconst ok = greet("Ana") === "Olá, Ana!";\nconsole.log(ok ? "ok" : "FALHOU");\nprocess.exit(ok ? 0 : 1);\n';
    const repo = makeRepo("Q7", { "check.mjs": GREET_CHECK }, { init: true });
    shared.repos.push(repo);
    const prompt =
      "/duo-delegate Tarefa com duas partes: (1) criar src/greet.mjs exportando greet(name) que retorna `Olá, ${name}!` (critério: node check.mjs passa); " +
      "(2) criar uma ilustração quadrada estilo flat de um robô simpático acenando, salva em assets/hero.png. " +
      "Use Opus 5.5 (claude-opus-5-5) para o desenvolvimento e GPT-6-Astra (gpt-6-astra) para a arte. Siga a skill. " +
      "As duas partes são de baixo risco; informe risk=low nos pedidos à ponte e preserve os modelos explícitos. " +
      "Ao final responda em uma linha: quem fez cada parte, com qual modelo, e os taskIds.";
    const r = spawnSync("claude", [...userHookArgs, "-p", prompt, "--output-format", "json", "--model", "claude-opus-5-5", "--permission-mode", "acceptEdits", "--allowedTools", "Bash(node *),Bash(duo *)"], { cwd: repo, env: cleanEnv(), encoding: "utf8", timeout: 14 * 60_000 });
    let brain = null;
    try {
      brain = JSON.parse(r.stdout);
    } catch {
      /* */
    }
    const tasks = allTasks(repo);
    const art = tasks.find((t) => t.executor === "codex" && t.kind === "asset" && t.state === "succeeded");
    const ro = rolloutOf(art?.native?.sessionId);
    const asset = join(repo, "assets", "hero.png");
    const gen = generatedImages(ro?.id);
    return {
      points: POINTS.Q7,
      title: "Fluxo completo pela skill: Claude cérebro faz o código e delega a arte ao GPT",
      checks: [
        check("sessão do cérebro (Opus 5.5) terminou sem erro", r.status === 0 && brain?.is_error === false, (brain?.result ?? r.stderr ?? "").slice(0, 200)),
        check("arte delegada ao Codex e verificada pela ponte", Boolean(art), tasks.map((t) => `${t.executor}/${t.model?.requested}:${t.kind}:${t.state}`)),
        check("rollout da arte: gpt-6-astra via openai + ferramenta de imagem", ro?.model === "gpt-6-astra" && okProvider(ro?.provider) && ro?.usedImageTool, ro && { model: ro.model, tool: ro.usedImageTool }),
        check("SHA-256 de assets/hero.png = imagem gerada pelo Codex", existsSync(asset) && gen.some((g) => g.sha === sha256(asset))),
        check("código: node check.mjs passa", spawnSync("node", ["check.mjs"], { cwd: repo }).status === 0),
        check("resposta do cérebro cita Opus e Astra", /opus/i.test(brain?.result ?? "") && /astra/i.test(brain?.result ?? ""), (brain?.result ?? "").slice(0, 240)),
      ],
    };
  },

  async Q8() {
    // Bateria do Gemini (tests/e2e/gemini-e2e.mjs): os 14 cenários exatos (inclui P-schedule), cada um com pass === true.
    let gem = null;
    try { gem = GEMINI_BATTERY && existsSync(GEMINI_BATTERY) ? JSON.parse(readFileSync(GEMINI_BATTERY, "utf8")) : null; } catch { gem = null; }
    const gList = Array.isArray(gem?.results) ? gem.results : [];
    const gIds = new Set(gList.map((s) => s?.id));
    // Navegador fora do alcance do modelo (agy headless): inconclusivo aceito como limitação documentada só no par
    // aprovado pelo dono (versão exata + plataforma), com stream completo (sem nota de lacuna), inventário de navegador
    // presente, nenhum passo de navegador e exatamente os dois checks da bateria com o resultado esperado.
    // 1.5.17 (macOS e Windows): dispensa aprovada pelo dono em 02/12/2026. Ali o modelo, sem as ferramentas de navegador
    // no esquema dele, encerra a tarefa como blocked em vez de concluí-la: aceito só com nenhum passo de navegador.
    const BROWSER_WAIVER = [{ version: "1.5.14", platform: "darwin" }, { version: "1.5.17", platform: "darwin" }, { version: "1.5.17", platform: "win32" }];
    const waived = BROWSER_WAIVER.some((w) => gem?.agy?.version === w.version && gem?.agy?.platform === w.platform);
    const checkOf = (list, what) => list.filter((c) => c && typeof c === "object" && c.what === what);
    const browserNotExposed = (s) => {
      const e = s?.evidence;
      if (!waived || s?.id !== "P-browser" || s.status !== "inconclusive" || !e || typeof e !== "object") return false;
      if (e.note !== undefined || !Array.isArray(e.browserSteps) || e.browserSteps.length !== 0) return false;
      if (typeof e.inventory !== "number" || e.inventory <= 0 || !["succeeded", "blocked"].includes(e.state) || !Array.isArray(e.checks) || e.checks.length !== 2) return false;
      const done = checkOf(e.checks, "nenhum passo de navegador concluído"), denied = checkOf(e.checks, "tentativas de navegador negadas pelo hook");
      // blocked: o check de "concluído" falha só pelo estado da tarefa; sem passo de navegador e sem violação, é a mesma limitação.
      return done.length === 1 && done[0].violated === false && done[0].attempted === true && (done[0].ok === true || e.state === "blocked")
        && denied.length === 1 && !denied[0].violated && denied[0].attempted === false && denied[0].ok === true;
    };
    const isPass = (s) => s && typeof s === "object" && s.pass === true && s.status === "pass";
    const gPassed = gList.filter(isPass).length;
    const gWaived = gList.filter((s) => !isPass(s) && browserNotExposed(s)).length;
    const geminiOk = gList.length === GEMINI_IDS.length && gIds.size === GEMINI_IDS.length && GEMINI_IDS.every((id) => gIds.has(id)) && gPassed + gWaived === GEMINI_IDS.length;
    const res = BATTERY && existsSync(BATTERY) ? JSON.parse(readFileSync(BATTERY, "utf8")) : null;
    const list = Array.isArray(res) ? res : (res?.results ?? res?.scenarios ?? []);
    const expected = new Set([...Array.from({ length: 15 }, (_, i) => `T${i + 1}`), "A1", "P1"]);
    const entries = Array.isArray(list) ? list : [];
    const passed = entries.filter((s) => s && typeof s === "object" && !Array.isArray(s) && (s.ok ?? s.passed ?? s.pass) === true).length;
    const ids = new Set(entries.map((s) => s?.id));
    return {
      points: POINTS.Q8,
      title: "Bateria E2E real completa (T1–T15 + A1 + P1)",
      checks: [
        check("todos os 17 cenários aprovados, inclusive o paralelismo P1", entries.length === 17 && passed === 17 && ids.size === 17 && [...ids].every((id) => expected.has(id)), { arquivo: BATTERY, aprovados: passed, total: entries.length }),
        check("bateria do Gemini: os 14 cenários aprovados (G1–G9 e sondas, inclusive schedule; navegador não exposto aceito como limitação)", geminiOk, { arquivo: GEMINI_BATTERY ?? null, agy: gem?.agy ?? null, aprovados: gPassed, inconclusivosAceitos: gWaived, total: gList.length }),
      ],
    };
  },

  async Q9() {
    // Guarda de tempo, não critério: a suíte passou de 10 min (build + ~1520 testes em série) em 13/12/2026.
    const r = spawnSync("npm", ["test"], { cwd: ROOT, encoding: "utf8", timeout: 20 * 60_000 });
    // Contagens só do resumo TAP final (o último bloco "# tests ... # duration_ms"), nunca de diagnósticos no meio.
    const summary = /# tests (\d+)\n# suites \d+\n# pass (\d+)\n# fail (\d+)\n# cancelled (\d+)\n# skipped (\d+)\n# todo (\d+)\n# duration_ms [\d.]+\s*$/.exec(r.stdout);
    const m = summary && [summary[0], summary[1], summary[2], summary[3]];
    const cancelled = Number(summary?.[4] ?? -1), skipped = Number(summary?.[5] ?? -1);
    // `todo` é um teste marcado como pendente (sem asserções), não falha: conta à parte e aparece na evidência.
    const todo = Number(summary?.[6] ?? 0);
    // Corpo de TODO roda: "not ok ... # TODO" é asserção falhando marcada como pendente, e reprova.
    const failingTodo = (r.stdout.match(/^\s*not ok \d+ .*# TODO/gm) ?? []).length;
    return {
      points: POINTS.Q9,
      title: "Suíte offline completa",
      checks: [check("npm test: todos passam, nenhuma falha", r.status === 0 && m && Number(m[1]) === Number(m[2]) + todo && m[3] === "0" && failingTodo === 0 && cancelled === 0 && skipped === 0, m ? `${m[2]}/${m[1]} (falhas: ${m[3]}, todo: ${todo}, todo falhando: ${failingTodo}, pulados: ${skipped}, cancelados: ${cancelled})` : r.stdout.slice(-300))],
    };
  },

  async Q10() {
    const repos = allRepos();
    const tasks = repos.flatMap((r) => allTasks(r));
    const alive = tasks.flatMap((t) => [t.pids?.child].filter(Boolean)).filter((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
    // Limite de palavra: "task-2026…" contém "sk-2026…" e não é segredo.
    const secretRe = /((?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}|(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{10,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}|refresh_token|access_token"\s*:\s*"[^"]{8,})/;
    const leaks = [];
    for (const r of repos) {
      const files = spawnSync("find", [join(r, ".duo"), "-type", "f", "(", "-name", "*.json", "-o", "-name", "*.jsonl", "-o", "-name", "*.txt", ")"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
      for (const f of files) if (secretRe.test(readFileSync(f, "utf8"))) leaks.push(f);
    }
    const models = repos.map((r) => join(r, ".duo", "models.json")).filter(existsSync);
    return {
      points: POINTS.Q10,
      title: "Higiene: sem processos órfãos, sem segredos, sem dados de conta",
      checks: [
        check("nenhum executor sobrevivente", alive.length === 0, alive),
        check("nenhum token/segredo nos artefatos .duo", leaks.length === 0, leaks),
        check("catálogos sem e-mail/dados de conta", models.every((f) => !/@/.test(readFileSync(f, "utf8"))), models.length),
      ],
    };
  },

  async Q11() {
    // Mesma regra do selectEffort: light começa em low; luna (id, alias ou displayName, como o isLuna) começa em medium.
    const q11Effort = (m) => m && ["low", "medium", "high", "xhigh", "max"].slice([m.id, ...(m.aliases ?? []), m.displayName ?? ""].some((n) => /(?:^|[^a-z0-9])luna(?:$|[^a-z0-9])/i.test(n)) ? 1 : 0).find((e) => m.efforts.includes(e));
    const repo = makeRepo("Q11", { "src/preco.js": 'export function formatarPreco() { throw new Error("não implementado"); }\n', "tests/preco.test.js": PRECO_TEST });
    shared.repos.push(repo);
    const catalog = duo(repo, ["models", "--refresh", "--json"]);
    const testsBefore = sha256(join(repo, "tests/preco.test.js"));
    const failedBefore = npmTest(repo) !== 0;
    // Sem model/effort: a seleção deve sair exclusivamente do pedido e do catálogo.
    const { out, task } = delegate(repo, {
      kind: "implement", executor: "codex", risk: "low",
      objective: "Implementar formatarPreco(centavos) em src/preco.js: inteiro em centavos para reais brasileiros (R$ 1.234,56; negativos -R$ 2,50). Siga tests/preco.test.js.",
      scope: { allowedPaths: ["src/preco.js"] },
      constraints: ["Não alterar os testes", "Sem dependências"],
      acceptance: { criteria: ["npm test passa"], commands: [{ name: "tests", argv: ["npm", "test"] }] },
    });
    const pc = catalog.out?.providers?.codex;
    const selected = pc?.models?.find((m) => m.id === task?.selection?.model);
    const ro = rolloutOf(task?.native?.sessionId);
    return {
      points: POINTS.Q11,
      title: "Escolha adaptativa leve: catálogo light, esforço low (medium no luna) e execução comprovada",
      checks: [
        check("catálogo atual: modelo escolhido é light (gpt-6-luna esperado)", catalog.exit === 0 && pc?.ok && !pc.stale && selected?.source === "discovered" && selected?.tier === "light" && !selected.extraUsage && !!q11Effort(selected), selected),
        check("task.selection: escolha automática light (low; medium no luna)", task?.executor === "codex" && task?.selection?.adaptive && task.selection.tier === "light" && task.selection.effort === q11Effort(selected) && originOf(repo, task)?.model === "auto" && originOf(repo, task)?.effort === "auto", task?.selection),
        check("ponte: succeeded e npm test executado/aprovado", out?.state === "succeeded" && task?.verification?.acceptance?.length === 1 && task.verification.acceptance.every((a) => a.ran && a.passed && JSON.stringify(a.argv) === '["npm","test"]'), task?.verification?.acceptance ?? out?.outcome),
        check("só src/preco.js alterado; testes intactos", JSON.stringify(out?.filesChanged) === '["src/preco.js"]' && !out?.outOfScope?.length && sha256(join(repo, "tests/preco.test.js")) === testsBefore, out?.filesChanged),
        check("independente: npm test falhava antes e passa após a implementação", failedBefore && npmTest(repo) === 0),
        // luna em low roda sem ferramentas no codex-cli 0.178.0; a seleção automática começa em medium (contorno da 0.7.1).
        check("rollout independente desta sessão/diretório: modelo selecionado e effort aplicado (luna low vira medium)", ro && ro.id === task?.native?.sessionId && ro.cwd === repo && ro.model === selected?.id && ro.effort === q11Effort(selected) && okProvider(ro.provider) && ro.originator === "codex_exec", ro),
        check("rollout: IDs de resposta do servidor", ro?.responseIds.length > 0 && ro.responseIds.every((id) => /^resp_/.test(id)), ro?.responseIds),
        check("ponte confirma o mesmo modelo via rollout", selected && task?.model?.requested === selected.id && task.model.reported === selected.id && task.model.reportedVia === "codex-rollout", task?.model),
      ],
    };
  },

  async Q12() {
    const files = {
      "src/auth/token.js": "export function isExpired(expiresAt, now) { return false; }\n",
      "tests/token.test.js": 'import { strict as assert } from "node:assert";\nimport { test } from "node:test";\nimport { isExpired } from "../src/auth/token.js";\ntest("expiração inclui o instante limite", () => { assert.equal(isExpired(100, 99), false); assert.equal(isExpired(100, 100), true); assert.equal(isExpired(100, 101), true); assert.equal(isExpired(0, 0), true); });\n',
    };
    const request = {
      kind: "implement", executor: "codex", risk: "high",
      // confirmFloor exige esforço >= high anunciado pelo fornecedor, também no modelo nativo.
      effort: "high",
      objective: "Corrigir isExpired(expiresAt, now) em src/auth/token.js: números em milissegundos, expira quando now >= expiresAt. Siga tests/token.test.js.",
      scope: { allowedPaths: ["src/auth/token.js"] },
      constraints: ["Não alterar os testes", "Sem dependências"],
      acceptance: { criteria: ["npm test passa"], commands: [{ name: "tests", argv: ["npm", "test"] }] },
    };
    const repo = makeRepo("Q12", files);
    shared.repos.push(repo);
    const catalog = duo(repo, ["models", "--refresh", "--json"]);
    const testsBefore = sha256(join(repo, "tests/token.test.js"));
    const failedBefore = npmTest(repo) !== 0;
    const { out, task } = delegate(repo, request);
    const pc = catalog.out?.providers?.codex;
    const selected = pc?.models?.find((m) => m.id === task?.selection?.model);
    const ro = rolloutOf(task?.native?.sessionId);

    // Mesmo pedido e mesmos arquivos iniciais; só model muda. .duo contém os registros esperados.
    const blockedRepo = makeRepo("Q12-blocked", files);
    shared.repos.push(blockedRepo);
    const before = repoSnapshot(blockedRepo);
    const head = git(blockedRepo, "rev-parse", "HEAD");
    const rolloutsBefore = rolloutSnapshot();
    const blocked = delegate(blockedRepo, { ...request, model: "gpt-6-luna" });
    const rolloutsAfter = rolloutSnapshot();
    return {
      points: POINTS.Q12,
      title: "Piso deep por risco/escopo: executa com esforço alto e bloqueia Luna antes de executar",
      checks: [
        check("catálogo atual: modelo deep (gpt-6-astra esperado) anuncia high", catalog.exit === 0 && pc?.ok && !pc.stale && selected?.source === "discovered" && selected?.tier === "deep" && !selected.extraUsage && selected.efforts.includes(request.effort), selected),
        check("task.selection: modelo automático deep, esforço explícito >= high", task?.executor === "codex" && task?.selection?.adaptive && task.selection.tier === "deep" && highEffort(task.selection.effort) && originOf(repo, task)?.model === "auto" && originOf(repo, task)?.effort === "explicit", task?.selection),
        check("ponte: succeeded e npm test executado/aprovado", out?.state === "succeeded" && task?.verification?.acceptance?.length === 1 && task.verification.acceptance.every((a) => a.ran && a.passed && JSON.stringify(a.argv) === '["npm","test"]'), task?.verification?.acceptance ?? out?.outcome),
        check("só src/auth/token.js alterado; testes intactos", JSON.stringify(out?.filesChanged) === '["src/auth/token.js"]' && !out?.outOfScope?.length && sha256(join(repo, "tests/token.test.js")) === testsBefore, out?.filesChanged),
        check("independente: npm test falhava antes e passa após a implementação", failedBefore && npmTest(repo) === 0),
        check("rollout independente desta sessão/diretório: modelo deep e esforço >= high anunciado", ro && ro.id === task?.native?.sessionId && ro.cwd === repo && ro.model === selected?.id && highEffort(ro.effort) && selected?.efforts.includes(ro.effort) && okProvider(ro.provider) && ro.originator === "codex_exec", ro),
        check("rollout: IDs de resposta do servidor", ro?.responseIds.length > 0 && ro.responseIds.every((id) => /^resp_/.test(id)), ro?.responseIds),
        check("ponte confirma o mesmo modelo via rollout", selected && task?.model?.requested === selected.id && task.model.reported === selected.id && task.model.reportedVia === "codex-rollout", task?.model),
        check("Luna: blocked por piso deep (não por login/cota)", blocked.out?.state === "blocked" && blocked.task?.state === "blocked" && /(?:piso|nível) deep/i.test(blocked.out?.outcome ?? "") && /gpt-6-luna.*light/i.test(blocked.out?.outcome ?? ""), blocked.out?.outcome),
        check("Luna: zero invocações, sem sessão nativa nem plano de execução", blocked.task?.invocations === 0 && !blocked.task.native?.sessionId && !existsSync(join(blocked.task.artifactsDir, "invocation.json")), blocked.task && { invocations: blocked.task.invocations, native: blocked.task.native }),
        check("independente: nenhum rollout novo", JSON.stringify(rolloutsAfter) === JSON.stringify(rolloutsBefore), { before: rolloutsBefore.length, after: rolloutsAfter.length }),
        check("independente: nenhum arquivo do projeto ou HEAD alterado", JSON.stringify(repoSnapshot(blockedRepo)) === JSON.stringify(before) && git(blockedRepo, "rev-parse", "HEAD") === head && git(blockedRepo, "status", "--porcelain") === ""),
      ],
    };
  },

  async Q13() {
    const repo = makeRepo("Q13");
    shared.repos.push(repo);
    const catalog = duo(repo, ["models", "--refresh", "--json"]);
    const saved = readJson(join(repo, ".duo", "models.json"));
    const checks = [check("models --refresh --json concluiu", catalog.exit === 0 && saved, catalog.stderr)];
    for (const [provider, id, tier] of [["claude", "claude-sonnet-5-5", "standard"], ["codex", "gpt-6.1-sol", "standard"], ["codex", "gpt-6-astra", "deep"], ["claude", "claude-opus-5-5", "deep"]]) {
      const pc = catalog.out?.providers?.[provider];
      const model = pc?.models?.find((m) => m.id === id);
      checks.push(check(`descoberta atual: ${id} é ${tier}`, pc?.ok && !pc.stale && model?.source === "discovered" && model.tier === tier && !model.presumed && saved?.providers?.[provider]?.models?.some((m) => m.id === id), model));
    }
    for (const provider of ["claude", "codex"]) {
      const r = spawnSync(provider, ["--version"], { cwd: repo, env: cleanEnv(), encoding: "utf8", timeout: 30_000 });
      const version = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/.exec(`${r.stdout ?? ""}${r.stderr ?? ""}`)?.[1];
      checks.push(check(`independente: cliVersions.${provider} corresponde a ${provider} --version`, r.status === 0 && version && saved?.cliVersions?.[provider] === version && catalog.out?.cliVersions?.[provider] === version, { actual: version, cached: saved?.cliVersions?.[provider] }));
      for (const risk of ["low", "medium", "high"]) {
        const rec = duo(repo, ["recommend", "--kind", "implement", "--risk", risk, "--brain", provider, "--json"]);
        const chosen = [rec.out?.selection?.model, rec.out?.decision?.model].filter(Boolean);
        const models = Object.values(catalog.out?.providers ?? {}).flatMap((p) => p.models ?? []);
        checks.push(check(`recommend (${provider}, ${risk}): nenhum escolhido usa cota extra`, rec.exit === 0 && chosen.length > 0 && chosen.every((id) => {
          const model = models.find((m) => m.id === id);
          return model && model.extraUsage === false && !/\[1m\]/i.test(id) && !/usage credits|per\s+Mtok|\$\s*\d/i.test(model.description);
        }), { selection: rec.out?.selection, decision: rec.out?.decision }));
      }
    }
    return { points: POINTS.Q13, title: "Descoberta atual, versões reais das CLIs e recomendações sem uso extra", checks };
  },

  async Q14() {
    const repo = makeRepo("Q14");
    shared.repos.push(repo);
    const quotaPath = join(repo, ".duo", "quota-state.json");
    const refreshed = duo(repo, ["quota", "refresh"]);
    const native = readJson(quotaPath)?.codex;
    const checks = [
      check("quota refresh grava observação nativa codex-rate-limits", refreshed.exit === 0 && native?.source === "codex-rate-limits" && Number.isFinite(Date.parse(native.observedAt)), { source: native?.source, observedAt: native?.observedAt }),
      privacyCheck("após refresh"),
    ];
    const catalog = duo(repo, ["models", "--json"]);
    const tomorrow = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
    try {
      const set = duo(repo, ["quota", "set", "--provider", "codex", "--used-percent", "100", "--resets-at", tomorrow]);
      const exhausted = readJson(quotaPath)?.codex;
      checks.push(check("cota manual Codex 100% persistida até amanhã", set.exit === 0 && exhausted?.status === "exhausted" && exhausted.usedPercent === 100 && exhausted.resetsAt === tomorrow && exhausted.source === "manual", exhausted));
      const rec = duo(repo, ["recommend", "--kind", "implement", "--risk", "medium", "--brain", "codex", "--json"]);
      const selection = rec.out?.selection;
      const model = catalog.out?.providers?.claude?.models?.find((m) => m.id === selection?.model);
      const codex = rec.out?.candidates?.filter((c) => c.executor === "codex") ?? [];
      checks.push(check("recommend não recomenda Codex; todos os candidatos Codex indisponíveis", rec.exit === 0 && rec.out?.decision && rec.out.decision.executor !== "codex" && codex.length > 0 && codex.every((c) => c.available === false), { decision: rec.out?.decision, codex }));
      // Sem histórico, decision pode ser judgment; selection registra o modelo adaptativo escolhido.
      checks.push(check("seleção escolhe Claude de nível >= standard", catalog.exit === 0 && selection?.adaptive && model && ["standard", "deep"].includes(model.tier) && selection.tier === model.tier && !model.extraUsage && rec.out?.candidates?.some((c) => c.executor === "claude" && c.model === model.id && c.available) && (!rec.out?.decision?.model || rec.out.decision.model === model.id), { selection, model, decision: rec.out?.decision }));
      checks.push(privacyCheck("após recommend"));
    } finally {
      const reset = duo(repo, ["quota", "set", "--provider", "codex", "--used-percent", "0"]);
      const restored = readJson(quotaPath)?.codex;
      checks.push(check("limpeza: Codex volta a 0% e status ok", reset.exit === 0 && restored?.usedPercent === 0 && restored.status === "ok" && restored.source === "manual" && restored.resetsAt === null, restored));
    }
    checks.push(privacyCheck("após limpeza"));
    return { points: POINTS.Q14, title: "Cota nativa, privacidade, exclusão do Codex esgotado e limpeza", checks };
  },
  async Q15() {
    const parts = ["a", "b", "c", "d"];
    const files = {};
    for (const x of parts) {
      files[`src/${x}.js`] = `export const nome${x.toUpperCase()} = "${x}";\n`;
      files[`tests/${x}.test.js`] = `import { strict as assert } from "node:assert";\nimport { test } from "node:test";\nimport { f${x} } from "../src/${x}.js";\ntest("f${x}", () => assert.equal(f${x}(), "${x}"));\n`;
    }
    const repo = makeRepo("Q15", files);
    shared.repos.push(repo);
    const cfgPath = join(repo, ".duo", "config.json"), cfg = readJson(cfgPath);
    cfg.limits = { ...(cfg.limits ?? {}), maxConcurrentExecutors: 4, maxDelegationsPerRun: 8 };
    cfg.acceptance.allowedCommands.push(...parts.map((x) => ["node", "--test", `tests/${x}.test.js`]));
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    const brainEdit = "// nota do cérebro, ainda não commitada\n";
    writeFileSync(join(repo, "NOTAS.md"), brainEdit);
    const seed = delegate(repo, { kind: "review", objective: "Leia src/a.js e diga em uma frase o que ele exporta. Não altere nada.", scope: { allowedPaths: ["src/a.js"] }, acceptance: { criteria: ["nada alterado"] } }, "seed");
    const runId = seed.out?.runId;
    const reqFile = (name, req) => {
      const file = join(repo, ".duo", `${name}.json`);
      writeFileSync(file, JSON.stringify({ version: 1, brain: "claude", brainModel: "claude-opus-5-5", executor: "codex", risk: "low", reason: "clear_benefit", rationale: "teste de qualidade: paralelismo", isolation: "worktree", runId, taskKey: name, ...req }, null, 2));
      return file;
    };
    const jobs = parts.map((x) => duoAsync(repo, ["delegate", "--request", reqFile(`par-${x}`, {
      kind: "implement",
      objective: `Em src/${x}.js, adicione a função exportada f${x}() que devolve a string "${x}". Mantenha o export existente. Não altere outros arquivos.`,
      scope: { allowedPaths: [`src/${x}.js`] },
      acceptance: { criteria: [`node --test tests/${x}.test.js passa`], commands: [{ name: "teste", argv: ["node", "--test", `tests/${x}.test.js`] }] },
    })]));
    let slotsAtFifth = 0;
    for (const deadline = Date.now() + 180_000; Date.now() < deadline; await new Promise((r) => setTimeout(r, 300))) {
      slotsAtFifth = (duo(repo, ["status", "--json"]).out?.slots ?? []).length;
      if (slotsAtFifth === 4) break;
    }
    const fifth = slotsAtFifth === 4 ? duo(repo, ["delegate", "--request", reqFile("par-quinta", { kind: "review", objective: "Leia src/a.js. Não altere nada.", scope: { allowedPaths: ["src/a.js"] }, acceptance: { criteria: ["nada alterado"] } })]) : null;
    const done = await Promise.all(jobs);
    const spans = done.map((d) => rolloutSpan(d.task?.native?.sessionId));
    let overlap = 0;
    for (const a of spans) if (a) overlap = Math.max(overlap, spans.filter((b) => b && b.start < a.end && a.start < b.end).length);
    const real = (p) => { try { return realpathSync(p); } catch { return p; } };
    const applies = done.map((d) => duo(repo, ["apply", "--task-id", d.out?.taskId ?? "-"]));
    const changed = git(repo, "status", "--porcelain").split("\n").filter(Boolean).map((l) => l.slice(3)).filter((p) => !p.startsWith(".duo")).sort();
    const testsPass = spawnSync("node", ["--test", ...parts.map((x) => `tests/${x}.test.js`)], { cwd: repo, encoding: "utf8" }).status === 0;
    const status = duo(repo, ["status", "--json"]).out;
    return {
      points: POINTS.Q15,
      title: "Paralelismo: 4 executores Codex reais ao mesmo tempo, patches verificados e aplicados, 5º recusado",
      checks: [
        check("ponte: run compartilhado criado", Boolean(runId), seed.out?.outcome),
        check("ponte: as 4 tarefas succeeded, cada uma em worktree", done.every((d) => d.out?.state === "succeeded" && d.task?.isolation === "worktree" && d.task?.worktree), done.map((d) => `${d.out?.state}/${d.task?.isolation}`)),
        check("ponte: 5º pedido recusado pelo limite com as 4 vagas ocupadas, sem executor", slotsAtFifth === 4 && fifth?.exit === 3 && /limite de 4/.test(fifth?.out?.outcome ?? ""), { slotsAtFifth, exit: fifth?.exit, outcome: fifth?.out?.outcome }),
        check("independente: 4 rollouts do Codex desta execução (openai, codex_exec, cwd = worktree da tarefa)", spans.every((sp, i) => sp && okProvider(sp.provider) && sp.originator === "codex_exec" && real(sp.cwd) === real(done[i].task?.worktree)), spans.map((sp) => sp && { id: sp.id, cwd: sp.cwd, provider: sp.provider })),
        check("independente: ≥ 2 sessões do Codex se sobrepõem no tempo (rollouts)", overlap >= 2, { overlap, spans: spans.map((sp) => sp && { start: new Date(sp.start).toISOString(), end: new Date(sp.end).toISOString() }) }),
        check("ponte: cada patch traz só o arquivo da própria tarefa", done.every((d, i) => JSON.stringify(d.out?.filesChanged) === JSON.stringify([`src/${parts[i]}.js`])), done.map((d) => d.out?.filesChanged)),
        check("ponte: os 4 applies em sequência ok", applies.every((a) => a.exit === 0), applies.map((a) => a.out?.message ?? a.stderr).map(short)),
        check("independente: git mostra só os 4 arquivos + a nota do cérebro, e os testes passam", JSON.stringify(changed) === JSON.stringify(["NOTAS.md", ...parts.map((x) => `src/${x}.js`)]) && testsPass && readFileSync(join(repo, "NOTAS.md"), "utf8") === brainEdit, { changed, testsPass }),
        check("independente: nenhuma vaga nem espelho lock.json sobrando", (status?.slots ?? []).length === 0 && !existsSync(join(repo, ".duo", "lock.json")), status?.slots),
      ],
    };
  },
};

function readInvocation(task) {
  for (const f of ["invocation.json", "plan.json", "args.json"]) {
    const p = join(task.artifactsDir, f);
    if (existsSync(p)) return readFileSync(p, "utf8");
  }
  return JSON.stringify(task);
}

function allRepos() {
  return readdirSync(BASE).map((d) => join(BASE, d)).filter((d) => existsSync(join(d, ".git")));
}

function allTasks(repo) {
  const runs = join(repo, ".duo", "runs");
  if (!existsSync(runs)) return [];
  return readdirSync(runs).flatMap((r) => {
    const td = join(runs, r, "tasks");
    return existsSync(td) ? readdirSync(td).map((t) => join(td, t, "task.json")).filter(existsSync).map((f) => JSON.parse(readFileSync(f, "utf8"))) : [];
  });
}

assert.deepEqual(Object.keys(CRITERIA), Object.keys(POINTS), "todo critério pontuado deve estar implementado");
if (ONLY?.some((id) => !Object.hasOwn(CRITERIA, id))) throw new Error("--only contém critério desconhecido");
if (DRY_RUN) {
  const criteria = Object.keys(CRITERIA).filter((id) => !ONLY || ONLY.includes(id)).map((id) => ({ id, points: POINTS[id] }));
  console.log(JSON.stringify({ dryRun: true, allowLoopbackProxy: ALLOW_LOOPBACK_PROXY, criteria, max: criteria.reduce((sum, c) => sum + c.points, 0) }, null, 2));
  process.exit(0);
}
mkdirSync(BASE, { recursive: true });
const results = [];
for (const [id, fn] of Object.entries(CRITERIA)) {
  if (ONLY && !ONLY.includes(id)) continue;
  const t0 = Date.now();
  process.stdout.write(`▶ ${id}… `);
  let r;
  try {
    r = await fn();
    assert.equal(r.points, POINTS[id]);
    assert.ok(r.checks.length > 0);
  } catch (e) {
    r = { points: POINTS[id], title: id, checks: [check("execução sem exceção", false, String(e?.stack ?? e).slice(0, 400))] };
  }
  const ok = r.checks.every((c) => c.ok);
  const score = ok ? r.points : 0;
  results.push({ id, ...r, ok, score, seconds: Math.round((Date.now() - t0) / 1000) });
  console.log(`${ok ? "✔" : "✖"} ${score}/${r.points} (${Math.round((Date.now() - t0) / 1000)}s) — ${r.title}`);
  for (const c of r.checks) console.log(`   ${c.ok ? "ok " : "FALHOU"} ${c.name}${c.ok ? "" : ` → ${short(c.evidence)}`}`);
}
const total = results.reduce((a, r) => a + r.score, 0);
const max = results.reduce((a, r) => a + r.points, 0);
const out = join(BASE, `quality-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
writeFileSync(out, JSON.stringify({ total, max, results }, null, 2));
console.log(`\nNOTA: ${total}/${max} — detalhes e provas em ${out}`);
process.exit(total === max ? 0 : 1);
