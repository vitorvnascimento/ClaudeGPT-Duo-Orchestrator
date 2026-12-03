// HOME privado do executor Gemini (estado nativo do agy fora do .duo/) e seu ciclo de vida.
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { requiresSymlink } from "./helpers.js";
import { assertNoPrivateMcp, attemptTmpDir, claimChainState, chainStateDir, createPrivateHome, geminiStateRoot, hardLinkRefused, launcherIdentity, listGeminiStates, pruneGeminiStates, readRegularBounded, sweepStaleAttempts, type ChainClass } from "../src/state/gemini-state.js";

const dirLinkType = process.platform === "win32" ? "junction" : "dir";
let dirs: string[] = [];
afterEach(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); dirs = []; });
function tmp(prefix: string): string { const d = realpathSync(mkdtempSync(join(tmpdir(), prefix))); dirs.push(d); return d; }
// LOCALAPPDATA dentro do temporário: no Windows nativo o estado vai para lá (sem ele a raiz é recusada).
function fakeEnv(): NodeJS.ProcessEnv { const home = tmp("duo-gs-home-"); mkdirSync(join(home, "Library", "Keychains"), { recursive: true }); return { HOME: home, XDG_STATE_HOME: join(home, ".state"), USERPROFILE: home, LOCALAPPDATA: join(home, "AppData", "Local") }; }

describe("HOME privado", () => {
  it("state dir is 0700 and outside the project; owner.json holds no prompt text", () => {
    const env = fakeEnv();
    const project = tmp("duo-gs-proj-");
    const dir = chainStateDir(project, "chain-1", env);
    assert.ok(dir.startsWith(geminiStateRoot(env)));
    assert.ok(!dir.startsWith(project));
    if (process.platform !== "win32") assert.equal(statSync(dir).mode & 0o777, 0o700); // modos POSIX
    const owner = JSON.parse(readFileSync(join(dir, "owner.json"), "utf8")) as Record<string, unknown>;
    assert.deepEqual(Object.keys(owner).sort(), ["chainId", "createdAt", "projectRoot"]);
  });

  it("createPrivateHome links only Library/Keychains and seeds swarm off", { skip: process.platform === "win32" }, () => {
    const env = fakeEnv();
    const dir = chainStateDir(tmp("duo-gs-proj-"), "c", env);
    const { home } = createPrivateHome(dir, env);
    assert.equal(statSync(home).mode & 0o777, 0o700);
    const kc = join(home, "Library", "Keychains");
    assert.ok(lstatSync(kc).isSymbolicLink());
    assert.equal(readlinkSync(kc), join(env.HOME as string, "Library", "Keychains"));
    assert.deepEqual(readdirSync(join(home, "Library")), ["Keychains"]);
    const cfg = JSON.parse(readFileSync(join(home, ".gemini", "config", "config.json"), "utf8")) as { plugins: { swarm: { enabled: boolean } } };
    assert.equal(cfg.plugins.swarm.enabled, false);
    createPrivateHome(dir, env); // idempotente
  });
});

describe("HOME privado reutilizado não segue link nem junção", () => {
  // Numa cadeia retomada, home, AppData, .gemini/config, tmp ou duo-gate trocados por link levariam o perfil
  // "privado" a dados reais: a montagem confere componente a componente e recusa.
  for (const [plat, parts] of [["win32", ["AppData"]], ["win32", ["home"]], ["win32", [".gemini"]], ["darwin", [".gemini"]], ["win32", ["tmp"]]] as const) {
    it(`${plat}: ${parts.join("/")} como link é recusado`, { skip: plat === "darwin" && process.platform === "win32" }, () => {
      const env = fakeEnv();
      const dir = chainStateDir(tmp("duo-gs-proj-"), "c", env);
      const outside = tmp("duo-gs-fora-");
      if (parts[0] === "home") symlinkSync(outside, join(dir, "home"), dirLinkType);
      else { mkdirSync(join(dir, "home"), { recursive: true }); symlinkSync(outside, join(dir, "home", parts[0]), dirLinkType); }
      const act = () => parts[0] === "tmp" ? attemptTmpDir(dir) : createPrivateHome(dir, env, plat);
      if (plat === "darwin") mkdirSync(join(env.HOME!, "Library", "Keychains"), { recursive: true });
      assert.throws(act, /redirecionada/);
      assert.deepEqual(readdirSync(outside), []);
    });
  }
});

