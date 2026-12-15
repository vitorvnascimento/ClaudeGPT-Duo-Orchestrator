// Delegação ao executor Gemini de ponta a ponta com o agy falso (sem rede, sem cota).
import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { loadCatalog, withGeminiImage } from "../src/adapters/catalog.js";
import { GEMINI_VERIFIED, isVerifiedAgy } from "../src/adapters/gemini.js";
import { doctor, formatDoctor } from "../src/cli/doctor.js";
import { loadConfig } from "../src/config.js";
import { applyTask, cancelRun, classifyGeminiChain, refreshInterrupted } from "../src/orchestration/control.js";
import { DRIFT_MARKER, executorMaybeAlive, failDrift, finishDrift, geminiConfigRoots, lastGeminiDrift, recordChildExit, startDrift } from "../src/orchestration/drift-check.js";
import { delegate, type DelegateOptions } from "../src/orchestration/delegate.js";
import { saveGeminiImageQuota } from "../src/orchestration/gemini-image.js";
import { recordCapacity } from "../src/orchestration/capacity.js";
import { saveQuota } from "../src/orchestration/quota.js";
import { isPidAlive } from "../src/adapters/process.js";
import { cliEntry, packageRoot } from "../src/paths.js";
import { Store } from "../src/state/store.js";
import { baseRequest, fakeAgyCommand, makeSandbox, requiresSymlink, withFakeAgyPath, type Sandbox } from "./helpers.js";

const FAKE_AGY = join(packageRoot(), "tests", "fixtures", "fake-agy.mjs");
const VERIFIED = [{ version: "1.5.3", platform: "darwin" as const }];
let sb: Sandbox | undefined;
afterEach(() => { sb?.cleanup(); sb = undefined; });

function setup(extra: Record<string, unknown> = {}): Sandbox {
  // fakeAgyCommand: no Windows nativo, shim .cmd no PATH (a config do gemini aceita só um caminho).
  sb = makeSandbox({ executors: { gemini: { enabled: true, command: fakeAgyCommand() } }, billing: { acknowledgeUnverifiableExtraUsage: { gemini: true } }, ...extra });
  sb.env.PATH = withFakeAgyPath(`${join(process.execPath, "..")}${delimiter}${sb.env.PATH ?? ""}`);
  // Estado das cadeias dentro do sandbox: no Windows nativo a raiz vem do LOCALAPPDATA, qualquer que seja a plataforma injetada.
  sb.env.LOCALAPPDATA = join(sb.home, "AppData", "Local");
  // Perfil real simulado inteiro: sem USERPROFILE/APPDATA a conferência do Windows sai incompleta (de propósito).
  sb.env.USERPROFILE = sb.home;
  sb.env.APPDATA = join(sb.home, "AppData", "Roaming");
  return sb;
}
function req(over: Record<string, unknown> = {}) {
  return baseRequest("claude", { executor: "gemini", model: "gemini-4-argon-high", ...over });
}
// O perfil darwin cria o symlink do Keychain; requiresSymlink marca os testes que chegam a essa etapa.
async function run(s: Sandbox, r: Record<string, unknown>, env: Record<string, string> = {}, gemini: DelegateOptions["gemini"] = { verified: VERIFIED, sandbox: false }) {
  return delegate({ cwd: s.root, requestPath: s.request(r), env: { ...s.env, ...env }, authPaths: s.authPaths, gemini: { platform: "darwin", ...gemini } });
}
async function resume(s: Sandbox, taskId: string, env: Record<string, string> = {}, gemini: DelegateOptions["gemini"] = { verified: VERIFIED, sandbox: false }) {
  return delegate({ cwd: s.root, resumeTaskId: taskId, env: { ...s.env, ...env }, authPaths: s.authPaths, gemini: { platform: "darwin", ...gemini } });
}
// Windows: junção de pasta (sem privilégio de symlink); POSIX: link de pasta. Mesmas asserções nos dois.
const WINDOWS_HOST = process.platform === "win32";
const JUNCTION = WINDOWS_HOST ? "junction" as const : undefined;
const WIN_GATE = { platform: "win32" as const, nodePath: "C:\\Program Files\\nodejs\\node.exe" };
const agyRuns = (s: Sandbox) => s.log().filter((e) => e.cmd === "agy-run") as { args: string[]; stdin: string; home: string; tmpdir: string; cwd: string }[];
const task = (s: Sandbox, id: unknown) => new Store(s.root).findTask(String(id))!;

