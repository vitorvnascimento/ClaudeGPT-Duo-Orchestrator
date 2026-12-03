// CLI como processo real: cancelamento, init (preview/backup), doctor e report. CLIs de IA simuladas.
import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { isPidAlive } from "../src/adapters/process.js";
import { cancelRun } from "../src/orchestration/control.js";
import { duoCliCommand } from "../src/cli/init.js";
import { activeSlots, ExecutorSlots } from "../src/state/slots.js";
import { Store, writeJsonAtomic } from "../src/state/store.js";
import { baseRequest, CLI, makeSandbox, type Sandbox } from "./helpers.js";

let sb: Sandbox | null = null;
afterEach(() => {
  sb?.cleanup();
  sb = null;
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function cli(s: Sandbox, args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: s.root, env: { ...s.env, ...env }, encoding: "utf8" });
}

describe("metadados de modelos da fase 1", () => {
  it("models mostra aviso com fetch injetado; offline e opt-out não mostram aviso", () => {
    sb = makeSandbox();
    const s = sb, cache = join(s.tmp, "cache"), preload = join(s.tmp, "fetch.mjs"), calls = join(s.tmp, "fetch-calls");
    // Impede o trabalhador de update do duo: este teste só consulta versões das CLIs.
    writeJsonAtomic(join(cache, "duo-orchestrator", "update-check.json"), { checkedAt: new Date().toISOString(), ok: false, latest: null });
    writeFileSync(preload, `import { appendFileSync } from "node:fs";
globalThis.fetch = async (url, init) => {
  appendFileSync(${JSON.stringify(calls)}, "call\\n");
  if (!String(url).startsWith("https://registry.npmjs.org/")) throw new Error("URL inesperada");
  if (process.env.FAKE_OFFLINE) throw new Error("offline");
  return { ok: true, json: async () => ({ version: String(url).includes("openai") ? "0.159.2" : "2.1.285" }) };
};`);
    const env = { ...s.env, DUO_NO_UPDATE_CHECK: "0", CI: "", CODEX_SANDBOX: "", CODEX_SANDBOX_NETWORK_DISABLED: "", XDG_CACHE_HOME: cache, FAKE_CODEX_VERSION: "0.157.1", FAKE_CLAUDE_VERSION: "2.1.283" };
    const run = (args: string[], extra: Record<string, string> = {}) => spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, CLI, ...args], { cwd: s.root, env: { ...env, ...extra }, encoding: "utf8" });
    const text = run(["models"]);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /CLI codex desatualizada \(0\.157\.1 < 0\.159\.2\).*npm i -g @openai\/codex@latest/);
    const json = run(["models", "--json"]);
    assert.equal(JSON.parse(json.stdout).warnings.length, 2);
    assert.equal(readFileSync(calls, "utf8").trim().split("\n").length, 2);
    assert.ok(!run(["models"], { DUO_NO_UPDATE_CHECK: "1" }).stdout.includes("CLI codex desatualizada"));
    assert.equal(readFileSync(calls, "utf8").trim().split("\n").length, 2);
    rmSync(join(s.root, ".duo", "cli-latest.json"));
    const offline = run(["models", "--json"], { FAKE_OFFLINE: "1" });
    assert.equal(offline.status, 0, offline.stderr);
    assert.deepEqual(JSON.parse(offline.stdout).warnings, []);
  });
  it("texto e JSON incluem nível, esforços, uso extra e origem", () => {
    sb = makeSandbox({ routing: { extraModels: ["claude:claude-fable-5-1[1m]", "codex:foo-bar"] } });
    const s = sb;
    const text = cli(s, ["models"]);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /nível deep/);
    assert.match(text.stdout, /esforços: low, high/);
    assert.match(text.stdout, /uso extra/);
    assert.match(text.stdout, /nível standard \(presumido\)/);
    assert.match(text.stdout, /\(configurado pelo usuário; não listado pela CLI\)/);
    const json = cli(s, ["models", "--json"]);
    const report = JSON.parse(json.stdout) as { cliVersions: unknown; warnings: string[]; providers: Record<string, { models: { id: string; tier: string; presumed: boolean; extraUsage: boolean; source: string }[] }> };
    assert.deepEqual(report.cliVersions, { claude: "2.1.114", codex: "0.155.0", gemini: null });
    assert.deepEqual(report.warnings, []);
    const fable = report.providers.claude?.models.find((m) => m.id === "claude-fable-5-1[1m]");
    assert.equal(fable?.tier, "deep");
    assert.equal(fable?.extraUsage, true);
    assert.equal(fable?.source, "user-config");
    const unknown = report.providers.codex?.models.find((m) => m.id === "foo-bar");
    assert.equal(unknown?.presumed, true);
    assert.equal(report.providers.codex?.models[0]?.source, "discovered");
    assert.equal(s.execCalls().length, 0);
  });
  it("doctor mostra as flags e não anuncia atualização quando desligada", () => {
    sb = makeSandbox();
    const r = cli(sb, ["doctor"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /--effort: disponível/);
    assert.match(r.stdout, /--config: disponível/);
    assert.match(r.stdout, /publicada não disponível/);
    assert.ok(!r.stdout.includes("CLI codex desatualizada"));
  });
});

