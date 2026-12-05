import { strict as assert } from "node:assert";
import childProcess = require("node:child_process");
import { syncBuiltinESMExports } from "node:module";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
const lexists = (p: string) => { try { lstatSync(p); return true; } catch { return false; } };
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { capabilitiesFromHelp, CLAUDE_FLAGS, compareVersions } from "../src/adapters/capabilities.js";
import { ClaudeAdapter } from "../src/adapters/claude.js";
import { CodexAdapter } from "../src/adapters/codex.js";
import { LineSplitter } from "../src/adapters/process.js";
import { sanitizeEventLine } from "../src/adapters/sanitize.js";
import { classifyErrorText, type InvocationInput } from "../src/adapters/types.js";
import { git, worktreeAdd, worktreeSnapshot, worktreePatch, linkIntoWorktree } from "../src/git.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { packageRoot } from "../src/paths.js";
import { isAllowlisted } from "../src/orchestration/acceptance.js";
import { policyBlockReason } from "../src/orchestration/policy.js";
import { childEnv, classifyClaudeStatus, classifyCodexStatus } from "../src/permissions/auth.js";
import { globToRegExp, isDenied, normalizeRel } from "../src/permissions/scope.js";
import { redact } from "../src/redact.js";
import { loadSchema, validate } from "../src/schema.js";
import { canTransition, transition, TransitionError } from "../src/state/machine.js";
import { writeJsonAtomic } from "../src/state/store.js";
import type { DelegationRequest, Run, Task } from "../src/state/types.js";
import { baseRequest, CAN_SYMLINK, makeSandbox } from "./helpers.js";

describe("schema", () => {
  it("aceita pedido válido e rejeita campos extras, enum inválido e tipos errados", () => {
    const s = loadSchema("delegation-request");
    assert.deepEqual(validate(s, baseRequest("claude")), []);
    const bad = validate(s, { ...baseRequest("claude"), kind: "deploy", extra: 1, objective: 5 });
    assert.ok(bad.some((e) => e.includes("$.kind")));
    assert.ok(bad.some((e) => e.includes("$.extra")));
    assert.ok(bad.some((e) => e.includes("$.objective")));
  });
  it("valida o relatório do executor com tipos anuláveis", () => {
    const s = loadSchema("executor-report");
    const ok = { status: "completed", summary: "x", filesChanged: [], testsRun: [{ command: "t", exitCode: null, passed: false }], limitations: [], blockedReason: null };
    assert.deepEqual(validate(s, ok), []);
    assert.ok(validate(s, { ...ok, testsRun: [{ command: "t", exitCode: 1.5, passed: true }] }).length > 0);
  });
});

describe("LineSplitter (JSON fragmentado)", () => {
  it("reconstrói linhas partidas e caracteres multibyte divididos entre chunks", () => {
    const lines: string[] = [];
    const s = new LineSplitter((l) => lines.push(l));
    const buf = Buffer.from(`${JSON.stringify({ t: "ação 🚀" })}\n${JSON.stringify({ t: 2 })}\n`);
    for (let i = 0; i < buf.length; i += 3) s.push(buf.subarray(i, i + 3));
    s.end();
    assert.deepEqual(lines.map((l) => JSON.parse(l)), [{ t: "ação 🚀" }, { t: 2 }]);
  });
  it("emite a última linha sem quebra final e descarta linhas acima do limite", () => {
    const lines: string[] = [];
    const s = new LineSplitter((l) => lines.push(l), 50);
    s.push(`${"x".repeat(120)}\n{"ok":1}\n{"tail":`);
    s.push("true}");
    s.end();
    assert.equal(s.oversizeLines, 1);
    assert.deepEqual(lines, ['{"ok":1}', '{"tail":true}']);
  });
});

describe("escopo", () => {
  it("normaliza caminhos e rejeita traversal/absolutos", () => {
    assert.equal(normalizeRel("./src//a.ts"), "src/a.ts");
    assert.equal(normalizeRel("src/"), "src");
    assert.equal(normalizeRel("../etc/passwd"), null);
    assert.equal(normalizeRel("src/../../x"), null);
    assert.equal(normalizeRel("/etc/passwd"), null);
    assert.equal(normalizeRel("C:\\Windows"), null);
    assert.equal(normalizeRel("~/.ssh"), null);
  });
  it("aplica globs de negação, inclusive diretórios e caixa diferente", () => {
    const deny = DEFAULT_CONFIG.scope.deny;
    assert.ok(isDenied(".env", deny));
    assert.ok(isDenied("config/.ENV.local", deny));
    assert.ok(isDenied(".git/config", deny));
    assert.ok(isDenied(".git", deny));
    assert.ok(isDenied("keys/server.pem", deny));
    assert.equal(isDenied("src/env.ts", deny), null);
    assert.ok(globToRegExp("**/*.key").test("a/b/c.key"));
  });
});

describe("capacidades por --help", () => {
  it("detecta ausência de flag obrigatória e divergência versão × recursos", () => {
    const help = "Options:\n  -p, --print\n  --output-format <f>\n  --verbose\n  --tools <t>\n  --disallowedTools, --disallowed-tools <t>\n  --allowedTools <t>\n  --permission-mode <m>\n";
    const caps = capabilitiesFromHelp(help, "2.1.300", CLAUDE_FLAGS);
    assert.deepEqual(caps.missingRequired, ["--json-schema"]);
    assert.ok(caps.divergences.some((d) => d.includes("--permission-prompts")));
    assert.ok(compareVersions("2.1.114", "2.1.259") < 0);
  });
});

describe("autenticação", () => {
  it("classifica o status oficial do Claude sem guardar e-mail/org", () => {
    const sub = classifyClaudeStatus(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", email: "a@b.c", orgId: "x", subscriptionType: "max" }));
    assert.equal(sub.method, "subscription");
    assert.ok(!JSON.stringify(sub).includes("a@b.c"));
    assert.equal(classifyClaudeStatus(JSON.stringify({ loggedIn: true, authMethod: "api_key" })).method, "api_key");
    assert.equal(classifyClaudeStatus(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "vertex" })).method, "cloud");
    assert.equal(classifyClaudeStatus("not json").method, "unknown");
    assert.equal(classifyClaudeStatus(JSON.stringify({ loggedIn: false })).method, "none");
  });
  it("classifica o status oficial do Codex sem repetir o trecho da chave", () => {
    assert.equal(classifyCodexStatus("Logged in using ChatGPT").method, "subscription");
    const api = classifyCodexStatus("Logged in using an API key - sk-proj-***ABCD");
    assert.equal(api.method, "api_key");
    assert.ok(!api.detail.includes("ABCD"));
    assert.equal(classifyCodexStatus("Not logged in").method, "none");
    assert.equal(classifyCodexStatus("???").method, "unknown");
  });
  it("remove do ambiente do executor variáveis de API/gateway e da sessão do cérebro", () => {
    const { env, removed } = childEnv({ PATH: process.platform === "win32" ? "C:\\bin" : "/bin", ANTHROPIC_API_KEY: "k", OPENAI_BASE_URL: "u", CLAUDE_CODE_MESSAGING_TOKEN: "t", CLAUDECODE: "1", CODEX_HOME: "/h" }, { DUO_DEPTH: "1" });
    assert.deepEqual(Object.keys(env).sort(), ["CODEX_HOME", "DUO_DEPTH", "PATH"]);
    assert.deepEqual(removed, ["ANTHROPIC_API_KEY", "CLAUDECODE", "CLAUDE_CODE_MESSAGING_TOKEN", "OPENAI_BASE_URL"]);
  });
});