describe("delegação ao gemini", () => {
  it("a tool that ran without a gate allow (hook failed open) fails the task; an allowed one passes", requiresSymlink, async () => {
    const s = setup();
    const writes = JSON.stringify({ "src/app.ts": "export const app = 2;\n" });
    const ok = await run(s, req(), { FAKE_AGY_WRITES: writes, FAKE_AGY_STEPS: JSON.stringify([[2, "write_file", "ACTIVE", "allow"], [2, "write_file", "DONE"]]) });
    assert.equal(ok.summary.state, "succeeded", JSON.stringify(ok.summary));
    const s2 = setup();
    const bad = await run(s2, req(), { FAKE_AGY_WRITES: writes, FAKE_AGY_STEPS: JSON.stringify([[2, "write_file", "ACTIVE", "allow"], [2, "write_file", "DONE"], [4, "search_web", "ACTIVE"], [4, "search_web", "DONE"]]) });
    assert.equal(bad.summary.state, "failed", JSON.stringify(bad.summary));
    assert.match(JSON.stringify(bad.summary), /contenção do Gemini quebrada: search_web concluiu sem decisão do gate/);
  });

  it("implement runs in a worktree with private HOME/TMPDIR and the prompt only on stdin", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }) });
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    const t = task(s, out.summary.taskId);
    assert.equal(t.isolation, "worktree");
    const [call] = agyRuns(s);
    assert.ok(call);
    assert.ok(!call.home.startsWith(s.home + "/.gemini") && call.home.includes("gemini-state"));
    assert.ok(call.tmpdir.startsWith(call.home));
    assert.ok(call.stdin.includes("Adicionar a constante nova"));
    assert.ok(!call.args.join(" ").includes("Adicionar a constante nova"));
    const inv = readFileSync(join(t.artifactsDir, "invocation.json"), "utf8");
    assert.ok(!inv.includes("Adicionar a constante nova"));
    assert.ok(existsSync(join(call.cwd, ".agents", "hooks.json")));
    assert.ok(!readFileSync(join(t.artifactsDir, "changes.patch"), "utf8").includes(".agents"));
    assert.equal(s.read("src/app.ts"), "export const app = 1;\n");
  });

  it("missing ancestors are created in the worktree only", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, req({ scope: { allowedPaths: ["src/new/deep/mod.ts"] } }), { FAKE_AGY_WRITES: JSON.stringify({ "src/new/deep/mod.ts": "x\n" }) });
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    assert.equal(existsSync(join(s.root, "src", "new")), false);
  });

  it("review also runs in a worktree (gemini never runs in-place)", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, req({ kind: "review", scope: { allowedPaths: ["src"] } }));
    assert.equal(task(s, out.summary.taskId).isolation, "worktree", JSON.stringify(out.summary));
  });

  it("gemini prompt has no shell permission and leaves acceptance to the bridge", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, req({ acceptance: { criteria: ["arquivo atualizado"], commands: [{ name: "t", argv: ["node", "-e", "0"] }] } }), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "y\n" }) });
    assert.ok(out.summary.taskId, JSON.stringify(out.summary));
    const prompt = readFileSync(join(task(s, out.summary.taskId).artifactsDir, "prompt.txt"), "utf8");
    assert.doesNotMatch(prompt, /cat or sed|If you run them yourself/);
    assert.match(prompt, /do not run any program|não rode nenhum programa/i);
  });

  it("model outside ^gemini- is refused before invocation", async () => {
    const s = setup();
    const out = await run(s, req({ model: "claude-opus-5-5-high" }));
    assert.equal(out.summary.state, "blocked");
    assert.match(String(out.summary.outcome), /gemini-/);
    assert.equal(agyRuns(s).length, 0);
  });

  it("pinned model incompatible with the explicit effort is blocked before invocation", async () => {
    const s = setup();
    const out = await run(s, req({ model: "gemini-4-argon-low", effort: "high" }));
    assert.equal(out.summary.state, "blocked");
    assert.match(String(out.summary.outcome), /esforço/);
    assert.equal(agyRuns(s).length, 0);
  });

  it("only the battery-verified agy builds are verified by default", () => {
    assert.deepEqual(GEMINI_VERIFIED, [{ version: "1.5.14", platform: "darwin" }, { version: "1.5.17", platform: "darwin" }, { version: "1.5.17", platform: "win32" }, { version: "1.5.23", platform: "darwin" }, { version: "1.5.23", platform: "win32" }, { version: "1.5.30", platform: "darwin" }, { version: "1.5.30", platform: "win32" }, { version: "1.5.31", platform: "darwin" }, { version: "1.5.31", platform: "win32" }]);
    assert.equal(isVerifiedAgy("1.5.14", "darwin"), true);
    assert.equal(isVerifiedAgy("1.5.17", "darwin"), true);
    assert.equal(isVerifiedAgy("1.5.17", "win32"), true); // bateria do Windows + F5 (Process Monitor) em 02/12
    assert.equal(isVerifiedAgy("1.5.23", "win32"), true); // bateria do Windows em 04/12
    assert.equal(isVerifiedAgy("1.5.14", "win32"), false);
    assert.equal(isVerifiedAgy("1.5.15", "darwin"), false);
    assert.equal(isVerifiedAgy("1.5.14", "linux"), false);
    assert.equal(isVerifiedAgy("1.5.14-rc.1", "darwin"), false);
  });

  it("the default list admits the exact 1.5.14 build and refuses a 1.5.14 build with metadata", requiresSymlink, async () => {
    const ok = setup();
    const good = await run(ok, req(), { FAKE_AGY_VERSION: "1.5.14", FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }) }, { sandbox: false });
    assert.equal(good.summary.state, "succeeded", JSON.stringify(good.summary));
    ok.cleanup(); sb = undefined;
    for (const v of ["1.5.14+build.7", "1.5.14-rc.1", "agy 1.5.14"]) {
      const s = setup();
      const out = await run(s, req(), { FAKE_AGY_VERSION: v }, { sandbox: false });
      assert.equal(out.summary.state, "blocked", v);
      assert.match(String(out.summary.outcome), /não verificada/, v);
      // Versão simples aparece como está; outra saída vira só um hash (nunca texto cru na task/telemetria).
      assert.ok(String(out.summary.outcome).includes(/^\d+\.\d+\.\d+/.test(v) ? v : "sha256:"), String(out.summary.outcome));
      assert.equal(agyRuns(s).length, 0, v);
      s.cleanup(); sb = undefined;
    }
  });

  it("a --version probe that exits nonzero is never verified, even printing 1.5.14", async () => {
    const s = setup();
    const out = await run(s, req(), { FAKE_AGY_VERSION: "1.5.14", FAKE_AGY_VERSION_EXIT: "1" }, { sandbox: false });
    assert.equal(out.summary.state, "blocked", JSON.stringify(out.summary));
    assert.equal(agyRuns(s).length, 0);
  });

  it("an agy version outside the default verified list is refused", async () => {
    const s = setup();
    const out = await run(s, req(), {}, { sandbox: false });
    assert.equal(out.summary.state, "blocked");
    assert.match(String(out.summary.outcome), /não verificada/);
    assert.equal(agyRuns(s).length, 0);
  });

  it("unsupported platform (linux) refuses every kind", async () => {
    const s = setup();
    const out = await run(s, req({ kind: "review", scope: { allowedPaths: ["src"] } }), {}, { verified: [{ version: "1.5.3", platform: "linux" }], sandbox: false, platform: "linux" });
    assert.equal(out.summary.state, "blocked");
    assert.match(String(out.summary.outcome), /exige macOS ou Windows nesta versão/);
  });

  it("win32 passes the gates without sandbox-exec and the preflight runs in the attempt dir", async () => {
    const s = setup();
    const envOut = join(s.home, "agy-env.jsonl");
    let probed = 0;
    const withAcceptance = req({ acceptance: { criteria: ["src/app.ts exporta a constante nova"], commands: [{ name: "smoke", argv: ["node", "-e", "0"] }] } });
    const out = await run(s, withAcceptance, { LOCALAPPDATA: join(s.home, "AppData", "Local"), FAKE_AGY_ENV_OUT: envOut, FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }) },
      { verified: [{ version: "1.5.3", platform: "win32" }], platform: "win32", probe: () => { probed++; return { ok: false, reason: "não deveria rodar" }; }, gate: WIN_GATE });
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    assert.match(JSON.stringify(out.summary), /"name":"smoke","ran":true,"passed":true/);
    assert.equal(probed, 0);
    const [call] = agyRuns(s);
    assert.ok(call);
    const hook = (JSON.parse(readFileSync(join(call.cwd, ".agents", "hooks.json"), "utf8")) as Record<string, { PreToolUse: { hooks: { command: string }[] }[] }>)["duo-gate"]?.PreToolUse[0]?.hooks[0]?.command ?? "";
    assert.match(hook, /^set "NODE_OPTIONS=" && set "PATH=C:\\Program Files\\nodejs" && node "[^"]+" "[^"]+" "[^"]+" "\d+" "[^"]+gemini-gate-worker\.js" \|\| echo \{"decision":"deny","reason":"duo-gate: o hook falhou sem resposta valida"\}$/, hook);
    const lines = readFileSync(envOut, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[]; cwd: string });
    const login = lines.filter((l) => l.argv[0] === "models").at(-1);
    assert.ok(login && /attempt-/.test(login.cwd), JSON.stringify(login));
    const inv = readFileSync(join(task(s, out.summary.taskId).artifactsDir, "invocation.json"), "utf8");
    assert.ok(!inv.includes("sandbox-exec"), inv.slice(0, 400));
    assert.equal(task(s, out.summary.taskId).model.reported, "gemini-4-argon-high");
  });

  it("win32: a hook path the Windows command line refuses blocks the task (persisted, nothing launched)", async () => {
    const s = setup();
    const out = await run(s, req(), {}, { verified: [{ version: "1.5.3", platform: "win32" }], platform: "win32", gate: { platform: "win32", nodePath: "C:\\Users\\O'Neil\\node.exe" } });
    assert.equal(out.summary.state, "blocked", JSON.stringify(out.summary));
    assert.match(String(out.summary.outcome), /gate do gemini: .*caractere não suportado/);
    assert.equal(task(s, out.summary.taskId).state, "blocked");
    assert.equal(agyRuns(s).length, 0);
  });

  it("win32: an agy config file above the worktree blocks before the gate is written", async () => {
    const s = setup();
    writeFileSync(join(s.root, ".duo", ".codeium.yml"), "");
    const out = await run(s, req(), {}, { verified: [{ version: "1.5.3", platform: "win32" }], platform: "win32", gate: WIN_GATE });
    assert.equal(out.summary.state, "blocked", JSON.stringify(out.summary));
    assert.match(String(out.summary.outcome), /config do agy acima da worktree \(\.codeium\.yml, 2 níveis acima\): remova ou mova o arquivo/);
    assert.ok(!String(out.summary.outcome).includes(s.root), "caminho completo não aparece");
    assert.equal(existsSync(join(s.root, ".duo", "worktrees", String(out.summary.taskId), ".agents", "hooks.json")), false);
    assert.equal(agyRuns(s).length, 0);
  });

  // O perfil do macOS cria um link para o Keychain: no Windows nativo isso pede privilégio de symlink.
  it("darwin does not check agy config files above the worktree", requiresSymlink, async () => {
    const s = setup();
    writeFileSync(join(s.root, ".duo", ".codeium.yml"), "");
    const mac = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }) });
    assert.equal(mac.summary.state, "succeeded", JSON.stringify(mac.summary));
  });

  it("win32: an agy config file in the project root is refused before the snapshot, and resume works once it is removed", async () => {
    const s = setup();
    writeFileSync(join(s.root, "codeium.yaml"), "");
    const out = await run(s, req(), {}, { verified: [{ version: "1.5.3", platform: "win32" }], platform: "win32", gate: WIN_GATE });
    assert.equal(out.summary.state, "blocked", JSON.stringify(out.summary));
    assert.match(JSON.stringify(out.summary), /config do agy acima da worktree \(codeium\.yaml, 3 níveis acima\)/);
    assert.equal(agyRuns(s).length, 0);
    rmSync(join(s.root, "codeium.yaml"));
    assert.ok(out.summary.taskId, "o bloqueio devolve a tarefa para o --resume");
    const again = await resume(s, String(out.summary.taskId), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }) }, { verified: [{ version: "1.5.3", platform: "win32" }], platform: "win32", gate: WIN_GATE });
    assert.equal(again.summary.state, "succeeded", JSON.stringify(again.summary));
    assert.equal(again.summary.taskId, out.summary.taskId);
  });

  it("win32: an agy config that appears during the login check still blocks before the spawn", async () => {
    const s = setup();
    const out = await run(s, req(), { FAKE_AGY_MODELS_TOUCH: join(s.root, ".duo", "codeium.yml") }, { verified: [{ version: "1.5.3", platform: "win32" }], platform: "win32", gate: WIN_GATE });
    assert.equal(out.summary.state, "blocked", JSON.stringify(out.summary));
    assert.match(String(out.summary.outcome), /config do agy acima da worktree \(codeium\.yml, 2 níveis acima\)/);
    assert.equal(agyRuns(s).length, 0);
  });

  it("win32: a gate file removed during the login check blocks before the spawn", async () => {
    const s = setup();
    const out = await run(s, req(), { FAKE_AGY_MODELS_RM_ALLOWLIST: "1" }, { verified: [{ version: "1.5.3", platform: "win32" }], platform: "win32", gate: WIN_GATE });
    assert.equal(out.summary.state, "blocked", JSON.stringify(out.summary));
    assert.match(String(out.summary.outcome), /gate do gemini ausente ou trocado antes do início \(allowlist\.json\)/);
    assert.equal(agyRuns(s).length, 0);
    assert.equal(new Store(s.root).loadRun(String(out.summary.runId))?.invocations, 0); // bloqueio antes da cobrança
  });

  it("a resume whose saved worktree now points at the main checkout blocks without touching it", async () => {
    const s = setup();
    const first = await run(s, req(), { FAKE_AGY_AUTH: "apikey" }); // bloqueada no login: worktree criada, retomável
    assert.equal(first.summary.state, "blocked", JSON.stringify(first.summary));
    const t = task(s, first.summary.taskId);
    const wt = String(t.worktree);
    rmSync(wt, { recursive: true, force: true });
    symlinkSync(s.root, wt, JUNCTION);
    const index = readFileSync(join(s.root, ".git", "index"));
    const out = await resume(s, String(t.taskId), {});
    assert.equal(out.summary.state, "blocked", JSON.stringify(out.summary));
    assert.match(String(out.summary.outcome), /não é mais uma worktree registrada/);
    assert.equal(existsSync(join(s.root, ".agents")), false);
    assert.deepEqual(readFileSync(join(s.root, ".git", "index")), index);
    rmSync(wt);
  });

  it("a resume whose saved worktree was moved away blocks without recreating it", async () => {
    const s = setup();
    const first = await run(s, req(), { FAKE_AGY_AUTH: "apikey" }); // bloqueada no login: worktree criada, retomável
    assert.equal(first.summary.state, "blocked", JSON.stringify(first.summary));
    const t = task(s, first.summary.taskId);
    const wt = String(t.worktree), moved = `${wt}-movida`;
    s.git("worktree", "move", wt, moved);
    const snapshot = t.base?.snapshot;
    const out = await resume(s, String(t.taskId), {});
    assert.equal(out.summary.state, "blocked", JSON.stringify(out.summary));
    assert.match(String(out.summary.outcome), /movida ou apagada/);
    assert.equal(existsSync(wt), false);
    assert.equal(task(s, t.taskId).base?.snapshot, snapshot);
    assert.equal(agyRuns(s).length, 0);
  });

  it("a worktree id saved in the old dev:ino format still resumes the same worktree", async () => {
    const WIN = { verified: [{ version: "1.5.3", platform: "win32" as const }], platform: "win32" as const, gate: WIN_GATE };
    const s = setup();
    const first = await run(s, req(), { FAKE_AGY_AUTH: "apikey" }, WIN); // win32 simulado: sem link do Keychain (Windows sem privilégio)
    assert.equal(first.summary.state, "blocked", JSON.stringify(first.summary));
    const store = new Store(s.root);
    const t = store.loadTask(String(first.summary.runId), String(first.summary.taskId))!;
    t.worktreeId = t.worktreeId!.split(":").slice(0, 2).join(":");
    store.saveTask(t);
    const out = await resume(s, String(t.taskId), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 6;\n" }) }, WIN);
    assert.doesNotMatch(String(out.summary.outcome), /não é mais uma worktree registrada/);
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
  });

  it("a task saved before worktreeId resumes only while its worktree HEAD is still the task base", async () => {
    const WIN = { verified: [{ version: "1.5.3", platform: "win32" as const }], platform: "win32" as const, gate: WIN_GATE };
    const s = setup();
    const first = await run(s, req(), { FAKE_AGY_AUTH: "apikey" }, WIN);
    assert.equal(first.summary.state, "blocked", JSON.stringify(first.summary));
    const store = new Store(s.root);
    const legacy = () => { const t = store.loadTask(String(first.summary.runId), String(first.summary.taskId))!; delete t.worktreeId; store.saveTask(t); return t; };
    const t = legacy();
    const wt = String(t.worktree);
    // outro checkout no mesmo caminho, em outro commit: sem identidade gravada, o HEAD fora da base recusa
    assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "outro"], { cwd: wt }).status, 0);
    const refused = await resume(s, String(t.taskId), {}, WIN);
    assert.equal(refused.summary.state, "blocked", JSON.stringify(refused.summary));
    assert.match(String(refused.summary.outcome), /não é mais uma worktree registrada/);
    assert.equal(spawnSync("git", ["checkout", "-q", "--detach", String(t.base!.head)], { cwd: wt }).status, 0);
    legacy();
    const out = await resume(s, String(t.taskId), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 7;\n" }) }, WIN);
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    assert.ok(store.loadTask(String(out.summary.runId), String(out.summary.taskId))?.worktreeId); // identidade passa a ser gravada
  });

  it("a hook config the bridge cannot disable blocks admission before any invocation", async () => {
    const s = setup();
    assert.equal(spawnSync("git", ["config", "hook.a=b.command", "true"], { cwd: s.root }).status, 0);
    const out = await run(s, req(), {});
    assert.notEqual(out.summary.state, "succeeded", JSON.stringify(out.summary));
    assert.match(String(out.summary.outcome ?? out.summary.error ?? JSON.stringify(out.summary)), /'=' no nome/);
    assert.equal(out.summary.invocations ?? 0, 0);
  });

  it("a task saved before worktreeId that started dirty resumes at its snapshot commit", async () => {
    const WIN = { verified: [{ version: "1.5.3", platform: "win32" as const }], platform: "win32" as const, gate: WIN_GATE };
    const s = setup();
    writeFileSync(join(s.root, "src", "app.ts"), "export const app = 2;\n"); // início sujo: HEAD da worktree = snapshot
    const first = await run(s, req(), { FAKE_AGY_AUTH: "apikey" }, WIN);
    assert.equal(first.summary.state, "blocked", JSON.stringify(first.summary));
    const store = new Store(s.root);
    const t = store.loadTask(String(first.summary.runId), String(first.summary.taskId))!;
    assert.ok(t.base?.snapshot, "snapshot do início sujo");
    delete t.worktreeId; store.saveTask(t);
    const out = await resume(s, String(t.taskId), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 8;\n" }) }, WIN);
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
  });

  it("a resume whose saved worktree path now holds another linked checkout blocks", async () => {
    const s = setup();
    const first = await run(s, req(), { FAKE_AGY_AUTH: "apikey" });
    assert.equal(first.summary.state, "blocked", JSON.stringify(first.summary));
    const t = task(s, first.summary.taskId);
    const wt = String(t.worktree);
    assert.ok(t.worktreeId, "identidade da worktree gravada na criação");
    assert.equal(spawnSync("git", ["worktree", "remove", "--force", wt], { cwd: s.root }).status, 0);
    assert.equal(spawnSync("git", ["worktree", "add", "-q", "--detach", wt], { cwd: s.root }).status, 0); // mesmo caminho, outra pasta
    const out = await resume(s, String(t.taskId), {});
    assert.equal(out.summary.state, "blocked", JSON.stringify(out.summary));
    assert.match(String(out.summary.outcome), /não é mais uma worktree registrada/);
    assert.equal(existsSync(join(wt, ".agents")), false);
  });

  it("win32: a refused probe profile blocks with its own reason, not as an unverified version", async () => {
    const s = setup();
    const local = join(s.home, "AppData", "Local");
    mkdirSync(local, { recursive: true });
    writeFileSync(join(local, ".codeium.yml"), "");
    const out = await run(s, req(), { LOCALAPPDATA: local }, { verified: [{ version: "1.5.3", platform: "win32" }], platform: "win32" });
    assert.equal(out.summary.state, "blocked");
    assert.match(String(out.summary.outcome), /sonda do agy: .*config do agy acima/);
    assert.doesNotMatch(String(out.summary.outcome), /não verificada/);
    assert.equal(agyRuns(s).length, 0);
  });

  it("failed OS probe refuses a review too", async () => {
    const s = setup();
    const out = await run(s, req({ kind: "review", scope: { allowedPaths: ["src"] } }), {}, { verified: VERIFIED, probe: () => ({ ok: false, reason: "sem sandbox" }) });
    assert.equal(out.summary.state, "blocked");
    assert.match(String(out.summary.outcome), /sem sandbox/);
  });

  it("GEMINI_API_KEY in the brain env blocks before sanitizing", async () => {
    const s = setup();
    const out = await run(s, req(), { GEMINI_API_KEY: "x" });
    assert.equal(out.summary.state, "blocked");
    assert.match(String(out.summary.outcome), /GEMINI_API_KEY/);
    assert.equal(agyRuns(s).length, 0);
  });

  it("a deny glob the OS profile cannot enforce blocks before any worktree is created", async () => {
    const s = setup({ scope: { deny: [".git/**", ".duo/**", "?.txt"] } });
    const out = await run(s, req());
    assert.equal(out.summary.state, "blocked", JSON.stringify(out.summary));
    assert.match(String(out.summary.outcome), /scope\.deny/);
    assert.equal(task(s, out.summary.taskId).worktree ?? null, null);
    assert.equal(agyRuns(s).length, 0);
  });

  it("an API-key login signal blocks before the model call", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, req(), { FAKE_AGY_AUTH: "apikey" });
    assert.equal(out.summary.state, "blocked");
    assert.match(String(out.summary.outcome), /api_key/);
    assert.equal(agyRuns(s).length, 0);
  });

  it("denied action with no report → failed summary names the action", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, req(), { FAKE_AGY_SCENARIO: "synthetic-denied-empty" });
    assert.equal(out.summary.state, "failed");
    assert.match(String(out.summary.outcome), /negada pela contenção.*write_file/);
  });

  it("served model from the gate log is recorded", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "z\n" }) });
    assert.equal(task(s, out.summary.taskId).model.reported, "gemini-4-argon-high");
  });

  it("a gemini task blocked before admission is still resumable (born in a worktree)", requiresSymlink, async () => {
    const s = setup();
    const blocked = await run(s, req(), { FAKE_AGY_VERSION: "1.5.2" });
    assert.equal(blocked.summary.state, "blocked", JSON.stringify(blocked.summary));
    assert.equal(task(s, blocked.summary.taskId).isolation, "worktree");
    const out = await resume(s, String(blocked.summary.taskId), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }) });
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
  });

  it("an explicit in-place gemini request is persisted as worktree and stays resumable", requiresSymlink, async () => {
    const s = setup();
    const blocked = await run(s, req({ isolation: "in-place" }), { FAKE_AGY_VERSION: "1.5.2" });
    assert.equal(blocked.summary.state, "blocked", JSON.stringify(blocked.summary));
    assert.equal(task(s, blocked.summary.taskId).isolation, "worktree");
    const out = await resume(s, String(blocked.summary.taskId), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }) });
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
  });

  it("a worktree created for another executor gets .agents excluded from the gemini patch", requiresSymlink, async () => {
    const s = setup();
    const blocked = await run(s, req(), { FAKE_AGY_AUTH: "apikey" });
    assert.equal(blocked.summary.state, "blocked", JSON.stringify(blocked.summary));
    const store = new Store(s.root);
    const t = task(s, blocked.summary.taskId);
    t.worktreeLinks = (t.worktreeLinks ?? []).filter((l) => l !== ".agents"); store.saveTask(t);
    const out = await resume(s, String(blocked.summary.taskId), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }) });
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    const patch = readFileSync(join(task(s, out.summary.taskId).artifactsDir, "changes.patch"), "utf8");
    assert.ok(!patch.includes(".agents"));
  });

  // Atualização externa do agy entre a verificação da versão e o spawn: a tarefa bloqueia, o binário novo não roda.
  it("an agy launcher swapped after the version check never runs the task", { skip: process.platform === "win32" }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "duo-agy-swap-"));
    const link = join(dir, "agy"), other = join(dir, "outro-agy");
    writeFileSync(other, "#!/bin/sh\nexit 9\n", { mode: 0o755 });
    symlinkSync(FAKE_AGY, link);
    try {
      const s = setup({ executors: { gemini: { enabled: true, command: [link] } } });
      const out = await run(s, req(), { FAKE_AGY_MODELS_SWAP: JSON.stringify([link, other]) });
      assert.equal(out.summary.state, "blocked", JSON.stringify(out.summary));
      assert.match(String(out.summary.outcome), /executável do agy mudou/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("apply checks again that no folder a link target crosses became a link in the checkout", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 3;\n" }) });
    const store = new Store(s.root);
    const t = store.loadTask(String(out.summary.runId), String(out.summary.taskId))!;
    assert.deepEqual(t.verification?.patchLinkComponents, []);
    t.verification!.patchLinkComponents = ["fora"];
    store.saveTask(t);
    const outside = mkdtempSync(join(tmpdir(), "duo-fora-"));
    symlinkSync(outside, join(s.root, "fora"));
    try {
      const r = applyTask(s.root, t.taskId, s.env);
      assert.equal(r.ok, false);
      assert.match(r.message, /destino de um link simbólico/);
      assert.equal(s.read("src/app.ts") === "export const app = 3;\n", false);
    } finally { rmSync(join(s.root, "fora")); rmSync(outside, { recursive: true, force: true }); }
    // componente que a redação da gravação alterou: sem prova, recusa
    t.verification!.patchLinkComponents = [`ghp_${"a".repeat(36)}`];
    store.saveTask(t);
    assert.match(String(store.readTask(t.runId, t.taskId)?.verification?.patchLinkComponents?.[0]), /<redacted>/);
    assert.match(applyTask(s.root, t.taskId, s.env).message, /destino de um link simbólico/);
    // valor de variável secreta trocado pela redação, e registro sem a forma de lista: também recusam, sem lançar
    for (const bad of [["pasta<redacted:env>"], null, "fora", { 0: "fora" }]) {
      const raw = JSON.parse(readFileSync(join(store.taskDir(t.runId, t.taskId), "task.json"), "utf8"));
      raw.verification.patchLinkComponents = bad;
      writeFileSync(join(store.taskDir(t.runId, t.taskId), "task.json"), JSON.stringify(raw));
      assert.match(applyTask(s.root, t.taskId, s.env).message, /destino de um link simbólico/, JSON.stringify(bad));
    }
    t.verification!.patchLinkComponents = [];
    store.saveTask(t);
    const ok = applyTask(s.root, t.taskId, s.env);
    assert.ok(ok.ok, ok.message);
  });

  it("chain state is removed after apply", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 3;\n" }) });
    const t = task(s, out.summary.taskId);
    assert.ok(t.geminiStateDir && existsSync(t.geminiStateDir));
    const r = applyTask(s.root, t.taskId, s.env);
    assert.ok(r.ok, r.message);
    assert.equal(existsSync(t.geminiStateDir), false);
    assert.equal(s.read("src/app.ts"), "export const app = 3;\n");
  });

  it("apply keeps the chain state while a Windows executor's descendants may still use the HOME", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 3;\n" }) });
    const store = new Store(s.root);
    const t = store.loadTask(String(out.summary.runId), String(out.summary.taskId))!;
    t.pids = { ...t.pids, child: t.pids.child ?? 999_999, leaderExited: true, childExited: undefined };
    store.saveTask(t);
    const r = applyTask(s.root, t.taskId, s.env);
    assert.ok(r.ok, r.message);
    assert.ok(t.geminiStateDir && existsSync(t.geminiStateDir));
  });

  it("apply keeps the chain state when an attempt of the chain cannot be read", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 3;\n" }) });
    const store = new Store(s.root);
    const t = store.loadTask(String(out.summary.runId), String(out.summary.taskId))!;
    store.updateChain(t.runId, t.selection?.chainId ?? t.taskId, (c) => { c.attempts.unshift({ ...c.attempts[0]!, taskId: "t-ilegivel", attempt: 0 }); });
    const r = applyTask(s.root, t.taskId, s.env, { ackDrift: true }); // tentativa ilegível: a conferência fica incompleta
    assert.ok(r.ok, r.message);
    assert.ok(t.geminiStateDir && existsSync(t.geminiStateDir));
    assert.equal(classifyGeminiChain(s.root, t.selection?.chainRoot ?? t.selection?.chainId ?? t.taskId), "active"); // o prune também guarda
  });

  it("prune keeps the HOME of a chain whose only attempt cannot be read", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 3;\n" }) });
    const t = task(s, out.summary.taskId);
    rmSync(join(new Store(s.root).taskDir(t.runId, t.taskId), "task.json"));
    assert.equal(classifyGeminiChain(s.root, t.selection?.chainRoot ?? t.selection?.chainId ?? t.taskId), "active");
  });

  it("apply refuses a patch path that the current policy denies (denied after the verification)", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, req({ scope: { allowedPaths: ["src"] } }), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 3;\n" }) });
    const cfgPath = join(s.root, ".duo", "config.json");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    cfg.scope = { ...(cfg.scope ?? {}), deny: [...(cfg.scope?.deny ?? []), "src/app.ts"] };
    writeFileSync(cfgPath, JSON.stringify(cfg));
    const r = applyTask(s.root, String(out.summary.taskId), s.env);
    assert.equal(r.ok, false);
    assert.match(r.message, /política atual.*src\/app\.ts/);
    assert.notEqual(s.read("src/app.ts"), "export const app = 3;\n");
  });

  it("apply checks the paths in the patch bytes, not the recorded (redactable) file list", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, req({ scope: { allowedPaths: ["src"] } }), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 3;\n" }) });
    const store = new Store(s.root);
    const t = store.loadTask(String(out.summary.runId), String(out.summary.taskId))!;
    t.verification!.filesChangedActual = [];
    store.saveTask(t);
    const cfgPath = join(s.root, ".duo", "config.json");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    cfg.scope = { ...(cfg.scope ?? {}), deny: [...(cfg.scope?.deny ?? []), "src/app.ts"] };
    writeFileSync(cfgPath, JSON.stringify(cfg));
    const r = applyTask(s.root, String(out.summary.taskId), s.env);
    assert.equal(r.ok, false);
    assert.match(r.message, /política atual.*src\/app\.ts/);
    assert.notEqual(s.read("src/app.ts"), "export const app = 3;\n");
  });

  it("apply integrates a tracked link stored as a file (core.symlinks=false, core.fileMode=true), like the snapshot", requiresSymlink, async () => {
    const s = setup();
    s.git("config", "core.symlinks", "false"); s.git("config", "core.fileMode", "true");
    s.write("alvo.txt", "a\n"); s.write("outro.txt", "b\n"); s.write("link", "alvo.txt");
    s.git("add", "alvo.txt", "outro.txt");
    s.git("update-index", "--add", "--cacheinfo", `120000,${s.git("hash-object", "-w", "link").trim()},link`);
    s.git("commit", "-qm", "link");
    const out = await run(s, req({ scope: { allowedPaths: ["link"] } }), { FAKE_AGY_WRITES: JSON.stringify({ link: "outro.txt" }) });
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    const r = applyTask(s.root, String(out.summary.taskId), s.env);
    assert.ok(r.ok, r.message);
    assert.equal(s.read("link"), "outro.txt");
  });

  it("deleting a file with a git filter is refused before its checkout bytes reach the object database", requiresSymlink, async () => {
    const s = setup();
    // driver real: o banco guarda a forma limpa (maiúsculas) e o checkout tem o texto em claro
    s.git("config", "filter.crypt.clean", "tr a-z A-Z"); s.git("config", "filter.crypt.smudge", "tr A-Z a-z");
    s.write(".gitattributes", "*.sec filter=crypt\n"); s.write("x.sec", "texto-claro\n");
    s.git("add", ".gitattributes", "x.sec"); s.git("commit", "-qm", "filtro");
    // índice com o stat do arquivo, como num checkout antigo (sem isso o git relê o conteúdo e o vê sem filtro)
    utimesSync(join(s.root, "x.sec"), new Date(2020, 0, 1), new Date(2020, 0, 1)); s.git("update-index", "--refresh");
    const clear = spawnSync("git", ["hash-object", "--no-filters", "--stdin"], { cwd: s.root, input: "texto-claro\n", encoding: "utf8" }).stdout.trim();
    const stored = () => spawnSync("git", ["cat-file", "-e", clear], { cwd: s.root }).status === 0;
    const out = await run(s, req({ scope: { allowedPaths: ["x.sec"] } }), { FAKE_AGY_WRITES: JSON.stringify({ "x.sec": null }) });
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    assert.equal(stored(), false);
    const r = applyTask(s.root, String(out.summary.taskId), s.env);
    assert.equal(r.ok, false);
    assert.match(r.message, /filtro do git \(filter=crypt\).*x\.sec/);
    assert.equal(stored(), false);
    assert.equal(s.read("x.sec"), "texto-claro\n");
  });

  it("a filter rule only in the index also refuses the patch before the backup", requiresSymlink, async () => {
    const s = setup();
    s.write("x.sec", "texto\n"); s.git("add", "x.sec"); s.git("commit", "-qm", "sem regra");
    const out = await run(s, req({ scope: { allowedPaths: ["x.sec"] } }), { FAKE_AGY_WRITES: JSON.stringify({ "x.sec": null }) });
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    // regra só no índice: o arquivo do disco não a tem (e então o git não consulta o índice) e o HEAD também não
    s.write(".gitattributes", "*.sec filter=crypt\n"); s.git("add", ".gitattributes"); s.write(".gitattributes", "# sem regra\n");
    const r = applyTask(s.root, String(out.summary.taskId), s.env);
    assert.equal(r.ok, false);
    assert.match(r.message, /filter=crypt/);
  });

  // Conflito de merge (entradas em estágio 1/2 no índice) num arquivo fora do patch não impede o apply.
  const unmerge = (s: ReturnType<typeof setup>, path: string) => {
    const id = (t: string) => spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: s.root, input: t, encoding: "utf8" }).stdout.trim();
    const r = spawnSync("git", ["update-index", "--index-info"], { cwd: s.root, input: `0 ${"0".repeat(40)}\t${path}\n100644 ${id("base\n")} 1\t${path}\n100644 ${id("nosso\n")} 2\t${path}\n`, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(spawnSync("git", ["ls-files", "-u"], { cwd: s.root, encoding: "utf8" }).stdout, new RegExp(path.replace(".", "\\.")));
  };

  it("a merge conflict in a file outside the patch does not block the apply", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 5;\n" }) });
    unmerge(s, "outro.txt");
    const r = applyTask(s.root, String(out.summary.taskId), s.env);
    assert.equal(r.ok, true, r.message);
  });

  it("an unresolved .gitattributes in the index refuses the patch", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 6;\n" }) });
    unmerge(s, ".gitattributes");
    const r = applyTask(s.root, String(out.summary.taskId), s.env);
    assert.equal(r.ok, false);
    assert.match(r.message, /\.gitattributes em conflito/);
  });

  it("a patch file changed since the base is refused before its bytes reach the object database", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 3;\n" }) });
    s.write("src/app.ts", "segredo-local-nao-versionado\n");
    const r = applyTask(s.root, String(out.summary.taskId), s.env);
    assert.equal(r.ok, false);
    assert.match(r.message, /mudaram desde a base/);
    const id = spawnSync("git", ["hash-object", "--stdin"], { cwd: s.root, input: "segredo-local-nao-versionado\n", encoding: "utf8" }).stdout.trim();
    assert.notEqual(spawnSync("git", ["cat-file", "-e", id], { cwd: s.root }).status, 0);
  });

  // Arquivo que não se substitui (aberto sem compartilhar exclusão no Windows; imutável no macOS): o git apply já removeu
  // os outros originais quando falha, e o duo devolve o estado anterior de cada caminho do patch.
  it("a git apply that fails midway restores the other files of the patch", { skip: process.platform !== "darwin" }, async () => {
    const s = setup();
    s.write("a.txt", "a0\n"); s.write("b.txt", "b0\n");
    s.git("add", "a.txt", "b.txt"); s.git("commit", "-qm", "dois");
    const out = await run(s, req({ scope: { allowedPaths: ["a.txt", "b.txt"] } }), { FAKE_AGY_WRITES: JSON.stringify({ "a.txt": "a1\n", "b.txt": "b1\n" }) });
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    spawnSync("chflags", ["uchg", join(s.root, "a.txt")]);
    try {
      const r = applyTask(s.root, String(out.summary.taskId), s.env);
      assert.equal(r.ok, false);
      assert.match(r.message, /git apply falhou/);
      assert.equal(s.read("a.txt"), "a0\n");
      assert.equal(s.read("b.txt"), "b0\n");
    } finally { spawnSync("chflags", ["nouchg", join(s.root, "a.txt")]); }
  });

  it("a deletion git apply only warns about is not recorded as applied", { skip: process.platform !== "darwin" }, async () => {
    const s = setup();
    s.write("a.txt", "a0\n"); s.write("b.txt", "b0\n");
    s.git("add", "a.txt", "b.txt"); s.git("commit", "-qm", "dois");
    const out = await run(s, req({ scope: { allowedPaths: ["a.txt", "b.txt"] } }), { FAKE_AGY_WRITES: JSON.stringify({ "a.txt": null, "b.txt": "b1\n" }) });
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    spawnSync("chflags", ["uchg", join(s.root, "a.txt")]);
    try {
      const r = applyTask(s.root, String(out.summary.taskId), s.env);
      assert.equal(r.ok, false, r.message);
      assert.match(r.message, /sem aplicar o patch inteiro/);
      assert.match(r.message, /b\.txt \(anterior: git --no-replace-objects cat-file -p [0-9a-f]+\)/);
      assert.notEqual(task(s, out.summary.taskId).applied, true);
    } finally { spawnSync("chflags", ["nouchg", join(s.root, "a.txt")]); }
  });

  it("an edit git would recreate more open than the file is now is refused before anything is written", { skip: process.platform === "win32" }, async () => {
    const s = setup();
    s.write("priv.txt", "p0\n"); s.write("del.txt", "d0\n");
    s.git("add", "priv.txt", "del.txt"); s.git("commit", "-qm", "privados");
    chmodSync(join(s.root, "priv.txt"), 0o600); chmodSync(join(s.root, "del.txt"), 0o600);
    const edit = await run(s, req({ scope: { allowedPaths: ["priv.txt"] } }), { FAKE_AGY_WRITES: JSON.stringify({ "priv.txt": "p1\n" }) });
    assert.equal(edit.summary.state, "succeeded", JSON.stringify(edit.summary));
    const prev = process.umask(0o022);
    try {
      const r = applyTask(s.root, String(edit.summary.taskId), s.env);
      assert.equal(r.ok, false, r.message);
      assert.match(r.message, /recriaria priv\.txt com acesso além do de agora \(umask 022\); nada foi aplicado/);
      assert.equal(s.read("priv.txt"), "p0\n");
      assert.equal(statSync(join(s.root, "priv.txt")).mode & 0o777, 0o600);
      // exclusão também recusa (sem ler nomes da saída do git); o arquivo fica
      const del = await run(s, req({ scope: { allowedPaths: ["del.txt"] } }), { FAKE_AGY_WRITES: JSON.stringify({ "del.txt": null }) });
      assert.equal(del.summary.state, "succeeded", JSON.stringify(del.summary));
      const d = applyTask(s.root, String(del.summary.taskId), s.env);
      assert.equal(d.ok, false, d.message);
      assert.equal(s.read("del.txt"), "d0\n");
      // sem a worktree descartável o resumo do patch verificado ainda decide: a edição continua recusada
      rmSync(String(task(s, edit.summary.taskId).worktree), { recursive: true, force: true });
      spawnSync("git", ["worktree", "prune"], { cwd: s.root });
      const again = applyTask(s.root, String(edit.summary.taskId), s.env);
      assert.equal(again.ok, false, again.message);
      assert.match(again.message, /recriaria priv\.txt/);
      assert.equal(statSync(join(s.root, "priv.txt")).mode & 0o777, 0o600);
    } finally { process.umask(prev); }
  });

  it("a patch that may empty a folder narrower than a new one would be is refused (git would recreate it wider)", { skip: process.platform === "win32" }, async () => {
    const s = setup();
    s.write("cofre/a.txt", "a0\n"); s.git("add", "cofre/a.txt"); s.git("commit", "-qm", "cofre");
    chmodSync(join(s.root, "cofre"), 0o700);
    // renomear o único arquivo: com --no-renames vira exclusão (o git remove a pasta vazia) e criação (recria 0755)
    const out = await run(s, req({ scope: { allowedPaths: ["cofre/a.txt", "cofre/b.txt"] } }), { FAKE_AGY_WRITES: JSON.stringify({ "cofre/a.txt": null, "cofre/b.txt": "a0\n" }) });
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    assert.equal(statSync(join(s.root, ".duo", "worktrees")).mode & 0o777, 0o700, "pasta das worktrees só do dono");
    const prev = process.umask(0o022);
    try {
      const r = applyTask(s.root, String(out.summary.taskId), s.env);
      assert.equal(r.ok, false, r.message);
      assert.match(r.message, /pode remover e recriar a pasta cofre diferente de agora/);
      assert.equal(s.read("cofre/a.txt"), "a0\n");
      assert.equal(statSync(join(s.root, "cofre")).mode & 0o777, 0o700);
      // perder acesso também muda a pasta: 0775 voltaria 0755
      chmodSync(join(s.root, "cofre"), 0o775);
      const lost = applyTask(s.root, String(out.summary.taskId), s.env);
      assert.equal(lost.ok, false, lost.message);
      assert.match(lost.message, /pode remover e recriar a pasta cofre diferente de agora/);
      assert.equal(statSync(join(s.root, "cofre")).mode & 0o777, 0o775);
    } finally { process.umask(prev); }
  });

  it("a state folder that is a link is refused before any chmod reaches outside the project", { skip: process.platform === "win32" }, async () => {
    const s = setup();
    const outside = mkdtempSync(join(s.tmp, "fora-"));
    chmodSync(outside, 0o755);
    mkdirSync(join(s.root, ".duo"), { recursive: true });
    symlinkSync(outside, join(s.root, ".duo", "worktrees"));
    const out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }) });
    assert.notEqual(out.summary.state, "succeeded", JSON.stringify(out.summary));
    assert.match(JSON.stringify(out.summary), /é um link; remova o link antes de delegar/);
    assert.equal(statSync(outside).mode & 0o777, 0o755);
  });

  it("an inherited git index (even empty) is refused before the base is read or a worktree is created", async () => {
    const s = setup();
    const prev = process.env.GIT_INDEX_FILE;
    process.env.GIT_INDEX_FILE = ""; // o git distingue vazio de ausente
    let out;
    try { out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }) }); }
    finally { if (prev === undefined) delete process.env.GIT_INDEX_FILE; else process.env.GIT_INDEX_FILE = prev; }
    assert.equal(out.summary.state, "rejected", JSON.stringify(out.summary)); // antes da tarefa e das sondas
    assert.equal(out.summary.taskId, undefined);
    assert.match(JSON.stringify(out.summary), /variável do git herdada por ambiente \(GIT_INDEX_FILE\)/);
    assert.equal(existsSync(join(s.root, ".duo", "worktrees")), false);
  });

  it("an inherited git index set only on resume blocks before agy starts", async () => {
    const s = setup();
    const win = { verified: [{ version: "1.5.3", platform: "win32" as const }], platform: "win32" as const, gate: WIN_GATE };
    const out = await run(s, req(), { FAKE_AGY_MODELS_TOUCH: join(s.root, ".duo", "codeium.yml") }, win);
    assert.equal(out.summary.state, "blocked", JSON.stringify(out.summary));
    assert.ok(new Store(s.root).loadTask(String(out.summary.runId), String(out.summary.taskId))?.base, "bloqueio depois do snapshot");
    rmSync(join(s.root, ".duo", "codeium.yml"));
    const prev = process.env.GIT_INDEX_FILE;
    process.env.GIT_INDEX_FILE = "";
    let again;
    try { again = await resume(s, String(out.summary.taskId), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }) }, win); }
    finally { if (prev === undefined) delete process.env.GIT_INDEX_FILE; else process.env.GIT_INDEX_FILE = prev; }
    assert.equal(again.summary.state, "rejected", JSON.stringify(again.summary)); // antes da reserva e das sondas
    assert.match(JSON.stringify(again.summary), /\(GIT_INDEX_FILE\)/);
    assert.equal(agyRuns(s).length, 0);
  });

  it("a finished taskKey is still returned while an inherited git index refuses new work", requiresSymlink, async () => {
    const s = setup();
    const first = await run(s, req({ taskKey: "k-env" }), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }) });
    assert.equal(first.summary.state, "succeeded", JSON.stringify(first.summary));
    const prev = process.env.GIT_INDEX_FILE;
    process.env.GIT_INDEX_FILE = "";
    let again;
    try { again = await run(s, req({ taskKey: "k-env", runId: first.summary.runId })); }
    finally { if (prev === undefined) delete process.env.GIT_INDEX_FILE; else process.env.GIT_INDEX_FILE = prev; }
    assert.equal(again.summary.reused, true, JSON.stringify(again.summary));
    assert.equal(again.summary.taskId, first.summary.taskId);
  });

  it("an untracked nested repository refuses the snapshot with its own reason, before agy starts", async () => {
    const s = setup();
    mkdirSync(join(s.root, "sub"));
    assert.equal(spawnSync("git", ["init", "-q"], { cwd: join(s.root, "sub") }).status, 0);
    s.write("sub/x.txt", "x\n");
    const out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }) });
    assert.notEqual(out.summary.state, "succeeded", JSON.stringify(out.summary));
    assert.match(JSON.stringify(out.summary), /repositório aninhado não rastreado no checkout: sub\//);
    assert.equal(agyRuns(s).length, 0);
  });

  it("an edit that would move group access to another group is refused before anything is written", { skip: process.platform !== "darwin" }, async (t) => {
    const s = setup();
    s.write("g.txt", "g0\n"); s.git("add", "g.txt"); s.git("commit", "-qm", "grupo");
    const dirGid = statSync(s.root).gid;
    const other = process.getgroups!().find((g) => g !== dirGid);
    if (other === undefined) { t.skip("sem outro grupo"); return; }
    chownSync(join(s.root, "g.txt"), process.getuid!(), other);
    chmodSync(join(s.root, "g.txt"), 0o640);
    const out = await run(s, req({ scope: { allowedPaths: ["g.txt"] } }), { FAKE_AGY_WRITES: JSON.stringify({ "g.txt": "g1\n" }) });
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    const prev = process.umask(0o027);
    try {
      const r = applyTask(s.root, String(out.summary.taskId), s.env);
      assert.equal(r.ok, false, r.message);
      assert.match(r.message, /recriaria g\.txt com outro grupo/);
      assert.equal(s.read("g.txt"), "g0\n");
      assert.equal(statSync(join(s.root, "g.txt")).gid, other);
    } finally { process.umask(prev); }
    // pasta de outro grupo que a de cima: recriada, ganharia o grupo de cima (arquivo e pasta do mesmo grupo)
    s.write("d/f.txt", "f0\n"); s.git("add", "d/f.txt"); s.git("commit", "-qm", "pasta");
    chownSync(join(s.root, "d"), process.getuid!(), other); chmodSync(join(s.root, "d"), 0o750);
    chownSync(join(s.root, "d/f.txt"), process.getuid!(), other); chmodSync(join(s.root, "d/f.txt"), 0o640);
    const mv = await run(s, req({ scope: { allowedPaths: ["d/f.txt", "d/g.txt"] } }), { FAKE_AGY_WRITES: JSON.stringify({ "d/f.txt": null, "d/g.txt": "f0\n" }) });
    assert.equal(mv.summary.state, "succeeded", JSON.stringify(mv.summary));
    const prev2 = process.umask(0o027);
    try {
      const r = applyTask(s.root, String(mv.summary.taskId), s.env);
      assert.equal(r.ok, false, r.message);
      assert.match(r.message, /pode remover e recriar a pasta d /);
      assert.equal(statSync(join(s.root, "d")).gid, other);
    } finally { process.umask(prev2); }
  });

  it("with apply.whitespace=error a patch that removes trailing spaces is applied", requiresSymlink, async () => {
    const s = setup();
    s.write("src/app.ts", "export const app = 1;   \n"); s.git("add", "src/app.ts"); s.git("commit", "-qm", "espaços");
    const out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 1;\n" }) });
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    s.git("config", "apply.whitespace", "error");
    const r = applyTask(s.root, String(out.summary.taskId), s.env);
    assert.equal(r.ok, true, r.message);
    assert.equal(s.read("src/app.ts"), "export const app = 1;\n");
  });

  it("a replace ref on the target blob does not change the bytes a binary patch writes", requiresSymlink, async () => {
    const s = setup();
    const bin = "bin\u0000ario\n";
    const out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": bin }) });
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    const target = spawnSync("git", ["hash-object", "--stdin"], { cwd: s.root, input: bin, encoding: "utf8" }).stdout.trim();
    assert.equal(spawnSync("git", ["cat-file", "-e", target], { cwd: s.root }).status, 0, "o blob de destino já está no banco");
    const other = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: s.root, input: "troca\u0000da\n", encoding: "utf8" }).stdout.trim();
    assert.equal(spawnSync("git", ["replace", target, other], { cwd: s.root }).status, 0);
    const r = applyTask(s.root, String(out.summary.taskId), s.env);
    assert.equal(r.ok, true, r.message);
    assert.equal(s.read("src/app.ts"), bin);
  });

  // MSIX no Windows (AppData\Local virtualizado) e /var no macOS: a mesma pasta por outro caminho.
  it("chain state is removed after apply even when the project is reached by a non-canonical path", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 4;\n" }) });
    const t = task(s, out.summary.taskId);
    assert.ok(t.geminiStateDir && existsSync(t.geminiStateDir));
    const alias = join(s.tmp, "alias-proj");
    symlinkSync(s.root, alias);
    const r = applyTask(alias, t.taskId, s.env);
    assert.ok(r.ok, r.message);
    assert.equal(existsSync(t.geminiStateDir), false);
  });

  it("with the real sandbox on, the run still succeeds", { skip: process.platform !== "darwin" }, async () => {
    const s = setup();
    const out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 4;\n" }), FAKE_LOG: "" }, { verified: VERIFIED });
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
  });
});