describe("cancelamento", () => {
  it("duo cancel interrompe a ponte e o executor sem deixar processos órfãos", async () => {
    sb = makeSandbox({ limits: { timeoutSec: 120 } });
    const s = sb;
    const pidfile = join(s.tmp, "pids.json");
    const req = s.request(baseRequest("codex"));
    const child = spawn(process.execPath, [CLI, "delegate", "--request", req], {
      cwd: s.root,
      env: { ...s.env, FAKE_SCENARIO: "timeout", FAKE_PIDFILE: pidfile },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (b: Buffer) => (stdout += b.toString()));
    const exited = new Promise<number | null>((r) => child.on("close", (code) => r(code)));
    for (let i = 0; i < 100 && !existsSync(pidfile); i++) await sleep(100);
    assert.ok(existsSync(pidfile), "executor simulado deveria ter iniciado");
    const pids = JSON.parse(readFileSync(pidfile, "utf8")) as { self: number; grandchild: number };
    const runId = new Store(s.root).listRuns()[0]?.runId as string;
    const res = await cancelRun(s.root, runId);
    assert.equal(res.ok, true);
    const code = await exited;
    assert.equal(code, 4, stdout);
    const summary = JSON.parse(stdout) as { state: string };
    assert.equal(summary.state, "cancelled");
    await sleep(300);
    assert.equal(isPidAlive(pids.self), false);
    assert.equal(isPidAlive(pids.grandchild), false);
    const second = cli(s, ["delegate", "--request", s.request(baseRequest("codex", { runId }))]);
    assert.equal(second.status, 3);
    assert.match(second.stdout, /cancelado/);
  });
});

describe("duo init", () => {
  it("mostra preview sem escrever, cria com --apply e não sobrescreve sem --overwrite", () => {
    sb = makeSandbox();
    const s = sb;
    writeFileSync(join(s.root, "package.json"), JSON.stringify({ scripts: { test: "node -e 0" } }));
    writeFileSync(join(s.root, ".duo", "config.json"), '{"policy":"equilibrado"}\n');
    const preview = cli(s, ["init"]);
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /CONFLITO/);
    assert.match(preview.stdout, /\+ \.claude\/skills\/duo-delegate\/SKILL\.md/);
    assert.ok(!existsSync(join(s.root, ".claude", "skills")));

    const applied = cli(s, ["init", "--apply"]);
    assert.equal(applied.status, 0, applied.stderr);
    assert.equal(readFileSync(join(s.root, ".duo", "config.json"), "utf8"), '{"policy":"equilibrado"}\n');
    const skill = readFileSync(join(s.root, ".claude", "skills", "duo-delegate", "SKILL.md"), "utf8");
    // `duo` quando o PATH aponta para esta instalação (npm link), senão o caminho absoluto: não depende da máquina.
    assert.ok(skill.includes(`${duoCliCommand(s.env)} models`), "skill deve chamar o duo desta instalação");
    assert.ok(!skill.includes("{{DUO_CLI}}"));
    assert.ok(existsSync(join(s.root, ".agents", "skills", "duo-delegate", "references", "request-format.md")));
    assert.match(readFileSync(join(s.root, ".agents", "skills", "duo-delegate", "references", "request-format.md"), "utf8"), /"brain": "codex"/);

    const over = cli(s, ["init", "--apply", "--overwrite"]);
    assert.equal(over.status, 0, over.stderr);
    const cfg = JSON.parse(readFileSync(join(s.root, ".duo", "config.json"), "utf8")) as { acceptance: { allowedCommands: string[][] } };
    assert.deepEqual(cfg.acceptance.allowedCommands, [["npm", "test"]]);
    const backups = readdirSync(join(s.root, ".duo", "backups"));
    assert.equal(backups.length, 1);
    assert.equal(readFileSync(join(s.root, ".duo", "backups", backups[0] as string, ".duo", "config.json"), "utf8"), '{"policy":"equilibrado"}\n');
  });
});

