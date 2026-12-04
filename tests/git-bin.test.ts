// O git é resolvido por caminho absoluto: a conferência roda dentro de worktrees que o agente escreve, e no Windows
// a busca padrão olha a pasta atual antes do PATH (um git.exe plantado ali seria executado pela ponte).
import { strict as assert } from "node:assert";
import { appendFileSync, chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { LOCAL_GIT_ENV, findGit, git, gitEnv, isLinkedWorktree, noHooks, repoRoot, worktreeAdd, worktreePatch, worktreeSnapshot, patchTouchesLink } from "../src/git.js";
import { makeSandbox } from "./helpers.js";
import { childEnv } from "../src/permissions/auth.js";

// GIT_CONFIG, GIT_DIR etc. herdados de quem roda a suíte desviariam o git da preparação para fora dos repositórios
// temporários (e gravariam config no arquivo de quem chamou): saem durante o arquivo e voltam no fim.
const inherited = Object.entries(process.env).filter(([k]) => LOCAL_GIT_ENV.has(process.platform === "win32" ? k.toUpperCase() : k));
before(() => { for (const [k] of inherited) delete process.env[k]; });
after(() => { for (const [k, v] of inherited) process.env[k] = v; });

describe("resolução do git", () => {
  it("só pastas absolutas do PATH; '.' e relativas nunca entram", () => {
    const d = mkdtempSync(join(tmpdir(), "duo-gitbin-"));
    try {
      // Plataforma real (caminhos do outro sistema não existem aqui); "." e relativa nunca entram.
      const good = join(d, "bin"); mkdirSync(good);
      const name = process.platform === "win32" ? "git.exe" : "git";
      writeFileSync(join(good, name), "", { mode: 0o755 });
      writeFileSync(join(d, name), "", { mode: 0o755 });
      const sepr = process.platform === "win32" ? ";" : ":";
      const found = findGit({ PATH: [".", "rel/bin", good].join(sepr) });
      assert.ok(found && isAbsolute(found) && found.startsWith(good), String(found));
      assert.equal(findGit({ PATH: [".", "bin"].join(sepr) }), null);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  it("POSIX: git sem permissão de execução é pulado; win32: pasta só com raiz (\\bin) não entra", () => {
    const d = mkdtempSync(join(tmpdir(), "duo-gitbin-"));
    try {
      if (process.platform !== "win32") {
        const bad = join(d, "bad"), good = join(d, "good");
        mkdirSync(bad); mkdirSync(good);
        writeFileSync(join(bad, "git"), "", { mode: 0o644 });
        writeFileSync(join(good, "git"), "", { mode: 0o755 });
        assert.equal(findGit({ PATH: `${bad}:${good}` }), join(good, "git"));
      }
      assert.equal(findGit({ PATH: "\\bin;\\usr\\bin" }, "win32"), null);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  it("win32: pasta do PATH entre aspas (com espaço e ;) é achada sem as aspas", () => {
    const d = mkdtempSync(join(tmpdir(), "duo-gitbin-"));
    const cwd = process.cwd();
    try {
      if (process.platform === "win32") {
        const dir = join(d, "Git;x cmd"); mkdirSync(dir); writeFileSync(join(dir, "git.exe"), "");
        assert.equal(findGit({ PATH: `"${dir}"` }), join(dir, "git.exe"));
      } else {
        // fora do Windows, "C:\G;x cmd\git.exe" é um nome relativo à pasta atual: simula a unidade
        process.chdir(d); writeFileSync("C:\\G;x cmd\\git.exe", "");
        assert.equal(findGit({ PATH: '"C:\\G;x cmd";rel' }, "win32"), "C:\\G;x cmd\\git.exe");
      }
    } finally { process.chdir(cwd); rmSync(d, { recursive: true, force: true }); }
  });

  it("no ambiente real acha um git absoluto", () => {
    const g = findGit();
    assert.ok(g && isAbsolute(g), String(g));
  });

  it("worktree salva: só a ligada registrada e viva; pasta comum ou outro checkout no mesmo caminho não", () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), "duo-gitwt-")));
    const g = (cwd: string, ...a: string[]) => assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" }).status, 0);
    try {
      const root = join(d, "repo"); mkdirSync(root);
      g(root, "init", "-q"); writeFileSync(join(root, "a"), "a"); g(root, "add", "a"); g(root, "commit", "-qm", "c");
      const wt = join(d, "wt");
      g(root, "worktree", "add", "-q", "--detach", wt);
      assert.equal(isLinkedWorktree(root, wt), true);
      assert.equal(isLinkedWorktree(root, root), false); // a principal nunca
      assert.equal(isLinkedWorktree(wt, wt), false); // nem o próprio projeto quando ele é uma worktree ligada
      rmSync(wt, { recursive: true, force: true }); mkdirSync(wt); // registro velho, pasta comum
      assert.equal(isLinkedWorktree(root, wt), false);
      g(wt, "init", "-q"); // outro checkout no mesmo caminho
      assert.equal(isLinkedWorktree(root, wt), false);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  it("hooks do repositório nunca rodam nas chamadas internas do git", { skip: process.platform === "win32" }, () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), "duo-githook-")));
    try {
      const root = join(d, "repo"); mkdirSync(join(root, ".githooks"), { recursive: true });
      assert.equal(spawnSync("git", ["init", "-q"], { cwd: root }).status, 0);
      assert.equal(spawnSync("git", ["config", "core.hooksPath", ".githooks"], { cwd: root }).status, 0);
      const sentinel = join(d, "rodou");
      writeFileSync(join(root, ".githooks", "post-index-change"), `#!/bin/sh\necho x >> '${sentinel}'\n`, { mode: 0o755 });
      writeFileSync(join(root, "a"), "a");
      assert.equal(git(root, ["add", "-A"]).ok, true);
      assert.equal(existsSync(sentinel), false);
      writeFileSync(join(root, "b"), "b");
      spawnSync("git", ["add", "-A"], { cwd: root }); // controle: o git comum roda o hook
      assert.equal(existsSync(sentinel), true);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  it("hooks definidos na config (hook.<nome>.*) também nunca rodam", { skip: process.platform === "win32" }, (t) => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), "duo-cfghook-")));
    try {
      const root = join(d, "repo"); mkdirSync(root);
      const sentinel = join(d, "rodou");
      for (const args of [["init", "-q"], ["config", "hook.a.b.event", "post-index-change"], ["config", "hook.a.b.command", `echo x >> '${sentinel}'`]]) assert.equal(spawnSync("git", args, { cwd: root }).status, 0);
      writeFileSync(join(root, "a"), "a");
      assert.equal(spawnSync("git", ["add", "-A"], { cwd: root }).status, 0); // controle: git sem hooks de config (< 2.36) pula
      if (!existsSync(sentinel)) { t.skip("git sem hooks de config"); return; }
      rmSync(sentinel);
      writeFileSync(join(root, "b"), "b");
      // GIT_CONFIG herdado só muda o que `git config` lê: a consulta o ignora e ainda acha o hook do repositório
      const empty = join(d, "vazio.cfg"); writeFileSync(empty, "");
      const saved = process.env.GIT_CONFIG; process.env.GIT_CONFIG = empty;
      try {
        assert.equal(git(root, ["add", "-A"]).ok, true);
        assert.equal(git(root, ["status", "--porcelain"]).ok, true);
      } finally { if (saved === undefined) delete process.env.GIT_CONFIG; else process.env.GIT_CONFIG = saved; }
      assert.equal(existsSync(sentinel), false);
      // nome que `-c` não representa: recusa sem rodar o comando
      assert.equal(spawnSync("git", ["config", "hook.c=d.event", "post-index-change"], { cwd: root }).status, 0);
      assert.equal(spawnSync("git", ["config", "hook.c=d.command", `echo x >> '${sentinel}'`], { cwd: root }).status, 0);
      writeFileSync(join(root, "c"), "c");
      const refused = git(root, ["add", "-A"]);
      assert.equal(refused.ok, false);
      assert.match(refused.stderr, /'=' no nome/);
      assert.equal(existsSync(sentinel), false);
      // a recusa não afeta achar a raiz (rev-parse nunca roda hook): status e cancel seguem na raiz certa
      mkdirSync(join(root, "sub"));
      assert.equal(realpathSync(repoRoot(join(root, "sub"))!), root);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  it("hook de config de nome vazio é desligado; nome fora do UTF-8 é recusado", { skip: process.platform === "win32" }, (t) => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), "duo-cfghook2-")));
    try {
      const root = join(d, "repo"); mkdirSync(root);
      assert.equal(spawnSync("git", ["init", "-q"], { cwd: root }).status, 0);
      const sentinel = join(d, "rodou");
      appendFileSync(join(root, ".git", "config"), `[hook ""]\n\tevent = post-index-change\n\tcommand = echo x >> '${sentinel}'\n`);
      writeFileSync(join(root, "a"), "a");
      assert.equal(spawnSync("git", ["add", "-A"], { cwd: root }).status, 0); // controle
      if (!existsSync(sentinel)) { t.skip("git sem hooks de config"); return; }
      rmSync(sentinel);
      writeFileSync(join(root, "b"), "b");
      assert.equal(git(root, ["add", "-A"]).ok, true);
      assert.equal(existsSync(sentinel), false);
      appendFileSync(join(root, ".git", "config"), Buffer.concat([Buffer.from('[hook "'), Buffer.from([0xff]), Buffer.from(`"]\n\tevent = post-index-change\n\tcommand = echo x >> '${sentinel}'\n`)]));
      writeFileSync(join(root, "c"), "c");
      const refused = git(root, ["add", "-A"]);
      assert.equal(refused.ok, false);
      assert.match(refused.stderr, /fora do UTF-8/);
      assert.equal(existsSync(sentinel), false);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  it("GIT_WORK_TREE/GIT_DIR herdados nunca desviam as chamadas internas para outro checkout", () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), "duo-gitenv-")));
    const saved = { wt: process.env.GIT_WORK_TREE, dir: process.env.GIT_DIR };
    try {
      const a = join(d, "a"), b = join(d, "b"); mkdirSync(a); mkdirSync(b);
      for (const r of [a, b]) assert.equal(spawnSync("git", ["init", "-q"], { cwd: r }).status, 0);
      writeFileSync(join(b, "so-em-b"), "x");
      process.env.GIT_WORK_TREE = b; process.env.GIT_DIR = join(b, ".git");
      assert.equal(realpathSync(repoRoot(a)!), a); // o git imprime "/" no Windows
      const st = git(a, ["status", "--porcelain"]);
      assert.equal(st.ok, true, st.stderr);
      assert.equal(st.stdout, "");
    } finally {
      if (saved.wt === undefined) delete process.env.GIT_WORK_TREE; else process.env.GIT_WORK_TREE = saved.wt;
      if (saved.dir === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = saved.dir;
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("repoRoot: só 'não é repositório' vira null; config malformada para o comando", () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), "duo-root-")));
    try {
      assert.equal(repoRoot(d), null);
      const root = join(d, "repo"); mkdirSync(join(root, "sub"), { recursive: true });
      assert.equal(spawnSync("git", ["init", "-q"], { cwd: root }).status, 0);
      appendFileSync(join(root, ".git", "config"), "[quebrado\n");
      assert.throws(() => repoRoot(join(root, "sub")), /rev-parse falhou/);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  it("repoRoot: link de worktree quebrado lança em vez de virar 'não é repositório'", () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), "duo-brokenwt-")));
    try {
      const root = join(d, "repo"); mkdirSync(root);
      for (const args of [["init", "-q"], ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "i"]]) assert.equal(spawnSync("git", args, { cwd: root }).status, 0);
      const wt = join(d, "wt");
      assert.equal(worktreeAdd(root, wt, "HEAD").ok, true);
      assert.equal(realpathSync(repoRoot(wt)!), wt);
      rmSync(join(root, ".git", "worktrees"), { recursive: true, force: true });
      assert.throws(() => repoRoot(wt), /rev-parse falhou/);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  it("worktreeAdd com revisão relativa preenche exatamente o commit registrado", () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), "duo-wtrel-")));
    try {
      const root = join(d, "repo"); mkdirSync(root);
      const g = (...args: string[]) => assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: root }).status, 0);
      g("init", "-q");
      for (const v of ["1", "2", "3"]) { writeFileSync(join(root, "f"), v); g("add", "f"); g("commit", "-qm", v); }
      const wt = join(d, "wt");
      assert.equal(worktreeAdd(root, wt, "HEAD~1").ok, true);
      assert.equal(readFileSync(join(wt, "f"), "utf8"), "2");
      assert.equal(git(wt, ["status", "--porcelain"]).stdout, "");
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  it("childEnv não repassa variáveis locais de repositório ao executor", () => {
    const { env } = childEnv({ PATH: "/bin", GIT_DIR: "/b/.git", GIT_WORK_TREE: "/b", GIT_AUTHOR_NAME: "x" });
    assert.equal(env.GIT_DIR, undefined);
    assert.equal(env.GIT_WORK_TREE, undefined);
    assert.equal(env.GIT_AUTHOR_NAME, "x");
  });

  it("variáveis herdadas que mudam a leitura de pathspecs não chegam às consultas (:(literal) segue casando)", () => {
    const env = { PATH: "p", GIT_LITERAL_PATHSPECS: "1", GIT_GLOB_PATHSPECS: "1", GIT_NOGLOB_PATHSPECS: "1", GIT_ICASE_PATHSPECS: "1" };
    assert.deepEqual(gitEnv(env, "darwin"), { PATH: "p", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_NO_REPLACE_OBJECTS: "1" });
  });

  it("Windows: GIT_CONFIG herdado com outra caixa também sai da consulta", () => {
    // O ambiente do Windows não diferencia caixa: Git_Config chega ao git como GIT_CONFIG.
    const env = { Git_Config: "vazio.cfg", git_dir: "x", PATH: "p" };
    const offline = { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_NO_REPLACE_OBJECTS: "1" };
    assert.deepEqual(gitEnv({ ...env, Git_Allow_Protocol: "ssh" }, "win32"), { PATH: "p", ...offline });
    assert.deepEqual(gitEnv(env, "darwin"), { ...env, ...offline });
    // Integração: o GIT_CONFIG herdado (com a caixa que a plataforma aceita) não esconde o hook do repositório.
    const key = process.platform === "win32" ? "Git_Config" : "GIT_CONFIG";
    const d = realpathSync(mkdtempSync(join(tmpdir(), "duo-cfgcase-")));
    const saved = process.env.GIT_CONFIG;
    try {
      const root = join(d, "repo"); mkdirSync(root);
      // A preparação ignora um GIT_CONFIG herdado: senão o hook iria para o arquivo de quem chamou.
      assert.equal(spawnSync("git", ["init", "-q"], { cwd: root, env: gitEnv() }).status, 0);
      assert.equal(spawnSync("git", ["config", "hook.w.command", "x"], { cwd: root, env: gitEnv() }).status, 0);
      const empty = join(d, "vazio.cfg"); writeFileSync(empty, "");
      process.env[key] = empty;
      assert.ok(noHooks(root).includes("hook.w.enabled=false"));
    } finally {
      delete process.env[key];
      if (saved !== undefined) process.env.GIT_CONFIG = saved;
      rmSync(d, { recursive: true, force: true });
    }
  });
});

