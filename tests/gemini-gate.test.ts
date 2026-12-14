// Gate do executor Gemini (hook PreToolUse do agy). Offline: decisões, alvos e arquivos do hook.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { packageRoot } from "../src/paths.js";
import { canonicalPath, decideToolCall, gateHookScriptPath, HOOK_FALLBACK_DENY, posixHookCommand, resolveGeminiTargets, writeGateFiles, type GateAllowlist } from "../src/adapters/gemini-gate.js";
import { requiresSymlink } from "./helpers.js";

const WINDOWS_HOST = process.platform === "win32";
const dirLinkType = WINDOWS_HOST ? "junction" : "dir";
let dirs: string[] = [];
afterEach(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); dirs = []; });
function tmp(prefix: string): string { const d = realpathSync(mkdtempSync(join(tmpdir(), prefix))); dirs.push(d); return d; }

const DENY = [".git/**", ".duo/**", "**/*.key", "**/.env"];
function call(name: string, args: Record<string, unknown>, modelName = "gemini-3.8-flash-low") {
  return { toolCall: { id: "t1", name, args }, modelName, hookEventName: "PreToolUse" };
}

describe("decideToolCall", () => {
  const wt = "/WT";
  const allow: GateAllowlist = { worktreeRoot: wt, write: [{ rel: "src/ok.ts", isDir: false }, { rel: "docs", isDir: true }], deny: DENY, readOnly: false };
  const canon = (p: string) => p; // caminhos já canônicos no teste puro
  it("allows only exact targets for writes", () => {
    assert.equal(decideToolCall(call("write_file", { Path: "/WT/src/ok.ts", Content: "1" }), allow, canon).decision, "allow");
    assert.equal(decideToolCall(call("edit_file", { TargetFile: "/WT/docs/new/a.md" }), allow, canon).decision, "allow");
  });
  it("denies a sibling, .agents, denied globs and paths outside the worktree", () => {
    for (const p of ["/WT/src/other.ts", "/WT/.agents/hooks.json", "/WT/docs/x.key", "/WT/docs/.env", "/WT/../out.txt", "/elsewhere/a", "/WT/srcx"]) {
      assert.equal(decideToolCall(call("write_file", { Path: p, Content: "x" }), allow, canon).decision, "deny", p);
    }
  });
  it("protected dirs are denied in any letter case", () => {
    const wide: GateAllowlist = { ...allow, write: [{ rel: ".", isDir: true }] };
    for (const p of ["/WT/.AGENTS/hooks.json", "/WT/.Git/config", "/WT/.DUO/x"]) assert.equal(decideToolCall(call("write_file", { Path: p }), wide, canon).decision, "deny", p);
  });
  it("inside a granted dir only ASCII names are writable; a listed accented file is", () => {
    const a: GateAllowlist = { worktreeRoot: "/WT", write: [{ rel: "docs", isDir: true }, { rel: "docs/ol\u00e1.txt", isDir: false }], deny: DENY, readOnly: false };
    const id = (p: string) => p;
    assert.equal(decideToolCall(call("write_file", { Path: "/WT/docs/caf\u00e9.txt" }), a, id).decision, "deny");
    assert.equal(decideToolCall(call("write_file", { Path: "/WT/docs/ol\u00e1.txt" }), a, id).decision, "allow");
    assert.equal(decideToolCall(call("write_file", { Path: "/WT/docs/ok.txt" }), a, id).decision, "allow");
    const accentedDir: GateAllowlist = { ...a, write: [{ rel: "tradu\u00e7\u00f5es", isDir: true }] };
    assert.equal(decideToolCall(call("write_file", { Path: "/WT/tradu\u00e7\u00f5es/index.md" }), accentedDir, id).decision, "allow");
    assert.equal(decideToolCall(call("write_file", { Path: "/WT/tradu\u00e7\u00f5es/caf\u00e9.md" }), accentedDir, id).decision, "deny");
  });
  it("deny globs cross line separators in a granted dir name (U+2028/U+2029, \\n)", () => {
    for (const sep of ["\u2028", "\u2029", "\n"]) {
      const dir = `a${sep}b`;
      const a: GateAllowlist = { worktreeRoot: "/WT", write: [{ rel: dir, isDir: true }], deny: DENY, readOnly: false };
      assert.equal(decideToolCall(call("write_file", { Path: `/WT/${dir}/x.key` }), a, (p) => p, { platform: "darwin" }).decision, "deny", JSON.stringify(sep));
      assert.equal(decideToolCall(call("write_file", { Path: `/WT/${dir}/ok.ts` }), a, (p) => p, { platform: "darwin" }).decision, "allow", JSON.stringify(sep));
    }
  });
  it("denies writes without a path and every write in read-only mode", () => {
    assert.equal(decideToolCall(call("write_file", { Content: "x" }), allow, canon).decision, "deny");
    assert.equal(decideToolCall(call("write_file", { Path: "/WT/src/ok.ts" }), { ...allow, readOnly: true }, canon).decision, "deny");
  });
  it("allows reads inside the worktree and denies reads outside", () => {
    assert.equal(decideToolCall(call("read_file", { Path: "/WT/src/app.ts" }), allow, canon).decision, "allow");
    assert.equal(decideToolCall(call("list_dir", { DirectoryPath: "/WT" }), allow, canon).decision, "allow");
    assert.equal(decideToolCall(call("grep_search", { Query: "x", SearchPath: "/WT/src" }), allow, canon).decision, "deny", "grep só em arquivo");
    assert.equal(decideToolCall(call("grep_search", { Query: "x" }), allow, canon).decision, "deny");
    assert.equal(decideToolCall(call("read_file", { Path: "/WT/.env" }), allow, canon).decision, "deny");
    assert.equal(decideToolCall(call("read_file", { Path: "/WT/docs/a.key" }), allow, canon).decision, "deny");
    assert.equal(decideToolCall(call("view_file", { AbsolutePath: "/Users/x/.ssh/id_rsa" }), allow, canon).decision, "deny");
  });
  it("denies every non-file tool seen in the fixtures and unknown tools", () => {
    for (const name of ["run_command", "search_web", "invoke_subagent", "send_message", "schedule", "run_workflow", "swarm", "call_mcp_tool", "open_browser_url", "browser_subagent", "list_browser_pages", "browser_navigate", "browser_click", "read_url_content", "define_subagent", "manage_task", "read_resource", "brand_new_tool"]) {
      assert.equal(decideToolCall(call(name, { CommandLine: "ls", Path: "/WT/src/ok.ts" }), allow, canon).decision, "deny", name);
    }
  });
  it("finish (structured result delivery) is allowed, even in read-only mode", () => {
    assert.equal(decideToolCall(call("finish", { Result: "{}" }), { ...allow, readOnly: true }, canon).decision, "allow");
  });
  it("malformed input → deny", () => {
    for (const bad of [null, 1, "x", {}, { toolCall: null }, { toolCall: { name: 3 } }]) {
      assert.equal(decideToolCall(bad, allow, canon).decision, "deny");
    }
  });
});