describe("doctor e report", () => {
  it("doctor expõe nonce e recupera slot órfão apenas com confirmação literal", () => {
    const s = sb = makeSandbox();
    const bridge = spawnSync(process.execPath, ["-e", ""]).pid;
    const path = join(s.root, ".duo/locks/slot-0.json");
    writeJsonAtomic(path, { pid: bridge, taskId: "task-orphan-000000", runId: "run-orphan-000000", slot: 0,
      isolation: "worktree", kind: "implement", exclusive: true, nonce: "nonce-de-recuperacao", startedAt: new Date().toISOString() });
    const report = cli(s, ["doctor", "--json"]);
    assert.equal(report.status, 0, report.stderr);
    assert.equal(JSON.parse(report.stdout).executorSlots[0].nonce, "nonce-de-recuperacao");
    assert.match(cli(s, ["doctor"]).stdout, /--release-slot.*--confirm-executor-stopped/);
    for (const flags of [[], ["--confirm-executor-stopped=false"], ["--confirm-executor-stopped", "false"]]) {
      assert.notEqual(cli(s, ["doctor", "--release-slot", "nonce-de-recuperacao", ...flags]).status, 0);
      assert.equal(activeSlots(s.root).length, 1);
    }
    assert.notEqual(cli(s, ["doctor", "--release-slot", "nonce-de-recuperacao", "--confirm-executor-stopped"]).status, 0);
    writeJsonAtomic(join(s.root, ".duo/runs/run-orphan-000000/tasks/task-orphan-000000/task.json"), {
      runId: "run-orphan-000000", taskId: "task-orphan-000000", state: "succeeded", pids: { bridge, child: null },
    });
    const recovered = cli(s, ["doctor", "--release-slot", "nonce-de-recuperacao", "--confirm-executor-stopped"]);
    assert.equal(recovered.status, 0, recovered.stderr);
    assert.equal(JSON.parse(recovered.stdout).ok, true);
    assert.equal(existsSync(path), false);
    assert.equal(activeSlots(s.root).length, 0);
    assert.notEqual(cli(s, ["doctor", "--confirm-executor-stopped"]).status, 0);
    assert.notEqual(cli(s, ["doctor", "--release-slot", "nonce-de-recuperacao", "--confirm-executor-stopped"]).status, 0);
  });

  it("doctor diagnostica os dois executores sem invocar inferência", () => {
    sb = makeSandbox();
    const s = sb;
    const r = cli(s, ["doctor", "--json"]);
    assert.equal(r.status, 0, r.stderr);
    const report = JSON.parse(r.stdout) as { ready: Record<string, boolean>; providers: Record<string, { version: string; auth: { method: string } }> };
    assert.deepEqual(report.ready, { claude: true, codex: true, gemini: false });
    assert.equal(report.providers.claude?.auth.method, "subscription");
    assert.equal(report.providers.codex?.version, "0.155.0");
    assert.equal(s.execCalls().length, 0);
  });

  it("report é determinístico e separa origem das métricas; quota manual expira", () => {
    sb = makeSandbox();
    const s = sb;
    const d = cli(s, ["delegate", "--request", s.request(baseRequest("claude"))], { FAKE_WRITE: JSON.stringify({ "src/app.ts": "export const nova = 1;\n" }) });
    assert.equal(d.status, 0, d.stdout + d.stderr);
    const q = cli(s, ["quota", "set", "--provider", "codex", "--used-percent", "40", "--resets-at", "2020-01-01T00:00:00Z"]);
    assert.equal(q.status, 0, q.stderr);
    const text = cli(s, ["report"]);
    assert.match(text.stdout, /\[codex\] tasks=1 ok=1/);
    assert.match(text.stdout, /codex: expirada/);
    assert.match(text.stdout, /claude: não disponível/);
    const json = JSON.parse(cli(s, ["report", "--json"]).stdout) as { byExecutor: { codex: { nativeUsageTotals: Record<string, number> } } };
    assert.equal(json.byExecutor.codex.nativeUsageTotals.input_tokens, 24763);
    const status = cli(s, ["status"]);
    assert.match(status.stdout, /succeeded/);
    const handoff = cli(s, ["handoff", "--to", "codex", "--next", "revisar o diff"]);
    assert.equal(handoff.status, 0);
    assert.match(handoff.stdout, /Handoff para Codex/);
    assert.match(handoff.stdout, /revisar o diff/);
  });
});

