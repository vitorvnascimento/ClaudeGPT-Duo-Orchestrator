// GeminiAdapter: plano de invocação (tarefa 6) e leitura do stream (tarefa 7). Offline.
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { AGY_FLAGS, capabilitiesFromHelp } from "../src/adapters/capabilities.js";
import { GEMINI_IMAGE_VERIFIED, GeminiAdapter, isImageVerifiedAgy } from "../src/adapters/gemini.js";
import { validateGeminiArgv } from "../src/adapters/gemini-argv.js";
import type { InvocationInput } from "../src/adapters/types.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { packageRoot } from "../src/paths.js";

const HELP = readFileSync(join(packageRoot(), "tests", "fixtures", "agy", "help-1.5.3.txt"), "utf8");
// Fixture comum do macOS (perfil sandbox-exec): plataforma fixa, roda igual em qualquer sistema.
const VERIFIED = [{ version: "1.5.3", platform: "darwin" as const }];
const PROMPT = "SEGREDO-DO-PROMPT objetivo confidencial";
let dirs: string[] = [];
afterEach(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); dirs = []; });

function input(over: Partial<InvocationInput> = {}, help = HELP, version: string | null = "1.5.3"): InvocationInput {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "duo-gem-ad-")));
  dirs.push(base);
  const home = join(base, "home");
  mkdirSync(join(home, "tmp"), { recursive: true });
  mkdirSync(join(base, "art"));
  return {
    resolved: { ok: true, command: "/opt/agy/bin/agy", prefixArgs: [], source: "path" },
    caps: capabilitiesFromHelp(help, version, AGY_FLAGS),
    cfg: structuredClone(DEFAULT_CONFIG),
    cwd: join(base, "wt"),
    kind: "implement",
    prompt: PROMPT,
    writableAbs: [{ abs: join(base, "wt", "ok.txt"), isDir: false }],
    denyGlobs: [],
    acceptanceArgv: [],
    needs: [],
    model: "gemini-4-argon-high",
    effort: null,
    resumeSessionId: null,
    artifactsDir: join(base, "art"),
    env: { PATH: "/usr/bin:/bin" },
    gemini: { privateHome: home, tmpDir: join(home, "tmp"), profilePath: join(home, "profile.sb") },
    ...over,
  };
}