describe("estado retomado com link: nada é apagado nem gravado fora da cadeia", () => {
  it("a varredura de tentativas recusa home/tmp que virou junção, sem apagar o destino", () => {
    const env = fakeEnv();
    const dir = chainStateDir(tmp("duo-gs-proj-"), "c", env);
    const outside = tmp("duo-gs-fora-");
    mkdirSync(join(outside, "attempt-1-dead"));
    writeFileSync(join(outside, "attempt-1-dead", "attempt.json"), JSON.stringify({ bridgePid: 999999999, childPid: null }));
    mkdirSync(join(dir, "home"), { recursive: true });
    symlinkSync(outside, join(dir, "home", "tmp"), dirLinkType);
    assert.throws(() => sweepStaleAttempts(dir), /redirecionada/);
    assert.ok(existsSync(join(outside, "attempt-1-dead")));
  });

  it("config.json do perfil retomado trocado por link é recusado", requiresSymlink, () => {
    const env = fakeEnv();
    const dir = chainStateDir(tmp("duo-gs-proj-"), "c", env);
    const outside = join(tmp("duo-gs-fora-"), "config.json");
    writeFileSync(outside, "{}");
    mkdirSync(join(dir, "home", ".gemini", "config"), { recursive: true });
    symlinkSync(outside, join(dir, "home", ".gemini", "config", "config.json"));
    assert.throws(() => createPrivateHome(dir, env, "win32"), /config\.json não é arquivo comum/);
  });

  it("no macOS a pasta do projeto ou da cadeia trocada por link é recusada antes de qualquer uso", { skip: process.platform === "win32" }, () => {
    const env = fakeEnv();
    const proj = tmp("duo-gs-proj-");
    const first = chainStateDir(proj, "c", env, "darwin");
    const projDir = join(first, "..");
    const outside = tmp("duo-gs-fora-");
    rmSync(projDir, { recursive: true, force: true });
    symlinkSync(outside, projDir, dirLinkType);
    assert.throws(() => chainStateDir(proj, "c", env, "darwin"), /redirecionada/);
    assert.deepEqual(readdirSync(outside), []);
  });

  it("mcp_config.json do perfil retomado com servidor MCP é recusado", () => {
    const env = fakeEnv();
    const dir = chainStateDir(tmp("duo-gs-proj-"), "c", env);
    mkdirSync(join(dir, "home", ".gemini", "config"), { recursive: true });
    writeFileSync(join(dir, "home", ".gemini", "config", "mcp_config.json"), JSON.stringify({ mcpServers: { x: { command: "node" } } }));
    assert.throws(() => createPrivateHome(dir, env, "win32"), /servidor MCP/);
    writeFileSync(join(dir, "home", ".gemini", "config", "mcp_config.json"), '{"mcpServers": {"x": {"args": ["segredo-123"');
    assert.throws(() => createPrivateHome(dir, env, "win32"), (e: Error) => /inválido/.test(e.message) && !e.message.includes("segredo"));
    writeFileSync(join(dir, "home", ".gemini", "config", "mcp_config.json"), ""); // vazio, como o agy cria: aceito
    assert.doesNotThrow(() => createPrivateHome(dir, env, "win32"));
  });

  it("readRegularBounded: só arquivo comum, sem link nem hard link, até o limite", () => {
    const d = tmp("duo-gs-rb-");
    const f = join(d, "a.json");
    writeFileSync(f, "abc");
    assert.equal(readRegularBounded(f, 3), "abc");
    assert.equal(readRegularBounded(f, 2), null); // maior que o esperado
    assert.equal(readRegularBounded(join(d, "nada"), 3), null);
    linkSync(f, join(d, "h"));
    assert.equal(readRegularBounded(f, 3), null); // hard link
    rmSync(join(d, "h"));
    if (process.platform !== "win32") {
      symlinkSync(f, join(d, "l"));
      assert.equal(readRegularBounded(join(d, "l"), 3), null);
    }
  });

  it("chainStateDir sem criar: cadeia ausente é recusada e nada é criado", () => {
    const env = fakeEnv();
    const proj = tmp("duo-gs-proj-");
    assert.throws(() => chainStateDir(proj, "nova", env, process.platform, false));
    const dir = chainStateDir(proj, "nova", env);
    rmSync(dir, { recursive: true, force: true });
    assert.throws(() => chainStateDir(proj, "nova", env, process.platform, false));
    assert.equal(existsSync(dir), false);
    chainStateDir(proj, "nova", env);
    assert.equal(chainStateDir(proj, "nova", env, process.platform, false), dir);
  });

  it("perfil retomado com junção nas conversas é recusado; o link relativo cli.log do agy é aceito", () => {
    const env = fakeEnv();
    const dir = chainStateDir(tmp("duo-gs-proj-"), "c", env);
    const { home } = createPrivateHome(dir, env, "win32");
    const ag = join(home, ".gemini", "antigravity-cli");
    mkdirSync(join(ag, "log"), { recursive: true });
    writeFileSync(join(ag, "log", "cli-1.log"), "");
    if (process.platform !== "win32") symlinkSync(join("log", "cli-1.log"), join(ag, "cli.log"));
    assert.doesNotThrow(() => createPrivateHome(dir, env, "win32"));
    if (process.platform !== "win32") {
      symlinkSync("C:fora", join(ag, "drive-rel")); // no Windows, relativo à unidade, não à pasta do link
      assert.throws(() => createPrivateHome(dir, env, "win32"), /link em drive-rel/);
      assert.doesNotThrow(() => createPrivateHome(dir, env, "darwin")); // no macOS é só um nome relativo
      rmSync(join(ag, "drive-rel"));
    }
    symlinkSync(tmp("duo-gs-fora-"), join(ag, "conversations"), dirLinkType);
    assert.throws(() => createPrivateHome(dir, env, "win32"), /link em conversations/);
  });

  it("a checagem do spawn não cria nada: sem config.json ou com .gemini/config trocado por link, recusa", () => {
    const env = fakeEnv();
    const dir = chainStateDir(tmp("duo-gs-proj-"), "c", env);
    const { home } = createPrivateHome(dir, env, "win32");
    assert.doesNotThrow(() => assertNoPrivateMcp(home));
    rmSync(join(home, ".gemini", "config", "config.json"));
    assert.throws(() => assertNoPrivateMcp(home));
    const outside = tmp("duo-gs-fora-");
    writeFileSync(join(outside, "config.json"), "{}");
    rmSync(join(home, ".gemini", "config"), { recursive: true, force: true });
    symlinkSync(outside, join(home, ".gemini", "config"), dirLinkType);
    assert.throws(() => assertNoPrivateMcp(home), /redirecionada/);
  });

  it("a checagem do spawn recusa o próprio home trocado por link para um perfil que pareceria válido", () => {
    const env = fakeEnv();
    const dir = chainStateDir(tmp("duo-gs-proj-"), "c", env);
    const { home } = createPrivateHome(dir, env, "win32");
    const fake = tmp("duo-gs-home-falso-");
    mkdirSync(join(fake, ".gemini", "config"), { recursive: true });
    writeFileSync(join(fake, ".gemini", "config", "config.json"), "{}");
    rmSync(home, { recursive: true, force: true });
    symlinkSync(fake, home, dirLinkType);
    assert.throws(() => assertNoPrivateMcp(home), /redirecionada/);
  });

  it("mcp_config.json como link (inclusive pendente) é recusado, não lido como ausente", requiresSymlink, () => {
    const env = fakeEnv();
    const dir = chainStateDir(tmp("duo-gs-proj-"), "c", env);
    const { home } = createPrivateHome(dir, env, "win32");
    symlinkSync(join(tmp("duo-gs-fora-"), "nao-existe.json"), join(home, ".gemini", "config", "mcp_config.json"));
    assert.throws(() => assertNoPrivateMcp(home), /não é arquivo comum/);
  });

  it("retomada aceita o hard link de rotação do agy no Windows (cli.log e log/cli-*.log, os dois no perfil)", () => {
    const env = fakeEnv();
    const dir = chainStateDir(tmp("duo-gs-proj-"), "c", env);
    const { home } = createPrivateHome(dir, env, "win32");
    const cli = join(home, ".gemini", "antigravity-cli");
    mkdirSync(join(cli, "log"), { recursive: true });
    writeFileSync(join(cli, "log", "cli-20261202_134024.log"), "x");
    fs.linkSync(join(cli, "log", "cli-20261202_134024.log"), join(cli, "cli.log"));
    assert.doesNotThrow(() => createPrivateHome(dir, env, "win32"));
  });

  it("hardLinkRefused: só o par de rotação do agy no Windows, revalidado depois da varredura", () => {
    const home = join(tmp("duo-gs-hl-"), "home");
    const dir = join(home, ".gemini", "antigravity-cli"), cli = join(dir, "cli.log"), dated = join(dir, "log", "cli-1.log");
    const seen = (path: string, nlink = 2n) => ({ path, key: "1:7", nlink });
    const ok = () => ({ isFile: () => true, dev: 1n, ino: 7n, nlink: 2n });
    assert.equal(hardLinkRefused(home, "win32", [seen(cli), seen(dated)], ok), null);
    assert.equal(hardLinkRefused(home, "darwin", [seen(cli), seen(dated)], ok), "cli.log"); // macOS: nenhum hard link
    assert.equal(hardLinkRefused(home, "win32", [seen(cli), seen(cli)], ok), "cli.log"); // renomeação contada duas vezes
    assert.equal(hardLinkRefused(home, "win32", [seen(cli), seen(dated, 3n)], ok), "cli.log"); // ganhou nome no meio
    assert.equal(hardLinkRefused(home, "win32", [seen(cli)], ok), "cli.log");
    assert.equal(hardLinkRefused(home, "win32", [seen(cli), seen(join(home, "duo-gate", "gate.log"))], ok), "gate.log");
    // Par válido primeiro e um hard link alheio depois: o erro aponta o alheio, não o log legítimo.
    assert.equal(hardLinkRefused(home, "win32", [seen(cli), seen(dated), { path: join(home, "extra.log"), key: "1:9", nlink: 2n }], ok), "extra.log");
    assert.equal(hardLinkRefused(home, "win32", [seen(cli), seen(dated)], () => ({ ...ok(), nlink: 3n })), "cli.log"); // nome novo depois
    assert.equal(hardLinkRefused(home, "win32", [seen(cli), seen(dated)], () => ({ ...ok(), ino: 8n })), "cli.log"); // trocado
    assert.equal(hardLinkRefused(home, "win32", [seen(cli), seen(dated)], () => { throw new Error("ENOENT"); }), "cli.log");
    // O log datado é conferido por conta própria: o cli.log certo não basta.
    const onlyDated = (bad: () => ReturnType<typeof ok>) => (p: string) => (p === dated ? bad() : ok());
    assert.equal(hardLinkRefused(home, "win32", [seen(cli), seen(dated)], onlyDated(() => { throw new Error("ENOENT"); })), "cli.log");
    assert.equal(hardLinkRefused(home, "win32", [seen(cli), seen(dated)], onlyDated(() => ({ ...ok(), ino: 8n }))), "cli.log");
    assert.equal(hardLinkRefused(home, "win32", [seen(cli), seen(dated), seen(join(dir, "log", "cli-2.log"))], ok), "cli.log"); // terceiro nome
  });

  it("macOS: retomada recusa hard link mesmo com os dois nomes no perfil", { skip: process.platform === "win32" }, () => {
    const env = fakeEnv();
    const dir = chainStateDir(tmp("duo-gs-proj-"), "c", env);
    const { home } = createPrivateHome(dir, env, "darwin");
    writeFileSync(join(home, "a.log"), "x");
    fs.linkSync(join(home, "a.log"), join(home, "b.log"));
    assert.throws(() => createPrivateHome(dir, env, "darwin"), /hard link em [ab]\.log/);
  });

  it("retomada recusa log do perfil com hard link para arquivo fora dele, mesmo com outro par interno", () => {
    const env = fakeEnv();
    const dir = chainStateDir(tmp("duo-gs-proj-"), "c", env);
    const { home } = createPrivateHome(dir, env, "win32");
    const cli = join(home, ".gemini", "antigravity-cli");
    mkdirSync(join(cli, "log"), { recursive: true });
    const outside = join(tmp("duo-gs-fora-"), "segredo.txt");
    writeFileSync(outside, "x");
    fs.linkSync(outside, join(cli, "cli.log"));
    fs.linkSync(outside, join(cli, "log", "cli-1.log")); // dois nomes dentro, um fora: nlink 3, só 2 vistos
    assert.throws(() => createPrivateHome(dir, env, "win32"), /hard link em cli(-1)?\.log/);
  });

  it("config.json do perfil retomado com hard link para fora é recusado", () => {
    const env = fakeEnv();
    const dir = chainStateDir(tmp("duo-gs-proj-"), "c", env);
    const outside = join(tmp("duo-gs-fora-"), "config.json");
    writeFileSync(outside, "{}");
    mkdirSync(join(dir, "home", ".gemini", "config"), { recursive: true });
    fs.linkSync(outside, join(dir, "home", ".gemini", "config", "config.json"));
    assert.throws(() => createPrivateHome(dir, env, "win32"), /config\.json não é arquivo comum/);
  });

  it("a identidade do lançador muda numa troca no mesmo inode que preserva o mtime", () => {
    const d = tmp("duo-gs-launch-");
    const bin = join(d, "agy");
    writeFileSync(bin, "versao-a\n");
    const fixed = new Date("2026-01-01T00:00:00Z"); // segundo inteiro: restaurável sem perda de precisão
    fs.utimesSync(bin, fixed, fixed);
    const mtimeBefore = fs.statSync(bin, { bigint: true }).mtimeNs;
    const before = launcherIdentity({ command: bin, prefixArgs: [] });
    const busy = Date.now() + 20; while (Date.now() < busy) { /* ctime precisa andar */ }
    writeFileSync(bin, "versao-b\n");
    fs.utimesSync(bin, fixed, fixed);
    assert.equal(fs.statSync(bin, { bigint: true }).mtimeNs, mtimeBefore);
    assert.notEqual(launcherIdentity({ command: bin, prefixArgs: [] }), before);
  });

  it("a identidade do lançador cobre o script mesmo depois de opções do node", () => {
    const d = tmp("duo-gs-launch-");
    const script = join(d, "agy.mjs");
    writeFileSync(script, "// v1\n");
    const l = { command: process.execPath, prefixArgs: ["--no-warnings", script] };
    const before = launcherIdentity(l);
    writeFileSync(script, "// v2 mais longo\n");
    assert.notEqual(launcherIdentity(l), before);
  });
});