it("F1: worktree e patch preservam ponteiros com filtros obrigatórios e diff externo", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-drivers-")));
  try {
    const repo = join(dir, "repo"), wt = join(dir, "wt");
    mkdirSync(repo);
    const plain = (...args: string[]) => {
      const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
    };
    plain("init", "-q");
    plain("config", "core.autocrlf", "false"); // bytes exatos: sem conversão de fim de linha da máquina
    const pointer = "version https://git-lfs.github.com/spec/v1\noid sha256:" + "0".repeat(64) + "\nsize 1\n";
    writeFileSync(join(repo, "file.ptr"), pointer);
    writeFileSync(join(repo, ".gitattributes"), "*.ptr filter=x diff=x\n*.txt filter=x diff=x\n");
    plain("add", ".");
    plain("-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
    const marker = join(dir, "invocado");
    const script = join(dir, "driver.cjs");
    writeFileSync(script, "require('node:fs').writeFileSync(process.argv[2], 'invocado')");
    const command = [process.execPath, script, marker].map(p => "'" + p.replaceAll("\\", "/").replaceAll("'", "'\\''") + "'").join(" ");
    for (const key of ["filter.x.clean", "filter.x.process", "filter.x.smudge", "diff.x.textconv", "diff.x.command"]) plain("config", key, command);
    plain("config", "filter.x.required", "true");
    const off = noHooks(repo);
    for (const setting of ["filter.x.clean=", "filter.x.smudge=", "filter.x.process=", "filter.x.required=false", "diff.x.command=", "diff.x.textconv="]) {
      assert.ok(off.includes(setting), setting);
    }
    const add = worktreeAdd(repo, wt, "HEAD");
    assert.ok(add.ok, add.stderr);
    assert.equal(readFileSync(join(wt, "file.ptr"), "utf8"), pointer);
    // arquivo novo com filtro: recusado antes do `git add`, sem blob cru no banco de objetos compartilhado
    writeFileSync(join(wt, "new.txt"), "segredo em claro\n");
    const refused = worktreePatch(wt, "HEAD");
    assert.equal(refused.ok, false);
    assert.match(String(refused.error), /filtro do git \(filter=x\).*new\.txt/);
    const blob = spawnSync("git", ["hash-object", "--no-filters", join(wt, "new.txt")], { cwd: repo, encoding: "utf8" }).stdout.trim();
    assert.notEqual(spawnSync("git", ["cat-file", "-e", blob], { cwd: repo }).status, 0);
    rmSync(join(wt, "new.txt"));
    // sem filtro: o patch sai normal e nenhum driver roda
    writeFileSync(join(wt, "new.md"), "mudou\n");
    const patch = worktreePatch(wt, "HEAD");
    assert.ok(patch.ok, patch.error);
    assert.deepEqual(patch.files, ["new.md"]);
    assert.match(patch.patch, /\+mudou/);
    assert.ok(git(wt, ["diff", "--cached", "HEAD"]).stdout.includes("+mudou"));
    assert.equal(existsSync(marker), false);
    // o executor tira a regra do .gitattributes junto com o arquivo: a regra da base ainda vale
    writeFileSync(join(wt, ".gitattributes"), "*.ptr filter=x diff=x\n");
    writeFileSync(join(wt, "base.txt"), "segredo da base\n");
    const viaBase = worktreePatch(wt, "HEAD");
    assert.equal(viaBase.ok, false);
    assert.match(String(viaBase.error), /filtro do git \(filter=x\).*base\.txt/);
    assert.ok(viaBase.files.includes("base.txt"), JSON.stringify(viaBase.files)); // a retomada ainda vê a edição parcial
    const baseBlob = spawnSync("git", ["hash-object", "--no-filters", join(wt, "base.txt")], { cwd: repo, encoding: "utf8" }).stdout.trim();
    assert.notEqual(spawnSync("git", ["cat-file", "-e", baseBlob], { cwd: repo }).status, 0);
    rmSync(join(wt, "base.txt"));
    writeFileSync(join(wt, ".gitattributes"), "*.ptr filter=x diff=x\n*.txt filter=x diff=x\n");
    // hard link para um arquivo de fora: nunca entra no patch nem no banco de objetos
    writeFileSync(join(dir, "fora.md"), "credencial de fora\n");
    linkSync(join(dir, "fora.md"), join(wt, "elo.md"));
    const viaLink = worktreePatch(wt, "HEAD");
    assert.equal(viaLink.ok, false);
    assert.match(String(viaLink.error), /hard link.*elo\.md/);
    const linkBlob = spawnSync("git", ["hash-object", "--no-filters", join(dir, "fora.md")], { cwd: repo, encoding: "utf8" }).stdout.trim();
    assert.notEqual(spawnSync("git", ["cat-file", "-e", linkBlob], { cwd: repo }).status, 0);
    rmSync(join(wt, "elo.md"));
    // link simbólico para fora da worktree (absoluto ou com ..): recusado; o relativo de dentro dela continua valendo
    if (process.platform !== "win32") {
      for (const dest of [join(dir, "fora.md"), "../fora.md"]) {
        symlinkSync(dest, join(wt, "sai.md"));
        const out = worktreePatch(wt, "HEAD");
        assert.equal(out.ok, false, dest);
        assert.match(String(out.error), /link simbólico que aponta para fora.*sai\.md/);
        rmSync(join(wt, "sai.md"));
      }
      // relativo que passa por um link de fora (inalterado, fora do patch): o destino físico decide
      symlinkSync(repo, join(wt, "ext"));
      for (const dest of ["ext/a.md", "ext/../fora.md"]) {
        symlinkSync(dest, join(wt, "sai.md"));
        const out = worktreePatch(wt, "HEAD", ["ext"]);
        assert.equal(out.ok, false, dest);
        assert.match(String(out.error), /link simbólico que aponta para fora.*sai\.md/);
        rmSync(join(wt, "sai.md"));
      }
      rmSync(join(wt, "ext"));
      // pasta que só existe no checkout de destino (ignorada), como link para fora: conferida lá também
      symlinkSync(dir, join(repo, "ign"));
      symlinkSync("ign/x", join(wt, "sai.md"));
      const viaCheckout = worktreePatch(wt, "HEAD", [], repo);
      assert.equal(viaCheckout.ok, false);
      assert.match(String(viaCheckout.error), /link simbólico que aponta para fora.*sai\.md/);
      rmSync(join(wt, "sai.md"));
      rmSync(join(repo, "ign"));
      // link novo numa pasta nova (que o checkout ainda não tem): a pasta é percorrida pelo disco, sem recusa
      mkdirSync(join(wt, "nova"));
      symlinkSync("../file.ptr", join(wt, "nova", "elo.md"));
      const fresh = worktreePatch(wt, "HEAD", [], repo);
      assert.ok(fresh.ok, fresh.error);
      rmSync(join(wt, "nova"), { recursive: true });
      // passando por um link de dentro (mesmo apontando para uma pasta da worktree): o destino dele pode mudar com o
      // patch ou ser outro no checkout; recusado
      mkdirSync(join(wt, "sub"));
      writeFileSync(join(wt, "sub", "f"), "f\n");
      symlinkSync("sub", join(wt, "in"));
      symlinkSync("in/f", join(wt, "x"));
      const viaInner = worktreePatch(wt, "HEAD");
      assert.equal(viaInner.ok, false);
      assert.match(String(viaInner.error), /link simbólico que aponta para fora.*\bx\b/);
      for (const p of ["x", "in", "sub"]) rmSync(join(wt, p), { recursive: true });
      symlinkSync("file.ptr", join(wt, "dentro.md"));
      const inside = worktreePatch(wt, "HEAD");
      assert.ok(inside.ok, inside.error);
      assert.ok(inside.files.includes("dentro.md"), JSON.stringify(inside.files));
      rmSync(join(wt, "dentro.md"));
    }
    // U+FEFF no começo do nome continua no nome (sem ele seria outro arquivo)
    writeFileSync(join(wt, "\uFEFFbom.md"), "mudou\n");
    const bom = worktreePatch(wt, "HEAD");
    assert.ok(bom.ok, bom.error);
    assert.ok(bom.files.includes("\uFEFFbom.md"), JSON.stringify(bom.files));
    rmSync(join(wt, "\uFEFFbom.md"));
    // conteúdo fora do UTF-8 e espaço no fim da linha saem byte a byte, mesmo com apply.whitespace=fix
    const latin = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x20, 0x0a]);
    writeFileSync(join(wt, "latin.md"), latin);
    const raw = worktreePatch(wt, "HEAD");
    assert.ok(raw.ok, raw.error);
    assert.ok(raw.patchBytes!.includes(Buffer.from([0x2b, ...latin])), "linha Latin-1 intacta no patch");
    plain("config", "apply.whitespace", "fix");
    const target = join(dir, "alvo"); mkdirSync(target);
    assert.equal(spawnSync("git", ["init", "-q"], { cwd: target }).status, 0);
    assert.equal(spawnSync("git", ["-c", "core.autocrlf=false", "-c", "apply.whitespace=fix", "apply", "--whitespace=nowarn", "-"], { cwd: target, input: raw.patchBytes }).status, 0);
    assert.deepEqual(readFileSync(join(target, "latin.md")), latin);
    plain("config", "--unset", "apply.whitespace");
    rmSync(join(wt, "latin.md"));
    // U+FFFD é um caractere válido de nome: o patch sai normal
    writeFileSync(join(wt, "x\uFFFD.md"), "mudou\n");
    const valid = worktreePatch(wt, "HEAD");
    assert.ok(valid.ok, valid.error);
    assert.ok(valid.files.includes("x\uFFFD.md"), JSON.stringify(valid.files));
    rmSync(join(wt, "x\uFFFD.md"));
    // byte que não é UTF-8 (só no Linux: o APFS e o NTFS recusam o nome) é recusado, sem conferir outro nome
    if (process.platform === "linux") {
      const garbled = Buffer.concat([Buffer.from(join(wt, "x")), Buffer.from([0xff]), Buffer.from(".md")]);
      writeFileSync(garbled, "mudou\n");
      const refusedName = worktreePatch(wt, "HEAD");
      assert.equal(refusedName.ok, false);
      assert.match(String(refusedName.error), /não é UTF-8 válido/);
      rmSync(garbled);
    }
    plain("config", "filter.x=y.clean", command);
    assert.throws(() => noHooks(repo), /'=' no nome/);
    plain("config", "--unset", "filter.x=y.clean");
    appendFileSync(join(repo, ".git", "config"), Buffer.concat([Buffer.from('[diff "'), Buffer.from([0xff]), Buffer.from('"]\n\ttextconv = x\n')]));
    assert.throws(() => noHooks(repo), /fora do UTF-8/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("snapshot: bytes fora do UTF-8 chegam intactos; regra de filtro tirada localmente do .gitattributes ainda vale", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-snapbytes-")));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const plain = (...args: string[]) => { const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); };
    plain("init", "-q");
    plain("config", "core.autocrlf", "false"); // bytes exatos: sem conversão de fim de linha da máquina
    writeFileSync(join(repo, ".gitattributes"), "*.sec filter=x\n");
    writeFileSync(join(repo, "a.md"), "base\n");
    writeFileSync(join(repo, "s.sec"), "cifrado\n");
    plain("add", ".");
    plain("-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
    plain("config", "apply.whitespace", "error"); // a listagem de caminhos também ignora a política de espaços
    const latin = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x20, 0x0a]);
    writeFileSync(join(repo, "a.md"), latin);
    const wt1 = join(dir, "wt1");
    assert.ok(worktreeAdd(repo, wt1, "HEAD").ok);
    const snap = worktreeSnapshot(repo, wt1, { deny: [], maxBytes: 1024 * 1024 });
    assert.ok(snap.ok, "error" in snap ? snap.error : "");
    assert.deepEqual(readFileSync(join(wt1, "a.md")), latin);
    // o checkout tira a regra de filtro e muda o arquivo protegido: a regra do commit-base recusa o snapshot
    writeFileSync(join(repo, ".gitattributes"), "");
    writeFileSync(join(repo, "s.sec"), "segredo em claro\n");
    const wt2 = join(dir, "wt2");
    assert.ok(worktreeAdd(repo, wt2, "HEAD").ok);
    const refused = worktreeSnapshot(repo, wt2, { deny: [], maxBytes: 1024 * 1024 });
    assert.equal(refused.ok, false);
    assert.match("error" in refused ? refused.error : "", /filtro do git \(filter=x\).*s\.sec/);
    const blob = spawnSync("git", ["hash-object", "--no-filters", join(repo, "s.sec")], { cwd: repo, encoding: "utf8" }).stdout.trim();
    assert.notEqual(spawnSync("git", ["cat-file", "-e", blob], { cwd: repo }).status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("pasta rastreada que virou arquivo: os filhos removidos (ENOTDIR) não travam o patch", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-enotdir-")));
  try {
    const repo = join(dir, "repo");
    mkdirSync(join(repo, "d"), { recursive: true });
    const plain = (...args: string[]) => { const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); };
    plain("init", "-q");
    writeFileSync(join(repo, "d", "x.md"), "x\n");
    plain("add", ".");
    plain("-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
    const wt = join(dir, "wt");
    assert.ok(worktreeAdd(repo, wt, "HEAD").ok);
    rmSync(join(wt, "d"), { recursive: true });
    writeFileSync(join(wt, "d"), "agora arquivo\n");
    const p = worktreePatch(wt, "HEAD");
    assert.ok(p.ok, p.error);
    assert.deepEqual([...p.files].sort(), ["d", "d/x.md"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("com core.symlinks=false, o destino de um link rastreado editado como arquivo comum também é conferido", { skip: process.platform === "win32" }, () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-nosymlinks-")));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const plain = (...args: string[]) => { const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); };
    plain("init", "-q");
    writeFileSync(join(repo, "a.md"), "a\n");
    symlinkSync("a.md", join(repo, "l"));
    symlinkSync(join(dir, "fora"), join(repo, "ext")); // link do próprio projeto, para fora
    plain("add", ".");
    plain("-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
    const wt = join(dir, "wt");
    assert.ok(worktreeAdd(repo, wt, "HEAD").ok);
    plain("config", "core.symlinks", "false");
    rmSync(join(wt, "l"));
    writeFileSync(join(wt, "l"), join(dir, "fora.md"));
    const out = worktreePatch(wt, "HEAD");
    assert.equal(out.ok, false, out.patch);
    assert.match(String(out.error), /link simbólico que aponta para fora.*\bl\b/);
    writeFileSync(join(wt, "l"), "a/".repeat(3000) + "b.md"); // longo demais para um destino de link: recusado sem dividir
    const long = worktreePatch(wt, "HEAD");
    assert.equal(long.ok, false);
    assert.match(String(long.error), /link simbólico que aponta para fora.*\bl\b/);
    writeFileSync(join(wt, "l"), "b.md");
    const inside = worktreePatch(wt, "HEAD"); // destino ainda inexistente dentro da worktree: vale o texto
    assert.ok(inside.ok, inside.error);
    assert.deepEqual(inside.files, ["l"]);
    // Passando por um link da árvore que no disco virou arquivo comum: o destino físico não se prova
    rmSync(join(wt, "ext"));
    writeFileSync(join(wt, "ext"), join(dir, "fora"));
    writeFileSync(join(wt, "l"), "ext/x");
    const via = worktreePatch(wt, "HEAD");
    assert.equal(via.ok, false, via.patch);
    assert.match(String(via.error), /link simbólico que aponta para fora.*\bl\b/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("agrupa componentes da mesma profundidade com trabalho linear", (t) => {
  const s = makeSandbox();
  t.after(() => s.cleanup());
  const comps = Array.from({ length: 48 }, (_, i) => `nivel-${i}`);
  // Link no índice, texto no disco: funciona também no Windows sem privilégio de symlink.
  s.git("config", "core.symlinks", "false");
  const blob = s.git("rev-parse", "HEAD:README.md").trim();
  s.git("update-index", "--add", "--cacheinfo", `120000,${blob},elo`);
  s.git("commit", "-qm", "link");
  s.write("elo", comps.join("/../"));

  // Conta as travessias dos prefixos da lista, sem depender do relógio ou do custo do git.
  const iterate = Array.prototype[Symbol.iterator];
  let visits = 0;
  Array.prototype[Symbol.iterator] = function () {
    if (this[0] === comps[0] && this.length < comps.length) visits += this.length;
    return iterate.call(this);
  };
  try {
    const out = worktreePatch(s.root, "HEAD");
    assert.ok(out.ok, out.error);
    assert.deepEqual(out.linkComponents, comps);
    assert.ok(visits <= 2 * comps.length, `${visits} componentes percorridos para ${comps.length} caminhos`);
  } finally { Array.prototype[Symbol.iterator] = iterate; }
});

it("link válido numa árvore grande (listagem inteira passaria do limite de saída) gera o patch", { skip: process.platform === "win32" }, () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-bigtree-")));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const plain = (...args: string[]) => { const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
    plain("init", "-q");
    writeFileSync(join(repo, "a.md"), "a\n");
    plain("add", ".");
    // ~20 mil entradas de nome longo (mais de 4 MiB no ls-tree -r) sem gravar 20 mil arquivos: só índice e árvore
    const blob = plain("hash-object", "-w", "a.md").trim();
    const long = "n".repeat(200);
    const info = Array.from({ length: 20_000 }, (_, i) => `100644 ${blob}\tbig/${long}${i}`).join("\n") + "\n";
    const r = spawnSync("git", ["update-index", "--index-info"], { cwd: repo, input: info, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    plain("-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
    const wt = join(dir, "wt");
    // worktree sem os arquivos grandes no disco: o checkout esparso não importa para a árvore do patch
    const add = spawnSync("git", ["worktree", "add", "-q", "--no-checkout", wt, "HEAD"], { cwd: repo, encoding: "utf8" });
    assert.equal(add.status, 0, add.stderr);
    spawnSync("git", ["read-tree", "HEAD"], { cwd: wt });
    spawnSync("git", ["checkout-index", "-f", "--", "a.md"], { cwd: wt });
    spawnSync("git", ["update-index", "--skip-worktree", "--stdin"], { cwd: wt, input: Array.from({ length: 20_000 }, (_, i) => `big/${long}${i}`).join("\n") + "\n" });
    symlinkSync("a.md", join(wt, "elo"));
    // destino dentro da pasta larga: a consulta não pode listar os irmãos do arquivo
    symlinkSync(`big/${long}7`, join(wt, "elo2"));
    const out = worktreePatch(wt, "HEAD");
    assert.ok(out.ok, out.error);
    assert.deepEqual(out.files, ["elo", "elo2"]);
    assert.deepEqual(out.linkComponents?.sort(), ["a.md", "big", `big/${long}7`].sort());
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("snapshot recusa hard link em arquivo novo dentro da pasta que substituiu um arquivo rastreado", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-snapunseen-")));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const plain = (...args: string[]) => { const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); };
    const commit = (m: string) => plain("-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", m);
    plain("init", "-q");
    writeFileSync(join(repo, "a.md"), "a\n");
    writeFileSync(join(repo, "config"), "c\n");
    plain("add", ".");
    commit("base");
    writeFileSync(join(repo, ".env"), "TOKEN=sentinela\n");
    rmSync(join(repo, "config"));
    mkdirSync(join(repo, "config"));
    linkSync(join(repo, ".env"), join(repo, "config", "x.md"));
    const wt = join(dir, "wt");
    assert.ok(worktreeAdd(repo, wt, "HEAD").ok);
    const snap = worktreeSnapshot(repo, wt, { deny: [".env"], maxBytes: 1024 * 1024 });
    assert.equal(snap.ok, false);
    assert.match("error" in snap ? snap.error : "", /hard link.*config\/x\.md/);
    const blob = spawnSync("git", ["hash-object", "--no-filters", join(repo, ".env")], { cwd: repo, encoding: "utf8" }).stdout.trim();
    assert.notEqual(spawnSync("git", ["cat-file", "-e", blob], { cwd: repo }).status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("snapshot recusa quando o HEAD do projeto não é o commit da worktree, antes de indexar", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-snaphead-")));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const plain = (...args: string[]) => { const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); };
    const commit = (m: string) => plain("-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", m);
    plain("init", "-q");
    writeFileSync(join(repo, "a.md"), "a\n");
    plain("add", ".");
    commit("base");
    const wt = join(dir, "wt");
    assert.ok(worktreeAdd(repo, wt, "HEAD").ok);
    writeFileSync(join(repo, "b.md"), "b\n");
    plain("add", ".");
    commit("outro");
    writeFileSync(join(repo, "a.md"), "conteudo-sentinela-head\n");
    const snap = worktreeSnapshot(repo, wt, { deny: [], maxBytes: 1024 * 1024 });
    assert.equal(snap.ok, false);
    assert.match("error" in snap ? snap.error : "", /HEAD/);
    const blob = spawnSync("git", ["hash-object", "--no-filters", join(repo, "a.md")], { cwd: repo, encoding: "utf8" }).stdout.trim();
    assert.notEqual(spawnSync("git", ["cat-file", "-e", blob], { cwd: repo }).status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("verificação repetida: arquivo indexado, apagado e com filtro novo no .gitattributes não recusa o patch", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-restagefilter-")));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const plain = (...args: string[]) => { const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); };
    const commit = (m: string) => plain("-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", m);
    plain("init", "-q");
    writeFileSync(join(repo, "a.md"), "a\n");
    plain("add", ".");
    commit("base");
    const wt = join(dir, "wt");
    assert.ok(worktreeAdd(repo, wt, "HEAD").ok);
    writeFileSync(join(wt, "dados.bin"), "primeira tentativa\n");
    const first = worktreePatch(wt, "HEAD");
    assert.ok(first.ok, first.error);
    rmSync(join(wt, "dados.bin"));
    writeFileSync(join(wt, ".gitattributes"), "dados.bin filter=lfs\n");
    const second = worktreePatch(wt, "HEAD");
    assert.ok(second.ok, second.error);
    assert.deepEqual(second.files, [".gitattributes"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("verificação repetida: arquivo indexado que virou pasta sai como remoção e só os filhos entram", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-restagedir-")));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const plain = (...args: string[]) => { const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); };
    plain("init", "-q");
    writeFileSync(join(repo, "a.md"), "a\n");
    plain("add", ".");
    plain("-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
    const wt = join(dir, "wt");
    assert.ok(worktreeAdd(repo, wt, "HEAD").ok);
    writeFileSync(join(wt, "dados.bin"), "primeira tentativa\n");
    assert.ok(worktreePatch(wt, "HEAD").ok);
    rmSync(join(wt, "dados.bin"));
    mkdirSync(join(wt, "dados.bin"));
    writeFileSync(join(wt, "dados.bin", "a.txt"), "filho\n");
    writeFileSync(join(wt, ".gitattributes"), "dados.bin filter=lfs\n");
    const second = worktreePatch(wt, "HEAD");
    assert.ok(second.ok, second.error);
    assert.deepEqual(second.files.sort(), [".gitattributes", "dados.bin/a.txt"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("submódulo atualizado ou novo continua gitlink no patch (nunca vira remoção)", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-gitlink-")));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const run = (cwd: string, ...args: string[]) => { const r = spawnSync("git", ["-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
    const nested = (at: string, text: string) => { mkdirSync(at, { recursive: true }); run(at, "init", "-q"); writeFileSync(join(at, "f.txt"), text); run(at, "add", "."); run(at, "commit", "-qm", "s"); return run(at, "rev-parse", "HEAD"); };
    run(repo, "init", "-q");
    writeFileSync(join(repo, "a.md"), "a\n");
    nested(join(repo, "sub"), "v1\n");
    run(repo, "add", "a.md", "sub");
    run(repo, "commit", "-qm", "base");
    const wt = join(dir, "wt");
    assert.ok(worktreeAdd(repo, wt, "HEAD").ok);
    rmSync(join(wt, "sub"), { recursive: true, force: true });
    const updated = nested(join(wt, "sub"), "v2\n");
    const novo = nested(join(wt, "novo"), "n\n");
    const p = worktreePatch(wt, "HEAD");
    assert.ok(p.ok, p.error);
    assert.doesNotMatch(p.patch, /deleted file mode 160000/);
    assert.match(p.patch, new RegExp(`\\+Subproject commit ${updated}`));
    assert.match(p.patch, new RegExp(`new file mode 160000[\\s\\S]*\\+Subproject commit ${novo}`));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("gitlink só no índice (pasta vazia) continua gitlink no patch", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-gitlinkidx-")));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const run = (cwd: string, ...args: string[]) => { const r = spawnSync("git", ["-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
    run(repo, "init", "-q");
    writeFileSync(join(repo, "a.md"), "a\n");
    run(repo, "add", ".");
    run(repo, "commit", "-qm", "base");
    const sha = run(repo, "rev-parse", "HEAD");
    const wt = join(dir, "wt");
    assert.ok(worktreeAdd(repo, wt, "HEAD").ok);
    mkdirSync(join(wt, "vazio"));
    run(wt, "update-index", "--add", "--cacheinfo", `160000,${sha},vazio`);
    const p = worktreePatch(wt, "HEAD");
    assert.ok(p.ok, p.error);
    assert.match(p.patch, new RegExp(`new file mode 160000[\\s\\S]*\\+Subproject commit ${sha}`));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("GIT_ATTR_SOURCE herdado não esconde um filtro novo do .gitattributes da worktree", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-attrsrc-")));
  const prev = process.env.GIT_ATTR_SOURCE;
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const run = (cwd: string, ...args: string[]) => { const r = spawnSync("git", ["-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
    run(repo, "init", "-q");
    writeFileSync(join(repo, "a.md"), "a\n");
    run(repo, "add", ".");
    run(repo, "commit", "-qm", "base");
    const wt = join(dir, "wt");
    assert.ok(worktreeAdd(repo, wt, "HEAD").ok);
    writeFileSync(join(wt, ".gitattributes"), "segredo.txt filter=crypt\n");
    writeFileSync(join(wt, "segredo.txt"), "texto-sentinela-attr\n");
    process.env.GIT_ATTR_SOURCE = "HEAD";
    const p = worktreePatch(wt, "HEAD");
    assert.equal(p.ok, false);
    assert.match(p.error ?? "", /filter=crypt.*segredo\.txt/);
    const blob = spawnSync("git", ["hash-object", "--no-filters", join(wt, "segredo.txt")], { cwd: wt, encoding: "utf8" }).stdout.trim();
    assert.notEqual(spawnSync("git", ["cat-file", "-e", blob], { cwd: wt }).status, 0);
  } finally {
    if (prev === undefined) delete process.env.GIT_ATTR_SOURCE; else process.env.GIT_ATTR_SOURCE = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

it("um filtro só na config herdada por ambiente (GIT_CONFIG_COUNT/GIT_CONFIG_PARAMETERS) recusa o snapshot e o patch sem gravar o texto", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-envcfg-")));
  const keys = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_CONFIG_PARAMETERS"];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const plain = (...args: string[]) => { const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
    plain("init", "-q");
    writeFileSync(join(repo, "a.md"), "a\n");
    plain("add", ".");
    plain("-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
    const attrs = join(dir, "attrs");
    writeFileSync(attrs, "segredo.txt filter=crypt\n");
    const wt1 = join(dir, "wt1");
    assert.ok(worktreeAdd(repo, wt1, "HEAD").ok);
    writeFileSync(join(repo, "segredo.txt"), "texto-sentinela-envcfg-checkout\n");
    Object.assign(process.env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.attributesFile", GIT_CONFIG_VALUE_0: attrs });
    const snap = worktreeSnapshot(repo, wt1, { deny: [], maxBytes: 1024 * 1024 });
    assert.equal(snap.ok, false);
    assert.match("error" in snap ? snap.error : "", /variável do git herdada por ambiente \(GIT_CONFIG_COUNT\)/);
    const clear = spawnSync("git", ["hash-object", "--no-filters", join(repo, "segredo.txt")], { cwd: repo, encoding: "utf8" }).stdout.trim();
    assert.notEqual(spawnSync("git", ["cat-file", "-e", clear], { cwd: repo }).status, 0);
    for (const k of keys) delete process.env[k];
    rmSync(join(repo, "segredo.txt"));
    const wt2 = join(dir, "wt2");
    assert.ok(worktreeAdd(repo, wt2, "HEAD").ok);
    writeFileSync(join(wt2, "segredo.txt"), "texto-sentinela-envcfg-wt\n");
    process.env.GIT_CONFIG_COUNT = "0"; // nenhuma chave: não recusa
    assert.equal(worktreePatch(wt2, "HEAD").ok, true);
    delete process.env.GIT_CONFIG_COUNT;
    // checkout limpo pela visão sem as variáveis: o snapshot recusa mesmo sem caminho nenhum
    const prevWt = process.env.GIT_WORK_TREE;
    const clean = join(dir, "wt-limpa"); assert.ok(worktreeAdd(repo, clean, "HEAD").ok);
    process.env.GIT_WORK_TREE = join(dir, "outra-arvore");
    try { const c = worktreeSnapshot(repo, clean, { deny: [], maxBytes: 1024 }); assert.match("error" in c ? c.error : "", /\(GIT_WORK_TREE\)/); }
    finally { if (prevWt === undefined) delete process.env.GIT_WORK_TREE; else process.env.GIT_WORK_TREE = prevWt; }
    process.env.GIT_INDEX_FILE = ""; // vazio não é ausente: o git do usuário lê um índice vazio
    try { const c = worktreeSnapshot(repo, clean, { deny: [], maxBytes: 1024 }); assert.match("error" in c ? c.error : "", /\(GIT_INDEX_FILE\)/); }
    finally { delete process.env.GIT_INDEX_FILE; }
    const prevIndex = process.env.GIT_INDEX_FILE;
    process.env.GIT_INDEX_FILE = join(dir, "indice-alternativo"); // regra de filtro só num índice alternativo
    try { assert.match(worktreePatch(wt2, "HEAD").error ?? "", /variável do git herdada por ambiente \(GIT_INDEX_FILE\)/); }
    finally { if (prevIndex === undefined) delete process.env.GIT_INDEX_FILE; else process.env.GIT_INDEX_FILE = prevIndex; }
    process.env.GIT_CONFIG_PARAMETERS = `'core.attributesfile'='${attrs}'`;
    const p = worktreePatch(wt2, "HEAD");
    assert.equal(p.ok, false);
    assert.match(p.error ?? "", /variável do git herdada por ambiente \(GIT_CONFIG_PARAMETERS\)/);
  } finally {
    for (const k of keys) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
    rmSync(dir, { recursive: true, force: true });
  }
});

it("repositório aninhado não rastreado recusa o snapshot com o próprio motivo (não como hard link)", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-nested-")));
  try {
    const repo = join(dir, "p");
    mkdirSync(repo);
    const g = (cwd: string, ...a: string[]) => assert.equal(spawnSync("git", a, { cwd, encoding: "utf8" }).status, 0, a.join(" "));
    g(repo, "init", "-q"); writeFileSync(join(repo, "a.txt"), "a\n"); g(repo, "add", "a.txt");
    g(repo, "-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-qm", "i");
    mkdirSync(join(repo, "sub")); g(join(repo, "sub"), "init", "-q"); writeFileSync(join(repo, "sub", "x.txt"), "x\n");
    writeFileSync(join(repo, "novo.txt"), "n\n");
    const wt = join(dir, "wt");
    assert.ok(worktreeAdd(repo, wt, "HEAD").ok);
    const snap = worktreeSnapshot(repo, wt, { deny: [], maxBytes: 1024 * 1024 });
    assert.match("error" in snap ? snap.error : "", /repositório aninhado não rastreado no checkout: sub\//);
    assert.equal(existsSync(join(wt, "sub", "x.txt")), false);
    writeFileSync(join(repo, ".git", "info", "exclude"), "sub/\n"); // ignorado: fica fora da cópia e do patch
    const ok = worktreeSnapshot(repo, wt, { deny: [], maxBytes: 1024 * 1024 });
    assert.equal(ok.ok, true, "error" in ok ? ok.error : "");
    assert.equal(readFileSync(join(wt, "novo.txt"), "utf8"), "n\n");
    assert.equal(existsSync(join(wt, "sub", "x.txt")), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("repositório aninhado dentro de pasta rastreada também recusa (o git lista os arquivos dele um a um)", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-nested2-")));
  try {
    const repo = join(dir, "p");
    mkdirSync(join(repo, "vendor"), { recursive: true });
    const g = (cwd: string, ...a: string[]) => assert.equal(spawnSync("git", a, { cwd, encoding: "utf8" }).status, 0, a.join(" "));
    g(repo, "init", "-q"); writeFileSync(join(repo, "vendor", "README.md"), "r\n"); g(repo, "add", ".");
    g(repo, "-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-qm", "i");
    g(join(repo, "vendor"), "init", "-q"); writeFileSync(join(repo, "vendor", "local.txt"), "l\n");
    const wt = join(dir, "wt");
    assert.ok(worktreeAdd(repo, wt, "HEAD").ok);
    const snap = worktreeSnapshot(repo, wt, { deny: [], maxBytes: 1024 * 1024 });
    assert.match("error" in snap ? snap.error : "", /repositório aninhado não rastreado no checkout: vendor\//);
    assert.equal(existsSync(join(wt, "vendor", "local.txt")), false);
    rmSync(join(repo, "vendor", "local.txt")); writeFileSync(join(repo, "vendor", "README.md"), "editado\n"); // só o rastreado
    const tracked = worktreeSnapshot(repo, wt, { deny: [], maxBytes: 1024 * 1024 });
    assert.match("error" in tracked ? tracked.error : "", /repositório aninhado não rastreado no checkout: vendor\//);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("troca já preparada de pasta por arquivo (config/x.json -> config) não aborta o snapshot", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-dir2file-")));
  try {
    const repo = join(dir, "p");
    mkdirSync(join(repo, "config"), { recursive: true });
    const g = (cwd: string, ...a: string[]) => assert.equal(spawnSync("git", a, { cwd, encoding: "utf8" }).status, 0, a.join(" "));
    g(repo, "init", "-q"); writeFileSync(join(repo, "config", "defaults.json"), "{}\n"); g(repo, "add", ".");
    g(repo, "-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-qm", "i");
    const wt = join(dir, "wt");
    assert.ok(worktreeAdd(repo, wt, "HEAD").ok);
    g(repo, "rm", "-q", "config/defaults.json"); writeFileSync(join(repo, "config"), "plano"); g(repo, "add", "config");
    const snap = worktreeSnapshot(repo, wt, { deny: [], maxBytes: 1024 * 1024 });
    assert.equal(snap.ok, true, "error" in snap ? snap.error : "");
    assert.equal(readFileSync(join(wt, "config"), "utf8"), "plano");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("config herdada por ambiente recusa a conferência (macro, driver unset) sem rodar hook dela", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-envcfg2-")));
  const keys = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_CONFIG_KEY_1", "GIT_CONFIG_VALUE_1", "GIT_CONFIG_KEY_2", "GIT_CONFIG_VALUE_2", "GIT_CONFIG_KEY_3", "GIT_CONFIG_VALUE_3", "GIT_CONFIG_PARAMETERS"];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const clear = () => { for (const k of keys) delete process.env[k]; };
  try {
    clear();
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const plain = (...args: string[]) => { const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
    plain("init", "-q");
    writeFileSync(join(repo, ".gitattributes"), "segredo.txt privado\n");
    writeFileSync(join(repo, "segredo.txt"), "s0\n");
    plain("add", ".");
    plain("-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
    const attrs = join(dir, "attrs");
    writeFileSync(attrs, "[attr]privado filter=crypt\n");
    // macro definido só no attributesFile do ambiente; a regra que o usa só na base (a worktree apagou o .gitattributes)
    const wt = join(dir, "wt");
    assert.ok(worktreeAdd(repo, wt, "HEAD").ok);
    rmSync(join(wt, ".gitattributes"));
    writeFileSync(join(wt, "segredo.txt"), "texto-sentinela-envcfg-macro\n");
    Object.assign(process.env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.attributesFile", GIT_CONFIG_VALUE_0: attrs });
    const p = worktreePatch(wt, "HEAD");
    assert.equal(p.ok, false, "macro do ambiente com regra da base");
    assert.match(p.error ?? "", /variável do git herdada por ambiente/);
    clear();
    // driver "unset" só no ambiente: -filter sai "unset" e o git não distingue
    writeFileSync(join(wt, ".gitattributes"), "segredo.txt -filter\n");
    process.env.GIT_CONFIG_PARAMETERS = `'filter.unset.clean'='cat'`;
    const u = worktreePatch(wt, "HEAD");
    assert.equal(u.ok, false, "driver unset do ambiente");
    assert.match(u.error ?? "", /variável do git herdada por ambiente/);
    clear();
    // hook da config do ambiente não roda na sonda (attr.tree força o read-tree num índice temporário)
    const marker = join(dir, "hook-rodou");
    rmSync(join(wt, ".gitattributes"));
    Object.assign(process.env, { GIT_CONFIG_COUNT: "4", GIT_CONFIG_KEY_0: "attr.tree", GIT_CONFIG_VALUE_0: "HEAD",
      GIT_CONFIG_KEY_1: "hook.duoprobe.event", GIT_CONFIG_VALUE_1: "post-index-change",
      GIT_CONFIG_KEY_2: "hook.duoprobe.command", GIT_CONFIG_VALUE_2: `touch '${marker}'`,
      GIT_CONFIG_KEY_3: "core.attributesFile", GIT_CONFIG_VALUE_3: attrs });
    worktreePatch(wt, "HEAD");
    assert.equal(existsSync(marker), false, "hook do ambiente rodou na sonda");
  } finally {
    for (const k of keys) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
    rmSync(dir, { recursive: true, force: true });
  }
});

it("o snapshot recusa um arquivo cujos bytes o banco de objetos deixaria mais legível (modo ou pasta fechada), sem gravá-los", { skip: process.platform === "win32" }, () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-snapmode-")));
  const prev = process.umask(0o022);
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const plain = (...args: string[]) => { const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); };
    plain("init", "-q");
    writeFileSync(join(repo, "priv.txt"), "p0\n");
    plain("add", ".");
    plain("-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
    const wt = join(dir, "wt");
    assert.ok(worktreeAdd(repo, wt, "HEAD").ok);
    writeFileSync(join(repo, "priv.txt"), "texto-sentinela-snapmode\n");
    chmodSync(join(repo, "priv.txt"), 0o600);
    const snap = worktreeSnapshot(repo, wt, { deny: [], maxBytes: 1024 * 1024 });
    assert.equal(snap.ok, false);
    assert.match("error" in snap ? snap.error : "", /banco de objetos do git deixaria priv\.txt legível além do arquivo de agora/);
    assert.equal(readFileSync(join(wt, "priv.txt"), "utf8"), "p0\n");
    const local = spawnSync("git", ["hash-object", "--no-filters", join(repo, "priv.txt")], { cwd: repo, encoding: "utf8" }).stdout.trim();
    assert.notEqual(spawnSync("git", ["cat-file", "-e", local], { cwd: repo }).status, 0);
    // 0644 dentro de pasta 0700: o blob 0444 seria legível por quem não atravessa a pasta
    chmodSync(join(repo, "priv.txt"), 0o644);
    mkdirSync(join(repo, "fechada")); writeFileSync(join(repo, "fechada/n.txt"), "texto-sentinela-pasta-fechada\n");
    chmodSync(join(repo, "fechada"), 0o700);
    rmSync(join(repo, "priv.txt"));
    plain("checkout", "--", "priv.txt");
    const wt2 = join(dir, "wt2");
    assert.ok(worktreeAdd(repo, wt2, "HEAD").ok);
    const snap2 = worktreeSnapshot(repo, wt2, { deny: [], maxBytes: 1024 * 1024 });
    assert.equal(snap2.ok, false);
    assert.match("error" in snap2 ? snap2.error : "", /deixaria fechada\/n\.txt legível/);
    const hidden = spawnSync("git", ["hash-object", "--no-filters", join(repo, "fechada/n.txt")], { cwd: repo, encoding: "utf8" }).stdout.trim();
    assert.notEqual(spawnSync("git", ["cat-file", "-e", hidden], { cwd: repo }).status, 0);
  } finally {
    process.umask(prev);
    rmSync(dir, { recursive: true, force: true });
  }
});

it("diff.context=0 e GIT_DIFF_OPTS não tiram o contexto do snapshot nem do patch (hunk sem âncora cai na linha errada)", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-ctx0-")));
  const prev = process.env.GIT_DIFF_OPTS;
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const plain = (...args: string[]) => { const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); };
    plain("init", "-q");
    plain("config", "core.autocrlf", "false"); // mede o contexto do diff, não a conversão de fim de linha
    const lines = (extra: string) => ["l1", "l2", "l3", "l4", "l5", extra, "l6", "l7", "l8", "l9"].filter(Boolean).join("\n") + "\n";
    writeFileSync(join(repo, "a.md"), lines(""));
    plain("add", ".");
    plain("-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
    plain("config", "diff.context", "0");
    process.env.GIT_DIFF_OPTS = "--unified=0";
    writeFileSync(join(repo, "a.md"), lines("meio-do-checkout"));
    const wt = join(dir, "wt");
    assert.ok(worktreeAdd(repo, wt, "HEAD").ok);
    const snap = worktreeSnapshot(repo, wt, { deny: [], maxBytes: 1024 * 1024 });
    assert.ok(snap.ok, "error" in snap ? snap.error : "");
    assert.equal(readFileSync(join(wt, "a.md"), "utf8"), lines("meio-do-checkout"));
    writeFileSync(join(wt, "a.md"), lines("meio-do-executor"));
    const p = worktreePatch(wt, "HEAD");
    assert.ok(p.ok, p.error);
    assert.match(p.patch, /^ l3\n l4\n l5\n-meio-do-checkout\n\+meio-do-executor\n l6\n l7\n l8$/m); // base = snapshot
  } finally {
    if (prev === undefined) delete process.env.GIT_DIFF_OPTS; else process.env.GIT_DIFF_OPTS = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

it("attr.tree na config não esconde o .gitattributes da worktree da conferência de filtros", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-attrtree-")));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const plain = (...args: string[]) => { const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
    plain("init", "-q");
    writeFileSync(join(repo, "a.md"), "a\n");
    plain("add", ".");
    plain("-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
    // árvore vazia: sem a neutralização, o git leria os atributos dela e não veria regra nenhuma
    plain("config", "attr.tree", plain("hash-object", "-t", "tree", "/dev/null"));
    const wt = join(dir, "wt");
    assert.ok(worktreeAdd(repo, wt, "HEAD").ok);
    writeFileSync(join(wt, ".gitattributes"), "segredo.txt filter=crypt\n");
    writeFileSync(join(wt, "segredo.txt"), "texto-sentinela-attrtree\n");
    const p = worktreePatch(wt, "HEAD");
    assert.equal(p.ok, false);
    assert.match(p.error ?? "", /filter=crypt.*segredo\.txt/);
    const blob = spawnSync("git", ["hash-object", "--no-filters", join(wt, "segredo.txt")], { cwd: wt, encoding: "utf8" }).stdout.trim();
    assert.notEqual(spawnSync("git", ["cat-file", "-e", blob], { cwd: wt }).status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("uma regra de filtro só na árvore do attr.tree configurado também recusa o patch e o snapshot", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-attrtree2-")));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const plain = (input: string | undefined, ...args: string[]) => { const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", input }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
    plain(undefined, "init", "-q");
    writeFileSync(join(repo, "a.md"), "a\n");
    plain(undefined, "add", ".");
    plain(undefined, "-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
    const blob = plain("segredo.txt filter=crypt\n", "hash-object", "-w", "--stdin");
    plain(undefined, "config", "attr.tree", plain(`100644 blob ${blob}\t.gitattributes\n`, "mktree"));
    // snapshot: arquivo novo no checkout com a regra só na árvore configurada
    writeFileSync(join(repo, "segredo.txt"), "texto-sentinela-checkout\n");
    const wt1 = join(dir, "wt1");
    assert.ok(worktreeAdd(repo, wt1, "HEAD").ok);
    const snap = worktreeSnapshot(repo, wt1, { deny: [], maxBytes: 1024 * 1024 });
    assert.equal(snap.ok, false);
    assert.match("error" in snap ? snap.error : "", /filter=crypt.*segredo\.txt/);
    rmSync(join(repo, "segredo.txt"));
    const wt2 = join(dir, "wt2");
    assert.ok(worktreeAdd(repo, wt2, "HEAD").ok);
    writeFileSync(join(wt2, "segredo.txt"), "texto-sentinela-attrtree2\n");
    const p = worktreePatch(wt2, "HEAD");
    assert.equal(p.ok, false);
    assert.match(p.error ?? "", /filter=crypt.*segredo\.txt/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("uma regra de filtro só na árvore do GIT_ATTR_SOURCE herdado recusa o snapshot e o patch sem gravar o texto", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-attrsrc2-")));
  const prev = process.env.GIT_ATTR_SOURCE;
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const plain = (input: string | undefined, ...args: string[]) => { const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", input }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
    plain(undefined, "init", "-q");
    writeFileSync(join(repo, "a.md"), "a\n");
    plain(undefined, "add", ".");
    plain(undefined, "-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
    const rule = plain("segredo.txt filter=crypt\n", "hash-object", "-w", "--stdin");
    process.env.GIT_ATTR_SOURCE = plain(`100644 blob ${rule}\t.gitattributes\n`, "mktree");
    writeFileSync(join(repo, "segredo.txt"), "texto-sentinela-attrsrc-checkout\n");
    const wt1 = join(dir, "wt1");
    assert.ok(worktreeAdd(repo, wt1, "HEAD").ok);
    const snap = worktreeSnapshot(repo, wt1, { deny: [], maxBytes: 1024 * 1024 });
    assert.equal(snap.ok, false);
    assert.match("error" in snap ? snap.error : "", /filter=crypt.*segredo\.txt/);
    const clear = spawnSync("git", ["hash-object", "--no-filters", join(repo, "segredo.txt")], { cwd: repo, encoding: "utf8" }).stdout.trim();
    assert.notEqual(spawnSync("git", ["cat-file", "-e", clear], { cwd: repo }).status, 0);
    rmSync(join(repo, "segredo.txt"));
    const wt2 = join(dir, "wt2");
    assert.ok(worktreeAdd(repo, wt2, "HEAD").ok);
    writeFileSync(join(wt2, "segredo.txt"), "texto-sentinela-attrsrc-wt\n");
    const p = worktreePatch(wt2, "HEAD");
    assert.equal(p.ok, false);
    assert.match(p.error ?? "", /filter=crypt.*segredo\.txt/);
    // valor que não resolve para árvore: recusa em vez de pular a fonte
    process.env.GIT_ATTR_SOURCE = "ref-que-nao-existe";
    const bad = worktreePatch(wt2, "HEAD");
    assert.equal(bad.ok, false);
    assert.match(bad.error ?? "", /GIT_ATTR_SOURCE herdado não resolve/);
  } finally {
    if (prev === undefined) delete process.env.GIT_ATTR_SOURCE; else process.env.GIT_ATTR_SOURCE = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

it("GIT_ATTR_SOURCE com expressão do checkout (@{upstream}) vale na worktree destacada do duo", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-attrsrc3-")));
  const prev = process.env.GIT_ATTR_SOURCE;
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const plain = (...args: string[]) => { const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
    plain("init", "-q");
    writeFileSync(join(repo, "a.md"), "a\n");
    plain("add", ".");
    plain("-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
    const branch = plain("symbolic-ref", "--short", "HEAD");
    plain("config", `branch.${branch}.remote`, ".");
    plain("config", `branch.${branch}.merge`, `refs/heads/${branch}`);
    process.env.GIT_ATTR_SOURCE = "@{upstream}";
    writeFileSync(join(repo, "a.md"), "a2\n");
    const wt = join(repo, ".duo", "worktrees", "t1");
    assert.ok(worktreeAdd(repo, wt, "HEAD").ok);
    const snap = worktreeSnapshot(repo, wt, { deny: [], maxBytes: 1024 * 1024 });
    assert.ok(snap.ok, "error" in snap ? snap.error : "");
    writeFileSync(join(wt, "a.md"), "a3\n");
    const p = worktreePatch(wt, "HEAD");
    assert.ok(p.ok, p.error);
  } finally {
    if (prev === undefined) delete process.env.GIT_ATTR_SOURCE; else process.env.GIT_ATTR_SOURCE = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

it("o snapshot recusa uma exclusão que o git apply não conseguiu fazer na worktree", { skip: process.platform !== "darwin" }, () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-snapdel-")));
  const wt = join(dir, "wt");
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const plain = (...args: string[]) => { const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); };
    plain("init", "-q");
    writeFileSync(join(repo, "a.md"), "a\n"); writeFileSync(join(repo, "b.md"), "b\n");
    plain("add", ".");
    plain("-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
    assert.ok(worktreeAdd(repo, wt, "HEAD").ok);
    rmSync(join(repo, "a.md"));
    spawnSync("chflags", ["uchg", join(wt, "a.md")]);
    const snap = worktreeSnapshot(repo, wt, { deny: [], maxBytes: 1024 * 1024 });
    assert.equal(snap.ok, false);
    assert.match("error" in snap ? snap.error : "", /sem aplicar o diff inteiro/);
  } finally {
    spawnSync("chflags", ["nouchg", join(wt, "a.md")]);
    rmSync(dir, { recursive: true, force: true });
  }
});

it("attr.tree com subárvore (HEAD:sub) é aceito e lido", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-attrsub-")));
  try {
    const repo = join(dir, "repo");
    mkdirSync(join(repo, "sub"), { recursive: true });
    const plain = (...args: string[]) => { const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); };
    plain("init", "-q");
    writeFileSync(join(repo, "sub", ".gitattributes"), "segredo.txt filter=crypt\n");
    plain("add", ".");
    plain("-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
    plain("config", "attr.tree", "HEAD:sub");
    const wt = join(dir, "wt");
    assert.ok(worktreeAdd(repo, wt, "HEAD").ok);
    writeFileSync(join(wt, "livre.txt"), "x\n");
    const ok = worktreePatch(wt, "HEAD");
    assert.ok(ok.ok, ok.error);
    writeFileSync(join(wt, "segredo.txt"), "texto-sentinela-sub\n");
    const refused = worktreePatch(wt, "HEAD");
    assert.equal(refused.ok, false);
    assert.match(refused.error ?? "", /filter=crypt.*segredo\.txt/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("attr.tree que não resolve para árvore (inclusive com cara de opção) recusa o patch", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-attrbad-")));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const plain = (...args: string[]) => { const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); };
    plain("init", "-q");
    writeFileSync(join(repo, "a.md"), "a\n");
    plain("add", ".");
    plain("-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
    const wt = join(dir, "wt");
    assert.ok(worktreeAdd(repo, wt, "HEAD").ok);
    writeFileSync(join(wt, "novo.txt"), "x\n");
    for (const value of ["--index-output=/dev/null", "nao-existe"]) {
      plain("config", "attr.tree", value);
      const p = worktreePatch(wt, "HEAD");
      assert.equal(p.ok, false, value);
      assert.match(p.error ?? "", /attr\.tree/);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("attr.tree com bytes fora do UTF-8 recusa o patch (o nome trocado poderia ser outra árvore)", { skip: process.platform === "win32" }, () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-attrbytes-")));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const plain = (...args: string[]) => { const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); };
    plain("init", "-q");
    writeFileSync(join(repo, "a.md"), "a\n");
    plain("add", ".");
    plain("-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
    const wt = join(dir, "wt");
    assert.ok(worktreeAdd(repo, wt, "HEAD").ok);
    appendFileSync(join(repo, ".git", "config"), Buffer.concat([Buffer.from("[attr]\n\ttree = refs/heads/x"), Buffer.from([0xff]), Buffer.from("\n")]));
    writeFileSync(join(wt, "novo.txt"), "x\n");
    const p = worktreePatch(wt, "HEAD");
    assert.equal(p.ok, false);
    assert.match(p.error ?? "", /UTF-8/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("a regra de filtro do HEAD do projeto vale mesmo quando o snapshot a tirou", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-headattr-")));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const run = (cwd: string, ...args: string[]) => { const r = spawnSync("git", ["-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
    run(repo, "init", "-q");
    writeFileSync(join(repo, ".gitattributes"), "segredo.txt filter=crypt\n");
    run(repo, "add", ".");
    run(repo, "commit", "-qm", "base");
    const head = run(repo, "rev-parse", "HEAD");
    const wt = join(dir, "wt");
    assert.ok(worktreeAdd(repo, wt, "HEAD").ok);
    // snapshot: o checkout tinha a regra apagada (sem commit)
    rmSync(join(wt, ".gitattributes"));
    run(wt, "commit", "-qam", "snapshot");
    const snapshot = run(wt, "rev-parse", "HEAD");
    writeFileSync(join(wt, "segredo.txt"), "texto-sentinela-headattr\n");
    const p = worktreePatch(wt, snapshot, [], undefined, head);
    assert.equal(p.ok, false);
    assert.match(p.error ?? "", /filter=crypt.*segredo\.txt/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("verificação repetida na mesma worktree: arquivo indexado antes e apagado depois sai do patch", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-reindex-")));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const plain = (...args: string[]) => { const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); };
    plain("init", "-q");
    writeFileSync(join(repo, "a.md"), "a\n");
    plain("add", ".");
    plain("-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
    const wt = join(dir, "wt");
    assert.ok(worktreeAdd(repo, wt, "HEAD").ok);
    writeFileSync(join(wt, "novo.md"), "primeira tentativa\n");
    const first = worktreePatch(wt, "HEAD");
    assert.ok(first.ok, first.error);
    assert.deepEqual(first.files, ["novo.md"]);
    rmSync(join(wt, "novo.md"));
    const second = worktreePatch(wt, "HEAD");
    assert.ok(second.ok, second.error);
    assert.deepEqual(second.files, []);
    assert.equal(second.patch, "");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("snapshot recusa arquivo com hard link no checkout (outro nome pode ser um caminho negado)", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-snaplink-")));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const plain = (...args: string[]) => { const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); };
    plain("init", "-q");
    writeFileSync(join(repo, "a.md"), "a\n");
    plain("add", ".");
    plain("-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
    writeFileSync(join(repo, ".env"), "TOKEN=sentinela\n");
    linkSync(join(repo, ".env"), join(repo, "notas.md"));
    const wt = join(dir, "wt");
    assert.ok(worktreeAdd(repo, wt, "HEAD").ok);
    const snap = worktreeSnapshot(repo, wt, { deny: [".env"], maxBytes: 1024 * 1024 });
    assert.equal(snap.ok, false);
    assert.match("error" in snap ? snap.error : "", /hard link.*notas\.md/);
    assert.equal(existsSync(join(wt, "notas.md")), false);
    const blob = spawnSync("git", ["hash-object", "--no-filters", join(repo, ".env")], { cwd: repo, encoding: "utf8" }).stdout.trim();
    assert.notEqual(spawnSync("git", ["cat-file", "-e", blob], { cwd: repo }).status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("patchTouchesLink vê link novo, troca de modo e troca só de destino; arquivo comum e link apagado não contam", () => {
  const p = (h: string) => Buffer.from(`diff --git a/l b/l\n${h}\n--- a/l\n+++ b/l\n`);
  assert.equal(patchTouchesLink(p("new file mode 120000\nindex 0000000..1111111")), true);
  assert.equal(patchTouchesLink(p("old mode 100644\nnew mode 120000\nindex 1111111..2222222")), true);
  assert.equal(patchTouchesLink(p("index 1111111..2222222 120000")), true);
  assert.equal(patchTouchesLink(p("index 1111111..2222222 100644")), false);
  assert.equal(patchTouchesLink(p("deleted file mode 120000\nindex 1111111..0000000")), false);
});
