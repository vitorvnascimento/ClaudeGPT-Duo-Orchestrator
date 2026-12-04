import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  cacheIsStale,
  checkForUpdatesInBackground,
  compareVersions,
  currentVersion,
  fetchLatestRelease,
  installerEnv,
  installProblem,
  globalPrefix,
  launcherOwnedBy,
  npmCommand,
  parseLatestRelease,
  releaseUpdateCheck,
  reserveUpdateCheck,
  readUpdateCache,
  refreshUpdateCache,
  updateCachePath,
  updateCheckDisabled,
  updateNotice,
  updatePlan,
} from "../src/update.js";
import { CLI } from "./helpers.js";

const REPO = "https://github.com/vitorvnascimento/ClaudeGPT-Duo-Orchestrator";
const release = (version: string, extra: Record<string, unknown> = {}) => ({
  tag_name: `v${version}`,
  draft: false,
  prerelease: false,
  body: "\u001b[31mtexto livre nunca exibido\u001b[0m",
  assets: [{ browser_download_url: `${REPO}/releases/download/v${version}/duo-orchestrator-${version}.tgz` }],
  ...extra,
});

function tempEnv(): { env: NodeJS.ProcessEnv; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "duo-update-"));
  return { dir, env: { HOME: dir, XDG_CACHE_HOME: join(dir, "cache"), PATH: process.env.PATH } };
}