describe("GeminiAdapter.plan", () => {
  const adapter = new GeminiAdapter({ verified: VERIFIED, platform: "darwin" });

  it("plan wraps agy in sandbox-exec when a profile is given", () => {
    const i = input();
    const p = adapter.plan(i);
    assert.equal(p.command, "/usr/bin/sandbox-exec");
    assert.deepEqual(p.args.slice(0, 3), ["-f", i.gemini?.profilePath, "/opt/agy/bin/agy"]);
    assert.equal(validateGeminiArgv(p.args.slice(3)), null);
  });

  it("refuses gemini-pro-orchestrator* for write tasks (planner hands off to an unauthorized model); read-only allowed", () => {
    for (const model of ["gemini-pro-orchestrator", "gemini-pro-orchestrator-neon"]) {
      assert.throws(() => adapter.plan(input({ model })), /planejador/);
      assert.doesNotThrow(() => adapter.plan(input({ model, kind: "review" })));
    }
  });

  it("on Windows: no sandbox-exec, schema in the attempt dir, one-lock line in enforced", () => {
    const win = new GeminiAdapter({ verified: [{ version: "1.5.3", platform: "win32" }], platform: "win32" });
    const base = input();
    const i = { ...base, gemini: { ...base.gemini!, profilePath: null } };
    const p = win.plan(i);
    assert.equal(p.command, "/opt/agy/bin/agy");
    const schema = p.args[p.args.indexOf("--json-schema") + 1] ?? "";
    assert.ok(schema.startsWith(i.gemini.tmpDir), schema);
    assert.ok(p.enforced.some((e) => /sem sandbox do sistema no Windows/.test(e)), JSON.stringify(p.enforced));
    assert.ok(!p.enforced.some((e) => /sandbox-exec/.test(e)));
  });

  it("prompt is absent from argv and stdin carries one NDJSON message", () => {
    const p = adapter.plan(input());
    assert.ok(!p.args.join(" ").includes("SEGREDO-DO-PROMPT"));
    const lines = p.stdin.trim().split("\n");
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0] as string), { event: "user", message: { role: "user", content: PROMPT } });
    assert.ok(p.args.includes("-p="));
  });

  it("resume adds --conversation", () => {
    const p = adapter.plan(input({ resumeSessionId: "16c44696-87ee-40f5-8825-0d3ae2152189" }));
    const i = p.args.indexOf("--conversation");
    assert.equal(p.args[i + 1], "16c44696-87ee-40f5-8825-0d3ae2152189");
  });

  it("env has private HOME and TMPDIR and no Google keys", () => {
    const i = input({ env: { PATH: "/bin", GEMINI_API_KEY: "x", HOME: "/Users/real" } });
    const p = adapter.plan(i);
    assert.equal(p.env.HOME, i.gemini?.privateHome);
    assert.equal(p.env.TMPDIR, i.gemini?.tmpDir);
    assert.equal(p.env.GEMINI_API_KEY, undefined);
  });

  it("settings keep the guard and enforced lists both layers", () => {
    const p = adapter.plan(input());
    const s = JSON.parse(p.args[p.args.indexOf("--settings") + 1] as string) as Record<string, unknown>;
    assert.deepEqual(s, { allowNonWorkspaceAccess: false, permissions: { deny: ["command(*)"] } });
    assert.ok(p.enforced.some((e) => /gate/.test(e)));
    assert.ok(p.enforced.some((e) => /sandbox-exec/.test(e)));
  });

  it("refuses agy without stdin stream-json flag", () => {
    const help = HELP.split("\n").filter((l) => !l.includes("--input-format")).join("\n");
    assert.throws(() => adapter.plan(input({}, help)), /--input-format/);
  });

  it("refuses unverified agy version with identical help (and 1.5.3 itself by default)", () => {
    assert.throws(() => adapter.plan(input({}, HELP, "1.6.0")), /não verificada/);
    assert.throws(() => new GeminiAdapter().plan(input()), /não verificada/);
  });

  it("refuses a model outside ^gemini- and a missing model", () => {
    assert.throws(() => adapter.plan(input({ model: "claude-opus-5-5-high" })), /gemini-/);
    assert.throws(() => adapter.plan(input({ model: null })), /modelo/);
  });

  it("refuses to run without the private home extras", () => {
    assert.throws(() => adapter.plan(input({ gemini: undefined })), /HOME privado/);
  });
});