describe("limpeza do HOME do gemini por qualquer executor", () => {
  it("apply of a codex task that closes the chain removes the chain's gemini state", async () => {
    const { chainStateDir } = await import("../src/state/gemini-state.js");
    const s = setup();
    const out = await run(s, baseRequest("claude", { executor: "codex", isolation: "worktree" }), { FAKE_WRITE: JSON.stringify({ "src/app.ts": "export const app = 1;\nexport const nova = 2;\n" }) });
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    const t = task(s, out.summary.taskId);
    const chainId = t.selection?.chainId ?? t.taskId;
    const dir = chainStateDir(s.root, chainId, s.env);
    assert.ok(existsSync(dir));
    const r = applyTask(s.root, t.taskId, s.env);
    assert.ok(r.ok, r.message);
    assert.equal(existsSync(dir), false);
  });
});

describe("verificação e cancelamento em volta do executor", () => {
  it("a filter rule from an ignored .gitattributes in the checkout refuses the patch before staging, and the exited PID is marked", async () => {
    const s = setup();
    s.write(".gitignore", ".duo/\nsrc/.gitattributes\n");
    s.git("add", ".gitignore"); s.git("commit", "-qm", "ignora atributos locais");
    s.write("src/.gitattributes", "*.sec filter=crypt\n");
    const out = await run(s, baseRequest("claude", { executor: "codex", isolation: "worktree" }), { FAKE_WRITE: JSON.stringify({ "src/x.sec": "texto-sentinela-checkout\n" }) });
    assert.equal(out.summary.state, "blocked", JSON.stringify(out.summary));
    const t = task(s, out.summary.taskId);
    assert.match(JSON.stringify(t.history.at(-1)), /filter=crypt.*x\.sec/);
    if (t.pids.child) assert.equal(t.pids.childExited, true);
    const blob = spawnSync("git", ["hash-object", "--stdin", "--no-filters"], { input: "texto-sentinela-checkout\n", encoding: "utf8" }).stdout.trim();
    assert.notEqual(spawnSync("git", ["cat-file", "-e", blob], { cwd: s.root }).status, 0);
  });

  it("a cancel that lands between the invocation count and the running save stops the spawn", async (tc) => {
    const s = setup();
    const original = Store.prototype.saveTask;
    let hit = false;
    tc.mock.method(Store.prototype, "saveTask", function (this: Store, t: Parameters<Store["saveTask"]>[0]) {
      const r = original.call(this, t);
      if (!hit && t.state === "running") { hit = true; this.updateRun(t.runId, (fresh) => { fresh.cancelled = true; }); }
      return r;
    });
    const out = await run(s, baseRequest("claude", { executor: "codex", isolation: "worktree" }), { FAKE_WRITE: JSON.stringify({ "src/app.ts": "export const app = 9;\n" }) });
    tc.mock.restoreAll();
    assert.equal(hit, true);
    assert.equal(out.summary.state, "cancelled", JSON.stringify(out.summary));
    const t = task(s, out.summary.taskId);
    assert.equal(t.pids.child, null);
    // o executor nunca subiu: a escrita dele não existe na worktree
    if (t.worktree) assert.notEqual(readFileSync(join(t.worktree, "src", "app.ts"), "utf8"), "export const app = 9;\n");
    assert.equal(existsSync(join(t.artifactsDir, "events.jsonl")) && readFileSync(join(t.artifactsDir, "events.jsonl"), "utf8").length > 0, false);
  });
});