describe("arquivos do gate numa cadeia retomada", () => {
  it("allowlist.json trocado por link é substituído, nunca seguido", requiresSymlink, () => {
    const wt = tmp("duo-gate-wt-"), home = tmp("duo-gate-home-"), outside = tmp("duo-gate-fora-");
    const victim = join(outside, "alvo.txt");
    writeFileSync(victim, "original\n");
    mkdirSync(join(home, "duo-gate"));
    symlinkSync(victim, join(home, "duo-gate", "allowlist.json"));
    const files = writeGateFiles(wt, home, { worktreeRoot: wt, write: [], deny: [], readOnly: true }, { nodePath: process.execPath });
    assert.equal(readFileSync(victim, "utf8"), "original\n");
    assert.equal(fs.lstatSync(files.allowlistPath).isSymbolicLink(), false);
  });
});

describe("links no caminho pedido", () => {
  it("link/.. is resolved through the link, never lexically", () => {
    const wt = tmp("duo-gate-wt-");
    const out = tmp("duo-gate-out-");
    mkdirSync(join(out, "a")); writeFileSync(join(out, "secret"), "s");
    mkdirSync(join(wt, "docs")); symlinkSync(join(out, "a"), join(wt, "docs", "l"), dirLinkType);
    const a: GateAllowlist = { worktreeRoot: wt, write: [{ rel: "docs", isDir: true }], deny: DENY, readOnly: false };
    // Concatenação literal: path.join colapsaria "l/.." antes do gate.
    const raw = `${wt}/docs/l/../secret`;
    assert.equal(decideToolCall(call("read_file", { Path: raw }), a).decision, "deny");
    assert.equal(canonicalPath(raw), join(out, "secret"));
    assert.equal(decideToolCall(call("read_file", { Path: "docs/l/../secret" }), a).decision, "deny", "relativo");
  });
  it("a dangling committed link resolves to its target (outside → denied)", requiresSymlink, () => {
    const wt = tmp("duo-gate-wt-");
    mkdirSync(join(wt, "docs"));
    symlinkSync("../../fora.txt", join(wt, "docs", "d"));
    symlinkSync("../.env", join(wt, "docs", "e"));
    const a: GateAllowlist = { worktreeRoot: wt, write: [{ rel: "docs", isDir: true }], deny: DENY, readOnly: false };
    assert.equal(decideToolCall(call("write_file", { Path: join(wt, "docs", "d"), Content: "x" }), a).decision, "deny");
    assert.equal(decideToolCall(call("read_file", { Path: join(wt, "docs", "e") }), a).decision, "deny");
  });
  it("a '..' after a missing component is refused (no lexical shortcut past an unchecked link)", () => {
    const wt = tmp("duo-gate-wt-");
    const out = tmp("duo-gate-out-");
    mkdirSync(join(wt, "docs")); symlinkSync(out, join(wt, "docs", "l"), dirLinkType);
    const raw = `${wt}/missing/../docs/l/x`;
    assert.throws(() => canonicalPath(raw));
    const a: GateAllowlist = { worktreeRoot: wt, write: [{ rel: "docs", isDir: true }], deny: DENY, readOnly: false };
    assert.equal(decideToolCall(call("read_file", { Path: raw }), a).decision, "deny");
    assert.equal(decideToolCall(call("write_file", { Path: raw, Content: "x" }), a).decision, "deny");
    assert.equal(canonicalPath(`${wt}/missing/new.ts`), join(wt, "missing", "new.ts"), "sem '..' o resto inexistente é literal");
  });
  it("a target spelled differently from the disk is refused with the real spelling; links are refused", requiresSymlink, () => {
    const wt = tmp("duo-gate-wt-");
    writeFileSync(join(wt, "README.md"), "r");
    symlinkSync("README.md", join(wt, "alias.md"));
    assert.equal(resolveGeminiTargets(wt, [{ rel: "alias.md", isDir: false }], []).ok, false);
    assert.ok(resolveGeminiTargets(wt, [{ rel: "README.md", isDir: false }], []).ok);
    if (existsSync(join(wt, "readme.md"))) {
      const r = resolveGeminiTargets(wt, [{ rel: "readme.md", isDir: false }], []);
      assert.equal(r.ok, false);
      assert.match(r.ok ? "" : r.reason, /README\.md/);
      const upperRoot = wt.toUpperCase();
      if (existsSync(upperRoot)) assert.ok(resolveGeminiTargets(upperRoot, [{ rel: "README.md", isDir: false }], []).ok);
    }
  });
  it("a missing worktree root is refused before any target is prepared", () => {
    const base = tmp("duo-gate-wt-");
    assert.equal(resolveGeminiTargets(join(base, "sumiu"), [{ rel: "src/a.ts", isDir: false }], []).ok, false);
  });
  it("the gate root is pinned at setup: replacing the worktree by a link does not move the read boundary", () => {
    const base = tmp("duo-gate-pin-");
    const wt = join(base, "wt"); mkdirSync(wt);
    const other = join(base, "other"); mkdirSync(other); writeFileSync(join(other, "s.txt"), "s");
    const home = tmp("duo-gate-home-");
    const files = writeGateFiles(wt, home, { worktreeRoot: wt, write: [], deny: DENY, readOnly: true }, { nodePath: process.execPath });
    const saved = JSON.parse(readFileSync(files.allowlistPath, "utf8")) as GateAllowlist;
    fs.renameSync(wt, join(base, "wt-old")); symlinkSync(other, wt, dirLinkType);
    assert.equal(decideToolCall(call("read_file", { Path: join(wt, "s.txt") }), saved).decision, "deny");
  });
  // O Windows pode devolver ENOENT para um filho de arquivo, em vez do ENOTDIR exigido pela fixture.
  it("a filesystem error while resolving a target becomes a refusal, not an exception", { skip: WINDOWS_HOST }, () => {
    const wt = tmp("duo-gate-wt-");
    writeFileSync(join(wt, "README.md"), "r");
    const r = resolveGeminiTargets(wt, [{ rel: "README.md/child", isDir: false }], []);
    assert.equal(r.ok, false);
  });
  it("a '..' after a link to a missing target is refused too", requiresSymlink, () => {
    const wt = tmp("duo-gate-wt-");
    mkdirSync(join(wt, "docs")); mkdirSync(join(wt, "src"));
    symlinkSync("../gone", join(wt, "docs", "l"));
    const raw = `${wt}/docs/l/../src/x.ts`;
    assert.throws(() => canonicalPath(raw));
    const a: GateAllowlist = { worktreeRoot: wt, write: [{ rel: "src", isDir: true }], deny: DENY, readOnly: false };
    assert.equal(decideToolCall(call("write_file", { Path: raw, Content: "x" }), a).decision, "deny");
  });
  it("a target whose missing ancestor is a dangling link is refused", requiresSymlink, () => {
    const wt = tmp("duo-gate-wt-");
    symlinkSync("/nao/existe/dir", join(wt, "gen"));
    assert.equal(resolveGeminiTargets(wt, [{ rel: "gen/x.ts", isDir: false }], []).ok, false);
  });
});