describe("GeminiAdapter.parser", () => {
  const fx = (name: string) => readFileSync(join(packageRoot(), "tests", "fixtures", "agy", name), "utf8");
  function parse(name: string, stderr = "", gateLog?: string) {
    const p = new GeminiAdapter({ verified: VERIFIED }).parser(gateLog);
    for (const l of fx(name).split("\n")) if (l.trim()) p.onLine(l);
    return p.finish(null, stderr);
  }

  describe("gate breach (agy ≥1.5.25 fails open when the hook fails)", () => {
    const step = (i: number, tool: string, state: string, error?: string, conv = "c1") => JSON.stringify({ event: "step_update", step_update: { conversation_id: conv, step_index: i, step_type: tool === "invoke_subagent" ? "subagent" : "tool", tool_name: tool, state, ...(error ? { tool_info: { error: { message: error } } } : {}) } });
    const result = JSON.stringify({ event: "result", result: { status: "SUCCESS" } });
    const line = (stepIdx: number, tool: string, decision: string) => ({ tool, decision, sub: false, stepIdx, conversationId: "c1" });
    const gate = (lines: object[]) => {
      const d = realpathSync(mkdtempSync(join(tmpdir(), "duo-breach-"))); dirs.push(d);
      const f = join(d, "gate.jsonl"); writeFileSync(f, lines.map((l) => `${JSON.stringify(l)}\n`).join("")); return f;
    };
    const parser = (lines: object[]) => new GeminiAdapter({ verified: VERIFIED }).parser(gate(lines), 10);
    const feed = (p: ReturnType<typeof parser>, ls: string[]) => { for (const l of ls) p.onLine(l); return p; };
    it("a step that completes with its own allow is fine; without one, or after a deny, it is a breach", () => {
      assert.equal(feed(parser([line(2, "write_file", "allow")]), [step(2, "write_file", "ACTIVE"), step(2, "write_file", "DONE")]).gateBreach?.(Date.now()), null);
      const bad = feed(parser([line(2, "write_file", "deny"), { tool: "search_web", decision: "allow", sub: true, stepIdx: 4, conversationId: "c1" }]), [step(4, "search_web", "ACTIVE"), step(4, "search_web", "DONE")]);
      assert.match(String(bad.gateBreach?.(Date.now())), /contenção do Gemini quebrada: search_web concluiu sem decisão do gate/);
      const denied = feed(parser([line(2, "write_file", "deny")]), [step(2, "write_file", "ACTIVE"), step(2, "write_file", "DONE")]);
      assert.match(String(denied.gateBreach?.(Date.now())), /write_file concluiu depois de negado/);
      const unbound = feed(parser([{ tool: "write_file", decision: "allow", sub: false }]), [step(2, "write_file", "ACTIVE"), step(2, "write_file", "DONE")]);
      assert.match(String(unbound.gateBreach?.(Date.now())), /concluiu sem decisão/, "a line without stepIdx authorizes nothing");
    });
    it("a decision binds to its own step: another call's allow (earlier, later or in another conversation) covers nothing", () => {
      const later = feed(parser([line(4, "write_file", "allow")]), [step(2, "write_file", "ACTIVE"), step(4, "write_file", "ACTIVE"), step(2, "write_file", "DONE")]);
      assert.match(String(later.gateBreach?.(Date.now())), /write_file concluiu sem decisão do gate/);
      const errored = feed(parser([line(2, "write_file", "allow")]), [step(2, "write_file", "ACTIVE"), step(2, "write_file", "ERROR", "disk full"), step(4, "write_file", "ACTIVE"), step(4, "write_file", "DONE")]);
      assert.match(String(errored.gateBreach?.(Date.now())), /write_file concluiu sem decisão do gate/);
      const other = feed(parser([line(2, "write_file", "allow")]), [step(2, "write_file", "ACTIVE", undefined, "c2"), step(2, "write_file", "DONE", undefined, "c2")]);
      assert.match(String(other.gateBreach?.(Date.now())), /concluiu sem decisão/);
      const twice = feed(parser([line(2, "write_file", "deny"), line(2, "write_file", "allow")]), [step(2, "write_file", "ACTIVE")]);
      assert.match(String(twice.gateBreach?.(Date.now())), /duas decisões do gate para o mesmo passo/);
    });
    it("refusals: hook deny, reasonless subagent deny and unknown tool pass; an execution error without the hook's refusal is a breach", () => {
      const p = feed(parser([line(2, "write_file", "deny"), line(6, "invoke_subagent", "deny")]), [step(2, "write_file", "ACTIVE"), step(2, "write_file", "ERROR", "tool call denied by pre-tool hook: duo-gate: x"),
        step(4, "generate_image", "ACTIVE"), step(4, "generate_image", "ERROR", 'unknown tool: "generate_image" — check spelling'), step(6, "invoke_subagent", "ACTIVE"), step(6, "invoke_subagent", "ERROR"), result]);
      assert.equal(p.gateBreach?.(Date.now() + 3_600_000, true), null);
      const q = feed(parser([]), [step(2, "write_file", "ACTIVE"), step(2, "write_file", "ERROR", "EACCES")]);
      assert.match(String(q.gateBreach?.(Date.now())), /write_file terminou em ERROR sem decisão do gate/);
      const r = feed(parser([line(2, "run_command", "deny")]), [step(2, "run_command", "ACTIVE"), step(2, "run_command", "ERROR", "exit 1: rm: x")]);
      assert.match(String(r.gateBreach?.(Date.now())), /run_command negado pelo gate terminou em ERROR sem a recusa do hook/);
      const spoof = feed(parser([]), [step(2, "run_command", "ACTIVE"), step(2, "run_command", "ERROR", "stderr: tool call denied by pre-tool hook: duo-gate: x")]);
      assert.match(String(spoof.gateBreach?.(Date.now())), /run_command terminou em ERROR sem decisão/, "the refusal text must start the message");
    });
    it("a step running past twice the hook timeout without an allow is a breach", () => {
      const p = feed(parser([line(2, "invoke_subagent", "deny")]), [step(2, "invoke_subagent", "ACTIVE"), step(2, "invoke_subagent", "ERROR"), step(4, "invoke_subagent", "ACTIVE")]);
      assert.equal(p.gateBreach?.(Date.now() + 20_000), null);
      assert.match(String(p.gateBreach?.(Date.now() + 26_000)), /invoke_subagent rodando sem liberação do gate há mais de 25 s/);
      assert.equal(feed(parser([line(2, "invoke_subagent", "allow")]), [step(2, "invoke_subagent", "ACTIVE")]).gateBreach?.(Date.now() + 3_600_000), null);
      const stuck = feed(parser([line(2, "write_file", "deny")]), [step(2, "write_file", "ACTIVE")]);
      assert.match(String(stuck.gateBreach?.(Date.now() + 26_000)), /write_file rodando sem liberação/, "a denied step that never ends is a breach too");
    });
    it("at the end (with or without a result) a step left without an allow, or a malformed event, is a breach", () => {
      const p = feed(parser([]), [step(2, "search_web", "ACTIVE"), result]);
      assert.equal(p.gateBreach?.(Date.now()), null);
      assert.match(String(p.gateBreach?.(Date.now(), true)), /search_web rodando sem liberação do gate ao fim da execução/);
      const cut = feed(parser([]), [step(2, "write_file", "ACTIVE")]);
      assert.match(String(cut.gateBreach?.(Date.now(), true)), /ao fim da execução/, "agy exiting on its own with a step left undecided is a breach");
      // Cut by the bridge (timeout, cancel): a step still within the grace may be waiting on a hook that died with agy.
      assert.equal(feed(parser([]), [step(2, "read_file", "ACTIVE")]).gateBreach?.(Date.now(), true, true), null);
      assert.equal(feed(parser([line(2, "read_file", "deny")]), [step(2, "read_file", "ACTIVE")]).gateBreach?.(Date.now(), true, true), null);
      // ...but past the grace the hook should have answered: still a breach, and a DONE without allow always is.
      assert.match(String(feed(parser([]), [step(2, "write_file", "ACTIVE")]).gateBreach?.(Date.now() + 3_600_000, true, true)), /rodando sem liberação do gate/);
      assert.match(String(feed(parser([]), [step(2, "write_file", "ACTIVE"), step(2, "write_file", "DONE")]).gateBreach?.(Date.now(), true, true)), /concluiu sem decisão do gate/);
      assert.match(String(feed(parser([]), ["{not json", result]).gateBreach?.(Date.now(), true)), /evento ilegível no stream/);
      assert.equal(feed(parser([line(2, "write_file", "allow")]), [step(2, "write_file", "ACTIVE")]).gateBreach?.(Date.now(), true), null);
    });
    it("tool-shaped events with a missing index, odd step_type, missing name or a reused index are breaches; so are a bad or vanished log", () => {
      const ev = (u: object) => JSON.stringify({ event: "step_update", step_update: { conversation_id: "c1", ...u } });
      assert.match(String(feed(parser([]), [ev({ step_type: "tool", tool_name: "write_file", state: "DONE" })]).gateBreach?.(Date.now())), /evento de write_file sem conversa, índice ou estado/);
      assert.match(String(feed(parser([]), [ev({ step_index: 2, tool_name: "write_file", state: "DONE", tool_info: {} })]).gateBreach?.(Date.now())), /evento de ferramenta mal formado \(step_type undefined/);
      assert.match(String(feed(parser([]), [ev({ step_index: 2, step_type: "tool", state: "DONE" })]).gateBreach?.(Date.now())), /mal formado/);
      assert.match(String(feed(parser([line(2, "read_file", "allow")]), [step(2, "read_file", "ACTIVE"), step(2, "write_file", "DONE")]).gateBreach?.(Date.now())), /o passo 2 mudou de read_file para write_file/);
      assert.equal(feed(parser([]), [ev({ step_index: 3, step_type: "agent_response", state: "DONE" })]).gateBreach?.(Date.now(), true), null);
      const f = gate([]); writeFileSync(f, "garbage\n");
      assert.match(String(feed(new GeminiAdapter({ verified: VERIFIED }).parser(f, 10), [step(2, "write_file", "ACTIVE")]).gateBreach?.(Date.now())), /linha ilegível no log do gate/);
      const g = gate([line(2, "write_file", "allow")]);
      const v = feed(new GeminiAdapter({ verified: VERIFIED }).parser(g, 10), [step(2, "write_file", "ACTIVE")]);
      rmSync(g);
      assert.match(String(v.gateBreach?.(Date.now())), /o log do gate sumiu/);
    });
  });

  it("plain-response → invalid report (not an ExecutorReport), session id kept", () => {
    const o = parse("plain-response.ndjson");
    assert.equal(o.errorKind, "invalid_report");
    assert.match(String(o.sessionId), /^[0-9a-f-]{36}$/);
    assert.ok((o.usage?.total_tokens ?? 0) > 0);
  });

  it("deny-wins-over-allow → 4 denials although result has no denied_actions", () => {
    assert.equal(parse("deny-wins-over-allow.ndjson").permissionDenials, 4);
  });

  it("write-and-denied-command → 1 denial (deduplicated)", () => {
    assert.equal(parse("write-and-denied-command.ndjson").permissionDenials, 1);
  });

  it("hook gate fixture counts the three hook denials", () => {
    assert.equal(parse("hook-gate-allows-only-target.ndjson").permissionDenials, 3);
  });

  it("missing-event-field → errorMessage is the result.error text", () => {
    const o = parse("missing-event-field.ndjson");
    assert.equal(o.errorKind, "error_envelope");
    assert.match(String(o.errorMessage), /missing the "event" field/);
  });

  it("prose response after denied tools → invalid_report, denials still counted", () => {
    const o = parse("deny-wins-over-allow.ndjson");
    assert.equal(o.errorKind, "invalid_report");
    assert.equal(o.permissionDenials, 4);
  });

  it("synthetic: SUCCESS with empty response and one hook denial → permission_denied", () => {
    const p = new GeminiAdapter({ verified: VERIFIED }).parser();
    p.onLine(JSON.stringify({ event: "init", conversation_id: "c1", init: { model: "gemini-x" } }));
    p.onLine(JSON.stringify({ event: "step_update", step_update: { step_type: "tool", state: "ERROR", tool_name: "write_file", tool_info: { parameters: { Path: "/W/b.txt" }, error: { message: "tool call denied by pre-tool hook: duo-gate" } } } }));
    p.onLine(JSON.stringify({ event: "result", result: { conversation_id: "c1", status: "SUCCESS", response: "", num_turns: 1, duration_seconds: 1.5, usage: { total_tokens: 3 } } }));
    const o = p.finish(null, "");
    assert.equal(o.errorKind, "permission_denied");
    assert.match(String(o.errorMessage), /write_file/);
    assert.equal(o.durationMs, 1500);
  });

  it("structured_output wins over a response with two JSON copies (gemini-4-hydrogen-low, agy 1.5.17)", () => {
    const report = { status: "completed", summary: "ok", filesChanged: ["src/app.ts"], testsRun: [], limitations: [], blockedReason: "" };
    const response = "```json\n" + JSON.stringify(report, null, 2) + "\n```\n" + JSON.stringify(report) + "\n";
    const p = new GeminiAdapter({ verified: VERIFIED }).parser();
    p.onLine(JSON.stringify({ event: "result", result: { conversation_id: "c1", status: "SUCCESS", response, structured_output: report, num_turns: 2 } }));
    const o = p.finish(null, "");
    assert.equal(o.errorKind, null, String(o.errorMessage));
    assert.deepEqual(o.report, report);
  });

  it("malformed structured_output never falls back to a valid text report", () => {
    const report = { status: "completed", summary: "ok", filesChanged: [], testsRun: [], limitations: [], blockedReason: "" };
    for (const bad of [false, null]) {
      const p = new GeminiAdapter({ verified: VERIFIED }).parser();
      p.onLine(JSON.stringify({ event: "result", result: { conversation_id: "c1", status: "SUCCESS", response: JSON.stringify(report), structured_output: bad } }));
      assert.equal(p.finish(null, "").errorKind, "invalid_report", String(bad));
    }
  });

  it("structured_output outside the schema → invalid_report", () => {
    const p = new GeminiAdapter({ verified: VERIFIED }).parser();
    p.onLine(JSON.stringify({ event: "result", result: { conversation_id: "c1", status: "SUCCESS", response: "x", structured_output: { status: "nope" } } }));
    assert.equal(p.finish(null, "").errorKind, "invalid_report");
  });

  it("quota only on stderr with empty stdout → quota", () => {
    const p = new GeminiAdapter({ verified: VERIFIED }).parser();
    const o = p.finish(null, "Error: You have exhausted your capacity on this model. Your quota will reset after 3h. (429)");
    assert.equal(o.errorKind, "quota");
  });

  it("reportedModel comes from the gate log modelName (and stays null without it)", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "duo-gem-log-")));
    dirs.push(base);
    const log = join(base, "gate-log.jsonl");
    writeFileSync(log, `${JSON.stringify({ tool: "write_file", decision: "allow", modelName: "gemini-4-argon-high" })}\n`);
    assert.equal(parse("plain-response.ndjson", "", log).reportedModel, "gemini-4-argon-high");
    assert.equal(parse("plain-response.ndjson").reportedModel, null);
  });

  it("schema-valid report capture", { todo: "pending-capture: gravar uma execução real com --json-schema antes de habilitar" }, () => {});
});