describe("classe da cadeia para o prune", () => {
  it("an earlier applied attempt does not make a resumed chain terminal", requiresSymlink, async () => {
    const { classifyGeminiChain } = await import("../src/orchestration/control.js");
    const s = setup();
    const out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 3;\n" }) });
    const store = new Store(s.root);
    const t = task(s, out.summary.taskId);
    t.applied = true; store.saveTask(t);
    const chainId = t.selection?.chainId ?? t.taskId;
    assert.equal(classifyGeminiChain(s.root, chainId), "terminal");
    store.updateChain(t.runId, chainId, (c) => { c.latestTaskId = "task-later"; c.status = "blocked"; });
    assert.equal(classifyGeminiChain(s.root, chainId), "resumable");
    // O run perdeu o registro: a Chain e as tasks continuam na pasta dele; nunca órfã.
    rmSync(join(store.runDir(t.runId), "run.json"), { force: true });
    rmSync(join(store.runDir(t.runId), "run.d"), { recursive: true, force: true });
    assert.equal(store.loadRun(t.runId), null);
    assert.equal(classifyGeminiChain(s.root, chainId), "active");
  });

  it("a chain whose .duo or run folder cannot be traversed is never classified orphan", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
    const s = setup();
    const out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 4;\n" }) });
    const t = task(s, out.summary.taskId);
    const chainId = t.selection?.chainId ?? t.taskId;
    const store = new Store(s.root);
    for (const dir of [join(s.root, ".duo"), store.runDir(t.runId)]) {
      chmodSync(dir, 0o000);
      try { assert.equal(classifyGeminiChain(s.root, chainId), "active", dir); }
      finally { chmodSync(dir, 0o755); }
    }
  });
});

describe("posse do estado do gemini", () => {
  it("an early exit (login refused) releases the in-use claim", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, req(), { FAKE_AGY_AUTH: "apikey" });
    assert.equal(out.summary.state, "blocked");
    const dir = task(s, out.summary.taskId).geminiStateDir as string;
    const { readdirSync } = await import("node:fs");
    assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith("inuse-")), []);
  });
});

describe("limpeza amarrada à cadeia da task", () => {
  it("apply does not delete another chain's state when selection.chainId points elsewhere", requiresSymlink, async () => {
    const s = setup();
    const a = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 5;\n" }) });
    const b = await run(s, req({ runId: a.summary.runId, scope: { allowedPaths: ["src/util.ts"] } }), { FAKE_AGY_WRITES: JSON.stringify({ "src/util.ts": "export const util = 5;\n" }) });
    const store = new Store(s.root);
    const ta = store.findTask(String(a.summary.taskId))!;
    const tb = store.findTask(String(b.summary.taskId))!;
    assert.ok(tb.geminiStateDir && existsSync(tb.geminiStateDir));
    // adultera a task A para apontar para a cadeia da task B
    (ta as { selection: unknown }).selection = { ...(ta.selection ?? {}), chainId: tb.selection?.chainId ?? tb.taskId };
    store.saveTask(ta);
    const r = applyTask(s.root, ta.taskId, s.env);
    assert.ok(r.ok, r.message);
    assert.ok(existsSync(tb.geminiStateDir), "estado da outra cadeia preservado");
  });
});

describe("conferência pós-tarefa no Windows (só avisa)", () => {
  const WIN = { verified: [{ version: "1.5.3", platform: "win32" as const }], platform: "win32" as const, gate: WIN_GATE };
  const marker = (s: Sandbox, id: unknown) => join(task(s, id).artifactsDir, DRIFT_MARKER);

  it("a write into the main checkout during the attempt is reported; the task still succeeds; apply needs --ack-drift", async () => {
    const s = setup();
    const out = await run(s, req(), { USERPROFILE: s.home, FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }), FAKE_AGY_ABS_WRITES: JSON.stringify({ [join(s.root, "notes.txt")]: "fora da worktree\n" }) }, WIN);
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    const t = task(s, out.summary.taskId);
    assert.equal(t.drift?.status, "complete");
    assert.ok(t.drift?.changed.some((p) => p.endsWith("notes.txt")), JSON.stringify(t.drift));
    assert.ok(t.limitations.includes("checkout drift during the Gemini attempt (1 paths)"), JSON.stringify(t.limitations));
    assert.equal(existsSync(marker(s, t.taskId)), false);
    const offline = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    const rep = await doctor(s.root, { ...s.env, USERPROFILE: s.home }, s.authPaths, offline, { platform: "win32", verified: WIN.verified });
    assert.match(formatDoctor(rep), new RegExp(`conferência pós-tarefa do gemini: ${t.taskId} — 1 caminho\\(s\\) mudaram fora da worktree; apply pede --ack-drift`), formatDoctor(rep));
    const refused = applyTask(s.root, t.taskId, s.env);
    assert.equal(refused.ok, false);
    assert.match(refused.message, /--ack-drift/);
    assert.match(refused.message, /\b1\b/);
    assert.match(refused.message, /notes\.txt/);
    assert.ok(refused.message.includes(join(t.artifactsDir, "task.json")), refused.message);
    const ok = applyTask(s.root, t.taskId, s.env, { ackDrift: true });
    assert.ok(ok.ok, ok.message);
    assert.ok(task(s, t.taskId).appliedAt);
  });

  it("a sibling apply during the attempt is named in appliedNotes", async () => {
    const s = setup();
    // O apply da irmã precisa de uma tarefa concluída; usa o perfil nativo no Windows sem depender do Keychain.
    const sib = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 9;\n" }) }, WINDOWS_HOST ? WIN : undefined);
    assert.equal(sib.summary.state, "succeeded", JSON.stringify(sib.summary));
    const execOut = join(s.home, "exec.out");
    const out = await run(s, req(), { FAKE_AGY_EXEC: JSON.stringify([cliEntry(), "apply", "--task-id", String(sib.summary.taskId)]), FAKE_AGY_EXEC_CWD: s.root, FAKE_AGY_EXEC_OUT: execOut, FAKE_AGY_EXEC_ENV: JSON.stringify({ LOCALAPPDATA: s.env.LOCALAPPDATA }) }, WIN);
    assert.ok(task(s, sib.summary.taskId).applied, readFileSync(execOut, "utf8"));
    const d = task(s, out.summary.taskId).drift;
    assert.ok(d?.appliedNotes.some((n) => n.taskId === String(sib.summary.taskId) && n.path.endsWith(join("src", "app.ts"))), JSON.stringify(d));
  });

  it("darwin writes no marker and no task.drift", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }), FAKE_AGY_ABS_WRITES: JSON.stringify({ [join(s.root, "notes.txt")]: "x\n" }) });
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    assert.equal(task(s, out.summary.taskId).drift, undefined);
    assert.equal(existsSync(marker(s, out.summary.taskId)), false);
  });

  it("recovery: executor alive keeps the marker as pending; once it is dead the comparison is recorded once", async () => {
    const s = setup();
    const out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }) }, WIN);
    const store = new Store(s.root);
    const t = task(s, out.summary.taskId);
    delete t.drift;
    startDrift(t, s.root, s.env, "attempt-x");
    writeFileSync(join(s.root, "late.txt"), "x\n");
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    t.state = "running";
    t.pids = { bridge: deadPid(), child: child.pid! };
    store.saveTask(t);
    refreshInterrupted(store, t.taskId, s.env);
    let fresh = task(s, t.taskId);
    assert.equal(fresh.drift?.status, "pending");
    assert.equal(fresh.drift?.incomplete, true);
    assert.ok(existsSync(marker(s, t.taskId)));
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));
    refreshInterrupted(store, t.taskId, s.env);
    fresh = task(s, t.taskId);
    assert.equal(fresh.drift?.status, "complete");
    assert.ok(fresh.drift?.changed.some((p) => p.endsWith("late.txt")), JSON.stringify(fresh.drift));
    assert.ok(!fresh.limitations.includes("post-run check incomplete"), JSON.stringify(fresh.limitations));
    assert.equal(existsSync(marker(s, t.taskId)), false);
    const saved = JSON.stringify(fresh.drift);
    writeFileSync(join(s.root, "later.txt"), "x\n");
    refreshInterrupted(store, t.taskId, s.env);
    assert.equal(JSON.stringify(task(s, t.taskId).drift), saved);
  });

  it("a crash between saving task.drift and removing the marker keeps the saved result", async () => {
    const s = setup();
    const out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }) }, WIN);
    const store = new Store(s.root);
    const t = task(s, out.summary.taskId);
    startDrift(t, s.root, s.env, "attempt-y");
    writeFileSync(join(s.root, "late.txt"), "x\n");
    t.drift = { attemptId: "attempt-y", status: "complete", changed: ["salvo"], appliedNotes: [], hiddenUnchecked: [], unverified: [], incomplete: false };
    t.pids = { bridge: deadPid(), child: null };
    store.saveTask(t);
    refreshInterrupted(store, t.taskId, s.env);
    assert.deepEqual(task(s, t.taskId).drift?.changed, ["salvo"]);
    assert.equal(existsSync(marker(s, t.taskId)), false);
  });

  it("cancel with a dead executor finishes the comparison from the marker", async () => {
    const s = setup();
    const out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }) }, WIN);
    const store = new Store(s.root);
    const t = task(s, out.summary.taskId);
    delete t.drift;
    startDrift(t, s.root, s.env, "attempt-z");
    writeFileSync(join(s.root, "late.txt"), "x\n");
    t.pids = { bridge: deadPid(), child: deadPid() };
    store.saveTask(t);
    await cancelRun(s.root, t.runId, 0, s.env);
    assert.equal(task(s, t.taskId).drift?.status, "complete");
    assert.equal(existsSync(marker(s, t.taskId)), false);
  });

  it("finishDrift with the executor still alive never records a complete result", async () => {
    const s = setup();
    const out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }) }, WIN);
    const store = new Store(s.root);
    const t = task(s, out.summary.taskId);
    delete t.drift;
    startDrift(t, s.root, s.env, "attempt-w");
    finishDrift(store, t, s.env, { executorAlive: true });
    assert.deepEqual(task(s, t.taskId).drift, { attemptId: "attempt-w", status: "pending", changed: [], appliedNotes: [], hiddenUnchecked: [], unverified: [], incomplete: true });
    assert.ok(task(s, t.taskId).limitations.includes("post-run check incomplete"));
    assert.ok(existsSync(marker(s, t.taskId)));
  });
});