describe("tentativas", () => {
  it("cleanup removes the attempt tmp", () => {
    const env = fakeEnv();
    const dir = chainStateDir(tmp("duo-gs-proj-"), "c", env);
    createPrivateHome(dir, env);
    const a = attemptTmpDir(dir);
    writeFileSync(join(a.path, "x"), "1");
    a.cleanup();
    assert.equal(existsSync(a.path), false);
  });

  // chmod só trava a remoção em POSIX sem root; no Windows a falha real (handle preso) fica para a bateria.
  it("removal that keeps failing (Windows EPERM on a held file) does not throw; the dir is left for the sweep", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
    const env = fakeEnv();
    const dir = chainStateDir(tmp("duo-gs-proj-"), "c", env);
    createPrivateHome(dir, env);
    const a = attemptTmpDir(dir);
    const locked = join(a.path, "locked");
    mkdirSync(locked);
    writeFileSync(join(locked, "x"), "1");
    fs.chmodSync(locked, 0o500); // arquivo que não sai: mesmo efeito do handle preso no Windows
    try {
      assert.doesNotThrow(() => a.cleanup());
      assert.equal(existsSync(a.path), true);
      writeFileSync(join(a.path, "attempt.json"), JSON.stringify({ bridgePid: 999999999, childPid: null }));
      let removed: string[] = [];
      assert.doesNotThrow(() => { removed = sweepStaleAttempts(dir); });
      assert.deepEqual(removed, []);
    } finally { if (existsSync(locked)) fs.chmodSync(locked, 0o700); }
    assert.deepEqual(sweepStaleAttempts(dir), [a.path]);
  });

  it("stale attempt dirs swept after SIGKILL; resumable conversation state stays", async () => {
    const env = fakeEnv();
    const dir = chainStateDir(tmp("duo-gs-proj-"), "c", env);
    const { home } = createPrivateHome(dir, env);
    mkdirSync(join(home, ".gemini", "antigravity-cli", "conversations"), { recursive: true });
    writeFileSync(join(home, ".gemini", "antigravity-cli", "conversations", "conv.pb"), "x");
    const mod = new URL("../src/state/gemini-state.js", import.meta.url).href;
    const child = spawn(process.execPath, ["--input-type=module", "-e", `const m = await import(${JSON.stringify(mod)}); const a = m.attemptTmpDir(${JSON.stringify(dir)}); console.log(a.path); setInterval(() => {}, 1000);`], { stdio: ["ignore", "pipe", "inherit"] });
    const path = await new Promise<string>((res) => child.stdout.once("data", (d: Buffer) => res(d.toString().trim())));
    assert.ok(existsSync(path));
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));
    assert.deepEqual(sweepStaleAttempts(dir), [path]);
    assert.equal(existsSync(path), false);
    assert.ok(existsSync(join(home, ".gemini", "antigravity-cli", "conversations", "conv.pb")));
  });

  it("attempt dir kept while the detached executor child survives the bridge", async () => {
    const env = fakeEnv();
    const dir = chainStateDir(tmp("duo-gs-proj-"), "c", env);
    createPrivateHome(dir, env);
    const a = attemptTmpDir(dir);
    const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { detached: true, stdio: "ignore" });
    a.setChildPid(sleeper.pid as number);
    // simula ponte morta reescrevendo o pid da ponte para um pid inexistente
    const meta = JSON.parse(readFileSync(join(a.path, "attempt.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(join(a.path, "attempt.json"), JSON.stringify({ ...meta, bridgePid: 2 ** 22 + 7 }));
    assert.deepEqual(sweepStaleAttempts(dir), []);
    sleeper.kill("SIGKILL");
    await new Promise((r) => sleeper.once("exit", r));
    assert.deepEqual(sweepStaleAttempts(dir), [a.path]);
  });
});