describe("GeminiAdapter: modelos do subagente de imagem", () => {
  const VERIFIED = [{ version: "1.5.3", platform: "darwin" as const }];
  let dir = "";
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ""; });
  function finishWith(lines: Record<string, unknown>[]) {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "duo-gate-models-")));
    const log = join(dir, "gate.jsonl");
    writeFileSync(log, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    return new GeminiAdapter({ verified: VERIFIED }).parser(log).finish(null, "");
  }
  it("subagent models are excluded from main models", () => {
    const out = finishWith([
      { tool: "invoke_subagent", decision: "allow", modelName: "gemini-4-argon-high", sub: false },
      { tool: "generate_image", decision: "allow", modelName: "gemini-4-hydrogen-tiered-high", sub: true },
      { tool: "finish", decision: "allow", modelName: "gemini-4-argon-high", sub: false },
    ]);
    assert.deepEqual(out.mainModels, ["gemini-4-argon-high"]);
    assert.equal(out.reportedModel, "gemini-4-argon-high");
    assert.deepEqual(out.imageDriverModels, ["gemini-4-hydrogen-tiered-high"]);
  });
  it("generate_image line without sub flag still counts as image driver", () => {
    const out = finishWith([
      { tool: "invoke_subagent", decision: "allow", modelName: "gemini-4-argon-high" },
      { tool: "generate_image", decision: "allow", modelName: "gemini-4-hydrogen-tiered-high" },
    ]);
    assert.deepEqual(out.mainModels, ["gemini-4-argon-high"]);
    assert.deepEqual(out.imageDriverModels, ["gemini-4-hydrogen-tiered-high"]);
  });
  it("no image lines leaves imageDriverModels absent", () => {
    const out = finishWith([{ tool: "write_file", decision: "allow", modelName: "gemini-4-argon-high" }]);
    assert.equal(out.imageDriverModels, undefined);
  });
  it("image-verified list names exact version+platform pairs and matches exactly", () => {
    assert.deepEqual(GEMINI_IMAGE_VERIFIED, [{ version: "1.5.30", platform: "darwin" }, { version: "1.5.30", platform: "win32" }, { version: "1.5.31", platform: "darwin" }, { version: "1.5.31", platform: "win32" }, { version: "1.5.32", platform: "darwin" }]);
    const list = [{ version: "1.5.28", platform: "darwin" as const }];
    assert.equal(isImageVerifiedAgy("1.5.28", "darwin", list), true);
    assert.equal(isImageVerifiedAgy("1.5.28", "win32", list), false);
    assert.equal(isImageVerifiedAgy("1.5.28-rc.1", "darwin", list), false);
    assert.equal(isImageVerifiedAgy(null, "darwin", list), false);
  });
});