describe("conferência pós-tarefa: falha fechado (revisão)", () => {
  const WIN = { verified: [{ version: "1.5.3", platform: "win32" as const }], platform: "win32" as const, gate: WIN_GATE };
  const marker = (s: Sandbox, id: unknown) => join(task(s, id).artifactsDir, DRIFT_MARKER);
  async function clean(s: Sandbox) {
    const out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }) }, WIN);
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    return task(s, out.summary.taskId);
  }

  it("a recovery that closes the check with the executor confirmed dead clears its PID (a later cancel never kills a reused number)", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    startDrift(t, s.root, s.env, "attempt-pid");
    t.state = "running";
    t.pids = { bridge: deadPid(), child: deadPid() };
    store.saveTask(t);
    refreshInterrupted(store, t.taskId, s.env);
    const fresh = task(s, t.taskId);
    assert.equal(fresh.drift?.status, "complete", JSON.stringify(fresh.drift));
    assert.equal(fresh.pids.child, null);
  });

  it("the PID the caller confirmed dead is cleared even if the number is reused before the commit", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    startDrift(t, s.root, s.env, "attempt-reuse");
    t.state = "running";
    t.pids = { bridge: deadPid(), child: process.pid }; // número já reaproveitado por um processo vivo
    store.saveTask(t);
    finishDrift(store, t, s.env, { executorAlive: false, recovery: true });
    const fresh = task(s, t.taskId);
    assert.equal(fresh.drift?.status, "complete", JSON.stringify(fresh.drift));
    assert.equal(fresh.pids.child, null);
  });

  it("recovery of a marker written before the junction record leaves the check incomplete, not clean", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    const m = startDrift(t, s.root, s.env, "attempt-old");
    assert.ok(m.before.configLinks && !m.before.errors.length, JSON.stringify(m.before.errors));
    delete m.before.configLinks; // marcador de uma versão anterior do duo
    writeFileSync(marker(s, t.taskId), JSON.stringify(m));
    t.state = "running";
    t.pids = { bridge: deadPid(), child: deadPid() };
    store.saveTask(t);
    finishDrift(store, t, s.env, { executorAlive: false, recovery: true });
    const fresh = task(s, t.taskId);
    assert.equal(fresh.drift?.status, "complete", JSON.stringify(fresh.drift));
    assert.equal(fresh.drift?.incomplete, true);
    assert.deepEqual(fresh.drift?.changed, []);
  });

  it("recovery with no recorded child PID keeps the check pending (executor may still be writing)", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    startDrift(t, s.root, s.env, "attempt-np");
    t.state = "running";
    t.pids = { bridge: deadPid(), child: null };
    store.saveTask(t);
    refreshInterrupted(store, t.taskId, s.env);
    assert.equal(task(s, t.taskId).drift?.status, "pending");
    assert.ok(existsSync(marker(s, t.taskId)));
  });

  it("a resumed attempt keeps the earlier attempt's unresolved drift; apply still needs --ack-drift", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    t.drift = { attemptId: "attempt-1", status: "complete", changed: [join(s.root, "fora.txt")], appliedNotes: [], hiddenUnchecked: [], unverified: [], incomplete: false };
    const m = startDrift(t, s.root, s.env, "attempt-2");
    finishDrift(store, t, s.env, { executorAlive: false, marker: m });
    const fresh = task(s, t.taskId);
    assert.equal(fresh.drift?.attemptId, "attempt-2");
    assert.deepEqual(fresh.drift?.changed, []);
    assert.equal(fresh.driftHistory?.[0]?.attemptId, "attempt-1");
    assert.ok(fresh.limitations.includes("checkout drift during the Gemini attempt (1 paths)"), JSON.stringify(fresh.limitations));
    const r = applyTask(s.root, t.taskId, s.env);
    assert.equal(r.ok, false);
    assert.match(r.message, /fora\.txt/);
    assert.ok(r.message.includes(`${t.taskId}: driftHistory[0]`), r.message);
  });

  it("an incomplete check records why in task.json (the first reasons and a count of the rest); a clean one records none", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    let m = startDrift(t, s.root, s.env, "attempt-why");
    finishDrift(store, t, s.env, { executorAlive: false, marker: m });
    assert.equal(task(s, t.taskId).drift?.errors, undefined, JSON.stringify(task(s, t.taskId).drift));
    m = startDrift(t, s.root, s.env, "attempt-why-2");
    assert.ok(m);
    m.before.errors.push(...Array.from({ length: 25 }, (_, i) => `C:\\x${i}: EACCES`));
    finishDrift(store, t, s.env, { executorAlive: false, marker: m });
    const d = task(s, t.taskId).drift;
    assert.equal(d?.incomplete, true);
    assert.equal(d?.errors?.length, 21);
    assert.equal(d?.errors?.[0], "C:\\x0: EACCES");
    assert.equal(d?.errors?.[20], "(+5)");
  });

  it("a codeium.yaml created above the worktree during the attempt is reported, even outside the broad config scan", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    const m = startDrift(t, s.root, s.env, "attempt-above");
    const above = join(dirname(t.worktree!), "codeium.yaml");
    writeFileSync(above, "x\n");
    finishDrift(store, t, s.env, { executorAlive: false, marker: m });
    assert.ok(task(s, t.taskId).drift?.changed.includes(above), JSON.stringify(task(s, t.taskId).drift));
  });

  it("an outstanding marker or a pending drift blocks apply without --ack-drift", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    startDrift(t, s.root, s.env, "attempt-p");
    store.saveTask(t);
    const r = applyTask(s.root, t.taskId, s.env);
    assert.equal(r.ok, false);
    assert.match(r.message, /incompleta/);
  });

  it("a baseline marker that disappeared while the drift was pending is incomplete, not clean", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    startDrift(t, s.root, s.env, "attempt-gone");
    store.saveTask(t);
    rmSync(marker(s, t.taskId));
    finishDrift(store, t, s.env, { executorAlive: false, recovery: true });
    assert.deepEqual({ status: task(s, t.taskId).drift?.status, incomplete: task(s, t.taskId).drift?.incomplete }, { status: "complete", incomplete: true });
    assert.match(String(task(s, t.taskId).drift?.errors?.[0]), /sumido/);
  });

  it("the bridge compares against its in-memory baseline, not a rewritten marker file", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    const m = startDrift(t, s.root, s.env, "attempt-mem");
    writeFileSync(join(s.root, "escondido.txt"), "x\n");
    // o executor reescreve o marcador com um "antes" que já inclui a mudança
    const forged = startDrift(structuredClone(t), s.root, s.env, "attempt-mem");
    assert.ok(forged);
    finishDrift(store, t, s.env, { executorAlive: false, marker: m });
    assert.ok(task(s, t.taskId).drift?.changed.some((p) => p.endsWith("escondido.txt")), JSON.stringify(task(s, t.taskId).drift));
  });

  // Junção no Windows (link no macOS) em .duo/worktrees: se ela some e o destino continua legível, o caminho sumido
  // tem de aparecer; o retrato não pode seguir o destino como se fosse a irmã.
  it("a sibling link that disappears during the attempt is reported even if its target survives", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    const target = join(s.tmp, "alvo-irma");
    const r = spawnSync("git", ["worktree", "add", "-q", "--detach", target], { cwd: s.root, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const link = join(s.root, ".duo", "worktrees", "irma-link");
    symlinkSync(target, link, JUNCTION);
    // metadado da worktree que já existia e não muda: não pode aparecer só porque o link sumiu
    writeFileSync(join(s.root, ".git", "worktrees", "alvo-irma", "config.worktree"), "[core]\n");
    const m = startDrift(t, s.root, s.env, "attempt-link");
    rmSync(link);
    finishDrift(store, t, s.env, { executorAlive: false, marker: m });
    assert.deepEqual(task(s, t.taskId).drift?.changed, [link], JSON.stringify(task(s, t.taskId).drift));
  });

  it("a sibling link redirected to another clean worktree at the same commit is reported", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    const [a, b] = [join(s.tmp, "alvo-a"), join(s.tmp, "alvo-b")];
    for (const d of [a, b]) assert.equal(spawnSync("git", ["worktree", "add", "-q", "--detach", d], { cwd: s.root, encoding: "utf8" }).status, 0);
    const link = join(s.root, ".duo", "worktrees", "irma-redir");
    symlinkSync(a, link, JUNCTION);
    const m = startDrift(t, s.root, s.env, "attempt-redir");
    rmSync(link);
    symlinkSync(b, link, JUNCTION);
    finishDrift(store, t, s.env, { executorAlive: false, marker: m });
    assert.ok(task(s, t.taskId).drift?.changed.some((p) => p.startsWith(link)), JSON.stringify(task(s, t.taskId).drift));
    assert.equal(task(s, t.taskId).drift?.incomplete, true, "o destino antigo, ainda de pé, não foi conferido de novo");
  });

  it("a resumed chain whose private tmp became a link blocks with the reason instead of throwing", { skip: process.platform === "win32" }, async () => {
    const s = setup();
    const first = await run(s, req(), { FAKE_AGY_AUTH: "apikey" }); // bloqueada no login: retomável, HOME privado criado
    assert.equal(first.summary.state, "blocked", JSON.stringify(first.summary));
    const t = task(s, first.summary.taskId);
    const chainDir = t.geminiStateDir!;
    rmSync(join(chainDir, "home", "tmp"), { recursive: true, force: true });
    symlinkSync(s.tmp, join(chainDir, "home", "tmp"));
    const out = await resume(s, String(t.taskId), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 5;\n" }) });
    assert.equal(out.summary.state, "blocked", JSON.stringify(out.summary));
    assert.match(String(out.summary.outcome), /estado privado do gemini/);
    assert.deepEqual(readdirSync(s.tmp).filter((n) => n.startsWith("attempt-")), []);
  });

  it("a removed sibling link whose target was edited never yields a complete clean result", { skip: process.platform === "win32" }, async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    const target = join(s.tmp, "alvo-editado");
    assert.equal(spawnSync("git", ["worktree", "add", "-q", "--detach", target], { cwd: s.root, encoding: "utf8" }).status, 0);
    const link = join(s.root, ".duo", "worktrees", "irma-editada");
    symlinkSync(target, link, JUNCTION);
    const m = startDrift(t, s.root, s.env, "attempt-edit");
    writeFileSync(join(target, "src", "app.ts"), "export const app = 77;\n");
    rmSync(link);
    finishDrift(store, t, s.env, { executorAlive: false, marker: m });
    const d = task(s, t.taskId).drift;
    assert.ok(d?.changed.includes(link), JSON.stringify(d));
    assert.equal(d?.incomplete, true, JSON.stringify(d));
  });

  it("a sibling link renamed during the attempt never yields a complete comparison of its contents", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    const target = join(s.tmp, "alvo-renomeado");
    assert.equal(spawnSync("git", ["worktree", "add", "-q", "--detach", target], { cwd: s.root, encoding: "utf8" }).status, 0);
    const link = join(s.root, ".duo", "worktrees", "irma-velha");
    symlinkSync(target, link, JUNCTION);
    const m = startDrift(t, s.root, s.env, "attempt-rename");
    writeFileSync(join(target, "src", "app.ts"), "export const app = 66;\n");
    rmSync(link);
    symlinkSync(target, join(s.root, ".duo", "worktrees", "irma-nova"), JUNCTION);
    finishDrift(store, t, s.env, { executorAlive: false, marker: m });
    assert.equal(task(s, t.taskId).drift?.incomplete, true, JSON.stringify(task(s, t.taskId).drift));
  });

  it("removing one of two aliases to the same sibling keeps the comparison complete through the survivor", { skip: process.platform === "win32" }, async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    const target = join(s.tmp, "alvo-dois-nomes");
    assert.equal(spawnSync("git", ["worktree", "add", "-q", "--detach", target], { cwd: s.root, encoding: "utf8" }).status, 0);
    const a = join(s.root, ".duo", "worktrees", "alias-a"), b = join(s.root, ".duo", "worktrees", "alias-b");
    symlinkSync(target, a, JUNCTION); symlinkSync(target, b, JUNCTION);
    const m = startDrift(t, s.root, s.env, "attempt-alias2");
    rmSync(a);
    finishDrift(store, t, s.env, { executorAlive: false, marker: m });
    const d = task(s, t.taskId).drift;
    assert.ok(d?.changed.includes(a), JSON.stringify(d));
    assert.equal(d?.incomplete, false, JSON.stringify(d));
  });

  it("renaming one of two aliases keeps the comparison complete through the unchanged alias", { skip: process.platform === "win32" }, async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    const target = join(s.tmp, "alvo-alias-renomeado");
    assert.equal(spawnSync("git", ["worktree", "add", "-q", "--detach", target], { cwd: s.root, encoding: "utf8" }).status, 0);
    const a = join(s.root, ".duo", "worktrees", "alias-1"), b = join(s.root, ".duo", "worktrees", "alias-2");
    symlinkSync(target, a, JUNCTION); symlinkSync(target, b, JUNCTION);
    const m = startDrift(t, s.root, s.env, "attempt-alias-ren");
    rmSync(a); symlinkSync(target, join(s.root, ".duo", "worktrees", "alias-3"), JUNCTION);
    finishDrift(store, t, s.env, { executorAlive: false, marker: m });
    const d = task(s, t.taskId).drift;
    assert.ok(d?.changed.includes(a), JSON.stringify(d));
    assert.equal(d?.incomplete, false, JSON.stringify(d));
  });

  it("a pending marker from before targetId existed still compares an unchanged checkout as complete", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    const m = startDrift(t, s.root, s.env, "attempt-oldmarker");
    for (const snap of Object.values(m.before.checkouts)) delete (snap as { targetId?: string }).targetId;
    finishDrift(store, t, s.env, { executorAlive: false, marker: m });
    const d = task(s, t.taskId).drift;
    assert.deepEqual(d?.changed, [], JSON.stringify(d));
    assert.equal(d?.incomplete, false, JSON.stringify(d));
  });

  it("uma junção no caminho de uma raiz salva não expõe o manifesto do destino", async () => {
    const s = setup(), store = new Store(s.root), t = await clean(s);
    const editor = join(s.env.APPDATA!, "Editor"), root = join(editor, "Windsurf");
    mkdirSync(root, { recursive: true });
    const m = startDrift(t, s.root, s.env, "troca-editor");
    const target = join(s.tmp, "destino");
    fs.renameSync(editor, target);
    writeFileSync(join(target, "Windsurf", "arquivo"), "x");
    symlinkSync(target, editor, JUNCTION);
    finishDrift(store, t, s.env, { executorAlive: false, marker: m });
    assert.equal(t.drift?.incomplete, true);
    assert.deepEqual(t.drift?.changed, []);
  });

  it("without USERPROFILE or APPDATA the real config roots cannot be listed: the check is incomplete, never clean", () => {
    const r = geminiConfigRoots({ LOCALAPPDATA: join(tmpdir(), "duo-sem-perfil") });
    assert.ok(r.errors.some((e) => /USERPROFILE ausente/.test(e)), JSON.stringify(r));
    assert.ok(r.errors.some((e) => /APPDATA ausente/.test(e)), JSON.stringify(r));
  });

  it("a sibling worktree directory moved to another name leaves the comparison incomplete", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    const sib = join(s.root, ".duo", "worktrees", "irma-movida");
    assert.equal(spawnSync("git", ["worktree", "add", "-q", "--detach", sib], { cwd: s.root, encoding: "utf8" }).status, 0);
    const m = startDrift(t, s.root, s.env, "attempt-move");
    writeFileSync(join(sib, "src", "app.ts"), "export const app = 55;\n");
    fs.renameSync(sib, join(s.root, ".duo", "worktrees", "irma-nova-nome"));
    finishDrift(store, t, s.env, { executorAlive: false, marker: m });
    assert.equal(task(s, t.taskId).drift?.incomplete, true, JSON.stringify(task(s, t.taskId).drift));
  });

  it("a sibling that loses its own .git is not observed as the main checkout", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    const sib = join(s.root, ".duo", "worktrees", "irma-sem-git");
    assert.equal(spawnSync("git", ["worktree", "add", "-q", "--detach", sib], { cwd: s.root, encoding: "utf8" }).status, 0);
    const m = startDrift(t, s.root, s.env, "attempt-nogit");
    rmSync(join(sib, ".git"));
    writeFileSync(join(sib, "src", "app.ts"), "export const app = 88;\n");
    finishDrift(store, t, s.env, { executorAlive: false, marker: m });
    const d = task(s, t.taskId).drift;
    assert.ok(d?.incomplete === true || (d?.changed ?? []).some((p) => p.startsWith(sib)), JSON.stringify(d));
  });

  it("a worktree config that turns from file into directory under a removed sibling link is reported", { skip: process.platform === "win32" }, async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    const target = join(s.tmp, "alvo-cfg");
    assert.equal(spawnSync("git", ["worktree", "add", "-q", "--detach", target], { cwd: s.root, encoding: "utf8" }).status, 0);
    const link = join(s.root, ".duo", "worktrees", "irma-cfg");
    symlinkSync(target, link, JUNCTION);
    const cfgw = join(s.root, ".git", "worktrees", "alvo-cfg", "config.worktree");
    writeFileSync(cfgw, "[core]\n");
    const m = startDrift(t, s.root, s.env, "attempt-cfgdir");
    rmSync(link);
    rmSync(cfgw);
    mkdirSync(cfgw);
    finishDrift(store, t, s.env, { executorAlive: false, marker: m });
    const d = task(s, t.taskId).drift;
    assert.ok(d?.changed.includes(cfgw), JSON.stringify(d));
  });

  it("a new sibling link to an already watched sibling is reported", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    const irma = join(s.root, ".duo", "worktrees", "irma-real");
    const r = spawnSync("git", ["worktree", "add", "-q", "--detach", irma], { cwd: s.root, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const m = startDrift(t, s.root, s.env, "attempt-alias");
    const alias = join(s.root, ".duo", "worktrees", "irma-alias");
    symlinkSync(irma, alias, JUNCTION);
    finishDrift(store, t, s.env, { executorAlive: false, marker: m });
    assert.ok(task(s, t.taskId).drift?.changed.includes(alias), JSON.stringify(task(s, t.taskId).drift));
  });

  it("a sibling worktree created after the baseline is seen in the final snapshot", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    const m = startDrift(t, s.root, s.env, "attempt-sib");
    const sib = join(s.root, ".duo", "worktrees", "nova");
    const r = spawnSync("git", ["worktree", "add", "-q", "--detach", sib], { cwd: s.root, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    finishDrift(store, t, s.env, { executorAlive: false, marker: m });
    assert.ok(task(s, t.taskId).drift?.changed.some((p) => p.endsWith("nova")), JSON.stringify(task(s, t.taskId).drift));
  });

  // Windows: a ponte grava o "antes" com C:\... e a recuperação pelo duo status recebe a raiz do git como C:/...;
  // a mesma pasta em outra grafia não pode virar "checkout surgido".
  it("recovery reached through another spelling of the project root reports no phantom checkout", async () => {
    const s = setup();
    const t = await clean(s);
    const m = startDrift(t, s.root, s.env, "attempt-spell");
    finishDrift(new Store(`${s.root}/`), t, s.env, { executorAlive: false, marker: m });
    assert.deepEqual(task(s, t.taskId).drift?.changed, [], JSON.stringify(task(s, t.taskId).drift));
  });

  // Windows: C:\repo e c:/repo são a mesma pasta; no macOS (APFS sem caixa) a troca de caixa simula o mesmo caso.
  it("recovery with the root in another letter case reports no phantom checkout", async (ctx) => {
    const s = setup();
    const other = join(dirname(s.root), basename(s.root).toUpperCase());
    // Pré-requisito pela identidade no disco (dispositivo + inode), independente do realpath que o código usa.
    let same = false;
    try { const a = statSync(other, { bigint: true }), b = statSync(s.root, { bigint: true }); same = a.dev === b.dev && a.ino === b.ino; } catch { /* volume com caixa: não existe */ }
    if (!same) { ctx.skip("volume diferencia maiúsculas: a outra caixa não é a mesma pasta"); return; }
    const t = await clean(s);
    const m = startDrift(t, s.root, s.env, "attempt-case");
    finishDrift(new Store(other), t, s.env, { executorAlive: false, marker: m });
    const d = task(s, t.taskId).drift;
    assert.equal(d?.attemptId, "attempt-case");
    assert.equal(d?.status, "complete");
    assert.equal(d?.incomplete, false);
    assert.deepEqual(d?.changed, [], JSON.stringify(d));
  });

  it("a marker written with another spelling of the root (older bridge) still compares the same checkout", async () => {
    const s = setup();
    const t = await clean(s);
    const m = startDrift(t, s.root, s.env, "attempt-old");
    const key = Object.keys(m.before.checkouts).find((k) => k === s.root)!;
    m.before.checkouts = { [`${s.root}/`]: m.before.checkouts[key]! };
    m.checkouts = m.checkouts.map((c) => (c === s.root ? `${s.root}/` : c));
    writeFileSync(join(s.root, "src", "app.ts"), "export const app = 99;\n"); // mudança real ainda tem de aparecer
    finishDrift(new Store(s.root), t, s.env, { executorAlive: false, marker: m });
    assert.deepEqual(task(s, t.taskId).drift?.changed, [join(s.root, "src", "app.ts")], JSON.stringify(task(s, t.taskId).drift));
  });

  it("siblings that cannot be listed make the check incomplete", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    const wts = join(s.root, ".duo", "worktrees");
    const m = startDrift(t, s.root, s.env, "attempt-acl");
    chmodSync(wts, 0o000);
    try { finishDrift(store, t, s.env, { executorAlive: false, marker: m }); } finally { chmodSync(wts, 0o755); }
    assert.equal(task(s, t.taskId).drift?.incomplete, true);
  });

  it("a marker that cannot be read right now stays pending; the baseline is kept", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    startDrift(t, s.root, s.env, "attempt-lock");
    store.saveTask(t);
    chmodSync(marker(s, t.taskId), 0o000);
    try { finishDrift(store, t, s.env, { executorAlive: false, recovery: true }); } finally { chmodSync(marker(s, t.taskId), 0o644); }
    assert.equal(task(s, t.taskId).drift?.status, "pending");
    assert.ok(existsSync(marker(s, t.taskId)));
  });

  it("a recovery that read the task before a resume never overwrites the new attempt nor removes its marker", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    startDrift(t, s.root, s.env, "attempt-old");
    store.saveTask(t);
    const stale = task(s, t.taskId);
    const next = task(s, t.taskId);
    startDrift(next, s.root, s.env, "attempt-new");
    next.state = "running";
    store.saveTask(next);
    finishDrift(store, stale, s.env, { executorAlive: false, recovery: true });
    const fresh = task(s, t.taskId);
    assert.equal(fresh.state, "running");
    assert.equal(fresh.drift?.attemptId, "attempt-new");
    assert.ok(existsSync(marker(s, t.taskId)));
  });
});