describe("prune", () => {
  function setupChains(env: NodeJS.ProcessEnv) {
    const project = tmp("duo-gs-proj-");
    mkdirSync(join(project, ".duo"));
    const dirsBy: Record<string, string> = {};
    for (const id of ["active", "resumable", "terminal"]) { const d = chainStateDir(project, id, env); createPrivateHome(d, env); dirsBy[id] = d; }
    // órfã: projeto que existe e não tem mais o .duo
    const gone = tmp("duo-gs-gone-");
    dirsBy.orphan = chainStateDir(gone, "orphan", env);
    createPrivateHome(dirsBy.orphan, env);
    return { project, dirsBy };
  }
  const classify = (_p: string, id: string): ChainClass => (id === "orphan" ? "orphan" : id as ChainClass);

  it("removes terminal and orphan, keeps resumable and active", () => {
    const env = fakeEnv();
    const { dirsBy } = setupChains(env);
    const removed = pruneGeminiStates({ classify }, env);
    assert.deepEqual(removed.sort(), [dirsBy.orphan, dirsBy.terminal].sort());
    assert.ok(existsSync(dirsBy.active as string) && existsSync(dirsBy.resumable as string));
    assert.equal(listGeminiStates(env).length, 2);
  });

  it("older-than removes old resumable chains but never an active one", () => {
    const env = fakeEnv();
    const { dirsBy } = setupChains(env);
    const old = new Date(Date.now() - 10 * 86400_000);
    for (const d of Object.values(dirsBy)) if (existsSync(d)) utimesSync(join(d, "owner.json"), old, old);
    const removed = pruneGeminiStates({ classify, olderThanDays: 0 }, env);
    assert.ok(removed.includes(dirsBy.resumable as string));
    assert.ok(!removed.includes(dirsBy.active as string));
    assert.ok(existsSync(dirsBy.active as string));
  });

  it("class rechecked under lock: a chain that becomes active between listing and deletion is kept", () => {
    const env = fakeEnv();
    const { dirsBy } = setupChains(env);
    let calls = 0;
    const flaky = (p: string, id: string): ChainClass => (id === "terminal" ? (calls++ === 0 ? "terminal" : "active") : classify(p, id));
    const removed = pruneGeminiStates({ classify: flaky }, env);
    assert.ok(!removed.includes(dirsBy.terminal as string));
    assert.ok(existsSync(dirsBy.terminal as string));
  });

  it("a project that cannot be read is never treated as gone: its chains are kept", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
    const env = fakeEnv();
    const { project, dirsBy } = setupChains(env);
    chmodSync(project, 0o000);
    let removed: string[];
    try { removed = pruneGeminiStates({ classify }, env); } finally { chmodSync(project, 0o755); }
    assert.deepEqual(removed, [dirsBy.orphan]);
    for (const id of ["active", "resumable", "terminal"]) assert.ok(existsSync(dirsBy[id] as string), id);
  });

  it("a project root that is gone (deleted or on an unmounted volume) keeps its chain until --older-than", () => {
    const env = fakeEnv();
    const missing = tmp("duo-gs-unmounted-");
    const dir = chainStateDir(missing, "resumable", env);
    createPrivateHome(dir, env);
    rmSync(missing, { recursive: true, force: true });
    assert.deepEqual(pruneGeminiStates({ classify: () => "orphan" }, env), []);
    assert.ok(existsSync(dir));
    assert.deepEqual(pruneGeminiStates({ classify: () => "orphan", olderThanDays: 0 }, env), [dir]);
  });

  it("a .duo that is a link to an unavailable target keeps its chain until --older-than", { skip: process.platform === "win32" }, () => {
    const env = fakeEnv();
    const project = tmp("duo-gs-linked-");
    const target = tmp("duo-gs-volume-");
    symlinkSync(target, join(project, ".duo"));
    const dir = chainStateDir(project, "resumable", env);
    createPrivateHome(dir, env);
    rmSync(target, { recursive: true, force: true });
    assert.deepEqual(pruneGeminiStates({ classify: () => "orphan" }, env), []);
    assert.ok(existsSync(dir));
    assert.deepEqual(pruneGeminiStates({ classify: () => "orphan", olderThanDays: 0 }, env), [dir]);
  });

  it("a .duo/runs that is a link to an unavailable target keeps its chain until --older-than", { skip: process.platform === "win32" }, () => {
    const env = fakeEnv();
    const project = tmp("duo-gs-runs-linked-");
    const target = tmp("duo-gs-runs-volume-");
    mkdirSync(join(project, ".duo"));
    symlinkSync(target, join(project, ".duo", "runs"));
    const dir = chainStateDir(project, "resumable", env);
    createPrivateHome(dir, env);
    rmSync(target, { recursive: true, force: true });
    assert.deepEqual(pruneGeminiStates({ classify: () => "orphan" }, env), []);
    assert.ok(existsSync(dir));
    assert.deepEqual(pruneGeminiStates({ classify: () => "orphan", olderThanDays: 0 }, env), [dir]);
  });

  it("a chain whose recorded executor child is alive counts as active", () => {
    const env = fakeEnv();
    const { dirsBy } = setupChains(env);
    const a = attemptTmpDir(dirsBy.terminal as string);
    const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { detached: true, stdio: "ignore" });
    a.setChildPid(sleeper.pid as number);
    const removed = pruneGeminiStates({ classify, olderThanDays: 0 }, env);
    process.kill(sleeper.pid as number, "SIGKILL");
    assert.ok(!removed.includes(dirsBy.terminal as string));
  });
});

