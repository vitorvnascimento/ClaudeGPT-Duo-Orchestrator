// O git é resolvido por caminho absoluto: a conferência roda dentro de worktrees que o agente escreve, e no Windows
// a busca padrão olha a pasta atual antes do PATH (um git.exe plantado ali seria executado pela ponte).
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { findGit, git, isLinkedWorktree } from "../src/git.js";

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
});