describe("conferência pós-tarefa: ciclo de vida (revisão 2)", () => {
  const WIN = { verified: [{ version: "1.5.3", platform: "win32" as const }], platform: "win32" as const, gate: WIN_GATE };
  const marker = (s: Sandbox, id: unknown) => join(task(s, id).artifactsDir, DRIFT_MARKER);
  async function clean(s: Sandbox) {
    const out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }) }, WIN);
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    return task(s, out.summary.taskId);
  }

  it("an adaptive resume (new task id) cannot apply without --ack-drift for the earlier attempt's drift", async () => {
    const s = setup();
    const first = await run(s, req({ adaptive: true }), { FAKE_AGY_ABS_WRITES: JSON.stringify({ [join(s.root, "fora.txt")]: "x\n" }), FAKE_REPORT: JSON.stringify({ status: "blocked", blockedReason: "precisa de decisão" }) }, WIN);
    assert.equal(first.summary.state, "blocked", JSON.stringify(first.summary));
    assert.ok(task(s, first.summary.taskId).drift?.changed.length, JSON.stringify(task(s, first.summary.taskId).drift));
    const next = await resume(s, String(first.summary.taskId), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }) }, WIN);
    assert.equal(next.summary.state, "succeeded", JSON.stringify(next.summary));
    assert.notEqual(next.summary.taskId, first.summary.taskId); // retomada adaptativa: task nova na mesma cadeia
    assert.ok(task(s, next.summary.taskId).worktreeId); // a identidade da worktree vai junto para a task nova
    assert.equal(task(s, next.summary.taskId).worktreeId, task(s, first.summary.taskId).worktreeId);
    const r = applyTask(s.root, String(next.summary.taskId), s.env);
    assert.equal(r.ok, false, r.message);
    assert.match(r.message, /fora\.txt/);
    assert.ok(r.message.includes(`${first.summary.taskId}: drift`), r.message);
  });

  it("an unreadable earlier Gemini attempt in the chain blocks apply and is named", async () => {
    const s = setup();
    const first = await run(s, req({ adaptive: true }), { FAKE_REPORT: JSON.stringify({ status: "blocked", blockedReason: "precisa de decisão" }) }, WIN);
    const next = await resume(s, String(first.summary.taskId), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }) }, WIN);
    assert.equal(next.summary.state, "succeeded", JSON.stringify(next.summary));
    writeFileSync(join(task(s, first.summary.taskId).artifactsDir, "task.json"), "{corrompido");
    const r = applyTask(s.root, String(next.summary.taskId), s.env);
    assert.equal(r.ok, false, r.message);
    assert.match(r.message, new RegExp(`${first.summary.taskId}: tentativa ilegível`));
  });

  it("a second recovery from a stale pending read never replaces a completed comparison", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    startDrift(t, s.root, s.env, "attempt-c");
    t.pids = { bridge: deadPid(), child: deadPid() };
    store.saveTask(t);
    const stale = task(s, t.taskId);
    writeFileSync(join(s.root, "late.txt"), "x\n");
    finishDrift(store, task(s, t.taskId), s.env, { executorAlive: false, recovery: true });
    finishDrift(store, stale, s.env, { executorAlive: false, recovery: true });
    const d = task(s, t.taskId).drift;
    assert.equal(d?.incomplete, false, JSON.stringify(d));
    assert.ok(d?.changed.some((p) => p.endsWith("late.txt")), JSON.stringify(d));
  });

  it("cancel keeps the dead executor PID while the check is pending, so a later recovery can compare", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    startDrift(t, s.root, s.env, "attempt-keep");
    writeFileSync(join(s.root, "late.txt"), "x\n");
    t.state = "running";
    t.pids = { bridge: deadPid(), child: deadPid() };
    store.saveTask(t);
    chmodSync(marker(s, t.taskId), 0o000);
    try { await cancelRun(s.root, t.runId, 0, s.env); } finally { chmodSync(marker(s, t.taskId), 0o644); }
    assert.equal(task(s, t.taskId).drift?.status, "pending");
    assert.ok(task(s, t.taskId).pids.child);
    refreshInterrupted(store, t.taskId, s.env);
    assert.equal(task(s, t.taskId).drift?.status, "complete");
    assert.ok(task(s, t.taskId).drift?.changed.some((p) => p.endsWith("late.txt")));
  });

  it("status recovery with an unreadable marker records the executor exit, so cancel never signals that PID", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    startDrift(t, s.root, s.env, "attempt-status");
    t.pids = { bridge: deadPid(), child: deadPid() };
    store.saveTask(t);
    chmodSync(marker(s, t.taskId), 0o000);
    try { finishDrift(store, task(s, t.taskId), s.env, { executorAlive: false, recovery: true }); }
    finally { chmodSync(marker(s, t.taskId), 0o644); }
    assert.equal(task(s, t.taskId).drift?.status, "pending");
    assert.equal(task(s, t.taskId).pids.childExited, true);
  });

  it("recording an executor exit fails when the task cannot be read (never reports a mark it did not save)", async () => {
    const s = setup();
    const t = await clean(s);
    const unreadable = { loadTask: () => null, saveTask: () => { throw new Error("não deve gravar"); } } as unknown as Store;
    assert.equal(recordChildExit(unreadable, t, deadPid()), false);
  });

  it("status never reports a known-exited executor PID as an orphan, even when the number is alive again", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    try {
      t.state = "running";
      t.pids = { bridge: deadPid(), child: other.pid!, childExited: true };
      store.saveTask(t);
      const found = refreshInterrupted(store, t.taskId, s.env);
      assert.deepEqual(found.map((f) => f.orphanChild), [null]);
    } finally { other.kill("SIGKILL"); }
  });

  it("a cancel over an already cancelled task records a retained PID that has since exited", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    t.state = "cancelled";
    t.pids = { bridge: null, child: deadPid() };
    store.saveTask(t);
    await cancelRun(s.root, t.runId, 0, s.env);
    assert.equal(task(s, t.taskId).pids.childExited, true);
  });

  it("a second cancel never signals a retained executor PID already seen dead (it may be reused)", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    startDrift(t, s.root, s.env, "attempt-reuse");
    t.state = "running";
    t.pids = { bridge: deadPid(), child: deadPid() };
    store.saveTask(t);
    chmodSync(marker(s, t.taskId), 0o000);
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    try {
      await cancelRun(s.root, t.runId, 0, s.env);
      const kept = task(s, t.taskId);
      assert.equal(kept.pids.childExited, true);
      kept.pids.child = other.pid!; // o PID morto foi reaproveitado por outro processo
      store.saveTask(kept);
      await cancelRun(s.root, t.runId, 0, s.env);
      await new Promise((r) => setTimeout(r, 300)); // um SIGKILL já teria chegado e sido colhido pelo Node
      assert.equal(other.signalCode, null);
      assert.equal(other.exitCode, null);
      assert.equal(isPidAlive(other.pid!), true);
    } finally { chmodSync(marker(s, t.taskId), 0o644); other.kill("SIGKILL"); }
  });

  it("recovery and cancel treat a live process group with a dead leader as a live executor (and kill it)", { skip: process.platform === "win32" }, async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    // o líder sai na hora; o neto segue no grupo dele, como depois de uma ponte que caiu no meio da tarefa
    const leader = spawn("/bin/sh", ["-c", "sleep 30 & exit 0"], { detached: true, stdio: "ignore" });
    await new Promise((r) => leader.once("exit", r));
    const pgid = leader.pid!;
    try {
      assert.equal(isPidAlive(pgid), false);
      t.state = "running";
      t.pids = { bridge: deadPid(), child: pgid };
      store.saveTask(t);
      const found = refreshInterrupted(store, t.taskId, s.env);
      assert.deepEqual(found.map((f) => f.orphanChild), [pgid]);
      assert.notEqual(task(s, t.taskId).pids.childExited, true);
      const blocked = task(s, t.taskId);
      assert.equal(blocked.state, "blocked");
      assert.equal(classifyGeminiChain(s.root, blocked.selection?.chainRoot ?? blocked.selection?.chainId ?? blocked.taskId), "active"); // o prune não apaga o HOME
      await cancelRun(s.root, t.runId, 0, s.env);
      await new Promise((r) => setTimeout(r, 300));
      assert.throws(() => process.kill(-pgid, 0), /ESRCH/);
    } finally { try { process.kill(-pgid, "SIGKILL"); } catch { /* grupo já encerrado */ } }
  });

  it("cancel never signals a PID whose main process already exited (Windows leader exit), and the check stays open", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    try {
      t.state = "running";
      t.pids = { bridge: deadPid(), child: other.pid!, leaderExited: true }; // número reaproveitado por outro processo
      store.saveTask(t);
      assert.deepEqual(refreshInterrupted(store, t.taskId, s.env).map((f) => f.orphanChild), [null]);
      assert.notEqual(task(s, t.taskId).pids.childExited, true); // fim do líder não prova o fim da árvore
      const r = await cancelRun(s.root, t.runId, 0, s.env);
      assert.equal(r.ok, false); // descendentes não vistos: o cancel pede conferência manual
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(other.signalCode, null);
      assert.equal(isPidAlive(other.pid!), true);
    } finally { other.kill("SIGKILL"); }
  });

  it("after a Windows leader exit, recovery never records the executor as gone (descendants may still write)", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    const leader = deadPid(); // número do principal livre (não reaproveitado)
    t.state = "running";
    t.pids = { bridge: deadPid(), child: leader, leaderExited: true };
    store.saveTask(t);
    refreshInterrupted(store, t.taskId, s.env);
    assert.notEqual(task(s, t.taskId).pids.childExited, true);
    assert.equal(executorMaybeAlive(leader, false, true), true); // a conferência fica pendente
    await cancelRun(s.root, t.runId, 0, s.env);
    assert.notEqual(task(s, t.taskId).pids.childExited, true);
  });

  it("cancel reports an incomplete cancellation when a registered task cannot be read", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    writeFileSync(join(store.taskDir(t.runId, t.taskId), "task.json"), "{ ilegível");
    const r = await cancelRun(s.root, t.runId, 0, s.env);
    assert.equal(r.ok, false);
    assert.match(r.message, new RegExp(t.taskId));
  });

  it("cancel with an unreadable Chain still cancels the readable tasks and reports the Chain", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    t.state = "blocked";
    t.pids = { bridge: null, child: null };
    store.saveTask(t);
    const broken = join(store.runDir(t.runId), "chains", "task-broken1.d");
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, "000000000001.json"), "{");
    // JSON válido com tentativas malformadas também é Chain ilegível, não um erro que derruba o cancel
    const malformed = join(store.runDir(t.runId), "chains", "task-broken2.d");
    mkdirSync(malformed, { recursive: true });
    writeFileSync(join(malformed, "000000000001.json"), JSON.stringify({ rev: 1, attempts: [null] }));
    const r = await cancelRun(s.root, t.runId, 0, s.env);
    assert.equal(r.ok, false);
    assert.match(r.message, /não foi possível ler a Chain .*task-broken1/);
    assert.match(r.message, /task-broken2 \(tentativas malformadas\)/);
    assert.deepEqual(r.cancelled, [t.taskId]);
    assert.equal(task(s, t.taskId).state, "cancelled");
  });

  it("cancel stops the executor of a task whose own Chain is unreadable", { skip: process.platform === "win32" }, async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", detached: true });
    const exited = new Promise((r) => child.once("exit", r));
    try {
      t.state = "blocked";
      t.pids = { bridge: null, child: child.pid! };
      store.saveTask(t);
      const revs = join(store.runDir(t.runId), "chains", `${t.selection?.chainId ?? t.taskId}.d`);
      const head = Math.max(...readdirSync(revs).map((f) => Number(f.slice(0, 12)) || 0));
      writeFileSync(join(revs, `${String(head + 1).padStart(12, "0")}.json`), "{");
      const r = await cancelRun(s.root, t.runId, 0, s.env);
      assert.equal(r.ok, false);
      assert.match(r.message, new RegExp(`não foi possível ler a Chain .*${t.taskId}`));
      await Promise.race([exited, new Promise((_, no) => setTimeout(() => no(new Error("executor ainda vivo")), 5000))]);
      assert.equal(store.readTask(t.runId, t.taskId)?.state, "cancelled");
    } finally { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* já saiu */ } }
  });

  it("cancel keeps the PID and stops nothing as done when the exit mark is not a boolean", { skip: process.platform === "win32" }, async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", detached: true });
    try {
      t.state = "blocked";
      t.pids = { bridge: null, child: child.pid!, childExited: "false" as unknown as boolean };
      store.saveTask(t);
      const r = await cancelRun(s.root, t.runId, 0, s.env);
      assert.equal(r.ok, false);
      assert.match(r.message, new RegExp(t.taskId));
      assert.equal(store.readTask(t.runId, t.taskId)?.pids.child, child.pid);
    } finally { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* já saiu */ } }
  });

  it("an observed executor exit is recorded in task.json even when the task's Chain is unreadable", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    const dead = deadPid();
    t.state = "cancelled";
    t.pids = { bridge: null, child: dead };
    store.saveTask(t);
    const revs = join(store.runDir(t.runId), "chains", `${t.selection?.chainId ?? t.taskId}.d`);
    const head = Math.max(...readdirSync(revs).map((f) => Number(f.slice(0, 12)) || 0));
    writeFileSync(join(revs, `${String(head + 1).padStart(12, "0")}.json`), "{");
    assert.equal(recordChildExit(store, t, dead), true);
    assert.equal(store.readTask(t.runId, t.taskId)?.pids.childExited, true);
  });

  it("cancel stops the executors even when the run's cancel mark cannot be written", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", detached: true });
    const exited = new Promise((r) => child.once("exit", r));
    const runD = join(store.runDir(t.runId), "run.d");
    try {
      t.state = "blocked";
      t.pids = { bridge: null, child: child.pid! };
      store.saveTask(t);
      chmodSync(runD, 0o555);
      const r = await cancelRun(s.root, t.runId, 0, s.env);
      assert.equal(r.ok, false);
      assert.match(r.message, /marca de cancelamento do run não foi gravada/);
      await Promise.race([exited, new Promise((_, no) => setTimeout(() => no(new Error("executor ainda vivo")), 5000))]);
    } finally { chmodSync(runD, 0o755); try { process.kill(-child.pid!, "SIGKILL"); } catch { /* já saiu */ } }
  });

  it("cancel never confirms a task whose record lacks a PID field", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    t.state = "blocked";
    store.saveTask(t);
    const raw = JSON.parse(readFileSync(join(store.taskDir(t.runId, t.taskId), "task.json"), "utf8"));
    raw.pids = {};
    writeFileSync(join(store.taskDir(t.runId, t.taskId), "task.json"), JSON.stringify(raw));
    const r = await cancelRun(s.root, t.runId, 0, s.env);
    assert.equal(r.ok, false);
    assert.deepEqual(r.cancelled, []);
    assert.equal(store.readTask(t.runId, t.taskId)?.state, "blocked");
  });

  it("cancel does not report a task as cancelled when its record cannot be written", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    t.state = "blocked";
    t.pids = { bridge: null, child: null };
    store.saveTask(t);
    const dir = store.taskDir(t.runId, t.taskId);
    chmodSync(dir, 0o555);
    try {
      const r = await cancelRun(s.root, t.runId, 0, s.env);
      assert.equal(r.ok, false);
      assert.deepEqual(r.cancelled, []);
    } finally { chmodSync(dir, 0o755); }
    assert.equal(store.readTask(t.runId, t.taskId)?.state, "blocked");
  });

  it("pending-drift recovery goes on past a malformed task record", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    startDrift(t, s.root, s.env, "attempt-malformed");
    t.state = "blocked";
    t.pids = { bridge: deadPid(), child: deadPid() };
    store.saveTask(t);
    const raw = JSON.parse(readFileSync(join(store.taskDir(t.runId, t.taskId), "task.json"), "utf8"));
    raw.pids = null;
    writeFileSync(join(store.taskDir(t.runId, t.taskId), "task.json"), JSON.stringify(raw));
    assert.doesNotThrow(() => refreshInterrupted(store, undefined, s.env));
  });

  it("cancel goes on past a task record without PIDs and stops the next task's executor", { skip: process.platform === "win32" }, async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", detached: true });
    const exited = new Promise((r) => child.once("exit", r));
    try {
      t.state = "blocked";
      t.pids = { bridge: null, child: child.pid! };
      store.saveTask(t);
      // sem PIDs, com estado desconhecido e com PID que não é número: cada um é ilegível, e o cancel segue
      const bads = { "task-semforma1": { state: "running", pids: null }, "task-semforma2": { state: "bogus" }, "task-semforma3": { state: "running", pids: { bridge: "x", child: null } } };
      for (const [bad, over] of Object.entries(bads)) {
        mkdirSync(store.taskDir(t.runId, bad), { recursive: true });
        writeFileSync(join(store.taskDir(t.runId, bad), "task.json"), JSON.stringify({ ...t, taskId: bad, selection: undefined, ...over }));
        store.updateRun(t.runId, (r) => { r.taskIds.unshift(bad); });
      }
      store.updateRun(t.runId, (r) => { r.taskIds.unshift(null as unknown as string); }); // id que nem é texto
      const r = await cancelRun(s.root, t.runId, 0, s.env);
      assert.equal(r.ok, false);
      for (const bad of Object.keys(bads)) assert.match(r.message, new RegExp(bad));
      assert.match(r.message, /id de task inválido no run: null/);
      await Promise.race([exited, new Promise((_, no) => setTimeout(() => no(new Error("executor ainda vivo")), 5000))]);
      assert.equal(store.readTask(t.runId, t.taskId)?.state, "cancelled");
    } finally { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* já saiu */ } }
  });

  it("recovery goes on with other runs when a run has an unreadable Chain", async () => {
    const s = setup();
    const store = new Store(s.root);
    const a = await clean(s);
    const broken = join(store.runDir(a.runId), "chains", "task-broken3.d");
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, "000000000001.json"), "{");
    const b = await clean(s);
    assert.notEqual(a.runId, b.runId);
    b.state = "running";
    b.pids = { bridge: deadPid(), child: null };
    store.saveTask(b);
    refreshInterrupted(store, undefined, s.env);
    assert.equal(task(s, b.taskId).state, "blocked");
  });

  it("cancel goes on with the run's tasks when the chains folder cannot be listed", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    t.state = "blocked";
    t.pids = { bridge: null, child: null };
    store.saveTask(t);
    const chains = join(store.runDir(t.runId), "chains");
    chmodSync(chains, 0o000);
    try {
      const r = await cancelRun(s.root, t.runId, 0, s.env);
      assert.equal(r.ok, false);
      assert.match(r.message, /não foi possível ler a Chain .*chains \(/);
      assert.deepEqual(r.cancelled, [t.taskId]);
    } finally { chmodSync(chains, 0o755); }
    assert.equal(task(s, t.taskId).state, "cancelled");
  });

  it("a task unreadable during the cancel loop but readable afterwards is still reported as not cancelled", async (ctx) => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    t.state = "blocked";
    t.pids = { bridge: null, child: null };
    store.saveTask(t);
    let hidden = true;
    const load = Store.prototype.loadTask;
    ctx.mock.method(Store.prototype, "loadTask", function (this: Store, runId: string, id: string) { return hidden && id === t.taskId ? null : load.call(this, runId, id); });
    const telemetry = Store.prototype.telemetry;
    ctx.mock.method(Store.prototype, "telemetry", function (this: Store, ...args: Parameters<Store["telemetry"]>) { hidden = false; return telemetry.apply(this, args); });
    const r = await cancelRun(s.root, t.runId, 0, s.env);
    assert.equal(r.ok, false);
    assert.match(r.message, new RegExp(t.taskId));
    assert.equal(task(s, t.taskId).state, "blocked");
  });

  it("doctor's last warning skips a healthy running attempt", async () => {
    const s = setup();
    const store = new Store(s.root);
    const old = await clean(s);
    old.drift = { attemptId: "old", status: "complete", changed: ["x"], appliedNotes: [], hiddenUnchecked: [], unverified: [], incomplete: false };
    store.saveTask(old);
    const live = await clean(s);
    startDrift(live, s.root, s.env, "attempt-live");
    live.state = "running";
    live.pids = { bridge: process.pid, child: null };
    store.saveTask(live);
    assert.equal(lastGeminiDrift(store)?.taskId, old.taskId);
  });

  it("resume settles the previous attempt with its own (dead) executor PID, keeping the changed paths", async () => {
    const s = setup();
    const first = await run(s, req(), { FAKE_REPORT: JSON.stringify({ status: "blocked", blockedReason: "precisa de decisão" }) }, WIN);
    assert.equal(first.summary.state, "blocked", JSON.stringify(first.summary));
    const store = new Store(s.root);
    const t = task(s, first.summary.taskId);
    startDrift(t, s.root, s.env, "attempt-old");
    t.pids = { bridge: deadPid(), child: deadPid() };
    store.saveTask(t);
    writeFileSync(join(s.root, "durante.txt"), "x\n");
    await resume(s, t.taskId, { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }) }, WIN);
    const old = task(s, t.taskId);
    const all = [old.drift, ...(old.driftHistory ?? [])].filter((d) => d?.attemptId === "attempt-old");
    assert.ok(all.some((d) => d?.status === "complete" && d.changed.some((p) => p.endsWith("durante.txt"))), JSON.stringify(old));
  });

  it("cancel of a running task with a confirmed-dead executor records the comparison", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    startDrift(t, s.root, s.env, "attempt-cancel");
    writeFileSync(join(s.root, "late.txt"), "x\n");
    t.state = "running";
    t.pids = { bridge: deadPid(), child: deadPid() };
    store.saveTask(t);
    await cancelRun(s.root, t.runId, 0, s.env);
    const fresh = task(s, t.taskId);
    assert.equal(fresh.drift?.status, "complete", JSON.stringify(fresh.drift));
    assert.ok(fresh.drift?.changed.some((p) => p.endsWith("late.txt")));
  });

  it("an unreadable Chain in the applies history keeps the changed paths and marks the check incomplete", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    startDrift(t, s.root, s.env, "attempt-hist");
    writeFileSync(join(s.root, "late.txt"), "x\n");
    t.state = "running";
    t.pids = { bridge: deadPid(), child: deadPid() };
    store.saveTask(t);
    const broken = join(store.runDir(t.runId), "chains", "task-broken4.d");
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, "000000000001.json"), "{");
    await cancelRun(s.root, t.runId, 0, s.env);
    const fresh = task(s, t.taskId);
    assert.equal(fresh.drift?.status, "complete", JSON.stringify(fresh.drift));
    assert.ok(fresh.drift?.changed.some((p) => p.endsWith("late.txt")), JSON.stringify(fresh.drift));
    assert.equal(fresh.drift?.incomplete, true);
  });

  it("a registered task without task.json in the applies history marks the check incomplete", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    startDrift(t, s.root, s.env, "attempt-missing");
    writeFileSync(join(s.root, "late.txt"), "x\n");
    t.state = "running";
    t.pids = { bridge: deadPid(), child: deadPid() };
    store.saveTask(t);
    store.updateRun(t.runId, (r) => { r.taskIds.push("task-semjson02"); });
    await cancelRun(s.root, t.runId, 0, s.env);
    const fresh = task(s, t.taskId);
    assert.equal(fresh.drift?.status, "complete", JSON.stringify(fresh.drift));
    assert.ok(fresh.drift?.changed.some((p) => p.endsWith("late.txt")), JSON.stringify(fresh.drift));
    assert.equal(fresh.drift?.incomplete, true);
  });

  it("failDrift after a saved comparison keeps the changed paths", async () => {
    const s = setup();
    const t = await clean(s);
    t.drift = { attemptId: "a", status: "complete", changed: ["x"], appliedNotes: [], hiddenUnchecked: [], unverified: [], incomplete: false };
    failDrift(t, "a");
    assert.deepEqual(t.drift.changed, ["x"]);
    assert.equal(t.drift.incomplete, true);
  });

  it("recovery finishes a pending drift whose marker disappeared (through refreshInterrupted)", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    startDrift(t, s.root, s.env, "attempt-lost");
    t.pids = { bridge: deadPid(), child: deadPid() };
    store.saveTask(t);
    rmSync(marker(s, t.taskId));
    refreshInterrupted(store, t.taskId, s.env);
    assert.deepEqual({ status: task(s, t.taskId).drift?.status, incomplete: task(s, t.taskId).drift?.incomplete }, { status: "complete", incomplete: true });
  });

  it("siblings not listable at baseline are not reported as created afterwards", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    const sib = join(s.root, ".duo", "worktrees", "irma");
    assert.equal(spawnSync("git", ["worktree", "add", "-q", "--detach", sib], { cwd: s.root }).status, 0);
    const wts = join(s.root, ".duo", "worktrees");
    chmodSync(wts, 0o000);
    let m;
    try { m = startDrift(t, s.root, s.env, "attempt-unlisted"); } finally { chmodSync(wts, 0o755); }
    finishDrift(store, t, s.env, { executorAlive: false, marker: m });
    const d = task(s, t.taskId).drift;
    assert.equal(d?.incomplete, true);
    assert.ok(!d?.changed.some((p) => p.endsWith("irma")), JSON.stringify(d));
  });

  it("a pending check is not rewritten on every status poll", async () => {
    const s = setup();
    const store = new Store(s.root);
    const t = await clean(s);
    startDrift(t, s.root, s.env, "attempt-poll");
    t.pids = { bridge: deadPid(), child: null };
    store.saveTask(t);
    refreshInterrupted(store, t.taskId, s.env);
    const first = task(s, t.taskId).updatedAt;
    await new Promise((r) => setTimeout(r, 20));
    refreshInterrupted(store, t.taskId, s.env);
    assert.equal(task(s, t.taskId).updatedAt, first);
  });

  it("duo apply --ack-drift false is refused (no positional value counts as consent)", async () => {
    const s = setup();
    const out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }), FAKE_AGY_ABS_WRITES: JSON.stringify({ [join(s.root, "notes.txt")]: "x\n" }) }, WIN);
    const r = spawnSync(process.execPath, [cliEntry(), "apply", "--task-id", String(out.summary.taskId), "--ack-drift", "false"], { cwd: s.root, env: s.env, encoding: "utf8" });
    assert.notEqual(r.status, 0);
    assert.equal(task(s, out.summary.taskId).applied, false);
  });
});