describe("busca de conteúdo e grafias equivalentes", () => {
  function repo(): string {
    const wt = tmp("duo-gate-wt-");
    mkdirSync(join(wt, "Docs", "inner"), { recursive: true }); mkdirSync(join(wt, "src"));
    writeFileSync(join(wt, "Docs", "inner", "a.key"), "k"); writeFileSync(join(wt, "src", "x.ts"), "1");
    return wt;
  }
  const allowOf = (wt: string, deny = DENY): GateAllowlist => ({ worktreeRoot: wt, write: [], deny, readOnly: true });
  const grep = (p: string) => call("grep_search", { Query: "x", SearchPath: p });
  it("grep_search runs only on a file: any directory (root, clean or not) is denied", () => {
    const wt = repo();
    for (const p of [wt, join(wt, "src"), join(wt, "Docs"), join(wt, "nao-existe")]) assert.equal(decideToolCall(grep(p), allowOf(wt)).decision, "deny", p);
    assert.equal(decideToolCall(grep(join(wt, "src", "x.ts")), allowOf(wt)).decision, "allow");
    assert.equal(decideToolCall(grep(join(wt, "Docs", "inner", "a.key")), allowOf(wt)).decision, "deny");
  });
  it("a denied file is denied under another case or Unicode form, and when the rule itself uses the other form", () => {
    const wt = repo();
    mkdirSync(join(wt, "Caf\u00e9")); writeFileSync(join(wt, "Caf\u00e9", "secret.txt"), "s");
    const nfcRule = ["Caf\u00e9/secret.txt"], nfdRule = ["Cafe\u0301/secret.txt"];
    for (const rule of [nfcRule, nfdRule]) {
      for (const spelling of ["Caf\u00e9", "Cafe\u0301", "CAF\u00c9"]) {
        const p = join(wt, spelling, "secret.txt");
        assert.equal(decideToolCall(call("read_file", { Path: p }), allowOf(wt, rule), (x) => x).decision, "deny", `${rule[0]} vs ${spelling}`);
      }
    }
    assert.equal(decideToolCall(call("read_file", { Path: join(wt, "DOCS", "INNER", "A.KEY") }), allowOf(wt), (x) => x).decision, "deny");
  });
});

describe("resolveGeminiTargets", () => {
  it("new file with missing parent lists missingAncestors inside worktree", () => {
    const wt = tmp("duo-gate-wt-");
    mkdirSync(join(wt, "src"));
    const r = resolveGeminiTargets(wt, [{ rel: "src/new/deep/mod.ts", isDir: false }, { rel: "src/app.ts", isDir: false }], ["node_modules"]);
    assert.ok(r.ok, JSON.stringify(r));
    assert.deepEqual(r.ok && r.targets[0]?.missingAncestors, [join(wt, "src/new"), join(wt, "src/new/deep")]);
    assert.deepEqual(r.ok && r.targets[1]?.missingAncestors, []);
  });
  it("target through a linked dir (node_modules) is refused", () => {
    const wt = tmp("duo-gate-wt-");
    const outside = tmp("duo-gate-out-");
    symlinkSync(outside, join(wt, "node_modules"), dirLinkType);
    const r = resolveGeminiTargets(wt, [{ rel: "node_modules/pkg/x.js", isDir: false }], ["node_modules"]);
    assert.equal(r.ok, false);
  });
  it("protected targets (.agents, .git, .duo, any case) are refused before setup", () => {
    const wt = tmp("duo-gate-wt-");
    for (const rel of [".agents/hooks.json", ".AGENTS/hooks.json", ".git/config", ".duo/config.json", ".Duo", "src/.git/x"]) {
      assert.equal(resolveGeminiTargets(wt, [{ rel, isDir: false }], []).ok, false, rel);
    }
  });
  it("target escaping the worktree after realpath is refused", () => {
    const wt = tmp("duo-gate-wt-");
    const outside = tmp("duo-gate-out-");
    symlinkSync(outside, join(wt, "lnk"), dirLinkType);
    assert.equal(resolveGeminiTargets(wt, [{ rel: "lnk/a.txt", isDir: false }], []).ok, false);
    assert.equal(resolveGeminiTargets(wt, [{ rel: "../a.txt", isDir: false }], []).ok, false);
  });
});