describe("duo recommend", () => {
  it("doctor informa proxy loopback autorizado ou dica de opt-in", () => {
    sb = makeSandbox(); const s = sb;
    writeFileSync(join(s.home, ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:8787" } }));
    writeFileSync(join(s.home, ".codex", "config.toml"), 'model_provider = "headroom"\n[model_providers.headroom]\nbase_url = "http://127.0.0.1:8787/v1"\nrequires_openai_auth = true\n');
    s.env.FAKE_CODEX_CONFIG = JSON.stringify({ model_provider: "headroom", model_providers: { headroom: { base_url: "http://127.0.0.1:8787/v1", requires_openai_auth: true } } });
    const before = cli(s, ["doctor"]);
    assert.match(before.stdout, /se for um proxy local que usa a sua assinatura, habilite billing.allowLoopbackProxy/);
    s.config({ billing: { allowLoopbackProxy: true } });
    const after = cli(s, ["doctor"]);
    assert.equal(after.status, 0, after.stderr);
    assert.equal(after.stdout.split("proxy local (loopback) autorizado por billing.allowLoopbackProxy").length - 1, 2);
  });
  it("recommend --request inclui tier/effort/selection; status/report mostram e no-adaptive desliga", () => {
    sb = makeSandbox(); const s = sb;
    const request = baseRequest("claude", { adaptive: true, risk: "low", acceptance: { criteria: ["verificado"], commands: [{ name: "ok", argv: ["node", "-e", "process.exit(0)"] }] } });
    const path = s.request(request);
    const env = { FAKE_ADAPTIVE_CATALOG: "1" };
    const rec = cli(s, ["recommend", "--request", path, "--json"], env);
    assert.equal(rec.status, 0, rec.stderr);
    const r = JSON.parse(rec.stdout);
    assert.equal(r.decision.tier, "light"); assert.ok("effort" in r.decision);
    assert.equal(r.selection.tier, "light"); assert.ok(r.selection.model);
    assert.ok(r.selection.reason.length); assert.ok(r.selection.complexitySignals.length);
    const text = cli(s, ["recommend", "--request", path], env);
    assert.match(text.stdout, /Nível-alvo: light/); assert.match(text.stdout, /Sinais:/); assert.match(text.stdout, /esforço=/);
    assert.match(text.stdout, /Saúde de cota: claude=unknown · codex=unknown/);
    const run = cli(s, ["delegate", "--request", path], env);
    assert.equal(run.status, 0, run.stdout);
    const t = JSON.parse(run.stdout);
    for (const command of ["status", "report"]) {
      const json = cli(s, [command, "--json"], env);
      assert.deepEqual(JSON.parse(json.stdout).runs[0].tasks[0].selection, t.selection);
      assert.match(cli(s, [command], env).stdout, /seleção:/);
    }
    const disabled = cli(s, ["delegate", "--request", path, "--no-adaptive"], env);
    assert.equal(disabled.status, 0, disabled.stdout);
    assert.equal(JSON.parse(disabled.stdout).selection, undefined);
    const args = s.execCalls()[1]!.args as string[];
    assert.ok(!args.includes("--model")); assert.ok(!args.some((arg) => arg.startsWith("model_reasoning_effort=")));
  });
  it("usa o histórico real do projeto, marca indisponibilidade e registra a consulta (adaptive desligado)", () => {
    sb = makeSandbox({ routing: { adaptive: { enabled: false } } });
    const s = sb;
    const edit = JSON.stringify({ "src/app.ts": "export const app = 2;\n" });
    for (let i = 0; i < 3; i++) {
      const d = cli(s, ["delegate", "--request", s.request(baseRequest("claude", { objective: `Tarefa comparável número ${i} em src/app.ts.` }))], { FAKE_WRITE: edit });
      assert.equal(d.status, 0, d.stdout);
      s.git("checkout", "--", "src/app.ts");
    }
    const tasks = new Store(s.root).listRuns().flatMap((r) => new Store(s.root).listTasks(r));
    assert.ok(tasks.every((t) => t.tags.includes("ts")));
    const rec = cli(s, ["recommend", "--kind", "implement", "--paths", "src/app.ts", "--brain", "claude", "--json"]);
    assert.equal(rec.status, 0, rec.stderr);
    const r = JSON.parse(rec.stdout) as { decision: { action: string; executor: string }; candidates: { executor: string; evidence: { n: number } }[] };
    assert.equal(r.decision.action, "delegate");
    assert.equal(r.decision.executor, "codex");
    assert.equal(r.candidates.find((c) => c.executor === "codex")?.evidence.n, 3);
    const down = cli(s, ["recommend", "--kind", "implement", "--brain", "claude", "--json"], { FAKE_AUTH: "none" });
    const rd = JSON.parse(down.stdout) as { candidates: { available: boolean }[] };
    assert.ok(rd.candidates.every((c) => !c.available));
    const telemetry = readFileSync(join(s.root, ".duo", "telemetry.jsonl"), "utf8");
    assert.match(telemetry, /"event":"recommend"/);
    const text = cli(s, ["recommend", "--kind", "review", "--paths", "src/", "--risk", "high"]);
    assert.match(text.stdout, /Recomendação:/);
  });
});

it("status mostra os runs e tasks legíveis e lista a Chain ilegível, sem abortar", () => {
  sb = makeSandbox(); const s = sb;
  const d = cli(s, ["delegate", "--request", s.request(baseRequest("claude"))], { FAKE_WRITE: JSON.stringify({ "src/app.ts": "export const nova = 1;\n" }) });
  assert.equal(d.status, 0, d.stdout + d.stderr);
  const runId = JSON.parse(cli(s, ["status", "--json"]).stdout).runs[0].runId as string;
  const broken = join(s.root, ".duo", "runs", runId, "chains", "task-broken5.d");
  mkdirSync(broken, { recursive: true });
  writeFileSync(join(broken, "000000000001.json"), "{");
  new Store(s.root).updateRun(runId, (r) => { r.taskIds.push("task-semjson05"); });
  const json = cli(s, ["status", "--json"]);
  assert.equal(json.status, 0, json.stderr);
  const run = JSON.parse(json.stdout).runs[0];
  assert.equal(run.tasks.length, 1);
  assert.match(run.unreadable.join(" "), /task-broken5/);
  assert.match(run.unreadable.join(" "), /task-semjson05 \(task\.json ausente/);
  assert.match(cli(s, ["status"]).stdout, /registro ilegível: task-broken5/);
});

it("cancel acha o run pela pasta atual quando a config do Git fica malformada", () => {
  sb = makeSandbox(); const s = sb;
  const d = cli(s, ["delegate", "--request", s.request(baseRequest("claude"))], { FAKE_WRITE: JSON.stringify({ "src/app.ts": "export const nova = 2;\n" }) });
  assert.equal(d.status, 0, d.stdout + d.stderr);
  const runId = JSON.parse(cli(s, ["status", "--json"]).stdout).runs[0].runId as string;
  writeFileSync(join(s.root, ".git", "config"), "[core\n", { flag: "a" });
  const r = cli(s, ["cancel", "--run-id", runId]);
  assert.doesNotMatch(r.stderr, /rev-parse/);
  assert.equal(JSON.parse(r.stdout).ok, true, r.stdout + r.stderr);
  // run que não está na pasta atual: o erro do Git continua aparecendo
  assert.match(cli(s, ["cancel", "--run-id", "run-inexistente1"]).stderr, /rev-parse falhou/);
  // subpasta com uma cópia do registro: não é a raiz do checkout, o erro do Git continua
  const sub = join(s.root, "sub");
  cpSync(join(s.root, ".duo", "runs", runId), join(sub, ".duo", "runs", runId), { recursive: true });
  const fromSub = spawnSync(process.execPath, [CLI, "cancel", "--run-id", runId], { cwd: sub, env: s.env, encoding: "utf8" });
  assert.match(fromSub.stderr, /rev-parse falhou/);
});

it("status --json lista slots ativos", () => {
  sb = makeSandbox(); const s = sb, slots = new ExecutorSlots(s.root, 4);
  slots.admit({ taskId: "task-status-000000", runId: "run-status-000000", kind: "review", requested: "worktree", fixed: null, gitReady: true });
  try {
    const result = cli(s, ["status", "--json"]);
    assert.equal(result.status, 0, result.stderr);
    const data = JSON.parse(result.stdout);
    assert.equal(data.slots.length, 1);
    assert.equal(data.slots[0].taskId, "task-status-000000");
    assert.equal(data.slots[0].isolation, "worktree");
    assert.match(cli(s, ["status"]).stdout, /executor ativo: task-status-000000 .*review worktree pid/);
  } finally { slots.release(); }
  assert.deepEqual(JSON.parse(cli(s, ["status", "--json"]).stdout).slots, []);
});

describe("recommend com computer use", () => {
  it("recusa com o computer use desligado e com image_generation junto; a telemetria não guarda o texto do pedido", () => {
    sb = makeSandbox();
    const s = sb;
    const off = cli(s, ["recommend", "--kind", "investigate", "--needs", "computer_use", "--json"]);
    assert.notEqual(off.status, 0);
    assert.match(off.stderr, /computerUse\.enabled/);
    const cfgPath = join(s.root, ".duo", "config.json");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    writeFileSync(cfgPath, JSON.stringify({ ...cfg, computerUse: { enabled: true } }));
    const both = cli(s, ["recommend", "--kind", "investigate", "--needs", "computer_use,image_generation", "--json"]);
    assert.notEqual(both.status, 0);
    assert.match(both.stderr, /image_generation/);
    const req = s.request({ ...baseRequest("claude", { objective: "Digite SEGREDO-DIGITADO na Calculadora." }), executor: "codex", kind: "investigate", needs: ["computer_use"], apps: ["Calculator"] });
    const ok = cli(s, ["recommend", "--request", req, "--json"]);
    if (process.platform !== "darwin") { assert.notEqual(ok.status, 0); return; } // computer use só no macOS
    assert.equal(ok.status, 0, ok.stderr);
    assert.doesNotMatch(ok.stdout, /SEGREDO-DIGITADO/, "a saída também não repete o texto");
    const events = readFileSync(join(s.root, ".duo", "telemetry.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.event === "recommend");
    assert.ok(events.length >= 1);
    assert.doesNotMatch(JSON.stringify(events), /SEGREDO-DIGITADO/);
    const mail = s.request({ ...baseRequest("claude"), executor: "codex", kind: "investigate", needs: ["computer_use"], apps: ["Mail"] });
    const denied = cli(s, ["recommend", "--request", mail, "--json"]);
    assert.notEqual(denied.status, 0);
    assert.match(denied.stderr, /proibido/);
  });
});