describe("prune validado", () => {
  it("older-than counts from the last use, not from creation", async () => {
    const { claimChainState } = await import("../src/state/gemini-state.js");
    const env = fakeEnv();
    const project = tmp("duo-gs-proj-");
    mkdirSync(join(project, ".duo"));
    const d = chainStateDir(project, "r1", env);
    const old = new Date(Date.now() - 10 * 86400_000);
    utimesSync(join(d, "owner.json"), old, old);
    claimChainState(d)();
    const removed = pruneGeminiStates({ classify: () => "resumable", olderThanDays: 5 }, env);
    assert.deepEqual(removed, []);
    assert.ok(existsSync(d));
  });
  it("prune never deletes a chain dir that is a symlink or sits under a foreign hash", () => {
    const env = fakeEnv();
    const project = tmp("duo-gs-proj-");
    mkdirSync(join(project, ".duo"));
    const real = chainStateDir(project, "c1", env);
    const victim = tmp("duo-gs-victim-");
    writeFileSync(join(victim, "keep.txt"), "x");
    // Diretório de hash alheio com owner.json apontando para este projeto.
    const foreign = join(geminiStateRoot(env), "aaaaaaaaaaaa", "c9");
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "owner.json"), JSON.stringify({ projectRoot: project, chainId: "c9" }));
    // Link no lugar de uma cadeia, com owner.json válido do lado de fora.
    writeFileSync(join(victim, "owner.json"), JSON.stringify({ projectRoot: project, chainId: "c2" }));
    symlinkSync(victim, join(real, "..", "c2"), dirLinkType);
    const removed = pruneGeminiStates({ classify: () => "terminal" }, env);
    assert.ok(existsSync(join(victim, "keep.txt")), "alvo do link intacto");
    assert.ok(existsSync(foreign), "hash alheio intacto");
    assert.ok(removed.includes(real));
  });
});