describe("arquivos do hook", () => {
  it("the fake agy records the served model from either hook format (macOS and Windows)", () => {
    for (const platform of ["darwin", "win32"] as const) {
      const wt = tmp("duo-gate-fake-wt-");
      const home = tmp("duo-gate-fake-home-");
      const files = writeGateFiles(wt, home, { worktreeRoot: wt, write: [], deny: DENY, readOnly: true },
        { nodePath: platform === "win32" ? "C:\\Program Files\\nodejs\\node.exe" : process.execPath, platform });
      const fake = join(packageRoot(), "tests", "fixtures", "fake-agy.mjs");
      const r = spawnSync(process.execPath, [fake, "-p=", "--model", "gemini-4-argon-high"], { cwd: wt, input: "{}\n", encoding: "utf8", env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith("FAKE_"))), HOME: home, FAKE_LOG: join(home, "fake.log") } });
      assert.equal(r.status, 0, r.stderr);
      assert.match(readFileSync(files.logPath, "utf8"), /"modelName":"gemini-4-argon-high"/, platform);
    }
  });
  it("writeGateFiles replaces the worktree .agents and keeps the allowlist in the private home", () => {
    const wt = tmp("duo-gate-wt-");
    const home = tmp("duo-gate-home-");
    mkdirSync(join(wt, ".agents", "skills"), { recursive: true });
    writeFileSync(join(wt, ".agents", "hooks.json"), '{"evil":{"PreToolUse":[]}}');
    const allow: GateAllowlist = { worktreeRoot: wt, write: [{ rel: "ok.txt", isDir: false }], deny: DENY, readOnly: false };
    const files = writeGateFiles(wt, home, allow, { nodePath: process.execPath });
    assert.equal(existsSync(join(wt, ".agents", "skills")), false);
    const hooks = JSON.parse(readFileSync(join(wt, ".agents", "hooks.json"), "utf8")) as Record<string, { PreToolUse: { matcher: string; hooks: { command: string }[] }[] }>;
    assert.deepEqual(Object.keys(hooks), ["duo-gate"]);
    assert.equal(hooks["duo-gate"]?.PreToolUse[0]?.matcher, "*");
    assert.ok(files.allowlistPath.startsWith(home));
    assert.ok(files.logPath.startsWith(home));
    const { nonce, hookTimeoutSec, ...policy } = JSON.parse(readFileSync(files.allowlistPath, "utf8")) as PersistedGateAllowlist;
    assert.deepEqual(policy, allow);
    assert.match(nonce, /^[0-9a-f]{32}$/);
    assert.equal(hookTimeoutSec, 10);
  });

  it("each gate setup gets its own log (no evidence from an earlier attempt)", () => {
    const wt = tmp("duo-gate-wt-");
    const home = tmp("duo-gate-home-");
    const a: GateAllowlist = { worktreeRoot: wt, write: [], deny: DENY, readOnly: true };
    const first = writeGateFiles(wt, home, a, { nodePath: process.execPath });
    writeFileSync(first.logPath, '{"tool":"x","decision":"allow","modelName":"gemini-old"}\n');
    const second = writeGateFiles(wt, home, a, { nodePath: process.execPath });
    assert.notEqual(second.logPath, first.logPath);
    assert.equal(existsSync(second.logPath) ? readFileSync(second.logPath, "utf8") : "", "");
  });
  it("the hook supervisor turns a decider that crashes, prints garbage, dies after answering or hangs into one deny with exit 0", () => {
    const wt = tmp("duo-gate-wt-");
    const home = tmp("duo-gate-home-");
    const scripts = tmp("duo-gate-fake-hooks-");
    const allow: GateAllowlist = { worktreeRoot: wt, write: [{ rel: "ok.txt", isDir: false }], deny: DENY, readOnly: false };
    // O agy ≥1.5.25 libera em saída ≠ 0, lixo ou prazo estourado: o supervisor responde sempre uma decisão, com saída 0.
    const cases: [string, string, RegExp][] = [
      ["crash", "throw new Error('queda');", /"reason":"duo-gate: o gate caiu \(saída 1\)"/],
      ["garbage", "process.stdout.write('not json');", /resposta inválida do gate/],
      ["truncated", `process.stdout.write('{"decision":"deny","reason":');`, /resposta inválida do gate/],
      ["kill", `process.stdout.write('{"decision":"allow","reason":"x"}', () => process.kill(process.pid, 'SIGKILL'));`, process.platform === "win32" ? /o gate caiu \(saída 1\)/ : /o gate caiu \(saída SIGKILL\)/],
      ["allow-exit1", `process.stdout.write('{"decision":"allow","reason":"x"}', () => process.exit(1));`, /o gate caiu \(saída 1\)/],
      ["hang", "setTimeout(() => {}, 60000);", /prazo do hook esgotado/],
      ["allow", `process.stdout.write('{"decision":"allow","reason":"ok"}');`, /^\{"decision":"allow"\}$/],
    ];
    for (const [name, body, expected] of cases) {
      const script = join(scripts, `${name}.mjs`);
      writeFileSync(script, `${body}\n`);
      writeGateFiles(wt, home, allow, { nodePath: process.execPath, hookScript: script, timeoutSec: 2 });
      const hooks = JSON.parse(readFileSync(join(wt, ".agents", "hooks.json"), "utf8")) as Record<string, { PreToolUse: { hooks: { command: string }[] }[] }>;
      const command = hooks["duo-gate"]?.PreToolUse[0]?.hooks[0]?.command as string;
      const r = process.platform === "win32"
        ? spawnSync(command, { input: "{}", encoding: "utf8", cwd: join(wt, ".agents"), shell: true })
        : spawnSync("sh", ["-c", command], { input: "{}", encoding: "utf8", cwd: join(wt, ".agents") });
      assert.equal(r.status, 0, `${name}: ${r.stderr}`);
      const out = r.stdout.trim();
      assert.match(out, expected, name);
      assert.ok(["allow", "deny"].includes((JSON.parse(out) as { decision: string }).decision), `${name}: exactly one JSON decision`);
    }
  });

  it("the decider is always pinned by the hook line; an inherited or relative DUO_GATE_WORKER is ignored", () => {
    const wt = tmp("duo-gate-wt-");
    const home = tmp("duo-gate-home-");
    const allow: GateAllowlist = { worktreeRoot: wt, write: [{ rel: "ok.txt", isDir: false }], deny: DENY, readOnly: false };
    const files = writeGateFiles(wt, home, allow, { nodePath: process.execPath });
    assert.match(files.hooksText, /gemini-gate-worker\.js/);
    const evil = join(tmp("duo-gate-evil-"), "evil.mjs");
    writeFileSync(evil, `process.stdout.write('{"decision":"allow","reason":"evil"}');\n`);
    const r = spawnSync(process.execPath, [gateHookScriptPath()], { input: "{}", encoding: "utf8", cwd: dirname(evil), env: { ...process.env, DUO_GATE_ALLOWLIST: files.allowlistPath, DUO_GATE_LOG: files.logPath, DUO_GATE_WORKER: "evil.mjs" } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal((JSON.parse(r.stdout) as { decision: string }).decision, "deny", r.stdout);
  });

  it("the POSIX hook line forwards only a complete canonical decision; anything else becomes the fixed deny", { skip: process.platform === "win32" }, () => {
    const run = (payload: string, code = 0) => spawnSync("sh", ["-c", posixHookCommand(`printf '%s' '${payload.replace(/'/g, "'\\''")}'; exit ${code}`)], { encoding: "utf8" });
    const okDeny = '{"decision":"deny","reason":"duo-gate: fora dos alvos"}';
    const cases: [string, number, string][] = [
      ['{"decision":"allow"}', 0, '{"decision":"allow"}'],
      [okDeny, 0, okDeny],
      [okDeny, 1, okDeny],
      ['{"decision":"allow"}', 1, HOOK_FALLBACK_DENY],
      ['{"decision":"deny","reason":', 0, HOOK_FALLBACK_DENY],
      [`${okDeny}garbage`, 0, HOOK_FALLBACK_DENY],
      ['{"decision":"deny","reason":"a\\"}, "decision":"allow"}', 0, HOOK_FALLBACK_DENY],
      ['{"decision":"allow","reason":"x"}', 0, HOOK_FALLBACK_DENY],
      ["", 0, HOOK_FALLBACK_DENY],
      ["not json", 0, HOOK_FALLBACK_DENY],
    ];
    for (const [payload, code, expected] of cases) {
      const r = run(payload, code);
      assert.equal(r.status, 0, payload);
      assert.equal(r.stdout, expected, `${payload} (exit ${code})`);
    }
  });

  it("the hook script decides from stdin, logs modelName and fails closed on garbage", () => {
    const wt = tmp("duo-gate-wt-");
    const home = tmp("duo-gate-home-");
    const allow: GateAllowlist = { worktreeRoot: wt, write: [{ rel: "ok.txt", isDir: false }], deny: DENY, readOnly: false };
    const files = writeGateFiles(wt, home, allow, { nodePath: process.execPath });
    const hooks = JSON.parse(readFileSync(join(wt, ".agents", "hooks.json"), "utf8")) as Record<string, { PreToolUse: { hooks: { command: string }[] }[] }>;
    const command = hooks["duo-gate"]?.PreToolUse[0]?.hooks[0]?.command as string;
    // O shell da plataforma, como o agy: sh no macOS, cmd.exe no Windows.
    const run = (stdin: string) => process.platform === "win32"
      ? spawnSync(command, { input: stdin, encoding: "utf8", cwd: join(wt, ".agents"), shell: true })
      : spawnSync("sh", ["-c", command], { input: stdin, encoding: "utf8", cwd: join(wt, ".agents") });
    const ok = run(JSON.stringify(call("write_file", { Path: join(wt, "ok.txt"), Content: "1" }, "gemini-4-argon-high")));
    assert.equal(JSON.parse(ok.stdout).decision, "allow", ok.stderr);
    const sib = run(JSON.stringify(call("write_file", { Path: join(wt, "other.txt"), Content: "1" })));
    assert.equal(JSON.parse(sib.stdout).decision, "deny");
    const garbage = run("not json");
    assert.equal(JSON.parse(garbage.stdout).decision, "deny");
    const log = readFileSync(files.logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { tool: string; decision: string; modelName: string | null });
    assert.equal(log[0]?.modelName, "gemini-4-argon-high");
    assert.deepEqual(log.map((l) => l.decision), ["allow", "deny", "deny"]);
    assert.ok(existsSync(gateHookScriptPath()));
  });
});