describe("aviso de nova versão", () => {
  it("compara versões numericamente", () => {
    assert.equal(compareVersions("0.10.0", "0.9.9"), 1);
    assert.equal(compareVersions("0.2.0", "0.2.0"), 0);
    assert.equal(compareVersions("1.0.0", "1.0.1"), -1);
    assert.equal(compareVersions("lixo", "1.0.0"), 0);
  });

  it("aceita só release estável deste repositório com o .tgz esperado", () => {
    assert.deepEqual(parseLatestRelease(release("0.3.0")), {
      version: "0.3.0",
      tarballUrl: `${REPO}/releases/download/v0.3.0/duo-orchestrator-0.3.0.tgz`,
      pageUrl: `${REPO}/releases/tag/v0.3.0`,
    });
    assert.equal(parseLatestRelease(release("0.3.0", { prerelease: true })), null);
    assert.equal(parseLatestRelease(release("0.3.0", { draft: true })), null);
    assert.equal(parseLatestRelease(release("0.3.0", { tag_name: "v0.3" })), null);
    assert.equal(parseLatestRelease(release("0.3.0", { tag_name: "v0.3.0\u001b[31m" })), null);
    assert.equal(parseLatestRelease(release("0.3.0", { assets: [{ browser_download_url: "https://evil.example/duo-orchestrator-0.3.0.tgz" }] })), null);
    assert.equal(parseLatestRelease(release("0.3.0", { assets: [] })), null);
    // Nome antigo do repositório (mesmo dono) continua aceito; outro dono, outro arquivo ou traversal, não.
    const old = "https://github.com/vitorvnascimento/duo-orchestrator/releases/download/v0.3.0/duo-orchestrator-0.3.0.tgz";
    assert.equal(parseLatestRelease(release("0.3.0", { assets: [{ browser_download_url: old }] }))?.pageUrl, "https://github.com/vitorvnascimento/duo-orchestrator/releases/tag/v0.3.0");
    for (const bad of [
      "https://github.com/outro-dono/ClaudeGPT-Duo-Orchestrator/releases/download/v0.3.0/duo-orchestrator-0.3.0.tgz",
      `${REPO}/releases/download/v0.3.0/duo-orchestrator-0.3.1.tgz`,
      `${REPO}/releases/download/v0.2.0/duo-orchestrator-0.3.0.tgz`,
      "https://github.com/vitorvnascimento/../releases/download/v0.3.0/duo-orchestrator-0.3.0.tgz",
      "https://github.com/vitorvnascimento/x/releases/download/v0.3.0/duo-orchestrator-0.3.0.tgz?a=1",
      "https://github.com.evil.example/vitorvnascimento/x/releases/download/v0.3.0/duo-orchestrator-0.3.0.tgz",
      "http://github.com/vitorvnascimento/x/releases/download/v0.3.0/duo-orchestrator-0.3.0.tgz",
    ]) assert.equal(parseLatestRelease(release("0.3.0", { assets: [{ browser_download_url: bad }] })), null, bad);
    assert.equal(parseLatestRelease(null), null);
  });

  it("a consulta não envia credenciais, mesmo com tokens no ambiente", async () => {
    const saved = { GITHUB_TOKEN: process.env.GITHUB_TOKEN, GH_TOKEN: process.env.GH_TOKEN };
    process.env.GITHUB_TOKEN = "ghp_nao_pode_sair_daqui_0000000000";
    process.env.GH_TOKEN = "gho_nao_pode_sair_daqui_0000000000";
    try {
      const calls: { url: string; init: { headers: Record<string, string>; redirect: string } }[] = [];
      const latest = await fetchLatestRelease(async (url, init) => {
        calls.push({ url, init });
        return { ok: true, status: 200, json: async () => release("0.3.0") };
      });
      assert.equal(latest?.version, "0.3.0");
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.url, "https://api.github.com/repositories/1389886707/releases/latest", "consulta pelo ID: renomear o repositório não quebra o aviso");
      assert.deepEqual(Object.keys(calls[0]?.init.headers ?? {}).sort(), ["Accept", "User-Agent"]);
      assert.equal(calls[0]?.init.redirect, "error");
      assert.ok(!JSON.stringify(calls).includes("nao_pode_sair"));
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("falha de rede grava a tentativa e preserva o último resultado conhecido", async () => {
    const { env, dir } = tempEnv();
    try {
      const ok = await refreshUpdateCache(env, async () => ({ ok: true, status: 200, json: async () => release("0.3.0") }), Date.parse("2026-10-01T00:00:00Z"));
      assert.equal(ok.latest?.version, "0.3.0");
      const failed = await refreshUpdateCache(env, async () => { throw new Error("offline"); }, Date.parse("2026-10-02T00:00:00Z"));
      assert.equal(failed.ok, false);
      assert.equal(failed.latest?.version, "0.3.0");
      assert.equal(cacheIsStale(failed, Date.parse("2026-10-02T23:00:00Z")), false, "falha também espera 24 h");
      assert.equal(cacheIsStale(failed, Date.parse("2026-10-03T00:00:00Z")), true);
      assert.equal(cacheIsStale(ok, Date.parse("2026-10-01T23:59:00Z")), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falha tardia não apaga o sucesso de uma consulta concorrente", async () => {
    const { env, dir } = tempEnv();
    try {
      const now = Date.parse("2026-10-01T00:00:00Z");
      let failLate!: () => void;
      const slow = refreshUpdateCache(env, () => new Promise((_, reject) => { failLate = () => reject(new Error("offline")); }), now);
      await refreshUpdateCache(env, async () => ({ ok: true, status: 200, json: async () => release("9.9.9") }), now + 1000);
      failLate();
      await slow;
      const notWritten = await refreshUpdateCache(env, async () => { throw new Error("offline"); }, now + 2000, false);
      assert.equal(notWritten.ok, true, "sem reserva devolve o resultado conhecido");
      assert.equal(readUpdateCache(env)?.latest?.version, "9.9.9");
      assert.equal(readUpdateCache(env)?.ok, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("só um processo por vez reserva a consulta; reserva órfã expira", () => {
    const { env, dir } = tempEnv();
    try {
      const now = Date.now();
      assert.equal(reserveUpdateCheck(env, now), true);
      assert.equal(reserveUpdateCheck(env, now), false);
      assert.equal(reserveUpdateCheck(env, now + 11 * 60 * 1000), true, "reserva de processo morto é retomada");
      releaseUpdateCheck(env);
      assert.equal(reserveUpdateCheck(env, now), true);
      releaseUpdateCheck(env);
      // Cache recém-atualizado por outro processo entre a leitura e a reserva: não dispara consulta.
      writeFileSync(updateCachePath(env), JSON.stringify({ checkedAt: new Date(now).toISOString(), ok: true, latest: null }));
      checkForUpdatesInBackground({ ...env, PATH: "/nonexistent" }, () => {});
      assert.equal(reserveUpdateCheck(env, now), true, "reserva liberada, nenhum trabalhador ficou com ela");
      releaseUpdateCheck(env);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("cache substituído por FIFO não trava o comando", { skip: process.platform === "win32" }, () => {
    const { env, dir } = tempEnv();
    try {
      mkdirSync(join(updateCachePath(env), ".."), { recursive: true });
      assert.equal(spawnSync("mkfifo", [updateCachePath(env)]).status, 0);
      const started = Date.now();
      assert.equal(readUpdateCache(env), null);
      assert.equal(reserveUpdateCheck(env), true, "reserva prévia: o teste não dispara consulta real");
      let written = "";
      checkForUpdatesInBackground({ ...env, PATH: "/nonexistent" }, (x) => { written += x; });
      assert.equal(written, "");
      assert.ok(Date.now() - started < 1000);
    } finally {
      releaseUpdateCheck(env);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("o instalador de duo update --apply não recebe tokens nem proxies do shell", () => {
    const env = installerEnv({ PATH: "/bin", HOME: "/h", GITHUB_TOKEN: "ghp_x", GH_TOKEN: "x", NPM_TOKEN: "x", OPENAI_API_KEY: "x", ANTHROPIC_API_KEY: "x", HTTPS_PROXY: "http://u:p@proxy", npm_config__authToken: "x" });
    assert.deepEqual(env, { PATH: "/bin", HOME: "/h" });
    const main = readFileSync(join(CLI, "..", "main.js"), "utf8");
    assert.match(main, /env: installerEnv\(\)/);
  });

  it("npm sem shell: direto fora do Windows; no Windows pelo npm-cli.js do próprio Node, ou nenhum", () => {
    assert.deepEqual(npmCommand("darwin", "/usr/bin/node", () => false), { cmd: "npm", prefix: [] });
    const node = "C:\\Program Files\\nodejs\\node.exe", cli = "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js";
    const seen: string[] = [];
    assert.deepEqual(npmCommand("win32", node, (p) => { seen.push(p); return true; }), { cmd: node, prefix: [cli] });
    assert.deepEqual(seen, [cli]);
    assert.equal(npmCommand("win32", node, () => false), null);
  });

  it("prefixo global vem do caminho da instalação ativa e do lançador dela; clone, link, layout estranho ou dependência de projeto dão null", () => {
    const yes = () => true, no = () => false;
    assert.equal(globalPrefix("C:\\Users\\V A\\AppData\\Roaming\\npm\\node_modules\\duo-orchestrator\\", "win32", yes), "C:\\Users\\V A\\AppData\\Roaming\\npm");
    assert.equal(globalPrefix("C:\\npm\\Node_Modules\\Duo-Orchestrator", "win32", yes), "C:\\npm");
    assert.equal(globalPrefix("C:\\work\\app\\node_modules\\duo-orchestrator", "win32", no), null);
    assert.equal(globalPrefix("/opt/homebrew/lib/node_modules/duo-orchestrator/", "darwin", yes), "/opt/homebrew");
    assert.equal(globalPrefix("/home/v/.nvm/versions/node/v24.1.0/lib/node_modules/duo-orchestrator", "linux", yes), "/home/v/.nvm/versions/node/v24.1.0");
    assert.equal(globalPrefix("/opt/homebrew/lib/node_modules/duo-orchestrator", "darwin", no), null);
    assert.equal(globalPrefix("/Users/v/src/duo-orchestrator/", "darwin", yes), null);
    assert.equal(globalPrefix("/x/node_modules/duo-orchestrator", "darwin", yes), null);
    assert.equal(globalPrefix("C:\\src\\duo-orchestrator", "win32", yes), null);
  });

  it("lançador global: só conta o duo do prefixo que leva a este pacote", () => {
    const dir = mkdtempSync(join(tmpdir(), "duo-prefix-"));
    try {
      const pkg = join(dir, "lib", "node_modules", "duo-orchestrator");
      mkdirSync(join(pkg, "dist", "src", "cli"), { recursive: true });
      writeFileSync(join(pkg, "dist", "src", "cli", "main.js"), "");
      if (process.platform === "win32") {
        const local = join(dir, "node_modules", "duo-orchestrator");
        mkdirSync(join(local, "dist", "src", "cli"), { recursive: true });
        assert.equal(launcherOwnedBy(dir, local, "win32"), false);
        writeFileSync(join(dir, "duo.cmd"), '"%_prog%" "%dp0%\\node_modules\\other\\cli.js" %*');
        assert.equal(launcherOwnedBy(dir, local, "win32"), false);
        writeFileSync(join(dir, "duo.cmd"), '"%_prog%" "D:\\tools\\node_modules\\duo-orchestrator\\dist\\src\\cli\\main.js" %*');
        assert.equal(launcherOwnedBy(dir, local, "win32"), false);
        writeFileSync(join(dir, "duo.cmd"), '"%_prog%" "%dp0%\\node_modules\\duo-orchestrator\\dist\\src\\cli\\main.js" %*');
        assert.equal(launcherOwnedBy(dir, local, "win32"), false, "shim sem o main.js de destino");
        writeFileSync(join(local, "dist", "src", "cli", "main.js"), "");
        assert.equal(launcherOwnedBy(dir, local, "win32"), true);
        assert.equal(launcherOwnedBy(dir, pkg, "win32"), false);
      } else {
        assert.equal(launcherOwnedBy(dir, pkg, process.platform), false);
        mkdirSync(join(dir, "bin"));
        writeFileSync(join(dir, "other.js"), "");
        symlinkSync(join(dir, "other.js"), join(dir, "bin", "duo"));
        assert.equal(launcherOwnedBy(dir, pkg, process.platform), false);
        rmSync(join(dir, "bin", "duo"));
        symlinkSync("../lib/node_modules/duo-orchestrator/dist/src/cli/main.js", join(dir, "bin", "duo"));
        assert.equal(launcherOwnedBy(dir, pkg, process.platform), true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("plano do update: só instala com --apply, npm sem shell e prefixo confirmado", () => {
    const url = `${REPO}/releases/download/v9.9.9/duo-orchestrator-9.9.9.tgz`;
    const node = "C:\\nodejs\\node.exe", cli = "C:\\nodejs\\node_modules\\npm\\bin\\npm-cli.js", pre = "C:\\Users\\V A\\AppData\\Roaming\\npm";
    const win = updatePlan(true, { cmd: node, prefix: [cli] }, pre, url, "win32");
    assert.deepEqual(win.run, { cmd: node, args: [cli, "install", "-g", "--ignore-scripts", "--prefix", pre, url] });
    assert.equal(win.manual, `npm install -g --ignore-scripts --prefix '${pre}' ${url}`);
    assert.equal(updatePlan(false, { cmd: node, prefix: [cli] }, pre, url).run, null);
    assert.equal(updatePlan(true, null, pre, url).run, null);
    const noPrefix = updatePlan(true, { cmd: "npm", prefix: [] }, null, url);
    assert.equal(noPrefix.run, null);
    assert.equal(noPrefix.manual, `npm install -g --ignore-scripts ${url}`);
    assert.equal(updatePlan(true, null, "C:\\Tools\\R&D", url, "win32").manual, `npm install -g --ignore-scripts --prefix 'C:\\Tools\\R&D' ${url}`);
    assert.equal(updatePlan(true, null, "C:\\a\\$team\\%TEMP%\\it's", url, "win32").manual, `npm install -g --ignore-scripts --prefix 'C:\\a\\$team\\%TEMP%\\it''s' ${url}`);
    assert.equal(updatePlan(true, null, "C:\\Users\\O\u2019Brien\\npm", url, "win32").manual, `npm install -g --ignore-scripts --prefix 'C:\\Users\\O\u2019\u2019Brien\\npm' ${url}`);
    assert.equal(updatePlan(true, null, "/opt/team\\tools", url, "darwin").manual, `npm install -g --ignore-scripts --prefix '/opt/team\\tools' ${url}`);
    assert.equal(updatePlan(true, null, "/opt/it's $HOME", url, "darwin").manual, `npm install -g --ignore-scripts --prefix '/opt/it'\\''s $HOME' ${url}`);
  });

  it("depois do npm: exige a versão pedida e o lançador do mesmo prefixo", () => {
    assert.equal(installProblem("9.9.9", "/p", () => "9.9.9", () => "/p"), null);
    assert.match(installProblem("9.9.9", "/p", () => "0.6.2", () => "/p") ?? "", /continua 0\.6\.2.*dry-run/);
    assert.match(installProblem("9.9.9", "/p", () => "9.9.9", () => null) ?? "", /não aponta para ela.*bin-links/);
  });

  it("duo update recusa valor em --apply antes de consultar a rede", () => {
    const r = spawnSync(process.execPath, [CLI, "update", "--apply=true"], { env: { ...process.env, DUO_NO_UPDATE_CHECK: "1" }, encoding: "utf8" });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /--apply não aceita valor/);
    const pos = spawnSync(process.execPath, [CLI, "update", "--apply", "false"], { env: { ...process.env, DUO_NO_UPDATE_CHECK: "1" }, encoding: "utf8" });
    assert.notEqual(pos.status, 0);
    assert.match(pos.stderr, /duo update não aceita argumentos posicionais/);
    for (const extra of ["--json", "--quiet"]) {
      const c = spawnSync(process.execPath, [CLI, "update", "--apply", extra], { env: { ...process.env, DUO_NO_UPDATE_CHECK: "1" }, encoding: "utf8" });
      assert.notEqual(c.status, 0);
      assert.match(c.stderr, /--apply não combina com --json nem --quiet/);
    }
  });

  it("cache adulterado com URL de outro domínio é descartado", () => {
    const { env, dir } = tempEnv();
    try {
      mkdirSync(join(updateCachePath(env), ".."), { recursive: true });
      writeFileSync(updateCachePath(env), JSON.stringify({ checkedAt: new Date().toISOString(), ok: true, latest: { version: "9.9.9", tarballUrl: "https://evil.example/x.tgz", pageUrl: "x" } }));
      assert.equal(readUpdateCache(env)?.latest, null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("avisa só quando a release é mais nova que a instalada", () => {
    const cache = (v: string) => ({ checkedAt: new Date().toISOString(), ok: true, latest: parseLatestRelease(release(v)) });
    assert.match(updateNotice(cache("9.9.9"), "0.2.0") ?? "", /nova versão 9\.9\.9.*instalada: 0\.2\.0/);
    assert.equal(updateNotice(cache("0.2.0"), "0.2.0"), null);
    assert.equal(updateNotice(cache("0.1.0"), "0.2.0"), null);
    assert.equal(updateNotice(null, "0.2.0"), null);
  });

  it("nunca consulta dentro de executor, CI, sandbox do Codex ou com DUO_NO_UPDATE_CHECK=1", () => {
    assert.equal(updateCheckDisabled({}), false);
    for (const env of [{ DUO_DEPTH: "1" }, { CI: "true" }, { CODEX_SANDBOX: "seatbelt" }, { DUO_NO_UPDATE_CHECK: "1" }]) assert.equal(updateCheckDisabled(env), true);
    let written = "";
    checkForUpdatesInBackground({ DUO_DEPTH: "1" }, (s) => { written += s; });
    assert.equal(written, "");
  });

  it("CLI mostra o aviso no stderr (stdout --json intacto) a partir de um cache recente", () => {
    const { env, dir } = tempEnv();
    try {
      mkdirSync(join(updateCachePath(env), ".."), { recursive: true });
      const latest = parseLatestRelease(release("9.9.9"));
      writeFileSync(updateCachePath(env), JSON.stringify({ checkedAt: new Date().toISOString(), ok: true, latest }));
      const r = spawnSync(process.execPath, [CLI, "quota", "show", "--json"], { cwd: dir, env: { ...env, DUO_NO_UPDATE_CHECK: "", CI: "", CODEX_SANDBOX: "" }, encoding: "utf8" });
      assert.match(r.stderr, /nova versão 9\.9\.9/);
      assert.doesNotMatch(r.stdout, /nova versão/);
      assert.equal(JSON.parse(readFileSync(updateCachePath(env), "utf8")).latest.version, "9.9.9");
      assert.ok(currentVersion());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