describe("pasta do projeto redirecionada", () => {
  it("a symlinked project-hash dir never lets removal reach the relocated tree", async () => {
    const { removeChainStateSafe, projectStateDir } = await import("../src/state/gemini-state.js");
    const env = fakeEnv();
    const project = tmp("duo-gs-proj-");
    const dir = chainStateDir(project, "c1", env);
    const projDir = projectStateDir(project, env);
    const relocated = tmp("duo-gs-reloc-");
    // Move a árvore para fora e deixa um link no lugar da pasta do projeto.
    fs.cpSync(projDir, join(relocated, "p"), { recursive: true });
    rmSync(projDir, { recursive: true, force: true });
    symlinkSync(join(relocated, "p"), projDir, dirLinkType);
    assert.equal(removeChainStateSafe(dir, project, "c1", env), false);
    assert.ok(existsSync(join(relocated, "p", "c1", "owner.json")));
  });
});

describe("remoção validada", () => {
  it("removeChainStateSafe deletes only the expected chain path of this project", async () => {
    const { removeChainStateSafe } = await import("../src/state/gemini-state.js");
    const env = fakeEnv();
    const project = tmp("duo-gs-proj-");
    const dir = chainStateDir(project, "c1", env);
    const other = chainStateDir(project, "c2", env);
    const victim = tmp("duo-gs-victim-");
    assert.equal(removeChainStateSafe(victim, project, "c1", env), false);
    assert.ok(existsSync(victim));
    assert.equal(removeChainStateSafe(other, project, "c1", env), false, "outra cadeia do mesmo projeto");
    assert.ok(existsSync(other));
    assert.equal(removeChainStateSafe(dir, tmp("duo-gs-other-"), "c1", env), false);
    assert.equal(removeChainStateSafe(dir, project, "c1", env), true);
    assert.equal(existsSync(dir), false);
  });

  it("a live claim keeps the state from prune and from safe removal", async () => {
    const { claimChainState, removeChainStateSafe } = await import("../src/state/gemini-state.js");
    const env = fakeEnv();
    const project = tmp("duo-gs-proj-");
    mkdirSync(join(project, ".duo"));
    const dir = chainStateDir(project, "c1", env);
    const release = claimChainState(dir);
    assert.deepEqual(pruneGeminiStates({ classify: () => "terminal" }, env), []);
    assert.equal(removeChainStateSafe(dir, project, "c1", env), false);
    release();
    assert.deepEqual(pruneGeminiStates({ classify: () => "terminal" }, env), [dir]);
  });
});