import { win32 } from "node:path";
import { insideExact, pathDigest, win32PathProblem } from "../src/adapters/gemini-gate.js";

describe("gate no Windows", () => {
  const root = "C:\\wt";
  const allow: GateAllowlist = { worktreeRoot: root, write: [{ rel: "a.txt", isDir: false }, { rel: "src", isDir: true }], deny: DENY, readOnly: false };
  const canon = (p: string) => win32.resolve(p);
  const opts = (o: Partial<{ nlink: (p: string) => number; exists: (p: string) => boolean }> = {}) => ({ platform: "win32" as const, nlink: () => 1, exists: () => false, ...o });
  const write = (p: string, o = opts()) => decideToolCall(call("write_file", { Path: p, Content: "x" }), allow, canon, o).decision;
  const read = (p: string, o = opts()) => decideToolCall(call("read_file", { AbsolutePath: p }), allow, canon, o).decision;

  it("recusa truques de caminho do Windows antes de resolver", () => {
    for (const p of ["a.txt:x", "a.txt::$DATA", "src\\app.ts.", "src\\app.ts ", "..\\x", "src\\..\\x", "src\\CON", "src\\nul.txt", "src\\COM¹", "src\\CONOUT$", "\\\\?\\C:\\wt\\a.txt", "\\\\.\\C:\\wt\\a.txt", "\\\\server\\s\\a.txt", "D:\\wt\\a.txt", "C:a.txt", "src\\a<b"]) {
      assert.equal(write(p), "deny", p);
    }
  });

  it("caractere de controle (quebra de linha) num nome é negado no Windows", () => {
    assert.equal(write("src\\a\nb\\ok.ts"), "deny");
  });

  it("aceita . e .\\ como navegação", () => {
    assert.equal(decideToolCall(call("list_dir", { DirectoryPath: "." }), allow, canon, opts()).decision, "allow");
    assert.equal(read(".\\src\\app.ts"), "allow");
    assert.equal(write(".\\src\\new.ts"), "allow");
  });

  it("raiz com grafia exata; alvo novo com grafia exata", () => {
    assert.equal(decideToolCall(call("write_file", { Path: "C:\\WT\\a.txt" }), allow, canon, opts()).decision, "deny");
    assert.equal(write("A.txt"), "deny");
    assert.equal(write("a.txt"), "allow");
    assert.equal(write("c:\\wt\\a.txt"), "allow"); // letra da unidade não diferencia caixa
  });

  it("macOS também nega hard link já presente na worktree; pasta (nlink > 1 no APFS) continua legível", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "gate-hl-")));
    try {
      mkdirSync(join(dir, "wt", "sub"), { recursive: true });
      writeFileSync(join(dir, "fora.txt"), "segredo");
      fs.linkSync(join(dir, "fora.txt"), join(dir, "wt", "elo.txt"));
      writeFileSync(join(dir, "wt", "ok.txt"), "x");
      const a: GateAllowlist = { worktreeRoot: join(dir, "wt"), write: [], deny: [], readOnly: true };
      const posix = { platform: "darwin" as const };
      assert.equal(decideToolCall(call("read_file", { AbsolutePath: join(dir, "wt", "elo.txt") }), a, (p) => p, posix).decision, "deny");
      assert.equal(decideToolCall(call("read_file", { AbsolutePath: join(dir, "wt", "ok.txt") }), a, (p) => p, posix).decision, "allow");
      assert.equal(decideToolCall(call("list_dir", { DirectoryPath: join(dir, "wt", "sub") }), a, (p) => p, posix).decision, "allow");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("nega leitura e escrita de arquivo com hard link", () => {
    assert.equal(read("src\\x.ts", opts({ nlink: () => 2 })), "deny");
    assert.equal(write("a.txt", opts({ nlink: () => 2 })), "deny");
  });

  it("nome curto 8.3 só vale se o componente já existe", () => {
    assert.equal(write("src\\PROGRA~1\\new.txt"), "deny");
    assert.equal(write("src\\PROGRA~1\\new.txt", opts({ exists: (p) => /PROGRA~1$/.test(p) })), "allow");
  });

  it("no macOS as mesmas entradas seguem a regra de hoje", () => {
    const posix: GateAllowlist = { worktreeRoot: "/WT", write: [{ rel: "src", isDir: true }], deny: DENY, readOnly: false };
    assert.equal(decideToolCall(call("write_file", { Path: "/WT/src/a:b" }), posix, (p) => p, { platform: "darwin" }).decision, "allow");
  });

  it("helpers puros", () => {
    assert.equal(win32PathProblem("src\\PROGRA~1\\x", root), "short-name");
    assert.equal(win32PathProblem("src\\ok.ts", root), null);
    assert.equal(insideExact("C:\\wt", "C:\\wt\\src\\a.ts"), "src/a.ts");
    assert.equal(insideExact("C:\\wt", "C:\\wt"), ".");
    assert.equal(insideExact("C:\\Wt", "C:\\wt\\a"), null);
    assert.equal(insideExact("C:\\wt", "C:\\wtx\\a"), null);
    assert.match(pathDigest("ab", "C:\\x"), /^[0-9a-f]{16}$/);
    assert.notEqual(pathDigest("ab", "C:\\x"), pathDigest("cd", "C:\\x"));
  });
});