describe("redação de segredos", () => {
  it("remove chaves, bearer tokens e pares chave=valor", () => {
    const out = redact('sk-ant-api03-abcdefghijklmnop Bearer abcdefghijklmnopqrstu {"api_key":"supersecretvalue"} ghp_abcdefghijklmnopqrstuvwxyz');
    assert.ok(!out.includes("abcdefghijklmnop"));
    assert.ok(!out.includes("supersecretvalue"));
    assert.ok(out.includes("<redacted>"));
    assert.doesNotThrow(() => JSON.parse(redact(JSON.stringify({ text: 'password=abc\\"def123' }))));
  });
  it("não persiste raciocínio interno de nenhum dos clientes", () => {
    const c = sanitizeEventLine("codex", JSON.stringify({ type: "item.completed", item: { id: "1", type: "reasoning", text: "pensamento privado" } }));
    assert.ok(!c.includes("pensamento privado"));
    const a = sanitizeEventLine("claude", JSON.stringify({ type: "assistant", message: { content: [{ type: "thinking", thinking: "pensamento privado" }] } }));
    assert.ok(!a.includes("pensamento privado"));
  });
});

describe("máquina de estados", () => {
  it("aceita só transições válidas", () => {
    const task = { taskId: "task-x", state: "planned", history: [], outcome: null } as unknown as Task;
    transition(task, "approved", "ok");
    transition(task, "running", "ok");
    transition(task, "blocked", "timeout");
    transition(task, "approved", "retomada");
    assert.throws(() => transition(task, "succeeded", "pulo"), TransitionError);
    assert.equal(canTransition("succeeded", "running"), false);
    assert.equal(canTransition("cancelled", "approved"), false);
    assert.equal(task.history.length, 4);
  });
  it("escreve JSON de forma atômica", () => {
    const dir = mkdtempSync(join(tmpdir(), "duo-atomic-"));
    try {
      writeJsonAtomic(join(dir, "a", "b.json"), { x: 1 });
      writeJsonAtomic(join(dir, "a", "b.json"), { x: 2 });
      assert.deepEqual(JSON.parse(readFileSync(join(dir, "a", "b.json"), "utf8")), { x: 2 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("política", () => {
  const run = (over: Partial<Run> = {}): Run => ({ runId: "run-test01", brain: "claude", policy: "economico", createdAt: "", updatedAt: "", cancelled: false, invocations: 0, taskIds: [], decisions: [], nextStep: null, ...over });
  const req = (over: Record<string, unknown> = {}) => baseRequest("claude", over) as unknown as DelegationRequest;
  it("limita invocações por run e respeita a política econômica", () => {
    const cfg = structuredClone(DEFAULT_CONFIG);
    assert.equal(policyBlockReason(req(), cfg, run()), null);
    assert.match(policyBlockReason(req(), cfg, run({ invocations: 8 })) ?? "", /limite de 8/);
    assert.match(policyBlockReason(req({ reason: "second_opinion", kind: "review" }), cfg, run()) ?? "", /economico/);
    cfg.policy = "qualidade";
    cfg.limits.qualityBudgetAuthorized = true;
    assert.equal(policyBlockReason(req({ reason: "cross_review", kind: "review" }), cfg, run({ invocations: 3 })), null);
  });
  it("mantém o cérebro fixo no run e preserva a cota escolhida", () => {
    const cfg = structuredClone(DEFAULT_CONFIG);
    assert.match(policyBlockReason(req(), cfg, run({ brain: "codex" })) ?? "", /cérebro/);
    cfg.quotaPreference = "preserve-codex";
    assert.match(policyBlockReason(req(), cfg, run()) ?? "", /preserve-codex/);
    assert.equal(policyBlockReason(req({ reason: "user_requested" }), cfg, run()), null);
  });
  it("allowlist de aceite por prefixo exato de argv", () => {
    assert.ok(isAllowlisted(["npm", "test", "--", "-u"], [["npm", "test"]]));
    assert.ok(!isAllowlisted(["npm", "run", "deploy"], [["npm", "test"]]));
    assert.ok(!isAllowlisted(["npm"], [["npm", "test"]]));
  });
});

describe("adaptadores (argumentos, sem executar)", () => {
  const input = (kind: InvocationInput["kind"]): InvocationInput => {
    const artifactsDir = mkdtempSync(join(tmpdir(), "duo-art-"));
    return ({
    resolved: { ok: true, command: "/bin/x", prefixArgs: [], source: "path" },
    caps: { version: "1.0.0", flags: Object.fromEntries(["settingSources", "strictMcpConfig", "disableSlashCommands", "appendSystemPrompt", "resume", "model", "outputLastMessage", "config"].map((k) => [k, true])), missingRequired: [], divergences: [] },
    cfg: structuredClone(DEFAULT_CONFIG),
    cwd: "/proj",
    kind,
    prompt: "p",
    writableAbs: kind === "implement" ? [{ abs: "/proj/src", isDir: true }] : [],
    denyGlobs: [".env"],
    acceptanceArgv: [["npm", "test"]],
    needs: [],
    model: null,
    resumeSessionId: null,
    artifactsDir,
    env: { HOME: artifactsDir, CODEX_HOME: join(artifactsDir, ".codex") },
  });
  };
  it("Claude: leitura sem Edit/Bash; escrita limitada ao escopo; recursão negada; prompt por stdin", () => {
    const review = new ClaudeAdapter().plan(input("review"));
    assert.equal(review.args[review.args.indexOf("--tools") + 1], "Read,Grep,Glob");
    assert.ok(!review.args.includes("--allowedTools"));
    assert.ok(review.args.includes("Bash(codex *)") && review.args.includes("Bash(duo *)"));
    assert.ok(review.args.includes("--disable-slash-commands") && review.args.includes("--strict-mcp-config"));
    assert.ok(!review.args.includes("--bare"));
    assert.ok(!review.args.includes("--dangerously-skip-permissions"));
    assert.equal(review.stdin, "p");
    assert.ok(!review.args.includes("--permission-prompts"));
    const withPrompts = new ClaudeAdapter().plan({ ...input("review"), caps: { ...input("review").caps, flags: { ...input("review").caps.flags, permissionPrompts: true } } });
    assert.equal(withPrompts.args[withPrompts.args.indexOf("--permission-prompts") + 1], "none");
    const impl = new ClaudeAdapter().plan(input("implement"));
    assert.ok(impl.args.includes("Edit(//proj/src/**)"));
    assert.ok(impl.args.includes("Bash(npm test)") && impl.args.includes("Bash(npm test *)"));
    assert.ok(impl.args.includes("Read(//proj/.env)"));
  });
  it("Claude no Windows: regras de caminho na forma POSIX do Claude Code (C:\\x vira //c/x)", () => {
    const win = new ClaudeAdapter().plan({ ...input("implement"), cwd: "C:\\Users\\a\\proj", writableAbs: [{ abs: "C:\\Users\\a\\proj\\mult.js", isDir: false }, { abs: "D:\\w\\src", isDir: true }] });
    assert.ok(win.args.includes("Write(//c/Users/a/proj/mult.js)"), win.args.join(" "));
    assert.ok(win.args.includes("Edit(//d/w/src/**)"));
    assert.ok(win.args.includes("Read(//c/Users/a/proj/.env)"));
    assert.ok(!win.args.some((a) => a.includes(":/")));
    // Em workspace POSIX, `C:` é nome de pasta válido: glob relativo ao repositório, sem conversão de drive.
    const posix = new ClaudeAdapter().plan({ ...input("implement"), denyGlobs: ["C:/private/**"] });
    assert.ok(posix.args.includes("Read(//proj/C:/private/**)"), posix.args.join(" "));
  });
  it("Codex: sandbox read-only em revisão, workspace-write sem rede em implementação, prompt por stdin", () => {
    const review = new CodexAdapter().plan(input("review"));
    assert.equal(review.args[review.args.indexOf("--sandbox") + 1], "read-only");
    assert.equal(review.args.at(-1), "-");
    const impl = new CodexAdapter().plan(input("implement"));
    assert.equal(impl.args[impl.args.indexOf("--sandbox") + 1], "workspace-write");
    assert.ok(impl.args.includes("sandbox_workspace_write.network_access=false"));
    assert.ok(!impl.args.includes("danger-full-access"));
    // formato real de `codex exec resume` 0.157.1: sem --sandbox/--cd; sandbox via -c depois do subcomando
    const resumed = new CodexAdapter().plan({ ...input("implement"), resumeSessionId: "abc" });
    assert.deepEqual(resumed.args.slice(0, 3), ["exec", "resume", "--json"]);
    assert.ok(resumed.args.includes('sandbox_mode="workspace-write"'));
    assert.ok(!resumed.args.includes("--sandbox") && !resumed.args.includes("--cd"));
    assert.deepEqual(resumed.args.slice(-2), ["abc", "-"]);
  });
  it("classifica textos de erro de cota, autenticação e modelo", () => {
    assert.equal(classifyErrorText("You've hit your usage limit. Try again at 3:05 PM."), "quota");
    assert.equal(classifyErrorText("Login expired · Please run /login"), "auth");
    assert.equal(classifyErrorText("Selected model is at capacity. Please try a different model."), "capacity");
    assert.equal(classifyErrorText('API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'), "capacity");
    assert.equal(classifyErrorText("You've hit your usage limit. Try again at 3:05 PM."), "quota", "cota continua sendo cota");
    assert.equal(classifyErrorText("The 'gpt-x' model is not supported when using Codex"), "model_unavailable");
  });
});

describe("comparação de modelos", () => {
  it("alias casa por família; ID completo exige o mesmo modelo", async () => {
    const { modelMatches } = await import("../src/orchestration/delegate.js");
    assert.ok(modelMatches("opus", "claude-opus-5-5"));
    assert.ok(modelMatches("claude-opus-5-5", "claude-opus-5-5"));
    assert.ok(!modelMatches("claude-opus-5-5", "claude-opus-5-5[1m]"), "variante [1m] tem cobrança própria: não é o mesmo modelo");
    assert.ok(modelMatches("claude-haiku-4-5", "claude-haiku-4-5-20251001"), "sufixo de data é o mesmo modelo");
    assert.ok(!modelMatches("claude-opus-5-5", "claude-opus-4-7"));
    assert.ok(!modelMatches("sonnet", "claude-opus-4-7"));
  });
});

describe("redação não corrompe identificadores", () => {
  it("IDs de task/run e caminhos permanecem intactos", () => {
    const id = "task-20260926134653-cc6bdb";
    assert.equal(redact(`/repo/.duo/runs/run-20260926134653-e6722d/tasks/${id}/task.json`), `/repo/.duo/runs/run-20260926134653-e6722d/tasks/${id}/task.json`);
    assert.equal(redact("sk-proj-abcdefghijklmnopqrstuv"), "<redacted>");
  });
});

describe("exemplos da documentação", () => {
  it("os pedidos em examples/ passam no schema", async () => {
    const { readdirSync } = await import("node:fs");
    const { packageRoot } = await import("../src/paths.js");
    const dir = join(packageRoot(), "examples");
    const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
    assert.ok(files.length >= 2);
    for (const f of files) assert.deepEqual(validate(loadSchema("delegation-request"), JSON.parse(readFileSync(join(dir, f), "utf8"))), [], f);
  });
});

describe("duo init: comando gravado nas skills", () => {
  it("usa `duo` quando o PATH aponta para esta instalação; senão, o caminho absoluto", { skip: !CAN_SYMLINK && "symlink indisponível" }, async () => {
    const { symlinkSync } = await import("node:fs");
    const { duoCliCommand } = await import("../src/cli/init.js");
    const { cliEntry } = await import("../src/paths.js");
    const bin = mkdtempSync(join(tmpdir(), "duo-bin-"));
    try {
      assert.equal(duoCliCommand({ PATH: bin }), `node "${cliEntry()}"`);
      symlinkSync(cliEntry(), join(bin, "duo"));
      assert.equal(duoCliCommand({ PATH: bin }), "duo");
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });
});

describe("skills distribuídas", () => {
  it("frontmatter YAML das skills é válido: valor sem aspas não contém ': ' nem ' #'", () => {
    for (const brain of ["claude", "codex"]) {
      // CRLF vem de checkouts Windows com core.autocrlf=true.
      const text = readFileSync(join(packageRoot(), "skills", brain, "duo-delegate", "SKILL.md"), "utf8").replace(/\r\n/g, "\n");
      const fm = (text.split("\n---")[0] ?? "").replace(/^---\n/, "");
      for (const line of fm.split("\n").filter(Boolean)) {
        const m = /^([A-Za-z-]+):\s(.*)$/.exec(line);
        assert.ok(m, `linha de frontmatter inválida em ${brain}: ${line.slice(0, 60)}`);
        const key = m?.[1] ?? "", value = m?.[2] ?? "";
        if (!/^["']/.test(value)) assert.ok(!/: | #/.test(value), `${brain}/${key}: valor sem aspas com ': ' ou ' #' quebra o YAML`);
      }
    }
  });
});

describe("snapshot de worktree", () => {
  it("worktreeSnapshot leva modificação rastreada e arquivo novo; ignora .gitignore, negados e .duo/", () => {
    const s = makeSandbox();
    try {
      s.write(".gitignore", "ignorado/\n");
      s.write("protegido.txt", "original\n"); s.git("add", ".gitignore", "protegido.txt"); s.git("commit", "-qm", "base protegida");
      const head = s.git("rev-parse", "HEAD").trim(), wt = join(s.tmp, "wt");
      s.write("src/app.ts", "rascunho\n"); s.write("novo.txt", "novo\n");
      s.write("protegido.txt", "não copiar\n"); s.write("privado.txt", "não copiar\n");
      s.write("ignorado/cache", "ignorado"); s.write(".duo/estado", "privado");
      assert.equal(worktreeAdd(s.root, wt, head).ok, true);
      const snap = worktreeSnapshot(s.root, wt, { deny: ["protegido.txt", "privado.txt"], maxBytes: 1024 });
      assert.equal(snap.ok, true, JSON.stringify(snap));
      if (!snap.ok) return;
      assert.ok(snap.snapshot);
      assert.equal(git(wt, ["rev-parse", `${snap.snapshot}^`]).stdout.trim(), head);
      assert.equal(readFileSync(join(wt, "src/app.ts"), "utf8"), "rascunho\n");
      assert.equal(readFileSync(join(wt, "novo.txt"), "utf8"), "novo\n");
      assert.equal(readFileSync(join(wt, "protegido.txt"), "utf8"), "original\n");
      for (const rel of ["privado.txt", "ignorado/cache", ".duo/estado"]) assert.equal(existsSync(join(wt, rel)), false);
      assert.equal(s.git("rev-parse", "HEAD").trim(), head);
    } finally { s.cleanup(); }
  });
  it("snapshot recusa arquivo com filtro alterado e aceita o ponteiro intacto", () => {
    const s = makeSandbox();
    try {
      const rel = "arte final.bin", wt = join(s.tmp, "wt");
      s.write(".gitattributes", "*.bin filter=lfs\n");
      const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"0".repeat(64)}\nsize 4\n`;
      s.git("config", "filter.lfs.process", "");
      s.git("config", "filter.lfs.clean", "cat"); s.git("config", "filter.lfs.smudge", "cat"); s.git("config", "filter.lfs.required", "false"); // o git-lfs do sistema (Git for Windows) não roda no checkout
      s.write(rel, pointer);
      s.git("add", ".gitattributes", rel); s.git("commit", "-qm", "ponteiro");
      assert.equal(worktreeAdd(s.root, wt, "HEAD").ok, true);
      const snapshot = () => worktreeSnapshot(s.root, wt, { deny: [], maxBytes: 1024 });
      assert.equal(snapshot().ok, true);
      writeFileSync(join(s.root, rel), Buffer.from([0, 1, 2, 3]));
      const result = snapshot();
      assert.ok(!result.ok);
      assert.match(result.error, /filter=lfs.*arte final\.bin/);
      assert.equal(readFileSync(join(wt, rel), "utf8"), pointer);
    } finally { s.cleanup(); }
  });
  it("snapshot recusa filter=unset quando a config define um driver com esse nome", () => {
    const s = makeSandbox();
    try {
      const wt = join(s.tmp, "wt");
      s.write(".gitattributes", "*.bin filter=unset\n");
      s.git("config", "filter.unset.clean", "cat");
      s.write("a.bin", "ponteiro\n");
      s.git("add", "."); s.git("commit", "-qm", "base");
      assert.equal(worktreeAdd(s.root, wt, "HEAD").ok, true);
      assert.equal(worktreeSnapshot(s.root, wt, { deny: [], maxBytes: 1024 }).ok, true);
      s.write("a.bin", "conteudo bruto\n");
      const result = worktreeSnapshot(s.root, wt, { deny: [], maxBytes: 1024 });
      assert.ok(!result.ok);
      assert.match(result.error, /filter=unset.*a\.bin/);
    } finally { s.cleanup(); }
  });
  it("snapshot recusa arquivo com regra de filtro só no índice vivo, sem gravar o texto em claro", () => {
    const s = makeSandbox();
    try {
      const wt = join(s.tmp, "wt");
      s.write("a.txt", "a\n"); s.git("add", "a.txt"); s.git("commit", "-qm", "sem regra");
      assert.equal(worktreeAdd(s.root, wt, "HEAD").ok, true);
      // regra staged antes da delegação; o disco e o HEAD não a têm (e então o git não consulta o índice)
      s.write(".gitattributes", "*.sec filter=crypt\n"); s.git("add", ".gitattributes"); s.write(".gitattributes", "# sem regra\n");
      s.write("x.sec", "texto-claro-do-indice\n");
      const result = worktreeSnapshot(s.root, wt, { deny: [], maxBytes: 1024 });
      assert.ok(!result.ok);
      assert.match(result.error, /filter=crypt.*x\.sec/);
      const id = childProcess.spawnSync("git", ["hash-object", "--stdin"], { cwd: s.root, input: "texto-claro-do-indice\n", encoding: "utf8" }).stdout.trim();
      assert.notEqual(childProcess.spawnSync("git", ["cat-file", "-e", id], { cwd: s.root }).status, 0);
    } finally { s.cleanup(); }
  });
  it("snapshot confere os atributos da worktree: .gitattributes ignorado na origem não libera arquivo LFS", () => {
    const s = makeSandbox();
    try {
      const wt = join(s.tmp, "wt");
      s.write(".gitattributes", "*.bin filter=lfs\n");
      s.write(".gitignore", "sub/.gitattributes\n");
      s.git("config", "filter.lfs.process", ""); // o process do usuário venceria o clean
      s.git("config", "filter.lfs.clean", "cat"); s.git("config", "filter.lfs.smudge", "cat"); s.git("config", "filter.lfs.required", "false"); // o git-lfs do sistema (Git for Windows) não roda no checkout
      s.git("add", "."); s.git("commit", "-qm", "base");
      assert.equal(worktreeAdd(s.root, wt, "HEAD").ok, true);
      s.write("sub/.gitattributes", "*.bin -filter\n"); // só na origem: ignorado, não é copiado
      s.write("sub/novo.bin", "conteudo bruto\n");
      const result = worktreeSnapshot(s.root, wt, { deny: [], maxBytes: 1024 });
      assert.ok(!result.ok);
      assert.match(result.error, /filter=lfs.*sub\/novo\.bin/);
    } finally { s.cleanup(); }
  });
  it("snapshot recusado pelos atributos da worktree não grava o conteúdo bruto rastreado no banco de objetos", () => {
    const s = makeSandbox();
    try {
      const wt = join(s.tmp, "wt");
      s.write(".gitattributes", "*.bin filter=lfs\n");
      s.write(".gitignore", "sub/.gitattributes\n");
      s.write("sub/a.bin", "ponteiro\n");
      s.git("config", "filter.lfs.process", ""); // o process do usuário venceria o clean
      s.git("config", "filter.lfs.clean", "cat"); s.git("config", "filter.lfs.smudge", "cat"); s.git("config", "filter.lfs.required", "false"); // o git-lfs do sistema (Git for Windows) não roda no checkout
      s.git("add", "."); s.git("commit", "-qm", "base");
      assert.equal(worktreeAdd(s.root, wt, "HEAD").ok, true);
      s.write("sub/.gitattributes", "*.bin -filter\n");
      const raw = "conteudo bruto unico 7f3a\n";
      s.write("sub/a.bin", raw);
      const result = worktreeSnapshot(s.root, wt, { deny: [], maxBytes: 1024 });
      assert.ok(!result.ok);
      assert.match(result.error, /filter=lfs.*sub\/a\.bin/);
      const oid = childProcess.spawnSync("git", ["hash-object", "--no-filters", "--stdin"], { cwd: s.root, input: raw, encoding: "utf8" }).stdout.trim();
      assert.match(oid, /^[0-9a-f]{40,64}$/);
      assert.notEqual(childProcess.spawnSync("git", ["cat-file", "-e", oid], { cwd: s.root }).status, 0);
    } finally { s.cleanup(); }
  });
  it("driver chamado unspecified não bloqueia arquivo sem atributo de filtro", () => {
    const s = makeSandbox();
    try {
      const wt = join(s.tmp, "wt");
      s.git("config", "filter.unspecified.clean", "cat");
      s.write("README.md", "a\n"); s.git("add", "."); s.git("commit", "-qm", "base");
      assert.equal(worktreeAdd(s.root, wt, "HEAD").ok, true);
      s.write("README.md", "editado\n");
      assert.equal(worktreeSnapshot(s.root, wt, { deny: [], maxBytes: 1024 }).ok, true);
    } finally { s.cleanup(); }
  });
  it("snapshot preserva gitlink só no índice", () => {
    const s = makeSandbox();
    try {
      // repositório aninhado com commit: o diff da árvore traz "Subproject commit", que só o índice registra
      const inner = join(s.root, "vendor"); mkdirSync(inner);
      const gi = (...a: string[]) => {
        const r = childProcess.spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd: inner, encoding: "utf8" });
        assert.equal(r.status, 0, r.stderr);
        return r.stdout;
      };
      gi("init", "-q"); writeFileSync(join(inner, "x"), "x\n"); gi("add", "x"); gi("commit", "-qm", "x");
      const head = gi("rev-parse", "HEAD").trim();
      s.git("add", "vendor");
      const wt = join(s.tmp, "wt"); assert.equal(worktreeAdd(s.root, wt, "HEAD").ok, true);
      const snap = worktreeSnapshot(s.root, wt, { deny: [], maxBytes: 1 << 20 });
      assert.ok(snap.ok && snap.snapshot, JSON.stringify(snap));
      assert.match(git(wt, ["ls-files", "-s", "vendor"]).stdout, new RegExp(`^160000 ${head} `));
    } finally { s.cleanup(); }
  });
  it("snapshot recusa arquivo com filtro no commit-base mesmo com o .gitattributes apagado no checkout", () => {
    const s = makeSandbox();
    try {
      const wt = join(s.tmp, "wt");
      s.write(".gitattributes", "*.bin filter=lfs\n"); s.write("a.bin", "ponteiro\n");
      s.git("config", "filter.lfs.process", ""); // o process do usuário venceria o clean
      s.git("config", "filter.lfs.clean", "cat"); s.git("config", "filter.lfs.smudge", "cat"); s.git("config", "filter.lfs.required", "false"); // o git-lfs do sistema (Git for Windows) não roda no checkout
      s.git("add", "."); s.git("commit", "-qm", "base");
      assert.equal(worktreeAdd(s.root, wt, "HEAD").ok, true);
      s.git("rm", "-q", ".gitattributes");
      s.write("a.bin", "conteudo comum\n");
      const snap = worktreeSnapshot(s.root, wt, { deny: [], maxBytes: 1024 });
      assert.equal(snap.ok, false, JSON.stringify(snap));
      assert.match("error" in snap ? snap.error : "", /filtro do git \(filter=lfs\).*a\.bin/);
      const blob = childProcess.spawnSync("git", ["hash-object", "--no-filters", join(s.root, "a.bin")], { cwd: s.root, encoding: "utf8" }).stdout.trim();
      assert.notEqual(childProcess.spawnSync("git", ["cat-file", "-e", blob], { cwd: s.root }).status, 0);
    } finally { s.cleanup(); }
  });
  it("snapshot recusa quando o git não consegue ler um arquivo de atributos", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
    const s = makeSandbox();
    try {
      const wt = join(s.tmp, "wt"), attrs = join(s.tmp, "atributos");
      writeFileSync(attrs, "*.bin filter=lfs\n");
      s.git("config", "core.attributesFile", attrs);
      s.git("config", "filter.lfs.process", ""); // o process do usuário venceria o clean
      s.git("config", "filter.lfs.clean", "cat"); s.git("config", "filter.lfs.smudge", "cat"); s.git("config", "filter.lfs.required", "false"); // o git-lfs do sistema (Git for Windows) não roda no checkout
      s.write("a.bin", "x\n"); s.git("add", "."); s.git("commit", "-qm", "base");
      assert.equal(worktreeAdd(s.root, wt, "HEAD").ok, true);
      chmodSync(attrs, 0);
      s.write("a.bin", "conteudo bruto\n");
      const result = worktreeSnapshot(s.root, wt, { deny: [], maxBytes: 1024 });
      assert.ok(!result.ok);
      assert.match(result.error, /atributos de filtro/);
    } finally { s.cleanup(); }
  });
  it("snapshot funciona com GIT_TRACE ligado (rastreio no stderr não é aviso de atributo)", () => {
    const s = makeSandbox();
    const prev = process.env.GIT_TRACE;
    try {
      const wt = join(s.tmp, "wt");
      assert.equal(worktreeAdd(s.root, wt, "HEAD").ok, true);
      s.write("comum.txt", "novo\n");
      process.env.GIT_TRACE = "1";
      const snap = worktreeSnapshot(s.root, wt, { deny: [], maxBytes: 1024 });
      assert.ok(snap.ok && snap.snapshot, JSON.stringify(snap));
    } finally {
      if (prev === undefined) delete process.env.GIT_TRACE; else process.env.GIT_TRACE = prev;
      s.cleanup();
    }
  });
  it("snapshot funciona com Trace2 ligado na config global (trace2.normalTarget=2)", () => {
    const s = makeSandbox();
    const prev = process.env.GIT_CONFIG_GLOBAL;
    try {
      const wt = join(s.tmp, "wt"), global = join(s.tmp, "global.cfg");
      assert.equal(worktreeAdd(s.root, wt, "HEAD").ok, true);
      s.write("comum.txt", "novo\n");
      writeFileSync(global, "[trace2]\n\tnormalTarget = 2\n");
      process.env.GIT_CONFIG_GLOBAL = global;
      const snap = worktreeSnapshot(s.root, wt, { deny: [], maxBytes: 1024 });
      assert.ok(snap.ok && snap.snapshot, JSON.stringify(snap));
    } finally {
      if (prev === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = prev;
      s.cleanup();
    }
  });
  it("snapshot aplica link rastreado editado ou apagado com core.symlinks=false (link guardado como arquivo)", () => {
    for (const change of ["editado", "apagado"] as const) {
      const s = makeSandbox();
      try {
        const wt = join(s.tmp, "wt");
        s.git("config", "core.symlinks", "false"); s.git("config", "core.fileMode", "true");
        s.write("alvo.txt", "a\n"); s.write("outro.txt", "b\n"); s.write("link", "alvo.txt");
        s.git("add", "alvo.txt", "outro.txt");
        s.git("update-index", "--add", "--cacheinfo", `120000,${s.git("hash-object", "-w", "link").trim()},link`);
        s.git("commit", "-qm", "link");
        assert.equal(worktreeAdd(s.root, wt, "HEAD").ok, true);
        if (change === "editado") s.write("link", "outro.txt"); else rmSync(join(s.root, "link"));
        const snap = worktreeSnapshot(s.root, wt, { deny: [], maxBytes: 1024 });
        assert.ok(snap.ok && snap.snapshot, `${change}: ${JSON.stringify(snap)}`);
        if (change === "editado") assert.equal(readFileSync(join(wt, "link"), "utf8"), "outro.txt");
        else assert.equal(existsSync(join(wt, "link")), false);
      } finally { s.cleanup(); }
    }
  });
  it("worktreeSnapshot acima de maxBytes falha sem copiar", () => {
    const s = makeSandbox();
    try {
      const wt = join(s.tmp, "wt");
      worktreeAdd(s.root, wt, "HEAD");
      s.write("src/app.ts", "rascunho"); s.write("build/grande", "x".repeat(4096));
      const snap = worktreeSnapshot(s.root, wt, { deny: [], maxBytes: 1024 });
      assert.equal(snap.ok, false); assert.match(JSON.stringify(snap), /4096|4104/);
      assert.equal(existsSync(join(wt, "build/grande")), false);
      assert.equal(readFileSync(join(wt, "src/app.ts"), "utf8"), "export const app = 1;\n");
    } finally { s.cleanup(); }
  });
  it("snapshot e patch ignoram cor forçada, noprefix e diff externo da config do usuário", () => {
    const s = makeSandbox();
    try {
      s.git("config", "color.ui", "always"); s.git("config", "color.diff", "always");
      s.git("config", "diff.noprefix", "true"); s.git("config", "diff.external", "/bin/false");
      s.write("src/app.ts", "rascunho do cérebro\n");
      const wt = join(s.tmp, "wt"); assert.equal(worktreeAdd(s.root, wt, "HEAD").ok, true);
      const snap = worktreeSnapshot(s.root, wt, { deny: [], maxBytes: 1 << 20 });
      assert.equal(snap.ok, true, JSON.stringify(snap));
      if (!snap.ok || !snap.snapshot) return;
      assert.equal(readFileSync(join(wt, "src/app.ts"), "utf8"), "rascunho do cérebro\n");
      writeFileSync(join(wt, "src/app.ts"), "rascunho do cérebro\nexecutor\n");
      const p = worktreePatch(wt, snap.snapshot);
      assert.equal(p.ok, true); assert.deepEqual(p.files, ["src/app.ts"]);
      assert.ok(!p.patch.includes("\u001b["), "patch sem códigos ANSI");
      assert.match(p.patch, /^diff --git a\/src\/app\.ts b\/src\/app\.ts/m);
    } finally { s.cleanup(); }
  });
  it("arquivo novo forçado com git add -f que bate no .gitignore entra no snapshot e no patch", () => {
    const s = makeSandbox();
    try {
      s.write(".gitignore", "*.log\n"); s.git("add", ".gitignore"); s.git("commit", "-qm", "ignora logs");
      s.write("forcado.log", "v1\n"); s.git("add", "-f", "forcado.log");
      const wt = join(s.tmp, "wt"); assert.equal(worktreeAdd(s.root, wt, "HEAD").ok, true);
      const snap = worktreeSnapshot(s.root, wt, { deny: [], maxBytes: 1 << 20 });
      assert.equal(snap.ok, true, JSON.stringify(snap));
      assert.ok(snap.ok && snap.snapshot, "o arquivo forçado entra no snapshot");
      assert.equal(git(wt, ["ls-files", "forcado.log"]).stdout.trim(), "forcado.log");
      writeFileSync(join(wt, "forcado.log"), "v2\n");
      assert.deepEqual(worktreePatch(wt, snap.snapshot).files, ["forcado.log"]);
    } finally { s.cleanup(); }
  });
  it("snapshot não copia link não rastreado que aponta para fora do projeto ou para arquivo negado", { skip: !CAN_SYMLINK && "symlink indisponível (Windows sem admin/modo desenvolvedor)" }, () => {
    const s = makeSandbox();
    try {
      const fora = join(s.tmp, "segredo-fora.txt"); writeFileSync(fora, "fora\n");
      s.write(".env", "TOKEN=x\n"); s.write("ok.txt", "ok\n");
      symlinkSync(fora, join(s.root, "atalho-fora"));
      symlinkSync(".env", join(s.root, "atalho-env"));
      symlinkSync("ok.txt", join(s.root, "atalho-ok"));
      symlinkSync(join(s.root, "ok.txt"), join(s.root, "atalho-absoluto"));
      symlinkSync("src", join(s.root, "atalho-dir"));
      const wt = join(s.tmp, "wt"); assert.equal(worktreeAdd(s.root, wt, "HEAD").ok, true);
      const snap = worktreeSnapshot(s.root, wt, { deny: [".env"], maxBytes: 1 << 20 });
      assert.equal(snap.ok, true, JSON.stringify(snap));
      assert.equal(existsSync(join(wt, "atalho-fora")) || lexists(join(wt, "atalho-fora")), false);
      assert.equal(lexists(join(wt, "atalho-env")), false);
      assert.equal(lexists(join(wt, "atalho-ok")), true);
      assert.equal(lexists(join(wt, "atalho-absoluto")), false, "link absoluto voltaria ao projeto real");
      assert.equal(lexists(join(wt, "atalho-dir")), false, "link de diretório pode esconder caminho negado");
    } finally { s.cleanup(); }
  });
  it("snapshot recusa link rastreado (staged) inseguro e aceita o seguro", { skip: !CAN_SYMLINK && "symlink indisponível (Windows sem admin/modo desenvolvedor)" }, () => {
    const casos: Array<[string, (root: string, tmp: string) => void, boolean]> = [
      ["para .env negado", (root) => symlinkSync(".env", join(root, "alias")), false],
      ["absoluto", (root) => symlinkSync(join(root, "ok.txt"), join(root, "alias")), false],
      ["para fora do projeto", (root, tmp) => { writeFileSync(join(tmp, "fora.txt"), "fora\n"); symlinkSync(join("..", "fora.txt"), join(root, "alias")); }, false],
      ["para diretório", (root) => symlinkSync("src", join(root, "alias")), false],
      ["relativo para arquivo permitido", (root) => symlinkSync("ok.txt", join(root, "alias")), true],
    ];
    for (const [nome, criar, aceito] of casos) {
      const s = makeSandbox();
      try {
        s.write(".env", "TOKEN=x\n"); s.write("ok.txt", "ok\n"); s.write("src/app.ts", "x\n");
        s.git("add", "ok.txt", "src/app.ts"); s.git("commit", "-qm", "base");
        criar(s.root, s.tmp); s.git("add", "alias");
        const wt = join(s.tmp, "wt"); assert.equal(worktreeAdd(s.root, wt, "HEAD").ok, true);
        const snap = worktreeSnapshot(s.root, wt, { deny: [".env"], maxBytes: 1 << 20 });
        assert.equal(snap.ok, aceito, `${nome}: ${JSON.stringify(snap)}`);
        if (!aceito) {
          assert.equal(lexists(join(wt, "alias")), false, `${nome}: o link não pode chegar à worktree`);
          assert.ok(!snap.ok && !snap.error.includes(".env\""), `${nome}: a mensagem não revela o alvo`);
        } else assert.equal(lexists(join(wt, "alias")), true, nome);
      } finally { s.cleanup(); }
    }
  });
  it("link staged para arquivo permitido ainda não rastreado é aceito", { skip: !CAN_SYMLINK && "symlink indisponível (Windows sem admin/modo desenvolvedor)" }, () => {
    const s = makeSandbox();
    try {
      s.write("base.txt", "x\n"); s.git("add", "base.txt"); s.git("commit", "-qm", "base");
      s.write("novo.txt", "novo\n"); symlinkSync("novo.txt", join(s.root, "alias")); s.git("add", "alias");
      const wt = join(s.tmp, "wt"); assert.equal(worktreeAdd(s.root, wt, "HEAD").ok, true);
      const snap = worktreeSnapshot(s.root, wt, { deny: [], maxBytes: 1 << 20 });
      assert.equal(snap.ok, true, JSON.stringify(snap));
      assert.equal(readFileSync(join(wt, "alias"), "utf8"), "novo\n");
    } finally { s.cleanup(); }
  });
  it("link já commitado e inalterado não é afetado pelo snapshot", { skip: !CAN_SYMLINK && "symlink indisponível (Windows sem admin/modo desenvolvedor)" }, () => {
    const s = makeSandbox();
    try {
      s.write("ok.txt", "ok\n"); symlinkSync("ok.txt", join(s.root, "alias"));
      s.git("add", "ok.txt", "alias"); s.git("commit", "-qm", "link commitado");
      s.write("src/app.ts", "rascunho\n");
      const wt = join(s.tmp, "wt"); assert.equal(worktreeAdd(s.root, wt, "HEAD").ok, true);
      const snap = worktreeSnapshot(s.root, wt, { deny: [], maxBytes: 1 << 20 });
      assert.equal(snap.ok, true, JSON.stringify(snap));
      assert.equal(lexists(join(wt, "alias")), true);
    } finally { s.cleanup(); }
  });
  it("arquivo negado que muda depois da enumeração nunca entra no snapshot", (t) => {
    const s = makeSandbox();
    try {
      s.write("negado.txt", "limpo\n"); s.git("add", "negado.txt"); s.git("commit", "-qm", "negado limpo");
      s.write("src/app.ts", "rascunho\n");
      const wt = join(s.tmp, "wt"); assert.equal(worktreeAdd(s.root, wt, "HEAD").ok, true);
      const original = childProcess.spawnSync;
      let mutated = false;
      t.mock.method(childProcess, "spawnSync", ((cmd: string, args: readonly string[], opts: object) => {
        const i = args.indexOf("diff"); // depois das opções globais (-c ...) que desligam os hooks
        if (i >= 0 && /^[0-9a-f]{40,64}$/.test(String(args[i + 1])) && args.includes("--binary")) { writeFileSync(join(s.root, "negado.txt"), "SEGREDO\n"); mutated = true; }
        return original(cmd, args, opts as never);
      }) as typeof childProcess.spawnSync);
      syncBuiltinESMExports();
      const snap = worktreeSnapshot(s.root, wt, { deny: ["negado.txt"], maxBytes: 1 << 20 });
      t.mock.restoreAll(); syncBuiltinESMExports();
      assert.equal(mutated, true);
      assert.equal(snap.ok, true, JSON.stringify(snap));
      assert.equal(readFileSync(join(wt, "negado.txt"), "utf8"), "limpo\n");
      if (snap.ok && snap.snapshot) assert.ok(!git(wt, ["show", `${snap.snapshot}:negado.txt`]).stdout.includes("SEGREDO"));
    } finally { s.cleanup(); }
  });
  it("arquivo commitado que virou diretório com segredo negado não leva o segredo ao snapshot", () => {
    const s = makeSandbox();
    try {
      s.write("config", "valor\n"); s.git("add", "config"); s.git("commit", "-qm", "config arquivo");
      s.git("rm", "-q", "--cached", "config"); rmSync(join(s.root, "config"));
      s.write("config/.env", "SEGREDO=1\n"); s.write("config/app.json", "{}\n");
      s.git("add", "-f", "config/.env", "config/app.json");
      const wt = join(s.tmp, "wt"); assert.equal(worktreeAdd(s.root, wt, "HEAD").ok, true);
      const snap = worktreeSnapshot(s.root, wt, { deny: ["**/.env"], maxBytes: 1 << 20 });
      assert.equal(existsSync(join(wt, "config/.env")), false, JSON.stringify(snap));
      if (snap.ok && snap.snapshot) assert.equal(git(wt, ["ls-files", "config/.env"]).stdout.trim(), "");
    } finally { s.cleanup(); }
  });
  it("snapshot, patch e apply funcionam com core.autocrlf=true (checkout em CRLF, como no Windows)", () => {
    const s = makeSandbox();
    try {
      s.git("config", "core.autocrlf", "true");
      s.write("texto.txt", "a\nb\nc\n"); s.git("add", "texto.txt"); s.git("commit", "-qm", "texto");
      rmSync(join(s.root, "texto.txt")); s.git("checkout", "-q", "--", "texto.txt");
      writeFileSync(join(s.root, "texto.txt"), "a\r\nB\r\nc\r\n");
      const wt = join(s.tmp, "wt"); assert.equal(worktreeAdd(s.root, wt, "HEAD").ok, true);
      const snap = worktreeSnapshot(s.root, wt, { deny: [], maxBytes: 1 << 20 });
      assert.equal(snap.ok, true, JSON.stringify(snap));
      if (!snap.ok || !snap.snapshot) return;
      assert.equal(readFileSync(join(wt, "texto.txt"), "utf8"), "a\r\nB\r\nc\r\n");
      writeFileSync(join(wt, "texto.txt"), "a\r\nB\r\nc\r\nd\r\n");
      const p = worktreePatch(wt, snap.snapshot);
      assert.equal(p.ok, true); assert.deepEqual(p.files, ["texto.txt"]);
      const patchFile = join(s.tmp, "x.patch"); writeFileSync(patchFile, p.patch);
      assert.equal(git(s.root, ["apply", "--check", patchFile]).ok, true);
      assert.equal(git(s.root, ["apply", patchFile]).ok, true);
      assert.equal(readFileSync(join(s.root, "texto.txt"), "utf8"), "a\r\nB\r\nc\r\nd\r\n");
    } finally { s.cleanup(); }
  });
  it("worktreePatch recusa link com destino relativo a uma unidade (D:x)", { skip: !CAN_SYMLINK && "symlink indisponível" }, () => {
    const s = makeSandbox();
    try {
      const wt = join(s.tmp, "wt"); worktreeAdd(s.root, wt, "HEAD");
      symlinkSync("D:fora.txt", join(wt, "l"));
      const p = worktreePatch(wt, "HEAD");
      assert.equal(p.ok, false);
      assert.match(String(p.error), /link simbólico que aponta para fora/);
    } finally { s.cleanup(); }
  });
  it("cópia parcial de um arquivo privado no snapshot fica privada", { skip: process.platform === "win32" }, (t) => {
    const s = makeSandbox();
    try {
      const wt = join(s.tmp, "wt"); assert.equal(worktreeAdd(s.root, wt, "HEAD").ok, true);
      // umask 077: o blob sai 0400 e o arquivo 0600 passa a conferência do banco de objetos
      const mask = process.umask(0o077); t.after(() => { process.umask(mask); });
      writeFileSync(join(s.root, "priv.txt"), Buffer.alloc(3 << 20, 1), { mode: 0o600 });
      s.write("src/app.ts", "rascunho\n"); // mudança rastreada: o diff roda entre a contagem e a cópia
      const original = childProcess.spawnSync;
      let grown = false;
      t.mock.method(childProcess, "spawnSync", ((cmd: string, args: readonly string[], opts: object) => {
        const r = original(cmd, args, opts as never);
        // depois da contagem de tamanhos e antes da cópia: o arquivo cresce e a cópia para no meio
        if (!grown && args.includes("--binary")) { appendFileSync(join(s.root, "priv.txt"), Buffer.alloc(1 << 20, 2)); grown = true; }
        return r;
      }) as typeof childProcess.spawnSync);
      syncBuiltinESMExports();
      const snap = worktreeSnapshot(s.root, wt, { deny: [], maxBytes: 64 << 20 });
      t.mock.restoreAll(); syncBuiltinESMExports();
      assert.equal(grown, true);
      assert.ok(!snap.ok);
      assert.match(snap.error, /mudou durante o snapshot/);
      assert.ok(statSync(join(wt, "priv.txt")).size > 0, "cópia parcial");
      assert.equal(statSync(join(wt, "priv.txt")).mode & 0o077, 0);
    } finally { s.cleanup(); }
  });
  it("worktreePatch exclui links", () => {
    const s = makeSandbox();
    try {
      s.write("node_modules/pacote/index.js", "export {};\n");
      const wt = join(s.tmp, "wt"); worktreeAdd(s.root, wt, "HEAD");
      const links = linkIntoWorktree(s.root, wt, ["node_modules"]);
      assert.deepEqual(links.failed, []); assert.deepEqual(links.linked, ["node_modules"]);
      writeFileSync(join(wt, "src/app.ts"), "executor\n");
      const p = worktreePatch(wt, "HEAD", links.linked);
      assert.equal(p.ok, true); assert.deepEqual(p.files, ["src/app.ts"]);
      assert.ok(!p.patch.includes("node_modules"));
    } finally { s.cleanup(); }
  });
});