describe("raízes de config reais do agy no Windows", () => {
  it("uses USERPROFILE (not HOME), its agent dot-dirs and matching APPDATA/LOCALAPPDATA entries", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "duo-roots-"))); // /var do macOS é link: conta como redirecionada
    try {
      const home = join(base, "home"), profile = join(base, "profile"), appData = join(base, "Roaming"), local = join(base, "Local");
      for (const d of [home, join(profile, ".codeium"), join(profile, ".outra"), join(appData, "Antigravity"), join(appData, "Outro"), join(local, "duo")]) mkdirSync(d, { recursive: true });
      const { roots, errors } = geminiConfigRoots({ HOME: home, USERPROFILE: profile, APPDATA: appData, LOCALAPPDATA: local });
      assert.deepEqual(roots, [join(appData, "Antigravity"), join(profile, ".codeium"), join(profile, ".gemini")].sort());
      assert.deepEqual(errors, []);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
});

describe("rastreio de lançamentos (DUO_TRACE_LOG, só testes)", () => {
  const WIN = { verified: [{ version: "1.5.3", platform: "win32" as const }], platform: "win32" as const, gate: WIN_GATE };

  it("each agy launch of a delegation records its launcher, PID, image and allowed roots", async () => {
    const s = setup();
    const log = join(s.tmp, "trace.jsonl");
    const prev = process.env.DUO_TRACE_LOG;
    process.env.DUO_TRACE_LOG = log;
    let out;
    try { out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }) }, WIN); }
    finally { if (prev === undefined) delete process.env.DUO_TRACE_LOG; else process.env.DUO_TRACE_LOG = prev; }
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    const t = task(s, out.summary.taskId);
    const lines = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { launcher: { pid: number; image: string }; pid: number; image: string; label: string; allowedRoots: string[] });
    const labels = lines.map((l) => l.label);
    for (const want of ["caps agy --version", "caps agy --help", "auth agy models", "delegate agy"]) assert.ok(labels.includes(want), `${want}: ${JSON.stringify(labels)}`);
    for (const l of lines) {
      assert.deepEqual(l.launcher, { pid: process.pid, image: process.execPath });
      assert.ok(Number.isInteger(l.pid) && l.pid > 0 && typeof l.image === "string" && l.image.length > 0, JSON.stringify(l));
      // lançado por um interpretador (node + script): o alvo do shim fica gravado para o analisador do F5
      if (!/^agy/i.test(basename(l.image))) assert.equal(typeof (l as { target?: unknown }).target, "string", JSON.stringify(l));
    }
    const run1 = lines.find((l) => l.label === "delegate agy")!;
    assert.ok(run1.allowedRoots.includes(t.worktree!), JSON.stringify(run1.allowedRoots));
    assert.ok(run1.allowedRoots.every((r) => r === t.worktree || r.startsWith(t.geminiStateDir!)), JSON.stringify(run1.allowedRoots));
  });

  it("without DUO_TRACE_LOG nothing is recorded", async () => {
    const s = setup();
    assert.equal(process.env.DUO_TRACE_LOG, undefined);
    const out = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }) }, WIN);
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    assert.equal(existsSync(join(s.tmp, "trace.jsonl")), false);
  });
});

function deadPid(): number {
  const r = spawnSync(process.execPath, ["-e", "0"]);
  return r.pid;
}