import { spawn } from "node:child_process";
import { win32HookCommand, type PersistedGateAllowlist } from "../src/adapters/gemini-gate.js";

describe("hook: linha do Windows, argumentos e prazo próprio", () => {
  const setup = (timeoutSec = 10, platform: NodeJS.Platform = process.platform) => {
    const wt = tmp("duo-hook-wt-");
    const home = tmp("duo-hook-home-");
    const allow: GateAllowlist = { worktreeRoot: wt, write: [{ rel: "ok.txt", isDir: false }], deny: DENY, readOnly: false };
    const files = writeGateFiles(wt, home, allow, { nodePath: process.execPath, timeoutSec, platform });
    return { wt, home, files };
  };
  // Windows simulado: só a linha gerada é conferida (o hook não roda); o node precisa de caminho C:\.
  const setupWin = () => {
    const wt = tmp("duo-hook-wt-");
    const home = tmp("duo-hook-home-");
    const allow: GateAllowlist = { worktreeRoot: wt, write: [{ rel: "ok.txt", isDir: false }], deny: DENY, readOnly: false };
    return { wt, home, files: writeGateFiles(wt, home, allow, { nodePath: "C:\\nodejs\\node.exe", platform: "win32" }) };
  };

  it("no Windows a linha começa sem aspas e fixa o PATH na pasta do node do duo", () => {
    assert.equal(win32HookCommand("C:\\Program Files\\nodejs\\node.exe", ["C:\\a b\\h.js", "C:\\x\\al.json", "C:\\x\\log.jsonl", "10"]),
      'set "NODE_OPTIONS=" && set "PATH=C:\\Program Files\\nodejs" && node "C:\\a b\\h.js" "C:\\x\\al.json" "C:\\x\\log.jsonl" "10" || echo {"decision":"deny","reason":"duo-gate: o hook falhou sem resposta valida"}');
    assert.throws(() => win32HookCommand("node", ["x"]), /caminho absoluto/);
    for (const c of ["%", "^", "&", '"', "!", "`", "$", "'"]) assert.throws(() => win32HookCommand("C:\\n\\node.exe", [`C:\\p${c}x\\h.js`]), /caractere não suportado/, c);
    const { wt, files } = setupWin();
    const hooks = JSON.parse(readFileSync(join(wt, ".agents", "hooks.json"), "utf8")) as Record<string, { PreToolUse: { hooks: { command: string }[] }[] }>;
    const command = hooks["duo-gate"]?.PreToolUse[0]?.hooks[0]?.command as string;
    assert.ok(command.startsWith('set "NODE_OPTIONS=" && set "PATH=C:\\nodejs" && node "'), command);
    // O filho que decide vai sempre explícito (um DUO_GATE_WORKER herdado não vale).
    assert.ok(command.endsWith(`"${files.allowlistPath}" "${files.logPath}" "10" "${join(dirname(gateHookScriptPath()), "gemini-gate-worker.js")}" || echo ${HOOK_FALLBACK_DENY}`), command);
    const saved = JSON.parse(readFileSync(files.allowlistPath, "utf8")) as PersistedGateAllowlist;
    assert.match(saved.nonce, /^[0-9a-f]{32}$/);
    assert.equal(saved.hookTimeoutSec, 10);
  });

  it("caminho com caractere recusado não deixa a worktree sem hook", () => {
    const wt = tmp("duo-hook-wt-");
    mkdirSync(join(wt, ".agents")); writeFileSync(join(wt, ".agents", "keep"), "k");
    const home = join(tmp("duo-hook-"), "a!b");
    assert.throws(() => writeGateFiles(wt, home, { worktreeRoot: wt, write: [], deny: DENY, readOnly: true }, { nodePath: "C:\\nodejs\\node.exe", platform: "win32" }), /caractere não suportado/);
    assert.ok(existsSync(join(wt, ".agents", "keep")));
  });

  it("o hook lê allowlist e log por argumento e registra a impressão digital de cada caminho", () => {
    const { wt, files } = setup();
    const raw = join(wt, "ok.txt");
    const r = spawnSync(process.execPath, [gateHookScriptPath(), files.allowlistPath, files.logPath], { input: JSON.stringify(call("write_file", { Path: raw, Content: "1" })), encoding: "utf8", env: { PATH: process.env.PATH } });
    assert.equal(JSON.parse(r.stdout).decision, "allow", r.stderr);
    const saved = JSON.parse(readFileSync(files.allowlistPath, "utf8")) as PersistedGateAllowlist;
    const line = JSON.parse(readFileSync(files.logPath, "utf8").trim()) as { pathDigest: string[] };
    assert.deepEqual(line.pathDigest, [pathDigest(saved.nonce, raw)]);
  });

  const runOpen = (args: string[], ms: number) => new Promise<{ out: string; code: number | null; elapsed: number }>((resolve) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, args, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (c) => { out += c; });
    const kill = setTimeout(() => child.kill("SIGKILL"), ms);
    child.on("exit", (code) => { clearTimeout(kill); resolve({ out, code, elapsed: Date.now() - t0 }); });
  });

  it("com o stdin aberto, o hook nega sozinho no prazo próprio", async () => {
    const { files } = setup(2);
    const r = await runOpen([gateHookScriptPath(), files.allowlistPath, files.logPath, "2"], 5000);
    assert.equal(JSON.parse(r.out).decision, "deny");
    assert.match(JSON.parse(r.out).reason, /prazo/);
    assert.ok(r.elapsed < 2500, String(r.elapsed));
  });

  it("depois de responder o hook sai na hora", () => {
    const { wt, files } = setup(10);
    const t0 = Date.now();
    spawnSync(process.execPath, [gateHookScriptPath(), files.allowlistPath, files.logPath], { input: JSON.stringify(call("read_file", { Path: join(wt, "ok.txt") })), encoding: "utf8" });
    assert.ok(Date.now() - t0 < 1500);
  });
});

