import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative } from "node:path";
import { describe, it } from "node:test";
import { absolutePathDirs, resolveExecutable } from "../src/adapters/resolve.js";
import { childEnv } from "../src/permissions/auth.js";
import { taskkillPath } from "../src/adapters/process.js";

// Shims reais do npm (cmd-shim) para pacotes com bin .js e com bin .exe.
const JS_SHIM = `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`;
const EXE_SHIM = `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n`;

function npmPrefix(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "duo-resolve-"));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), content, { mode: 0o755 });
  }
  return dir;
}

describe("resolveExecutable ignora entradas relativas do PATH", () => {
  it("um agy numa pasta relativa (checkout) nunca é escolhido; o da instalação absoluta é", () => {
    const file = process.platform === "win32" ? "agy.exe" : "agy";
    // a pasta plantada fica dentro da pasta atual (mesma unidade): relative() devolve um caminho relativo de verdade
    const planted = mkdtempSync(join(process.cwd(), ".duo-resolve-rel-"));
    try {
      writeFileSync(join(planted, file), "", { mode: 0o755 });
      const official = npmPrefix({ [file]: "" });
      const rel = relative(process.cwd(), planted);
      assert.ok(!isAbsolute(rel), rel);
      const r = resolveExecutable("agy", null, { PATH: [rel, official].join(delimiter) });
      assert.ok(r.ok, JSON.stringify(r));
      assert.equal((r as { command: string }).command, join(official, file));
      assert.equal(resolveExecutable("agy", null, { PATH: rel }).ok, false);
    } finally { rmSync(planted, { recursive: true, force: true }); }
  });

  it("absolutePathDirs: só entradas absolutas (no Windows, com unidade ou UNC)", () => {
    assert.deepEqual(absolutePathDirs(["C:\\tools", "\\tools", "/tools", "\\\\srv\\share", ".", "bin", "", "D:rel", "\"E:\\q\""].join(";"), "win32"), ["C:\\tools", "\\\\srv\\share", "E:\\q"]);
    // entrada entre aspas com ";" continua uma só, sem as aspas
    assert.deepEqual(absolutePathDirs("\"C:\\Tools;Stable\";D:\\bin", "win32"), ["C:\\Tools;Stable", "D:\\bin"]);
    assert.deepEqual(absolutePathDirs(["/usr/bin", ".", "bin", "", "./x", "/opt/n"].join(":"), "linux"), ["/usr/bin", "/opt/n"]);
  });

  it("taskkill.exe sai da unidade do SystemRoot com qualquer separador", () => {
    assert.equal(taskkillPath({ SystemRoot: "D:/Windows" }), "D:\\Windows\\System32\\taskkill.exe");
    assert.equal(taskkillPath({ windir: "D:\\Windows" }), "D:\\Windows\\System32\\taskkill.exe");
    assert.equal(taskkillPath({ SystemRoot: "Windows" }), "C:\\Windows\\System32\\taskkill.exe");
  });

  it("o ambiente dos filhos leva o PATH sem entradas relativas", () => {
    const abs = process.platform === "win32" ? "C:\\tools" : "/usr/bin";
    const { env } = childEnv({ PATH: [".", abs, "", "bin"].join(delimiter) });
    assert.equal(env.PATH, abs);
    // só entradas relativas: sem PATH (vazio valeria a pasta atual no execvp)
    assert.equal("PATH" in childEnv({ PATH: ["bin", "."].join(delimiter) }).env, false);
    if (process.platform === "win32") assert.equal(childEnv({ PATH: "\"C:\\Tools;Stable\";bin" }).env.PATH, "\"C:\\Tools;Stable\"");
  });
});

describe("resolveExecutable no Windows (shims do npm)", () => {
  it("shim .cmd de bin .js executa o script com este node, sem shell", () => {
    const dir = npmPrefix({ "codex.cmd": JS_SHIM, "node_modules/@openai/codex/bin/codex.js": "" });
    const r = resolveExecutable("codex", null, { PATH: dir }, "win32");
    assert.deepEqual(r, { ok: true, command: process.execPath, prefixArgs: [join(dir, "node_modules/@openai/codex/bin/codex.js")], source: "path" });
  });

  it("shim .cmd de bin .exe executa o .exe direto", () => {
    const dir = npmPrefix({ "claude.cmd": EXE_SHIM, "node_modules/@anthropic-ai/claude-code/bin/claude.exe": "" });
    const r = resolveExecutable("claude", null, { PATH: dir }, "win32");
    assert.deepEqual(r, { ok: true, command: join(dir, "node_modules/@anthropic-ai/claude-code/bin/claude.exe"), prefixArgs: [], source: "path" });
  });

  it(".exe no PATH continua tendo prioridade sobre o shim", () => {
    const dir = npmPrefix({ "codex.exe": "", "codex.cmd": JS_SHIM, "node_modules/@openai/codex/bin/codex.js": "" });
    assert.equal((resolveExecutable("codex", null, { PATH: dir }, "win32") as { command: string }).command, join(dir, "codex.exe"));
  });

  it("recusa shim que não é do npm, alvo ausente, fora de node_modules ou com extensão perigosa", () => {
    const cases: Record<string, string>[] = [
      { "codex.cmd": "@echo off\r\nnode C:\\x\\codex.js %*\r\n" },
      { "codex.cmd": JS_SHIM },
      { "codex.cmd": JS_SHIM.replace("node_modules\\@openai\\codex\\bin\\codex.js", "node_modules\\..\\evil.js"), "evil.js": "" },
      { "codex.cmd": EXE_SHIM.replace("@anthropic-ai\\claude-code\\bin\\claude.exe", "x\\run.bat"), "node_modules/x/run.bat": "" },
      { "codex.cmd": `${JS_SHIM}"%dp0%\\node_modules\\b\\other.js"\r\n`, "node_modules/@openai/codex/bin/codex.js": "", "node_modules/b/other.js": "" },
      { "codex.bat": JS_SHIM, "node_modules/@openai/codex/bin/codex.js": "" },
    ];
    for (const files of cases) {
      const r = resolveExecutable("codex", null, { PATH: npmPrefix(files) }, "win32");
      assert.equal(r.ok, false, JSON.stringify(files));
      assert.match((r as { reason: string }).reason, /shim/);
    }
  });
});