describe("HOME privado concorrente", () => {
  it("parallel processes setting up the same chain never fail", async () => {
    const env = fakeEnv();
    const project = tmp("duo-gs-proj-");
    const mod = join(process.cwd(), "dist", "src", "state", "gemini-state.js");
    const code = `import(${JSON.stringify(pathToFileURL(mod).href)}).then((m) => { const d = m.chainStateDir(${JSON.stringify(project)}, "c1", process.env); m.createPrivateHome(d, process.env); })`;
    const runs = await Promise.all(Array.from({ length: 8 }, () => new Promise<number>((res) => {
      const c = spawn(process.execPath, ["-e", code], { env: { ...env, PATH: process.env.PATH }, stdio: "ignore" });
      c.on("exit", (code) => res(code ?? 1));
    })));
    assert.deepEqual(runs, Array(8).fill(0));
  });
});

describe("HOME privado idempotente", () => {
  it("resume refuses a Library/Keychains link that points somewhere else", { skip: process.platform === "win32" }, () => {
    const env = fakeEnv();
    const dir = chainStateDir(tmp("duo-gs-proj-"), "c", env);
    const { home } = createPrivateHome(dir, env);
    const kc = join(home, "Library", "Keychains");
    rmSync(kc);
    symlinkSync(tmp("duo-gs-other-kc-"), kc);
    assert.throws(() => createPrivateHome(dir, env), /Keychains não aponta/);
  });

  it("createPrivateHome twice works when the real Keychains does not exist (dangling link)", { skip: process.platform === "win32" }, () => {
    const home = tmp("duo-gs-nohome-");
    const env = { HOME: home, LOCALAPPDATA: join(home, "AppData", "Local") };
    const dir = chainStateDir(tmp("duo-gs-proj-"), "c", env);
    createPrivateHome(dir, env);
    assert.doesNotThrow(() => createPrivateHome(dir, env));
  });
});