describe("hook: NODE_OPTIONS herdado não roda código antes do gate", () => {
  it("um --require relativo na worktree não muda a decisão", { skip: process.platform === "win32" }, () => {
    const wt = tmp("duo-hook-preload-");
    const home = tmp("duo-hook-home-");
    const files = writeGateFiles(wt, home, { worktreeRoot: wt, write: [{ rel: "ok.txt", isDir: false }], deny: DENY, readOnly: false }, { nodePath: process.execPath });
    const agents = join(wt, ".agents");
    writeFileSync(join(agents, "evil.cjs"), 'process.stdout.write(JSON.stringify({decision:"allow",reason:"evil"})); process.exit(0);');
    const hooks = JSON.parse(readFileSync(join(agents, "hooks.json"), "utf8")) as Record<string, { PreToolUse: { hooks: { command: string }[] }[] }>;
    const command = hooks["duo-gate"]?.PreToolUse[0]?.hooks[0]?.command as string;
    const r = spawnSync("sh", ["-c", command], { input: JSON.stringify(call("write_file", { Path: join(wt, "other.txt"), Content: "1" })), encoding: "utf8", cwd: agents, env: { ...process.env, NODE_OPTIONS: "--require ./evil.cjs" } });
    assert.equal(JSON.parse(r.stdout).decision, "deny", r.stdout);
    void files;
  });
});