describe("delegação ao gemini: imagens (Nano Banana)", () => {
  // O gate simula darwin, mas a descoberta do catálogo usa a plataforma do host.
  const imageVerified = [...new Set<NodeJS.Platform>(["darwin", "win32", process.platform])].map(platform => ({ version: "1.5.3", platform }));
  const IMG = { verified: VERIFIED, imageVerified, sandbox: false };
  const imgReq = (over: Record<string, unknown> = {}) => req({ kind: "asset", needs: ["image_generation"], scope: { allowedPaths: ["assets/logo.png"] }, ...over });
  function png(tag: string): Buffer {
    const ihdr = Buffer.alloc(25);
    ihdr.writeUInt32BE(13, 0); ihdr.write("IHDR", 4, "latin1"); ihdr.writeUInt32BE(16, 8); ihdr.writeUInt32BE(16, 12);
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr, Buffer.from(tag)]);
  }
  const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  const WEEKLY_ZERO = "Gemini Models\tWeekly Limit Remaining\t0%\t2099-01-01T00:00:00Z\nGemini Models\tFive Hour Limit Remaining\tdisabled\t\n";

  it("image task places the generated PNG and succeeds", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, imgReq(), { FAKE_AGY_IMAGE: "png" }, IMG);
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    const t = task(s, out.summary.taskId);
    assert.equal(t.evidence?.geminiImage?.candidates, 1);
    assert.equal(t.evidence?.geminiImage?.sha256, sha(png("img-1")));
    assert.equal(t.evidence?.geminiImage?.imageModel, null);
    assert.deepEqual(t.evidence?.images?.map((i) => [i.path, i.generatedByExecutorTool]), [["assets/logo.png", true]]);
    assert.ok(t.limitations.includes("agy não informa o modelo de imagem"), JSON.stringify(t.limitations));
    assert.deepEqual(t.verification?.claimsMismatch, []);
    assert.equal(existsSync(join(s.root, "assets", "logo.png")), false);
    assert.equal(applyTask(s.root, t.taskId, s.env).ok, true);
    assert.deepEqual(readFileSync(join(s.root, "assets", "logo.png")), png("img-1"));
  });

  it("image task replaces an existing tracked image and apply integrates it", requiresSymlink, async () => {
    const s = setup();
    mkdirSync(join(s.root, "assets"));
    writeFileSync(join(s.root, "assets", "logo.png"), png("old"));
    s.git("add", "assets/logo.png"); s.git("commit", "-q", "-m", "logo");
    const out = await run(s, imgReq(), { FAKE_AGY_IMAGE: "png" }, IMG);
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    const t = task(s, out.summary.taskId);
    assert.equal(t.evidence?.geminiImage?.replacedSha256, sha(png("old")));
    assert.equal(applyTask(s.root, t.taskId, s.env).ok, true);
    assert.deepEqual(readFileSync(join(s.root, "assets", "logo.png")), png("img-1"));
  });

  it("apply refuses replaced image when main target changed", requiresSymlink, async () => {
    const s = setup();
    mkdirSync(join(s.root, "assets"));
    writeFileSync(join(s.root, "assets", "logo.png"), png("old"));
    s.git("add", "assets/logo.png"); s.git("commit", "-q", "-m", "logo");
    const out = await run(s, imgReq(), { FAKE_AGY_IMAGE: "png" }, IMG);
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    writeFileSync(join(s.root, "assets", "logo.png"), png("edited by hand"));
    assert.equal(applyTask(s.root, String(out.summary.taskId), s.env).ok, false);
    assert.deepEqual(readFileSync(join(s.root, "assets", "logo.png")), png("edited by hand"));
  });

  it("no new image fails with clear limitation", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, imgReq(), { FAKE_AGY_IMAGE: "none" }, IMG);
    assert.notEqual(out.summary.state, "succeeded");
    const t = task(s, out.summary.taskId);
    assert.ok(t.limitations.some((l) => l.includes("o agy não gerou imagem")), JSON.stringify(t.limitations));
  });

  async function blockedImage(s: Sandbox, adaptive = false) {
    const request = imgReq({ adaptive, acceptance: { criteria: ["imagem gravada"], commands: [
      { name: "imagem", argv: ["node", "-e", "require('node:fs').readFileSync('assets/logo.png')"] },
    ] } });
    const out = await run(s, request, { FAKE_AGY_IMAGE: "png", FAKE_AGY_WRITES: JSON.stringify({ "assets/logo.png/x": "y" }) }, IMG);
    assert.equal(out.summary.state, "blocked", JSON.stringify(out.summary));
    const t = task(s, out.summary.taskId);
    assert.equal(t.evidence?.geminiImagePending?.sha256, sha(png("img-1")));
    return t;
  }

  it("placement failure points to the correct resume command", requiresSymlink, async () => {
    const t = await blockedImage(setup());
    assert.ok(t.outcome?.includes(`não colocada no alvo; corrija o alvo e retome com duo delegate --resume ${t.taskId}`), t.outcome ?? "");
    assert.ok(t.limitations.some((l) => l.startsWith("não foi possível colocar a imagem")), JSON.stringify(t.limitations));
    assert.ok(t.native.sessionId, "a sessão do agy fica registrada para a retomada");
  });

  it("pending image uses no further invocation at the run limit", requiresSymlink, async () => {
    const s = setup({ limits: { maxDelegationsPerRun: 1 } });
    const t = await blockedImage(s);
    const store = new Store(s.root);
    assert.equal(t.invocations, 1);
    assert.equal(store.loadRun(t.runId)?.invocations, 1);
    rmSync(join(t.worktree!, "assets/logo.png"), { recursive: true });
    const out = await resume(s, t.taskId, {}, IMG);
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    assert.equal(task(s, out.summary.taskId).invocations, 1);
    assert.equal(store.loadRun(t.runId)?.invocations, 1);
    assert.deepEqual(readFileSync(join(t.worktree!, "assets/logo.png")), png("img-1"));
  });

  it("pending image ignores shared quota and model cooldown without probing agy", requiresSymlink, async () => {
    const s = setup();
    const marker = s.env.FAKE_AGY_ENV_OUT = join(s.tmp, "agy.jsonl");
    const t = await blockedImage(s, true);
    const before = readFileSync(marker, "utf8");
    const store = new Store(s.root);
    saveQuota(store, "gemini", { status: "exhausted", usedPercent: 100, resetsAt: "2099-01-01T00:00:00Z",
      observedAt: new Date().toISOString(), source: "task-error", affectedModels: null });
    recordCapacity(store, "gemini", t.model.requested);
    rmSync(join(t.worktree!, "assets/logo.png"), { recursive: true });
    const out = await resume(s, t.taskId, {}, IMG);
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    assert.equal(readFileSync(marker, "utf8"), before);
    assert.deepEqual(readFileSync(join(t.worktree!, "assets/logo.png")), png("img-1"));
  });

  it("verification exception keeps the source after both normal and local placement", requiresSymlink, async (tc) => {
    const s = setup();
    const marker = s.env.FAKE_AGY_ENV_OUT = join(s.tmp, "agy.jsonl");
    // Impede só a gravação do patch em verify(), depois que a ponte colocou a imagem.
    const save = Store.prototype.saveTask;
    tc.mock.method(Store.prototype, "saveTask", function (this: Store, t: Parameters<Store["saveTask"]>[0]) {
      const result = save.call(this, t);
      if (t.state === "running") mkdirSync(join(t.artifactsDir, "changes.patch"), { recursive: true });
      return result;
    });
    const first = await run(s, imgReq(), { FAKE_AGY_IMAGE: "png" }, IMG);
    tc.mock.restoreAll();
    assert.equal(first.summary.state, "blocked", JSON.stringify(first.summary));
    assert.match(String(first.summary.outcome), /changes\.patch/);
    const t = task(s, first.summary.taskId);
    const target = join(t.worktree!, "assets/logo.png");
    const pending = t.evidence?.geminiImagePending;
    assert.ok(pending);
    assert.equal(pending.sha256, sha(png("img-1")));
    assert.notEqual(pending.path, target);
    assert.deepEqual(readFileSync(pending.path), png("img-1"));
    assert.deepEqual(readFileSync(target), png("img-1"));
    const before = readFileSync(marker, "utf8");
    rmSync(target);
    const local = await resume(s, t.taskId, {}, IMG);
    assert.equal(local.summary.state, "blocked", JSON.stringify(local.summary));
    assert.match(String(local.summary.outcome), /changes\.patch/);
    assert.deepEqual(task(s, t.taskId).evidence?.geminiImagePending, pending);
    assert.deepEqual(readFileSync(target), png("img-1"));
    rmSync(join(t.artifactsDir, "changes.patch"), { recursive: true });
    utimesSync(target, 1_700_000_000, 1_700_000_000);
    const mtime = statSync(target).mtimeMs;
    const done = await resume(s, t.taskId, {}, IMG);
    assert.equal(done.summary.state, "succeeded", JSON.stringify(done.summary));
    assert.equal(statSync(target).mtimeMs, mtime);
    assert.equal(task(s, t.taskId).evidence?.geminiImagePending, undefined);
    assert.equal(readFileSync(marker, "utf8"), before);
  });

  it("adaptive image fixture enables the fake agy in the Windows and host catalogs", async () => {
    const s = setup();
    const catalog = await loadCatalog(new Store(s.root), loadConfig(s.root), { env: s.env, geminiImageVerified: [] });
    for (const platform of ["win32", process.platform] as const) {
      const gemini = withGeminiImage(catalog, IMG.imageVerified, platform).providers.gemini;
      assert.ok(gemini.models.some(m => m.id === "gemini-4-argon-high" && m.capabilities.includes("image_generation")), platform);
    }
  });

  it("pending image resumes without any agy invocation even with exhausted quota", requiresSymlink, async () => {
    const s = setup();
    const marker = join(s.tmp, "agy.jsonl");
    s.env.FAKE_AGY_ENV_OUT = marker;
    const t = await blockedImage(s, true);
    const calls = () => readFileSync(marker, "utf8").trim().split("\n").map((line) => JSON.parse(line).argv[0]);
    const before = calls();
    assert.ok(before.includes("usage"));
    assert.equal(agyRuns(s).length, 1);
    const env = { FAKE_AGY_IMAGE: "two", FAKE_AGY_USAGE: WEEKLY_ZERO };
    const retry = await resume(s, t.taskId, env, IMG);
    assert.deepEqual(calls(), before);
    assert.equal(retry.summary.state, "blocked", JSON.stringify(retry.summary));
    const blocked = task(s, retry.summary.taskId);
    assert.notEqual(blocked.taskId, t.taskId);
    assert.deepEqual(blocked.evidence?.geminiImagePending, t.evidence?.geminiImagePending);
    rmSync(join(t.worktree!, "assets/logo.png"), { recursive: true });
    saveGeminiImageQuota(new Store(s.root), "2099-01-01T00:00:00Z");
    const again = await resume(s, blocked.taskId, env, IMG);
    assert.equal(again.summary.state, "succeeded", JSON.stringify(again.summary));
    assert.deepEqual(calls(), before);
    const done = task(s, again.summary.taskId);
    assert.equal(done.invocations, 0);
    assert.equal(new Store(s.root).loadRun(t.runId)?.invocations, 1);
    assert.deepEqual(readFileSync(join(done.worktree!, "assets/logo.png")), png("img-1"));
    assert.equal(done.evidence?.geminiImagePending, undefined);
    assert.equal(done.evidence?.geminiImage?.sha256, sha(png("img-1")));
    assert.equal(done.evidence?.images?.[0]?.generatedByExecutorTool, true);
    assert.equal(done.verification?.acceptance[0]?.passed, true);
    assert.ok(done.limitations.some((l) => /tentativa anterior.*sem nova geração/.test(l)));
  });

  it("pending image still rejects a linked target and a stale base without regenerating", requiresSymlink, async () => {
    const s = setup();
    const t = await blockedImage(s);
    const target = join(t.worktree!, "assets/logo.png");
    rmSync(target, { recursive: true });
    const outside = join(s.tmp, "outside.png");
    writeFileSync(outside, png("outside"));
    symlinkSync(outside, target);
    const linked = await resume(s, t.taskId, { FAKE_AGY_IMAGE: "two" }, IMG);
    assert.equal(linked.summary.state, "blocked", JSON.stringify(linked.summary));
    assert.match(String(linked.summary.outcome), /link/);
    assert.deepEqual(readFileSync(outside), png("outside"));
    assert.deepEqual(task(s, t.taskId).evidence?.geminiImagePending, t.evidence?.geminiImagePending);
    rmSync(target);
    s.write("assets/logo.png", "base alterada");
    const stale = await resume(s, t.taskId, { FAKE_AGY_IMAGE: "two" }, IMG);
    assert.equal(stale.summary.state, "failed", JSON.stringify(stale.summary));
    assert.equal(task(s, t.taskId).verification?.staleBase, true);
    assert.equal(task(s, t.taskId).evidence?.geminiImagePending, undefined);
    assert.deepEqual(readFileSync(target), png("img-1"));
    assert.equal(agyRuns(s).length, 1);
    assert.equal(s.log().filter((e) => e.cmd === "agy-usage").length, 1);
  });

  it("changed pending image goes through generation again", requiresSymlink, async () => {
    const s = setup();
    const t = await blockedImage(s);
    rmSync(join(t.worktree!, "assets/logo.png"), { recursive: true });
    writeFileSync(t.evidence!.geminiImagePending!.path, png("changed"));
    const again = await resume(s, t.taskId, { FAKE_AGY_IMAGE: "two" }, IMG);
    assert.equal(again.summary.state, "succeeded", JSON.stringify(again.summary));
    assert.equal(agyRuns(s).length, 2);
    assert.deepEqual(readFileSync(join(t.worktree!, "assets/logo.png")), png("img-2"));
  });

  it("an image in the target that the bridge did not place never passes", requiresSymlink, async () => {
    const s = setup();
    // gate contornado (simulado): o executor grava um PNG válido no alvo e o agy não gera imagem nova
    const forged = `base64:${png("forged").toString("base64")}`;
    const out = await run(s, imgReq(), { FAKE_AGY_IMAGE: "none", FAKE_AGY_WRITES: JSON.stringify({ "assets/logo.png": forged }) }, IMG);
    assert.equal(out.summary.state, "failed", JSON.stringify(out.summary));
    assert.match(String(out.summary.outcome), /não colocada pela ponte/);
  });

  it("two images: newest placed, limitation names count", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, imgReq(), { FAKE_AGY_IMAGE: "two" }, IMG);
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    const t = task(s, out.summary.taskId);
    assert.equal(t.evidence?.geminiImage?.sha256, sha(png("img-2")));
    assert.ok(t.limitations.includes("o agy gerou 2 imagens; usada a mais recente em PNG"), JSON.stringify(t.limitations));
  });

  it("an image generated without its own gate allow (hook failed open) fails the task and is not placed", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, imgReq(), { FAKE_AGY_IMAGE: "two", FAKE_AGY_IMAGE_ALLOWS: "1" }, IMG);
    assert.equal(out.summary.state, "failed", JSON.stringify(out.summary));
    assert.match(String(out.summary.outcome), /contenção do Gemini quebrada: 2 imagem\(ns\) nova\(s\) para 1 liberação/);
    assert.equal(task(s, out.summary.taskId).evidence?.geminiImage, undefined);
  });

  it("jpeg target receives the JPEG the agy generated", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, imgReq({ scope: { allowedPaths: ["assets/logo.jpg"] } }), { FAKE_AGY_IMAGE: "jpeg" }, IMG);
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    const t = task(s, out.summary.taskId);
    assert.equal(t.evidence?.geminiImage?.sha256, sha(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)])));
    assert.deepEqual(t.evidence?.images?.map((i) => [i.path, i.generatedByExecutorTool]), [["assets/logo.jpg", true]]);
  });

  it("png target with a JPEG generated fails and says to use .jpg", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, imgReq(), { FAKE_AGY_IMAGE: "jpeg" }, IMG);
    assert.equal(out.summary.state, "failed", JSON.stringify(out.summary));
    assert.match(String(out.summary.outcome), /o agy gerou JPEG \(\.jpg\), mas o alvo pede PNG \(\.png\).*alvo em \.jpg/);
    assert.equal(task(s, out.summary.taskId).evidence?.geminiImagePending, undefined);
  });

  it("refuses image task with two targets, a dir target or an unsupported extension", async () => {
    const s = setup();
    for (const allowedPaths of [["assets/a.png", "assets/b.png"], ["assets/"], ["assets/logo.gif"], ["assets/logo.webp"]]) {
      const out = await run(s, imgReq({ scope: { allowedPaths } }), { FAKE_AGY_IMAGE: "png" }, IMG);
      assert.match(JSON.stringify(out.summary), /uma imagem por tarefa/, JSON.stringify(allowedPaths));
    }
    assert.equal(agyRuns(s).length, 0);
  });

  it("refuses image task on an agy version not image-verified", async () => {
    const s = setup();
    const out = await run(s, imgReq(), { FAKE_AGY_IMAGE: "png" }, { ...IMG, imageVerified: [] });
    assert.match(JSON.stringify(out.summary), /geração de imagem ainda não verificada.*codex/);
    assert.equal(agyRuns(s).length, 0);
  });

  it("weekly quota 0% refuses before spawn and is remembered for images only", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, imgReq(), { FAKE_AGY_IMAGE: "png", FAKE_AGY_USAGE: WEEKLY_ZERO }, IMG);
    assert.match(JSON.stringify(out.summary), /cota semanal do Gemini esgotada até 2099-01-01T00:00:00Z; peça a imagem ao executor codex/);
    assert.equal(agyRuns(s).length, 0);
    const store = new Store(s.root);
    assert.ok(existsSync(join(store.base, "gemini-image-quota.json")));
    const qs = existsSync(join(store.base, "quota-state.json")) ? readFileSync(join(store.base, "quota-state.json"), "utf8") : "";
    assert.doesNotMatch(qs, /gemini/);
    // memória da cota: a próxima tarefa de imagem é recusada antes de qualquer agy; a sem imagem segue
    const again = await run(s, imgReq(), { FAKE_AGY_IMAGE: "png" }, IMG);
    assert.match(JSON.stringify(again.summary), /cota semanal do Gemini esgotada/);
    assert.equal(agyRuns(s).length, 0);
    const plain = await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }), FAKE_AGY_USAGE: WEEKLY_ZERO }, IMG);
    assert.equal(plain.summary.state, "succeeded", JSON.stringify(plain.summary));
  });

  it("image allowlist carries images:true; non-image carries false", requiresSymlink, async () => {
    const s = setup();
    await run(s, imgReq(), { FAKE_AGY_IMAGE: "png" }, IMG);
    await run(s, req(), { FAKE_AGY_WRITES: JSON.stringify({ "src/app.ts": "export const app = 2;\n" }) }, IMG);
    assert.deepEqual(s.log().filter((e) => e.cmd === "agy-allowlist").map((e) => e.images), [true, false]);
  });

  it("adaptive image task succeeds with tiered subagent model", requiresSymlink, async () => {
    const s = setup();
    const out = await run(s, imgReq({ adaptive: true }), { FAKE_AGY_IMAGE: "png" }, IMG);
    assert.equal(out.summary.state, "succeeded", JSON.stringify(out.summary));
    assert.equal(task(s, out.summary.taskId).model.reported, "gemini-4-argon-high");
  });
});