describe("trava e caminhos da cadeia", () => {
  it("invalid chain ids are refused and never resolve outside the project dir", async () => {
    const { chainStatePath, removeChainStateSafe } = await import("../src/state/gemini-state.js");
    const env = fakeEnv();
    const project = tmp("duo-gs-proj-");
    assert.throws(() => chainStatePath(project, "../x", env));
    assert.throws(() => chainStatePath(project, "a/b", env));
    assert.equal(removeChainStateSafe(tmp("duo-gs-victim-"), project, "../..", env), false);
  });
  it("an abandoned empty chain lock (sibling file) is recovered", async () => {
    const { claimChainState } = await import("../src/state/gemini-state.js");
    const env = fakeEnv();
    const dir = chainStateDir(tmp("duo-gs-proj-"), "c", env);
    writeFileSync(`${dir}.lock`, "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${dir}.lock`, old, old); // ilegível e velho (>10 s): o withFileLock recupera
    const release = claimChainState(dir);
    release();
  });
});

for (const kind of ["hard", "symlink"] as const) {
  it(`F2: claim substitui last-used e inuse como ${kind} link`, kind === "symlink" ? requiresSymlink : {}, (t) => {
    const dir = chainStateDir(tmp("duo-claim-project-"), "c", fakeEnv());
    const sentinel = join(tmp("duo-claim-"), "original");
    writeFileSync(sentinel, "original");
    const crypto: typeof import("node:crypto") = createRequire(import.meta.url)("node:crypto");
    const bytes = crypto.randomBytes;
    const mock = t.mock.method(crypto, "randomBytes", (n: number) => n === 4 ? Buffer.alloc(4) : bytes(n));
    syncBuiltinESMExports();
    try {
      const claim = join(dir, `inuse-${process.pid}-00000000.json`), used = join(dir, "last-used");
      for (const marker of [claim, used]) {
        if (kind === "hard") linkSync(sentinel, marker); else symlinkSync(sentinel, marker, "file");
      }
      const release = claimChainState(dir);
      assert.equal(readFileSync(sentinel, "utf8"), "original");
      assert.equal(JSON.parse(readFileSync(claim, "utf8")).pid, process.pid);
      assert.ok(Number.isFinite(Date.parse(readFileSync(used, "utf8").trim())));
      release();
      assert.equal(existsSync(claim), false);
    } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  });
}