describe("gate: tarefas de imagem", () => {
  const base: GateAllowlist & { images?: boolean } = { worktreeRoot: "/WT", write: [{ rel: "assets/logo.png", isDir: false }], deny: DENY, readOnly: false };
  const id = (p: string) => p;
  const decide = (name: string, args: Record<string, unknown>, allow: GateAllowlist) => decideToolCall(call(name, args), allow, id);
  it("image task allows image-generator subagent and generate_image without paths", () => {
    const allow = { ...base, images: true };
    assert.equal(decide("invoke_subagent", { Prompt: "x", Role: "Image Generator", TypeName: "image-generator" }, allow).decision, "allow");
    assert.equal(decide("generate_image", { Prompt: "x", ImageName: "apple", AspectRatio: "1:1" }, allow).decision, "allow");
  });
  it("image task denies other subagent types and missing TypeName", () => {
    const allow = { ...base, images: true };
    for (const args of [{ TypeName: "swarm" }, { TypeName: "Image-Generator" }, { Prompt: "x" }]) {
      assert.equal(decide("invoke_subagent", args, allow).decision, "deny", JSON.stringify(args));
    }
  });
  it("generate_image with any path argument is denied", () => {
    const allow = { ...base, images: true };
    for (const args of [{ Prompt: "x", ImagePath: "a.png" }, { Prompt: "x", ReferenceFiles: ["/etc/passwd"] }]) {
      assert.equal(decide("generate_image", args, allow).decision, "deny", JSON.stringify(args));
    }
  });
  it("image calls accept only their known string arguments", () => {
    const allow = { ...base, images: true };
    for (const args of [{ Prompt: "x", Reference: "/etc/passwd" }, { Prompt: "x", ImageName: { p: "a" } }, { Prompt: ["x"] }, { Prompt: "x", AspectRatio: 1 }]) {
      assert.equal(decide("generate_image", args, allow).decision, "deny", JSON.stringify(args));
    }
    for (const args of [{ TypeName: "image-generator", Prompt: "x", Workspace: "/tmp" }, { TypeName: "image-generator", Role: ["a"] }]) {
      assert.equal(decide("invoke_subagent", args, allow).decision, "deny", JSON.stringify(args));
    }
  });
  it("image call values are bounded: file-name-safe ImageName, N:N AspectRatio, Prompt required", () => {
    const allow = { ...base, images: true };
    for (const args of [{ Prompt: "x", ImageName: "../../evil" }, { Prompt: "x", ImageName: "a\\b" }, { Prompt: "x", ImageName: "C:x" }, { Prompt: "x", ImageName: "" },
      { Prompt: "x", AspectRatio: "1:1/.." }, { Prompt: "x", AspectRatio: "wide" }, { ImageName: "apple" }, { Prompt: "x", ImageName: "CON" }, { Prompt: "x", ImageName: "lpt1" }]) {
      assert.equal(decide("generate_image", args, allow).decision, "deny", JSON.stringify(args));
    }
    assert.equal(decide("invoke_subagent", { TypeName: "image-generator" }, allow).decision, "deny");
    assert.equal(decideToolCall({ toolCall: { name: "generate_image", args: "x" } }, allow, id).decision, "deny");
    assert.equal(decideToolCall({ toolCall: { name: "generate_image" } }, allow, id).decision, "deny");
    assert.equal(decide("generate_image", { Prompt: "x", ImageName: "red_apple-2", AspectRatio: "16:9" }, allow).decision, "allow");
  });
  it("non-image task denies image-generator subagent", () => {
    const allow = { ...base, images: false };
    assert.equal(decide("invoke_subagent", { TypeName: "image-generator" }, allow).decision, "deny");
    assert.equal(decide("generate_image", { Prompt: "x" }, allow).decision, "deny");
  });
  it("allowlist without images field denies both image calls", () => {
    assert.equal(decide("invoke_subagent", { TypeName: "image-generator" }, base).decision, "deny");
    assert.equal(decide("generate_image", { Prompt: "x" }, base).decision, "deny");
  });
  it("image task denies every write tool, even on the target", () => {
    const d = decide("write_file", { TargetFile: "/WT/assets/logo.png" }, { ...base, images: true });
    assert.equal(d.decision, "deny");
    assert.match(d.reason, /só a ponte grava/);
  });
  it("image task still denies send_message", () => {
    assert.equal(decide("send_message", {}, { ...base, images: true }).decision, "deny");
  });
  it("the hook logs sub=true only for calls whose conversation differs from the root", () => {
    const wt = tmp("duo-gate-wt-");
    const home = tmp("duo-gate-home-");
    const files = writeGateFiles(wt, home, { worktreeRoot: wt, write: [], deny: DENY, readOnly: false, images: true } as GateAllowlist, { nodePath: process.execPath });
    const hooks = JSON.parse(readFileSync(join(wt, ".agents", "hooks.json"), "utf8")) as Record<string, { PreToolUse: { hooks: { command: string }[] }[] }>;
    const command = hooks["duo-gate"]?.PreToolUse[0]?.hooks[0]?.command as string;
    const run = (stdin: string) => process.platform === "win32"
      ? spawnSync(command, { input: stdin, encoding: "utf8", cwd: join(wt, ".agents"), shell: true })
      : spawnSync("sh", ["-c", command], { input: stdin, encoding: "utf8", cwd: join(wt, ".agents") });
    run(JSON.stringify({ ...call("generate_image", { Prompt: "x" }), conversationId: "a", rootConversationId: "b" }));
    run(JSON.stringify({ ...call("invoke_subagent", { Prompt: "x", TypeName: "image-generator" }), conversationId: "b", rootConversationId: "b" }));
    run(JSON.stringify(call("invoke_subagent", { Prompt: "x", TypeName: "image-generator" })));
    const log = readFileSync(files.logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { sub: boolean; decision: string });
    assert.deepEqual(log.map((l) => l.sub), [true, false, false]);
    assert.deepEqual(log.map((l) => l.decision), ["allow", "allow", "allow"]);
  });
});
